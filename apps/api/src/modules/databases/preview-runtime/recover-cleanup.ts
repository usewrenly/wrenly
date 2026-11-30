/**
 * COMPONENT: Explicit preview cleanup recovery
 * PURPOSE: Release one expired session-cleanup reservation after proving its clients absent.
 * INPUTS: Original preview claim, private data directory and held executor lock.
 * OUTPUTS: Verified cleanup receipts; original execution history remains unchanged.
 * STEPS: Check the exact journal, renew cleanup authority, verify absent clients,
 * verify no runtime sessions, then remove the owned artifact and release capacity.
 * EDGE CASES: A stopped, identity-verified PostgreSQL runtime cannot hold sessions.
 * ERROR STATES: Changed identity, live executor or unknown evidence retains the reservation.
 */
import { eq } from "drizzle-orm";
import { previewDatabaseRuntime, type db } from "@wrenly/db";
import { inspectManagedDatabaseState } from "@wrenly/sandbox";
import { verifyManagedDatabaseRuntimeIdle } from "@wrenly/sandbox/database-administrator";
import type { PreviewClaim } from "../../previews/persistence/preview-store";
import type { RuntimeKernelFence } from "./runtime-store";
import { canRecoverPreviewSessionCleanup } from "./recovery-policy";
import {
  beginPreviewDatabaseCleanup,
  assertPreviewDatabaseCleanup,
  acknowledgePreviewDatabaseCleanup,
  finishPreviewDatabaseCleanup,
} from "./cleanup-store";
import { readPreviewCleanupConnection } from "./runtime-sessions";
import { previewRuntimeCleanupTarget } from "./runtime-policy";
import { cleanupPreviewDatabaseArtifact } from "./runtime-artifact";
import { getDatabaseWorkerBundle } from "../database-worker-bundle";

const INSPECTION_TIMEOUT_MS = 10_000;
// The prior Docker request has its own deadline; acquiring the lock alone does not settle it.
const PRIOR_DOCKER_SETTLE_MS = 10_000;

async function assertContainerAbsent(name: string): Promise<void> {
  const child = Bun.spawn(
    [
      "docker",
      "--host",
      "unix:///var/run/docker.sock",
      "container",
      "ls",
      "--all",
      "--filter",
      `name=^/${name}$`,
      "--format",
      "{{.ID}}",
    ],
    {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const timer = setTimeout(() => child.kill(), INSPECTION_TIMEOUT_MS);
  try {
    const output = await new Response(child.stdout).text();
    if ((await child.exited) !== 0 || output.trim())
      throw new Error("Saved preview client is not confirmed absent");
  } finally {
    clearTimeout(timer);
  }
}

/** Caller must explicitly confirm recovery and hold the original preview executor lock throughout. */
export async function recoverPreviewSessionCleanup(
  database: typeof db,
  preview: PreviewClaim,
  directory: string,
  assertKernel: RuntimeKernelFence,
): Promise<void> {
  await assertKernel();
  await new Promise<void>((resolve) =>
    setTimeout(resolve, PRIOR_DOCKER_SETTLE_MS),
  );
  await assertKernel();
  const [journal] = await database
    .select()
    .from(previewDatabaseRuntime)
    .where(eq(previewDatabaseRuntime.previewId, preview.previewId));
  if (!journal || !canRecoverPreviewSessionCleanup(preview, journal))
    throw new Error(
      "This cleanup journal does not support session verification recovery",
    );
  const claim = await beginPreviewDatabaseCleanup(
    database,
    preview,
    crypto.randomUUID(),
    assertKernel,
    true,
  );
  const held = (): Promise<void> =>
    assertPreviewDatabaseCleanup(database, claim, assertKernel);
  const connection = await readPreviewCleanupConnection(
    database,
    claim,
    directory,
    held,
  );
  for (const kind of ["application", "socket", "sessions"] as const) {
    await held();
    await assertContainerAbsent(previewRuntimeCleanupTarget(preview, kind));
  }
  await held();
  const scope = {
    projectId: preview.projectId,
    resourceId: connection.resourceId,
    environment: "development" as const,
  };
  const state = await inspectManagedDatabaseState(scope, connection.identity);
  if (state === "ready") {
    const administratorBundle = await getDatabaseWorkerBundle("administrator");
    await verifyManagedDatabaseRuntimeIdle({
      scope,
      database: connection.identity,
      credentials: connection.credentials,
      operationId: preview.previewId,
      administratorBundle,
      signal: AbortSignal.timeout(INSPECTION_TIMEOUT_MS),
      fence: { assertHeld: held, beforeEffect: held, acknowledgeEffect: held },
    });
  }
  await held();
  await acknowledgePreviewDatabaseCleanup(
    database,
    claim,
    "sessions",
    assertKernel,
  );
  await cleanupPreviewDatabaseArtifact(database, claim, assertKernel);
  await finishPreviewDatabaseCleanup(database, claim, assertKernel);
}
