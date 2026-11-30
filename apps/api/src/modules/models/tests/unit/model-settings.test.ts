import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_USER_MODEL_SETTINGS,
  readUserModelSettings,
  resolveEffectiveModelSettings,
  saveUserModelSettings,
} from "../../settings/model-settings-store";
import { createModelSettingsHandlers } from "../../settings/model-settings-http";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("user model settings store & HTTP", () => {
  test("persists per-user overrides privately and keeps model defaults when useDefaults is true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wrenly-model-settings-"));
    tempDirs.push(dir);

    expect(await readUserModelSettings(dir, "u1")).toEqual(DEFAULT_USER_MODEL_SETTINGS);
    expect(resolveEffectiveModelSettings(DEFAULT_USER_MODEL_SETTINGS)).toEqual({});

    const custom = await saveUserModelSettings(dir, "u1", {
      useDefaults: false,
      reasoningEffort: "low",
      serviceTier: "fast",
      maxOutputTokens: 16384,
      timeoutSeconds: 420,
    });
    expect(resolveEffectiveModelSettings(custom)).toEqual({
      reasoningEffort: "low",
      serviceTier: "fast",
      maxOutputTokens: 16384,
      timeoutSeconds: 420,
    });

    const info = await stat(join(dir, "model-settings.json"));
    expect(info.mode & 0o777).toBe(0o600);
    expect(await readUserModelSettings(dir, "u2")).toEqual(DEFAULT_USER_MODEL_SETTINGS);
    expect(
      resolveEffectiveModelSettings({
        ...custom,
        useDefaults: true,
      }),
    ).toEqual({});
  });

  test("enforces session, origin, and bounds on HTTP handlers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wrenly-model-settings-http-"));
    tempDirs.push(dir);
    let currentUser: string | null = null;
    const handlers = createModelSettingsHandlers({
      webUrl: "http://localhost:3000",
      dataDirectory: dir,
      userId: async () => currentUser,
      defaultTimeoutSeconds: 300,
    });

    const unauth = await handlers.get(new Request("http://localhost:3002/api/models/settings"));
    expect(unauth.status).toBe(401);

    currentUser = "owner-1";
    const initial = await handlers.get(new Request("http://localhost:3002/api/models/settings"));
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      settings: DEFAULT_USER_MODEL_SETTINGS,
      defaults: { timeoutSeconds: 300 },
    });

    const wrongOrigin = await handlers.save(
      new Request("http://localhost:3002/api/models/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ useDefaults: false }),
      }),
    );
    expect(wrongOrigin.status).toBe(403);

    const outOfRange = await handlers.save(
      new Request("http://localhost:3002/api/models/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ useDefaults: false, timeoutSeconds: 9999 }),
      }),
    );
    expect(outOfRange.status).toBe(400);

    const saved = await handlers.save(
      new Request("http://localhost:3002/api/models/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          useDefaults: false,
          reasoningEffort: "medium",
          serviceTier: "fast",
          maxOutputTokens: 32768,
          timeoutSeconds: 480,
        }),
      }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      settings: {
        useDefaults: false,
        reasoningEffort: "medium",
        serviceTier: "fast",
        maxOutputTokens: 32768,
        timeoutSeconds: 480,
      },
    });
  });
});
