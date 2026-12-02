/** One bounded settings frame avoids relying on EOF from Compose's permanently open stdin. */
export const PRODUCTION_SETTINGS_PROTOCOL = "2";
const MAX_PAYLOAD_BYTES = 8192;
const MAX_HEADER_BYTES = 32;
const PREFIX = "WRENLY2 ";

/** Encodes settings for the trusted guardian; callers keep the returned bytes off logs and disk. */
export function encodeProductionSettings(value: unknown): Uint8Array {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (!payload.length || payload.length > MAX_PAYLOAD_BYTES)
    throw new Error("Invalid runtime settings size.");
  return Buffer.concat([Buffer.from(`${PREFIX}${payload.length}\n`), payload]);
}

/** Reads one complete frame, then closes its reader so input can never start another action. */
export async function readProductionSettings(
  stream: ReadableStream<Uint8Array>,
): Promise<unknown> {
  const reader = stream.getReader();
  let received = Buffer.alloc(0);
  let payloadStart: number | undefined;
  let payloadBytes: number | undefined;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) throw new Error("Incomplete runtime settings frame.");
      if (
        received.length + part.value.byteLength >
        MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES
      )
        throw new Error("Runtime settings frame exceeds its limit.");
      received = Buffer.concat([received, part.value]);
      if (payloadStart === undefined) {
        const newline = received.indexOf(10);
        if (newline === -1) {
          if (received.length >= MAX_HEADER_BYTES)
            throw new Error("Invalid runtime settings header.");
          continue;
        }
        if (newline >= MAX_HEADER_BYTES)
          throw new Error("Invalid runtime settings header.");
        const header = received.subarray(0, newline).toString("latin1");
        if (!/^WRENLY2 [1-9][0-9]{0,3}$/.test(header))
          throw new Error("Invalid runtime settings header.");
        payloadBytes = Number(header.slice(PREFIX.length));
        if (payloadBytes > MAX_PAYLOAD_BYTES)
          throw new Error("Runtime settings frame exceeds its limit.");
        payloadStart = newline + 1;
      }
      const expected = payloadStart + payloadBytes!;
      if (received.length > expected)
        throw new Error("Unexpected runtime settings suffix.");
      if (received.length === expected) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          received.subarray(payloadStart),
        );
        return JSON.parse(text) as unknown;
      }
    }
  } finally {
    // Bun stdin cancellation can remain pending while Docker keeps the pipe open.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
    received.fill(0);
  }
}
