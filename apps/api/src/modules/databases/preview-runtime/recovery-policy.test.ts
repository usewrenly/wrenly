import { test, expect } from "bun:test";
import { canRecoverPreviewSessionCleanup } from "./recovery-policy";
import { previewRuntimeCleanupTarget } from "./runtime-policy";
const claim = {
  previewId: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  buildId: crypto.randomUUID(),
  token: crypto.randomUUID(),
};
const journal = {
  cleanupEffect: {
    kind: "sessions",
    id: previewRuntimeCleanupTarget(claim, "sessions"),
  },
  completedCleanupEffects: ["application", "socket"].map((kind) => ({
    kind,
    id: previewRuntimeCleanupTarget(claim, kind as "application" | "socket"),
  })),
  cleanupLeaseExpiresAt: new Date(0),
  cleanupDeadlineAt: new Date(0),
};
test("expired session cleanup needs exact prior application and socket receipts", () => {
  expect(canRecoverPreviewSessionCleanup(claim, journal)).toBe(true);
  expect(
    canRecoverPreviewSessionCleanup(claim, {
      ...journal,
      cleanupEffect: { kind: "artifact", id: journal.cleanupEffect.id },
    }),
  ).toBe(false);
  expect(
    canRecoverPreviewSessionCleanup(claim, {
      ...journal,
      completedCleanupEffects: [],
    }),
  ).toBe(false);
  expect(
    canRecoverPreviewSessionCleanup(claim, {
      ...journal,
      cleanupLeaseExpiresAt: new Date(Date.now() + 10000),
    }),
  ).toBe(false);
  expect(
    canRecoverPreviewSessionCleanup(
      { ...claim, previewId: crypto.randomUUID() },
      journal,
    ),
  ).toBe(false);
});

test("reordered cleanup receipts cannot authorize recovery", () => {
  expect(
    canRecoverPreviewSessionCleanup(claim, {
      ...journal,
      completedCleanupEffects: [...journal.completedCleanupEffects].reverse(),
    }),
  ).toBe(false);
});
