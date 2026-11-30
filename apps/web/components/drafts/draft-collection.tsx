"use client";
// Creation is an explicit saved idea, never build admission.
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import {
  draftRequest,
  DraftRequestError,
  parseDraft,
  parseDraftList,
} from "@/lib/projects/drafts/project-drafts";
import { relativeTime } from "@/lib/format";
// Refresh shared collection changes without refetching on every keystroke.
const DRAFT_COLLECTION_POLL_MS = 5_000;

/** Uses an unchanged request UUID across ambiguous creation acknowledgements. */
export function DraftCollection(): React.JSX.Element {
  const router = useRouter(),
    cache = useQueryClient();
  const [offset, setOffset] = useState(0),
    [title, setTitle] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [uncertain, setUncertain] = useState(false);
  const frozen = useRef<Record<string, unknown> | null>(null),
    lock = useRef(false);
  const query = useQuery({
    queryKey: ["project-drafts", offset],
    retry: false,
    refetchInterval: DRAFT_COLLECTION_POLL_MS,
    queryFn: async ({ signal }) =>
      parseDraftList(
        await draftRequest(`/api/drafts?offset=${offset}`, undefined, signal),
      ),
  });
  const create = async (): Promise<void> => {
    if (lock.current || !title.trim()) return;
    const input = frozen.current ?? {
      requestId: crypto.randomUUID(),
      draftId: crypto.randomUUID(),
      title: title.trim(),
      body: "",
    };
    lock.current = true;
    frozen.current = input;
    setBusy(true);
    setError("");
    try {
      const result = await draftRequest("/api/drafts", input),
        draft = parseDraft(result.draft, String(input.draftId));
      frozen.current = null;
      setUncertain(false);
      await cache.invalidateQueries({ queryKey: ["project-drafts"] });
      router.push(`/projects/drafts/${draft.id}`);
    } catch (error) {
      const unknown =
        !(error instanceof DraftRequestError) ||
        error.status >= 500 ||
        error.status === 408;
      setUncertain(unknown);
      if (!unknown) frozen.current = null;
      setError(
        error instanceof Error
          ? error.message
          : "Draft creation could not be confirmed.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="projects-page">
      <header className="projects-heading">
        <div>
          <p className="home-eyebrow">Ideas deserve a place to start</p>
          <h1>Drafts</h1>
          <p>Capture an idea. Refine it together. Build when you’re ready.</p>
        </div>
      </header>
      <nav className="projects-collection-nav" aria-label="Project collections">
        <Link href="/projects">Projects</Link>
        <Link href="/projects/drafts" aria-current="page">
          Drafts
        </Link>
        <Link href="/projects/deployments">Deployments</Link>
      </nav>
      <form
        className="draft-create"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label htmlFor="draft-title">Give your idea a name</label>
        <div>
          <input
            id="draft-title"
            value={title}
            maxLength={100}
            required
            disabled={busy || uncertain}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="An idea worth coming back to…"
          />
          <button type="submit" disabled={busy || !title.trim()}>
            <PlusIcon size={15} aria-hidden="true" />
            {busy
              ? "Confirming…"
              : uncertain
                ? "Retry same creation"
                : "New draft"}
          </button>
        </div>
        <p>
          Private until you choose to share it. No model or framework needed.
        </p>
      </form>
      {error && (
        <p role="alert" className="settings-notice">
          {error}
        </p>
      )}
      {query.isPending ? (
        <p role="status">Loading drafts…</p>
      ) : query.isError ? (
        <div role="alert">
          <p>{query.error.message}</p>
          <button type="button" onClick={() => void query.refetch()}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <div className="draft-collection">
            {query.data.drafts.length ? (
              query.data.drafts.map((draft) => {
                const accessTag = draft.archivedAt
                  ? "archived"
                  : draft.accessMode === "private"
                    ? "private"
                    : "shared";
                const ownerTag = draft.owned ? "yours" : "shared with you";
                return (
                  <Link
                    className="draft-card"
                    key={draft.id}
                    data-archived={draft.archivedAt ? "true" : "false"}
                    href={`/projects/drafts/${draft.id}`}
                  >
                    <div className="draft-card-top">
                      <span className="draft-card-meta">
                        draft · {accessTag} · {ownerTag}
                      </span>
                      <div className="draft-card-body">
                        <h2>{draft.title}</h2>
                        <p className="draft-card-status">
                          <strong>
                            {draft.archivedAt
                              ? "Draft is archived"
                              : "Draft is resting"}
                          </strong>{" "}
                          <span>updated {relativeTime(draft.updatedAt)}</span>
                        </p>
                      </div>
                    </div>
                    <div className="draft-card-tray" aria-hidden="true">
                      <span className="draft-card-cue">
                        {draft.archivedAt
                          ? "click to review draft"
                          : "click to wake draft"}
                      </span>
                      <span className="draft-card-orb" />
                      <svg
                        className="draft-card-motif"
                        viewBox="0 0 180 78"
                        fill="none"
                      >
                        <path
                          d="M52 58 L66 55 M74 53 L88 50"
                          stroke="currentColor"
                          strokeWidth="3.2"
                          strokeLinecap="round"
                        />
                        <path
                          d="M112 28 H128 L112 46 H128"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M136 16 H145 L136 27 H145"
                          stroke="currentColor"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <path
                          d="M123 11 H129 L123 18 H129"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </div>
                  </Link>
                );
              })
            ) : (
              <p className="home-empty">Your next idea starts with a draft.</p>
            )}
          </div>
          <div className="draft-pagination">
            <button
              type="button"
              disabled={!offset}
              onClick={() => setOffset((value) => Math.max(0, value - 24))}
            >
              Previous
            </button>
            <button
              type="button"
              disabled={!query.data.hasMore}
              onClick={() => setOffset((value) => value + 24)}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
}
