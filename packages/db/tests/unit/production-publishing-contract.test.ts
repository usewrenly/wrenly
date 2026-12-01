import { expect, test } from "bun:test";
import {
  beginProductionPublishingEffect,
  acknowledgeProductionPublishingEffect,
  validateProductionPublishingJournal,
  type ProductionPublishingBinding,
  type ProductionPublishingJournal,
} from "../../src/application-databases/production-publishing-contract";
function binding(): ProductionPublishingBinding {
  return {
    version: 1,
    deploymentId: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    buildId: crypto.randomUUID(),
    sourceSha256: "a".repeat(64),
    resourceId: crypto.randomUUID(),
    resourceRevision: crypto.randomUUID(),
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
  };
}
const image = `sha256:${"d".repeat(64)}`;
test("Production publishing advances only after exact ordered acknowledgements", () => {
  const saved = binding(),
    token = crypto.randomUUID(),
    now = new Date();
  let journal: ProductionPublishingJournal = {
    version: 1,
    pending: null,
    completed: [],
  };
  const facts = [
    {
      step: "http-volume",
      name: `wrenly-deployment-http-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    {
      step: "database-volume",
      name: `wrenly-deployment-db-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    { step: "broker-network", networkId: "e".repeat(64) },
    {
      step: "broker-start",
      containerId: "f".repeat(64),
      imageId: image,
      networkId: "e".repeat(64),
      volumeName: `wrenly-deployment-db-${saved.deploymentId}`,
    },
    {
      step: "service-create",
      serviceId: "service",
      compositionSha256: "1".repeat(64),
      appImageId: image,
      appRegistryDigest: image,
      ingressRegistryDigest: `sha256:${"2".repeat(64)}`,
    },
    { step: "service-start", serviceId: "service" },
    { step: "application-start", containerId: "3".repeat(64), imageId: image },
    {
      step: "route-verify",
      url: "https://app.example.test/",
      sourceSha256: saved.sourceSha256,
    },
  ];
  for (const fact of facts) {
    journal = beginProductionPublishingEffect(saved, journal, token, now);
    expect(journal.pending?.step).toBe(fact.step);
    expect(() =>
      beginProductionPublishingEffect(saved, journal, token, now),
    ).toThrow("reconciliation");
    const receipt = {
      effect: journal.pending,
      fact,
      completedAt: now.toISOString(),
    };
    expect(() =>
      acknowledgeProductionPublishingEffect(
        saved,
        journal,
        receipt,
        crypto.randomUUID(),
      ),
    ).toThrow("owns its intent");
    journal = acknowledgeProductionPublishingEffect(
      saved,
      journal,
      receipt,
      token,
    );
  }
  expect(journal.completed).toHaveLength(8);
  expect(() =>
    beginProductionPublishingEffect(saved, journal, token, now),
  ).toThrow("already complete");
  const changed = structuredClone(journal);
  changed.completed[5]!.fact = { step: "service-start", serviceId: "foreign" };
  expect(() => validateProductionPublishingJournal(saved, changed)).toThrow(
    "service acknowledgement",
  );
});
test("changed volume identities, extra secret fields and stale intents cannot clear the journal", () => {
  const saved = binding(),
    token = crypto.randomUUID(),
    now = new Date(),
    journal = beginProductionPublishingEffect(
      saved,
      { version: 1, pending: null, completed: [] },
      token,
      now,
    );
  const receipt = {
    effect: journal.pending,
    fact: {
      step: "http-volume",
      name: "foreign",
      createdAt: now.toISOString(),
    },
    completedAt: now.toISOString(),
  };
  expect(() =>
    acknowledgeProductionPublishingEffect(saved, journal, receipt, token),
  ).toThrow("volume changed");
  expect(() =>
    acknowledgeProductionPublishingEffect(
      saved,
      journal,
      { ...receipt, effect: { ...journal.pending, id: crypto.randomUUID() } },
      token,
    ),
  ).toThrow("owns its intent");
  expect(() =>
    validateProductionPublishingJournal(
      { ...saved, password: "secret" },
      journal,
    ),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      pending: { ...journal.pending, step: "application-start" },
    }),
  ).toThrow("pending effect changed");
  expect(journal.completed).toHaveLength(0);
  expect(journal.pending).not.toBeNull();
});

test("absent-service history is preserved and cannot be reused as a new receipt", () => {
  const saved = binding();
  const effect = {
    id: crypto.randomUUID(),
    step: "service-create" as const,
    claimToken: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
  };
  const history = [
    {
      effect,
      recoveredAt: new Date().toISOString(),
      previousProjectUuid: "old",
      projectUuid: "new",
    },
  ];
  const initial = {
    version: 1 as const,
    pending: null,
    completed: [],
    absentServiceRecoveries: history,
  };
  const started = beginProductionPublishingEffect(
    saved,
    initial,
    crypto.randomUUID(),
    new Date(),
  );
  const result = acknowledgeProductionPublishingEffect(
    saved,
    started,
    {
      effect: started.pending,
      fact: {
        step: "http-volume",
        name: `wrenly-deployment-http-${saved.deploymentId}`,
        createdAt: new Date().toISOString(),
      },
      completedAt: new Date().toISOString(),
    },
    started.pending!.claimToken,
  );
  expect(result.absentServiceRecoveries).toEqual(history);
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...started,
      pending: { ...started.pending, id: effect.id },
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...initial,
      absentServiceRecoveries: [history[0], history[0]],
    }),
  ).toThrow();
});

test("retirement requires every independent proof and preserves the failed startup", () => {
  const saved = binding();
  const token = crypto.randomUUID();
  const now = new Date();
  let journal: ProductionPublishingJournal = {
    version: 1,
    pending: null,
    completed: [],
  };
  const facts = [
    {
      step: "http-volume",
      name: `wrenly-deployment-http-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    {
      step: "database-volume",
      name: `wrenly-deployment-db-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    { step: "broker-network", networkId: "e".repeat(64) },
    {
      step: "broker-start",
      containerId: "f".repeat(64),
      imageId: image,
      networkId: "e".repeat(64),
      volumeName: `wrenly-deployment-db-${saved.deploymentId}`,
    },
    {
      step: "service-create",
      serviceId: "service",
      compositionSha256: "1".repeat(64),
      appImageId: image,
      appRegistryDigest: image,
      ingressRegistryDigest: `sha256:${"2".repeat(64)}`,
    },
    { step: "service-start", serviceId: "service" },
  ];
  for (const fact of facts) {
    journal = beginProductionPublishingEffect(saved, journal, token, now);
    journal = acknowledgeProductionPublishingEffect(
      saved,
      journal,
      { effect: journal.pending, fact, completedAt: now.toISOString() },
      token,
    );
  }
  journal = beginProductionPublishingEffect(saved, journal, token, now);
  const original = structuredClone(journal);
  const retirement = {
    requestId: crypto.randomUUID(),
    startedAt: now.toISOString(),
    applicationId: "3".repeat(64),
    ingressId: "4".repeat(64),
    serviceId: "service",
    pending: null,
    completed: [
      "service-stop",
      "broker-stop",
      "verify-stopped",
      "sessions-idle",
    ].map((step) => ({
      id: crypto.randomUUID(),
      step,
      verifiedAt: now.toISOString(),
    })),
    completedAt: now.toISOString(),
  };
  const result = validateProductionPublishingJournal(saved, {
    ...journal,
    retirement,
  });
  expect(result.pending).toEqual(original.pending);
  expect(result.completed).toEqual(original.completed);
  expect(() =>
    beginProductionPublishingEffect(saved, result, token, now),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      retirement: {
        ...retirement,
        completed: retirement.completed.slice(0, 3),
      },
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      retirement: { ...retirement, serviceId: "foreign" },
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      retirement: {
        ...retirement,
        completed: [...retirement.completed].reverse(),
      },
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      retirement: {
        ...retirement,
        completed: retirement.completed.map((proof) => ({
          ...proof,
          id: journal.pending!.id,
        })),
      },
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      pending: null,
      retirement,
    }),
  ).toThrow();
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...journal,
      retirement: {
        ...retirement,
        pending: { id: crypto.randomUUID(), step: "service-stop" },
      },
    }),
  ).toThrow();
});

test("retirement also accepts unconfirmed route-verify publications and rejects completed publications", () => {
  const now = new Date();
  const token = crypto.randomUUID();
  const image = `sha256:${"a".repeat(64)}`;
  const saved = binding();
  let journal: ReturnType<typeof validateProductionPublishingJournal> = {
    version: 1,
    pending: null,
    completed: [],
  };
  const facts = [
    {
      step: "http-volume",
      name: `wrenly-deployment-http-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    {
      step: "database-volume",
      name: `wrenly-deployment-db-${saved.deploymentId}`,
      createdAt: now.toISOString(),
    },
    { step: "broker-network", networkId: "e".repeat(64) },
    {
      step: "broker-start",
      containerId: "f".repeat(64),
      imageId: image,
      networkId: "e".repeat(64),
      volumeName: `wrenly-deployment-db-${saved.deploymentId}`,
    },
    {
      step: "service-create",
      serviceId: "service",
      compositionSha256: "1".repeat(64),
      appImageId: image,
      appRegistryDigest: image,
      ingressRegistryDigest: `sha256:${"2".repeat(64)}`,
    },
    { step: "service-start", serviceId: "service" },
    {
      step: "application-start",
      containerId: "3".repeat(64),
      imageId: image,
    },
  ];
  for (const fact of facts) {
    journal = beginProductionPublishingEffect(saved, journal, token, now);
    journal = acknowledgeProductionPublishingEffect(
      saved,
      journal,
      { effect: journal.pending, fact, completedAt: now.toISOString() },
      token,
    );
  }
  journal = beginProductionPublishingEffect(saved, journal, token, now);
  expect(journal.pending?.step).toBe("route-verify");
  const retirement = {
    requestId: crypto.randomUUID(),
    startedAt: now.toISOString(),
    applicationId: "3".repeat(64),
    ingressId: "4".repeat(64),
    serviceId: "service",
    pending: null,
    completed: [
      "service-stop",
      "broker-stop",
      "verify-stopped",
      "sessions-idle",
    ].map((step) => ({
      id: crypto.randomUUID(),
      step,
      verifiedAt: now.toISOString(),
    })),
    completedAt: now.toISOString(),
  };
  const unconfirmed = validateProductionPublishingJournal(saved, {
    ...journal,
    retirement,
  });
  expect(unconfirmed.completed).toHaveLength(7);

  const completedJournal = acknowledgeProductionPublishingEffect(
    saved,
    journal,
    {
      effect: journal.pending,
      fact: {
        step: "route-verify",
        url: "http://ingress-service.localhost/",
        sourceSha256: saved.sourceSha256,
      },
      completedAt: now.toISOString(),
    },
    token,
  );
  expect(() =>
    validateProductionPublishingJournal(saved, {
      ...completedJournal,
      retirement,
    }),
  ).toThrow("Retirement requires the original never-ready startup.");
});
