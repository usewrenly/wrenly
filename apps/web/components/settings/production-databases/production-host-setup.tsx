"use client";
/** Owner setup keeps secret fields in component memory and stores only a pending request UUID. */
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { RefreshCwIcon } from "lucide-react";
import { ProductionRuntimeHostInput } from "@wrenly/db/production-host-contract";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  readProductionHost,
  submitProductionHost,
  acknowledgeProductionHost,
  formatHostValidationError,
  ProductionHostError,
  type HostState,
} from "@/lib/databases/production-host";
const POLL_MS = 1500;

function statusBadgeStyle(status: HostState["status"] | undefined): string {
  if (status === "verified")
    return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  if (status === "queued" || status === "checking")
    return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300";
  if (status === "needs_review")
    return "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300";
  if (status === "failed")
    return "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300";
  return "border-[var(--color-border-2)] bg-[var(--color-surface-2)] text-[var(--color-text-2)]";
}

function statusLabel(status: HostState["status"] | undefined): string {
  if (status === "verified") return "Verified";
  if (status === "queued") return "Queued";
  if (status === "checking") return "Checking…";
  if (status === "needs_review") return "Needs review";
  if (status === "failed") return "Failed";
  return "Not connected";
}

export function ProductionHostSetup({
  actorId,
}: {
  actorId: string;
}): React.JSX.Element {
  const [state, setState] = useState<HostState | null>(null);
  const [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null),
    [message, setMessage] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const storageKey = `wrenly:production-host-request:${JSON.stringify(actorId)}`;
  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh(): Promise<void> {
      try {
        const stored = sessionStorage.getItem(storageKey);
        const id = stored === null ? undefined : z.uuid().parse(stored);
        setPending(id ?? null);
        let current: HostState | null;
        try {
          current = await readProductionHost(active.signal, id);
        } catch (error) {
          if (
            id &&
            error instanceof ProductionHostError &&
            error.reason === "not_found"
          ) {
            // The server confirmed this request ID was never saved; clear stale browser lock.
            sessionStorage.removeItem(storageKey);
            setPending(null);
            current = await readProductionHost(active.signal);
          } else {
            throw error;
          }
        }
        if (active.signal.aborted) return;
        setState(current);
        setReady(true);
        setMessage(null);
        if (id && current) {
          sessionStorage.removeItem(storageKey);
          setPending(null);
        }
        if (current && ["queued", "checking"].includes(current.status))
          timer = setTimeout(() => {
            void refresh();
          }, POLL_MS);
      } catch (error) {
        if (!active.signal.aborted) {
          if (
            error instanceof ProductionHostError &&
            error.reason === "unavailable"
          ) {
            setReady(false);
          } else if (error instanceof z.ZodError) {
            sessionStorage.removeItem(storageKey);
            setPending(null);
          }
          setMessage(
            error instanceof ProductionHostError
              ? error.message
              : "Saved setup could not be checked safely. Check again before submitting.",
          );
        }
      }
    }
    void refresh();
    return () => {
      active.abort();
      if (timer) clearTimeout(timer);
    };
  }, [actorId, storageKey, reload]);
  async function submit(form: HTMLFormElement): Promise<void> {
    const active = controller.current;
    if (!active || active.signal.aborted || busy || !ready || pending) return;
    setBusy(true);
    setMessage(null);
    let storedRequest = false;
    try {
      const fields = new FormData(form);
      const rawPrivateKey = String(fields.get("privateKey") ?? "")
        .replace(/\r\n/g, "\n")
        .trim();
      const privateKey = rawPrivateKey ? `${rawPrivateKey}\n` : "";
      const value = ProductionRuntimeHostInput.parse({
        requestId: crypto.randomUUID(),
        expectedConnectionId: state?.connectionId ?? null,
        confirmTarget: fields.get("confirm") === "on",
        serverId: String(fields.get("serverId") ?? "").trim(),
        target: {
          host: String(fields.get("host") ?? "").trim(),
          port: Number(fields.get("port")),
          user: String(fields.get("user") ?? "").trim(),
          hostKey: String(fields.get("hostKey") ?? "").trim(),
        },
        privateKey,
      });
      sessionStorage.setItem(storageKey, value.requestId);
      setPending(value.requestId);
      storedRequest = true;
      await submitProductionHost(value, active.signal);
      form.reset();
      if (!active.signal.aborted) setReload((v) => v + 1);
    } catch (error) {
      if (active.signal.aborted) return;
      if (error instanceof z.ZodError) {
        setMessage(formatHostValidationError(error));
        return;
      }
      if (
        error instanceof ProductionHostError &&
        error.reason === "rejected"
      ) {
        if (storedRequest) {
          sessionStorage.removeItem(storageKey);
          setPending(null);
        }
        setMessage(error.message);
        return;
      }
      setMessage(
        error instanceof ProductionHostError
          ? error.message
          : "Review the fields and confirmation before saving.",
      );
    } finally {
      if (!active.signal.aborted) setBusy(false);
    }
  }
  async function acknowledge(): Promise<void> {
    const active = controller.current;
    if (
      !active ||
      active.signal.aborted ||
      busy ||
      state?.status !== "needs_review"
    )
      return;
    setBusy(true);
    setMessage(null);
    try {
      await acknowledgeProductionHost(state.connectionId, active.signal);
      if (!active.signal.aborted) setReload((v) => v + 1);
    } catch {
      if (!active.signal.aborted)
        setMessage(
          "The acknowledgement could not be confirmed. Check saved status before trying again.",
        );
    } finally {
      if (!active.signal.aborted) setBusy(false);
    }
  }
  const checking = Boolean(
    state && ["queued", "checking"].includes(state.status),
  );
  return (
    <article className="connection-card">
      <div className="grid w-full gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2>Deployment host (Coolify server)</h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusBadgeStyle(state?.status)}`}
              >
                {checking ? (
                  <RefreshCwIcon size={11} className="animate-spin" aria-hidden="true" />
                ) : null}
                <span>{statusLabel(state?.status)}</span>
              </span>
            </div>
            <p>
              The Linux server where Coolify runs your published apps. Wrenly
              connects over SSH so live apps reach their database securely
              without putting passwords in your app&apos;s code.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            className="shrink-0"
            onClick={() => setReload((v) => v + 1)}
          >
            Check saved status
          </Button>
        </div>
        {state ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3.5 py-2.5 text-xs text-[var(--color-text-2)]"
          >
            <span className="font-medium text-[var(--color-text-1)]">
              Connection: {state.status} · {state.target.host}:{state.target.port}
            </span>
            <span className="font-mono">
              Server {state.serverId}
              {state.verified
                ? ` · ${state.verified.architecture} · helper v${state.verified.helperVersion}`
                : ""}
            </span>
          </div>
        ) : null}
        {message ? (
          <p
            role="alert"
            className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-700 dark:text-red-300"
          >
            {message}
          </p>
        ) : null}
        {pending ? (
          <p
            role="status"
            className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-800 dark:text-amber-300"
          >
            A saved request needs confirmation. Click &ldquo;Check saved
            status&rdquo; above before submitting another request.
          </p>
        ) : null}
        {state?.status === "needs_review" ? (
          <div className="grid gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 p-4 text-sm">
            <p className="m-0 text-amber-900 dark:text-amber-200">
              The host check was interrupted or timed out. Close that
              interrupted check before trying again.
            </p>
            <div>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  void acknowledge();
                }}
              >
                Acknowledge interrupted check
              </Button>
            </div>
          </div>
        ) : null}
        {ready && !pending && !checking && state?.status !== "needs_review" ? (
          <form
            className="grid gap-4 border-t border-[var(--color-border)] pt-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(event.currentTarget);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="grid gap-1.5 text-sm font-medium">
                Private deployment hostname
                <Input
                  name="host"
                  required
                  maxLength={253}
                  placeholder="host.docker.internal"
                  autoComplete="off"
                  defaultValue={state?.target.host}
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium">
                Port
                <Input
                  name="port"
                  type="number"
                  required
                  min={1}
                  max={65535}
                  defaultValue={state?.target.port ?? 22}
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium">
                Coolify server ID
                <Input
                  name="serverId"
                  required
                  maxLength={64}
                  defaultValue={state?.serverId}
                  autoComplete="off"
                />
              </label>
              <label className="grid gap-1.5 text-sm font-medium">
                SSH user
                <Input
                  name="user"
                  required
                  maxLength={63}
                  defaultValue={state?.target.user}
                  autoComplete="off"
                />
              </label>
            </div>
            <label className="grid gap-1.5 text-sm font-medium">
              Verified Ed25519 host public key
              <Input
                name="hostKey"
                required
                maxLength={100}
                defaultValue={state?.target.hostKey}
                placeholder="ssh-ed25519 AAAA…"
                autoComplete="off"
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              OpenSSH private key
              <textarea
                name="privateKey"
                required
                maxLength={16384}
                rows={5}
                className="rounded-lg border border-input bg-transparent p-3 font-mono text-sm font-normal"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="text-xs text-[var(--color-text-2)]">
              Install the fixed Wrenly helper on your deployment machine first.
              The private key stays encrypted on this instance and is never
              shown again.
            </p>
            <label className="flex items-start gap-3 text-sm">
              <input name="confirm" type="checkbox" required className="mt-0.5" />
              <span>
                I have reviewed this deployment host and authorize a connection
                check.
              </span>
            </label>
            <div className="flex justify-end">
              <Button type="submit" disabled={busy}>
                {busy ? "Saving & checking…" : "Save and check connection"}
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </article>
  );
}
