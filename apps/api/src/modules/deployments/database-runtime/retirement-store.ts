/** Retiring a never-ready publication preserves its failed journal and releases only its execution reservation. */
import { eq } from "drizzle-orm";
import {
  deployments,
  productionRuntimeMaintenance,
  productionRuntimeMaintenanceAttempts,
  type db,
} from "@wrenly/db";
import {
  PRODUCTION_RETIREMENT_STEPS,
  ProductionPublicationRetirement,
  validateProductionPublishingJournal,
} from "@wrenly/db/production-publishing-contract";
import {
  DeploymentStoreError,
  type DeploymentClaim,
} from "../persistence/deployment-store";
import { accessContext } from "../../auth/access/access-context";
import { requireProductionProjectOwner } from "../../databases/production-targets/project-provisioning/store";
import { lockDatabaseQueues } from "../../databases/database-store";
import { ProductionPublishingBinding } from "@wrenly/db/production-publishing-contract";
import { lockProductionPublishingRuntime } from "./store";
type Identity = Pick<
  ProductionPublicationRetirement,
  "applicationId" | "ingressId" | "serviceId"
>;
/** Exact request replay returns the saved retirement; it never replaces an unresolved Stop intent. */
export async function beginPublicationRetirement(
  database: typeof db,
  claim: DeploymentClaim,
  requestId: string,
  identity: Identity,
): Promise<ProductionPublicationRetirement> {
  return database.transaction(async (tx) => {
    const { binding, journal } = await lockProductionPublishingRuntime(
      tx,
      claim,
    );
    const [permission] = await tx
      .select()
      .from(productionRuntimeMaintenance)
      .where(eq(productionRuntimeMaintenance.deploymentId, claim.deploymentId));
    const attempts = await tx
      .select({ id: productionRuntimeMaintenanceAttempts.id })
      .from(productionRuntimeMaintenanceAttempts)
      .where(
        eq(productionRuntimeMaintenanceAttempts.projectId, binding.projectId),
      );
    if (permission || attempts.length)
      throw new DeploymentStoreError(
        409,
        "Maintenance must be settled before retirement.",
      );
    if (journal.retirement) {
      if (
        journal.retirement.requestId !== requestId ||
        Object.entries(identity).some(
          ([key, value]) =>
            journal.retirement![key as keyof Identity] !== value,
        )
      )
        throw new DeploymentStoreError(
          409,
          "Retirement request or runtime identity changed.",
        );
      return journal.retirement;
    }
    const retirement = ProductionPublicationRetirement.parse({
      ...identity,
      requestId,
      startedAt: new Date().toISOString(),
      pending: null,
      completed: [],
    });
    const next = validateProductionPublishingJournal(binding, {
      ...journal,
      retirement,
    });
    await tx
      .update(deployments)
      .set({ productionRuntimeJournal: next, updatedAt: new Date() })
      .where(eq(deployments.id, claim.deploymentId));
    return retirement;
  });
}
/** Persist before sending the exact remote Stop. A pending intent may only be inspected, never silently replayed. */
export async function beginRetirementStep(
  database: typeof db,
  claim: DeploymentClaim,
): Promise<ProductionPublicationRetirement> {
  return database.transaction(async (tx) => {
    const { binding, journal } = await lockProductionPublishingRuntime(
      tx,
      claim,
    );
    const retirement = journal.retirement;
    const step =
      retirement && PRODUCTION_RETIREMENT_STEPS[retirement.completed.length];
    if (!retirement || retirement.pending || retirement.completedAt || !step)
      throw new DeploymentStoreError(
        409,
        "Inspect the saved retirement before continuing.",
      );
    const next = validateProductionPublishingJournal(binding, {
      ...journal,
      retirement: { ...retirement, pending: { id: crypto.randomUUID(), step } },
    });
    await tx
      .update(deployments)
      .set({ productionRuntimeJournal: next, updatedAt: new Date() })
      .where(eq(deployments.id, claim.deploymentId));
    return next.retirement!;
  });
}
/** Only independently completed proof can release the publication; original startup evidence stays unchanged. */
export async function acknowledgeRetirementStep(
  database: typeof db,
  claim: DeploymentClaim,
  requestId: string,
  effectId: string,
): Promise<void> {
  await database.transaction(async (tx) => {
    const { binding, journal } = await lockProductionPublishingRuntime(
      tx,
      claim,
    );
    const retirement = journal.retirement;
    if (
      !retirement ||
      retirement.requestId !== requestId ||
      retirement.pending?.id !== effectId
    )
      throw new DeploymentStoreError(
        409,
        "Retirement proof no longer owns its intent.",
      );
    const now = new Date();
    const completed = [
      ...retirement.completed,
      { ...retirement.pending, verifiedAt: now.toISOString() },
    ];
    const finished = completed.length === PRODUCTION_RETIREMENT_STEPS.length;
    const next = validateProductionPublishingJournal(binding, {
      ...journal,
      retirement: {
        ...retirement,
        pending: null,
        completed,
        ...(finished ? { completedAt: now.toISOString() } : {}),
      },
    });
    await tx
      .update(deployments)
      .set({
        productionRuntimeJournal: next,
        updatedAt: now,
        ...(finished
          ? {
              status: "failed" as const,
              claimToken: null,
              leaseExpiresAt: null,
              completedAt: now,
            }
          : {}),
      })
      .where(eq(deployments.id, claim.deploymentId));
  });
}

/** A lost final reply can be checked with the same UUID without acquiring a new mutation lease. */
export async function readCompletedPublicationRetirement(
  database: typeof db,
  deploymentId: string,
  requestId: string,
): Promise<boolean> {
  return database.transaction(async (tx) => {
    await lockDatabaseQueues(tx, { wait: true });
    const [row] = await tx
      .select()
      .from(deployments)
      .where(eq(deployments.id, deploymentId));
    if (row?.status !== "failed") return false;
    const binding = ProductionPublishingBinding.parse(
      row.productionDatabaseBinding,
    );
    const { accessRevision, ...principal } = binding.principal;
    await accessContext.run({ principal }, () =>
      requireProductionProjectOwner(
        tx,
        binding.projectId,
        principal,
        accessRevision,
      ),
    );
    const journal = validateProductionPublishingJournal(
      binding,
      row.productionRuntimeJournal,
    );
    if (
      !journal.retirement?.completedAt ||
      journal.retirement.requestId !== requestId ||
      row.claimToken ||
      row.leaseExpiresAt
    )
      throw new DeploymentStoreError(
        409,
        "No completed retirement matches this request.",
      );
    return true;
  });
}
