/** Explicit retirement never changes the original failed startup, source or database schema. */
import { z } from "zod";
import type { db } from "@wrenly/db";
import type { ProductionPublicationRetirement } from "@wrenly/db/production-publishing-contract";
import type { ApiEnvironment } from "../../../config/api-environment";
import { acquireDeploymentExecutorLock } from "../execution/deployment-executor-lock";
import {
  finishDeployment,
  renewDeploymentLease,
  type DeploymentClaim,
} from "../persistence/deployment-store";
import {
  claimInterruptedProductionRetirement,
  loadProductionPublishingRuntime,
} from "../database-runtime/store";
import {
  readCompletedPublicationRetirement,
  beginPublicationRetirement,
  beginRetirementStep,
  acknowledgeRetirementStep,
} from "../database-runtime/retirement-store";
import { createPublicationRetirementServices } from "../database-runtime/retirement-services";
const RETIREMENT_TIMEOUT_MS = 120_000;
export interface PublicationRetirementServices {
  identify: (
    claim: DeploymentClaim,
    signal: AbortSignal,
    assertHeld: () => Promise<void>,
  ) => Promise<
    Pick<
      ProductionPublicationRetirement,
      "applicationId" | "ingressId" | "serviceId"
    >
  >;
  prove: (input: {
    claim: DeploymentClaim;
    retirement: ProductionPublicationRetirement;
    signal: AbortSignal;
    assertHeld: () => Promise<void>;
    inspectOnly: boolean;
  }) => Promise<void>;
}
/** A lost Stop result requires explicit read-only inspection; ordinary continuation cannot send it twice. */
export async function retireFailedProductionPublication(
  database: typeof db,
  deploymentId: string,
  requestId: string,
  services: PublicationRetirementServices,
  inspectPending = false,
): Promise<void> {
  z.uuid().parse(deploymentId);
  z.uuid().parse(requestId);
  const lock = await acquireDeploymentExecutorLock({
    deploymentId,
    token: crypto.randomUUID(),
  });
  const signal = AbortSignal.timeout(RETIREMENT_TIMEOUT_MS);
  let claim: DeploymentClaim | undefined;
  let finished = false;
  try {
    if (
      await readCompletedPublicationRetirement(
        database,
        deploymentId,
        requestId,
      )
    )
      return;
    claim = await claimInterruptedProductionRetirement(database, deploymentId);
    const owned = claim;
    const assertHeld = async (): Promise<void> => {
      signal.throwIfAborted();
      lock.assertHeld();
      await renewDeploymentLease(database, owned);
      await loadProductionPublishingRuntime(database, owned);
      signal.throwIfAborted();
      lock.assertHeld();
    };
    await assertHeld();
    const identity = await services.identify(owned, signal, assertHeld);
    let retirement = await beginPublicationRetirement(
      database,
      owned,
      requestId,
      identity,
    );
    if (retirement.pending && !inspectPending)
      throw new Error(
        "Inspect the pending retirement action explicitly; it will not be repeated.",
      );
    while (!retirement.completedAt) {
      const inspectOnly = Boolean(retirement.pending);
      if (!retirement.pending)
        retirement = await beginRetirementStep(database, owned);
      await assertHeld();
      await services.prove({
        claim: owned,
        retirement,
        signal,
        assertHeld,
        inspectOnly,
      });
      await assertHeld();
      await acknowledgeRetirementStep(
        database,
        owned,
        requestId,
        retirement.pending!.id,
      );
      if (retirement.pending!.step === "sessions-idle") {
        finished = true;
        break;
      }
      retirement = (await loadProductionPublishingRuntime(database, owned))
        .journal.retirement!;
    }
  } finally {
    if (claim && !finished)
      await finishDeployment(database, claim, {
        status: "interrupted",
        code: "READINESS_UNCONFIRMED",
      }).catch(() => {});
    await lock.release();
  }
}
if (import.meta.main) {
  try {
    const [deploymentId, confirmation, requestId, inspection, ...extra] =
      Bun.argv.slice(2);
    if (
      !z.uuid().safeParse(deploymentId).success ||
      confirmation !== "--confirm-retire-never-ready-publication" ||
      !z.uuid().safeParse(requestId).success ||
      (inspection && inspection !== "--inspect-pending") ||
      extra.length
    )
      throw new Error(
        "Usage: retire-failed-production-publication DEPLOYMENT_UUID --confirm-retire-never-ready-publication REQUEST_UUID [--inspect-pending]",
      );
    const { db } = await import("@wrenly/db");
    const { parseApiEnvironment } =
      await import("../../../config/api-environment");
    const environment: ApiEnvironment = parseApiEnvironment(process.env);
    await retireFailedProductionPublication(
      db,
      deploymentId!,
      requestId!,
      createPublicationRetirementServices(db, environment),
      Boolean(inspection),
    );
    process.stdout.write(
      "Failed publication retired with verified stopped runtimes and no runtime database sessions. Saved data and original evidence are preserved. A fresh Publish requires separate confirmation.\n",
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Retirement could not be verified."}\n`,
    );
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
