"use client";
import styles from "@/components/settings/connections/connections.module.css";
import { Suspense, useState } from "react";
import { GitHubConnectionCard } from "@/components/settings/connections/github-connection-card";
import { ProductionHostSetup } from "@/components/settings/production-databases/production-host-setup";
import { ProductionServerSetup } from "@/components/settings/production-databases/production-server-setup";
import { authClient } from "@/lib/auth/auth-client";
import { DocumentationLink } from "@/components/documentation-link";
// Configuration is not health.
import Link from "next/link";
import {
  BoxIcon,
  PenToolIcon,
  PlugIcon,
  GitBranchIcon,
  ArrowUpRightIcon,
  ServerIcon,
  FolderKanbanIcon,
} from "lucide-react";
import { useSetupSummary } from "@/lib/onboarding/setup-summary";

type ConnectionTabId = "source" | "publishing" | "apps";

const CONNECTION_TABS: Array<{
  id: ConnectionTabId;
  label: string;
  icon: typeof GitBranchIcon;
}> = [
  { id: "source", label: "Source Control", icon: GitBranchIcon },
  { id: "publishing", label: "Publishing & Deploy", icon: ServerIcon },
  { id: "apps", label: "External Apps", icon: PlugIcon },
];

export default function ConnectionsPage(): React.JSX.Element {
  const summary = useSetupSummary();
  const [activeTab, setActiveTab] = useState<ConnectionTabId>("source");
  const publishingEnabled = summary.data?.publishing === "enabled";
  const { data: session } = authClient.useSession();
  return (
    <section className={`connections-page ${styles.page}`}>
      <header>
        <p className="eyebrow">Your infrastructure, connected</p>
        <h1>Connections</h1>
        <p>
          Manage source control access, repository import size limits,
          self-hosted publishing targets, and upcoming external app tools.
        </p>
      </header>
      {summary.isError ? (
        <div role="alert" className={styles.alertError}>
          <p>Connection configuration could not be checked.</p>
          <button onClick={() => void summary.refetch()}>Try again</button>
        </div>
      ) : null}
      <div className={styles.tabs} role="tablist" aria-label="Connection groups">
        {CONNECTION_TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`connections-tab-${id}`}
            aria-controls={`connections-panel-${id}`}
            aria-selected={activeTab === id}
            className={styles.tab}
            onClick={() => setActiveTab(id)}
          >
            <Icon size={15} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {activeTab === "source" ? (
        <div
          role="tabpanel"
          id="connections-panel-source"
          aria-labelledby="connections-tab-source"
          className={styles.tabPanel}
        >
          <div className={styles.sectionTitle}>
            <div>
              <h2>Active source connections</h2>
              <p>
                Connect repositories, review security or runtime exclusions, and
                adjust instance import size limits.
              </p>
            </div>
            <span className={styles.badgeActive}>
              <span className={styles.dotActive} aria-hidden="true" />
              GitHub supported
            </span>
          </div>

          <Suspense fallback={<p>Loading GitHub connection…</p>}>
            <GitHubConnectionCard />
          </Suspense>

          <section className={styles.plannedSection} aria-label="Planned source hosts">
            <div className={styles.plannedHeading}>
              <span>Planned · Not yet available</span>
              <p>Additional Git providers are on the roadmap and not configurable yet.</p>
            </div>
            <article className={styles.plannedCard}>
              <GitBranchIcon size={22} aria-hidden="true" />
              <div>
                <div className={styles.cardHeaderRow}>
                  <h2>More source hosts</h2>
                  <span className={styles.badgePlanned}>Coming soon</span>
                </div>
                <p>
                  GitLab and additional self-hosted Git hosts are planned for a
                  future release. Use GitHub above for imports and push reviews.
                </p>
              </div>
            </article>
          </section>
        </div>
      ) : null}

      {activeTab === "publishing" ? (
        <div
          role="tabpanel"
          id="connections-panel-publishing"
          aria-labelledby="connections-tab-publishing"
          className={styles.tabPanel}
        >
          <div className={styles.sectionTitle}>
            <div>
              <h2>Self-hosted publishing pipeline</h2>
              <p>
                Three services on your server work together to version source,
                store built images, and deploy them through Coolify.
              </p>
            </div>
            {summary.isError ? (
              <span className={styles.badgeWarning}>Status unavailable</span>
            ) : summary.isPending ? (
              <span className="connection-state">Checking status…</span>
            ) : publishingEnabled ? (
              <span className={styles.badgeActive}>
                <span className={styles.dotActive} aria-hidden="true" />
                Publishing enabled
              </span>
            ) : (
              <span className={styles.badgeWarning}>
                Not configured on server
              </span>
            )}
          </div>

          <section
            className={styles.pipelinePanel}
            aria-label="Publishing pipeline steps"
          >
            <div className={styles.pipelineRow}>
              <span className={styles.pipelineStep} aria-hidden="true">
                01
              </span>
              <div className={styles.pipelineBody}>
                <div className={styles.cardHeaderRow}>
                  <h3>Source control · Gitea</h3>
                  <span
                    className={
                      publishingEnabled
                        ? styles.badgeActive
                        : styles.badgeAvailable
                    }
                  >
                    {publishingEnabled ? (
                      <>
                        <span className={styles.dotActive} aria-hidden="true" />
                        Connected · Env
                      </>
                    ) : (
                      "Server config"
                    )}
                  </span>
                </div>
                <p>
                  Stores each published project&apos;s generated code in a private
                  Git repository, separate from the running container.
                </p>
                <div className={styles.pipelineLinks}>
                  <DocumentationLink guide="guides/publishing-setup">
                    Set up Gitea →
                  </DocumentationLink>
                </div>
              </div>
            </div>

            <div className={styles.pipelineRow}>
              <span className={styles.pipelineStep} aria-hidden="true">
                02
              </span>
              <div className={styles.pipelineBody}>
                <div className={styles.cardHeaderRow}>
                  <h3>Private image registry</h3>
                  <span
                    className={
                      publishingEnabled
                        ? styles.badgeActive
                        : styles.badgeAvailable
                    }
                  >
                    {publishingEnabled ? (
                      <>
                        <span className={styles.dotActive} aria-hidden="true" />
                        Connected · Env
                      </>
                    ) : (
                      "Server config"
                    )}
                  </span>
                </div>
                <p>
                  Holds the sandbox-verified container image so your deployment
                  server pulls the exact tested build.
                </p>
                <div className={styles.pipelineLinks}>
                  <DocumentationLink guide="guides/publishing-setup">
                    Set up private registry →
                  </DocumentationLink>
                </div>
              </div>
            </div>

            <div className={styles.pipelineRow}>
              <span className={styles.pipelineStep} aria-hidden="true">
                03
              </span>
              <div className={styles.pipelineBody}>
                <div className={styles.cardHeaderRow}>
                  <h3>Deployments · Coolify</h3>
                  <span
                    className={
                      summary.isError
                        ? styles.badgeWarning
                        : summary.isPending
                          ? "connection-state"
                          : publishingEnabled
                            ? styles.badgeActive
                            : styles.badgeWarning
                    }
                  >
                    {summary.isError ? (
                      "Status unavailable"
                    ) : summary.isPending ? (
                      "Checking…"
                    ) : publishingEnabled ? (
                      <>
                        <span className={styles.dotActive} aria-hidden="true" />
                        Publishing enabled
                      </>
                    ) : (
                      "Not configured"
                    )}
                  </span>
                </div>
                <p>
                  Pulls your promoted image from the private registry and serves
                  the live application on your server.
                </p>
                <div className={styles.pipelineLinks}>
                  <Link href="/projects/deployments">
                    View deployments{" "}
                    <ArrowUpRightIcon size={14} aria-hidden="true" />
                  </Link>
                  <DocumentationLink guide="guides/private-publishing">
                    Publishing architecture →
                  </DocumentationLink>
                  <Link href="/get-started">Review instance setup</Link>
                </div>
              </div>
            </div>

            <div className={styles.pipelineNote}>
              <span>
                Environment variables are read on server startup; check
                deployment history for live publishing outcomes.
              </span>
            </div>
          </section>

          {summary.data?.role === "owner" && session?.user.id ? (
            <section
              className={styles.productionSection}
              aria-label="Production app databases"
            >
              <div className={styles.sectionTitle}>
                <div>
                  <h2>Production app databases</h2>
                  <p>
                    Optional · Connect your live app database server and the
                    Coolify machine that runs published apps.
                  </p>
                </div>
                <DocumentationLink guide="guides/production-database-evaluation">
                  Database setup guide →
                </DocumentationLink>
              </div>
              <div className={styles.productionStack}>
                <ProductionServerSetup actorId={session.user.id} />
                <ProductionHostSetup actorId={session.user.id} />
              </div>
            </section>
          ) : null}

          <section
            className={styles.plannedSection}
            aria-label="Planned deployers"
          >
            <div className={styles.plannedHeading}>
              <span>Planned · Not yet available</span>
              <p>Future deployment adapters will appear here once implemented.</p>
            </div>
            <article className={styles.plannedCard}>
              <BoxIcon size={22} aria-hidden="true" />
              <div>
                <div className={styles.cardHeaderRow}>
                  <h2>Additional deployers</h2>
                  <span className={styles.badgePlanned}>Coming soon</span>
                </div>
                <p>
                  Additional self-hosted delivery targets are planned for later
                  releases. Coolify via private registry above is the supported
                  deployer today.
                </p>
              </div>
            </article>
          </section>
        </div>
      ) : null}

      {activeTab === "apps" ? (
        <div
          role="tabpanel"
          id="connections-panel-apps"
          aria-labelledby="connections-tab-apps"
          className={styles.tabPanel}
        >
          <div className={styles.sectionTitle}>
            <div>
              <h2>External app connectors</h2>
              <p>
                Third-party design tools, project workflows, and MCP app
                integrations you will be able to authorize for Wrenly.
              </p>
            </div>
            <span className={styles.badgePlanned}>None active yet</span>
          </div>

          <section className={styles.plannedSection} aria-label="Planned external apps">
            <div className={styles.plannedHeading}>
              <span>Planned · Coming soon</span>
              <p>
                External app integrations are not implemented yet and are shown
                here so you can see what is planned.
              </p>
            </div>
            <div className="connection-roadmap-grid">
              <article className={styles.plannedCard}>
                <PenToolIcon size={22} aria-hidden="true" />
                <div>
                  <div className={styles.cardHeaderRow}>
                    <h3>Figma</h3>
                    <span className={styles.badgePlanned}>Coming soon</span>
                  </div>
                  <p>
                    Import design tokens, components, and screen context through
                    Figma&apos;s official MCP server with explicit user consent.
                  </p>
                </div>
              </article>
              <article className={styles.plannedCard}>
                <PlugIcon size={22} aria-hidden="true" />
                <div>
                  <div className={styles.cardHeaderRow}>
                    <h3>MCP connectors</h3>
                    <span className={styles.badgePlanned}>Coming soon</span>
                  </div>
                  <p>
                    Authorize approved Model Context Protocol servers to bring
                    external APIs and workspace tools into project sessions.
                  </p>
                </div>
              </article>
              <article className={styles.plannedCard}>
                <FolderKanbanIcon size={22} aria-hidden="true" />
                <div>
                  <div className={styles.cardHeaderRow}>
                    <h3>Issue &amp; project trackers</h3>
                    <span className={styles.badgePlanned}>Coming soon</span>
                  </div>
                  <p>
                    Link issue context and specifications from tools like Linear
                    or Jira directly into project planning and builds.
                  </p>
                </div>
              </article>
            </div>
          </section>

          <div className={styles.crossLinkNote}>
            <span>
              Looking for AI model providers or API keys for conversations and
              builds?
            </span>
            <Link href="/settings/providers">
              Manage providers in Settings{" "}
              <ArrowUpRightIcon size={14} aria-hidden="true" />
            </Link>
          </div>
        </div>
      ) : null}
    </section>
  );
}
