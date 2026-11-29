// COMPONENT: Opt-in Local CLI Inference Adapter
// PURPOSE: Run read-only probes and bounded single-turn completions via signed-in host CLIs (codex, claude, gemini).
// INPUTS: Fixed allowlisted CLI tool ID, OpenAI chat/completions Request payload, timeout/abort signals.
// OUTPUTS: Read-only probe readiness + suggested models, or OpenAI-shaped chat completion JSON Response.
// STEPS: Resolve fixed binary, spawn in an empty temp dir with allowlisted env, pipe prompt on stdin, bound output, clean up.
// EDGE CASES: Missing binary, unauthenticated CLI, abort/timeout kills subprocess and deletes temp dir, image inputs rejected.
// ERROR STATES: Non-zero exit codes map safely to 401/429/404/502 JSON errors without leaking stderr or env values.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { InferenceTransportError } from "../network/transport";

export const LOCAL_CLI_TOOLS = ["codex", "claude", "gemini"] as const;
export type LocalCliTool = (typeof LOCAL_CLI_TOOLS)[number];

export const LOCAL_CLI_LABELS: Record<LocalCliTool, string> = {
  codex: "Codex CLI (ChatGPT)",
  claude: "Claude Code CLI",
  gemini: "Gemini CLI",
};

export const LOCAL_CLI_DEFAULT_MODELS: Record<LocalCliTool, readonly string[]> = {
  // Always keep "default" first so accounts use their configured CLI default unless overridden.
  codex: ["default"],
  claude: ["default", "sonnet", "opus", "haiku"],
  gemini: ["default"],
};

const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const MAX_MODEL_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERED_MODELS = 50;
const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,120}$/;

function isSafeModelId(value: unknown): value is string {
  return (
    typeof value === "string" && SAFE_MODEL_ID_PATTERN.test(value.trim())
  );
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

function appendUniqueModel(target: string[], seen: Set<string>, id: unknown): void {
  if (target.length >= MAX_DISCOVERED_MODELS || !isSafeModelId(id)) return;
  const trimmed = id.trim();
  if (seen.has(trimmed)) return;
  seen.add(trimmed);
  target.push(trimmed);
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
  slug: string;
  visibility?: string;
  priority: number;
  index: number;
}

function extractCodexCachedModels(rawJson: string): string[] {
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
    };
    if (!isSafeModelId(entry.slug)) continue;
    entries.push({
      slug: entry.slug.trim(),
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
  return visible.map((entry) => entry.slug);
}

/**
 * Discovers live model choices from local CLI configuration and caches instead of
 * relying on hardcoded slugs that become obsolete across CLI versions and accounts.
 */
export async function discoverLocalCliModels(
  tool: LocalCliTool,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string[]> {
  const models: string[] = [];
  const seen = new Set<string>();
  appendUniqueModel(models, seen, "default");

  if (tool === "codex") {
    const codexHome =
      env.CODEX_HOME || (env.HOME ? join(env.HOME, ".codex") : null);
    if (codexHome) {
      const configToml = await readBoundedUtf8(
        join(codexHome, "config.toml"),
        MAX_CONFIG_FILE_BYTES,
      );
      if (configToml) {
        appendUniqueModel(models, seen, extractTopLevelTomlModel(configToml));
      }
      const cacheJson = await readBoundedUtf8(
        join(codexHome, "models_cache.json"),
        MAX_MODEL_CACHE_BYTES,
      );
      if (cacheJson) {
        for (const slug of extractCodexCachedModels(cacheJson)) {
          appendUniqueModel(models, seen, slug);
        }
      }
    }
    return models;
  }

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
          appendUniqueModel(models, seen, parsed.model);
        } catch {
          /* Ignore unreadable settings; aliases below remain usable. */
        }
      }
    }
    for (const alias of LOCAL_CLI_DEFAULT_MODELS.claude) {
      appendUniqueModel(models, seen, alias);
    }
    return models;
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
          appendUniqueModel(models, seen, parsed.model);
        } else if (
          parsed.model &&
          typeof parsed.model === "object" &&
          !Array.isArray(parsed.model)
        ) {
          appendUniqueModel(
            models,
            seen,
            (parsed.model as { name?: unknown }).name,
          );
        }
      } catch {
        /* Ignore unreadable settings; "default" remains available. */
      }
    }
  }
  return models;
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

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_CLI_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = 200;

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

/** Resolves only a fixed allowlisted CLI executable from PATH or ~/.local/bin. */
export function resolveLocalCliBinary(
  tool: LocalCliTool,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const fromPath = Bun.which(tool, { PATH: env.PATH });
  if (fromPath) return fromPath;
  if (env.HOME) {
    const candidate = join(env.HOME, ".local", "bin", tool);
    if (existsSync(candidate)) {
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        return null;
      }
    }
  }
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

async function runCliProcess(input: {
  argv: [string, ...string[]];
  cwd?: string;
  env: Record<string, string>;
  stdinText?: string;
  signal: AbortSignal;
}): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
  const [command, ...args] = input.argv;
  return await new Promise<{ exitCode: number; stdout: Buffer; stderr: string }>(
    (resolve, reject) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcessByStdio<Writable, Readable, Readable>;
      const finishError = (err: unknown): void => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        input.signal.removeEventListener("abort", onAbort);
        reject(err);
      };
      const finishOk = (exitCode: number, stdout: Buffer, stderr: string): void => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        input.signal.removeEventListener("abort", onAbort);
        resolve({ exitCode, stdout, stderr });
      };
      const onAbort = (): void => {
        killTree(child?.pid, "SIGTERM");
        killTimer = setTimeout(() => {
          killTree(child?.pid, "SIGKILL");
        }, KILL_GRACE_MS);
        finishError(
          new InferenceTransportError("Inference was cancelled or reached its deadline."),
        );
      };
      if (input.signal.aborted) {
        reject(
          new InferenceTransportError("Inference was cancelled or reached its deadline."),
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
  error?: { message: string };
}> {
  const hostEnv = pickLocalCliHostEnv(options?.env);
  const binary =
    options?.binaryOverride ?? resolveLocalCliBinary(tool, options?.env ?? process.env);
  if (!binary) {
    return {
      state: "error",
      models: [],
      error: {
        message: `${LOCAL_CLI_LABELS[tool]} is not installed on the Wrenly host. Install \`${tool}\` and sign in, then check again.`,
      },
    };
  }
  const deadline = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    : AbortSignal.timeout(PROBE_TIMEOUT_MS);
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
    return {
      state: "ready",
      models: await discoverLocalCliModels(tool, hostEnv),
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

function flattenMessages(
  messages: unknown,
  requireJsonObject: boolean,
): string {
  if (!Array.isArray(messages) || !messages.length) {
    throw new InferenceTransportError("Inference messages are required.");
  }
  const sections: string[] = [];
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
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === "image_url") {
          throw new InferenceTransportError(
            "Local CLI providers do not support image attachments.",
          );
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
  if (requireJsonObject) {
    prompt +=
      "\n\nOUTPUT REQUIREMENT: Return ONLY one valid JSON object. No markdown code fences, no prose before or after.";
  }
  return prompt;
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

function buildCliCommand(
  tool: LocalCliTool,
  binary: string,
  tmpDir: string,
  outFile: string,
  model: string | undefined,
): [string, ...string[]] {
  const explicitModel =
    model && model !== "default" ? model.trim() : undefined;
  if (tool === "codex") {
    return [
      binary,
      "exec",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--skip-git-repo-check",
      "-C",
      tmpDir,
      ...(explicitModel ? ["-m", explicitModel] : []),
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
    };
    if (data.stream === true) {
      throw new InferenceTransportError(
        "Streaming inference is not enabled for this transport.",
      );
    }
    const requireJsonObject = data.response_format?.type === "json_object";
    const prompt = flattenMessages(data.messages, requireJsonObject);
    const model = typeof data.model === "string" ? data.model : undefined;
    const hostEnv = pickLocalCliHostEnv(configuration.env);
    const binary =
      configuration.binaryOverride ??
      resolveLocalCliBinary(configuration.tool, configuration.env ?? process.env);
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

    const tmpDir = await mkdtemp(join(tmpdir(), "wrenly-cli-"));
    const outFile = join(tmpDir, "response.txt");
    const argv = buildCliCommand(
      configuration.tool,
      binary,
      tmpDir,
      outFile,
      model,
    );
    try {
      const { exitCode, stdout, stderr } = await runCliProcess({
        argv,
        cwd: tmpDir,
        env: hostEnv,
        stdinText: prompt,
        signal,
      });
      if (exitCode !== 0) {
        return Response.json(
          {
            error: {
              message: "The local CLI provider could not complete the request.",
              type: "provider_error",
            },
          },
          { status: classifyCliStderrStatus(stderr) },
        );
      }
      let content = "";
      if (configuration.tool === "codex" && existsSync(outFile)) {
        const info = await stat(outFile);
        if (info.size > MAX_CLI_OUTPUT_BYTES) {
          throw new InferenceTransportError(
            "The inference response exceeds its supported size.",
          );
        }
        content = await readFile(outFile, "utf8");
      } else {
        content = stdout.toString("utf8");
      }
      content = content.trim();
      if (requireJsonObject) content = unwrapSingleJsonFence(content);
      if (!content) {
        throw new InferenceTransportError(
          "The local CLI provider returned an empty response.",
        );
      }
      return Response.json({
        id: `cli-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: model || "default",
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
