/** One-time server setup uses credential-free status reads; secret submissions remain only in memory. */
import { z } from "zod";
import {
  ProductionConnectionInput,
  ProductionConnectionReceipt,
  ProductionConnectionState,
} from "@wrenly/db/production-connection-contract";
import { apiFetch } from "../api";
import { readProductionCreationBody } from "./production-creation";
const DEADLINE_MS = 15000;
const MAX_ERROR_MESSAGE_LENGTH = 300;
export type ProductionSetupErrorReason =
  | "unavailable"
  | "rejected"
  | "not_found"
  | "unknown";

/** Reads a short safe error string from a non-OK JSON API response without throwing. */
export async function readProductionServerError(
  response: Response,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const parsed = await readProductionCreationBody(response, signal);
    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof parsed.error === "string"
    ) {
      const trimmed = parsed.error.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_ERROR_MESSAGE_LENGTH)
        return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

/** Formats client-side connection field validation issues cleanly without touching secrets. */
export function formatConnectionValidationError(error: z.ZodError): string {
  const path = error.issues[0]?.path.join(".") ?? "";
  if (path === "target.host")
    return "Use a private DNS hostname (for example pg.wrenly.internal), not an IP address like 127.0.0.1.";
  if (path === "target.port") return "Enter a port number between 1 and 65535.";
  if (path === "target.database")
    return "Enter a valid PostgreSQL maintenance database name.";
  if (path === "credential.user")
    return "Enter a valid PostgreSQL management role (letters, digits, underscores, or hyphens).";
  if (path === "credential.password")
    return "Enter a valid management password.";
  if (path === "confirmTarget")
    return "Check the confirmation box before saving.";
  return "Review the connection fields and confirmation box before saving.";
}

export class ProductionConnectionError extends Error {
  constructor(
    readonly reason: ProductionSetupErrorReason,
    message?: string,
  ) {
    super(
      message ??
        (reason === "unavailable"
          ? "Production server setup is not enabled on this instance."
          : reason === "rejected"
            ? "This request was refused. Check current setup before reviewing again."
            : reason === "not_found"
              ? "Saved connection request was not found."
              : "The connection request could not be confirmed. Check its saved status before submitting another."),
    );
  }
}
type Transport = typeof apiFetch;
export type ConnectionState = z.infer<typeof ProductionConnectionState>;
export async function readProductionConnection(
  signal: AbortSignal,
  requestId?: string,
  transport: Transport = apiFetch,
): Promise<ConnectionState | null> {
  try {
    if (requestId) z.uuid().parse(requestId);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(DEADLINE_MS),
    ]);
    const response = await transport(
      `/api/instance/production-database${requestId ? `/requests/${requestId}` : ""}`,
      { cache: "no-store", signal: deadline },
    );
    if (!response.ok) {
      if (response.status === 404) {
        if (!requestId) {
          await response.body?.cancel();
          throw new ProductionConnectionError("unavailable");
        }
        const serverError = await readProductionServerError(response, deadline);
        throw new ProductionConnectionError(
          serverError === "Connection request not found."
            ? "not_found"
            : "unknown",
        );
      }
      await response.body?.cancel();
      throw new ProductionConnectionError("unknown");
    }
    const state = ProductionConnectionState.nullable().parse(
      await readProductionCreationBody(response, deadline),
    );
    return state;
  } catch (error) {
    if (error instanceof ProductionConnectionError) throw error;
    throw new ProductionConnectionError("unknown");
  }
}
export async function submitProductionConnection(
  input: ProductionConnectionInput,
  signal: AbortSignal,
  transport: Transport = apiFetch,
): Promise<z.infer<typeof ProductionConnectionReceipt>> {
  try {
    const saved = ProductionConnectionInput.parse(input);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(DEADLINE_MS),
    ]);
    const response = await transport("/api/instance/production-database", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(saved),
      cache: "no-store",
      signal: deadline,
    });
    if (!response.ok) {
      if ([400, 401, 403, 409, 413, 415, 429].includes(response.status)) {
        const serverError = await readProductionServerError(response, deadline);
        throw new ProductionConnectionError(
          "rejected",
          serverError ?? undefined,
        );
      }
      await response.body?.cancel();
      throw new ProductionConnectionError("unknown");
    }
    const receipt = ProductionConnectionReceipt.parse(
      await readProductionCreationBody(response, deadline),
    );
    return receipt;
  } catch (error) {
    if (error instanceof ProductionConnectionError) throw error;
    throw new ProductionConnectionError("unknown");
  }
}
/** Closes an interrupted read-only check; it does not retry verification or create databases. */
export async function acknowledgeProductionConnection(
  connectionId: string,
  signal: AbortSignal,
  transport: Transport = apiFetch,
): Promise<void> {
  try {
    z.uuid().parse(connectionId);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(DEADLINE_MS),
    ]);
    const response = await transport(
      "/api/instance/production-database/acknowledge",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId, confirmInterruptedCheck: true }),
        cache: "no-store",
        signal: deadline,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProductionConnectionError("unknown");
    }
    const receipt = ProductionConnectionReceipt.parse(
      await readProductionCreationBody(response, deadline),
    );
    if (receipt.connectionId !== connectionId || receipt.status !== "failed")
      throw new Error("Unconfirmed acknowledgement");
  } catch (error) {
    if (error instanceof ProductionConnectionError) throw error;
    throw new ProductionConnectionError("unknown");
  }
}
