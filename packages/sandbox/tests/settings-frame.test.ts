import { expect, test } from "bun:test";
import {
  encodeProductionSettings,
  readProductionSettings,
} from "../src/deployment-runtime/settings-frame";
function stream(parts: Uint8Array[], close = true): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      if (close) controller.close();
    },
  });
}
test("reads a split UTF-8 frame without waiting for EOF and cancels further input", async () => {
  const value = { note: "A portrait → café", escaped: "line\nbreak" };
  const frame = encodeProductionSettings(value);
  let cancelled = false;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of frame) controller.enqueue(Uint8Array.of(byte));
    },
    cancel() {
      cancelled = true;
    },
  });
  expect(await readProductionSettings(input)).toEqual(value);
  expect(cancelled).toBe(true);
});
test("rejects malformed headers, lengths, truncation, suffixes and invalid UTF-8", async () => {
  for (const text of [
    "{}",
    "WRENLY1 2\n{}",
    "WRENLY2 0\n",
    "WRENLY2 02\n{}",
    "WRENLY2 8193\n",
    "WRENLY2 3\n{}",
    "WRENLY2 2\n{}{}",
    "WRENLY2 1\n{",
  ]) {
    await expect(
      readProductionSettings(stream([Buffer.from(text)])),
    ).rejects.toThrow();
  }
  await expect(
    readProductionSettings(
      stream([Buffer.from("WRENLY2 1\n"), Uint8Array.of(255)]),
    ),
  ).rejects.toThrow();
  await expect(
    readProductionSettings(stream([Buffer.alloc(33, 65)])),
  ).rejects.toThrow();
  await expect(
    readProductionSettings(stream([Buffer.alloc(9000)])),
  ).rejects.toThrow();
  expect(() => encodeProductionSettings("x".repeat(8192))).toThrow();
});
test("accepts a bounded maximum payload and propagates transport failure", async () => {
  const value = "x".repeat(8190);
  expect(
    await readProductionSettings(stream([encodeProductionSettings(value)])),
  ).toBe(value);
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("fixture disconnect"));
    },
  });
  await expect(readProductionSettings(input)).rejects.toThrow(
    "fixture disconnect",
  );
});
