"use client";
/** Owner source controls preserve one reviewed request across lost acknowledgements. */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Search,
  ChevronDown,
  Check,
  GitBranch,
  Plus,
} from "lucide-react";
import { z } from "zod";
import { authClient } from "@/lib/auth/auth-client";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import styles from "./github-import.module.css";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
const RiskFlag = z.object({
  code: z.string(),
  title: z.string(),
  detail: z.string(),
  paths: z.array(z.string()),
});
const Repository = z.object({
  id: z.string().optional(),
  owner: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  name: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  riskAcknowledged: z.boolean().optional(),
  riskFlags: z.array(RiskFlag).optional(),
});
const BranchesResponse = z.object({
  defaultBranch: z.string().nullable(),
  branches: z.array(z.string()),
  empty: z.boolean(),
});
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/i;
function isCreatableBranchName(
  candidate: string,
  existing: readonly string[],
  defaultBranch: string | null,
): boolean {
  const value = candidate.trim();
  if (
    !value ||
    value.length > 120 ||
    existing.includes(value) ||
    value === defaultBranch ||
    COMMIT_SHA_PATTERN.test(value) ||
    /^(?:main|master|head)$/i.test(value) ||
    value.startsWith("refs/") ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value
      .split("/")
      .some(
        (segment) =>
          !segment ||
          segment.startsWith(".") ||
          segment.endsWith(".") ||
          segment.endsWith(".lock"),
      )
  ) {
    return false;
  }
  return true;
}
const Status = z.object({
  project: z.object({
    id: z.uuid(),
    name: z.string(),
    stack: z.enum(["nextjs", "laravel", "vue", "django"]),
    revision: z.uuid(),
  }),
  origin: z.object({ repository: Repository, commitId: z.string() }).nullable(),
  operations: z.array(
    z.object({
      id: z.uuid(),
      status: z.enum([
        "queued",
        "running",
        "success",
        "needs_review",
        "failed",
      ]),
      phase: z.string(),
      branch: z.string(),
      commitId: z.string().nullable(),
      repository: Repository,
    }),
  ),
});
const Review = z.object({
  reviewId: z.uuid(),
  repository: Repository,
  baseCommit: z.string(),
  branch: z.string(),
  changes: z.array(
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("delete"),
        path: z.string(),
        previousContent: z.string().nullable().optional(),
      }),
      z.object({
        kind: z.enum(["add", "update"]),
        path: z.string(),
        content: z.string(),
        previousContent: z.string().nullable().optional(),
      }),
    ]),
  ),
  expiresAt: z.string().datetime(),
});
class SourceResponseError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function read(response: Response): Promise<unknown> {
  const raw: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ error: z.string() }).safeParse(raw);
    throw new SourceResponseError(
      response.status,
      error.success
        ? error.data.error
        : "Source operation could not be checked.",
    );
  }
  return raw;
}
async function post(
  path: `/api/${string}`,
  body: unknown,
  timeout = 15000,
): Promise<unknown> {
  return read(
    await apiFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    }),
  );
}
export function GitHubSourceButton({
  projectId,
  buildId,
}: {
  projectId: string;
  buildId: string;
}): React.JSX.Element {
  const { data: session } = authClient.useSession();
  return (
    <SourceFlow
      key={`${session?.user.id ?? ""}:${projectId}:${buildId}`}
      userId={session?.user.id}
      projectId={projectId}
      buildId={buildId}
    />
  );
}
function SourceFlow({
  projectId,
  buildId,
  userId,
}: {
  projectId: string;
  buildId: string;
  userId: string | undefined;
}): React.JSX.Element {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [uncertain, setUncertain] = useState(false);
  const [repositorySearch, setRepositorySearch] = useState("");
  const [repositoryOpen, setRepositoryOpen] = useState(false);
  const [branch, setBranch] = useState(
    `wrenly/${projectId.slice(0, 8)}-${buildId.slice(0, 8)}`,
  );
  const [repositories, setRepositories] = useState<
      Array<{ id: string; owner: string; name: string }>
    >([]),
    [repositoryId, setRepositoryId] = useState(""),
    [ref, setRef] = useState("");
  const [branches, setBranches] = useState<string[]>([]),
    [defaultBranch, setDefaultBranch] = useState<string | null>(null),
    [repoEmpty, setRepoEmpty] = useState(false),
    [branchesLoading, setBranchesLoading] = useState(false),
    [baselineOpen, setBaselineOpen] = useState(false),
    [baselineSearch, setBaselineSearch] = useState(""),
    [pushBranchOpen, setPushBranchOpen] = useState(false),
    [plannedBranch, setPlannedBranch] = useState<string | null>(null);
  const autoLoadedRepos = useRef(false);
  const loadedOriginRepoId = useRef<string | null>(null);
  const [bindingReview, setBindingReview] = useState<{
    reviewId: string;
    commitId: string;
    repository: z.infer<typeof Repository>;
  } | null>(null);
  const [review, setReview] = useState<z.infer<typeof Review> | null>(null),
    [recoveryId, setRecoveryId] = useState<string | null>(null);
  const locked = useRef(false),
    command = useRef<Record<string, string> | null>(null);
  const status = useQuery({
    queryKey: ["github-project", userId, projectId],
    enabled: Boolean(userId),
    staleTime: 30000,
    retry: false,
    queryFn: async () =>
      Status.parse(
        await read(
          await apiFetch(`/api/source/github/project?projectId=${projectId}`, {
            signal: AbortSignal.timeout(15000),
          }),
        ),
      ),
    refetchInterval: (query) =>
      uncertain ||
      query.state.data?.operations.some(
        (op) => op.status === "queued" || op.status === "running",
      )
        ? 2000
        : false,
  });
  const loadBranches = useCallback(
    async (
      targetRepoId: string,
      applyDefaultBaseline: boolean,
    ): Promise<void> => {
      if (!targetRepoId) return;
      setBranchesLoading(true);
      try {
        const result = BranchesResponse.parse(
          await read(
            await apiFetch(
              `/api/source/github/branches?repositoryId=${encodeURIComponent(targetRepoId)}`,
              { signal: AbortSignal.timeout(20000) },
            ),
          ),
        );
        setBranches(result.branches);
        setDefaultBranch(result.defaultBranch);
        setRepoEmpty(result.empty);
        if (applyDefaultBaseline) {
          setRef(result.defaultBranch ?? result.branches[0] ?? "");
        }
      } catch (failure) {
        setBranches([]);
        setDefaultBranch(null);
        setRepoEmpty(false);
        setError(
          failure instanceof Error
            ? failure.message
            : "Branches could not be loaded for this repository.",
        );
      } finally {
        setBranchesLoading(false);
      }
    },
    [],
  );
  useEffect(() => {
    if (
      !open ||
      status.isPending ||
      !status.data ||
      status.data.origin ||
      repositories.length > 0 ||
      autoLoadedRepos.current
    ) {
      return;
    }
    autoLoadedRepos.current = true;
    void (async () => {
      try {
        const result = z
          .object({
            repositories: z
              .array(
                z.object({
                  id: z.string(),
                  owner: z.string(),
                  name: z.string(),
                }),
              )
              .max(200),
          })
          .parse(
            await read(
              await apiFetch("/api/source/github/repositories", {
                signal: AbortSignal.timeout(35000),
              }),
            ),
          );
        setRepositories(result.repositories);
      } catch {
        // Explicit "Load repositories" surfaces connection/permission errors when clicked.
      }
    })();
  }, [open, status.isPending, status.data, repositories.length]);
  useEffect(() => {
    const originRepoId = status.data?.origin?.repository.id;
    if (!open || !originRepoId || loadedOriginRepoId.current === originRepoId) {
      return;
    }
    loadedOriginRepoId.current = originRepoId;
    void loadBranches(originRepoId, false);
  }, [open, status.data?.origin?.repository.id, loadBranches]);
  async function act(run: () => Promise<void>): Promise<void> {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (failure) {
      if (failure instanceof SourceResponseError && failure.status < 500)
        setUncertain(false);
      setError(
        failure instanceof Error
          ? failure.message
          : "Source operation could not be checked.",
      );
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function prepareBinding(): Promise<void> {
    await act(async () => {
      if (!status.data) return;
      const raw = await post(
        "/api/source/github/bind/review",
        { repositoryId, ref, stack: status.data.project.stack },
        70000,
      );
      const binding = z
        .object({
          reviewId: z.uuid(),
          commitId: z.string(),
          repository: Repository,
        })
        .parse(raw);
      command.current = {
        projectId,
        buildId,
        expectedRevision: status.data.project.revision,
        reviewId: binding.reviewId,
        requestId: crypto.randomUUID(),
      };
      setBindingReview(binding);
    });
  }
  async function confirmBinding(): Promise<void> {
    await act(async () => {
      if (!command.current) return;
      setUncertain(true);
      await post("/api/source/github/bind", command.current);
      setUncertain(false);
      setBindingReview(null);
      command.current = null;
      await status.refetch();
    });
  }
  async function preparePush(): Promise<void> {
    await act(async () => {
      if (!status.data) return;
      const value = Review.parse(
        await post("/api/source/github/push/review", {
          projectId,
          buildId,
          expectedRevision: status.data.project.revision,
          branch: branch.trim(),
        }),
      );
      command.current = {
        reviewId: value.reviewId,
        requestId: crypto.randomUUID(),
      };
      setReview(value);
    });
  }
  async function confirmPush(): Promise<void> {
    await act(async () => {
      if (!command.current) return;
      setUncertain(true);
      await post("/api/source/github/push/confirm", command.current);
      setUncertain(false);
      setReview(null);
      command.current = null;
      await status.refetch();
    });
  }
  const pending = status.data?.operations.some((op) =>
    ["queued", "running", "needs_review"].includes(op.status),
  );
  const riskAcknowledged =
    status.data?.origin?.repository.riskAcknowledged === true;
  const riskFlags = status.data?.origin?.repository.riskFlags ?? [];
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className={styles.trigger}
        onClick={() => setOpen(true)}
      >
        <Image src="/connectors/github.svg" alt="" width={14} height={14} />
        <span>GitHub source</span>
        {riskAcknowledged && (
          <span
            className="ml-1.5 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium"
            style={{
              background: "var(--color-warning-bg)",
              color: "var(--color-warning)",
              border: "1px solid var(--color-warning)",
            }}
          >
            <AlertTriangle size={10} aria-hidden="true" />
            Security risk acknowledged
          </span>
        )}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value);
        }}
      >
        <DialogContent className={`sm:max-w-[760px] ${styles.content}`}>
          <DialogHeader>
            <div className={styles.mark}>
              <Image
                src="/connectors/github.svg"
                alt=""
                width={22}
                height={22}
              />
            </div>
            <DialogTitle>Connect your project source</DialogTitle>
            <DialogDescription>
              Review saved source before creating a new GitHub branch. This does
              not publish your running app.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p
              role="alert"
              className="rounded-lg p-3 text-sm"
              style={{
                border: "1px solid var(--color-error)",
                background: "var(--color-error-bg)",
                color: "var(--color-error)",
              }}
            >
              {error}
              {uncertain
                ? " Keep this request: its result has not been confirmed."
                : ""}
            </p>
          )}
          {status.isPending ? (
            <p>Reading project source…</p>
          ) : status.isError ? (
            <p role="alert">
              {status.error.message}{" "}
              <Link href="/settings/connections" className="underline">
                Check GitHub connection
              </Link>
            </p>
          ) : (
            status.data && (
              <div className="space-y-5">
                <div className="rounded-lg border bg-muted/30 p-4">
                  <p className="font-medium">{status.data.project.name}</p>
                  <p className="text-sm text-muted-foreground">
                    Selected revision {buildId.slice(0, 8)}
                  </p>
                  {status.data.origin && (
                    <p className="text-sm">
                      {status.data.origin.repository.owner}/
                      {status.data.origin.repository.name} · baseline{" "}
                      {status.data.origin.commitId.slice(0, 8)}
                    </p>
                  )}
                </div>
                {riskAcknowledged && (
                  <div
                    className="rounded-lg p-4 space-y-2 text-sm"
                    style={{
                      border: "1px solid var(--color-warning)",
                      background: "var(--color-warning-bg)",
                    }}
                  >
                    <p className="flex items-center gap-2 font-medium text-foreground">
                      <AlertTriangle size={15} aria-hidden="true" />
                      Security risk acknowledged at import
                    </p>
                    <p className="text-xs text-muted-foreground">
                      This repository contained items flagged during review and
                      was imported with explicit consent.
                    </p>
                    {riskFlags.length > 0 && (
                      <ul className="space-y-1 text-xs">
                        {riskFlags.map((flag) => (
                          <li key={flag.code}>
                            <strong>{flag.title}:</strong> {flag.detail}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {!status.data.origin ? (
                  bindingReview ? (
                    <section className="space-y-3">
                      <h3 className="font-medium">Connect this baseline?</h3>
                      <p className="text-sm">
                        {bindingReview.repository.owner}/
                        {bindingReview.repository.name}
                      </p>
                      <code className="break-all text-xs">
                        {bindingReview.commitId}
                      </code>
                      <p className="text-sm text-muted-foreground">
                        Your local source is preserved. Later pushes compare
                        this repository commit with the selected local revision.
                      </p>
                      <div className="flex gap-3">
                        <Button
                          variant="outline"
                          disabled={busy || uncertain}
                          onClick={() => {
                            setBindingReview(null);
                            command.current = null;
                          }}
                        >
                          Back
                        </Button>
                        <Button
                          disabled={busy}
                          onClick={() => void confirmBinding()}
                        >
                          {uncertain
                            ? "Retry same connection"
                            : "Connect repository"}
                        </Button>
                      </div>
                    </section>
                  ) : (
                    <section className="space-y-4">
                      <div className="flex justify-between gap-3">
                        <Link
                          className="text-sm underline"
                          href="/settings/connections"
                        >
                          Connect your GitHub account
                        </Link>
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void act(async () => {
                              const result = z
                                .object({
                                  repositories: z
                                    .array(
                                      z.object({
                                        id: z.string(),
                                        owner: z.string(),
                                        name: z.string(),
                                      }),
                                    )
                                    .max(200),
                                })
                                .parse(
                                  await read(
                                    await apiFetch(
                                      "/api/source/github/repositories",
                                      { signal: AbortSignal.timeout(35000) },
                                    ),
                                  ),
                                );
                              setRepositories(result.repositories);
                            })
                          }
                        >
                          Load repositories
                        </Button>
                      </div>
                      <div className="relative space-y-2">
                        <p className="text-sm font-medium">Repository</p>
                        <button
                          type="button"
                          className={styles.repoTrigger}
                          aria-expanded={repositoryOpen}
                          aria-haspopup="listbox"
                          disabled={busy || !repositories.length}
                          onClick={() => setRepositoryOpen((value) => !value)}
                        >
                          <span className={styles.repoTriggerMain}>
                            <Image
                              src="/connectors/github.svg"
                              alt=""
                              width={16}
                              height={16}
                            />
                            {repositories.find(
                              (repo) => repo.id === repositoryId,
                            )
                              ? repositories
                                  .filter((repo) => repo.id === repositoryId)
                                  .map((repo) => `${repo.owner}/${repo.name}`)
                              : "Select a repository…"}
                          </span>
                          <ChevronDown size={15} aria-hidden="true" />
                        </button>
                        {repositoryOpen && (
                          <div className={styles.repoMenu}>
                            <div className={styles.repoSearchWrap}>
                              <Search size={14} aria-hidden="true" />
                              <input
                                type="search"
                                autoFocus
                                className={styles.repoSearchInput}
                                aria-label="Search repositories"
                                placeholder="Search repositories by owner or name…"
                                value={repositorySearch}
                                maxLength={200}
                                onChange={(event) =>
                                  setRepositorySearch(event.target.value)
                                }
                                onKeyDown={(event) => {
                                  if (event.key === "Escape")
                                    setRepositoryOpen(false);
                                }}
                              />
                            </div>
                            <div
                              className={styles.repoList}
                              role="listbox"
                              aria-label="Repositories"
                            >
                              {repositories
                                .filter((repo) =>
                                  `${repo.owner}/${repo.name}`
                                    .toLowerCase()
                                    .includes(repositorySearch.toLowerCase()),
                                )
                                .map((repo) => (
                                  <button
                                    type="button"
                                    key={repo.id}
                                    role="option"
                                    aria-selected={repo.id === repositoryId}
                                    className={styles.repoOption}
                                    onClick={() => {
                                      setRepositoryId(repo.id);
                                      setRepositoryOpen(false);
                                      setBaselineOpen(false);
                                      setBaselineSearch("");
                                      setPlannedBranch(null);
                                      void loadBranches(repo.id, true);
                                    }}
                                  >
                                    <span className={styles.repoOptionLeft}>
                                      <Image
                                        src="/connectors/github.svg"
                                        alt=""
                                        width={15}
                                        height={15}
                                      />
                                      <span className={styles.repoOptionName}>
                                        <span
                                          className={styles.repoOptionOwner}
                                        >
                                          {repo.owner}/
                                        </span>
                                        <strong>{repo.name}</strong>
                                      </span>
                                    </span>
                                    {repo.id === repositoryId && (
                                      <Check size={14} aria-hidden="true" />
                                    )}
                                  </button>
                                ))}
                              {!repositories.some((repo) =>
                                `${repo.owner}/${repo.name}`
                                  .toLowerCase()
                                  .includes(repositorySearch.toLowerCase()),
                              ) && (
                                <p className={styles.repoEmpty}>
                                  No matching repositories found.
                                </p>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="relative space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-sm font-medium">
                            Baseline branch or commit
                          </p>
                          {repositoryId && (
                            <button
                              type="button"
                              className="text-xs text-muted-foreground underline disabled:opacity-50"
                              disabled={busy || branchesLoading}
                              onClick={() =>
                                void loadBranches(repositoryId, false)
                              }
                            >
                              {branchesLoading
                                ? "Loading branches…"
                                : "Refresh branches"}
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          className={styles.repoTrigger}
                          aria-expanded={baselineOpen}
                          aria-haspopup="listbox"
                          disabled={busy || !repositoryId}
                          onClick={() => setBaselineOpen((value) => !value)}
                        >
                          <span className={styles.repoTriggerMain}>
                            <GitBranch size={15} aria-hidden="true" />
                            <span>
                              {branchesLoading
                                ? "Loading branches…"
                                : ref
                                  ? COMMIT_SHA_PATTERN.test(ref)
                                    ? `Commit ${ref.slice(0, 8)}`
                                    : ref
                                  : repoEmpty
                                    ? "Repository has no commits yet"
                                    : "Select or search branches…"}
                            </span>
                          </span>
                          <span className={styles.repoTriggerMeta}>
                            {ref && ref === defaultBranch && (
                              <span className={styles.sizeBadge}>default</span>
                            )}
                            <ChevronDown size={15} aria-hidden="true" />
                          </span>
                        </button>
                        {baselineOpen && (
                          <div className={styles.repoMenu}>
                            <div className={styles.repoSearchWrap}>
                              <Search size={14} aria-hidden="true" />
                              <input
                                type="search"
                                autoFocus
                                className={styles.repoSearchInput}
                                aria-label="Search or enter branch or commit SHA"
                                placeholder="Search branches, paste commit SHA, or type a new push branch…"
                                value={baselineSearch}
                                maxLength={120}
                                onChange={(event) =>
                                  setBaselineSearch(event.target.value)
                                }
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") {
                                    setBaselineOpen(false);
                                  }
                                }}
                              />
                            </div>
                            <div
                              className={styles.repoList}
                              role="listbox"
                              aria-label="Baseline branches"
                            >
                              {branches
                                .filter((item) =>
                                  item
                                    .toLowerCase()
                                    .includes(
                                      baselineSearch.trim().toLowerCase(),
                                    ),
                                )
                                .map((item) => (
                                  <button
                                    type="button"
                                    key={item}
                                    role="option"
                                    aria-selected={item === ref}
                                    className={styles.repoOption}
                                    onClick={() => {
                                      setRef(item);
                                      setPlannedBranch(null);
                                      setBaselineSearch("");
                                      setBaselineOpen(false);
                                    }}
                                  >
                                    <span className={styles.repoOptionLeft}>
                                      <GitBranch size={14} aria-hidden="true" />
                                      <span className={styles.repoOptionName}>
                                        {item}
                                      </span>
                                    </span>
                                    <span className={styles.repoOptionRight}>
                                      {item === defaultBranch && (
                                        <span className={styles.sizeBadge}>
                                          default
                                        </span>
                                      )}
                                      {item === ref && (
                                        <Check size={14} aria-hidden="true" />
                                      )}
                                    </span>
                                  </button>
                                ))}
                              {COMMIT_SHA_PATTERN.test(
                                baselineSearch.trim(),
                              ) && (
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={baselineSearch.trim() === ref}
                                  className={styles.repoOption}
                                  onClick={() => {
                                    setRef(baselineSearch.trim());
                                    setPlannedBranch(null);
                                    setBaselineSearch("");
                                    setBaselineOpen(false);
                                  }}
                                >
                                  <span className={styles.repoOptionLeft}>
                                    <GitBranch size={14} aria-hidden="true" />
                                    <span>
                                      Use commit{" "}
                                      <code>
                                        {baselineSearch.trim().slice(0, 8)}
                                      </code>
                                    </span>
                                  </span>
                                </button>
                              )}
                              {(() => {
                                const typed = baselineSearch.trim();
                                const baseForCreate =
                                  ref || defaultBranch || branches[0] || "";
                                if (
                                  !baseForCreate ||
                                  !isCreatableBranchName(
                                    typed,
                                    branches,
                                    defaultBranch,
                                  )
                                ) {
                                  return null;
                                }
                                return (
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={plannedBranch === typed}
                                    className={styles.repoOption}
                                    onClick={() => {
                                      setRef(baseForCreate);
                                      setBranch(typed);
                                      setPlannedBranch(typed);
                                      setBaselineSearch("");
                                      setBaselineOpen(false);
                                    }}
                                  >
                                    <span className={styles.repoOptionLeft}>
                                      <Plus size={14} aria-hidden="true" />
                                      <span>
                                        Create branch{" "}
                                        <strong>{typed}</strong> on push (from{" "}
                                        <code>{baseForCreate}</code>)
                                      </span>
                                    </span>
                                  </button>
                                );
                              })()}
                              {branches.filter((item) =>
                                item
                                  .toLowerCase()
                                  .includes(
                                    baselineSearch.trim().toLowerCase(),
                                  ),
                              ).length === 0 &&
                                !COMMIT_SHA_PATTERN.test(
                                  baselineSearch.trim(),
                                ) && (
                                  <p className={styles.repoEmpty}>
                                    {repoEmpty
                                      ? "This repository has no commits yet. Initialize it with a README on GitHub first, then refresh."
                                      : "No matching branches found."}
                                  </p>
                                )}
                            </div>
                          </div>
                        )}
                        {repoEmpty ? (
                          <p className="text-xs text-muted-foreground">
                            This repository has no commits yet. Add a README on
                            GitHub first, then click Refresh branches.
                          </p>
                        ) : plannedBranch ? (
                          <p className="text-xs text-muted-foreground">
                            Baseline: <code>{ref}</code> · Push will create new
                            branch <code>{plannedBranch}</code>.
                          </p>
                        ) : (
                          <p className="text-xs text-muted-foreground">
                            Choose an existing branch as the baseline commit;
                            Wrenly pushes changes to a new branch without
                            overwriting existing branches.
                          </p>
                        )}
                      </div>
                      <Button
                        disabled={busy || !repositoryId || !ref || repoEmpty}
                        onClick={() => void prepareBinding()}
                      >
                        Review repository connection
                      </Button>
                    </section>
                  )
                ) : review ? (
                  <section className="space-y-4">
                    <div>
                      <h3 className="font-medium">Review this push</h3>
                      <p className="text-sm">
                        New branch: <code>{review.branch}</code>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Base {review.baseCommit.slice(0, 8)} · review expires{" "}
                        {new Date(review.expiresAt).toLocaleTimeString()}
                      </p>
                    </div>
                    <div className="max-h-60 space-y-2 overflow-auto">
                      {review.changes.map((change) => (
                        <details
                          className="rounded-lg border p-3 text-sm"
                          key={change.path}
                        >
                          <summary>
                            <span
                              className={
                                change.kind === "delete"
                                  ? "text-destructive"
                                  : "text-foreground"
                              }
                            >
                              {change.kind}
                            </span>{" "}
                            · {change.path}
                          </summary>
                          {change.previousContent != null && (
                            <div className="mt-3">
                              <p className="text-xs text-muted-foreground">
                                Before
                              </p>
                              <pre className="overflow-auto text-xs whitespace-pre-wrap">
                                {change.previousContent}
                              </pre>
                            </div>
                          )}
                          {change.kind !== "delete" && (
                            <pre className="mt-3 overflow-auto text-xs whitespace-pre-wrap">
                              {change.content}
                            </pre>
                          )}
                        </details>
                      ))}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      Creates a new branch from this reviewed baseline. The
                      default branch and unmanaged files stay unchanged. Saving
                      a chat does not push code.
                    </p>
                    <div className="flex gap-3">
                      <Button
                        variant="outline"
                        disabled={busy || uncertain}
                        onClick={() => {
                          setReview(null);
                          command.current = null;
                        }}
                      >
                        Back
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() => void confirmPush()}
                      >
                        {uncertain
                          ? "Retry same push request"
                          : "Push to new branch"}
                      </Button>
                    </div>
                  </section>
                ) : (
                  <section className="space-y-3">
                    <div className="relative space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="wrenly-push-branch"
                          className="text-sm font-medium"
                        >
                          Target branch
                        </label>
                        {status.data.origin?.repository.id && (
                          <button
                            type="button"
                            className="text-xs text-muted-foreground underline disabled:opacity-50"
                            disabled={busy || pending || branchesLoading}
                            onClick={() =>
                              void loadBranches(
                                status.data!.origin!.repository.id!,
                                false,
                              )
                            }
                          >
                            {branchesLoading
                              ? "Checking branches…"
                              : "Refresh branches"}
                          </button>
                        )}
                      </div>
                      <div className="relative flex items-center">
                        <Input
                          id="wrenly-push-branch"
                          value={branch}
                          placeholder="Search or enter a new branch name (e.g. dev-01)…"
                          onFocus={() => setPushBranchOpen(true)}
                          onChange={(event) => {
                            setBranch(event.target.value);
                            setPushBranchOpen(true);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              setPushBranchOpen(false);
                            }
                          }}
                          maxLength={120}
                          disabled={busy || pending}
                        />
                        <button
                          type="button"
                          aria-label="Toggle branch list"
                          aria-expanded={pushBranchOpen}
                          className="absolute right-2.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
                          disabled={busy || pending}
                          onClick={() => setPushBranchOpen((value) => !value)}
                        >
                          <ChevronDown size={15} aria-hidden="true" />
                        </button>
                      </div>
                      {pushBranchOpen && (
                        <div className={styles.repoMenu}>
                          <div
                            className={styles.repoList}
                            role="listbox"
                            aria-label="Repository branches"
                          >
                            {isCreatableBranchName(
                              branch,
                              branches,
                              defaultBranch,
                            ) && (
                              <button
                                type="button"
                                role="option"
                                aria-selected={true}
                                className={styles.repoOption}
                                onClick={() => {
                                  setBranch(branch.trim());
                                  setPushBranchOpen(false);
                                }}
                              >
                                <span className={styles.repoOptionLeft}>
                                  <Plus size={14} aria-hidden="true" />
                                  <span>
                                    Create new branch{" "}
                                    <strong>{branch.trim()}</strong>
                                  </span>
                                </span>
                                <span className={styles.sizeBadge}>new</span>
                              </button>
                            )}
                            {branches
                              .filter((item) =>
                                item
                                  .toLowerCase()
                                  .includes(branch.trim().toLowerCase()),
                              )
                              .map((item) => (
                                <button
                                  type="button"
                                  key={item}
                                  disabled
                                  className={`${styles.repoOption} opacity-60 cursor-not-allowed`}
                                >
                                  <span className={styles.repoOptionLeft}>
                                    <GitBranch size={14} aria-hidden="true" />
                                    <span className={styles.repoOptionName}>
                                      {item}
                                    </span>
                                  </span>
                                  <span className={styles.sizeBadge}>
                                    {item === defaultBranch
                                      ? "default"
                                      : "exists"}
                                  </span>
                                </button>
                              ))}
                            {!isCreatableBranchName(
                              branch,
                              branches,
                              defaultBranch,
                            ) &&
                              branches.filter((item) =>
                                item
                                  .toLowerCase()
                                  .includes(branch.trim().toLowerCase()),
                              ).length === 0 && (
                                <p className={styles.repoEmpty}>
                                  Enter a valid new branch name (not main or
                                  master).
                                </p>
                              )}
                          </div>
                        </div>
                      )}
                      {branches.includes(branch.trim()) && (
                        <p className="text-xs text-muted-foreground">
                          <code>{branch.trim()}</code> already exists on GitHub
                          — type a new branch name to create it safely.
                        </p>
                      )}
                      {!branches.includes(branch.trim()) && (
                        <p className="text-xs text-muted-foreground">
                          Pick or type a new branch name (for example{" "}
                          <code>dev-01</code> or <code>wrenly/...</code>); it
                          will be created on push without overwriting existing
                          branches.
                        </p>
                      )}
                    </div>
                    <Button
                      disabled={
                        busy ||
                        pending ||
                        !isCreatableBranchName(branch, branches, defaultBranch)
                      }
                      onClick={() => {
                        setPushBranchOpen(false);
                        void preparePush();
                      }}
                    >
                      Review selected revision
                    </Button>
                  </section>
                )}
                {status.data.operations.length > 0 && (
                  <section className="space-y-3 border-t pt-4">
                    <h3 className="text-sm font-medium">
                      Recent source pushes
                    </h3>
                    {status.data.operations.map((op) => (
                      <div
                        className="rounded-lg border p-3 space-y-2 text-sm"
                        key={op.id}
                      >
                        <div className="flex justify-between gap-3">
                          <code className="break-all">{op.branch}</code>
                          <span>{op.status.replaceAll("_", " ")}</span>
                        </div>
                        {op.status === "success" && (
                          <a
                            className="underline"
                            href={`https://github.com/${op.repository.owner}/${op.repository.name}/tree/${op.commitId}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Open pushed revision ↗
                          </a>
                        )}
                        {op.status === "needs_review" && (
                          <>
                            <p className="text-muted-foreground">
                              GitHub may have received this push. Check its
                              branch before confirming that processing has
                              finished. Recovery only reads GitHub; it does not
                              repeat the push.
                            </p>
                            <label className="flex gap-2 items-start">
                              <input
                                type="checkbox"
                                checked={recoveryId === op.id}
                                onChange={(event) =>
                                  setRecoveryId(
                                    event.target.checked ? op.id : null,
                                  )
                                }
                              />
                              I checked GitHub and this push has finished
                              processing.
                            </label>
                            <Button
                              variant="outline"
                              disabled={busy || recoveryId !== op.id}
                              onClick={() =>
                                void act(async () => {
                                  await post(
                                    "/api/source/github/push/recover",
                                    {
                                      operationId: op.id,
                                      confirmRemoteSettled: true,
                                    },
                                    35000,
                                  );
                                  setRecoveryId(null);
                                  await status.refetch();
                                })
                              }
                            >
                              Check saved push result
                            </Button>
                          </>
                        )}
                      </div>
                    ))}
                  </section>
                )}
              </div>
            )
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
