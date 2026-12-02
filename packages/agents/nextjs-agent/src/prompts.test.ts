import { expect, test } from "bun:test";
import { EDIT_SYSTEM_PROMPT } from "./edit-prompt";
import { SYSTEM_PROMPT } from "./index";

test("generation and edit prompts require proxy-aware origin and protocol-based cookie security", () => {
  for (const prompt of [SYSTEM_PROMPT, EDIT_SYSTEM_PROMPT]) {
    expect(prompt).toContain("x-forwarded-proto");
    expect(prompt).toContain("x-forwarded-host");
    expect(prompt).toContain("new URL(request.url).origin");
    expect(prompt).toContain("NODE_ENV === 'production'");
  }
});
