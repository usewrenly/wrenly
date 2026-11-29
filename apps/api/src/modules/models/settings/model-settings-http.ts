/**
 * Per-user model execution settings HTTP handlers.
 * Requires a verified Better Auth session on all operations and trusted Origin on writes.
 */
import { AccessDeniedError } from "../../auth/access/access-policy";
import { logger } from "../../../lib/logger";
import {
  DEFAULT_USER_TIMEOUT_SECONDS,
  UserModelSettingsError,
  UserModelSettingsInputSchema,
  readUserModelSettings,
  saveUserModelSettings,
} from "./model-settings-store";

const MAX_BODY_BYTES = 4096;
const BODY_TIMEOUT_MS = 5000;
const HEADERS = { "Cache-Control": "no-store, private", Vary: "Cookie" };

export interface ModelSettingsHandlers {
  get: (request: Request) => Promise<Response>;
  save: (request: Request) => Promise<Response>;
}

async function readJsonBody(request: Request): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/json"
  ) {
    throw new UserModelSettingsError(400, "Send model settings as JSON.");
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new UserModelSettingsError(400, "Model settings are required.");
  }
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, BODY_TIMEOUT_MS);
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        throw new UserModelSettingsError(413, "Model settings payload is too large.");
      }
      chunks.push(part.value);
    }
    if (expired) {
      throw new UserModelSettingsError(408, "Reading model settings timed out.");
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new UserModelSettingsError(400, "Model settings must be valid JSON.");
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createModelSettingsHandlers(dependencies: {
  webUrl: string;
  dataDirectory: string;
  userId: (headers: Headers) => Promise<string | null>;
  defaultTimeoutSeconds?: number;
}): ModelSettingsHandlers {
  const defaultTimeout =
    dependencies.defaultTimeoutSeconds ?? DEFAULT_USER_TIMEOUT_SECONDS;
  const trustedOrigin = new URL(dependencies.webUrl).origin;

  const handle =
    (write: boolean) =>
    async (request: Request): Promise<Response> => {
      try {
        const actorId = await dependencies.userId(request.headers);
        if (!actorId) {
          throw new UserModelSettingsError(401, "Sign in to manage model settings.");
        }
        if (write && request.headers.get("origin") !== trustedOrigin) {
          throw new UserModelSettingsError(
            403,
            "Save settings from this instance’s trusted web address.",
          );
        }
        if (!write) {
          const settings = await readUserModelSettings(
            dependencies.dataDirectory,
            actorId,
          );
          return Response.json(
            { settings, defaults: { timeoutSeconds: defaultTimeout } },
            { headers: HEADERS },
          );
        }
        const parsed = UserModelSettingsInputSchema.safeParse(
          await readJsonBody(request),
        );
        if (!parsed.success) {
          throw new UserModelSettingsError(
            400,
            "Choose valid reasoning effort, speed tier, output budget (1024–65536), and timeout (60–600s) settings.",
          );
        }
        const saved = await saveUserModelSettings(
          dependencies.dataDirectory,
          actorId,
          parsed.data,
        );
        return Response.json(
          { settings: saved, defaults: { timeoutSeconds: defaultTimeout } },
          { headers: HEADERS },
        );
      } catch (error) {
        if (error instanceof AccessDeniedError) {
          return Response.json({ error: error.message }, { status: 401 });
        }
        if (error instanceof UserModelSettingsError) {
          return Response.json(
            { error: error.message },
            { status: error.status, headers: HEADERS },
          );
        }
        logger.error("Model settings operation failed", {
          operation: write ? "save" : "read",
          errorName: error instanceof Error ? error.name : "Unknown",
        });
        return Response.json(
          { error: "Model settings could not be updated. Try again." },
          { status: 503, headers: HEADERS },
        );
      }
    };

  return { get: handle(false), save: handle(true) };
}
