"use client";
/** Capacity changes preserve data; an uncertain save retains its exact request until acknowledged. */
import { useEffect, useState } from "react";
import { DatabaseIcon, RefreshCwIcon } from "lucide-react";
import {
  DatabaseCapacityStatus,
  DatabaseCapacityLimits,
  DatabaseCapacityChange,
} from "@wrenly/db/database-capacity-contract";
import { authClient } from "@/lib/auth/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
const ENDPOINT = "/api/instance/database-capacity";
const LABELS = {
  resources: "Development databases",
  pending: "Pending database operations",
  backups: "Retained backups per database",
} as const;
export default function DatabaseCapacityPage(): React.JSX.Element {
  const { data: session } = authClient.useSession();
  const storageKey = session?.user.id
    ? `wrenly.capacity.${session.user.id}`
    : null;
  const [storageReady, setStorageReady] = useState(false);
  useEffect(() => {
    setStorageReady(false);
    setPending(null);
    if (!storageKey) return;
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) setPending(DatabaseCapacityChange.parse(JSON.parse(saved)));
      setStorageReady(true);
    } catch {
      setNotice(
        "Saved capacity change could not be read. Restore browser session storage before saving.",
      );
    }
  }, [storageKey]);
  const [status, setStatus] = useState<DatabaseCapacityStatus | null>(null);
  const [limits, setLimits] = useState<DatabaseCapacityLimits | null>(null);
  const [pending, setPending] = useState<DatabaseCapacityChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const load = async (): Promise<void> => {
    setBusy(true);
    try {
      const response = await fetch(ENDPOINT, { cache: "no-store" });
      if (!response.ok)
        throw new Error(
          response.status === 403
            ? "Only the instance owner can manage database capacity."
            : "Capacity is unavailable. Check that Development databases are enabled and migrations are applied.",
        );
      const value = DatabaseCapacityStatus.parse(await response.json());
      setStatus(value);
      setLimits(value.limits);
      setNotice("");
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : "Capacity could not be loaded.",
      );
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const save = async (): Promise<void> => {
    if (!status || !limits || !storageKey || !storageReady) return;
    const checked = DatabaseCapacityLimits.safeParse(limits);
    if (!checked.success) {
      setNotice("Choose limits within the ranges shown below.");
      return;
    }
    const input = pending ?? {
      requestId: crypto.randomUUID(),
      expectedRevision: status.revision,
      limits: checked.data,
    };
    setBusy(true);
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(input));
      setPending(input);
      const response = await fetch(ENDPOINT, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        if ([400, 403, 409].includes(response.status)) {
          sessionStorage.removeItem(storageKey);
          setPending(null);
        }
        throw new Error(
          response.status === 409
            ? "Capacity changed. Reload settings before saving."
            : "Save was not confirmed. Retry this same request.",
        );
      }
      sessionStorage.removeItem(storageKey);
      setPending(null);
      await load();
      setNotice(
        "Capacity saved. Existing resources and backups are preserved.",
      );
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : "Save was not confirmed. Retry this same request.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-8">
      <header className="space-y-3">
        <p className="text-sm text-muted-foreground">Instance resources</p>
        <h1 className="text-3xl font-semibold tracking-tight">
          Database capacity
        </h1>
        <p className="text-sm text-muted-foreground">
          Choose how much database work this instance accepts. These are count
          limits, not disk or memory reservations.
        </p>
      </header>
      {status && limits && (
        <div className="rounded-xl border bg-background">
          <div className="flex items-center gap-3 border-b p-5">
            <DatabaseIcon size={18} />
            <div>
              <h2 className="font-medium">Development resources</h2>
              <p className="text-sm text-muted-foreground">
                {status.usage.resources} databases retained ·{" "}
                {status.usage.pending} operations reserved ·{" "}
                {status.usage.backups} backups stored
              </p>
            </div>
          </div>
          <div className="divide-y px-5">
            {(Object.keys(LABELS) as Array<keyof DatabaseCapacityLimits>).map(
              (key) => (
                <label
                  key={key}
                  className="flex items-center justify-between gap-6 py-5"
                >
                  <span>
                    <span className="block text-sm font-medium">
                      {LABELS[key]}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      1–{key === "pending" ? 32 : 128}
                      {key === "backups"
                        ? " per database"
                        : " across this instance"}
                    </span>
                  </span>
                  <Input
                    aria-label={LABELS[key]}
                    type="number"
                    min={1}
                    max={key === "pending" ? 32 : 128}
                    value={limits[key]}
                    disabled={busy || Boolean(pending)}
                    className="w-24"
                    onChange={(event) =>
                      setLimits({
                        ...limits,
                        [key]: Number(event.target.value),
                      })
                    }
                  />
                </label>
              ),
            )}
          </div>
          <footer className="flex items-center justify-between gap-4 border-t p-5">
            <p className="max-w-md text-xs text-muted-foreground">
              Stopped databases and archived projects still retain data and
              count toward capacity. Lowering a limit never removes anything.
            </p>
            <Button
              disabled={busy || !storageReady}
              onClick={() => void save()}
            >
              {pending ? "Retry saved change" : "Save capacity"}
            </Button>
          </footer>
        </div>
      )}
      <div className="flex items-center gap-4">
        <Button
          variant="outline"
          disabled={busy || Boolean(pending)}
          onClick={() => void load()}
        >
          <RefreshCwIcon size={14} />
          Reload capacity
        </Button>
        {notice && (
          <p role="status" className="text-sm text-muted-foreground">
            {notice}
          </p>
        )}
      </div>
    </section>
  );
}
