/**
 * Configured model discovery for the authenticated picker.
 * Checks only saved/environment services under bounded concurrency/deadline, with safe unavailable states.
 * Registry entries are not installed models; discovery never changes defaults or redirects saved credentials.
 */
import { parseLocalCliTool, probeLocalCli } from "@wrenly/inference";
import { eq, isNull } from "drizzle-orm";
import type { db } from "@wrenly/db";
import {
  providerConnections,
  instanceModelDefault,
} from "../../../../../../packages/db/src/schema";
import {
  resolveExecutionProvider,
  savedProviderIdentity,
} from "../selection/saved-providers";
import {
  getProvider,
  resolveProviders,
  type ModelOption,
  type ProviderStatus,
  type ModelsResponse,
} from "../environment/providers";
import {
  readProviderModelList,
  parseProviderModels,
} from "../transport/provider-probe";
import { getAvailableCatalog } from "../catalog/provider-catalog-store";
import type { CatalogSnapshot } from "../catalog/provider-catalog";

interface ModelCapabilitiesMeta {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
}

function lookupCatalogMetadata(
  snapshot: CatalogSnapshot | null,
  catalogProviderId: string | null | undefined,
  modelId: string,
): ModelCapabilitiesMeta {
  if (!snapshot) return {};
  const matchFromProvider = (providerId: string | null | undefined) => {
    if (!providerId) return undefined;
    const provider = snapshot.providers.find((item) => item.id === providerId);
    return provider?.models.find(
      (model) =>
        model.id === modelId ||
        model.canonicalId === modelId ||
        modelId.endsWith(`/${model.id}`),
    );
  };
  let found = matchFromProvider(catalogProviderId);
  if (!found) {
    for (const provider of snapshot.providers) {
      const candidate = provider.models.find(
        (model) => model.id === modelId || model.canonicalId === modelId,
      );
      if (candidate && (candidate.context || candidate.maxOutput)) {
        found = candidate;
        break;
      }
    }
  }
  if (!found) return {};
  return {
    ...(typeof found.context === "number" && found.context > 0
      ? { contextWindow: found.context }
      : {}),
    ...(typeof found.maxOutput === "number" && found.maxOutput > 0
      ? { maxOutputTokens: found.maxOutput }
      : {}),
    ...(typeof found.reasoning === "boolean"
      ? { supportsReasoning: found.reasoning }
      : {}),
  };
}
const PROBE_CONCURRENCY = 3;
const MAX_CONNECTIONS = 20;
const DISCOVERY_TIMEOUT_MS = 8000;
function safeDisplayUrl(value: string): string {
  if (parseLocalCliTool(value) !== null) return value;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "Invalid provider address";
  }
}
/** Discovers only configured services with bounded concurrency; registry entries never count as installed models. */
export async function discoverConfiguredModels(
  database: typeof db,
  dataDirectory: string,
): Promise<ModelsResponse & { defaultProvider: string | null }> {
  try {
    const saved = await database
      .select({
        id: providerConnections.id,
        version: providerConnections.version,
        label: providerConnections.label,
        kind: providerConnections.kind,
        protocol: providerConnections.protocol,
        endpoint: providerConnections.endpoint,
        catalogProviderId: providerConnections.catalogProviderId,
        envSourceId: providerConnections.envSourceId,
        enabled: providerConnections.enabled,
        imageModelIds: providerConnections.imageModelIds,
      })
      .from(providerConnections)
      .where(isNull(providerConnections.deletedAt))
      .limit(MAX_CONNECTIONS);
    const suppressed = new Set(
      saved
        .map((row) => row.envSourceId)
        .filter((id): id is string => Boolean(id)),
    );
    const entries = [
      ...saved
        .filter((row) => row.enabled)
        .map((row) => ({
          id: savedProviderIdentity(row.id, row.version),
          label: row.label,
          kind: row.kind as "local" | "cloud",
          protocol: row.protocol,
          catalogProviderId: row.catalogProviderId,
          displayUrl: safeDisplayUrl(row.endpoint),
          imageModelIds: new Set(
            Array.isArray(row.imageModelIds) ? row.imageModelIds : [],
          ),
        })),
      ...resolveProviders()
        .filter((provider) => !suppressed.has(provider.id))
        .map((provider) => ({
          id: provider.id,
          label: provider.label,
          kind: provider.kind,
          protocol: provider.id === "ollama" ? "ollama" : "openai-compatible",
          catalogProviderId:
            provider.id === "openai" || provider.id === "groq"
              ? provider.id
              : null,
          displayUrl: safeDisplayUrl(provider.displayUrl),
          imageModelIds: new Set<string>(),
        })),
    ];
    const [defaults] = await database
      .select()
      .from(instanceModelDefault)
      .where(eq(instanceModelDefault.id, 1));
    const defaultConnection = defaults
      ? saved.find((row) => row.id === defaults.connectionId)
      : undefined;
    const defaultProvider =
      defaults && defaultConnection
        ? savedProviderIdentity(defaultConnection.id, defaultConnection.version)
        : process.env.WRENLY_MODEL_NAME &&
            !suppressed.has(getProvider(undefined).id)
          ? getProvider(undefined).id
          : null;
    const catalogResult = await getAvailableCatalog(database).catch(() => null);
    const catalogSnapshot = catalogResult?.snapshot ?? null;
    const models: ModelOption[] = [],
      providers: ProviderStatus[] = [];
    const deadline = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < entries.length) {
        const entry = entries[cursor++]!;
        try {
          deadline.throwIfAborted();
          if (entry.protocol === "local-cli") {
            const tool = parseLocalCliTool(entry.displayUrl);
            if (
              process.env.WRENLY_LOCAL_CLI_PROVIDERS_ENABLED !== "true" ||
              !tool
            ) {
              providers.push({
                ...entry,
                reachable: false,
                hint: "Local CLI providers are turned off. Set WRENLY_LOCAL_CLI_PROVIDERS_ENABLED=true in .env and restart Wrenly.",
              });
              continue;
            }
            const cliResult = await probeLocalCli(tool, deadline);
            providers.push({
              ...entry,
              reachable: cliResult.state === "ready",
              hint: cliResult.error?.message ?? null,
            });
            const cliDetailById = new Map(
              (cliResult.modelDetails ?? []).map((detail) => [detail.id, detail]),
            );
            models.push(
              ...cliResult.models.map((id) => {
                const detail = cliDetailById.get(id);
                return {
                  id,
                  label: id,
                  kind: entry.kind,
                  provider: entry.id,
                  supportsImages: entry.imageModelIds.has(id),
                  ...(detail?.contextWindow !== undefined
                    ? { contextWindow: detail.contextWindow }
                    : {}),
                  ...(detail?.supportsReasoning !== undefined
                    ? { supportsReasoning: detail.supportsReasoning }
                    : {}),
                  ...(detail?.reasoningEfforts?.length
                    ? { reasoningEfforts: detail.reasoningEfforts }
                    : {}),
                  ...(detail?.defaultReasoningEffort
                    ? { defaultReasoningEffort: detail.defaultReasoningEffort }
                    : {}),
                  ...(detail?.supportsFastTier !== undefined
                    ? { supportsFastTier: detail.supportsFastTier }
                    : {}),
                };
              }),
            );
            continue;
          }
          const provider = await resolveExecutionProvider(
            database,
            entry.id,
            dataDirectory,
          );
          const local = entry.protocol === "ollama";
          const parsed = parseProviderModels(
            await readProviderModelList(
              {
                endpoint: local ? provider.displayUrl : provider.baseUrl,
                kind: provider.networkScope ?? provider.kind,
                protocol: local ? "ollama" : "openai-compatible",
                token: provider.id === "ollama" ? null : provider.apiKey,
              },
              deadline,
            ),
            local ? "ollama" : "openai-compatible",
          );
          providers.push({
            ...entry,
            reachable: true,
            hint:
              parsed.state === "empty"
                ? entry.kind === "local"
                  ? "Connected, but no models are installed. Install a model in this local service, then refresh."
                  : "Connected, but no models were listed. Check model access or choose an explicit catalog model."
                : null,
          });
          models.push(
            ...parsed.models.map((id) => ({
              id,
              label: id,
              kind: entry.kind,
              provider: entry.id,
              supportsImages: entry.imageModelIds.has(id),
              ...lookupCatalogMetadata(catalogSnapshot, entry.catalogProviderId, id),
            })),
          );
        } catch {
          providers.push({
            ...entry,
            reachable: false,
            hint:
              entry.kind === "local"
                ? "The local model service could not be checked. Start it or check its configured server address."
                : "The provider could not be checked. Ask the instance owner to review its connection and token.",
          });
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(PROBE_CONCURRENCY, entries.length) },
        worker,
      ),
    );
    // An explicitly configured default can be valid even when /models is unsupported.
    if (
      defaults &&
      defaultConnection?.enabled &&
      !models.some(
        (model) =>
          model.provider === defaultProvider && model.id === defaults.modelId,
      )
    )
      models.push({
        id: defaults.modelId,
        label: `${defaults.modelId} (configured default)`,
        kind: defaultConnection.kind as "local" | "cloud",
        provider: defaultProvider!,
        supportsImages:
          Array.isArray(defaultConnection.imageModelIds) &&
          defaultConnection.imageModelIds.includes(defaults.modelId),
      });
    return {
      providers: providers.sort((a, b) => a.label.localeCompare(b.label)),
      models: models.sort((a, b) => a.label.localeCompare(b.label)),
      envDefault: defaults?.modelId ?? process.env.WRENLY_MODEL_NAME ?? "",
      defaultProvider,
    };
  } catch {
    throw new Error(
      "Configured model discovery is unavailable. Check provider configuration and PostgreSQL.",
    );
  }
}
