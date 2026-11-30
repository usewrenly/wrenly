import { attachmentExecutionContent, validateAttachmentExecution, attachmentAdmissionValidator } from "../../attachments/production-services";
import { saveDatabaseProposal } from "../database-workflow/store";
import { reconcileDatabaseWorkflows } from "../database-workflow/worker";
import { conversationDatabaseWorkflows } from "@wrenly/db";
/**
 * Connecting conversation workers to real server services.
 * Resolves the frozen provider, uses shared safe inference transport and separates answers from build actions.
 * Independently follows already-admitted build results; startup/shutdown are explicit.
 */
import { createCliInferenceFetch, createInferenceFetch } from "@wrenly/inference";
import { resolve } from "node:path";
import {
  resolveInferenceSelection,
  resolveExecutionProvider,
} from "../../models/selection/saved-providers";
import type { db } from "@wrenly/db";
import { eq } from "drizzle-orm";
import {
  conversations,
  conversationMessages,
  conversationTurns,
  conversationEvents,
  conversationActions,
  conversationQueue,
} from "../../../../../../packages/db/src/schema";
import {
  claimConversationTurn,
  renewConversationLease,
  interruptExpiredConversationTurn,
  completeConversationAnswer,
  failConversationTurn,
} from "../persistence/conversation-store";
import {
  admitConversationBuildAction,
  reconcileConversationBuild,
} from "./conversation-actions";
import { loadConversationContext } from "./conversation-context";
import {
  inferConversationDecision,
  ConversationModelError,
} from "./conversation-model";
import { runConversationWorker } from "./conversation-worker";
import { logger } from "../../../lib/logger";
import { getProvider } from "../../models/environment/providers";
import {
  readUserModelSettings,
  resolveEffectiveModelSettings,
} from "../../models/settings/model-settings-store";

const RECONCILE_INTERVAL_MS = 1000;

/** Fails clearly before serving conversation requests; never migrates operator data automatically. */
export async function verifyConversationSchema(
  database: typeof db,
): Promise<void> {
  try {
    await database
      .select({ id: conversations.id })
      .from(conversations)
      .limit(1);
    await database
      .select({
        id: conversationTurns.id,
        actorId: conversationTurns.actorId,
        databaseV1: conversationTurns.databaseV1,
        attachmentsV1: conversationTurns.attachmentsV1,
      })
      .from(conversationTurns)
      .limit(1);
    await database
      .select({
        id: conversationMessages.id,
        actorId: conversationMessages.actorId,
      })
      .from(conversationMessages)
      .limit(1);
    await database
      .select({ sequence: conversationEvents.sequence })
      .from(conversationEvents)
      .limit(1);
    await database
      .select({ id: conversationActions.id })
      .from(conversationActions)
      .limit(1);
    await database
      .select({ id: conversationDatabaseWorkflows.id })
      .from(conversationDatabaseWorkflows)
      .limit(1);
    await database
      .select({ id: conversationQueue.id })
      .from(conversationQueue)
      .limit(1);
    // PostgreSQL validates the enum literal even when no Plan turns exist.
    await database
      .select({ id: conversationTurns.id })
      .from(conversationTurns)
      .where(eq(conversationTurns.mode, "plan"))
      .limit(1);
  } catch {
    throw new Error(
      "Conversation persistence requires migrations through 0050. Check PostgreSQL and run bun run db:migrate from packages/db before starting the API.",
    );
  }
}

/** Starts bounded conversation inference and saved build reconciliation after explicit startup; caller must await stop on shutdown. */
export async function startProductionConversationWorker(
  database: typeof db,
  timeoutSeconds: number,
  databaseWorkflow?: { enabled: boolean; directory: string },
): Promise<{ done: Promise<void>; stop: () => Promise<void> }> {
  try {
    await verifyConversationSchema(database);
    const shutdown = new AbortController();
    const done = runConversationWorker(
      {
        claim: () => claimConversationTurn(database),
        renew: (claim) => renewConversationLease(database, claim),
        recover: async () =>
          (await reconcileConversationBuild(database)) ||
          (await interruptExpiredConversationTurn(database)),
        context: async (claim) => ({
          ...(await loadConversationContext(database, claim)),
          databaseWorkflowAvailable: databaseWorkflow?.enabled === true,
        }),
        infer: async (claim, context, signal) => {
          let provider;
          try {
            provider = await resolveExecutionProvider(
              database,
              claim.input.provider,
              resolve(process.env.WRENLY_DATA_DIR ?? ".local/wrenly"),
            );
          } catch {
            throw new ConversationModelError(
              "The selected provider is no longer configured. Select another provider and submit a new message.",
            );
          }
          const directory = databaseWorkflow?.directory ?? resolve(process.env.WRENLY_DATA_DIR ?? ".local/wrenly");
          const attachments = await attachmentExecutionContent(directory, claim.input.attachmentsV1);
          await validateAttachmentExecution(database, claim.input.provider, claim.input.model, attachments);
          let actorId: string | undefined;
          try {
            const [turnRow] = await database
              .select({ actorId: conversationTurns.actorId })
              .from(conversationTurns)
              .where(eq(conversationTurns.id, claim.turnId))
              .limit(1);
            actorId = turnRow?.actorId;
          } catch {
            /* Isolated worker test doubles may omit conversationTurns lookups. */
          }
          const modelSettings = resolveEffectiveModelSettings(
            await readUserModelSettings(directory, actorId),
          );
          const effectiveTimeoutMs =
            (modelSettings.timeoutSeconds ?? timeoutSeconds) * 1000;
          const turnSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(effectiveTimeoutMs),
          ]);
          return inferConversationDecision(
            {
              context,
              model: claim.input.model,
              mode: claim.input.mode,
              attachments,
              reasoningEffort: modelSettings.reasoningEffort,
              serviceTier: modelSettings.serviceTier,
              maxOutputTokens: modelSettings.maxOutputTokens,
            },
            provider,
            turnSignal,
            provider.protocol === "local-cli" && provider.cliTool
              ? createCliInferenceFetch({
                  tool: provider.cliTool,
                  timeoutMs: effectiveTimeoutMs,
                })
              : createInferenceFetch({
                  baseUrl: provider.baseUrl,
                  kind: provider.networkScope ?? provider.kind,
                  timeoutMs: effectiveTimeoutMs,
                }),
          );
        },
        complete: async (claim, decision) => {
          if (
            decision.type === "propose_database" ||
            (decision.type === "propose_build" &&
              claim.input.databaseV1 &&
              databaseWorkflow?.enabled)
          ) {
            if (!databaseWorkflow?.enabled)
              throw new ConversationModelError(
                "Managed database workflows are disabled. Enable app databases before requesting setup.",
              );
            await saveDatabaseProposal(database, claim, decision);
          } else if (decision.type === "propose_build")
            await admitConversationBuildAction(database, claim, decision, {
              resolveProvider: getProvider,
              validateAttachments: attachmentAdmissionValidator(databaseWorkflow?.directory ?? resolve(process.env.WRENLY_DATA_DIR ?? ".local/wrenly")),
              resolveSelection: (provider, model, transaction) =>
                resolveInferenceSelection(transaction, provider, model),
              defaultModel: claim.input.model,
            });
          else await completeConversationAnswer(database, claim, decision);
        },
        fail: (claim, status, message) =>
          failConversationTurn(database, claim, status, message),
      },
      shutdown.signal,
      timeoutSeconds * 1000,
    );
    let reconciliation: Promise<void> | undefined;
    const reconcile = (): void => {
      if (shutdown.signal.aborted || reconciliation) return;
      reconciliation = (async (): Promise<void> => {
        while (
          !shutdown.signal.aborted &&
          (await reconcileConversationBuild(database))
        ) {
          /* Existing jobs only. */
        }
        if (databaseWorkflow?.enabled && !shutdown.signal.aborted)
          await reconcileDatabaseWorkflows(database, {
            directory: databaseWorkflow.directory,
            build: {
              resolveProvider: getProvider,
              validateAttachments: attachmentAdmissionValidator(databaseWorkflow.directory),
              resolveSelection: (provider, model, transaction) =>
                resolveInferenceSelection(transaction, provider, model),
              defaultModel: "",
            },
          });
      })()
        .catch((error) => {
          logger.error("Conversation result polling failed", {
            errorName: error instanceof Error ? error.name : "UnknownError",
          });
        })
        .finally(() => {
          reconciliation = undefined;
        });
    };
    const timer = setInterval(reconcile, RECONCILE_INTERVAL_MS);
    return {
      done,
      stop: async () => {
        shutdown.abort();
        clearInterval(timer);
        await Promise.all([done, reconciliation]);
      },
    };
  } catch {
    throw new Error(
      "Conversation worker could not start. Check PostgreSQL and apply the checked-in migrations through 0050.",
    );
  }
}
