/** Source failure can release an untouched Production reservation, never a partially configured runtime. */
import {
  ProductionPublishingBinding,
  ProductionPublishingJournal,
} from "@wrenly/db/production-publishing-contract";
import type { deployments } from "@wrenly/db/schema";
type Evidence = Pick<
  typeof deployments.$inferSelect,
  | "productionDatabaseBinding"
  | "productionRuntimeJournal"
  | "mutationIntent"
  | "remoteDeploymentUuid"
  | "errorCode"
  | "artifactImageId"
  | "registryDigest"
  | "gitCommitSha"
>;
/** The source error code alone is insufficient: every independent runtime/effect field must agree. */
export function permitsPreRuntimeReconciliation(
  value: Evidence,
  inspectInitialCreation = false,
): boolean {
  if (!value.productionDatabaseBinding && !value.productionRuntimeJournal)
    return true;
  const journal = ProductionPublishingJournal.safeParse(
    value.productionRuntimeJournal,
  );
  return Boolean(
    ProductionPublishingBinding.safeParse(value.productionDatabaseBinding)
      .success &&
    journal.success &&
    journal.data.pending === null &&
    journal.data.completed.length === 0 &&
    value.errorCode === "SOURCE_SYNC_FAILED" &&
    (!value.mutationIntent ||
      (inspectInitialCreation &&
        value.mutationIntent.kind === "create_repository")) &&
    !value.remoteDeploymentUuid &&
    !value.artifactImageId &&
    !value.registryDigest &&
    !value.gitCommitSha,
  );
}
