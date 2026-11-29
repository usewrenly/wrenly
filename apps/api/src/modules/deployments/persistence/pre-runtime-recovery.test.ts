import { expect, test } from "bun:test";
import { permitsPreRuntimeReconciliation } from "./pre-runtime-recovery";
test("Production source recovery rejects incomplete evidence and every possible runtime effect", () => {
  const base: Parameters<typeof permitsPreRuntimeReconciliation>[0] = {
    productionDatabaseBinding: {
      version: 1,
      deploymentId: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      buildId: crypto.randomUUID(),
      resourceId: crypto.randomUUID(),
      resourceRevision: crypto.randomUUID(),
      sourceSha256: "a".repeat(64),
      schemaDigest: "b".repeat(64),
      migrationDigest: "c".repeat(64),
      connectionId: crypto.randomUUID(),
      clusterId: "123",
      hostConnectionId: crypto.randomUUID(),
      dockerId: "fixture-daemon",
      serverId: "fixture-server",
      principal: {
        userId: "owner",
        sessionId: "session",
        revision: crypto.randomUUID(),
        accessRevision: crypto.randomUUID(),
      },
    },
    productionRuntimeJournal: { version: 1, pending: null, completed: [] },
    mutationIntent: null,
    remoteDeploymentUuid: null,
    errorCode: "SOURCE_SYNC_FAILED",
    artifactImageId: null,
    registryDigest: null,
    gitCommitSha: null,
  };
  expect(permitsPreRuntimeReconciliation(base)).toBe(true);
  for (const field of [
    "remoteDeploymentUuid",
    "artifactImageId",
    "registryDigest",
    "gitCommitSha",
  ] as const)
    expect(
      permitsPreRuntimeReconciliation({ ...base, [field]: "present" }),
    ).toBe(false);
  expect(
    permitsPreRuntimeReconciliation({
      ...base,
      productionRuntimeJournal: null,
    }),
  ).toBe(false);
  expect(
    permitsPreRuntimeReconciliation({
      ...base,
      errorCode: "READINESS_UNCONFIRMED",
    }),
  ).toBe(false);
});
