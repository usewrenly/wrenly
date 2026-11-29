/** Capacity writes must pass session, origin and bounded-input checks before reaching storage. */
import { expect, test } from "bun:test";
import { createCapacityHandlers } from "./http";
import { DatabaseAction } from "@wrenly/db/app-database-action-contract";
const input = {
  requestId: crypto.randomUUID(),
  expectedRevision: null,
  limits: { resources: 12, pending: 4, backups: 16 },
};
const request = (
  body: unknown = input,
  origin = "http://localhost:3000",
): Request =>
  new Request("http://localhost:3002/api/instance/database-capacity", {
    method: "PUT",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
test("capacity rejects foreign origins and invalid limits before storage", async () => {
  let writes = 0;
  const handlers = createCapacityHandlers(
    {
      userId: async () => "owner",
      read: async () => ({}),
      save: async () => {
        writes++;
        return {};
      },
    },
    "http://localhost:3000",
  );
  expect(
    (await handlers.save(request(input, "https://other.test"))).status,
  ).toBe(403);
  expect(
    (
      await handlers.save(
        request({ ...input, limits: { ...input.limits, resources: 129 } }),
      )
    ).status,
  ).toBe(400);
  expect(writes).toBe(0);
  expect((await handlers.save(request())).status).toBe(200);
  expect(writes).toBe(1);
});
test("capacity rechecks the session and does not expose storage errors", async () => {
  let checks = 0;
  const handlers = createCapacityHandlers(
    {
      userId: async () => (++checks === 1 ? "owner" : null),
      read: async () => ({}),
      save: async () => {
        throw new Error("private password");
      },
    },
    "http://localhost:3000",
  );
  expect((await handlers.save(request())).status).toBe(401);
});
test("retirement requires a current Development revision and explicit data removal approval", () => {
  const action = {
    requestId: crypto.randomUUID(),
    expectedRevision: crypto.randomUUID(),
    environment: "development",
    kind: "retire",
  };
  expect(DatabaseAction.safeParse(action).success).toBe(false);
  expect(
    DatabaseAction.safeParse({ ...action, confirmRetirement: true }).success,
  ).toBe(true);
  expect(
    DatabaseAction.safeParse({
      ...action,
      environment: "production",
      confirmRetirement: true,
    }).success,
  ).toBe(false);
  expect(
    DatabaseAction.safeParse({
      ...action,
      expectedRevision: null,
      confirmRetirement: true,
    }).success,
  ).toBe(false);
});

test("storage failures return no credentials or internal exception text", async () => {
  const handlers = createCapacityHandlers({ userId: async () => "owner", read: async () => ({}), save: async () => { throw new Error("private-password-fixture"); } }, "http://localhost:3000");
  const response = await handlers.save(request());
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private-password-fixture");
});
