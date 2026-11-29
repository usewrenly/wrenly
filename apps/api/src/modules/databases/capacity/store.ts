/** Settings and admission share the database queue locks, preventing quota races. */
import { createHash } from "node:crypto";
import { and, count, eq, inArray, isNull } from "drizzle-orm";
import {
  databaseCapacity,
  databaseCapacityAudit,
  instanceSetup,
  appDatabases,
  appDatabaseOperations,
  appDatabaseBackups,
  type db,
} from "@wrenly/db";
import {
  DatabaseCapacityChange,
  DatabaseCapacityLimits,
  DEFAULT_DATABASE_CAPACITY,
  type DatabaseCapacityStatus,
} from "@wrenly/db/database-capacity-contract";
import { assertActiveAccount } from "../../auth/access/access-policy";
import { accessContext } from "../../auth/access/access-context";
import { lockDatabaseQueues } from "../database-store";
import { AppDatabaseError } from "../database-contract";
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function requireOwner(tx: Transaction, actor: string): Promise<void> {
  const principal = accessContext.getStore()?.principal;
  if (!principal || principal.userId !== actor)
    throw new AppDatabaseError(403, "Sign in again to manage capacity.");
  await assertActiveAccount(tx, actor);
  const [setup] = await tx
    .select({ ownerId: instanceSetup.ownerId })
    .from(instanceSetup)
    .where(eq(instanceSetup.id, 1))
    .for("share");
  if (setup?.ownerId !== actor)
    throw new AppDatabaseError(
      403,
      "Only the instance owner can manage database capacity.",
    );
}
/** Usage contains no project names, application rows, credentials or backup paths. */
export async function readDatabaseCapacity(
  database: typeof db,
  actor: string,
): Promise<DatabaseCapacityStatus> {
  return database.transaction(async (tx) => {
    await lockDatabaseQueues(tx);
    await requireOwner(tx, actor);
    const [settings] = await tx
      .select()
      .from(databaseCapacity)
      .where(eq(databaseCapacity.id, 1));
    const [resources] = await tx
      .select({ value: count() })
      .from(appDatabases)
      .where(
        and(eq(appDatabases.provider, "local"), isNull(appDatabases.retiredAt)),
      );
    const [pending] = await tx
      .select({ value: count() })
      .from(appDatabaseOperations)
      .where(
        inArray(appDatabaseOperations.status, [
          "queued",
          "running",
          "interrupted",
        ]),
      );
    const [backups] = await tx
      .select({ value: count() })
      .from(appDatabaseBackups);
    return {
      revision: settings?.revision ?? null,
      limits: DatabaseCapacityLimits.parse(
        settings?.limits ?? DEFAULT_DATABASE_CAPACITY,
      ),
      usage: {
        resources: resources!.value,
        pending: pending!.value,
        backups: backups!.value,
      },
    };
  });
}
/** A repeated UUID returns the original decision, never a second settings write. */
export async function saveDatabaseCapacity(
  database: typeof db,
  actor: string,
  body: unknown,
): Promise<{ revision: string; limits: DatabaseCapacityLimits }> {
  const input = DatabaseCapacityChange.parse(body);
  const identity = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  return database.transaction(async (tx) => {
    await lockDatabaseQueues(tx);
    await requireOwner(tx, actor);
    const [old] = await tx
      .select()
      .from(databaseCapacityAudit)
      .where(eq(databaseCapacityAudit.requestId, input.requestId));
    if (old) {
      if (old.actorId !== actor || old.identity !== identity)
        throw new AppDatabaseError(
          409,
          "This request belongs to another settings change.",
        );
      return {
        revision: old.revision,
        limits: DatabaseCapacityLimits.parse(old.limits),
      };
    }
    const [current] = await tx
      .select()
      .from(databaseCapacity)
      .where(eq(databaseCapacity.id, 1))
      .for("update");
    if ((current?.revision ?? null) !== input.expectedRevision)
      throw new AppDatabaseError(
        409,
        "Capacity settings changed. Reload before saving.",
      );
    const revision = crypto.randomUUID();
    if (current)
      await tx
        .update(databaseCapacity)
        .set({ revision, limits: input.limits })
        .where(
          and(
            eq(databaseCapacity.id, 1),
            eq(databaseCapacity.revision, input.expectedRevision!),
          ),
        );
    else
      await tx
        .insert(databaseCapacity)
        .values({ id: 1, revision, limits: input.limits });
    await tx
      .insert(databaseCapacityAudit)
      .values({
        requestId: input.requestId,
        actorId: actor,
        identity,
        revision,
        limits: input.limits,
      });
    return { revision, limits: input.limits };
  });
}
