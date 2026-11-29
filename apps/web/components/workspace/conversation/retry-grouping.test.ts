import { describe, expect, test } from "bun:test";
import { INITIAL_BUILD_STATE, type BuildStreamState } from "@/lib/builds/build-state";
import type {
  ConversationMessage,
  ConversationTurn,
} from "@/lib/conversations/contracts";
import {
  groupConversationTurns,
  groupLegacyBuilds,
  resolveBuildRetryChain,
  type RetryableBuild,
} from "./retry-grouping";

function makeBuild(overrides: Partial<RetryableBuild> & { id: string }): RetryableBuild {
  return {
    prompt: "Build app",
    model: "model-a",
    provider: "provider-a",
    stack: "nextjs",
    parentBuildId: null,
    status: "failed",
    attemptCount: 3,
    buildLog: null,
    errorMessage: null,
    deployedUrl: null,
    files: null,
    createdAt: "2026-11-28T16:00:00.000Z",
    ...overrides,
  };
}

function makeTurn(overrides: Partial<ConversationTurn> & { id: string }): ConversationTurn {
  return {
    status: "completed",
    mode: "ask",
    baseBuildId: "base-1",
    buildId: null,
    errorMessage: null,
    model: "model-a",
    provider: "provider-a",
    ...overrides,
  };
}

function makeMessage(
  turnId: string,
  sequence: number,
  role: "user" | "assistant",
  content: string,
  authorId = "user-1",
): ConversationMessage {
  return {
    id: `${turnId}-${sequence}`,
    turnId,
    sequence,
    role,
    content,
    kind: role === "user" ? "message" : "answer",
    createdAt: "2026-11-28T16:00:00.000Z",
    author: role === "user" ? { id: authorId, name: "James", pictureUrl: null } : null,
  };
}

describe("retry grouping", () => {
  test("groups multi-step build retry chains inside the owning turn without leaking to legacy", () => {
    const b1 = makeBuild({ id: "b1", status: "failed", createdAt: "2026-11-28T16:00:00.000Z" });
    const b2 = makeBuild({ id: "b2", status: "failed", parentBuildId: "b1", createdAt: "2026-11-28T16:01:00.000Z" });
    const b3 = makeBuild({ id: "b3", status: "success", parentBuildId: "b2", createdAt: "2026-11-28T16:02:00.000Z" });
    const linked = new Set(["b1"]);

    const resolved = resolveBuildRetryChain("b1", [b3, b1, b2], linked, INITIAL_BUILD_STATE);
    expect(resolved.chain.map((entry) => entry.id)).toEqual(["b1", "b2", "b3"]);
    expect(Array.from(resolved.ownedIds).sort()).toEqual(["b1", "b2", "b3"]);
    expect(groupLegacyBuilds([b3, b1, b2], resolved.ownedIds, INITIAL_BUILD_STATE)).toHaveLength(0);
  });

  test("attaches an in-flight retry immediately via retryingFromBuildId before builds refetch", () => {
    const b1 = makeBuild({ id: "b1", status: "failed" });
    const live: BuildStreamState = {
      ...INITIAL_BUILD_STATE,
      buildId: "b2-live",
      streamed: true,
      phase: { name: "generating", attempt: 1, message: "Generating..." },
    };
    const resolved = resolveBuildRetryChain("b1", [b1], new Set(["b1"]), live, "b1");
    expect(resolved.chain.map((entry) => entry.id)).toEqual(["b1", "b2-live"]);
    expect(resolved.chain[1]?.state?.buildId).toBe("b2-live");
    expect(resolved.ownedIds.has("b2-live")).toBe(true);
  });

  test("does not swallow follow-up builds owned by another conversation turn", () => {
    const b1 = makeBuild({ id: "b1", status: "success", createdAt: "2026-11-28T16:00:00.000Z" });
    const b2 = makeBuild({ id: "b2", status: "failed", parentBuildId: "b1", createdAt: "2026-11-28T16:05:00.000Z" });
    const linked = new Set(["b1", "b2"]);

    const first = resolveBuildRetryChain("b1", [b1, b2], linked, INITIAL_BUILD_STATE);
    const second = resolveBuildRetryChain("b2", [b1, b2], linked, INITIAL_BUILD_STATE);
    expect(first.chain.map((entry) => entry.id)).toEqual(["b1"]);
    expect(second.chain.map((entry) => entry.id)).toEqual(["b2"]);
  });

  test("groups failed chat turn retries with matching prompt, mode, author and base revision", () => {
    const t1 = makeTurn({ id: "t1", status: "failed", errorMessage: "Provider unavailable" });
    const t2 = makeTurn({ id: "t2", status: "completed" });
    const groups = groupConversationTurns([
      { turnId: "t1", turn: t1, messages: [makeMessage("t1", 1, "user", "Explain this revision")] },
      {
        turnId: "t2",
        turn: t2,
        messages: [
          makeMessage("t2", 2, "user", "Explain this revision"),
          makeMessage("t2", 3, "assistant", "Recovered response"),
        ],
      },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.attempts.map((attempt) => attempt.turnId)).toEqual(["t1", "t2"]);
  });

  test("keeps repeated identical prompts separate after a completed turn", () => {
    const t1 = makeTurn({ id: "t1", status: "completed", mode: "plan" });
    const t2 = makeTurn({ id: "t2", status: "completed", mode: "plan" });
    const groups = groupConversationTurns([
      {
        turnId: "t1",
        turn: t1,
        messages: [
          makeMessage("t1", 1, "user", "Why did it fail?"),
          makeMessage("t1", 2, "assistant", "Answer 1"),
        ],
      },
      {
        turnId: "t2",
        turn: t2,
        messages: [
          makeMessage("t2", 3, "user", "Why did it fail?"),
          makeMessage("t2", 4, "assistant", "Answer 2"),
        ],
      },
    ]);
    expect(groups).toHaveLength(2);
  });
});
