import { describe, expect, test } from "bun:test";
import {
  classifyGenerationFailure,
  classifyProviderHttpStatus,
  GENERATION_ERROR_MESSAGES,
  GenerationContractError,
  InferenceTransportError,
  NON_RETRYABLE_GENERATION_ERROR_CODES,
} from "../../src";

describe("generation error classification", () => {
  test("maps HTTP statuses to safe fixed provider error categories", () => {
    expect(classifyProviderHttpStatus(401)).toBe("provider_auth_error");
    expect(classifyProviderHttpStatus(403)).toBe("provider_auth_error");
    expect(classifyProviderHttpStatus(402)).toBe("provider_insufficient_credits");
    expect(classifyProviderHttpStatus(404)).toBe("provider_model_not_found");
    expect(classifyProviderHttpStatus(429)).toBe("provider_rate_limited");
    expect(classifyProviderHttpStatus(500)).toBe("provider_unavailable");
    expect(classifyProviderHttpStatus(503)).toBe("provider_unavailable");
    expect(classifyProviderHttpStatus(400)).toBe("provider_request_rejected");
    expect(classifyProviderHttpStatus(422)).toBe("provider_request_rejected");
  });

  test("marks provider errors non-retryable and completion errors retryable", () => {
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("provider_rate_limited")).toBe(true);
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("provider_insufficient_credits")).toBe(true);
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("provider_auth_error")).toBe(true);
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("provider_unreachable")).toBe(true);
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("generation_invalid_json")).toBe(false);
    expect(NON_RETRYABLE_GENERATION_ERROR_CODES.has("generation_response_truncated")).toBe(false);
  });

  test("classifies contract, transport, and HTTP SDK errors without leaking raw text", () => {
    expect(classifyGenerationFailure(new GenerationContractError("generation_invalid_json"))).toBe(
      "generation_invalid_json",
    );
    expect(classifyGenerationFailure(new InferenceTransportError("provider-secret-host"))).toBe(
      "provider_unreachable",
    );
    expect(classifyGenerationFailure(Object.assign(new Error("raw-secret-body"), { status: 429 }))).toBe(
      "provider_rate_limited",
    );
    expect(classifyGenerationFailure(new Error("raw-secret-body"))).toBe(
      "generation_model_error",
    );
    for (const message of Object.values(GENERATION_ERROR_MESSAGES)) {
      expect(message).not.toContain("raw-secret-body");
    }
  });
});
