// COMPONENT: OpenRouter OAuth PKCE service
// PURPOSE: Issue single-use PKCE authorization challenges and exchange callback codes into encrypted provider connections.
// INPUTS: Owner actor ID, optional label, single-use state cookie, and callback authorization code.
// OUTPUTS: OpenRouter authorization URL and created provider connection ID/version without returning plaintext keys.
// STEPS: Verify owner, generate S256 verifier/challenge, exchange code via destination-pinned HTTPS POST, encrypt and save.
// EDGE CASES: Expired/replayed state or mismatched owner session is rejected; concurrent bounds evict oldest pending state.
// ERROR STATES: Redirects, HTTP failures, oversized replies, or invalid JSON reject safely without partial saves.

import { createHash, randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { z } from "zod";
import { resolveProviderDestination } from "../transport/provider-destination";
import { ProviderConnectionError } from "../configuration/provider-connection-store";

export const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export const OPENROUTER_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";
export const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1";
export const OPENROUTER_STATE_COOKIE = "wrenly_openrouter_oauth_state";
export const OPENROUTER_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 64;
const EXCHANGE_TIMEOUT_MS = 10_000;
const MAX_EXCHANGE_BYTES = 64 * 1024;
const MAX_CODE_LENGTH = 2048;

const ExchangeResponseSchema = z.object({
  key: z.string().trim().min(1).max(8192),
});

interface PendingPkceState {
  actorId: string;
  codeVerifier: string;
  label: string;
  expiresAt: number;
}

export class OpenRouterOAuthError extends Error {
  constructor(
    public readonly reason:
      | "state_invalid"
      | "owner_mismatch"
      | "exchange_failed",
    message: string,
  ) {
    super(message);
    this.name = "OpenRouterOAuthError";
  }
}

export interface OpenRouterPkceService {
  start: (
    actorId: string,
    rawLabel?: string,
  ) => Promise<{ state: string; authorizeUrl: string }>;
  exchange: (
    actorId: string,
    stateCookie: string | null,
    code: string,
  ) => Promise<{ id: string; version: string }>;
}

/** Exchanges an OpenRouter PKCE code server-side using a pinned HTTPS lookup with redirects disabled. */
export async function exchangeOpenRouterCode(input: {
  code: string;
  codeVerifier: string;
}): Promise<string> {
  const signal = AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
  const destination = await resolveProviderDestination(
    OPENROUTER_EXCHANGE_URL,
    "cloud",
    undefined,
    signal,
  );
  const url = new URL(OPENROUTER_EXCHANGE_URL);
  const body = JSON.stringify({
    code: input.code,
    code_verifier: input.codeVerifier,
    code_challenge_method: "S256",
  });
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finishResolve = (key: string): void => {
      if (settled) return;
      settled = true;
      resolve(key);
    };
    const finishReject = (reason: unknown): void => {
      if (settled) return;
      settled = true;
      reject(reason);
    };
    const req = httpsRequest(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        agent: false,
        family: destination.family,
        lookup: (_hostname, options, callback) => {
          if (options.all)
            callback(null, [
              { address: destination.address, family: destination.family },
            ]);
          else callback(null, destination.address, destination.family);
        },
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finishReject(
            new OpenRouterOAuthError(
              "exchange_failed",
              "OpenRouter redirected during OAuth key exchange.",
            ),
          );
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          finishReject(
            new OpenRouterOAuthError(
              "exchange_failed",
              "OpenRouter could not verify the authorization code.",
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_EXCHANGE_BYTES) {
            res.destroy();
            finishReject(
              new OpenRouterOAuthError(
                "exchange_failed",
                "OpenRouter OAuth response exceeds the supported size.",
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.once("end", () => {
          try {
            const parsed = ExchangeResponseSchema.safeParse(
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
            );
            if (!parsed.success) {
              finishReject(
                new OpenRouterOAuthError(
                  "exchange_failed",
                  "OpenRouter returned an invalid key exchange payload.",
                ),
              );
              return;
            }
            finishResolve(parsed.data.key);
          } catch {
            finishReject(
              new OpenRouterOAuthError(
                "exchange_failed",
                "OpenRouter returned unreadable JSON during key exchange.",
              ),
            );
          }
        });
        res.once("error", () =>
          finishReject(
            new OpenRouterOAuthError(
              "exchange_failed",
              "OpenRouter OAuth key exchange ended unexpectedly.",
            ),
          ),
        );
      },
    );
    req.once("error", () =>
      finishReject(
        new OpenRouterOAuthError(
          "exchange_failed",
          "Could not reach OpenRouter to finish connecting.",
        ),
      ),
    );
    req.end(body);
  });
}

/** Coordinates single-use PKCE challenge generation and encrypted provider storage for OpenRouter. */
export function createOpenRouterPkceService(dependencies: {
  webUrl: string;
  owner: (actorId: string) => Promise<void>;
  destination: (endpoint: string, kind: "local" | "cloud") => Promise<unknown>;
  saveConnection: (
    actorId: string,
    input: {
      requestId: string;
      label: string;
      protocol: "openai-compatible";
      kind: "cloud";
      endpoint: string;
      catalogProviderId: "openrouter";
      token: string;
    },
  ) => Promise<{ id: string; version: string }>;
  exchangeCode?: (input: {
    code: string;
    codeVerifier: string;
  }) => Promise<string>;
  now?: () => number;
}): OpenRouterPkceService {
  const pending = new Map<string, PendingPkceState>();
  const now = dependencies.now ?? (() => Date.now());
  const prune = (): void => {
    const current = now();
    for (const [key, value] of pending) {
      if (current >= value.expiresAt) pending.delete(key);
    }
    while (pending.size >= MAX_PENDING_STATES) {
      const oldest = pending.keys().next().value;
      if (!oldest) break;
      pending.delete(oldest);
    }
  };

  return {
    start: async (actorId, rawLabel) => {
      await dependencies.owner(actorId);
      prune();
      const state = randomBytes(32).toString("hex");
      const codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      const label =
        typeof rawLabel === "string" && rawLabel.trim()
          ? rawLabel.trim().slice(0, 100)
          : "OpenRouter";
      pending.set(state, {
        actorId,
        codeVerifier,
        label,
        expiresAt: now() + OPENROUTER_STATE_TTL_MS,
      });
      const callbackUrl = new URL(
        "/api/models/oauth/openrouter/callback",
        dependencies.webUrl,
      ).href;
      const authorizeUrl = `${OPENROUTER_AUTH_URL}?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`;
      return { state, authorizeUrl };
    },
    exchange: async (actorId, stateCookie, code) => {
      await dependencies.owner(actorId);
      if (!stateCookie) {
        throw new OpenRouterOAuthError(
          "state_invalid",
          "OpenRouter authorization state is missing or expired.",
        );
      }
      const entry = pending.get(stateCookie);
      pending.delete(stateCookie);
      if (!entry || now() >= entry.expiresAt) {
        throw new OpenRouterOAuthError(
          "state_invalid",
          "OpenRouter authorization expired.",
        );
      }
      if (entry.actorId !== actorId) {
        throw new OpenRouterOAuthError(
          "owner_mismatch",
          "Only the owner who started connecting OpenRouter can finish it.",
        );
      }
      const trimmedCode = code.trim();
      if (!trimmedCode || trimmedCode.length > MAX_CODE_LENGTH) {
        throw new OpenRouterOAuthError(
          "exchange_failed",
          "OpenRouter did not return a valid authorization code.",
        );
      }
      const key = await (
        dependencies.exchangeCode ?? exchangeOpenRouterCode
      )({
        code: trimmedCode,
        codeVerifier: entry.codeVerifier,
      });
      await dependencies.destination(OPENROUTER_ENDPOINT, "cloud");
      try {
        return await dependencies.saveConnection(actorId, {
          requestId: crypto.randomUUID(),
          label: entry.label,
          protocol: "openai-compatible",
          kind: "cloud",
          endpoint: OPENROUTER_ENDPOINT,
          catalogProviderId: "openrouter",
          token: key,
        });
      } catch (error) {
        if (error instanceof ProviderConnectionError) throw error;
        throw new OpenRouterOAuthError(
          "exchange_failed",
          "Could not save the OpenRouter connection.",
        );
      }
    },
  };
}
