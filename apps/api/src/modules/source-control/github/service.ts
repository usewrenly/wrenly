import type { SourceImportLimits } from "@wrenly/source-control";
import {
  readSourceProject,
  bindSourceRepository,
  createSourcePushReview,
  admitSourcePush,
} from "../pushes/push-store";
import { reconcileSourcePush } from "../pushes/push-recovery";
import { createSourceImportService } from "../imports/import-service";
import {
  GitHubRequestError,
  createGitHubReadClient,
  createGitHubAppManifest,
  readGitHubRepository,
} from "@wrenly/source-control";
/** Coordinates browser connection with fixed GitHub APIs; workers own all remote writes. */
import type { db } from "@wrenly/db";
import { z } from "zod";

import {
  beginSourceAuthorization,
  consumeSourceAuthorization,
  SourceConnectionError,
} from "./authorization-store";
import { sourceCallbackUrl, gitHubAuthorizationUrl } from "./authorization";
import {
  saveSourceGitHubApp,
  saveSourcePersonalConnection,
  readSourceAppForExchange,
  readSourceConnectionStatus,
  disconnectSourceConnection,
  readSourcePersonalToken,
} from "./connection-store";
import {
  readConfiguredImportLimits,
  saveConfiguredImportLimits,
} from "./import-limits-store";
import {
  exchangeGitHubManifest,
  exchangeGitHubAuthorization,
} from "./exchange";
import type { GitHubConnectionService } from "./http";
const MAX_PAGES = 10;
const PAGE_SIZE = 100;
const MAX_INSTALLATIONS = 8;
const MAX_REPOSITORIES = 200;
const Installations = z.object({
  total_count: z
    .number()
    .int()
    .min(0)
    .max(MAX_PAGES * PAGE_SIZE),
  installations: z
    .array(
      z.object({
        id: z.number().int().positive().safe(),
        app_id: z.number().int().positive().safe(),
      }),
    )
    .max(PAGE_SIZE),
});
const Repositories = z.object({
  total_count: z.number().int().min(0).max(MAX_REPOSITORIES),
  repositories: z.array(z.unknown()).max(PAGE_SIZE),
});
const BranchItem = z.object({ name: z.string().min(1).max(200) });
const MAX_BRANCH_PAGES = 3;
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Dependency construction performs no network calls or credential loading. */
export function createGitHubConnectionService(
  database: typeof db,
  options: { webUrl: string; directory: string; importLimits?: SourceImportLimits },
): GitHubConnectionService {
  const origin = new URL(options.webUrl).origin;
  const imports = createSourceImportService(database, options.directory, options.importLimits);
  return {
    sourceProject: (principal, projectId) =>
      readSourceProject(database, principal, projectId),
    bindRepository: (principal, raw) =>
      bindSourceRepository(database, principal, raw),
    reviewPush: async (principal, raw) => {
      const personal = await readSourcePersonalToken(
        database,
        principal,
        options.directory,
      );
      return createSourcePushReview(database, principal, personal.version, raw);
    },
    confirmPush: (principal, raw) => admitSourcePush(database, principal, raw),
    recoverPush: (principal, raw, signal) =>
      reconcileSourcePush(
        database,
        principal,
        raw,
        AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        options.directory,
      ),
    prepareImport: imports.prepare,
    prepareBind: imports.prepareBind,
    confirmImport: imports.confirm,
    branches: async (principal, repositoryId, externalSignal) => {
      if (!/^[1-9][0-9]{0,19}$/.test(repositoryId)) {
        throw new SourceConnectionError(400, "Choose a repository.");
      }
      const signal = AbortSignal.any([
        externalSignal,
        AbortSignal.timeout(30000),
      ]);
      const personal = await readSourcePersonalToken(
        database,
        principal,
        options.directory,
      );
      const client = createGitHubReadClient(personal.token);
      const metadata = await client.get(`/repositories/${repositoryId}`, signal);
      const repository = readGitHubRepository(metadata);
      const defaultBranch =
        isObjectRecord(metadata) &&
        typeof metadata.default_branch === "string" &&
        metadata.default_branch.length > 0
          ? metadata.default_branch
          : null;
      const seen = new Set<string>();
      const collected: string[] = [];
      for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
        let rawList: unknown;
        try {
          rawList = await client.get(
            `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/branches?per_page=${PAGE_SIZE}&page=${page}`,
            signal,
          );
        } catch (error) {
          if (
            error instanceof GitHubRequestError &&
            error.code === "http_error" &&
            error.status === 409
          ) {
            break;
          }
          throw error;
        }
        const pageItems = z.array(BranchItem).max(PAGE_SIZE).parse(rawList);
        for (const item of pageItems) {
          if (!seen.has(item.name)) {
            seen.add(item.name);
            collected.push(item.name);
          }
        }
        if (pageItems.length < PAGE_SIZE) break;
      }
      const ordered =
        defaultBranch && seen.has(defaultBranch)
          ? [defaultBranch, ...collected.filter((branch) => branch !== defaultBranch)]
          : collected;
      // Remote reads may outlive disconnect/suspension. Recheck before exposing their result.
      const current = await readSourceConnectionStatus(database, principal);
      if (
        !current.connection ||
        current.connection.needsAuthorization ||
        current.connection.version !== personal.version
      ) {
        throw new SourceConnectionError(
          409,
          "Your GitHub connection changed. Reload it.",
        );
      }
      return {
        defaultBranch,
        branches: ordered,
        empty: ordered.length === 0,
      };
    },
    updateLimits: (principal, raw) =>
      saveConfiguredImportLimits(database, options.directory, principal, raw),
    status: async (principal) => {
      const [current, configured] = await Promise.all([
        readSourceConnectionStatus(database, principal),
        readConfiguredImportLimits(options.directory, options.importLimits),
      ]);
      return {
        ...current,
        importLimits: {
          preset: configured.preset,
          limits: configured.limits,
          canManage: current.canRegister,
        },
      };
    },
    begin: async (principal, input) => {
      const purpose =
        input.action === "register" ? "register-app" : "connect-account";
      const pending = await beginSourceAuthorization(
        database,
        principal,
        purpose,
        origin,
        options.directory,
      );
      if (input.action === "register") {
        const manifest = createGitHubAppManifest({
          name: input.name,
          allowOtherAccounts: input.allowOtherAccounts,
          homepage: origin,
          registrationCallback: pending.callbackUrl,
          authorizationCallback: sourceCallbackUrl(origin, "connect-account"),
        });
        return {
          kind: "registration",
          url: `https://github.com/settings/apps/new?state=${encodeURIComponent(pending.state)}`,
          manifest,
        };
      }
      if (!pending.clientId)
        throw new SourceConnectionError(
          409,
          "Register the instance GitHub App first.",
        );
      return {
        kind: "authorization",
        url: gitHubAuthorizationUrl({
          clientId: pending.clientId,
          callbackUrl: pending.callbackUrl,
          state: pending.state,
          challenge: pending.challenge,
        }),
      };
    },
    complete: async (principal, purpose, state, code, signal) => {
      const claim = await consumeSourceAuthorization(
        database,
        principal,
        purpose,
        state,
        origin,
        options.directory,
      );
      if (purpose === "register-app") {
        const app = await exchangeGitHubManifest(code, fetch, signal);
        await saveSourceGitHubApp(
          database,
          principal,
          claim.id,
          app,
          options.directory,
        );
      } else {
        const app = await readSourceAppForExchange(
          database,
          principal,
          claim.id,
          options.directory,
        );
        const tokens = await exchangeGitHubAuthorization(
          { ...app, code },
          fetch,
          signal,
        );
        const identity = await createGitHubReadClient(tokens.access_token).get(
          "/user",
          signal,
        );
        await saveSourcePersonalConnection(
          database,
          principal,
          claim.id,
          tokens,
          identity,
          options.directory,
        );
      }
    },
    disconnect: (principal, version) =>
      disconnectSourceConnection(database, principal, version),
    repositories: async (principal, externalSignal) => {
      const signal = AbortSignal.any([
        externalSignal,
        AbortSignal.timeout(30000),
      ]);
      const personal = await readSourcePersonalToken(
        database,
        principal,
        options.directory,
      );
      const client = createGitHubReadClient(personal.token);
      const installations: number[] = [];
      let seen = 0,
        complete = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const list = Installations.parse(
          await client.get(
            `/user/installations?per_page=${PAGE_SIZE}&page=${page}`,
            signal,
          ),
        );
        seen += list.installations.length;
        for (const installation of list.installations)
          if (String(installation.app_id) === personal.appId)
            installations.push(installation.id);
        if (seen === list.total_count) {
          complete = true;
          break;
        }
        if (!list.installations.length || seen > list.total_count) break;
      }
      if (
        !complete ||
        installations.length > MAX_INSTALLATIONS ||
        new Set(installations).size !== installations.length
      )
        throw new SourceConnectionError(
          409,
          "The GitHub installation list could not be verified. Limit this App to the accounts you need.",
        );
      const repositories = new Map<
        string,
        ReturnType<typeof readGitHubRepository>
      >();
      for (const installation of installations) {
        let read = 0,
          finished = false;
        for (let page = 1; page <= MAX_PAGES; page++) {
          const list = Repositories.parse(
            await client.get(
              `/user/installations/${installation}/repositories?per_page=${PAGE_SIZE}&page=${page}`,
              signal,
            ),
          );
          read += list.repositories.length;
          for (const value of list.repositories) {
            if (
              value &&
              typeof value === "object" &&
              "archived" in value &&
              value.archived === true
            )
              continue;
            const repository = readGitHubRepository(value);
            repositories.set(repository.id, repository);
          }
          if (read === list.total_count) {
            finished = true;
            break;
          }
          if (!list.repositories.length || read > list.total_count) break;
        }
        if (!finished || repositories.size > MAX_REPOSITORIES)
          throw new SourceConnectionError(
            409,
            "Choose fewer repositories for this GitHub App.",
          );
      }
      // Remote reads may outlive disconnect/suspension. Recheck before exposing their result.
      const current = await readSourceConnectionStatus(database, principal);
      if (
        !current.connection ||
        current.connection.needsAuthorization ||
        current.connection.version !== personal.version
      )
        throw new SourceConnectionError(
          409,
          "Your GitHub connection changed. Reload it.",
        );
      return {
        repositories: [...repositories.values()],
        installationRequired: installations.length === 0,
      };
    },
  };
}
