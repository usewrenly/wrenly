/** Local explicit recovery of one expired preview cleanup; never restarts the preview or database. */
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { previews, withRecoveryDatabase } from "@wrenly/db";
import { acquirePreviewExecutorLock } from "../../previews/execution/preview-executor-lock";
import { recoverPreviewSessionCleanup } from "./recover-cleanup";
import { logger } from "../../../lib/logger";
import { resolve } from "node:path";

if (import.meta.main) {
  let lock: Awaited<ReturnType<typeof acquirePreviewExecutorLock>> | undefined;
  try {
    const [id, confirmation, ...extra] = Bun.argv.slice(2);
    if (
      !z.string().uuid().safeParse(id).success ||
      confirmation !== "--confirm-clients-stopped" ||
      extra.length
    )
      throw new Error(
        "Usage: reconcile-preview-cleanup PREVIEW_UUID --confirm-clients-stopped. Stop the instance runtime first.",
      );
    await withRecoveryDatabase(async (db) => {
      const [saved] = await db
        .select()
        .from(previews)
        .where(and(eq(previews.id, id!), isNull(previews.cleanupCompletedAt)));
      if (!saved?.claimToken)
        throw new Error("No original unfinished preview claim was found");
      const claim = {
        previewId: saved.id,
        projectId: saved.projectId,
        buildId: saved.buildId,
        token: saved.claimToken,
      };
      lock = await acquirePreviewExecutorLock(claim);
      await recoverPreviewSessionCleanup(
        db,
        claim,
        resolve(process.env.WRENLY_DATA_DIR || ".local/wrenly"),
        lock.assertHeld,
      );
      logger.info("Preview cleanup verified", { previewId: id });
    });
  } catch (error) {
    logger.error("Preview cleanup recovery remains blocked", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    process.exitCode = 1;
  } finally {
    await lock?.release();
  }
}
