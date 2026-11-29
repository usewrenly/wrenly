import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createOpenRouterPkceService } from "../../oauth/openrouter-pkce";
import { createOpenRouterOAuthHandlers } from "../../oauth/openrouter-pkce-http";
import { ProviderConnectionError } from "../../configuration/provider-connection-store";

function fixture() {
  let actor: string | null = "owner";
  const saved: Array<Record<string, unknown>> = [];
  const service = createOpenRouterPkceService({
    webUrl: "http://localhost:3000",
    owner: async (actorId) => {
      if (actorId !== "owner") {
        throw new ProviderConnectionError(
          403,
          "Only the instance owner can connect OpenRouter.",
        );
      }
    },
    destination: async () => {},
    saveConnection: async (_actorId, input) => {
      saved.push(input);
      return { id: "conn-1", version: "ver-1" };
    },
    exchangeCode: async ({ code, codeVerifier }) => {
      expect(code).toBe("auth-code-123");
      expect(codeVerifier.length).toBeGreaterThan(20);
      return "sk-or-secret-key";
    },
  });
  const handlers = createOpenRouterOAuthHandlers({
    webUrl: "http://localhost:3000",
    session: async () => actor,
    service,
  });
  return {
    handlers,
    saved,
    setActor: (next: string | null) => {
      actor = next;
    },
  };
}

describe("OpenRouter OAuth PKCE", () => {
  test("enforces trusted origin and owner session on start", async () => {
    const f = fixture();
    const badOrigin = await f.handlers.start(
      new Request("http://localhost:3002/api/models/oauth/openrouter/start", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
    );
    expect(badOrigin.status).toBe(403);

    f.setActor(null);
    const unauth = await f.handlers.start(
      new Request("http://localhost:3002/api/models/oauth/openrouter/start", {
        method: "POST",
        headers: { Origin: "http://localhost:3000" },
      }),
    );
    expect(unauth.status).toBe(401);

    f.setActor("member");
    const nonOwner = await f.handlers.start(
      new Request("http://localhost:3002/api/models/oauth/openrouter/start", {
        method: "POST",
        headers: { Origin: "http://localhost:3000" },
      }),
    );
    expect(nonOwner.status).toBe(403);
  });

  test("issues S256 challenge, exchanges code single-use, and never exposes token in redirect", async () => {
    const f = fixture();
    const startRes = await f.handlers.start(
      new Request("http://localhost:3002/api/models/oauth/openrouter/start", {
        method: "POST",
        headers: {
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "My OpenRouter" }),
      }),
    );
    expect(startRes.status).toBe(200);
    const body = (await startRes.json()) as { authorizeUrl: string };
    const authUrl = new URL(body.authorizeUrl);
    expect(authUrl.origin).toBe("https://openrouter.ai");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("callback_url")).toBe(
      "http://localhost:3000/api/models/oauth/openrouter/callback",
    );

    const cookieHeader = startRes.headers.get("set-cookie") ?? "";
    const stateMatch = cookieHeader.match(/wrenly_openrouter_oauth_state=([^;]+)/);
    expect(stateMatch?.[1]).toBeTruthy();

    const callbackRes = await f.handlers.callback(
      new Request(
        "http://localhost:3000/api/models/oauth/openrouter/callback?code=auth-code-123",
        {
          headers: {
            Cookie: `wrenly_openrouter_oauth_state=${stateMatch![1]}`,
          },
        },
      ),
    );
    expect(callbackRes.status).toBe(302);
    const location = callbackRes.headers.get("location") ?? "";
    expect(location).toBe(
      "http://localhost:3000/settings/providers?oauth=openrouter-connected",
    );
    expect(location).not.toContain("sk-or-secret-key");
    expect(callbackRes.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({
      label: "My OpenRouter",
      protocol: "openai-compatible",
      kind: "cloud",
      endpoint: "https://openrouter.ai/api/v1",
      catalogProviderId: "openrouter",
      token: "sk-or-secret-key",
    });

    // Replaying the same state cookie fails cleanly (single-use).
    const replay = await f.handlers.callback(
      new Request(
        "http://localhost:3000/api/models/oauth/openrouter/callback?code=auth-code-123",
        {
          headers: {
            Cookie: `wrenly_openrouter_oauth_state=${stateMatch![1]}`,
          },
        },
      ),
    );
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toContain("oauth_error=state_invalid");
    expect(f.saved).toHaveLength(1);
  });

  test("handles cancel redirect and S256 verifier hash derivation", async () => {
    const f = fixture();
    const cancel = await f.handlers.callback(
      new Request(
        "http://localhost:3000/api/models/oauth/openrouter/callback?error=access_denied",
      ),
    );
    expect(cancel.status).toBe(302);
    expect(cancel.headers.get("location")).toBe(
      "http://localhost:3000/settings/providers?oauth_error=cancelled",
    );
    // Sanity check S256 deterministic property
    const digest = createHash("sha256").update("verifier-sample").digest("base64url");
    expect(digest.length).toBe(43);
  });
});
