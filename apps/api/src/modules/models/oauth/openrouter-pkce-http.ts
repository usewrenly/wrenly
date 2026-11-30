// COMPONENT: OpenRouter OAuth PKCE HTTP handlers
// PURPOSE: Start PKCE authorization with trusted-origin CSRF checks and handle callback redirects safely.
// INPUTS: Authenticated owner HTTP requests for /start and /callback.
// OUTPUTS: JSON authorizeUrl (with HttpOnly state cookie) or sanitized 302 redirect back to Settings → Providers.
// STEPS: Verify origin/session, issue challenge or pop single-use cookie, always clear cookie on callback, redirect safely.
// EDGE CASES: Missing session, invalid JSON body, user cancel query param, or replayed callback.
// ERROR STATES: Redirects with fixed safe error slugs; credentials and raw provider errors never enter URLs or logs.

import { ProviderConnectionError } from "../configuration/provider-connection-store";
import {
  OPENROUTER_STATE_COOKIE,
  OPENROUTER_STATE_TTL_MS,
  OpenRouterOAuthError,
  type OpenRouterPkceService,
} from "./openrouter-pkce";

const MAX_BODY_BYTES = 4096;
const HEADERS = { "Cache-Control": "no-store, private" };

export interface OpenRouterOAuthHandlers {
  start: (request: Request) => Promise<Response>;
  callback: (request: Request) => Promise<Response>;
}

function readCookie(headers: Headers, name: string): string | null {
  const raw = headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function cookieAttributes(webUrl: string, maxAgeSeconds: number): string {
  const secure = new URL(webUrl).protocol === "https:" ? "; Secure" : "";
  return `HttpOnly; SameSite=Lax; Path=/api/models/oauth/openrouter/callback; Max-Age=${maxAgeSeconds}${secure}`;
}

function redirectToSettings(
  webUrl: string,
  query: string,
  clearCookie: string,
): Response {
  const target = new URL(`/settings/providers?${query}`, webUrl).href;
  return new Response(null, {
    status: 302,
    headers: {
      ...HEADERS,
      Location: target,
      "Set-Cookie": clearCookie,
    },
  });
}

async function readStartLabel(request: Request): Promise<string | undefined> {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        throw new ProviderConnectionError(
          400,
          "OpenRouter OAuth request exceeds the supported size.",
        );
      }
      chunks.push(next.value);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return undefined;
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProviderConnectionError(
        400,
        "Send a valid JSON object when starting OpenRouter OAuth.",
      );
    }
    const label = (parsed as { label?: unknown }).label;
    return typeof label === "string" ? label : undefined;
  } catch (error) {
    if (error instanceof ProviderConnectionError) throw error;
    throw new ProviderConnectionError(
      400,
      "Invalid JSON body for OpenRouter OAuth.",
    );
  } finally {
    reader.releaseLock();
  }
}

/** Exposes owner-gated start/callback handlers for OpenRouter OAuth PKCE. */
export function createOpenRouterOAuthHandlers(dependencies: {
  webUrl: string;
  session: (headers: Headers) => Promise<string | null>;
  service: OpenRouterPkceService;
}): OpenRouterOAuthHandlers {
  const trustedOrigin = new URL(dependencies.webUrl).origin;
  const clearCookie = `${OPENROUTER_STATE_COOKIE}=; ${cookieAttributes(dependencies.webUrl, 0)}`;

  return {
    start: async (request) => {
      try {
        if (request.headers.get("origin") !== trustedOrigin) {
          return Response.json(
            {
              error:
                "Open provider configuration from the trusted web address.",
            },
            { status: 403, headers: HEADERS },
          );
        }
        const actorId = await dependencies.session(request.headers);
        if (!actorId) {
          return Response.json(
            { error: "Sign in as the instance owner to connect OpenRouter." },
            { status: 401, headers: HEADERS },
          );
        }
        const label = await readStartLabel(request);
        const { state, authorizeUrl } = await dependencies.service.start(
          actorId,
          label,
        );
        const setCookie = `${OPENROUTER_STATE_COOKIE}=${state}; ${cookieAttributes(dependencies.webUrl, Math.floor(OPENROUTER_STATE_TTL_MS / 1000))}`;
        return Response.json(
          { authorizeUrl },
          {
            status: 200,
            headers: {
              ...HEADERS,
              "Set-Cookie": setCookie,
            },
          },
        );
      } catch (error) {
        if (error instanceof ProviderConnectionError) {
          return Response.json(
            { error: error.message },
            { status: error.status, headers: HEADERS },
          );
        }
        return Response.json(
          { error: "OpenRouter OAuth could not be started." },
          { status: 503, headers: HEADERS },
        );
      }
    },
    callback: async (request) => {
      const actorId = await dependencies.session(request.headers);
      if (!actorId) {
        return redirectToSettings(
          dependencies.webUrl,
          "oauth_error=auth_required",
          clearCookie,
        );
      }
      const url = new URL(request.url);
      if (url.searchParams.get("error")) {
        return redirectToSettings(
          dependencies.webUrl,
          "oauth_error=cancelled",
          clearCookie,
        );
      }
      const code = url.searchParams.get("code") ?? "";
      if (!code.trim()) {
        return redirectToSettings(
          dependencies.webUrl,
          "oauth_error=missing_code",
          clearCookie,
        );
      }
      const stateCookie = readCookie(request.headers, OPENROUTER_STATE_COOKIE);
      try {
        await dependencies.service.exchange(actorId, stateCookie, code);
        return redirectToSettings(
          dependencies.webUrl,
          "oauth=openrouter-connected",
          clearCookie,
        );
      } catch (error) {
        const reason =
          error instanceof OpenRouterOAuthError
            ? error.reason
            : error instanceof ProviderConnectionError && error.status === 403
              ? "owner_mismatch"
              : "exchange_failed";
        return redirectToSettings(
          dependencies.webUrl,
          `oauth_error=${encodeURIComponent(reason)}`,
          clearCookie,
        );
      }
    },
  };
}
