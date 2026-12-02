import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCliInferenceFetch,
  discoverLocalCliModelDetails,
  discoverLocalCliModels,
  InferenceTransportError,
  LOCAL_CLI_DEFAULT_MODELS,
  localCliEndpoint,
  parseAgyModelsOutput,
  parseAgyStreamJsonOutput,
  parseLocalCliTool,
  probeLocalCli,
  resolveLocalCliBinary,
} from "../../src";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createMockCli(scriptBody: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "wrenly-mock-cli-"));
  tempDirs.push(dir);
  const file = join(dir, "mock-cli.sh");
  await writeFile(file, `#!/usr/bin/env bash\nset -e\n${scriptBody}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("local CLI inference adapter", () => {
  test("validates fixed cli:// endpoints only", () => {
    expect(localCliEndpoint("codex")).toBe("cli://codex");
    expect(parseLocalCliTool("cli://codex")).toBe("codex");
    expect(parseLocalCliTool("cli://claude")).toBe("claude");
    expect(parseLocalCliTool("cli://gemini")).toBe("gemini");
    expect(localCliEndpoint("agy")).toBe("cli://agy");
    expect(parseLocalCliTool("cli://agy")).toBe("agy");
    expect(parseLocalCliTool("cli://bash")).toBeNull();
    expect(parseLocalCliTool("http://localhost:11434")).toBeNull();
  });

  test("probeLocalCli checks auth status safely without spending tokens", async () => {
    const emptyCodexHome = await mkdtemp(join(tmpdir(), "wrenly-codex-empty-"));
    tempDirs.push(emptyCodexHome);
    const ready = await createMockCli(`echo "Logged in using ChatGPT"`);
    const result = await probeLocalCli("codex", undefined, {
      binaryOverride: ready,
      env: { PATH: process.env.PATH, CODEX_HOME: emptyCodexHome },
    });
    expect(result.state).toBe("ready");
    expect(result.models).toEqual([...LOCAL_CLI_DEFAULT_MODELS.codex]);

    const codexHome = await mkdtemp(join(tmpdir(), "wrenly-codex-cache-"));
    tempDirs.push(codexHome);
    await writeFile(
      join(codexHome, "config.toml"),
      `model = "gpt-6.2-sol"\n\n[projects."/tmp"]\ntrust_level = "trusted"\n`,
    );
    await writeFile(
      join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", visibility: "list", priority: 8 },
          { slug: "gpt-reserve", visibility: "hide", priority: 1 },
          { slug: "gpt-6.1-terra", visibility: "list", priority: 3 },
          { slug: "invalid model with spaces", visibility: "list", priority: 0 },
          {
            slug: "gpt-6.2-astra",
            visibility: "list",
            priority: 2,
            context_window: 500000,
            effective_context_window_percent: 95,
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
            additional_speed_tiers: ["fast"],
          },
        ],
      }),
    );
    const discovered = await probeLocalCli("codex", undefined, {
      binaryOverride: ready,
      env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
    });
    expect(discovered.state).toBe("ready");
    expect(discovered.models).toEqual([
      "default",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
    const details = await discoverLocalCliModelDetails("codex", { CODEX_HOME: codexHome });
    expect(details[0]).toMatchObject({
      id: "default",
      contextWindow: 475000,
      defaultReasoningEffort: "low",
      reasoningEfforts: ["low", "medium", "high"],
      supportsFastTier: true,
    });
    expect(details[2]).toMatchObject({
      id: "gpt-6.2-astra",
      contextWindow: 475000,
      supportsReasoning: true,
      supportsFastTier: true,
    });

    const claudeDir = await mkdtemp(join(tmpdir(), "wrenly-claude-cfg-"));
    tempDirs.push(claudeDir);
    await writeFile(join(claudeDir, "settings.json"), JSON.stringify({ model: "claude-sonnet-4-5" }));
    expect(await discoverLocalCliModels("claude", { CLAUDE_CONFIG_DIR: claudeDir })).toEqual([
      "default",
      "claude-sonnet-4-5",
      "sonnet",
      "opus",
      "haiku",
    ]);

    const geminiDir = await mkdtemp(join(tmpdir(), "wrenly-gemini-cfg-"));
    tempDirs.push(geminiDir);
    await writeFile(
      join(geminiDir, "settings.json"),
      JSON.stringify({ model: { name: "gemini-2.5-pro" } }),
    );
    expect(await discoverLocalCliModels("gemini", { GEMINI_CLI_HOME: geminiDir })).toEqual([
      "default",
      "gemini-2.5-pro",
    ]);

    const loggedOut = await createMockCli(`echo "Not logged in" >&2; exit 1`);
    const bad = await probeLocalCli("codex", undefined, {
      binaryOverride: loggedOut,
      env: { PATH: process.env.PATH },
    });
    expect(bad.state).toBe("error");
    expect(bad.error?.message).toContain("codex login");

    const missing = await probeLocalCli("gemini", undefined, {
      env: { PATH: "/nonexistent", HOME: "/nonexistent" },
    });
    expect(missing.state).toBe("error");
    expect(missing.error?.message).toContain("not installed");
  });

  test("pipes prompt over stdin, strips a single json_object fence, and cleans temp dirs", async () => {
    const captureDir = await mkdtemp(join(tmpdir(), "wrenly-mock-capture-"));
    tempDirs.push(captureDir);
    const outCheck = join(captureDir, "stdin.txt");
    const cwdCheck = join(captureDir, "cwd.txt");
    const mock = await createMockCli(`
OUT=""
CWD=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) OUT="$2"; shift 2;;
    -C) CWD="$2"; shift 2;;
    *) shift;;
  esac
done
printf '%s' "$CWD" > ${JSON.stringify(cwdCheck)}
cat - > ${JSON.stringify(outCheck)}
cat <<'EOF' > "$OUT"
\`\`\`json
{"type":"answer","content":"ok"}
\`\`\`
EOF
`);
    const cliFetch = createCliInferenceFetch({
      tool: "codex",
      binaryOverride: mock,
      env: { PATH: process.env.PATH, WRENLY_AUTH_SECRET: "must-not-leak" },
    });
    const res = await cliFetch("http://cli.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "default",
        stream: false,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: "Say ok" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      choices: Array<{ finish_reason: string; message: { content: string } }>;
    };
    expect(json.choices[0]?.finish_reason).toBe("stop");
    expect(json.choices[0]?.message.content).toBe('{"type":"answer","content":"ok"}');

    const piped = await Bun.file(outCheck).text();
    expect(piped).toContain("[SYSTEM]\nYou are helpful.");
    expect(piped).toContain("[USER]\nSay ok");
    expect(piped).toContain("EXECUTION NOTE: Respond directly");
    expect(piped).toContain("Return ONLY one valid JSON object");

    const spawnedCwd = await Bun.file(cwdCheck).text();
    expect(existsSync(spawnedCwd)).toBe(false);
  });

  test("resolves Codex JSONL turns quickly even if codex hangs after turn.completed and forwards reasoning/tier flags", async () => {
    const captureDir = await mkdtemp(join(tmpdir(), "wrenly-codex-json-"));
    tempDirs.push(captureDir);
    const argsCheck = join(captureDir, "args.txt");
    const mock = await createMockCli(`
printf '%s\n' "$@" > ${JSON.stringify(argsCheck)}
cat - >/dev/null
printf '%s\n' '{"type":"thread.started","thread_id":"t1"}'
printf '%s\n' '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"{\\"ok\\":true}"}}'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":18}}'
sleep 10
`);
    const cliFetch = createCliInferenceFetch({
      tool: "codex",
      timeoutMs: 10_000,
      binaryOverride: mock,
      env: {
        PATH: process.env.PATH,
        WRENLY_MODEL_REASONING_EFFORT: "low",
        WRENLY_MODEL_SERVICE_TIER: "fast",
      },
    });
    const started = Date.now();
    const res = await cliFetch("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Return ok" }],
      }),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.choices[0]?.message.content).toBe('{"ok":true}');
    expect(json.usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 18,
      total_tokens: 138,
    });
    const argsText = await Bun.file(argsCheck).text();
    expect(argsText).toContain("--json");
    expect(argsText).toContain('model_reasoning_effort="low"');
    expect(argsText).toContain('service_tier="fast"');
  });

  test("maps non-zero CLI exits safely without leaking stderr and rejects image inputs", async () => {
    const authFail = await createMockCli(`echo "secret-stderr-token not logged in" >&2; exit 1`);
    const rateFail = await createMockCli(`echo "secret-stderr rate limit exceeded" >&2; exit 1`);
    const fetchAuth = createCliInferenceFetch({
      tool: "claude",
      binaryOverride: authFail,
      env: { PATH: process.env.PATH },
    });
    const r1 = await fetchAuth("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(r1.status).toBe(401);
    const b1 = await r1.text();
    expect(b1).not.toContain("secret-stderr-token");

    const fetchRate = createCliInferenceFetch({
      tool: "gemini",
      binaryOverride: rateFail,
      env: { PATH: process.env.PATH },
    });
    const r2 = await fetchRate("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(r2.status).toBe(429);

    await expect(
      fetchAuth("http://cli.local/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "default",
          messages: [
            {
              role: "user",
              content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }],
            },
          ],
        }),
      }),
    ).rejects.toBeInstanceOf(InferenceTransportError);
  });

  test("aborts hung subprocesses and removes temp workspace cleanly", async () => {
    const beforeEntries = new Set(await readdir(tmpdir()));
    const sleeper = await createMockCli(`sleep 10`);
    const cliFetch = createCliInferenceFetch({
      tool: "claude",
      timeoutMs: 200,
      binaryOverride: sleeper,
      env: { PATH: process.env.PATH },
    });
    await expect(
      cliFetch("http://cli.local/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "default",
          messages: [{ role: "user", content: "Hi" }],
        }),
      }),
    ).rejects.toThrow();

    const afterEntries = await readdir(tmpdir());
    const leftover = afterEntries.filter(
      (name) => name.startsWith("wrenly-cli-") && !beforeEntries.has(name),
    );
    expect(leftover).toEqual([]);
  });

  test("resolves gemini to agy fallback when gemini binary is absent and prefers gemini when present", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "wrenly-agy-fallback-"));
    tempDirs.push(binDir);
    const agyBin = join(binDir, "agy");
    await writeFile(agyBin, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(agyBin, 0o755);

    expect(resolveLocalCliBinary("agy", { PATH: binDir })).toBe(agyBin);
    expect(resolveLocalCliBinary("gemini", { PATH: binDir })).toBe(agyBin);

    const geminiBin = join(binDir, "gemini");
    await writeFile(geminiBin, "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(geminiBin, 0o755);
    expect(resolveLocalCliBinary("gemini", { PATH: binDir })).toBe(geminiBin);
    expect(resolveLocalCliBinary("agy", { PATH: binDir })).toBe(agyBin);
  });

  test("probes Antigravity CLI models with ANSI spinner output and maps failures safely", async () => {
    const agyReady = await createMockCli(`
      if [ "$1" = "models" ]; then
        printf '\\r⠋ Fetching available models...\\r\\x1b[2Kgemini-4-neon-high             Gemini 4 Neon (High)\\ngemini-4-carbon-medium         Gemini 4 Carbon (Medium)\\n'
        exit 0
      fi
      exit 1
    `);
    const ready = await probeLocalCli("agy", undefined, {
      binaryOverride: agyReady,
      env: { PATH: process.env.PATH, HOME: tmpdir() },
    });
    expect(ready.state).toBe("ready");
    expect(ready.models).toEqual([
      "default",
      "gemini-4-neon-high",
      "gemini-4-carbon-medium",
    ]);

    const agyErr = await createMockCli(`echo "authentication required: secret-token" >&2; exit 1`);
    const failed = await probeLocalCli("agy", undefined, {
      binaryOverride: agyErr,
      env: { PATH: process.env.PATH, HOME: tmpdir() },
    });
    expect(failed.state).toBe("error");
    expect(failed.error?.message).not.toContain("secret-token");

    expect(
      parseAgyModelsOutput(
        "\r⠋ Fetching...\ngemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n",
      ).map((item) => item.id),
    ).toEqual(["gemini-4-hydrogen-low", "gemini-4-neon-high"]);
  });

  test("executes agy and gemini-to-agy fallback in stream-json mode and preserves usage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wrenly-agy-exec-"));
    tempDirs.push(dir);
    const agyBin = join(dir, "agy");
    const argsLog = join(dir, "args.txt");
    const stdinLog = join(dir, "stdin.txt");
    await writeFile(
      agyBin,
      `#!/usr/bin/env bash
set -e
printf '%s\\n' "$@" > ${JSON.stringify(argsLog)}
cat > ${JSON.stringify(stdinLog)}
printf '%s\\n' '{"event":"init","conversation_id":"c1"}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"{\\"ok\\":true}"}}'
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"\`\`\`json\\n{\\"ok\\":true}\\n\`\`\`\\n","usage":{"input_tokens":150,"output_tokens":20,"total_tokens":170}}}'
`,
    );
    chmodSync(agyBin, 0o755);

    const testPath = `${dir}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;
    const agyFetch = createCliInferenceFetch({
      tool: "agy",
      env: { PATH: testPath },
    });
    const res = await agyFetch("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "gemini-4-neon-high",
        reasoning_effort: "medium",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Return ok" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.choices[0]?.message.content).toBe('{"ok":true}');
    expect(json.usage).toEqual({
      prompt_tokens: 150,
      completion_tokens: 20,
      total_tokens: 170,
    });
    const args = (await Bun.file(argsLog).text()).trim().split("\n");
    expect(args).toContain("--input-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--output-format");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--model");
    expect(args).toContain("gemini-4-neon-high");
    expect(args).not.toContain("--effort");

    const stdinObj = JSON.parse(await Bun.file(stdinLog).text()) as {
      event: string;
      message: { content: string };
    };
    expect(stdinObj.event).toBe("user");
    expect(stdinObj.message.content).toContain("[USER]\nReturn ok");

    // Verify gemini tool falls back to agy stream-json seamlessly.
    const geminiFallbackFetch = createCliInferenceFetch({
      tool: "gemini",
      env: { PATH: testPath },
    });
    const resFallback = await geminiFallbackFetch("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(resFallback.status).toBe(200);

    const agyUnauth = await createMockCli(`
      cat >/dev/null
      echo '{"event":"result","result":{"status":"ERROR","response":"","error":"authentication required: token-xyz"}}'
      exit 1
    `);
    const unauthFetch = createCliInferenceFetch({
      tool: "agy",
      binaryOverride: agyUnauth,
      env: { PATH: process.env.PATH },
    });
    const r401 = await unauthFetch("http://cli.local/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "default",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(r401.status).toBe(401);
    expect(await r401.text()).not.toContain("token-xyz");

    expect(
      parseAgyStreamJsonOutput(
        '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"hello"}}\n{"event":"result","result":{"status":"SUCCESS","response":""}}',
      ).response,
    ).toBe("hello");
  });
});
