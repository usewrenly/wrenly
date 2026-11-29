"use client";
/** Opening a fresh review never applies migrations; the conversation card asks for separate approval. */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
export function ReviewDatabaseInChat({
  actorId,
  projectId,
  resourceId,
  revision,
  buildId,
}: {
  actorId: string;
  projectId: string;
  resourceId: string;
  revision: string;
  buildId: string;
}): React.JSX.Element {
  const [requestId, setRequestId] = useState<string | null>(null);
  const storageKey = `wrenly.database-review.${actorId}.${projectId}.${resourceId}.${revision}.${buildId}`;
  const [storageReady, setStorageReady] = useState(false);
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved && /^[0-9a-f-]{36}$/.test(saved)) setRequestId(saved);
      setStorageReady(true);
    } catch {
      setNotice("Enable browser session storage before starting a review.");
    }
  }, [storageKey]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const client = useQueryClient();
  const submit = async (): Promise<void> => {
    const id = requestId ?? crypto.randomUUID();
    try {
      sessionStorage.setItem(storageKey, id);
      setRequestId(id);
      setBusy(true);
      const response = await apiFetch(
        `/api/projects/${projectId}/database-workflows/review`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requestId: id,
            resourceId,
            resourceRevision: revision,
            buildId,
          }),
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) {
        if ([400, 403, 409].includes(response.status)) {
          sessionStorage.removeItem(storageKey);
          setRequestId(null);
        }
        throw new Error(
          response.status === 409
            ? "Stop active previews and finish or reconcile existing work, then reload database status before reviewing."
            : "The review was not confirmed. Retry this saved request.",
        );
      }
      sessionStorage.removeItem(storageKey);
      setRequestId(null);
      setNotice(
        "Review added to the conversation. Check the migration files there, then choose Back up, rehearse & apply.",
      );
      await client.invalidateQueries({
        queryKey: ["conversation-databases", projectId],
      });
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : "Review could not be confirmed.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border p-4">
      <div className="mr-auto">
        <p className="text-sm font-medium">
          Continue database setup in the conversation
        </p>
        <p className="text-xs text-muted-foreground">
          Review this successful revision without changing an earlier failed
          request.
        </p>
      </div>
      <Button
        variant="outline"
        disabled={busy || !storageReady}
        onClick={() => void submit()}
      >
        {busy
          ? "Preparing review…"
          : requestId
            ? "Retry saved review"
            : "Review changes in chat"}
      </Button>
      {notice && (
        <p role="status" className="w-full text-xs text-muted-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}
