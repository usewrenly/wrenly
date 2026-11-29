"use client";
// Circular context usage indicator and user model settings popover inside the Composer.
import { useEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { CheckIcon, RotateCcwIcon } from "lucide-react";
import type { ModelOption } from "@/lib/models/discovery";
import {
  DEFAULT_MODEL_SETTINGS_STATE,
  useModelSettings,
  useSaveModelSettings,
  type ReasoningEffortChoice,
  type ServiceTierChoice,
  type UserModelSettings,
} from "@/lib/models/model-settings";

export interface ComposerContextUsage {
  conversationChars: number;
  revisionChars: number;
  messageCount: number;
}

const CHARS_PER_TOKEN_ESTIMATE = 4;
const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const HIGH_USAGE_PERCENT = 75;
const CRITICAL_USAGE_PERCENT = 90;

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

export function ContextUsagePopover({
  activeModel,
  draftText,
  usage,
  disabled,
}: {
  activeModel?: ModelOption;
  draftText: string;
  usage?: ComposerContextUsage;
  disabled?: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const { data } = useModelSettings();
  const saveMutation = useSaveModelSettings();
  const savedState = data ?? DEFAULT_MODEL_SETTINGS_STATE;

  const [form, setForm] = useState<UserModelSettings>(savedState.settings);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setForm(savedState.settings);
  }, [savedState.settings, open]);

  const draftTokens = Math.ceil(draftText.length / CHARS_PER_TOKEN_ESTIMATE);
  const conversationTokens = Math.ceil(
    (usage?.conversationChars ?? 0) / CHARS_PER_TOKEN_ESTIMATE,
  );
  const revisionTokens = Math.ceil(
    (usage?.revisionChars ?? 0) / CHARS_PER_TOKEN_ESTIMATE,
  );
  const usedTokens = draftTokens + conversationTokens + revisionTokens;
  const contextWindow = activeModel?.contextWindow;
  const percentUsed =
    contextWindow && contextWindow > 0
      ? Math.min(100, Math.round((usedTokens / contextWindow) * 100))
      : null;
  const percentLeft =
    percentUsed !== null ? Math.max(0, 100 - percentUsed) : null;

  const strokeDashoffset =
    percentUsed !== null
      ? RING_CIRCUMFERENCE * (1 - Math.min(percentUsed, 100) / 100)
      : RING_CIRCUMFERENCE * 0.85;

  const ringColor =
    percentUsed !== null && percentUsed >= CRITICAL_USAGE_PERCENT
      ? "var(--color-error)"
      : percentUsed !== null && percentUsed >= HIGH_USAGE_PERCENT
        ? "var(--color-warning)"
        : "var(--color-accent)";

  const availableEfforts: ReasoningEffortChoice[] =
    activeModel?.reasoningEfforts?.length
      ? [
          "default",
          ...(activeModel.reasoningEfforts.filter((effort) =>
            ["low", "medium", "high", "xhigh"].includes(effort),
          ) as ReasoningEffortChoice[]),
        ]
      : ["default", "low", "medium", "high", "xhigh"];

  const hasChanges =
    form.useDefaults !== savedState.settings.useDefaults ||
    form.reasoningEffort !== savedState.settings.reasoningEffort ||
    form.serviceTier !== savedState.settings.serviceTier ||
    form.maxOutputTokens !== savedState.settings.maxOutputTokens ||
    form.timeoutSeconds !== savedState.settings.timeoutSeconds;

  const save = async (next: UserModelSettings): Promise<void> => {
    setError("");
    setNotice("");
    try {
      await saveMutation.mutateAsync(next);
      setNotice("Saved for your next prompts and builds.");
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Could not save model settings.",
      );
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        disabled={disabled}
        aria-label="Context window and model settings"
        title={
          percentUsed !== null && contextWindow
            ? `Context: ${percentUsed}% used (~${formatTokenCount(usedTokens)} / ${formatTokenCount(contextWindow)} tokens)`
            : `Context & model settings (~${formatTokenCount(usedTokens)} tokens)`
        }
        className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-transparent bg-transparent px-2 text-[11px] font-medium text-[var(--color-text-2)] transition-colors hover:border-[var(--color-border)] hover:bg-[var(--color-bg)] hover:text-[var(--color-text-1)] disabled:opacity-45"
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 18 18"
          aria-hidden="true"
          className="-rotate-90"
        >
          <circle
            cx="9"
            cy="9"
            r={RING_RADIUS}
            fill="none"
            stroke="var(--color-border-2)"
            strokeWidth="2.2"
          />
          <circle
            cx="9"
            cy="9"
            r={RING_RADIUS}
            fill="none"
            stroke={contextWindow ? ringColor : "var(--color-text-3)"}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeDashoffset}
          />
        </svg>
        {percentUsed !== null && <span>{percentUsed}%</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={10}
          className="z-[65] max-w-[calc(100vw-1.5rem)] outline-none"
        >
          <Popover.Popup className="w-[310px] rounded-2xl border border-[var(--color-border-2)] bg-[var(--color-surface)] p-4 text-xs text-[var(--color-text-1)] shadow-xl">
            <div className="space-y-3">
              <div className="space-y-1.5 border-b border-[var(--color-border)] pb-3 text-center">
                <Popover.Title className="text-[11px] font-medium text-[var(--color-text-3)]">
                  Context window
                </Popover.Title>
                {percentUsed !== null && contextWindow ? (
                  <>
                    <p className="text-sm font-semibold text-[var(--color-text-1)]">
                      {percentUsed}% used ({percentLeft}% left)
                    </p>
                    <p className="font-mono text-[11px] text-[var(--color-text-2)]">
                      ~{formatTokenCount(usedTokens)} /{" "}
                      {formatTokenCount(contextWindow)} tokens used
                    </p>
                    <div className="mx-auto mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-surface-2)]">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.max(percentUsed, 2)}%`,
                          background: ringColor,
                        }}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-semibold text-[var(--color-text-1)]">
                      ~{formatTokenCount(usedTokens)} tokens drafted
                    </p>
                    <p className="text-[11px] text-[var(--color-text-2)]">
                      Model default context window (not truncated by Wrenly)
                    </p>
                  </>
                )}
                <p className="pt-0.5 text-[10.5px] text-[var(--color-text-3)]">
                  {usage
                    ? `${usage.messageCount} messages · ${formatTokenCount(revisionTokens)} source tokens`
                    : "Current draft tokens"}
                </p>
              </div>

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="font-medium text-[var(--color-text-1)]">
                      Model settings
                    </p>
                    <p className="text-[11px] text-[var(--color-text-2)]">
                      Use the model’s native defaults or tune limits.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Use model defaults"
                    aria-checked={form.useDefaults}
                    onClick={() => {
                      setNotice("");
                      setError("");
                      setForm((prev) => ({
                        ...prev,
                        useDefaults: !prev.useDefaults,
                      }));
                    }}
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                      form.useDefaults
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)]"
                        : "border-[var(--color-border-2)] bg-[var(--color-surface-2)]"
                    }`}
                  >
                    <span
                      className={`inline-block size-3.5 rounded-full bg-[var(--color-surface)] transition-transform ${
                        form.useDefaults ? "translate-x-4" : "translate-x-0.5"
                      }`}
                    />
                  </button>
                </div>

                {form.useDefaults ? (
                  <p className="rounded-lg bg-[var(--color-surface-2)] px-2.5 py-2 text-[11px] text-[var(--color-text-2)]">
                    Using provider/model defaults
                    {activeModel?.defaultReasoningEffort
                      ? ` (${activeModel.defaultReasoningEffort} reasoning)`
                      : ""}
                    {" · "}
                    {Math.round(savedState.defaults.timeoutSeconds / 60)}m timeout.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--color-text-2)]">
                        Reasoning
                      </span>
                      <select
                        value={form.reasoningEffort}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            reasoningEffort: event.target
                              .value as ReasoningEffortChoice,
                          }))
                        }
                        className="w-full rounded-md border border-[var(--color-border-2)] bg-[var(--color-bg)] px-2 py-1 text-xs text-[var(--color-text-1)]"
                      >
                        {availableEfforts.map((effort) => (
                          <option key={effort} value={effort}>
                            {effort === "default"
                              ? "Model default"
                              : effort === "xhigh"
                                ? "Extra high"
                                : effort.charAt(0).toUpperCase() + effort.slice(1)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--color-text-2)]">
                        Speed tier
                      </span>
                      <select
                        value={form.serviceTier}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            serviceTier: event.target
                              .value as ServiceTierChoice,
                          }))
                        }
                        className="w-full rounded-md border border-[var(--color-border-2)] bg-[var(--color-bg)] px-2 py-1 text-xs text-[var(--color-text-1)]"
                      >
                        <option value="default">Model default</option>
                        <option value="fast">Fast</option>
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--color-text-2)]">
                        Max output
                      </span>
                      <select
                        value={form.maxOutputTokens ?? "default"}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            maxOutputTokens:
                              event.target.value === "default"
                                ? null
                                : Number(event.target.value),
                          }))
                        }
                        className="w-full rounded-md border border-[var(--color-border-2)] bg-[var(--color-bg)] px-2 py-1 text-xs text-[var(--color-text-1)]"
                      >
                        <option value="default">Default (16k)</option>
                        <option value="8192">8k tokens</option>
                        <option value="16384">16k tokens</option>
                        <option value="32768">32k tokens</option>
                        <option value="65536">64k tokens</option>
                      </select>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[11px] text-[var(--color-text-2)]">
                        Timeout
                      </span>
                      <select
                        value={form.timeoutSeconds ?? "default"}
                        onChange={(event) =>
                          setForm((prev) => ({
                            ...prev,
                            timeoutSeconds:
                              event.target.value === "default"
                                ? null
                                : Number(event.target.value),
                          }))
                        }
                        className="w-full rounded-md border border-[var(--color-border-2)] bg-[var(--color-bg)] px-2 py-1 text-xs text-[var(--color-text-1)]"
                      >
                        <option value="default">
                          Default ({Math.round(savedState.defaults.timeoutSeconds / 60)}m)
                        </option>
                        <option value="180">3 min</option>
                        <option value="300">5 min</option>
                        <option value="480">8 min</option>
                        <option value="600">10 min</option>
                      </select>
                    </label>
                  </div>
                )}

                {error && (
                  <p role="alert" className="text-[11px] text-[var(--color-error)]">
                    {error}
                  </p>
                )}
                {notice && (
                  <p role="status" className="text-[11px] text-[var(--color-success)]">
                    {notice}
                  </p>
                )}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={saveMutation.isPending || form.useDefaults}
                    onClick={() => {
                      const reset = DEFAULT_MODEL_SETTINGS_STATE.settings;
                      setForm(reset);
                      void save(reset);
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-2)] hover:text-[var(--color-text-1)] disabled:opacity-40"
                  >
                    <RotateCcwIcon size={11} aria-hidden="true" />
                    Reset defaults
                  </button>
                  <button
                    type="button"
                    disabled={saveMutation.isPending || !hasChanges}
                    onClick={() => void save(form)}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-on-primary)] hover:opacity-90 disabled:opacity-40"
                  >
                    <CheckIcon size={11} aria-hidden="true" />
                    {saveMutation.isPending ? "Saving…" : "Save"}
                  </button>
                </div>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
