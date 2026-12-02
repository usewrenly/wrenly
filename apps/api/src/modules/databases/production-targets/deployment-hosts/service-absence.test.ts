import { describe, expect, test } from "bun:test";
import {
  inspectRetirementServiceAbsence,
  parseContainerInventory,
} from "./service-absence";

describe("retirement container inventory", () => {
  test("accepts an empty successful inventory and full immutable IDs", () => {
    expect(parseContainerInventory("")).toEqual([]);
    const id = "a".repeat(64);
    expect(parseContainerInventory(`${id}\n${"b".repeat(64)}`)).toEqual([
      id,
      "b".repeat(64),
    ]);
  });
  test("rejects errors, shortened IDs and malformed output", () => {
    for (const output of [
      "Error: unavailable",
      "abc123",
      "a".repeat(64) + "\n",
      " ",
      "null",
    ])
      expect(() => parseContainerInventory(output)).toThrow();
  });
});

const input = {
  version: 1,
  action: "inspect-retirement-service-absence",
  nonce: "00000000-0000-4000-8000-000000000001",
  expectedDockerId: "daemon:test",
  deploymentId: "00000000-0000-4000-8000-000000000002",
  projectId: "00000000-0000-4000-8000-000000000003",
  resourceId: "00000000-0000-4000-8000-000000000004",
  claimToken: "00000000-0000-4000-8000-000000000005",
  confirmDurableIntent: true,
  applicationId: "a".repeat(64),
  ingressId: "b".repeat(64),
  serviceId: "original-service",
};
test("absence requires every exact-ID and ownership inventory to complete empty", async () => {
  const commands: string[][] = [];
  const reply = await inspectRetirementServiceAbsence(
    input,
    "daemon:test",
    new AbortController().signal,
    async (args) => {
      commands.push(args);
      return "";
    },
  );
  expect(reply.absent).toBe(true);
  expect(commands).toHaveLength(5);
  expect(
    commands.every(
      (args) =>
        args[0] === "container" &&
        args[1] === "ls" &&
        args.includes("--all") &&
        args.includes("--no-trunc"),
    ),
  ).toBe(true);
  expect(commands.flat()).toContain(
    "label=com.docker.compose.project=original-service",
  );
});
test("a remaining replacement or a failed inventory never proves absence", async () => {
  let call = 0;
  const reply = await inspectRetirementServiceAbsence(
    input,
    "daemon:test",
    new AbortController().signal,
    async () => (++call === 5 ? "c".repeat(64) : ""),
  );
  expect(reply.absent).toBe(false);
  await expect(
    inspectRetirementServiceAbsence(
      input,
      "daemon:test",
      new AbortController().signal,
      async () => {
        throw new Error("daemon unavailable");
      },
    ),
  ).rejects.toThrow("daemon unavailable");
  await expect(
    inspectRetirementServiceAbsence(
      input,
      "other-daemon",
      new AbortController().signal,
      async () => "",
    ),
  ).rejects.toThrow("identity changed");
});
