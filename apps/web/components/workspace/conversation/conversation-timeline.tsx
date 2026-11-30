"use client";
// COMPONENT: Persisted messages and distinct execution activity
// Combines saved user/model messages with distinct build execution activity.
import { useEffect, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import {
  ACTIVE_TURN_STATUSES,
  type ConversationMessage,
  type ConversationTurn,
} from "@/lib/conversations/contracts";
import {
  DatabaseWorkflowCard,
  useDatabaseWorkflowCards,
} from "./database-workflow";
import { SkillsUsed } from "./skills-used";
import { ExecutionActivity } from "./execution-activity";
import { AssistantMessage } from "./assistant-message";
import { PromptRow, ActivityRow } from "./timeline";
import {
  groupConversationTurns,
  groupLegacyBuilds,
  resolveBuildRetryChain,
  type BuildChainEntry,
  type RetryableBuild,
  type TurnRetryGroup,
} from "./retry-grouping";
import type { BuildStreamState } from "@/lib/builds/build-state";

export type WorkspaceBuild = RetryableBuild;

function AttemptPager({
  currentIndex,
  total,
  label,
  onSelect,
}: {
  currentIndex: number;
  total: number;
  label: string;
  onSelect: (index: number) => void;
}): React.JSX.Element | null {
  if (total <= 1) return null;
  const safeIndex = Math.min(Math.max(currentIndex, 0), total - 1);
  return (
    <div
      className="flex items-center gap-1.5 text-[11px] text-[var(--color-text-3)]"
      data-attempt-pager
    >
      <button
        type="button"
        aria-label="Previous attempt"
        disabled={safeIndex === 0}
        onClick={() => onSelect(Math.max(0, safeIndex - 1))}
        className="inline-flex size-5 items-center justify-center rounded border border-[var(--color-border)] text-[var(--color-text-2)] transition-colors hover:text-[var(--color-text-1)] disabled:opacity-40"
      >
        <ChevronLeftIcon className="size-3" />
      </button>
      <span className="font-mono tabular-nums">
        {label} {safeIndex + 1} / {total}
      </span>
      <button
        type="button"
        aria-label="Next attempt"
        disabled={safeIndex >= total - 1}
        onClick={() => onSelect(Math.min(total - 1, safeIndex + 1))}
        className="inline-flex size-5 items-center justify-center rounded border border-[var(--color-border)] text-[var(--color-text-2)] transition-colors hover:text-[var(--color-text-1)] disabled:opacity-40"
      >
        <ChevronRightIcon className="size-3" />
      </button>
    </div>
  );
}

function BuildActivity({
  chain,
  onView,
  onRetry,
  outcome,
}: {
  outcome?: string;
  chain: BuildChainEntry<WorkspaceBuild>[];
  onView: (buildId: string, tab?: "preview" | "code" | "logs" | "database") => void;
  onRetry?: (build: WorkspaceBuild) => void;
}): React.JSX.Element | null {
  const [selectedIndex, setSelectedIndex] = useState(
    Math.max(0, chain.length - 1),
  );
  useEffect(() => {
    setSelectedIndex(Math.max(0, chain.length - 1));
  }, [chain.length]);

  const safeIndex = Math.min(Math.max(selectedIndex, 0), chain.length - 1);
  const entry = chain[safeIndex];
  if (!entry) return null;

  const { id, build, state } = entry;
  const phase = state?.phase;
  const status =
    phase?.name === "idle" || !phase
      ? (build?.status ?? "pending")
      : phase.name;
  const terminal = status === "success" || status === "failed";
  const errorMessage =
    phase && "error" in phase
      ? phase.error
      : (build?.errorMessage ?? undefined);
  const hasLogs = Boolean(state?.logs.length || build?.buildLog);
  const targetTab: "preview" | "code" | "logs" | "database" = !terminal
    ? "logs"
    : status === "success"
      ? "preview"
      : errorMessage && /database|recovery/i.test(errorMessage)
        ? "database"
        : hasLogs
          ? "logs"
          : "code";
  const isLatest = safeIndex === chain.length - 1;
  const effectiveOutcome = isLatest ? (outcome ?? build?.outcome) : build?.outcome;
  return (
    <div className="workspace-build-activity space-y-2" data-build-activity>
      <ActivityRow
        status={
          status === "success" ||
          status === "failed" ||
          status === "generating" ||
          status === "building" ||
          status === "retrying"
            ? status
            : "pending"
        }
        message={phase && "message" in phase ? phase.message : undefined}
        attempt={
          phase && "attempt" in phase ? phase.attempt : build?.attemptCount
        }
        fileCount={state?.files?.length ?? build?.files?.length}
        error={errorMessage}
        errorTitle={
          phase?.name === "failed" && phase.outcomeUnknown
            ? "Build outcome unconfirmed"
            : effectiveOutcome === "cancelled"
              ? "Build cancelled"
              : effectiveOutcome === "interrupted"
                ? "Build interrupted"
                : undefined
        }
        onRetry={
          isLatest &&
          onRetry &&
          build &&
          status === "failed" &&
          !(phase?.name === "failed" && phase.outcomeUnknown)
            ? () => onRetry(build)
            : undefined
        }
      />
      <AttemptPager
        currentIndex={safeIndex}
        total={chain.length}
        label="Retry"
        onSelect={setSelectedIndex}
      />
      <button
        type="button"
        onClick={() => onView(id, targetTab)}
        className="text-xs underline"
      >
        {phase?.name === "failed" && phase.outcomeUnknown
          ? "Reconnect build progress"
          : terminal
            ? "View revision"
            : "View build progress"}
      </button>
      <SkillsUsed buildId={id} />
      <ExecutionActivity
        buildId={id}
        active={Boolean(state) && !terminal}
      />
      {state?.logs.length || build?.buildLog ? (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--color-text-2)]">
            Build logs
          </summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--color-surface-2)] p-3 font-mono">
            {state ? state.logs.join("\n") : build?.buildLog}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

function TurnGroupSection({
  group,
  buildChain,
  databaseWorkflows,
  projectId,
  viewerName,
  viewerId,
  disabled,
  onView,
  onRetryBuild,
  onRetryResponse,
  onRevise,
}: {
  group: TurnRetryGroup;
  buildChain: BuildChainEntry<WorkspaceBuild>[] | null;
  databaseWorkflows: ReturnType<typeof useDatabaseWorkflowCards>;
  projectId: string;
  viewerName?: string;
  viewerId?: string;
  disabled: boolean;
  onView: (id: string, tab?: "preview" | "code" | "logs" | "database") => void;
  onRetryBuild: (build: WorkspaceBuild) => void;
  onRetryResponse: (turn: ConversationTurn) => void;
  onRevise?: (message: ConversationMessage) => void;
}): React.JSX.Element {
  const [attemptIndex, setAttemptIndex] = useState(
    Math.max(0, group.attempts.length - 1),
  );
  useEffect(() => {
    setAttemptIndex(Math.max(0, group.attempts.length - 1));
  }, [group.attempts.length]);

  const safeIndex = Math.min(
    Math.max(attemptIndex, 0),
    group.attempts.length - 1,
  );
  const activeAttempt = group.attempts[safeIndex]!;
  const { turnId, messages: entries, turn } = activeAttempt;
  const isLatestAttempt = safeIndex === group.attempts.length - 1;

  return (
    <section className="space-y-3" data-turn-id={turnId}>
      <SkillsUsed items={turn?.skillsUsed ?? []} />
      {entries.map((message) =>
        message.role === "user" ? (
          <PromptRow
            key={message.id}
            author={message.author}
            viewerName={viewerName}
            viewerId={viewerId}
            content={message.content}
            attachments={turn?.attachments}
            timestamp={message.createdAt}
            onRevise={
              !disabled &&
              viewerId &&
              message.author?.id === viewerId &&
              onRevise
                ? () => onRevise(message)
                : undefined
            }
          />
        ) : (
          <AssistantMessage key={message.id} content={message.content} />
        ),
      )}
      {turn?.status === "completed" &&
        !turn.buildId &&
        entries.some(
          (message) =>
            message.role === "assistant" && message.kind === "clarify",
        ) && (
          <p className="text-xs text-[var(--color-text-3)]">
            Clarification requested. No build started for this message.
          </p>
        )}
      {turn && (
        <div className="flex items-center gap-2 text-[11px] text-[var(--color-text-3)]">
          <span>
            {turn.mode === "plan"
              ? "Plan"
              : turn.mode === "auto"
                ? "Auto"
                : turn.mode === "ask"
                  ? "Ask"
                  : "Build"}
          </span>
          {turn.baseBuildId && (
            <button
              type="button"
              className="underline"
              onClick={() => onView(turn.baseBuildId!)}
            >
              Base revision {turn.baseBuildId.slice(0, 8)}
            </button>
          )}
        </div>
      )}
      {databaseWorkflows.data?.workflows
        .filter((card) => card.turnId === turnId)
        .map((card) => (
          <DatabaseWorkflowCard
            key={card.id}
            card={card}
            projectId={projectId}
            canManage={databaseWorkflows.data!.canManage}
            onView={onView}
          />
        ))}
      {turn?.buildId && buildChain ? (
        <BuildActivity
          chain={buildChain}
          outcome={turn.status}
          onView={onView}
          onRetry={disabled ? undefined : onRetryBuild}
        />
      ) : turn && ACTIVE_TURN_STATUSES.has(turn.status) ? (
        <p role="status" className="text-sm text-[var(--color-text-2)]">
          {turn.status === "queued"
            ? "Message queued — waiting for the API worker."
            : "Preparing a response…"}
        </p>
      ) : turn &&
        ["failed", "interrupted", "cancelled"].includes(turn.status) ? (
        <div className="space-y-2 rounded-md border border-[var(--color-border)] p-3 text-sm">
          <p>
            {turn.status === "interrupted"
              ? "Response interrupted"
              : turn.status === "cancelled"
                ? "Response cancelled"
                : "Response unavailable"}
          </p>
          {turn.errorMessage && (
            <p className="text-[var(--color-text-2)]">{turn.errorMessage}</p>
          )}
          {isLatestAttempt && (
            <button
              type="button"
              disabled={disabled}
              className="text-xs underline disabled:opacity-50"
              onClick={() => onRetryResponse(turn)}
            >
              Retry response
            </button>
          )}
        </div>
      ) : null}
      <AttemptPager
        currentIndex={safeIndex}
        total={group.attempts.length}
        label="Retry"
        onSelect={setAttemptIndex}
      />
    </section>
  );
}

/** Keeps real messages, tool activity and legacy build history distinct without duplicating retries. */
export function ConversationTimeline({
  projectId,
  viewerName,
  viewerId,
  messages,
  turns,
  builds,
  execution,
  retryingFromBuildId,
  disabled,
  onView,
  onRetryBuild,
  onRetryResponse,
  onRevise,
}: {
  projectId: string;
  viewerName?: string;
  viewerId?: string;
  messages: ConversationMessage[];
  turns: ConversationTurn[];
  builds: WorkspaceBuild[];
  execution: BuildStreamState;
  retryingFromBuildId?: string | null;
  disabled: boolean;
  onView: (id: string, tab?: "preview" | "code" | "logs" | "database") => void;
  onRetryBuild: (build: WorkspaceBuild) => void;
  onRetryResponse: (turn: ConversationTurn) => void;
  onRevise?: (message: ConversationMessage) => void;
}): React.JSX.Element {
  const databaseWorkflows = useDatabaseWorkflowCards(projectId);
  const linked = new Set(
    turns.map((turn) => turn.buildId).filter((id): id is string => Boolean(id)),
  );
  const turnChains = new Map<string, BuildChainEntry<WorkspaceBuild>[]>();
  const ownedByTurns = new Set<string>();
  for (const turn of turns) {
    if (!turn.buildId) continue;
    const resolved = resolveBuildRetryChain(
      turn.buildId,
      builds,
      linked,
      execution,
      retryingFromBuildId,
    );
    turnChains.set(turn.id, resolved.chain);
    for (const id of resolved.ownedIds) ownedByTurns.add(id);
  }
  const legacyChains = groupLegacyBuilds(
    builds,
    ownedByTurns,
    execution,
    retryingFromBuildId,
  );
  const ownedByLegacy = new Set<string>();
  for (const entry of legacyChains) {
    for (const id of entry.ownedIds) ownedByLegacy.add(id);
  }
  const unlinkedExecution =
    execution.streamed &&
    execution.buildId &&
    !ownedByTurns.has(execution.buildId) &&
    !ownedByLegacy.has(execution.buildId)
      ? execution.buildId
      : null;
  const unlinkedBuild = builds.find((build) => build.id === unlinkedExecution);

  const groupedMessages = new Map<string, ConversationMessage[]>();
  for (const message of messages)
    groupedMessages.set(message.turnId, [
      ...(groupedMessages.get(message.turnId) ?? []),
      message,
    ]);
  const turnGroups = groupConversationTurns(
    [...groupedMessages].map(([turnId, entries]) => ({
      turnId,
      messages: entries,
      turn: turns.find((value) => value.id === turnId),
    })),
  );

  return (
    <div className="flex flex-col gap-6" aria-label="Project conversation">
      {databaseWorkflows.error && (
        <p role="alert" className="text-xs text-[var(--color-text-2)]">
          Database approval cards could not be loaded. Refresh before approving
          work.
        </p>
      )}
      {legacyChains.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--color-text-2)]">
            Build history outside this conversation ({legacyChains.length})
          </summary>
          <div className="mt-3 space-y-4">
            {legacyChains.map((entry) => {
              const latestLegacy = entry.chain.at(-1)?.build ?? entry.chain[0]?.build;
              return (
                <div key={entry.id} className="space-y-2">
                  {latestLegacy?.prompt && (
                    <p className="text-[var(--color-text-2)]">
                      {latestLegacy.prompt}
                    </p>
                  )}
                  <BuildActivity
                    chain={entry.chain}
                    onView={onView}
                    onRetry={disabled ? undefined : onRetryBuild}
                  />
                </div>
              );
            })}
          </div>
        </details>
      )}
      {unlinkedExecution && (
        <section
          className="space-y-2"
          aria-label="Build activity outside conversation"
        >
          <p className="text-xs text-[var(--color-text-3)]">
            Build activity outside the conversation
          </p>
          <BuildActivity
            chain={[
              {
                id: unlinkedExecution,
                build: unlinkedBuild,
                state: execution,
              },
            ]}
            onView={onView}
            onRetry={disabled ? undefined : onRetryBuild}
          />
        </section>
      )}
      {turnGroups.map((group) => {
        const activeTurnId = group.attempts.at(-1)?.turnId;
        const chain = activeTurnId ? (turnChains.get(activeTurnId) ?? null) : null;
        return (
          <TurnGroupSection
            key={group.id}
            group={group}
            buildChain={chain}
            databaseWorkflows={databaseWorkflows}
            projectId={projectId}
            viewerName={viewerName}
            viewerId={viewerId}
            disabled={disabled}
            onView={onView}
            onRetryBuild={onRetryBuild}
            onRetryResponse={onRetryResponse}
            onRevise={onRevise}
          />
        );
      })}
      {!messages.length && !legacyChains.length && !unlinkedExecution && (
        <p className="text-sm text-[var(--color-text-2)]">
          Discuss your app, ask a question, or describe what to build.
        </p>
      )}
    </div>
  );
}
