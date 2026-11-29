// COMPONENT: User Model Settings Store
// PURPOSE: Persist per-user model tuning preferences (defaults vs explicit overrides) without schema migrations.
// INPUTS: WRENLY_DATA_DIR path, verified userId, validated UserModelSettings payload.
// OUTPUTS: Normalized UserModelSettings and resolved non-default inference overrides.
// STEPS: Bound file read, parse Zod record safely, update user entry, write atomically with 0600 mode.
// EDGE CASES: Missing/corrupt file falls back safely to defaults; >500 entries evicts oldest.
// ERROR STATES: Invalid payload throws UserModelSettingsError(400); unreadable disk falls back on read and throws on save.

import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const DEFAULT_USER_TIMEOUT_SECONDS = 300;
const SETTINGS_FILENAME = "model-settings.json";
const MAX_SETTINGS_FILE_BYTES = 512 * 1024;
const MAX_STORED_USERS = 500;

export const ReasoningEffortChoiceSchema = z.enum([
  "default",
  "low",
  "medium",
  "high",
  "xhigh",
]);
export const ServiceTierChoiceSchema = z.enum(["default", "fast"]);

export const UserModelSettingsInputSchema = z
  .object({
    useDefaults: z.boolean(),
    reasoningEffort: ReasoningEffortChoiceSchema.default("default"),
    serviceTier: ServiceTierChoiceSchema.default("default"),
    maxOutputTokens: z
      .number()
      .int()
      .min(1024)
      .max(65536)
      .nullable()
      .optional()
      .default(null),
    timeoutSeconds: z
      .number()
      .int()
      .min(60)
      .max(600)
      .nullable()
      .optional()
      .default(null),
  })
  .strict();

export type UserModelSettings = z.infer<typeof UserModelSettingsInputSchema>;

export const DEFAULT_USER_MODEL_SETTINGS: UserModelSettings = {
  useDefaults: true,
  reasoningEffort: "default",
  serviceTier: "default",
  maxOutputTokens: null,
  timeoutSeconds: null,
};

const StoredRecordSchema = z.object({
  version: z.literal(1),
  users: z.record(z.string(), UserModelSettingsInputSchema),
});

export interface EffectiveModelSettings {
  reasoningEffort?: "low" | "medium" | "high" | "xhigh";
  serviceTier?: "fast";
  maxOutputTokens?: number;
  timeoutSeconds?: number;
}

export class UserModelSettingsError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 408 | 413 | 503,
    message: string,
  ) {
    super(message);
    this.name = "UserModelSettingsError";
  }
}

async function readStore(
  dataDirectory: string,
): Promise<Record<string, UserModelSettings>> {
  const filePath = join(dataDirectory, SETTINGS_FILENAME);
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_SETTINGS_FILE_BYTES) return {};
    const parsed = StoredRecordSchema.safeParse(
      JSON.parse(await readFile(filePath, "utf8")) as unknown,
    );
    return parsed.success ? parsed.data.users : {};
  } catch {
    return {};
  }
}

/** Reads saved preferences for one signed-in user, defaulting to native model behavior. */
export async function readUserModelSettings(
  dataDirectory: string,
  userId: string | undefined,
): Promise<UserModelSettings> {
  if (!userId) return { ...DEFAULT_USER_MODEL_SETTINGS };
  const users = await readStore(dataDirectory);
  const existing = users[userId];
  return existing ? { ...existing } : { ...DEFAULT_USER_MODEL_SETTINGS };
}

/** Saves validated preferences for one user cleanly via atomic replace. */
export async function saveUserModelSettings(
  dataDirectory: string,
  userId: string,
  input: UserModelSettings,
): Promise<UserModelSettings> {
  const validated = UserModelSettingsInputSchema.parse(input);
  await mkdir(dataDirectory, { recursive: true });
  const users = await readStore(dataDirectory);
  // Delete and re-insert so most recently updated entries remain at the end.
  delete users[userId];
  users[userId] = validated;
  const keys = Object.keys(users);
  if (keys.length > MAX_STORED_USERS) {
    for (const staleKey of keys.slice(0, keys.length - MAX_STORED_USERS)) {
      delete users[staleKey];
    }
  }
  const filePath = join(dataDirectory, SETTINGS_FILENAME);
  const tempPath = join(
    dataDirectory,
    `.${SETTINGS_FILENAME}.${crypto.randomUUID()}.tmp`,
  );
  await writeFile(
    tempPath,
    JSON.stringify({ version: 1, users }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  await chmod(tempPath, 0o600);
  await rename(tempPath, filePath);
  return { ...validated };
}

/** Extracts only explicit non-default overrides when the user disables model defaults. */
export function resolveEffectiveModelSettings(
  settings: UserModelSettings,
): EffectiveModelSettings {
  if (settings.useDefaults) return {};
  return {
    ...(settings.reasoningEffort && settings.reasoningEffort !== "default"
      ? { reasoningEffort: settings.reasoningEffort }
      : {}),
    ...(settings.serviceTier && settings.serviceTier !== "default"
      ? { serviceTier: settings.serviceTier }
      : {}),
    ...(typeof settings.maxOutputTokens === "number"
      ? { maxOutputTokens: settings.maxOutputTokens }
      : {}),
    ...(typeof settings.timeoutSeconds === "number"
      ? { timeoutSeconds: settings.timeoutSeconds }
      : {}),
  };
}
