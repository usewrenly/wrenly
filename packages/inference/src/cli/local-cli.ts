// COMPONENT: Opt-in Local CLI Inference Adapter
// PURPOSE: Run read-only probes and bounded single-turn completions via signed-in host CLIs (codex, claude, gemini, agy).
// INPUTS: Fixed allowlisted CLI tool ID, OpenAI chat/completions Request payload, timeout/abort signals.
// OUTPUTS: Read-only probe readiness + suggested models, or OpenAI-shaped chat completion JSON Response.
// STEPS: Resolve fixed binary, validate/decode bounded data-URL images when supported, spawn in a private temp dir with allowlisted env, pipe prompt on stdin, bound output, clean up.
// EDGE CASES: Missing binary, unauthenticated CLI, abort/timeout kills subprocess and deletes temp dir, invalid/oversize images or unsupported CLI image parts rejected.
// ERROR STATES: Non-zero exit codes map safely to 401/429/404/502 JSON errors without leaking stderr or env values.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, basename } from "node:path";
import type { Readable, Writable } from "node:stream";
import { InferenceTransportError } from "../network/transport";

export const LOCAL_CLI_TOOLS = ["codex", "claude", "gemini", "agy"] as const;
export type LocalCliTool = (typeof LOCAL_CLI_TOOLS)[number];

export const LOCAL_CLI_LABELS: Record<LocalCliTool, string> = {
  codex: "Codex CLI (ChatGPT)",
  claude: "Claude Code CLI",
  gemini: "Gemini CLI",
  agy: "Antigravity CLI",
};

export const LOCAL_CLI_DEFAULT_MODELS: Record<LocalCliTool, readonly string[]> = {
  // Always keep "default" first so accounts use their configured CLI default unless overridden.
  codex: ["default"],
  claude: ["default", "sonnet", "opus", "haiku"],
  gemini: ["default"],
  agy: ["default"],
};

export const LOCAL_CLI_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export type LocalCliReasoningEffort =
  (typeof LOCAL_CLI_REASONING_EFFORTS)[number];

export const LOCAL_CLI_SERVICE_TIERS = ["fast"] as const;
export type LocalCliServiceTier = (typeof LOCAL_CLI_SERVICE_TIERS)[number];

export interface LocalCliModelInfo {
  id: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  supportsFastTier?: boolean;
}

const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const MAX_MODEL_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERED_MODELS = 50;
const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,120}$/;

function isSafeModelId(value: unknown): value is string {
  return (
    typeof value === "string" && SAFE_MODEL_ID_PATTERN.test(value.trim())
  );
}

function normalizeReasoningEffort(value: unknown): LocalCliReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (LOCAL_CLI_REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as LocalCliReasoningEffort)
    : undefined;
}

function normalizeServiceTier(value: unknown): LocalCliServiceTier | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (LOCAL_CLI_SERVICE_TIERS as readonly string[]).includes(normalized)
    ? (normalized as LocalCliServiceTier)
    : undefined;
}

async function readBoundedUtf8(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function appendUniqueModelInfo(
  target: LocalCliModelInfo[],
  seen: Set<string>,
  info: LocalCliModelInfo | null,
): void {
  if (!info || target.length >= MAX_DISCOVERED_MODELS || !isSafeModelId(info.id))
    return;
  const trimmed = info.id.trim();
  if (seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push({ ...info, id: trimmed });
}

function extractTopLevelTomlModel(toml: string): string | null {
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Stop at the first [section] table so nested settings cannot override the root model.
    if (line.startsWith("[")) break;
    const match = line.match(/^model\s*=\s*"([^"#\r\n]+)"/);
    if (match?.[1] && isSafeModelId(match[1])) {
      return match[1].trim();
    }
  }
  return null;
}

interface CodexCachedModelEntry {
  info: LocalCliModelInfo;
  visibility?: string;
  priority: number;
  index: number;
}

function extractCodexCachedModelDetails(rawJson: string): LocalCliModelInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rawModels = (parsed as { models?: unknown }).models;
  if (!Array.isArray(rawModels)) return [];

  const entries: CodexCachedModelEntry[] = [];
  for (let index = 0; index < rawModels.length; index++) {
    const item = rawModels[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as {
      slug?: unknown;
      visibility?: unknown;
      priority?: unknown;
      context_window?: unknown;
      effective_context_window_percent?: unknown;
      default_reasoning_level?: unknown;
      supported_reasoning_levels?: unknown;
      additional_speed_tiers?: unknown;
      service_tiers?: unknown;
    };
    if (!isSafeModelId(entry.slug)) continue;

    let contextWindow: number | undefined;
    if (
      typeof entry.context_window === "number" &&
      Number.isFinite(entry.context_window) &&
      entry.context_window > 0
    ) {
      const pct =
        typeof entry.effective_context_window_percent === "number" &&
        Number.isFinite(entry.effective_context_window_percent) &&
        entry.effective_context_window_percent > 0 &&
        entry.effective_context_window_percent <= 100
          ? entry.effective_context_window_percent
          : 100;
      contextWindow = Math.floor((entry.context_window * pct) / 100);
    }

    const reasoningEfforts: string[] = [];
    if (Array.isArray(entry.supported_reasoning_levels)) {
      for (const level of entry.supported_reasoning_levels) {
        if (
          level &&
          typeof level === "object" &&
          typeof (level as { effort?: unknown }).effort === "string"
        ) {
          const effort = (level as { effort: string }).effort.trim().toLowerCase();
          if (effort && !reasoningEfforts.includes(effort)) {
            reasoningEfforts.push(effort);
          }
        }
      }
    }

    const supportsFastTier =
      (Array.isArray(entry.additional_speed_tiers) &&
        entry.additional_speed_tiers.includes("fast")) ||
      (Array.isArray(entry.service_tiers) &&
        entry.service_tiers.some(
          (tier) =>
            tier &&
            typeof tier === "object" &&
            (tier as { id?: unknown }).id === "priority",
        ));

    const defaultReasoningEffort =
      typeof entry.default_reasoning_level === "string"
        ? entry.default_reasoning_level.trim().toLowerCase()
        : undefined;

    entries.push({
      info: {
        id: entry.slug.trim(),
        ...(contextWindow ? { contextWindow } : {}),
        ...(reasoningEfforts.length
          ? { supportsReasoning: true, reasoningEfforts }
          : {}),
        ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
        ...(supportsFastTier ? { supportsFastTier: true } : {}),
      },
      visibility:
        typeof entry.visibility === "string" ? entry.visibility : undefined,
      priority:
        typeof entry.priority === "number" && Number.isFinite(entry.priority)
          ? entry.priority
          : Number.MAX_SAFE_INTEGER,
      index,
    });
  }

  const listed = entries.filter((entry) => entry.visibility === "list");
  const visible =
    listed.length > 0
      ? listed
      : entries.filter((entry) => entry.visibility !== "hide");
  visible.sort((a, b) => a.priority - b.priority || a.index - b.index);
  return visible.map((entry) => entry.info);
}

const AGY_MODELS_TIMEOUT_MS = 10_000;
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*[a-zA-Z]/g;
const AGY_MODEL_LINE_PATTERN = /^([A-Za-z0-9._:@/-]{2,120})(?:\t+|\s{2,})(.+)$/;
const AGY_EMBEDDED_EFFORT_PATTERN = /-(?:low|medium|high|xhigh|max)$/i;

function isAgyRuntime(tool: LocalCliTool, binary: string): boolean {
  return tool === "agy" || (tool === "gemini" && basename(binary) === "agy");
}

/** Parses `agy models` stdout (stripping ANSI spinner frames) into bounded model entries. */
export function parseAgyModelsOutput(raw: string): LocalCliModelInfo[] {
  const details: LocalCliModelInfo[] = [];
  const seen = new Set<string>();
  const cleaned = raw.replace(ANSI_ESCAPE_PATTERN, "");
  for (const rawLine of cleaned.split(/[\r\n]+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(AGY_MODEL_LINE_PATTERN);
    if (match?.[1]) {
      appendUniqueModelInfo(details, seen, { id: match[1] });
    }
  }
  return details;
}

async function readAgyConfiguredModel(
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  if (!env.HOME) return null;
  const settingsRaw = await readBoundedUtf8(
    join(env.HOME, ".gemini", "antigravity-cli", "settings.json"),
    MAX_CONFIG_FILE_BYTES,
  );
  if (!settingsRaw) return null;
  try {
    const parsed = JSON.parse(settingsRaw) as { model?: unknown };
    if (typeof parsed.model === "string" && isSafeModelId(parsed.model)) {
      return parsed.model.trim();
    }
    if (
      parsed.model &&
      typeof parsed.model === "object" &&
      !Array.isArray(parsed.model)
    ) {
      const name = (parsed.model as { name?: unknown }).name;
      if (typeof name === "string" && isSafeModelId(name)) {
        return name.trim();
      }
    }
  } catch {
    /* Ignore unreadable Antigravity CLI settings. */
  }
  return null;
}

async function collectAgyModelDetails(
  binary: string | null,
  env: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<{ details: LocalCliModelInfo[]; exitCode: number | null }> {
  const details: LocalCliModelInfo[] = [];
  const seen = new Set<string>();
  appendUniqueModelInfo(details, seen, { id: "default" });

  const configured = await readAgyConfiguredModel(env);
  if (configured) {
    appendUniqueModelInfo(details, seen, { id: configured });
  }

  if (!binary) {
    return { details, exitCode: null };
  }

  const deadline = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(AGY_MODELS_TIMEOUT_MS)])
    : AbortSignal.timeout(AGY_MODELS_TIMEOUT_MS);
  const hostEnv = pickLocalCliHostEnv(env);
  const result = await runCliProcess({
    argv: [binary, "models"],
    env: hostEnv,
    signal: deadline,
  });
  if (result.exitCode === 0) {
    for (const item of parseAgyModelsOutput(result.stdout.toString("utf8"))) {
      appendUniqueModelInfo(details, seen, item);
    }
  }
  return { details, exitCode: result.exitCode };
}

/**
 * Discovers live model choices and capability metadata from local CLI config/caches.
 */
export async function discoverLocalCliModelDetails(
  tool: LocalCliTool,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { binaryOverride?: string; signal?: AbortSignal },
): Promise<LocalCliModelInfo[]> {
  const details: LocalCliModelInfo[] = [];
  const seen = new Set<string>();

  if (tool === "codex") {
    const codexHome =
      env.CODEX_HOME || (env.HOME ? join(env.HOME, ".codex") : null);
    let configuredModel: string | null = null;
    let cached: LocalCliModelInfo[] = [];
    if (codexHome) {
      const configToml = await readBoundedUtf8(
        join(codexHome, "config.toml"),
        MAX_CONFIG_FILE_BYTES,
      );
      if (configToml) {
        configuredModel = extractTopLevelTomlModel(configToml);
      }
      const cacheJson = await readBoundedUtf8(
        join(codexHome, "models_cache.json"),
        MAX_MODEL_CACHE_BYTES,
      );
      if (cacheJson) {
        cached = extractCodexCachedModelDetails(cacheJson);
      }
    }
    const defaultSource =
      (configuredModel
        ? cached.find((entry) => entry.id === configuredModel)
        : undefined) ?? cached[0];
    appendUniqueModelInfo(details, seen, {
      ...(defaultSource ?? {}),
      id: "default",
    });
    if (configuredModel) {
      const matched = cached.find((entry) => entry.id === configuredModel);
      appendUniqueModelInfo(details, seen, matched ?? { id: configuredModel });
    }
    for (const item of cached) {
      appendUniqueModelInfo(details, seen, item);
    }
    return details;
  }

  const binary =
    options?.binaryOverride ?? resolveLocalCliBinary(tool, env);
  if (tool === "agy" || (tool === "gemini" && binary && isAgyRuntime(tool, binary))) {
    try {
      const collected = await collectAgyModelDetails(binary, env, options?.signal);
      return collected.details;
    } catch {
      appendUniqueModelInfo(details, seen, { id: "default" });
      const configured = await readAgyConfiguredModel(env);
      if (configured) appendUniqueModelInfo(details, seen, { id: configured });
      return details;
    }
  }

  appendUniqueModelInfo(details, seen, { id: "default" });

  if (tool === "claude") {
    const claudeDir =
      env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : null);
    if (claudeDir) {
      const settingsRaw = await readBoundedUtf8(
        join(claudeDir, "settings.json"),
        MAX_CONFIG_FILE_BYTES,
      );
      if (settingsRaw) {
        try {
          const parsed = JSON.parse(settingsRaw) as { model?: unknown };
          if (typeof parsed.model === "string") {
            appendUniqueModelInfo(details, seen, { id: parsed.model });
          }
        } catch {
          /* Ignore unreadable settings; aliases below remain usable. */
        }
      }
    }
    for (const alias of LOCAL_CLI_DEFAULT_MODELS.claude) {
      appendUniqueModelInfo(details, seen, { id: alias });
    }
    return details;
  }

  const geminiDir =
    env.GEMINI_CLI_HOME || (env.HOME ? join(env.HOME, ".gemini") : null);
  if (geminiDir) {
    const settingsRaw = await readBoundedUtf8(
      join(geminiDir, "settings.json"),
      MAX_CONFIG_FILE_BYTES,
    );
    if (settingsRaw) {
      try {
        const parsed = JSON.parse(settingsRaw) as { model?: unknown };
        if (typeof parsed.model === "string") {
          appendUniqueModelInfo(details, seen, { id: parsed.model });
        } else if (
          parsed.model &&
          typeof parsed.model === "object" &&
          !Array.isArray(parsed.model)
        ) {
          const name = (parsed.model as { name?: unknown }).name;
          if (typeof name === "string") {
            appendUniqueModelInfo(details, seen, { id: name });
          }
        }
      } catch {
        /* Ignore unreadable settings; "default" remains available. */
      }
    }
  }
  return details;
}

/**
 * Discovers live model choices from local CLI configuration and caches instead of
 * relying on hardcoded slugs that become obsolete across CLI versions and accounts.
 */
export async function discoverLocalCliModels(
  tool: LocalCliTool,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string[]> {
  const details = await discoverLocalCliModelDetails(tool, env);
  return details.map((entry) => entry.id);
}

// Host CLI auth lives in the user's home/XDG config directories, never in Wrenly app secrets.
export const LOCAL_CLI_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TMPDIR",
] as const;

const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_CLI_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 64 * 1024;
const MAX_CLI_IMAGE_COUNT = 4;
const MAX_CLI_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CLI_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_DATA_URL_PATTERN =
  /^data:(image\/(?:webp|png|jpeg|gif));base64,([A-Za-z0-9+/=\s]+)$/;
type SupportedCliImageMime =
  | "image/webp"
  | "image/png"
  | "image/jpeg"
  | "image/gif";
const IMAGE_MIME_TO_EXT: Record<SupportedCliImageMime, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
};
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = 200;
const CODEX_EXIT_GRACE_MS = 1_500;

export function isLocalCliTool(value: unknown): value is LocalCliTool {
  return (
    typeof value === "string" &&
    (LOCAL_CLI_TOOLS as readonly string[]).includes(value)
  );
}

export function localCliEndpoint(tool: LocalCliTool): string {
  return `cli://${tool}`;
}

export function parseLocalCliTool(endpoint: string): LocalCliTool | null {
  for (const tool of LOCAL_CLI_TOOLS) {
    if (endpoint === localCliEndpoint(tool)) return tool;
  }
  return null;
}

/** Extracts only host CLI login/runtime environment variables, excluding Wrenly control-plane secrets. */
export function pickLocalCliHostEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of LOCAL_CLI_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) picked[key] = value;
  }
  return picked;
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableName(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  if (env.HOME) {
    const candidate = join(env.HOME, ".local", "bin", name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Resolves only a fixed allowlisted CLI executable from PATH or ~/.local/bin, with gemini -> agy fallback. */
export function resolveLocalCliBinary(
  tool: LocalCliTool,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const direct = resolveExecutableName(tool, env);
  if (direct) return direct;
  if (tool === "gemini") return resolveExecutableName("agy", env);
  return null;
}

function killTree(pid: number | undefined, signal: "SIGTERM" | "SIGKILL"): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* Already exited. */
    }
  }
}

interface CodexJsonUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

interface CodexJsonParsedResult {
  agentMessageText?: string;
  turnCompleted: boolean;
  turnFailedMessage?: string;
  usage?: CodexJsonUsage;
}

async function runCliProcess(input: {
  argv: [string, ...string[]];
  cwd?: string;
  env: Record<string, string>;
  stdinText?: string;
  signal: AbortSignal;
  codexJsonMode?: boolean;
}): Promise<{
  exitCode: number;
  stdout: Buffer;
  stderr: string;
  codexJson?: CodexJsonParsedResult;
}> {
  const [command, ...args] = input.argv;
  return await new Promise<{
    exitCode: number;
    stdout: Buffer;
    stderr: string;
    codexJson?: CodexJsonParsedResult;
  }>(
    (resolve, reject) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let postCompletionTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcessByStdio<Writable, Readable, Readable>;
      const codexState: CodexJsonParsedResult = { turnCompleted: false };
      let jsonLineBuffer = "";

      const clearTimers = (): void => {
        if (killTimer) clearTimeout(killTimer);
        if (postCompletionTimer) clearTimeout(postCompletionTimer);
      };
      const finishError = (err: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        input.signal.removeEventListener("abort", onAbort);
        reject(err);
      };
      const finishOk = (
        exitCode: number,
        stdout: Buffer,
        stderr: string,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        input.signal.removeEventListener("abort", onAbort);
        resolve({
          exitCode,
          stdout,
          stderr,
          ...(input.codexJsonMode ? { codexJson: codexState } : {}),
        });
      };
      const onAbort = (): void => {
        killTree(child?.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killTree(child?.pid, "SIGKILL");
        }, KILL_GRACE_MS);
        finishError(
          new InferenceTransportError(
            "Inference was cancelled or reached its deadline.",
          ),
        );
      };
      if (input.signal.aborted) {
        reject(
          new InferenceTransportError(
            "Inference was cancelled or reached its deadline.",
          ),
        );
        return;
      }
      child = spawn(command, args, {
        cwd: input.cwd,
        env: input.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      input.signal.addEventListener("abort", onAbort, { once: true });

      const outChunks: Buffer[] = [];
      let outBytes = 0;
      const errChunks: Buffer[] = [];
      let errBytes = 0;

      const processJsonLine = (rawLine: string): void => {
        const line = rawLine.trim();
        if (!line) return;
        let ev: unknown;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (!ev || typeof ev !== "object" || Array.isArray(ev)) return;
        const record = ev as {
          type?: unknown;
          item?: { type?: unknown; text?: unknown };
          usage?: {
            input_tokens?: unknown;
            cached_input_tokens?: unknown;
            output_tokens?: unknown;
            reasoning_output_tokens?: unknown;
          };
          error?: { message?: unknown };
          message?: unknown;
        };
        if (
          record.type === "item.completed" &&
          record.item?.type === "agent_message" &&
          typeof record.item.text === "string"
        ) {
          codexState.agentMessageText = record.item.text;
        } else if (record.type === "turn.failed") {
          const msg =
            typeof record.error?.message === "string"
              ? record.error.message
              : typeof record.message === "string"
                ? record.message
                : undefined;
          if (msg) codexState.turnFailedMessage = msg;
        } else if (record.type === "turn.completed") {
          codexState.turnCompleted = true;
          if (record.usage && typeof record.usage === "object") {
            codexState.usage = {
              ...(typeof record.usage.input_tokens === "number"
                ? { input_tokens: record.usage.input_tokens }
                : {}),
              ...(typeof record.usage.cached_input_tokens === "number"
                ? { cached_input_tokens: record.usage.cached_input_tokens }
                : {}),
              ...(typeof record.usage.output_tokens === "number"
                ? { output_tokens: record.usage.output_tokens }
                : {}),
              ...(typeof record.usage.reasoning_output_tokens === "number"
                ? { reasoning_output_tokens: record.usage.reasoning_output_tokens }
                : {}),
            };
          }
          // Codex CLI occasionally lingers after emitting turn.completed and writing -o;
          // force-close the group after a brief grace window once output is complete.
          if (!postCompletionTimer) {
            postCompletionTimer = setTimeout(() => {
              if (settled) return;
              killTree(child?.pid, "SIGTERM");
              setTimeout(() => killTree(child?.pid, "SIGKILL"), KILL_GRACE_MS);
              finishOk(
                0,
                Buffer.concat(outChunks),
                Buffer.concat(errChunks).toString("utf8"),
              );
            }, CODEX_EXIT_GRACE_MS);
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > MAX_CLI_OUTPUT_BYTES) {
          killTree(child.pid, "SIGKILL");
          finishError(
            new InferenceTransportError(
              "The inference response exceeds its supported size.",
            ),
          );
          return;
        }
        outChunks.push(chunk);
        if (input.codexJsonMode) {
          jsonLineBuffer += chunk.toString("utf8");
          const lines = jsonLineBuffer.split("\n");
          jsonLineBuffer = lines.pop() ?? "";
          for (const line of lines) processJsonLine(line);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (errBytes < MAX_CLI_STDERR_BYTES) {
          errBytes += chunk.length;
          errChunks.push(chunk);
        }
      });
      child.once("error", (err) => {
        finishError(
          new InferenceTransportError(
            input.signal.aborted
              ? "Inference was cancelled or reached its deadline."
              : `The local CLI process failed: ${err.message}`,
          ),
        );
      });
      child.once("close", (code) => {
        if (input.codexJsonMode && jsonLineBuffer.trim()) {
          processJsonLine(jsonLineBuffer);
          jsonLineBuffer = "";
        }
        if (input.signal.aborted) {
          finishError(
            new InferenceTransportError(
              "Inference was cancelled or reached its deadline.",
            ),
          );
          return;
        }
        finishOk(
          code ?? 1,
          Buffer.concat(outChunks),
          Buffer.concat(errChunks).toString("utf8"),
        );
      });
      child.stdin.once("error", () => {
        /* Ignore EPIPE if process exits quickly. */
      });
      if (input.stdinText !== undefined) {
        child.stdin.end(input.stdinText, "utf8");
      } else {
        child.stdin.end();
      }
    },
  );
}

/** Checks CLI installation and host sign-in state without initiating model inference. */
export async function probeLocalCli(
  tool: LocalCliTool,
  signal?: AbortSignal,
  options?: {
    binaryOverride?: string;
    env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<{
  state: "ready" | "error";
  models: string[];
  modelDetails?: LocalCliModelInfo[];
  error?: { message: string };
}> {
  const envSource = options?.env ?? process.env;
  const hostEnv = pickLocalCliHostEnv(options?.env);
  const binary =
    options?.binaryOverride ?? resolveLocalCliBinary(tool, envSource);
  if (!binary) {
    return {
      state: "error",
      models: [],
      error: {
        message:
          tool === "gemini"
            ? "Gemini CLI is not installed on the Wrenly host. Install `gemini` or `agy` (Antigravity CLI) and sign in, then check again."
            : `${LOCAL_CLI_LABELS[tool]} is not installed on the Wrenly host. Install \`${tool}\` and sign in, then check again.`,
      },
    };
  }
  const agyMode = isAgyRuntime(tool, binary);
  const timeoutMs = agyMode ? AGY_MODELS_TIMEOUT_MS : PROBE_TIMEOUT_MS;
  const deadline = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  if (agyMode) {
    try {
      const collected = await collectAgyModelDetails(binary, hostEnv, deadline);
      if (collected.exitCode !== 0) {
        return {
          state: "error",
          models: [],
          error: {
            message: `${LOCAL_CLI_LABELS[tool]} could not be verified on this host. Run \`agy\` on the server to sign in, then check again.`,
          },
        };
      }
      return {
        state: "ready",
        models: collected.details.map((item) => item.id),
        modelDetails: collected.details,
      };
    } catch (error) {
      return {
        state: "error",
        models: [],
        error: {
          message: deadline.aborted
            ? `${LOCAL_CLI_LABELS[tool]} check timed out.`
            : error instanceof Error
              ? error.message
              : `${LOCAL_CLI_LABELS[tool]} check failed.`,
        },
      };
    }
  }
  const argv: [string, ...string[]] =
    tool === "codex" ? [binary, "login", "status"] : [binary, "--version"];
  try {
    const result = await runCliProcess({ argv, env: hostEnv, signal: deadline });
    const combined = `${result.stdout.toString("utf8")}\n${result.stderr}`;
    if (
      result.exitCode !== 0 ||
      (tool === "codex" && /not logged in|logged out/i.test(combined))
    ) {
      return {
        state: "error",
        models: [],
        error: {
          message:
            tool === "codex"
              ? "Codex CLI is installed, but not signed in on this host. Run `codex login` on the server, then check again."
              : `${LOCAL_CLI_LABELS[tool]} could not be verified on this host. Sign in with \`${tool}\` and check again.`,
        },
      };
    }
    const modelDetails = await discoverLocalCliModelDetails(tool, hostEnv);
    return {
      state: "ready",
      models: modelDetails.map((item) => item.id),
      modelDetails,
    };
  } catch (error) {
    return {
      state: "error",
      models: [],
      error: {
        message:
          deadline.aborted
            ? `${LOCAL_CLI_LABELS[tool]} check timed out.`
            : error instanceof Error
              ? error.message
              : `${LOCAL_CLI_LABELS[tool]} check failed.`,
      },
    };
  }
}

interface CliDecodedImage {
  fileName: string;
  bytes: Buffer;
}

function matchesImageSignature(
  mime: SupportedCliImageMime,
  bytes: Buffer,
): boolean {
  if (mime === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  if (mime === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  }
  if (mime === "image/gif") {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString("ascii");
    return header === "GIF87a" || header === "GIF89a";
  }
  return false;
}

function decodeCliImageDataUrl(rawUrl: unknown): {
  mime: SupportedCliImageMime;
  ext: string;
  bytes: Buffer;
} {
  if (typeof rawUrl !== "string") {
    throw new InferenceTransportError("Image attachment URL is invalid.");
  }
  const match = rawUrl.match(IMAGE_DATA_URL_PATTERN);
  if (!match?.[1] || !match[2]) {
    throw new InferenceTransportError(
      "Local CLI image attachments must be base64 data URLs (PNG, JPEG, WebP, or GIF).",
    );
  }
  const mime = match[1] as SupportedCliImageMime;
  const cleaned = match[2].replace(/\s+/g, "");
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
  ) {
    throw new InferenceTransportError("Image attachment data is malformed.");
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.toString("base64") !== cleaned) {
    throw new InferenceTransportError("Image attachment data is malformed.");
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_CLI_IMAGE_BYTES) {
    throw new InferenceTransportError(
      "Image attachment size exceeds the supported limit.",
    );
  }
  if (!matchesImageSignature(mime, bytes)) {
    throw new InferenceTransportError(
      "Image attachment bytes do not match the declared media type.",
    );
  }
  return {
    mime,
    ext: IMAGE_MIME_TO_EXT[mime],
    bytes,
  };
}

function prepareCliPromptAndImages(
  messages: unknown,
  options: {
    requireJsonObject: boolean;
    mode: "agy" | "codex" | "plain";
    supportsImages: boolean;
  },
): { prompt: string; images: CliDecodedImage[] } {
  if (!Array.isArray(messages) || !messages.length) {
    throw new InferenceTransportError("Inference messages are required.");
  }
  const sections: string[] = [];
  const images: CliDecodedImage[] = [];
  let totalImageBytes = 0;

  for (const entry of messages) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InferenceTransportError("Inference message entry is invalid.");
    }
    const msg = entry as { role?: unknown; content?: unknown };
    const role = typeof msg.role === "string" ? msg.role.toUpperCase() : "USER";
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as {
          type?: unknown;
          text?: unknown;
          image_url?: { url?: unknown };
        };
        if (p.type === "image_url") {
          if (!options.supportsImages) {
            throw new InferenceTransportError(
              "This local CLI provider does not support image attachments.",
            );
          }
          if (images.length >= MAX_CLI_IMAGE_COUNT) {
            throw new InferenceTransportError(
              "Attach up to four images per request.",
            );
          }
          const decoded = decodeCliImageDataUrl(p.image_url?.url);
          if (totalImageBytes + decoded.bytes.byteLength > MAX_CLI_TOTAL_IMAGE_BYTES) {
            throw new InferenceTransportError(
              "Combined image attachments exceed the supported size.",
            );
          }
          totalImageBytes += decoded.bytes.byteLength;
          const index = images.length + 1;
          const fileName = `attachment-${index}.${decoded.ext}`;
          images.push({ fileName, bytes: decoded.bytes });
          parts.push(
            options.mode === "agy"
              ? `[Attached image ${index}: ./${fileName}]`
              : `[Attached image ${index}: ${fileName}]`,
          );
          continue;
        }
        if (typeof p.text === "string") parts.push(p.text);
      }
      text = parts.join("\n");
    } else {
      throw new InferenceTransportError("Inference message content is invalid.");
    }
    sections.push(`[${role}]\n${text}`);
  }
  let prompt = sections.join("\n\n");
  if (options.mode === "agy" && images.length > 0) {
    const fileList = images.map((img) => `./${img.fileName}`).join(", ");
    prompt +=
      `\n\nEXECUTION NOTE: First call view_file on each attached local image file in the current working directory (${fileList}) so you can inspect the visual reference directly, then respond in a single message without running shell commands or reading any other files.`;
  } else if (options.mode === "codex" || options.mode === "agy") {
    prompt +=
      "\n\nEXECUTION NOTE: Respond directly in a single message without running shell commands or inspecting the filesystem.";
  }
  if (options.requireJsonObject) {
    prompt +=
      "\n\nOUTPUT REQUIREMENT: Return ONLY one valid JSON object. No markdown code fences, no prose before or after.";
  }
  return { prompt, images };
}

function classifyCliStderrStatus(stderr: string): 401 | 404 | 429 | 502 {
  if (/not logged in|unauthorized|authentication|invalid api key|login required/i.test(stderr))
    return 401;
  if (/rate limit|quota|too many requests|\b429\b/i.test(stderr)) return 429;
  if (/not supported|model.*not found|unknown model/i.test(stderr)) return 404;
  return 502;
}

function unwrapSingleJsonFence(text: string): string {
  const match = text.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/);
  return match?.[1] !== undefined ? match[1].trim() : text;
}

interface AgyParsedStreamResult {
  response?: string;
  status?: string;
  error?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

/** Extracts text response, terminal status, error, and token usage from `agy --output-format stream-json`. */
export function parseAgyStreamJsonOutput(raw: string): AgyParsedStreamResult {
  const deltas: string[] = [];
  let lastResponseStepIndex: number | undefined;
  let status: string | undefined;
  let resultResponse: string | undefined;
  let error: string | undefined;
  let usage: AgyParsedStreamResult["usage"];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as {
      event?: unknown;
      step_update?: {
        step_index?: unknown;
        step_type?: unknown;
        text_delta?: unknown;
      };
      result?: {
        status?: unknown;
        response?: unknown;
        error?: unknown;
        usage?: {
          input_tokens?: unknown;
          output_tokens?: unknown;
          total_tokens?: unknown;
        };
      };
    };
    if (
      record.event === "step_update" &&
      record.step_update?.step_type === "agent_response" &&
      typeof record.step_update.text_delta === "string"
    ) {
      if (
        typeof record.step_update.step_index === "number" &&
        record.step_update.step_index !== lastResponseStepIndex
      ) {
        deltas.length = 0;
        lastResponseStepIndex = record.step_update.step_index;
      }
      deltas.push(record.step_update.text_delta);
    } else if (record.event === "result" && record.result && typeof record.result === "object") {
      if (typeof record.result.status === "string") status = record.result.status;
      if (typeof record.result.response === "string") resultResponse = record.result.response;
      if (typeof record.result.error === "string") error = record.result.error;
      const u = record.result.usage;
      if (
        u &&
        typeof u === "object" &&
        typeof u.input_tokens === "number" &&
        typeof u.output_tokens === "number"
      ) {
        usage = {
          prompt_tokens: u.input_tokens,
          completion_tokens: u.output_tokens,
          total_tokens:
            typeof u.total_tokens === "number"
              ? u.total_tokens
              : u.input_tokens + u.output_tokens,
        };
      }
    }
  }

  const response =
    resultResponse && resultResponse.trim().length > 0
      ? resultResponse
      : status === "SUCCESS" && deltas.length > 0
        ? deltas.join("")
        : undefined;

  return {
    ...(response !== undefined ? { response } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function buildCliCommand(
  tool: LocalCliTool,
  binary: string,
  tmpDir: string,
  outFile: string,
  model: string | undefined,
  options?: {
    reasoningEffort?: LocalCliReasoningEffort;
    serviceTier?: LocalCliServiceTier;
    imagePaths?: readonly string[];
  },
): [string, ...string[]] {
  const explicitModel =
    model && model !== "default" ? model.trim() : undefined;
  if (isAgyRuntime(tool, binary)) {
    const hasEmbeddedEffort = Boolean(
      explicitModel && AGY_EMBEDDED_EFFORT_PATTERN.test(explicitModel),
    );
    return [
      binary,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--sandbox",
      ...(explicitModel ? ["--model", explicitModel] : []),
      ...(options?.reasoningEffort && !hasEmbeddedEffort
        ? ["--effort", options.reasoningEffort]
        : []),
    ];
  }
  if (tool === "codex") {
    const imageFlags = (options?.imagePaths ?? []).flatMap((imagePath) => [
      "-i",
      imagePath,
    ]);
    return [
      binary,
      "exec",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "--disable",
      "apps",
      "--disable",
      "daemon_auto_start",
      "-c",
      "mcp_servers={}",
      "-c",
      "plugins={}",
      "--json",
      "-C",
      tmpDir,
      ...(explicitModel ? ["-m", explicitModel] : []),
      ...(options?.reasoningEffort
        ? [
            "-c",
            `model_reasoning_effort=${JSON.stringify(options.reasoningEffort)}`,
          ]
        : []),
      ...(options?.serviceTier === "fast" ? ["-c", 'service_tier="fast"'] : []),
      ...imageFlags,
      "-o",
      outFile,
      "-",
    ];
  }
  if (tool === "claude") {
    return [
      binary,
      "-p",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--output-format",
      "text",
      ...(explicitModel ? ["--model", explicitModel] : []),
    ];
  }
  return [
    binary,
    "-p",
    "",
    "--output-format",
    "text",
    ...(explicitModel ? ["-m", explicitModel] : []),
  ];
}

/** Creates an OpenAI-compatible fetch adapter backed by one allowlisted host CLI executable. */
export function createCliInferenceFetch(configuration: {
  tool: LocalCliTool;
  timeoutMs?: number;
  binaryOverride?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const timeoutMs = configuration.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new InferenceTransportError("Inference timeout is invalid.");
  }
  return async (input, init) => {
    const request = new Request(input, init);
    const signal = AbortSignal.any([
      request.signal,
      init?.signal ?? new AbortController().signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    signal.throwIfAborted();
    if (request.method !== "POST") {
      throw new InferenceTransportError("Unsupported local CLI request method.");
    }
    const rawBuf = request.body ? await request.arrayBuffer() : new ArrayBuffer(0);
    if (rawBuf.byteLength > MAX_REQUEST_BYTES) {
      throw new InferenceTransportError(
        "Inference request exceeds its supported size.",
      );
    }
    if (!rawBuf.byteLength) {
      throw new InferenceTransportError("Inference request is empty.");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(rawBuf).toString("utf8"));
    } catch {
      throw new InferenceTransportError("Inference request payload is invalid.");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new InferenceTransportError("Inference request payload is invalid.");
    }
    const data = payload as {
      stream?: unknown;
      model?: unknown;
      messages?: unknown;
      response_format?: { type?: unknown };
      reasoning_effort?: unknown;
      service_tier?: unknown;
    };
    if (data.stream === true) {
      throw new InferenceTransportError(
        "Streaming inference is not enabled for this transport.",
      );
    }
    const runtimeEnv = configuration.env ?? process.env;
    const hostEnv = pickLocalCliHostEnv(configuration.env);
    const binary =
      configuration.binaryOverride ??
      resolveLocalCliBinary(configuration.tool, runtimeEnv);
    if (!binary) {
      return Response.json(
        {
          error: {
            message: `${LOCAL_CLI_LABELS[configuration.tool]} is not installed on this host.`,
            type: "provider_error",
          },
        },
        { status: 502 },
      );
    }
    const agyMode = isAgyRuntime(configuration.tool, binary);
    const cliMode: "agy" | "codex" | "plain" = agyMode
      ? "agy"
      : configuration.tool === "codex"
        ? "codex"
        : "plain";
    const requireJsonObject = data.response_format?.type === "json_object";
    const { prompt: flattenedPrompt, images } = prepareCliPromptAndImages(
      data.messages,
      {
        requireJsonObject,
        mode: cliMode,
        supportsImages: agyMode || configuration.tool === "codex",
      },
    );
    const stdinText = agyMode
      ? `${JSON.stringify({ event: "user", message: { content: flattenedPrompt } })}\n`
      : flattenedPrompt;
    const model = typeof data.model === "string" ? data.model : undefined;
    const reasoningEffort =
      normalizeReasoningEffort(data.reasoning_effort) ??
      normalizeReasoningEffort(runtimeEnv.WRENLY_MODEL_REASONING_EFFORT);
    const serviceTier =
      normalizeServiceTier(data.service_tier) ??
      normalizeServiceTier(runtimeEnv.WRENLY_MODEL_SERVICE_TIER);

    const tmpDir = await mkdtemp(join(tmpdir(), "wrenly-cli-"));
    const outFile = join(tmpDir, "response.txt");
    try {
      const imagePaths: string[] = [];
      for (const image of images) {
        const imagePath = join(tmpDir, image.fileName);
        await writeFile(imagePath, image.bytes, { mode: 0o600 });
        imagePaths.push(imagePath);
      }
      const argv = buildCliCommand(
        configuration.tool,
        binary,
        tmpDir,
        outFile,
        model,
        { reasoningEffort, serviceTier, imagePaths },
      );
      const { exitCode, stdout, stderr, codexJson } = await runCliProcess({
        argv,
        cwd: tmpDir,
        env: hostEnv,
        stdinText,
        signal,
        codexJsonMode: configuration.tool === "codex",
      });
      const agyParsed = agyMode
        ? parseAgyStreamJsonOutput(stdout.toString("utf8"))
        : undefined;
      if (
        (exitCode !== 0 && !codexJson?.turnCompleted) ||
        (agyParsed?.status !== undefined && agyParsed.status !== "SUCCESS")
      ) {
        return Response.json(
          {
            error: {
              message: "The local CLI provider could not complete the request.",
              type: "provider_error",
            },
          },
          {
            status: classifyCliStderrStatus(
              [stderr, codexJson?.turnFailedMessage, agyParsed?.error]
                .filter(Boolean)
                .join("\n"),
            ),
          },
        );
      }
      let content = "";
      if (configuration.tool === "codex") {
        if (existsSync(outFile)) {
          const info = await stat(outFile);
          if (info.size > MAX_CLI_OUTPUT_BYTES) {
            throw new InferenceTransportError(
              "The inference response exceeds its supported size.",
            );
          }
          content = await readFile(outFile, "utf8");
        }
        if (!content.trim() && codexJson?.agentMessageText) {
          content = codexJson.agentMessageText;
        }
      } else if (agyMode) {
        content = agyParsed?.response ?? "";
      } else {
        content = stdout.toString("utf8");
      }
      content = content.trim();
      if (requireJsonObject) content = unwrapSingleJsonFence(content);
      if (!content) {
        if (codexJson?.turnFailedMessage) {
          return Response.json(
            {
              error: {
                message: "The local CLI provider could not complete the request.",
                type: "provider_error",
              },
            },
            {
              status: classifyCliStderrStatus(
                `${stderr}\n${codexJson.turnFailedMessage}`,
              ),
            },
          );
        }
        throw new InferenceTransportError(
          "The local CLI provider returned an empty response.",
        );
      }
      const usage =
        agyMode && agyParsed?.usage
          ? agyParsed.usage
          : codexJson?.usage &&
              typeof codexJson.usage.input_tokens === "number" &&
              typeof codexJson.usage.output_tokens === "number"
            ? {
                prompt_tokens: codexJson.usage.input_tokens,
                completion_tokens: codexJson.usage.output_tokens,
                total_tokens:
                  codexJson.usage.input_tokens + codexJson.usage.output_tokens,
              }
            : undefined;
      return Response.json({
        id: `cli-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: model || "default",
        ...(usage ? { usage } : {}),
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content },
          },
        ],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  };
}
