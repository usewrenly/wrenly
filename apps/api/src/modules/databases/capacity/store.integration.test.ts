/** Runs only against the named disposable capacity fixture, never an installation database. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "@wrenly/db/app-database-driver";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import { createRevisionDatabaseReview } from "../../conversations/database-workflow/revision-review";
import { resolve } from "node:path";
import * as schema from "@wrenly/db/schema";
import { accessContext } from "../../auth/access/access-context";
import { readDatabaseCapacity, saveDatabaseCapacity } from "./store";
const url = process.env.WRENLY_TEST_CAPACITY_URL;
if (
  url &&
  (new URL(url).hostname !== "127.0.0.1" ||
    new URL(url).pathname !== "/wrenly_feedback_test")
)
  throw new Error("Use the disposable capacity database");
const client = postgres(
  url ?? "postgresql://unused:unused@127.0.0.1:1/unused",
  { max: 2 },
);
const database = drizzle(client, { schema });
const check = url ? test : test.skip;
const principal = {
  userId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  revision: crypto.randomUUID(),
};
beforeAll(async () => {
  if (!url) return;
  await migrate(database, {
    migrationsFolder: resolve(
      import.meta.dir,
      "../../../../../../packages/db/migrations",
    ),
  });
  await database.insert(schema.user).values({
    id: principal.userId,
    name: "Owner",
    email: `${principal.userId}@example.test`,
    accessRevision: principal.revision,
  });
  await database.insert(schema.session).values({
    id: principal.sessionId,
    userId: principal.userId,
    token: crypto.randomUUID(),
    accessRevision: principal.revision,
    expiresAt: new Date(Date.now() + 600000),
  });
  await database
    .insert(schema.instanceSetup)
    .values({ id: 1, ownerId: principal.userId })
    .onConflictDoUpdate({
      target: schema.instanceSetup.id,
      set: { ownerId: principal.userId },
    });
  await database.delete(schema.databaseCapacityAudit);
  await database.delete(schema.databaseCapacity);
});
afterAll(async () => {
  await client.end();
});
check(
  "owner saves one audited capacity decision and exact replay survives later changes",
  async () => {
    await accessContext.run({ principal }, async () => {
      const before = await readDatabaseCapacity(database, principal.userId);
      expect(before.limits.resources).toBe(8);
      const input = {
        requestId: crypto.randomUUID(),
        expectedRevision: before.revision,
        limits: { resources: 12, pending: 4, backups: 20 },
      };
      const saved = await saveDatabaseCapacity(
        database,
        principal.userId,
        input,
      );
      expect(
        await saveDatabaseCapacity(database, principal.userId, input),
      ).toEqual(saved);
      await expect(
        saveDatabaseCapacity(database, principal.userId, {
          ...input,
          limits: { ...input.limits, resources: 13 },
        }),
      ).rejects.toThrow();
      await expect(
        saveDatabaseCapacity(database, principal.userId, {
          ...input,
          requestId: crypto.randomUUID(),
        }),
      ).rejects.toThrow();
      const current = await readDatabaseCapacity(database, principal.userId);
      expect(current.revision).toBe(saved.revision);
      expect(current.limits).toEqual(input.limits);
    });
  },
);
check(
  "capacity rejects a missing principal without reading private resource counts",
  async () => {
    await expect(
      readDatabaseCapacity(database, principal.userId),
    ).rejects.toThrow();
  },
);

check(
  "fresh chat review preserves blocked history and exact retry creates only one new turn",
  async () => {
    await accessContext.run({ principal }, async () => {
      const projectId = crypto.randomUUID(),
        resourceId = crypto.randomUUID(),
        buildId = crypto.randomUUID(),
        revision = crypto.randomUUID();
      await database
        .insert(schema.projects)
        .values({
          id: projectId,
          userId: principal.userId,
          name: "Review fixture",
        });
      const [conversation] = await database
        .insert(schema.conversations)
        .values({ projectId })
        .returning();
      if (!conversation) throw new Error("Missing fixture conversation");
      const files = [
        {
          path: "wrenly.app.json",
          content: JSON.stringify({
            version: 1,
            database: {
              engine: "postgresql",
              adapter: "drizzle-postgres",
              migrations: ["drizzle/0000_notes.sql"],
            },
          }),
        },
        {
          path: "drizzle/0000_notes.sql",
          content: "CREATE TABLE notes(id integer PRIMARY KEY);",
        },
        {
          path: "drizzle/meta/_journal.json",
          content: JSON.stringify({
            dialect: "postgresql",
            entries: [
              { idx: 0, tag: "0000_notes", when: 1, breakpoints: true },
            ],
          }),
        },
      ];
      await database
        .insert(schema.builds)
        .values({
          id: buildId,
          projectId,
          prompt: "Fixture",
          status: "success",
          stack: "nextjs",
          files,
        });
      await database
        .insert(schema.appDatabases)
        .values({
          id: resourceId,
          projectId,
          createdBy: principal.userId,
          environment: "development",
          provider: "local",
          revision,
          status: "ready",
          secrets: {
            version: 1,
            keyId: "fixture",
            nonce: "fixture",
            tag: "fixture",
            ciphertext: "fixture",
          },
        });
      const oldTurn = crypto.randomUUID(),
        oldWorkflow = crypto.randomUUID();
      await database
        .insert(schema.conversationTurns)
        .values({
          id: oldTurn,
          conversationId: conversation.id,
          actorId: principal.userId,
          idempotencyKey: crypto.randomUUID(),
          requestIdentity: "fixture",
          mode: "auto",
          prompt: "Old request",
          model: "fixture",
          provider: "fixture",
          status: "interrupted",
        });
      const [project] = await database
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, projectId));
      if (!project) throw new Error("Missing fixture project");
      await database
        .insert(schema.conversationDatabaseWorkflows)
        .values({
          id: oldWorkflow,
          projectId,
          turnId: oldTurn,
          accessRevision: project.accessRevision,
          prompt: "Old request",
          purpose: "Fixture",
          state: "blocked",
          error: "Original failure",
        });
      const input = {
        requestId: crypto.randomUUID(),
        resourceId,
        resourceRevision: revision,
        buildId,
      };
      await createRevisionDatabaseReview(
        database,
        projectId,
        principal.userId,
        input,
      );
      await createRevisionDatabaseReview(
        database,
        projectId,
        principal.userId,
        input,
      );
      const rows = await database
        .select()
        .from(schema.conversationDatabaseWorkflows)
        .where(eq(schema.conversationDatabaseWorkflows.projectId, projectId));
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === oldWorkflow)?.error).toBe(
        "Original failure",
      );
      expect(rows.find((row) => row.id === input.requestId)?.state).toBe(
        "review",
      );
    });
  },
);
