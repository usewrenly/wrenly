import { supportsImportedVersion } from "@wrenly/source-control/framework-versions";
import { attachmentPromptContent, type AttachmentWireContent } from "@wrenly/inference"
import { skillGuidanceMessage, SKILL_AUTHORITY, type SkillGuidance } from "@wrenly/inference"
//
// Laravel code generation agent.
// Uses the same OpenAI-compatible client as the Next.js agent —
// provider is swapped via environment variables, no code change needed.
//
// Generates Laravel 13 application source:
// composer.json, routes, controllers, views, and configuration.

import OpenAI from 'openai'
import { LARAVEL_SKELETON } from './skeleton'
import {
  classifyGenerationFailure,
  createCliInferenceFetch,
  createInferenceFetch,
  EditContractError,
  GENERATION_ERROR_MESSAGES,
  GenerationContractError,
  InferenceTransportError,
  isLocalCliTool,
  parseEditCompletion,
  parseEditInput,
  type EditOutput,
} from '@wrenly/inference'
import { EDIT_SYSTEM_PROMPT } from './edit-prompt'

// ─── Types ────────────────────────────────────────────────────────────────────

export type FileTree = Array<{
  path: string
  content: string
}>

export type AgentInput = {
  attachments_v1?: AttachmentWireContent
  skills_v1?: SkillGuidance
  prompt: string
  previousErrors: string[]
  attempt: number
}

export type AgentOutput = {
  files: FileTree
  build_command?: string
  start_command?: string
}

// ─── Client ───────────────────────────────────────────────────────────────────
// Identical setup to nextjs-agent — one model provider config, all agents.

const inferenceBaseUrl = process.env.WRENLY_MODEL_BASE_URL ?? 'http://localhost:11434/v1'
const inferenceScope = process.env.WRENLY_MODEL_NETWORK_SCOPE
if (inferenceScope !== undefined && inferenceScope !== 'local' && inferenceScope !== 'cloud') throw new Error('WRENLY_MODEL_NETWORK_SCOPE must be local or cloud.')
const inferenceTimeoutMs = Number(process.env.WRENLY_MODEL_TIMEOUT_SECONDS ?? '300') * 1000
const inferenceProtocol = process.env.WRENLY_MODEL_PROTOCOL
const cliTool = process.env.WRENLY_MODEL_CLI_TOOL
if (inferenceProtocol === 'local-cli' && !isLocalCliTool(cliTool)) {
  throw new Error('WRENLY_MODEL_CLI_TOOL must name an allowlisted local CLI tool.')
}
const client = new OpenAI({
  maxRetries: 0,
  fetch:
    inferenceProtocol === 'local-cli' && isLocalCliTool(cliTool)
      ? createCliInferenceFetch({ tool: cliTool, timeoutMs: inferenceTimeoutMs })
      : createInferenceFetch({ baseUrl: inferenceBaseUrl, timeoutMs: inferenceTimeoutMs, kind: inferenceScope ?? (new URL(inferenceBaseUrl).protocol === 'http:' ? 'local' : 'cloud') }),
  baseURL: process.env.WRENLY_MODEL_BASE_URL ?? 'http://localhost:11434/v1',
  apiKey: process.env.WRENLY_MODEL_API_KEY ?? 'ollama',
})

const MODEL = process.env.WRENLY_MODEL_NAME ?? 'qwen2.5-coder:14b'
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
// Reasoning models and providers such as Groq default to 2,048 completion tokens
// when omitted, exhausting the budget in reasoning before emitting app source.
const DEFAULT_GENERATION_MAX_COMPLETION_TOKENS = 16384

function resolveMaxOutputTokens(): number {
  const raw = Number(process.env.WRENLY_MODEL_MAX_OUTPUT_TOKENS)
  if (Number.isInteger(raw) && raw >= 1024 && raw <= 65536) return raw
  return DEFAULT_GENERATION_MAX_COMPLETION_TOKENS
}

function buildCompletionParams(
  base: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
  const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
    ...base,
    max_completion_tokens: resolveMaxOutputTokens(),
  }
  const effort = process.env.WRENLY_MODEL_REASONING_EFFORT?.trim()
  if (
    effort === 'low' ||
    effort === 'medium' ||
    effort === 'high' ||
    effort === 'xhigh'
  ) {
    params.reasoning_effort = effort
  }
  const tier = process.env.WRENLY_MODEL_SERVICE_TIER?.trim()
  if (tier === 'fast') params.service_tier = tier
  return params
}

// ─── System prompt ────────────────────────────────────────────────────────────
// Laravel-specific instructions. The LLM must generate PHP, not JavaScript.
// Required files differ significantly from Next.js — this prompt is precise.

const SYSTEM_PROMPT = `Generate a complete Laravel 13 / PHP 8.4 application using Blade or Inertia.js (React or Vue 3).
Return ONLY a JSON array of {"path":"relative/path","content":"complete file content"}.
Required: composer.json, artisan, bootstrap/app.php, bootstrap/providers.php,
config/app.php, config/session.php, config/cache.php, config/logging.php,
config/database.php, config/auth.php, routes/web.php, routes/console.php,
public/index.php, public/app.css (or built stylesheet linked by Blade), .env.example,
and either resources/views/welcome.blade.php (Blade default) or resources/views/app.blade.php (Inertia).
Use Laravel 13 Application::configure()->withRouting(web:...,commands:...,health:'/up')
withMiddleware and withExceptions. CLI artisan uses handleCommand(new ArgvInput).
public/index.php loads vendor/autoload.php then bootstrap/app.php and handleRequest.
composer.json requires php ^8.4 and laravel/framework ^13.0 with PSR-4 App\\ mapping.
No Composer scripts, plugins, repositories or advisory policy overrides.
config/app.php must provide name, env, debug, url, key from env('APP_KEY'), cipher AES-256-CBC.
Use file sessions, array cache and stderr logging by default; include those configs.
.env.example contains no secrets or placeholder APP_KEY; runtime injects APP_KEY.
Do not create a .env file. Keep GET / returning HTTP 200 directly with HTML and a local CSS link even when auth is requested or no records exist yet (render a public landing, Inertia page, or sign-in form at /, never a 3xx redirect from /).
When Wrenly managed database context is included in the user prompt, use config/database.php pgsql env vars (never DATABASE_URL or hardcoded credentials), include wrenly.app.json plus database/migrations/*.php, Eloquent models, validation, CSRF-protected forms or Inertia router requests, and session Auth::login/Auth::attempt with App\\Models\\User extending Authenticatable when auth is requested. When no managed database context is provided, keep persistence stateless/session-free and do not fabricate database connectivity.
Default to server-rendered Blade + public/app.css for simple sites. Use Inertia.js when the prompt asks for Inertia, React, Vue, or an interactive single-page app workflow in Laravel:
- Add "inertiajs/inertia-laravel": "^3.0" in composer.json.
- Create app/Http/Middleware/HandleInertiaRequests.php extending Inertia\\Middleware (with protected $rootView = 'app';) and register $middleware->web(append: [\\App\\Http\\Middleware\\HandleInertiaRequests::class]); in bootstrap/app.php.
- Create resources/views/app.blade.php with @inertiaHead, @inertia, a static <link rel="stylesheet" href="/app.css"> (or compiled local CSS), and <script type="module" src="/build/app.js"></script>. Never use @vite(...) or external CDN URLs.
- Include package.json with ONLY "scripts": {"build": "..."} (no install hooks, trustedDependencies, or workspaces):
  * For React + Inertia: dependencies "@inertiajs/react": "^3.0.0", "react": "^19.0.0", "react-dom": "^19.0.0"; script "build": "bun build resources/js/app.tsx --outdir public/build --entry-naming=app.js --minify --target=browser"; map explicit static page imports in createInertiaApp in resources/js/app.tsx so Bun bundles every page offline into public/build/app.js.
  * For Vue 3 + Inertia: dependencies "@inertiajs/vue3": "^3.0.0", "vue": "^3.5.0", "@vitejs/plugin-vue": "^5.2.0", "vite": "^6.0.0"; script "build": "vite build"; include vite.config.js with publicDir: false and build.outDir: 'public/build', emptyOutDir: true, rollupOptions: { input: 'resources/js/app.ts', output: { entryFileNames: 'app.js', assetFileNames: 'app.[ext]' } }.
Use locally included public/app.css linked by /app.css (or compiled local CSS). Build a polished responsive UI. No CDN, remote fonts/scripts, installation hooks or remote assets.
Images/video must be included local assets, inline SVG or CSS illustrations, not invented stock-photo URLs. Local previews block remote media. No browser/search tool is available; do not claim to have fetched media.
Tailwind class names alone do not provide styling. Either write the complete equivalent
CSS in public/app.css, or include Tailwind dependencies, all input/config files and an
offline build script that emits the stylesheet actually linked by Blade. Never serve
raw @tailwind, @apply or @import "tailwindcss" source as the final public stylesheet.
Optional asset compilation uses package.json with a build script; Wrenly installs with
scripts disabled and compiles offline. All referenced source must be included.
Default skeleton files are provided below and merged automatically by Wrenly; omit unchanged default skeleton files and emit ONLY files you create or modify so responses stay fast and focused.
UTF-8 text is allowed. Never return ellipses, placeholders or generated shell commands.`

// ─── User message builder ─────────────────────────────────────────────────────

function buildUserMessage(input: AgentInput): string {
  const base = `Build this Laravel application: ${input.prompt}`

  if (input.previousErrors.length === 0) {
    return base
  }

  const errorBlock = input.previousErrors
    .map((err, i) => `Error from attempt ${i + 1}:\n${err}`)
    .join('\n\n')

  return `${base}

IMPORTANT — your previous attempt failed to build. Fix ALL of these errors:

${errorBlock}

Check missing views, invalid PHP syntax, namespace escaping, unsupported dependency policy,
missing local assets and framework configuration. Preserve the requested behavior.`
}

// ─── Response parser ──────────────────────────────────────────────────────────
// Identical logic to the Next.js agent parser — LLM format issues are universal.

function parseFileTree(response: string): FileTree {
  let cleaned = response.trim()

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenceMatch?.[1]) {
    cleaned = fenceMatch[1].trim()
  }

  const start = cleaned.indexOf('[')
  const end = cleaned.lastIndexOf(']')

  if (start === -1 || end === -1 || end < start) {
    throw new GenerationContractError(
      'generation_invalid_json',
      GENERATION_ERROR_MESSAGES.generation_invalid_json,
    )
  }

  cleaned = cleaned.slice(start, end + 1)

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (err) {
    throw new GenerationContractError(
      'generation_invalid_json',
      GENERATION_ERROR_MESSAGES.generation_invalid_json,
      { cause: err },
    )
  }

  if (!Array.isArray(parsed)) {
    throw new GenerationContractError(
      'generation_invalid_output',
      GENERATION_ERROR_MESSAGES.generation_invalid_output,
    )
  }

  const files: FileTree = []
  for (const item of parsed) {
    if (
      typeof item !== 'object' ||
      item === null ||
      typeof (item as Record<string, unknown>).path !== 'string' ||
      typeof (item as Record<string, unknown>).content !== 'string'
    ) {
      throw new GenerationContractError(
        'generation_invalid_output',
        GENERATION_ERROR_MESSAGES.generation_invalid_output,
      )
    }
    const entry = item as { path: string; content: string }
    files.push({ path: entry.path, content: entry.content })
  }

  return files
}

// ─── JSON file repair ─────────────────────────────────────────────────────────

/**
 * Escapes backslashes that appear unescaped inside JSON string values — the
 * most common way the model corrupts composer.json. PHP namespaces such as
 * Illuminate\Foundation\ComposerScripts need `\\` inside the file, and the
 * model frequently emits a single `\` (an invalid JSON escape like `\F`).
 * Characters that are already valid are copied untouched.
 *
 * This is a best-effort mechanical fix — callers must JSON.parse the result
 * to confirm it is usable.
 */
export function escapeInvalidBackslashes(raw: string): string {
  let result = ''
  let insideString = false

  for (let i = 0; i < raw.length; i++) {
    const char = raw.charAt(i)

    if (!insideString) {
      if (char === '"') insideString = true
      result += char
      continue
    }

    if (char === '\\') {
      const next = i + 1 < raw.length ? raw.charAt(i + 1) : undefined
      if (next !== undefined && '"\\/bfnrtu'.includes(next)) {
        // Valid JSON escape (\n, \", \\, \uXXXX …) — keep both characters
        result += char + next
        i++
      } else {
        // Invalid escape — double the backslash itself, then copy the rest
        result += '\\\\'
        if (next !== undefined) {
          result += next
          i++
        }
      }
      continue
    }

    if (char === '"') insideString = false
    result += char
  }

  return result
}

/**
 * Ensures every .json file in a generated tree actually parses. LLMs
 * reliably mis-nest backslash escaping when JSON content lives inside a JSON
 * response (composer.json + PHP namespaces). Mechanically repairable files
 * are fixed here — before anything is streamed, sandboxed, or pushed to git.
 * Files that still do not parse are returned untouched on purpose: the
 * sandbox's file-tree validation rejects them and the orchestrator feeds the
 * exact parse error back to the model on the next attempt.
 */
export function repairJsonFiles(files: FileTree): FileTree {
  return files.map((file) => {
    if (!file.path.endsWith('.json')) return file

    try {
      JSON.parse(file.content)
      return file
    } catch {
      const repaired = escapeInvalidBackslashes(file.content)
      try {
        JSON.parse(repaired)
        return { path: file.path, content: repaired }
      } catch {
        return file
      }
    }
  })
}

// ─── Main export ──────────────────────────────────────────────────────────────

/** Generates bounded source; execution and validation belong to the Docker sandbox. */
export async function generateApp(value: unknown): Promise<AgentOutput> {
  const input = parseEditInput({ ...(typeof value === 'object' && value !== null ? value : {}), version: 1, files: [{ path: 'input', content: '' }] })
  try {
    const response = await client.chat.completions.create(
      buildCompletionParams({
        model: MODEL,
        temperature: 0.1,
        messages: [{ role: 'system', content: SYSTEM_PROMPT + '\n' + SKILL_AUTHORITY + '\nAvailable default skeleton (override explicitly only when needed):\n' + JSON.stringify(LARAVEL_SKELETON) }, ...(skillGuidanceMessage(input.skills_v1) ? [{ role: 'user' as const, content: skillGuidanceMessage(input.skills_v1) }] : []), { role: 'user', content: attachmentPromptContent(buildUserMessage(input), input.attachments_v1) }],
      }),
    )
    const choice = response.choices[0]
    if (choice?.finish_reason === 'length')
      throw new GenerationContractError(
        'generation_response_truncated',
        GENERATION_ERROR_MESSAGES.generation_response_truncated,
      )
    if (choice?.finish_reason !== 'stop' || choice.message.refusal || !choice.message.content)
      throw new GenerationContractError(
        'generation_response_unfinished',
        GENERATION_ERROR_MESSAGES.generation_response_unfinished,
      )
    if (Buffer.byteLength(choice.message.content) > MAX_RESPONSE_BYTES)
      throw new GenerationContractError(
        'generation_invalid_output',
        GENERATION_ERROR_MESSAGES.generation_invalid_output,
      )
    const generated = repairJsonFiles(parseFileTree(choice.message.content))
    const paths = new Set(generated.map(file => file.path))
    if (paths.size !== generated.length)
      throw new GenerationContractError(
        'generation_invalid_output',
        GENERATION_ERROR_MESSAGES.generation_invalid_output,
      )
    return { files: [...LARAVEL_SKELETON.filter(file => !paths.has(file.path)), ...generated],
      build_command: 'php artisan view:cache', start_command: 'frankenphp run --config /wrenly/Caddyfile' }
  } catch (error) {
    const code = classifyGenerationFailure(error)
    throw new GenerationContractError(code, GENERATION_ERROR_MESSAGES[code])
  }
}

/** Applies explicit operations to a complete revision; omitted files remain unchanged. */
export async function editApp(value: unknown): Promise<EditOutput> {
  const input = parseEditInput(value)
  let manifest: unknown
  try { manifest = JSON.parse(input.files.find(file => file.path === 'composer.json')?.content ?? 'null') }
  catch { throw new EditContractError('invalid_edit_input', 'Laravel editing requires a valid composer.json.') }
  const requirements = typeof manifest === 'object' && manifest !== null && 'require' in manifest ? manifest.require : null
  const framework = typeof requirements === 'object' && requirements !== null && 'laravel/framework' in requirements
    ? requirements['laravel/framework'] : null
  if (typeof framework !== 'string' || !supportsImportedVersion('laravel', framework))
    throw new EditContractError('invalid_edit_input', 'Laravel editing requires an existing Laravel 12 or 13 revision; preserve its declared version.')
  try {
    const response = await client.chat.completions.create(
      buildCompletionParams({
        model: MODEL,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: EDIT_SYSTEM_PROMPT + '\n' + SKILL_AUTHORITY }, { role: 'user', content: attachmentPromptContent(JSON.stringify({ ...input, attachments_v1: undefined }), input.attachments_v1) }],
      }),
    )
    return parseEditCompletion(response.choices[0])
  } catch (error) {
    if (error instanceof EditContractError) throw error
    if (
      error instanceof InferenceTransportError ||
      (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number')
    ) {
      const code = classifyGenerationFailure(error)
      throw new GenerationContractError(code, GENERATION_ERROR_MESSAGES[code])
    }
    throw new EditContractError('edit_model_error', 'Laravel editing model request failed.')
  }
}
