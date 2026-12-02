/** Explicitly settle an absent service creation after the owner confirms remote requests have finished. */
import { z } from "zod";
import type { db } from "@wrenly/db";
import { SERVICE_CREATION_INDEX } from "@wrenly/db/production-publishing-contract";
import { discoverDatabaseRuntimeService } from "@wrenly/deploy";
import type { ApiEnvironment } from "../../../config/api-environment";
import { acquireDeploymentExecutorLock } from "../execution/deployment-executor-lock";
import {
  finishDeployment,
  loadDeploymentExecution,
  renewDeploymentLease,
  type DeploymentClaim,
} from "../persistence/deployment-store";
import {
  claimInterruptedProductionSetup,
  loadProductionPublishingRuntime,
  releaseAbsentProductionService,
} from "../database-runtime/store";
import { productionStartInspectionConfiguration } from "../database-runtime/inspection-configuration";
import { loadProductionInspectionHostCredentials } from "../database-runtime/secrets";
import { inspectCompletedProductionEffects } from "../database-runtime/inspect-completed";
const DEADLINE_MS = 25000;
const MAX_PROJECTS = 1000;
/** No remote writes occur here. The original pending effect stays in history, and continuation remains a separate action. */
export async function reconcileAbsentProductionService(
  database: typeof db,
  environment: ApiEnvironment,
  deploymentId: string,
): Promise<void> {
  z.uuid().parse(deploymentId);
  const lock = await acquireDeploymentExecutorLock({
    deploymentId,
    token: crypto.randomUUID(),
  });
  const signal = AbortSignal.timeout(DEADLINE_MS);
  let claim: DeploymentClaim | undefined;
  let stage = "claiming the saved publication";
  try {
    claim = await claimInterruptedProductionSetup(database, deploymentId);
    const owned = claim;
    const assertHeld = async (): Promise<void> => {
      signal.throwIfAborted();
      lock.assertHeld();
      await renewDeploymentLease(database, owned);
      await loadProductionPublishingRuntime(database, owned);
      signal.throwIfAborted();
      lock.assertHeld();
    };
    stage = "loading the saved runtime";
    const saved = await loadProductionPublishingRuntime(database, owned);
    if (
      saved.journal.pending?.step !== "service-create" ||
      saved.journal.completed.length !== SERVICE_CREATION_INDEX
    )
      throw new Error("Only an absent service creation can be settled here.");
    const { resources } = await loadDeploymentExecution(database, owned);
    // Reconstruct the original evidence before separately verifying a corrected project.
    stage = "checking installation configuration";
    const runtime = await productionStartInspectionConfiguration(
      database,
      {
        ...environment,
        WRENLY_COOLIFY_PROJECT_UUID: resources.coolifyProjectUuid,
      },
      owned,
    );
    const projectUuid = z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,100}$/)
      .parse(environment.WRENLY_COOLIFY_PROJECT_UUID);
    stage = "checking Coolify projects";
    if (projectUuid !== resources.coolifyProjectUuid) {
      const projects: unknown = await runtime.client.request(
        "GET",
        "/api/v1/projects",
        undefined,
        signal,
      );
      if (
        !Array.isArray(projects) ||
        projects.length >= MAX_PROJECTS ||
        projects.some(
          (row: unknown) =>
            !row ||
            typeof row !== "object" ||
            !("uuid" in row) ||
            typeof row.uuid !== "string",
        ) ||
        projects.some((row) => row.uuid === resources.coolifyProjectUuid) ||
        projects.filter((row) => row.uuid === projectUuid).length !== 1
      )
        throw new Error(
          "The old project must be absent and the replacement project uniquely visible.",
        );
    }
    stage = "opening the verified host connection";
    const host = await loadProductionInspectionHostCredentials({
      database,
      claim: owned,
      directory: environment.WRENLY_DATA_DIR,
    });
    stage = "inspecting the four completed setup resources";
    await inspectCompletedProductionEffects({
      ...saved,
      journal: { ...saved.journal, pending: null },
      signal,
      credentials: { host },
      runtime,
      assertHeld,
    });
    await assertHeld();
    stage = "verifying service absence and placement";
    const service = await discoverDatabaseRuntimeService(
      runtime.client,
      {
        deploymentId,
        projectId: saved.binding.projectId,
        resourceId: saved.binding.resourceId,
        appImage: runtime.images.appImage,
        ingressImage: runtime.images.ingressImage,
        framework: runtime.images.framework,
      },
      { ...runtime.placement, projectUuid },
      signal,
    );
    if (service)
      throw new Error(
        "The original service exists; inspect its original effect instead.",
      );
    await assertHeld();
    stage = "recording verified absence";
    await releaseAbsentProductionService(
      database,
      owned,
      saved.journal.pending.id,
      resources.coolifyProjectUuid,
      projectUuid,
    );
    await finishDeployment(database, owned, {
      status: "interrupted",
      code: "READINESS_UNCONFIRMED",
    });
  } catch (cause) {
    if (claim)
      await finishDeployment(database, claim, {
        status: "interrupted",
        code: "READINESS_UNCONFIRMED",
      }).catch(() => {});
    throw new Error(
      `Absent-service recovery stopped while ${stage}. No service creation was repeated.`,
      { cause },
    );
  } finally {
    await lock.release();
  }
}
if (import.meta.main) {
  try {
    const [id, confirmation, ...extra] = Bun.argv.slice(2);
    if (
      !z.uuid().safeParse(id).success ||
      confirmation !== "--confirm-remote-settled-and-service-absent" ||
      extra.length
    )
      throw new Error(
        "Usage: reconcile-absent-production-service DEPLOYMENT_UUID --confirm-remote-settled-and-service-absent",
      );
    const { db } = await import("@wrenly/db");
    const { parseApiEnvironment } =
      await import("../../../config/api-environment");
    await reconcileAbsentProductionService(
      db,
      parseApiEnvironment(process.env),
      id!,
    );
    process.stdout.write(
      "Absent service verified. Original intent retained; explicit continuation is now available.\n",
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Recovery failed."}\n`,
    );
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
