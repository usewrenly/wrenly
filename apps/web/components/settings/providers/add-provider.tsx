"use client";
// Reviews a destination and saves one provider connection with a stable retry identity.
import { useEffect, useRef, useState } from "react";
import { HardDriveIcon, CloudIcon, SlidersHorizontalIcon, TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  parseCatalogResult,
  providerSettingsRequest,
  type CatalogEntry,
  type CatalogResult,
} from "@/lib/models/provider-settings";
type Source = "ollama" | "local-cli" | "catalog" | "custom";
type LocalCliChoice = "codex" | "claude" | "gemini" | "agy";
const LOCAL_CLI_OPTIONS: ReadonlyArray<{ id: LocalCliChoice; title: string; subtitle: string }> = [
  { id: "codex", title: "Codex CLI (ChatGPT)", subtitle: "Uses your host `codex login` ChatGPT session" },
  { id: "claude", title: "Claude Code CLI", subtitle: "Uses your host `claude` CLI login session" },
  { id: "gemini", title: "Gemini CLI", subtitle: "Uses your host `gemini` (or `agy`) CLI login session" },
  { id: "agy", title: "Antigravity CLI", subtitle: "Uses your host `agy` CLI login session" },
];
const SEARCH_DELAY_MS = 300;
const PAGE_SIZE = 20;
const OAUTH_ERRORS: Record<string, string> = {
  cancelled: "OpenRouter OAuth authorization was cancelled before saving.",
  missing_code: "OpenRouter did not return an authorization code. Try again or paste an API key.",
  auth_required: "Sign in as the instance owner before finishing OpenRouter OAuth.",
  state_invalid: "OpenRouter authorization expired or was already used. Start connecting again.",
  owner_mismatch: "Only the owner who started OpenRouter OAuth can complete it.",
  exchange_failed: "Could not complete OpenRouter OAuth key exchange. Try again or paste an API key.",
};
/** Guides explicit provider creation without persisting credentials in the browser. */
export function AddProvider({
  localCliEnabled = false,
  onSaved,
}: {
  localCliEnabled?: boolean;
  onSaved: (createdId?: string) => void;
}): React.JSX.Element {
  const [source, setSource] = useState<Source>("ollama");
  const [cliTool, setCliTool] = useState<LocalCliChoice>("codex");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [catalog, setCatalog] = useState<CatalogResult | null>(null);
  const [selected, setSelected] = useState<{
    provider: CatalogEntry;
    version: string;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogReload, setCatalogReload] = useState(0);
  const [label, setLabel] = useState("");
  const [endpoint, setEndpoint] = useState("http://localhost:11434");
  const [kind, setKind] = useState<"local" | "cloud">("cloud");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const requestId = useRef<string | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthStatus = params.get("oauth");
    const oauthError = params.get("oauth_error");
    if (!oauthStatus && !oauthError) return;
    params.delete("oauth");
    params.delete("oauth_error");
    const cleanQuery = params.toString();
    window.history.replaceState(
      {},
      "",
      `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ""}`,
    );
    if (oauthStatus === "openrouter-connected") {
      setNotice("OpenRouter connected via OAuth.");
      onSavedRef.current();
    } else if (oauthError) {
      setSource("catalog");
      setError(
        OAUTH_ERRORS[oauthError] ??
          "OpenRouter OAuth connection could not be completed.",
      );
    }
  }, []);
  const startOpenRouterOAuth = async (): Promise<void> => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const reply = await providerSettingsRequest(
        "/api/models/oauth/openrouter/start",
        "POST",
        label.trim() ? { label: label.trim() } : {},
      );
      if (
        !reply ||
        typeof reply !== "object" ||
        Array.isArray(reply) ||
        typeof (reply as { authorizeUrl?: unknown }).authorizeUrl !== "string"
      ) {
        throw new Error("OpenRouter authorization URL could not be prepared.");
      }
      window.location.assign((reply as { authorizeUrl: string }).authorizeUrl);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "OpenRouter OAuth could not be started.",
      );
      setBusy(false);
    }
  };
  const resetRequest = (): void => {
    requestId.current = null;
    setError("");
    setNotice("");
    setSaved(false);
  };
  useEffect(() => {
    if (source !== "catalog") return;
    const controller = new AbortController();
    setSearching(true);
    setCatalogError("");
    const timer = setTimeout(() => {
      const load = async (): Promise<void> => {
        try {
          const result = parseCatalogResult(
            await providerSettingsRequest(
              `/api/models/catalog?q=${encodeURIComponent(query)}&limit=${PAGE_SIZE}&offset=${offset}`,
              "GET",
              undefined,
              controller.signal,
            ),
          );
          if (!controller.signal.aborted) setCatalog(result);
        } catch (failure) {
          if (!controller.signal.aborted) {
            setCatalog(null);
            setCatalogError(
              failure instanceof Error
                ? failure.message
                : "The catalog is unavailable.",
            );
          }
        } finally {
          if (!controller.signal.aborted) setSearching(false);
        }
      };
      void load();
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, query, offset, catalogReload]);
  const changeSource = (next: Source): void => {
    setSource(next);
    setSelected(null);
    setToken("");
    setLabel("");
    setEndpoint(next === "ollama" ? "http://localhost:11434" : "");
    resetRequest();
  };
  const refreshCatalog = async (): Promise<void> => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await providerSettingsRequest("/api/models/catalog/refresh", "POST");
      setSelected(null);
      requestId.current = null;
      setCatalogReload((value) => value + 1);
      setNotice(
        "Catalog updated. Select a provider to review its current destination.",
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Catalog refresh failed. The saved catalog is still available.",
      );
    } finally {
      setBusy(false);
    }
  };
  const save = async (
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      requestId.current ??= crypto.randomUUID();
      const common = { requestId: requestId.current };
      const body =
        source === "catalog"
          ? {
              ...common,
              source,
              providerId: selected?.provider.id,
              catalogVersion: selected?.version,
              token,
              ...(label.trim() ? { label } : {}),
            }
          : source === "ollama"
            ? {
                ...common,
                source,
                endpoint,
                label: label.trim() || "Ollama",
                ...(token ? { token } : {}),
              }
            : source === "local-cli"
              ? {
                  ...common,
                  source,
                  tool: cliTool,
                  ...(label.trim() ? { label: label.trim() } : {}),
                }
              : {
                  ...common,
                  source,
                  endpoint,
                  label,
                  kind,
                  ...(token ? { token } : {}),
                };
      const created = await providerSettingsRequest(
        "/api/models/connections",
        "POST",
        body,
      );
      const createdId =
        created &&
        typeof created === "object" &&
        !Array.isArray(created) &&
        typeof (created as { id?: unknown }).id === "string"
          ? (created as { id: string }).id
          : undefined;
      setToken("");
      requestId.current = null;
      setSaved(true);
      setNotice(
        "Connection saved. Check it below, then choose an instance default.",
      );
      onSaved(createdId);
    } catch (failure) {
      setError(
        `${failure instanceof Error ? failure.message : "Connection could not be saved."} If the response was lost, refresh saved connections or retry without changing these settings.`,
      );
    } finally {
      setBusy(false);
    }
  };
  const compatible =
    selected?.provider.compatibility === "openai-compatible" &&
    Boolean(selected.provider.endpoint);
  return (
    <section className="space-y-5 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 sm:p-6">
      <div>
        <p className="text-xs text-[var(--color-text-3)]">01 · Connect</p>
        <h2 className="mt-1 text-lg font-semibold">Add a model provider</h2>
        <p className="mt-1 text-sm text-[var(--color-text-2)]">
          Use a local model service or connect a hosted provider. Saving does
          not start generation.
        </p>
      </div>
      <div
        role="tablist"
        aria-label="Connection type"
        className="flex flex-nowrap items-center gap-1 overflow-x-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-1"
      >
        {(
          [
            ["ollama", "Local · Ollama"],
            ["local-cli", "Local · CLI"],
            ["catalog", "Hosted provider"],
            ["custom", "Custom endpoint"],
          ] as const
        ).map(([value, title]) => {
          const active = source === value;
          return (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={title}
              disabled={busy}
              onClick={() => changeSource(value)}
              className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 py-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                active
                  ? "bg-[var(--color-surface)] text-[var(--color-text-1)] shadow-xs ring-1 ring-[var(--color-border)]"
                  : "text-[var(--color-text-2)] hover:text-[var(--color-text-1)]"
              }`}
            >
              {value === "ollama" ? (
                <HardDriveIcon size={14} aria-hidden="true" />
              ) : value === "local-cli" ? (
                <TerminalIcon size={14} aria-hidden="true" />
              ) : value === "catalog" ? (
                <CloudIcon size={14} aria-hidden="true" />
              ) : (
                <SlidersHorizontalIcon size={14} aria-hidden="true" />
              )}
              <span>{title}</span>
            </button>
          );
        })}
      </div>
      {source === "catalog" && (
        <div className="space-y-3">
          <label className="block space-y-2 text-sm">
            <span>Find a provider or model</span>
            <Input
              value={query}
              maxLength={200}
              onChange={(event) => {
                setQuery(event.target.value);
                setOffset(0);
              }}
              placeholder="Search the public catalog"
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-2)]">
            <span>
              {catalog
                ? `${catalog.totalProviders} providers · ${catalog.origin}${catalog.stale ? " · older snapshot" : ""}`
                : "The bundled catalog works offline."}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || searching}
              onClick={() => {
                void refreshCatalog();
              }}
            >
              Update public catalog
            </Button>
          </div>
          {searching && (
            <p role="status" className="text-sm">
              Searching catalog…
            </p>
          )}
          {catalogError && (
            <p role="alert" className="text-sm">
              {catalogError} Local and custom setup are still available.
            </p>
          )}
          {!searching && catalog && (
            <>
              <div className="max-h-64 overflow-y-auto rounded-lg border border-[var(--color-border)]">
                {catalog.providers.map((provider) => (
                  <button
                    key={provider.id}
                    type="button"
                    disabled={busy}
                    aria-pressed={selected?.provider.id === provider.id}
                    onClick={() => {
                      setSelected({ provider, version: catalog.version });
                      setToken("");
                      setLabel("");
                      resetRequest();
                    }}
                    className={`flex w-full items-start justify-between gap-3 border-b border-[var(--color-border)] p-3 text-left last:border-0 hover:bg-[var(--color-surface-2)] ${selected?.provider.id === provider.id ? "bg-[var(--color-surface-2)]" : ""}`}
                  >
                    <span className="text-sm font-medium">
                      {provider.name}
                      <span className="mt-1 block text-xs font-normal text-[var(--color-text-3)]">
                        {provider.modelCount} catalog models
                      </span>
                    </span>
                    <span className="text-xs text-[var(--color-text-2)]">
                      {provider.compatibility === "openai-compatible"
                        ? "Compatible API"
                        : provider.compatibility === "adapter-required"
                          ? "Adapter required"
                          : "Endpoint required"}
                    </span>
                  </button>
                ))}
                {!catalog.providers.length && (
                  <p className="p-4 text-sm">
                    No catalog matches. Try another name or use a custom
                    compatible endpoint.
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || offset === 0}
                  onClick={() =>
                    setOffset((value) => Math.max(0, value - PAGE_SIZE))
                  }
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    busy || offset + PAGE_SIZE >= catalog.totalProviders
                  }
                  onClick={() => setOffset((value) => value + PAGE_SIZE)}
                >
                  Next
                </Button>
              </div>
            </>
          )}
          {selected && (
            <div className="space-y-2 rounded-lg bg-[var(--color-surface-2)] p-4 text-sm">
              <p className="font-medium">{selected.provider.name}</p>
              {compatible ? (
                <>
                  <p>Credentials will be sent to:</p>
                  <p className="break-all font-mono text-xs">
                    {selected.provider.endpoint}
                  </p>
                  {selected.provider.id === "openrouter" && (
                    <div className="pt-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          void startOpenRouterOAuth();
                        }}
                      >
                        Connect with OpenRouter (OAuth)
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <p>
                  This catalog entry needs{" "}
                  {selected.provider.compatibility === "adapter-required"
                    ? "a protocol adapter that Wrenly has not enabled yet"
                    : "an explicit API endpoint"}
                  . Choose a supported provider, or configure a compatible
                  gateway under Custom endpoint.
                </p>
              )}
              {selected.provider.documentationUrl && (
                <a
                  href={selected.provider.documentationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block underline"
                >
                  Provider documentation
                </a>
              )}
            </div>
          )}
        </div>
      )}
      {(source !== "catalog" || compatible) && (
        <form
          onSubmit={(event) => {
            void save(event);
          }}
          className="space-y-4"
        >
          {source === "local-cli" && (
            <div className="space-y-3 text-sm text-[var(--color-text-2)]">
              {!localCliEnabled ? (
                <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3.5 text-sm">
                  <p className="font-medium text-[var(--color-text-1)]">
                    Local CLI providers are turned off on this instance
                  </p>
                  <p className="mt-1 text-xs leading-relaxed">
                    Add{" "}
                    <code>WRENLY_LOCAL_CLI_PROVIDERS_ENABLED=true</code> to
                    your root <code>.env</code> and restart Wrenly to enable
                    personal host CLI logins (<code>codex</code>,{" "}
                    <code>claude</code>, <code>gemini</code>, or{" "}
                    <code>agy</code>).
                  </p>
                </div>
              ) : (
                <>
                  <p className="text-xs leading-relaxed">
                    Uses the personal CLI login already configured on the Wrenly
                    host (no API key is stored). Intended for owner-operated
                    instances; generated apps still run strictly inside Docker.
                  </p>
                  <label className="block space-y-2 text-sm text-[var(--color-text-1)]">
                    <span>Host CLI tool</span>
                    <select
                      className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2"
                      value={cliTool}
                      disabled={busy}
                      onChange={(event) => {
                        setCliTool(event.target.value as LocalCliChoice);
                        resetRequest();
                      }}
                    >
                      {LOCAL_CLI_OPTIONS.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.title} — {option.subtitle}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
            </div>
          )}
          {source === "ollama" && (
            <div className="space-y-2 text-sm text-[var(--color-text-2)]">
              <p>
                Wrenly checks the server running its API, which may be different
                from this computer. Use the address of your Ollama service;
                container localhost points to that container.
              </p>
              <a
                href="https://ollama.com/download"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Install Ollama
              </a>
              <p>
                Start it with <code>ollama serve</code>. Install a model suited
                to your hardware with{" "}
                <code>ollama pull &lt;model-name&gt;</code>, then check the
                connection below.
              </p>
            </div>
          )}
          <label className="block space-y-2 text-sm">
            <span>Connection name {source !== "custom" && "(optional)"}</span>
            <Input
              value={label}
              required={source === "custom"}
              maxLength={100}
              disabled={busy}
              onChange={(event) => {
                setLabel(event.target.value);
                resetRequest();
              }}
              placeholder={
                source === "ollama"
                  ? "Ollama"
                  : source === "local-cli"
                    ? (LOCAL_CLI_OPTIONS.find((item) => item.id === cliTool)?.title ?? "Local CLI")
                    : (selected?.provider.name ?? "My model service")
              }
            />
          </label>
          {source !== "catalog" && source !== "local-cli" && (
            <label className="block space-y-2 text-sm">
              <span>
                {source === "ollama"
                  ? "Ollama server address"
                  : "OpenAI-compatible API base URL"}
              </span>
              <Input
                type="url"
                required
                maxLength={2048}
                value={endpoint}
                disabled={busy}
                onChange={(event) => {
                  setEndpoint(event.target.value);
                  resetRequest();
                }}
                placeholder={
                  source === "ollama"
                    ? "http://localhost:11434"
                    : "https://your-provider.example/v1"
                }
              />
            </label>
          )}
          {source === "custom" && (
            <label className="block space-y-2 text-sm">
              <span>Where is this service?</span>
              <select
                className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2"
                value={kind}
                disabled={busy}
                onChange={(event) => {
                  setKind(event.target.value as "local" | "cloud");
                  resetRequest();
                }}
              >
                <option value="cloud">Hosted · public HTTPS address</option>
                <option value="local">
                  Local · this server or a private network
                </option>
              </select>
            </label>
          )}
          {source !== "local-cli" && (
            <label className="block space-y-2 text-sm">
              <span>API token {source !== "catalog" && "(if required)"}</span>
              <Input
                type="password"
                autoComplete="new-password"
                value={token}
                maxLength={8192}
                disabled={busy}
                required={source === "catalog"}
                onChange={(event) => {
                  setToken(event.target.value);
                  resetRequest();
                }}
              />
              <span className="block text-xs text-[var(--color-text-3)]">
                Encrypted on this Wrenly instance. Saved tokens are never
                displayed again. Members use this connection&apos;s quota.
              </span>
            </label>
          )}
          <Button
            type="submit"
            disabled={busy || saved || (source === "local-cli" && !localCliEnabled)}
          >
            {saved ? "Connection saved" : busy ? "Saving…" : "Save connection"}
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
    </section>
  );
}
