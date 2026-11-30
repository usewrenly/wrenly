import { describe, expect, test } from "bun:test";
import { createProviderConfigurationService } from "../../configuration/provider-configuration-service";
import { ProviderConnectionError } from "../../configuration/provider-connection-store";
import { buildModelEnvironment } from "../../environment/model-environment";
import { normalizeProviderCatalog } from "../../catalog/provider-catalog";

function serviceFixture(localCliEnabled: boolean) {
  let createdInput: unknown = null;
  let probes = 0;
  const id = crypto.randomUUID();
  const service = createProviderConfigurationService({
    owner: async () => {},
    catalog: async () => ({
      snapshot: normalizeProviderCatalog({}),
      origin: "bundled",
      stale: false,
      cacheUnavailable: false,
    }),
    list: async () => [],
    getDefault: async () => null,
    create: async (_actorId, input) => {
      createdInput = input;
      return { id, version: crypto.randomUUID() };
    },
    update: async () => {},
    remove: async () => ({ deleted: true, clearedInstanceDefault: false }),
    saveDefault: async () => {},
    resolve: async () => ({
      id,
      version: crypto.randomUUID(),
      label: "Codex CLI (ChatGPT)",
      protocol: "local-cli",
      kind: "local",
      endpoint: "cli://codex",
      token: null,
    }),
    destination: async () => {
      throw new Error("destination check should not run for local-cli");
    },
    probe: async () => ({}),
    localCliEnabled,
    probeCli: async () => {
      probes++;
      return { state: "ready", models: ["default", "gpt-5.3-codex"] };
    },
  });
  return { service, id, getCreated: () => createdInput, getProbes: () => probes };
}

describe("local CLI provider wiring", () => {
  test("gates local-cli creation and probing behind opt-in flag", async () => {
    const disabled = serviceFixture(false);
    expect((await disabled.service.list("owner")).localCliEnabled).toBe(false);
    await expect(
      disabled.service.create("owner", {
        source: "local-cli",
        requestId: crypto.randomUUID(),
        tool: "codex",
      }),
    ).rejects.toBeInstanceOf(ProviderConnectionError);
    expect(await disabled.service.probe("owner", { id: disabled.id })).toMatchObject({
      state: "error",
    });
    expect(disabled.getProbes()).toBe(0);

    const enabled = serviceFixture(true);
    expect((await enabled.service.list("owner")).localCliEnabled).toBe(true);
    await enabled.service.create("owner", {
      source: "local-cli",
      requestId: crypto.randomUUID(),
      tool: "codex",
    });
    expect(enabled.getCreated()).toMatchObject({
      label: "Codex CLI (ChatGPT)",
      endpoint: "cli://codex",
      kind: "local",
      protocol: "local-cli",
    });
    expect(await enabled.service.probe("owner", { id: enabled.id })).toMatchObject({
      state: "ready",
      models: ["default", "gpt-5.3-codex"],
    });
    expect(enabled.getProbes()).toBe(1);
  });

  test("buildModelEnvironment isolates control secrets and forwards only host CLI login env", () => {
    const env = buildModelEnvironment(
      "default",
      {
        baseUrl: "http://cli.local/v1",
        apiKey: "local-cli",
        protocol: "local-cli",
        cliTool: "codex",
      },
      {
        PATH: "/usr/bin:/home/user/.local/bin",
        HOME: "/home/user",
        CODEX_HOME: "/home/user/.codex",
        WRENLY_DATABASE_URL: "secret-db",
        WRENLY_AUTH_SECRET: "secret-auth",
        WRENLY_DEPLOY_ENCRYPTION_KEY: "secret-deploy",
      },
    );
    expect(env).toEqual({
      PATH: "/usr/bin:/home/user/.local/bin",
      HOME: "/home/user",
      CODEX_HOME: "/home/user/.codex",
      WRENLY_MODEL_NAME: "default",
      WRENLY_MODEL_PROTOCOL: "local-cli",
      WRENLY_MODEL_CLI_TOOL: "codex",
      WRENLY_MODEL_BASE_URL: "http://cli.local/v1",
      WRENLY_MODEL_API_KEY: "local-cli",
      WRENLY_MODEL_NETWORK_SCOPE: "local",
    });
    expect(env).not.toHaveProperty("WRENLY_DATABASE_URL");
    expect(env).not.toHaveProperty("WRENLY_AUTH_SECRET");
    expect(env).not.toHaveProperty("WRENLY_DEPLOY_ENCRYPTION_KEY");
  });
});
