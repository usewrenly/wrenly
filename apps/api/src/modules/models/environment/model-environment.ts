/**
 * MCP inference environment allowlist.
 * Passes only the selected inference endpoint, token, model and applicable limits to the framework subprocess.
 * Never forwards the general API environment or unrelated instance secrets.
 */

import { pickLocalCliHostEnv } from "@wrenly/inference";
import { DEFAULT_MODEL_NAME, type ProviderDef } from "./providers";

/** Restricts subprocess configuration to the inference credentials it needs. */
export function buildModelEnvironment(
  model: string | undefined,
  provider: Pick<
    ProviderDef,
    "baseUrl" | "apiKey" | "networkScope" | "protocol" | "cliTool"
  >,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (provider.protocol === "local-cli" && provider.cliTool) {
    return {
      ...pickLocalCliHostEnv(environment),
      WRENLY_MODEL_NAME:
        model ?? environment.WRENLY_MODEL_NAME ?? "default",
      WRENLY_MODEL_PROTOCOL: "local-cli",
      WRENLY_MODEL_CLI_TOOL: provider.cliTool,
      WRENLY_MODEL_BASE_URL: "http://cli.local/v1",
      WRENLY_MODEL_API_KEY: "local-cli",
      ...(environment.WRENLY_MODEL_TIMEOUT_SECONDS
        ? {
            WRENLY_MODEL_TIMEOUT_SECONDS:
              environment.WRENLY_MODEL_TIMEOUT_SECONDS,
          }
        : {}),
      WRENLY_MODEL_NETWORK_SCOPE: "local",
    };
  }
  return {
    WRENLY_MODEL_NAME:
      model ?? environment.WRENLY_MODEL_NAME ?? DEFAULT_MODEL_NAME,
    WRENLY_MODEL_BASE_URL: provider.baseUrl,
    WRENLY_MODEL_API_KEY: provider.apiKey,
    ...(environment.WRENLY_MODEL_TIMEOUT_SECONDS
      ? {
          WRENLY_MODEL_TIMEOUT_SECONDS:
            environment.WRENLY_MODEL_TIMEOUT_SECONDS,
        }
      : {}),
    ...(provider.networkScope
      ? { WRENLY_MODEL_NETWORK_SCOPE: provider.networkScope }
      : {}),
  };
}
