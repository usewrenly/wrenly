/** A fresh review adds an attributed, completed chat turn without replaying an old failed workflow. */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  appDatabases,
  builds,
  conversations,
  conversationTurns,
  conversationMessages,
  conversationDatabaseWorkflows as workflows,
  projects,
  type db,
} from "@wrenly/db";
import { requireProjectCapability } from "../../projects/access/project-access";
import { accessContext } from "../../auth/access/access-context";
import { AppDatabaseError } from "../../databases/database-contract";
import {
  lockDatabaseQueues,
  requireDatabaseProjectIdle,
} from "../../databases/database-store";
import { readDatabaseMigrationReview } from "../../databases/database-review-store";
import { RUNNING_WORKFLOW_STATES, MAX_WORKFLOWS_PER_PROJECT } from "./store";
const MAX_REVIEW_CONVERSATION_TURNS = 1000; // Match the bounded conversation history admission.
export const RevisionReviewInput = z
  .object({
    requestId: z.string().uuid(),
    resourceId: z.string().uuid(),
    resourceRevision: z.string().uuid(),
    buildId: z.string().uuid(),
  })
  .strict();
/** The next approval still independently checks the exact source/resource and creates a verified backup. */
export async function createRevisionDatabaseReview(
  database: typeof db,
  projectId: string,
  actor: string,
  body: unknown,
): Promise<void> {
  const input = RevisionReviewInput.parse(body);
  const identity = createHash("sha256")
    .update(JSON.stringify(["database-revision-review", projectId, input]))
    .digest("hex");
  // Replay observation precedes idle checks so a lost response remains recoverable after approval starts work.
  const observe = async (): Promise<boolean> =>
    database.transaction(async (tx) => {
      await lockDatabaseQueues(tx);
      await requireProjectCapability(tx, projectId, actor, "manage");
      const [saved] = await tx
        .select({ workflow: workflows, turn: conversationTurns })
        .from(workflows)
        .innerJoin(
          conversationTurns,
          eq(conversationTurns.id, workflows.turnId),
        )
        .where(eq(workflows.id, input.requestId));
      if (!saved) return false;
      if (
        saved.workflow.projectId !== projectId ||
        saved.turn.actorId !== actor ||
        saved.turn.requestIdentity !== identity
      )
        throw new AppDatabaseError(
          409,
          "This request identifies another database review.",
        );
      return true;
    });
  if (await observe()) return;
  const review = await readDatabaseMigrationReview(
    database,
    projectId,
    actor,
    input.resourceId,
    input.buildId,
  );
  if (review.revision !== input.resourceRevision)
    throw new AppDatabaseError(
      409,
      "The database changed. Reload before reviewing.",
    );
  await database.transaction(async (tx) => {
    await lockDatabaseQueues(tx);
    await requireProjectCapability(tx, projectId, actor, "manage");
    const principal = accessContext.getStore()?.principal;
    if (!principal || principal.userId !== actor)
      throw new AppDatabaseError(
        403,
        "Sign in again before reviewing database changes.",
      );
    const [old] = await tx
      .select()
      .from(workflows)
      .where(eq(workflows.id, input.requestId));
    if (old) {
      const [turn] = await tx
        .select()
        .from(conversationTurns)
        .where(eq(conversationTurns.id, old.turnId));
      if (
        old.projectId !== projectId ||
        turn?.actorId !== actor ||
        turn.requestIdentity !== identity
      )
        throw new AppDatabaseError(
          409,
          "This request identifies another review.",
        );
      return;
    }
    await requireDatabaseProjectIdle(tx, projectId);
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId));
    const [resource] = await tx
      .select()
      .from(appDatabases)
      .where(
        and(
          eq(appDatabases.id, input.resourceId),
          eq(appDatabases.projectId, projectId),
        ),
      );
    const [build] = await tx
      .select()
      .from(builds)
      .where(
        and(
          eq(builds.id, input.buildId),
          eq(builds.projectId, projectId),
          eq(builds.status, "success"),
        ),
      );
    if (
      !project ||
      !resource ||
      resource.retiredAt ||
      resource.provider !== "local" ||
      resource.environment !== "development" ||
      resource.status !== "ready" ||
      resource.revision !== input.resourceRevision ||
      !build
    )
      throw new AppDatabaseError(
        409,
        "Choose the current ready Development database and a successful revision.",
      );
    const rows = await tx
      .select({
        state: workflows.state,
        buildId: workflows.buildId,
        resourceId: workflows.resourceId,
        resourceRevision: workflows.resourceRevision,
      })
      .from(workflows)
      .where(eq(workflows.projectId, projectId))
      .limit(MAX_WORKFLOWS_PER_PROJECT);
    if (
      rows.length >= MAX_WORKFLOWS_PER_PROJECT ||
      rows.some((row) =>
        [...RUNNING_WORKFLOW_STATES, "review"].includes(
          row.state as (typeof RUNNING_WORKFLOW_STATES)[number],
        ),
      )
    )
      throw new AppDatabaseError(
        409,
        "Finish the current database workflow before starting another review.",
      );
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(eq(conversations.projectId, projectId))
      .for("update");
    if (!conversation || conversation.turnCount >= MAX_REVIEW_CONVERSATION_TURNS)
      throw new AppDatabaseError(
        409,
        "Conversation history cannot accept another review.",
      );
    const turnId = crypto.randomUUID();
    const prompt = `Review database changes for revision ${input.buildId.slice(0, 8)}.`;
    await tx
      .insert(conversationTurns)
      .values({
        id: turnId,
        conversationId: conversation.id,
        actorId: actor,
        idempotencyKey: input.requestId,
        requestIdentity: identity,
        mode: "auto",
        prompt,
        baseBuildId: input.buildId,
        model: build.model ?? "database-review",
        provider: "database-review",
        status: "completed",
        completedAt: new Date(),
      });
    await tx
      .insert(conversationMessages)
      .values({
        conversationId: conversation.id,
        turnId,
        actorId: actor,
        sequence: conversation.nextMessageSequence,
        role: "user",
        kind: "message",
        content: prompt,
      });
    await tx
      .insert(workflows)
      .values({
        id: input.requestId,
        turnId,
        projectId,
        accessRevision: project.accessRevision,
        prompt: "",
        purpose:
          "Review this saved revision’s migration files. Approval creates a verified backup, rehearses the changes and then applies this exact review. Earlier failed workflows stay in history.",
        state: "review",
        resourceId: resource.id,
        resourceRevision: resource.revision,
        buildId: build.id,
        review,
      });
    await tx
      .update(conversations)
      .set({
        nextMessageSequence: conversation.nextMessageSequence + 1,
        turnCount: conversation.turnCount + 1,
      })
      .where(eq(conversations.id, conversation.id));
  });
}
