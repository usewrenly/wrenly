/** Shared admission settings reader; it performs no queue or runtime mutation. */
import { eq } from "drizzle-orm";
import { databaseCapacity, type db } from "@wrenly/db";
import { DatabaseCapacityLimits, DEFAULT_DATABASE_CAPACITY } from "@wrenly/db/database-capacity-contract";
/** Caller holds the queue lock when using these values to admit work. */
export async function readDatabaseCapacityLimits(
  database: Pick<typeof db, "select">,
): Promise<DatabaseCapacityLimits> {
  const [row] = await database
    .select()
    .from(databaseCapacity)
    .where(eq(databaseCapacity.id, 1));
  return DatabaseCapacityLimits.parse(row?.limits ?? DEFAULT_DATABASE_CAPACITY);
}
