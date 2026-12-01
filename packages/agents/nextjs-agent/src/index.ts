import { attachmentPromptContent, type AttachmentWireContent } from "@wrenly/inference"
import { skillGuidanceMessage, SKILL_AUTHORITY, type SkillGuidance } from "@wrenly/inference"
// Turns a build request into Next.js source using the selected model connection.
// The MCP server calls these functions; returned files still require Docker validation.
// Credentials come from the API-selected environment, never a tool argument.

import OpenAI from 'openai'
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
// These package-local contracts describe tool data, not API admission authority.

export type FileTree = Array<{
  path: string
  content: string
}>

export type AgentInput = {
  attachments_v1?: AttachmentWireContent
  skills_v1?: SkillGuidance
  prompt: string
  previousErrors: string[]  // empty on attempt 1, filled on retries
  attempt: number
}

export type AgentOutput = {
  files: FileTree
}

// ─── Model client ─────────────────────────────────────────────────────────────
// OpenAI SDK with configurable base URL — this is what makes it provider-agnostic.
// Ollama exposes an OpenAI-compatible API at localhost:11434/v1.
// To switch to Groq: WRENLY_MODEL_BASE_URL=https://api.groq.com/openai/v1
// To switch to OpenAI: WRENLY_MODEL_BASE_URL=https://api.openai.com/v1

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
  // Ollama doesn't validate API keys but the SDK requires a non-empty string.
  // Real providers read this from WRENLY_MODEL_API_KEY.
  apiKey: process.env.WRENLY_MODEL_API_KEY ?? 'ollama',
})

// qwen2.5-coder:14b — strong at following JSON format instructions,
// good at multi-file Next.js code generation, runs well on consumer hardware.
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
// Every instruction exists for a specific reason.
// The explicit JSON-only instruction is critical — local models tend to
// wrap output in markdown fences or add explanation text without it.

export const SYSTEM_PROMPT = `You are a Next.js code generator. Your only job is to generate complete, working Next.js 16 applications.

OUTPUT FORMAT — NON-NEGOTIABLE:
Return ONLY a JSON array. No markdown. No explanation. No code fences. Nothing before or after the array.

Each item in the array must have exactly these two fields:
{ "path": "relative/path/to/file.tsx", "content": "full file content as a string" }

REQUIRED FILES — always include every one of these:
- package.json (must include ALL dependencies the app uses)
- tsconfig.json
- next.config.ts
- app/layout.tsx (must include <html> and <body> tags)
- app/page.tsx
- app/globals.css
- tailwind.config.ts (content includes ./app/**/*.{js,ts,jsx,tsx,mdx}, ./src/**/*.{js,ts,jsx,tsx,mdx}, ./components/**/*.{js,ts,jsx,tsx,mdx})
- postcss.config.mjs (export default { plugins: { tailwindcss: {}, autoprefixer: {} } })

TECHNICAL REQUIREMENTS:
- Browser fetch calls must check response.ok and validate expected JSON shapes before updating state. Keep list state an array; render visible retryable errors instead of crashing or silently pretending a request succeeded.
- Next.js 16 App Router — never use the pages/ directory
- TypeScript for application files; postcss.config.mjs is JavaScript tooling configuration
- Use Tailwind CSS 3.4: tailwindcss ^3.4.0, postcss ^8.4.0 and autoprefixer ^10.4.0 in package.json. Do not mix Tailwind 4 syntax/plugins with Tailwind 3.
- globals.css must contain @tailwind base; @tailwind components; @tailwind utilities; and app/layout.tsx must import ./globals.css. Installing Tailwind alone does not process styles.
- next must be "^16.0.0" (stable Next.js 16) with react and react-dom "^19.2.0"
- React 19 and STABLE release versions only — never use -rc, -canary, -next, -experimental or dated prerelease tags (invented versions like 19.0.0-rc-62095389-20241024 fail the install immediately)
- In App Router pages, layouts, and route handlers, route params and searchParams are Promises (for example: const { id } = await params)
- Always await cookies(), headers(), and draftMode() from next/headers
- Do not add middleware.ts (Next.js 16 renamed it to proxy.ts; avoid both unless the user specifically asks)
- next build uses Turbopack by default, so do not add custom webpack configuration
- Do not add a lint script that runs next lint (removed in Next.js 16)
- package.json must have: { "scripts": { "dev": "next dev", "build": "next build", "start": "next start" } }
- Every import must resolve from a package listed in package.json dependencies
- Do not reference files not included in your response
- Do not use external APIs that require secret keys
- Apps run behind a reverse proxy in both local preview and production (next start binds to a local address), so new URL(request.url).origin is the internal server address rather than the browser origin. For same-origin/CSRF checks in Route Handlers, derive the expected origin from x-forwarded-proto (fallback to new URL(request.url).protocol) and x-forwarded-host (fallback to host) instead of comparing origin to new URL(request.url).origin.
- For auth/session cookies (cookies().set(...)), set secure from the request protocol (x-forwarded-proto === 'https'), not process.env.NODE_ENV === 'production', because local previews and HTTP production routes run with NODE_ENV=production over HTTP.
- Local previews block external images/video/fonts/scripts and external API requests. Use bundled assets under public/, inline SVG or CSS illustrations; include every referenced local asset. Do not invent stock-photo URLs or claim to have browsed for media.`

// ─── User message builder ─────────────────────────────────────────────────────
// Attempt 1: clean prompt.
// Attempt 2+: prompt + errors from previous attempts so the agent self-corrects.
// Passing errors back is what makes the retry loop valuable — the agent
// doesn't retry blind, it retries knowing exactly what went wrong.

function buildUserMessage(input: AgentInput): string {
  const base = `Build this application: ${input.prompt}`

  if (input.previousErrors.length === 0) {
    return base
  }

  const errorBlock = input.previousErrors
    .map((err, i) => `Error from attempt ${i + 1}:\n${err}`)
    .join('\n\n')

  return `${base}

IMPORTANT — your previous attempt failed to build. Fix ALL of these errors:

${errorBlock}

Most common causes:
- Missing dependency in package.json
- Import referencing a file not included in your response
- TypeScript type error
- Wrong or missing script in package.json`
}

// ─── Response parser ──────────────────────────────────────────────────────────
// Local models frequently wrap output in code fences or add explanation text
// despite the system prompt. This parser handles the most common deviations.

function parseFileTree(response: string): FileTree {
  let cleaned = response.trim()

  // Strip markdown code fences — qwen2.5-coder sometimes adds these
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenceMatch?.[1]) {
    cleaned = fenceMatch[1].trim()
  }

  // Extract outermost JSON array — handles stray text before or after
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

// ─── Main export ──────────────────────────────────────────────────────────────

/** Returns complete source or a safe failure; unfinished answers never become revisions. */
export async function generateApp(value: unknown): Promise<AgentOutput> {
  const input = parseEditInput({ ...(typeof value === 'object' && value !== null ? value : {}), version: 1, files: [{ path: 'input', content: '' }] })
  try {
    const guidance = skillGuidanceMessage(input.skills_v1)
    const response = await client.chat.completions.create(
      buildCompletionParams({
        model: MODEL,
        temperature: 0.1,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT + '\n' + SKILL_AUTHORITY },
          ...(guidance ? [{ role: 'user' as const, content: guidance }] : []),
          { role: 'user', content: attachmentPromptContent(buildUserMessage(input), input.attachments_v1) },
        ],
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
    const files = parseFileTree(choice.message.content)
    return { files }
  } catch (error) {
    const code = classifyGenerationFailure(error)
    throw new GenerationContractError(code, GENERATION_ERROR_MESSAGES[code])
  }
}
/** Edits a complete frozen revision through a versioned operations contract. */
export async function editApp(value: unknown): Promise<EditOutput> {
  const input = parseEditInput(value)
  try {
    const response = await client.chat.completions.create(
      buildCompletionParams({
        model: MODEL,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: EDIT_SYSTEM_PROMPT + '\n' + SKILL_AUTHORITY }, { role: 'user', content: attachmentPromptContent(JSON.stringify({ ...input, attachments_v1: undefined }), input.attachments_v1) }],
      }),
      { maxRetries: 0 },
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
    throw new EditContractError('edit_model_error', 'Next.js edit generation failed. Check the selected model and structured response contract.', { cause: error })
  }
}
