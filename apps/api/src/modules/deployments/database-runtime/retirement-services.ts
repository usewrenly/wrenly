/** Fixed retirement adapters stop only independently identified resources; no app password or SQL mutation is delivered. */
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  appDatabases,
  productionDatabaseConnections,
  type db,
} from "@wrenly/db";
import {
  ProductionRuntimeApplicationReply,
  ProductionRuntimeServiceAbsenceReply,
  ProductionRuntimeBrokerInspectionReply,
  ProductionRuntimeHostRequest,
} from "@wrenly/db/production-host-contract";
import { parseProductionResourceBinding } from "@wrenly/db/production-resource-binding";
import { assertProductionRuntimeIdle } from "@wrenly/db/production-project-provisioning";
import { validateProductionProjectCredentials } from "@wrenly/db/production-project-credentials";
import {
  discoverDatabaseRuntimeService,
  resolveDatabaseRuntimeComposition,
  readDatabaseRuntimeServiceRoute,
} from "@wrenly/deploy";
import type { ApiEnvironment } from "../../../config/api-environment";
import type { PublicationRetirementServices } from "../recovery/retire-failed-production-publication";
import { loadProductionPublishingRuntime } from "./store";
import { loadProductionInspectionHostCredentials } from "./secrets";
import { productionStartInspectionConfiguration } from "./inspection-configuration";
import { executeRuntimeHostRequest } from "../../databases/production-targets/deployment-hosts/transport";
import {
  decryptDatabaseSecret,
  loadDatabaseKey,
} from "../../databases/database-secrets";
import { openProductionConnection } from "../../databases/production-targets/instance/credentials";
import { readControlIdentity } from "../../databases/production-targets/setup/verification-worker";
import { withPinnedProductionManagement } from "../../databases/production-targets/management-connection";
/** Recheck the exact provider service and Docker identities before every independent retirement action. */
export function createPublicationRetirementServices(
  database: typeof db,
  environment: ApiEnvironment,
): PublicationRetirementServices {
  const inspect = async (
    claim: Parameters<PublicationRetirementServices["identify"]>[0],
    signal: AbortSignal,
    assertHeld: () => Promise<void>,
  ) => {
    await assertHeld();
    const saved = await loadProductionPublishingRuntime(database, claim);
    const runtime = await productionStartInspectionConfiguration(
      database,
      environment,
      claim,
    );
    const host = await loadProductionInspectionHostCredentials({
      database,
      claim,
      directory: environment.WRENLY_DATA_DIR,
    });
    const b = saved.binding;
    const service = saved.journal.completed[4]?.fact;
    const broker = saved.journal.completed[3]?.fact;
    const pending = saved.journal.pending;
    if (
      !pending ||
      !((pending.step === "application-start" &&
        saved.journal.completed.length === 6) ||
        (pending.step === "route-verify" &&
          saved.journal.completed.length === 7)) ||
      service?.step !== "service-create" ||
      broker?.step !== "broker-start"
    )
      throw new Error("Only a never-ready startup can be retired.");
    const composition = resolveDatabaseRuntimeComposition(
      {
        deploymentId: b.deploymentId,
        projectId: b.projectId,
        resourceId: b.resourceId,
        appImage: runtime.images.appImage,
        ingressImage: runtime.images.ingressImage,
        framework: runtime.images.framework,
      },
      service.compositionSha256,
    );
    const serviceId = await discoverDatabaseRuntimeService(
      runtime.client,
      composition,
      runtime.placement,
      signal,
    );
    if (
      serviceId !== service.serviceId ||
      service.appImageId !== runtime.images.appImageId ||
      service.appRegistryDigest !== runtime.images.appImage.split("@")[1] ||
      service.ingressRegistryDigest !==
        runtime.images.ingressImage.split("@")[1]
    )
      throw new Error("Original service identity changed.");
    const base = {
      version: 1,
      nonce: saved.journal.retirement?.pending?.id ?? pending.id,
      expectedDockerId: b.dockerId,
      deploymentId: b.deploymentId,
      projectId: b.projectId,
      resourceId: b.resourceId,
      claimToken: pending.claimToken,
      confirmDurableIntent: true,
    };
    const send = async (request: unknown): Promise<unknown> => {
      await assertHeld();
      const reply = await executeRuntimeHostRequest({
        ...host,
        signal,
        request: ProductionRuntimeHostRequest.parse(request),
      });
      await assertHeld();
      return reply;
    };
    const retirement = saved.journal.retirement;
    if (retirement) {
      const absence = ProductionRuntimeServiceAbsenceReply.parse(
        await send({
          ...base,
          action: "inspect-retirement-service-absence",
          applicationId: retirement.applicationId,
          ingressId: retirement.ingressId,
          serviceId: retirement.serviceId,
        }),
      );
      if (
        absence.nonce !== base.nonce ||
        absence.dockerId !== b.dockerId ||
        absence.applicationId !== retirement.applicationId ||
        absence.ingressId !== retirement.ingressId
      )
        throw new Error("Service absence identity changed.");
      if (absence.absent)
        return {
          saved,
          runtime,
          service,
          broker,
          base,
          send,
          app: { containerId: retirement.applicationId, running: false },
          ingress: { containerId: retirement.ingressId, running: false },
        };
    }
    const app = ProductionRuntimeApplicationReply.parse(
      await send({
        ...base,
        action: "find-runtime-application",
        imageId: runtime.images.appImageId,
      }),
    );
    const expectedRoute = await readDatabaseRuntimeServiceRoute(
      runtime.client,
      service.serviceId,
      composition,
      signal,
    );
    await assertHeld();
    const ingress = ProductionRuntimeApplicationReply.parse(
      await send({
        ...base,
        action: "find-runtime-ingress",
        imageId: runtime.ingressImageId,
        ...(expectedRoute ? { expectedRoute } : {}),
      }),
    );
    for (const [reply, image] of [
      [app, runtime.images.appImageId],
      [ingress, runtime.ingressImageId],
    ] as const)
      if (
        reply.nonce !== base.nonce ||
        reply.dockerId !== b.dockerId ||
        reply.imageId !== image
      )
        throw new Error("Runtime discovery identity changed.");
    // Retirement never adopts an already-running application whose handoff might have succeeded.
    if (app.running)
      throw new Error(
        "Application is running; inspect its startup instead of retiring it.",
      );
    return { saved, runtime, service, broker, base, send, app, ingress };
  };
  return {
    identify: async (claim, signal, assertHeld) => {
      const value = await inspect(claim, signal, assertHeld);
      return {
        applicationId: value.app.containerId,
        ingressId: value.ingress.containerId,
        serviceId: value.service.serviceId,
      };
    },
    prove: async ({ claim, retirement, signal, assertHeld, inspectOnly }) => {
      const value = await inspect(claim, signal, assertHeld);
      if (
        value.app.containerId !== retirement.applicationId ||
        value.ingress.containerId !== retirement.ingressId ||
        value.service.serviceId !== retirement.serviceId
      )
        throw new Error("Retirement runtime identities changed.");
      const step = retirement.pending?.step;
      if (step === "service-stop" && !inspectOnly) {
        await assertHeld();
        await value.runtime.client.request(
          "POST",
          `/api/v1/services/${retirement.serviceId}/stop`,
          undefined,
          signal,
        );
        await assertHeld();
      }
      const verifyStopped = async (): Promise<void> => {
        const current = await inspect(claim, signal, assertHeld);
        if (
          current.app.containerId !== retirement.applicationId ||
          current.ingress.containerId !== retirement.ingressId ||
          current.app.running ||
          current.ingress.running
        )
          throw new Error(
            "Original service Stop is not independently verified.",
          );
      };
      const inspectBroker = async (stop: boolean): Promise<void> => {
        const reply = ProductionRuntimeBrokerInspectionReply.parse(
          await value.send({
            ...value.base,
            action: stop ? "stop-runtime-broker" : "inspect-runtime-broker",
            containerId: value.broker.containerId,
            imageId: value.broker.imageId,
            networkId: value.broker.networkId,
            upstream: value.runtime.upstream,
          }),
        );
        if (
          reply.nonce !== value.base.nonce ||
          reply.dockerId !== value.saved.binding.dockerId ||
          reply.containerId !== value.broker.containerId ||
          reply.imageId !== value.broker.imageId ||
          reply.networkId !== value.broker.networkId ||
          reply.volumeName !== value.broker.volumeName ||
          reply.running
        )
          throw new Error("Original broker Stop is not verified.");
      };
      if (step === "service-stop") {
        await verifyStopped();
        return;
      }
      if (step === "broker-stop") {
        await verifyStopped();
        await inspectBroker(!inspectOnly);
        return;
      }
      if (step !== "verify-stopped" && step !== "sessions-idle")
        throw new Error("Unknown retirement step.");
      await verifyStopped();
      await inspectBroker(false);
      if (step === "sessions-idle") {
        await assertHeld();
        const b = value.saved.binding;
        const [resource] = await database
          .select()
          .from(appDatabases)
          .where(eq(appDatabases.id, b.resourceId));
        const [server] = await database
          .select()
          .from(productionDatabaseConnections)
          .where(eq(productionDatabaseConnections.id, b.connectionId));
        if (
          !resource ||
          !server ||
          server.status !== "verified" ||
          server.verified?.clusterId !== b.clusterId ||
          !server.pinnedAddresses?.length
        )
          throw new Error("Production server changed.");
        const binding = parseProductionResourceBinding(
          resource.id,
          resource.providerIdentity,
        );
        if (
          binding.connectionId !== b.connectionId ||
          binding.clusterId !== b.clusterId
        )
          throw new Error("Production resource binding changed.");
        const credentials = validateProductionProjectCredentials(
          resource.id,
          JSON.parse(
            decryptDatabaseSecret(
              resource.secrets,
              await loadDatabaseKey(
                join(environment.WRENLY_DATA_DIR, "database-keys"),
                true,
              ),
              `${resource.id}:production`,
            ),
          ),
        );
        const management = openProductionConnection(
          server.secret,
          server,
          await loadDatabaseKey(
            join(environment.WRENLY_DATA_DIR, "production-instance-keys"),
            true,
          ),
        );
        const identity = {
          appClusterId: b.clusterId,
          controlClusterId: await readControlIdentity(database),
        };
        await withPinnedProductionManagement({
          credential: management.credential,
          certificateAuthority: management.certificateAuthority,
          controlDatabaseUrl: environment.WRENLY_DATABASE_URL,
          signal,
          target: { target: server.target, addresses: server.pinnedAddresses },
          run: (client) =>
            assertProductionRuntimeIdle(
              client,
              identity,
              resource.id,
              credentials,
            ),
        });
        await assertHeld();
      }
    },
  };
}
