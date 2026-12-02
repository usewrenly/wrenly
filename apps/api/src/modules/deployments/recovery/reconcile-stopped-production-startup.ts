/** Explicit review preserves a failed handoff before permitting a new startup. */
import { z } from "zod";
import type { db } from "@wrenly/db";
import type { ApiEnvironment } from "../../../config/api-environment";
import { ProductionRuntimeApplicationReply } from "@wrenly/db/production-host-contract";
import { acquireDeploymentExecutorLock } from "../execution/deployment-executor-lock";
import {
  finishDeployment,
  renewDeploymentLease,
  type DeploymentClaim,
} from "../persistence/deployment-store";
import {
  claimInterruptedProductionSetup,
  loadProductionPublishingRuntime,
  releaseStoppedProductionStartup,
} from "../database-runtime/store";
import { loadProductionInspectionHostCredentials } from "../database-runtime/secrets";
import { productionStartInspectionConfiguration } from "../database-runtime/inspection-configuration";
import { inspectProductionSetupEffect } from "../database-runtime/setup-inspection";
import { inspectCompletedProductionEffects } from "../database-runtime/inspect-completed";
import { executeRuntimeHostRequest } from "../../databases/production-targets/deployment-hosts/transport";
const DEADLINE_MS = 25000;
/** No runtime starts or credential sends occur here; continuation is separately confirmed. */
export async function reconcileStoppedProductionStartup(
  database: typeof db,
  environment: ApiEnvironment,
  deploymentId: string,
): Promise<void> {
  z.uuid().parse(deploymentId);
  const lock = await acquireDeploymentExecutorLock({
    deploymentId,
    token: crypto.randomUUID(),
  });
  const signal = AbortSignal.timeout(DEADLINE_MS);
  let claim: DeploymentClaim | undefined;
  let stage = "claim";
  try {
    claim = await claimInterruptedProductionSetup(database, deploymentId);
    const owned = claim;
    const assertHeld = async (): Promise<void> => {
      signal.throwIfAborted();
      lock.assertHeld();
      await renewDeploymentLease(database, owned);
      await loadProductionPublishingRuntime(database, owned);
      signal.throwIfAborted();
      lock.assertHeld();
    };
    const saved = await loadProductionPublishingRuntime(database, owned);
    const effect = saved.journal.pending;
    if (
      effect?.step !== "application-start" ||
      saved.journal.completed.length !== 6
    )
      throw new Error("Only the original interrupted handoff can be reviewed.");
    stage = "load configuration";
    const runtime = await productionStartInspectionConfiguration(
      database,
      environment,
      owned,
    );
    const host = await loadProductionInspectionHostCredentials({
      database,
      claim: owned,
      directory: environment.WRENLY_DATA_DIR,
    });
    await assertHeld();
    stage = "inspect stopped application";
    const app = ProductionRuntimeApplicationReply.parse(
      await executeRuntimeHostRequest({
        ...host,
        signal,
        request: {
          version: 1,
          action: "find-runtime-application",
          nonce: effect.id,
          expectedDockerId: saved.binding.dockerId,
          deploymentId,
          projectId: saved.binding.projectId,
          resourceId: saved.binding.resourceId,
          claimToken: effect.claimToken,
          confirmDurableIntent: true,
          imageId: runtime.images.appImageId,
        },
      }),
    );
    if (
      app.running ||
      app.nonce !== effect.id ||
      app.dockerId !== saved.binding.dockerId ||
      app.imageId !== runtime.images.appImageId
    )
      throw new Error(
        "The exact application must be stopped before a new startup.",
      );
    const recovery = {
      effect,
      recoveredAt: new Date().toISOString(),
      containerId: app.containerId,
      imageId: app.imageId,
    };
    stage = "inspect completed resources";
    await inspectCompletedProductionEffects(
      {
        ...saved,
        journal: {
          ...saved.journal,
          pending: null,
          startupRecoveries: [
            ...(saved.journal.startupRecoveries ?? []),
            recovery,
          ],
        },
        runtime,
        credentials: { host },
        signal,
        assertHeld,
      },
      async (input) => {
        stage = `inspect completed ${input.effect.step}`;
        return inspectProductionSetupEffect(input);
      },
    );
    await assertHeld();
    stage = "save recovery";
    await releaseStoppedProductionStartup(
      database,
      owned,
      effect.id,
      app.containerId,
      app.imageId,
    );
    await finishDeployment(database, owned, {
      status: "interrupted",
      code: "READINESS_UNCONFIRMED",
    });
  } catch (cause) {
    if (claim)
      await finishDeployment(database, claim, {
        status: "interrupted",
        code: "READINESS_UNCONFIRMED",
      }).catch(() => {});
    throw new Error(
      `Stopped startup recovery could not be verified at ${stage} (${cause instanceof Error ? cause.name : "unknown error"}). Original evidence is preserved; no credentials were delivered.`,
      { cause },
    );
  } finally {
    await lock.release();
  }
}
if (import.meta.main) {
  try {
    const [id, confirmation, ...extra] = Bun.argv.slice(2);
    if (
      !z.uuid().safeParse(id).success ||
      confirmation !== "--confirm-stopped-application-new-startup" ||
      extra.length
    )
      throw new Error(
        "Usage: reconcile-stopped-production-startup DEPLOYMENT_UUID --confirm-stopped-application-new-startup",
      );
    const { db } = await import("@wrenly/db");
    const { parseApiEnvironment } =
      await import("../../../config/api-environment");
    await reconcileStoppedProductionStartup(
      db,
      parseApiEnvironment(process.env),
      id!,
    );
    process.stdout.write(
      "Stopped application verified. Original handoff retained; explicit continuation is available.\n",
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Recovery failed."}\n`,
    );
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
