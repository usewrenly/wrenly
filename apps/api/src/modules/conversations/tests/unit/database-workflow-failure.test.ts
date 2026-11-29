import { expect, test } from "bun:test";
import { AppDatabaseError } from "../../../databases/database-contract";
import { admissionUnavailable, workflowFailureMessage } from "../../database-workflow/failure-policy";

test("storage/backup limits stop the spinner while operation congestion remains retryable", () => {
  for (const code of ["DATABASE_RESOURCE_LIMIT", "DATABASE_BACKUP_LIMIT"] as const) {
    const error = new AppDatabaseError(429, "Review retained resources with the instance owner.", code);
    expect(admissionUnavailable(error)).toBe(false);
    expect(workflowFailureMessage(error)).toBe(error.message);
  }
  expect(admissionUnavailable(new AppDatabaseError(429, "Queue busy", "DATABASE_QUEUE_FULL"))).toBe(true);
  expect(admissionUnavailable(new AppDatabaseError(429, "Unclassified limit"))).toBe(false);
  expect(admissionUnavailable(new AppDatabaseError(503, "Unavailable"))).toBe(true);
});

test("transaction contention may wait, but unknown execution failures never expose their contents", () => {
  expect(admissionUnavailable(new Error("wrapped", { cause: Object.assign(new Error("busy"), {code:"55P03"}) }))).toBe(true);
  const provider = new Error("private-token-from-provider");
  expect(admissionUnavailable(provider)).toBe(false);
  expect(workflowFailureMessage(provider)).not.toContain("private-token");
  expect(admissionUnavailable(new AppDatabaseError(409, "Review the selected revision"))).toBe(false);
});
