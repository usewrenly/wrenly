/** Only the interrupted session check can be reconciled; other unknown effects need separate review. */
import type { PreviewClaim } from "../../previews/persistence/preview-store";
import { previewRuntimeCleanupTarget } from "./runtime-policy";
export function canRecoverPreviewSessionCleanup(
  claim: PreviewClaim,
  journal: {
    cleanupEffect: { kind: string; id: string } | null;
    completedCleanupEffects: Array<{ kind: string; id: string }>;
    cleanupLeaseExpiresAt: Date | null;
    cleanupDeadlineAt: Date | null;
  },
  now = Date.now(),
): boolean {
  return (
    journal.cleanupEffect?.kind === "sessions" &&
    journal.cleanupEffect.id ===
      previewRuntimeCleanupTarget(claim, "sessions") &&
    Boolean(
      journal.cleanupDeadlineAt && journal.cleanupDeadlineAt.getTime() <= now,
    ) &&
    (!journal.cleanupLeaseExpiresAt ||
      journal.cleanupLeaseExpiresAt.getTime() <= now) &&
    journal.completedCleanupEffects.length === 2 &&
    (["application", "socket"] as const).every((kind, index) => {
      const receipt = journal.completedCleanupEffects[index];
      return (
        receipt?.kind === kind &&
        receipt.id === previewRuntimeCleanupTarget(claim, kind)
      );
    })
  );
}
