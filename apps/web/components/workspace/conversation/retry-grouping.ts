// COMPONENT: In-place retry grouping for conversation builds and turns
// PURPOSE: Keep build retries and retried failed responses inside their originating turn card.
// INPUTS: Builds, turns, message groups, live build execution state, and active retry source id.
// OUTPUTS: Ordered turn retry groups, per-turn build retry chains, and genuinely unlinked/legacy chains.
// STEPS: Group consecutive failed turn retries; resolve parentBuildId retry chains per turn; isolate legacy chains.
// EDGE CASES: Pending live retries before builds refetch; follow-up builds linked to later turns.
// ERROR STATES: Missing build rows retain live SSE entries cleanly by buildId.

import type {
  ConversationMessage,
  ConversationTurn,
} from "@/lib/conversations/contracts";
import type { BuildStreamState } from "@/lib/builds/build-state";

export interface RetryableBuild {
  author?: { id: string; name: string; pictureUrl: string | null } | null;
  id: string;
  prompt: string;
  model: string | null;
  provider: string | null;
  stack: string | null;
  parentBuildId: string | null;
  status: string;
  outcome?: string | null;
  attemptCount: number;
  buildLog: string | null;
  errorMessage: string | null;
  deployedUrl: string | null;
  files: Array<{ path: string; content: string }> | null;
  createdAt: string;
}

export interface BuildChainEntry<TBuild extends RetryableBuild = RetryableBuild> {
  id: string;
  build?: TBuild;
  state?: BuildStreamState;
}

export interface TurnAttemptEntry {
  turnId: string;
  messages: ConversationMessage[];
  turn?: ConversationTurn;
}

export interface TurnRetryGroup {
  id: string;
  attempts: TurnAttemptEntry[];
}

const RETRYABLE_TURN_FAILURE_STATUSES = new Set([
  "failed",
  "interrupted",
  "cancelled",
]);

function createdAtMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function userAuthorIdentity(
  attempt: TurnAttemptEntry,
): string | null {
  const userMessage = attempt.messages.find((entry) => entry.role === "user");
  return userMessage?.author?.id ?? attempt.turn?.actorId ?? null;
}

function canGroupTurnRetry(
  previous: TurnAttemptEntry | undefined,
  next: TurnAttemptEntry,
): boolean {
  if (!previous?.turn || !next.turn) return false;
  if (previous.turn.buildId || !RETRYABLE_TURN_FAILURE_STATUSES.has(previous.turn.status)) {
    return false;
  }
  const previousPrompt = previous.messages.find((entry) => entry.role === "user");
  const nextPrompt = next.messages.find((entry) => entry.role === "user");
  if (!previousPrompt || !nextPrompt) return false;
  if (previousPrompt.content.trim() !== nextPrompt.content.trim()) return false;
  if (previous.turn.mode !== next.turn.mode) return false;
  if (previous.turn.baseBuildId !== next.turn.baseBuildId) return false;
  return userAuthorIdentity(previous) === userAuthorIdentity(next);
}

/**
 * Resolves a failed-and-retried build chain starting at `rootBuildId` without swallowing
 * follow-up builds owned by other conversation turns.
 */
export function resolveBuildRetryChain<TBuild extends RetryableBuild>(
  rootBuildId: string,
  builds: readonly TBuild[],
  linkedBuildIds: ReadonlySet<string>,
  execution: BuildStreamState,
  activeRetryFromBuildId?: string | null,
): { chain: BuildChainEntry<TBuild>[]; ownedIds: Set<string> } {
  const byId = new Map(builds.map((build) => [build.id, build]));
  const sortedBuilds = [...builds].sort(
    (left, right) => createdAtMs(left.createdAt) - createdAtMs(right.createdAt),
  );
  const chain: BuildChainEntry<TBuild>[] = [
    {
      id: rootBuildId,
      build: byId.get(rootBuildId),
      state: execution.buildId === rootBuildId ? execution : undefined,
    },
  ];
  const ownedIds = new Set<string>([rootBuildId]);

  let grew = true;
  while (grew) {
    grew = false;
    for (const candidate of sortedBuilds) {
      if (ownedIds.has(candidate.id) || linkedBuildIds.has(candidate.id)) continue;
      if (!candidate.parentBuildId || !ownedIds.has(candidate.parentBuildId)) continue;
      const parent = byId.get(candidate.parentBuildId);
      // Explicit retries only branch from failed builds and have no conversation turn of their own.
      if (parent && parent.status !== "failed") continue;
      ownedIds.add(candidate.id);
      chain.push({
        id: candidate.id,
        build: candidate,
        state: execution.buildId === candidate.id ? execution : undefined,
      });
      grew = true;
    }
  }

  if (
    execution.streamed &&
    execution.buildId &&
    !ownedIds.has(execution.buildId) &&
    !linkedBuildIds.has(execution.buildId) &&
    activeRetryFromBuildId &&
    ownedIds.has(activeRetryFromBuildId)
  ) {
    ownedIds.add(execution.buildId);
    chain.push({
      id: execution.buildId,
      build: byId.get(execution.buildId),
      state: execution,
    });
  }

  return { chain, ownedIds };
}

/**
 * Groups consecutive retried conversation turns (failed/interrupted/cancelled chat turns
 * retried with identical prompt, mode, author and base revision) into one visual group.
 */
export function groupConversationTurns(
  orderedEntries: readonly TurnAttemptEntry[],
): TurnRetryGroup[] {
  const groups: TurnRetryGroup[] = [];
  for (const entry of orderedEntries) {
    const previousGroup = groups.at(-1);
    const previousAttempt = previousGroup?.attempts.at(-1);
    if (previousGroup && canGroupTurnRetry(previousAttempt, entry)) {
      previousGroup.attempts.push(entry);
      continue;
    }
    groups.push({
      id: entry.turnId,
      attempts: [entry],
    });
  }
  return groups;
}

/**
 * Groups unlinked pre-conversation or standalone legacy builds into in-place retry chains,
 * returning newest chains first.
 */
export function groupLegacyBuilds<TBuild extends RetryableBuild>(
  builds: readonly TBuild[],
  ownedByTurns: ReadonlySet<string>,
  execution: BuildStreamState,
  activeRetryFromBuildId?: string | null,
): Array<{ id: string; chain: BuildChainEntry<TBuild>[]; ownedIds: Set<string> }> {
  const remaining = builds.filter((build) => !ownedByTurns.has(build.id));
  const remainingById = new Map(remaining.map((build) => [build.id, build]));
  const excludedIds = new Set<string>(ownedByTurns);
  const visited = new Set<string>();
  const chains: Array<{ id: string; chain: BuildChainEntry<TBuild>[]; ownedIds: Set<string> }> = [];

  const sorted = [...remaining].sort(
    (left, right) => createdAtMs(left.createdAt) - createdAtMs(right.createdAt),
  );
  for (const build of sorted) {
    if (visited.has(build.id)) continue;
    const parent = build.parentBuildId ? remainingById.get(build.parentBuildId) : undefined;
    // Skip builds whose failed parent is also in `remaining` — they belong in that parent's chain.
    if (parent && parent.status === "failed") continue;
    const resolved = resolveBuildRetryChain(
      build.id,
      remaining,
      excludedIds,
      execution,
      activeRetryFromBuildId,
    );
    for (const id of resolved.ownedIds) visited.add(id);
    chains.push({ id: build.id, ...resolved });
  }

  return chains.reverse();
}
