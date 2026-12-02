/** Non-secret publishing snapshots and remote-effect receipts. Runtime credentials never enter this contract. */
import { z } from "zod";
import { ProductionOperationPrincipal } from "./production-cluster/resource-contract";
import { ProductionRuntimeHostIdentity } from "./production-host-contract";
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const DockerId = Hash;
const ImageId = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const RemoteId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/);
/** Admission freezes this after proving source, applied schema and host placement under the shared locks. */
export const ProductionPublishingBinding = z
  .object({
    version: z.literal(1),
    deploymentId: z.uuid(),
    projectId: z.uuid(),
    buildId: z.uuid(),
    sourceSha256: Hash,
    resourceId: z.uuid(),
    resourceRevision: z.uuid(),
    schemaDigest: Hash,
    migrationDigest: Hash,
    connectionId: z.uuid(),
    clusterId: z.string().regex(/^[0-9]{1,20}$/),
    hostConnectionId: z.uuid(),
    dockerId: ProductionRuntimeHostIdentity.shape.dockerId,
    serverId: RemoteId,
    principal: ProductionOperationPrincipal,
  })
  .strict();
export type ProductionPublishingBinding = z.infer<
  typeof ProductionPublishingBinding
>;
export const PRODUCTION_PUBLISHING_STEPS = [
  "http-volume",
  "database-volume",
  "broker-network",
  "broker-start",
  "service-create",
  "service-start",
  "application-start",
  "route-verify",
] as const;
export const ProductionPublishingStep = z.enum(PRODUCTION_PUBLISHING_STEPS);
export const ProductionPublishingEffect = z
  .object({
    id: z.uuid(),
    step: ProductionPublishingStep,
    claimToken: z.uuid(),
    startedAt: z.iso.datetime(),
  })
  .strict();
// Bound retained absence proofs so repeated recovery cannot grow the journal indefinitely.
export const MAX_ABSENT_SERVICE_RECOVERIES = 8;
export const SERVICE_CREATION_INDEX =
  PRODUCTION_PUBLISHING_STEPS.indexOf("service-create");
const Fact = z.discriminatedUnion("step", [
  z
    .object({
      step: z.literal("http-volume"),
      name: z.string().max(128),
      createdAt: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      step: z.literal("database-volume"),
      name: z.string().max(128),
      createdAt: z.string().min(1).max(64),
    })
    .strict(),
  z.object({ step: z.literal("broker-network"), networkId: DockerId }).strict(),
  z
    .object({
      step: z.literal("broker-start"),
      containerId: DockerId,
      imageId: ImageId,
      networkId: DockerId,
      volumeName: z.string().max(128),
    })
    .strict(),
  z
    .object({
      step: z.literal("service-create"),
      serviceId: RemoteId,
      compositionSha256: Hash,
      appImageId: ImageId,
      appRegistryDigest: ImageId,
      ingressRegistryDigest: ImageId,
    })
    .strict(),
  z.object({ step: z.literal("service-start"), serviceId: RemoteId }).strict(),
  z
    .object({
      step: z.literal("application-start"),
      containerId: DockerId,
      imageId: ImageId,
    })
    .strict(),
  z
    .object({
      step: z.literal("route-verify"),
      url: z.url().max(2048),
      sourceSha256: Hash,
    })
    .strict(),
]);
export const ProductionPublishingReceipt = z
  .object({
    effect: ProductionPublishingEffect,
    fact: Fact,
    completedAt: z.iso.datetime(),
  })
  .strict();
export const MAX_STARTUP_RECOVERIES = 8;
export const APPLICATION_START_INDEX =
  PRODUCTION_PUBLISHING_STEPS.indexOf("application-start");
/** Retirement is separate evidence: it never acknowledges or overwrites the failed startup. */
export const PRODUCTION_RETIREMENT_STEPS = [
  "service-stop",
  "broker-stop",
  "verify-stopped",
  "sessions-idle",
] as const;
export const ProductionPublicationRetirement = z
  .object({
    requestId: z.uuid(),
    startedAt: z.iso.datetime(),
    applicationId: DockerId,
    ingressId: DockerId,
    serviceId: RemoteId,
    pending: z
      .object({ id: z.uuid(), step: z.enum(PRODUCTION_RETIREMENT_STEPS) })
      .strict()
      .nullable(),
    completed: z
      .array(
        z
          .object({
            id: z.uuid(),
            step: z.enum(PRODUCTION_RETIREMENT_STEPS),
            verifiedAt: z.iso.datetime(),
          })
          .strict(),
      )
      .max(PRODUCTION_RETIREMENT_STEPS.length),
    completedAt: z.iso.datetime().optional(),
  })
  .strict();
export type ProductionPublicationRetirement = z.infer<
  typeof ProductionPublicationRetirement
>;
export const ProductionPublishingJournal = z
  .object({
    version: z.literal(1),
    pending: ProductionPublishingEffect.nullable(),
    retirement: ProductionPublicationRetirement.optional(),
    startupRecoveries: z
      .array(
        z
          .object({
            effect: ProductionPublishingEffect,
            recoveredAt: z.iso.datetime(),
            containerId: DockerId,
            imageId: ImageId,
          })
          .strict(),
      )
      .max(MAX_STARTUP_RECOVERIES)
      .optional(),
    absentServiceRecoveries: z
      .array(
        z
          .object({
            effect: ProductionPublishingEffect,
            recoveredAt: z.iso.datetime(),
            previousProjectUuid: RemoteId,
            projectUuid: RemoteId,
          })
          .strict(),
      )
      .max(MAX_ABSENT_SERVICE_RECOVERIES)
      .optional(),
    completed: z
      .array(ProductionPublishingReceipt)
      .max(PRODUCTION_PUBLISHING_STEPS.length),
  })
  .strict();
export type ProductionPublishingJournal = z.infer<
  typeof ProductionPublishingJournal
>;
/** Checks persisted order and resource relationships before execution or acknowledging another effect. */
export function validateProductionPublishingJournal(
  binding_: unknown,
  journal_: unknown,
): ProductionPublishingJournal {
  const binding = ProductionPublishingBinding.parse(binding_),
    journal = ProductionPublishingJournal.parse(journal_);
  const ids = new Set<string>();
  if (journal.retirement) {
    const retirement = journal.retirement;
    const service = journal.completed[SERVICE_CREATION_INDEX]?.fact;
    const isUnreadyApplicationStart =
      journal.completed.length === APPLICATION_START_INDEX &&
      journal.pending?.step === "application-start";
    const isUnconfirmedRouteVerify =
      journal.completed.length === APPLICATION_START_INDEX + 1 &&
      journal.pending?.step === "route-verify";
    if (
      (!isUnreadyApplicationStart && !isUnconfirmedRouteVerify) ||
      service?.step !== "service-create" ||
      service.serviceId !== retirement.serviceId
    )
      throw new Error("Retirement requires the original never-ready startup.");
    for (let index = 0; index < retirement.completed.length; index++) {
      const proof = retirement.completed[index]!;
      if (
        proof.step !== PRODUCTION_RETIREMENT_STEPS[index] ||
        ids.has(proof.id) ||
        Date.parse(proof.verifiedAt) <
          Date.parse(
            index === 0
              ? retirement.startedAt
              : retirement.completed[index - 1]!.verifiedAt,
          )
      )
        throw new Error("Invalid retirement proof order.");
      ids.add(proof.id);
    }
    if (
      (retirement.pending &&
        (retirement.pending.step !==
          PRODUCTION_RETIREMENT_STEPS[retirement.completed.length] ||
          ids.has(retirement.pending.id))) ||
      (retirement.completedAt &&
        (retirement.pending ||
          retirement.completed.length !== PRODUCTION_RETIREMENT_STEPS.length ||
          Date.parse(retirement.completedAt) <
            Date.parse(retirement.completed.at(-1)!.verifiedAt)))
    )
      throw new Error("Retirement is not independently complete.");
    if (retirement.pending) ids.add(retirement.pending.id);
  }
  for (const recovery of journal.startupRecoveries ?? []) {
    if (
      recovery.effect.step !== "application-start" ||
      ids.has(recovery.effect.id) ||
      Date.parse(recovery.recoveredAt) <
        Date.parse(recovery.effect.startedAt) ||
      (journal.completed[4]?.fact.step === "service-create" &&
        journal.completed[4].fact.appImageId !== recovery.imageId)
    )
      throw new Error("Invalid application startup recovery history.");
    ids.add(recovery.effect.id);
  }
  for (const recovery of journal.absentServiceRecoveries ?? []) {
    if (
      recovery.effect.step !== "service-create" ||
      ids.has(recovery.effect.id) ||
      Date.parse(recovery.recoveredAt) < Date.parse(recovery.effect.startedAt)
    )
      throw new Error("Invalid absent service recovery history.");
    ids.add(recovery.effect.id);
  }
  for (let index = 0; index < journal.completed.length; index++) {
    const receipt = journal.completed[index]!;
    if (
      receipt.effect.step !== PRODUCTION_PUBLISHING_STEPS[index] ||
      receipt.fact.step !== receipt.effect.step ||
      ids.has(receipt.effect.id) ||
      Date.parse(receipt.completedAt) < Date.parse(receipt.effect.startedAt)
    )
      throw new Error("Production publishing effect order changed.");
    ids.add(receipt.effect.id);
    const fact = receipt.fact;
    if (
      (fact.step === "http-volume" &&
        fact.name !== `wrenly-deployment-http-${binding.deploymentId}`) ||
      (fact.step === "database-volume" &&
        fact.name !== `wrenly-deployment-db-${binding.deploymentId}`)
    )
      throw new Error("Production publishing volume changed.");
    if (fact.step === "broker-start") {
      const network = journal.completed[2]?.fact;
      if (
        network?.step !== "broker-network" ||
        fact.networkId !== network.networkId ||
        fact.volumeName !== `wrenly-deployment-db-${binding.deploymentId}`
      )
        throw new Error("Production broker acknowledgement changed.");
    }
    if (fact.step === "service-start") {
      const service = journal.completed[4]?.fact;
      if (
        service?.step !== "service-create" ||
        fact.serviceId !== service.serviceId
      )
        throw new Error("Production service acknowledgement changed.");
    }
    if (fact.step === "application-start") {
      const service = journal.completed[4]?.fact;
      if (
        service?.step !== "service-create" ||
        fact.imageId !== service.appImageId
      )
        throw new Error("Production application acknowledgement changed.");
    }
    if (fact.step === "route-verify") {
      const url = new URL(fact.url);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        fact.sourceSha256 !== binding.sourceSha256
      )
        throw new Error("Production route acknowledgement changed.");
    }
  }
  if (
    journal.pending &&
    (journal.pending.step !==
      PRODUCTION_PUBLISHING_STEPS[journal.completed.length] ||
      ids.has(journal.pending.id))
  )
    throw new Error("Production publishing pending effect changed.");
  return journal;
}
/** Creates only local intent; the caller persists it before performing the separately owned remote effect. */
export function beginProductionPublishingEffect(
  binding: unknown,
  journal_: unknown,
  claimToken: string,
  now: Date,
): ProductionPublishingJournal {
  z.uuid().parse(claimToken);
  const journal = validateProductionPublishingJournal(binding, journal_);
  const step = PRODUCTION_PUBLISHING_STEPS[journal.completed.length];
  if (journal.retirement || journal.pending || !step)
    throw new Error(
      "Production publishing requires reconciliation or is already complete.",
    );
  return {
    ...journal,
    pending: {
      id: crypto.randomUUID(),
      step,
      claimToken,
      startedAt: now.toISOString(),
    },
  };
}
/** Acknowledges exactly one saved intent; lost/stale replies cannot clear or replace another effect. */
export function acknowledgeProductionPublishingEffect(
  binding: unknown,
  journal_: unknown,
  raw: unknown,
  claimToken: string,
): ProductionPublishingJournal {
  const journal = validateProductionPublishingJournal(binding, journal_),
    receipt = ProductionPublishingReceipt.parse(raw);
  if (
    !journal.pending ||
    journal.pending.claimToken !== claimToken ||
    JSON.stringify(receipt.effect) !== JSON.stringify(journal.pending)
  )
    throw new Error(
      "Production publishing acknowledgement no longer owns its intent.",
    );
  return validateProductionPublishingJournal(binding, {
    ...journal,
    pending: null,
    completed: [...journal.completed, receipt],
  });
}
