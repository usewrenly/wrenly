// COMPONENT: Categorized inference and generation failure contracts
// PURPOSE: Map provider HTTP/transport and model completion failures into safe, retry-aware user messages.
// INPUTS: Raw HTTP status codes, transport errors, or thrown SDK errors from model providers.
// OUTPUTS: Bounded GenerationErrorCode values, non-retryability flags, and static user-facing copy.
// STEPS: Classify contract errors first, then transport errors, then HTTP status codes, defaulting safely.
// EDGE CASES: Unknown status codes map to generic rejection/unavailable codes; raw upstream bodies are never echoed.
// ERROR STATES: Unrecognized errors fall back to generation_model_error without leaking prompts, secrets, or source.

import { InferenceTransportError } from "../network/transport";

export const PROVIDER_ERROR_CODES = [
  "provider_auth_error",
  "provider_insufficient_credits",
  "provider_model_not_found",
  "provider_rate_limited",
  "provider_request_rejected",
  "provider_unavailable",
  "provider_unreachable",
] as const;

export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

export const GENERATION_ERROR_CODES = [
  ...PROVIDER_ERROR_CODES,
  "generation_response_truncated",
  "generation_response_unfinished",
  "generation_invalid_json",
  "generation_invalid_output",
  "generation_model_error",
] as const;

export type GenerationErrorCode = (typeof GENERATION_ERROR_CODES)[number];

export const GENERATION_ERROR_MESSAGES: Record<GenerationErrorCode, string> = {
  provider_auth_error:
    "The model provider rejected the saved credentials (HTTP 401/403). Check your API key in Settings → Models.",
  provider_insufficient_credits:
    "The model provider reported insufficient credits or billing required (HTTP 402). Check your provider account or switch models.",
  provider_model_not_found:
    "The selected model was not found on this provider (HTTP 404). Choose another model and retry.",
  provider_rate_limited:
    "The model provider rate-limited this request (HTTP 429 — token or request limit reached). Wait a moment, pick a model with a higher limit, or check your provider plan, then retry.",
  provider_request_rejected:
    "The model provider rejected this request (HTTP 400). The prompt or model parameters may exceed this provider's limits.",
  provider_unavailable:
    "The model provider is temporarily unavailable (HTTP 5xx). Try again shortly or switch providers.",
  provider_unreachable:
    "Could not reach the model provider. Check that the provider endpoint is online and try again.",
  generation_response_truncated:
    "The model reached its output token limit before finishing the app. Try a model with a larger output budget or ask for a smaller initial app.",
  generation_response_unfinished:
    "The model did not return a complete source response. Try again or select another model.",
  generation_invalid_json:
    "The model returned invalid JSON instead of a complete file list.",
  generation_invalid_output:
    "The model returned an invalid source file list.",
  generation_model_error:
    "The generation model request failed. Check the configured provider and selected model.",
};

// Provider-side credential, quota, billing, rate-limit, and availability errors
// will not be fixed by feeding the same error into a 3-attempt JSON repair loop.
export const NON_RETRYABLE_GENERATION_ERROR_CODES: ReadonlySet<GenerationErrorCode> =
  new Set<GenerationErrorCode>(PROVIDER_ERROR_CODES);

/** Safe structured failure thrown by framework generation helpers without raw upstream details. */
export class GenerationContractError extends Error {
  constructor(
    public readonly code: GenerationErrorCode,
    message: string = GENERATION_ERROR_MESSAGES[code],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GenerationContractError";
  }
}

/** Maps an upstream provider HTTP status into a safe, fixed provider error category. */
export function classifyProviderHttpStatus(status: number): ProviderErrorCode {
  if (status === 401 || status === 403) return "provider_auth_error";
  if (status === 402) return "provider_insufficient_credits";
  if (status === 404) return "provider_model_not_found";
  if (status === 429) return "provider_rate_limited";
  if (status >= 500) return "provider_unavailable";
  return "provider_request_rejected";
}

/** Categorizes an SDK, transport, or generation contract failure without reading raw provider payloads. */
export function classifyGenerationFailure(error: unknown): GenerationErrorCode {
  if (error instanceof GenerationContractError) return error.code;
  if (error instanceof InferenceTransportError) return "provider_unreachable";
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return classifyProviderHttpStatus(error.status);
  }
  return "generation_model_error";
}
