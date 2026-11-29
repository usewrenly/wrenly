/** One-time deployment host setup uses credential-free status reads; secret submissions remain only in memory. */
import { z } from "zod";
import {
  ProductionRuntimeHostInput,
  ProductionRuntimeHostReceipt,
  ProductionRuntimeHostState,
} from "@wrenly/db/production-host-contract";
import { apiFetch } from "../api";
import { readProductionCreationBody } from "./production-creation";
import {
  readProductionServerError,
  type ProductionSetupErrorReason,
} from "./production-connection";
const DEADLINE_MS = 15000;

/** Formats client-side deployment host validation issues cleanly without touching secrets. */
export function formatHostValidationError(error: z.ZodError): string {
  const path = error.issues[0]?.path.join(".") ?? "";
  if (path === "target.host")
    return "Use a private DNS hostname (for example host.wrenly.internal), not an IP address like 127.0.0.1.";
  if (path === "target.port")
    return "Enter an SSH port number between 1 and 65535.";
  if (path === "target.user")
    return "Enter a valid lowercase Linux SSH username.";
  if (path === "target.hostKey")
    return "Paste a valid Ed25519 host public key starting with ssh-ed25519.";
  if (path === "serverId") return "Enter a valid Coolify server ID.";
  if (path === "privateKey")
    return "Paste a valid OpenSSH private key block.";
  if (path === "confirmTarget")
    return "Check the confirmation box before saving.";
  return "Review the deployment host fields and confirmation box before saving.";
}

export class ProductionHostError extends Error {
  constructor(
    readonly reason: ProductionSetupErrorReason,
    message?: string,
  ) {
    super(
      message ??
        (reason === "unavailable"
          ? "Deployment host setup is not enabled on this instance."
          : reason === "rejected"
            ? "This request was refused. Check current setup before reviewing again."
            : reason === "not_found"
              ? "Saved deployment host request was not found."
              : "The deployment host request could not be confirmed. Check its saved status before submitting another."),
    );
  }
}
type Transport = typeof apiFetch;
export type HostState = z.infer<typeof ProductionRuntimeHostState>;
export async function readProductionHost(
  signal: AbortSignal,
  requestId?: string,
  transport: Transport = apiFetch,
): Promise<HostState | null> {
  try {
    if (requestId) z.uuid().parse(requestId);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(DEADLINE_MS),
    ]);
    const response = await transport(
      `/api/instance/deployment-host${requestId ? `/requests/${requestId}` : ""}`,
      { cache: "no-store", signal: deadline },
    );
    if (!response.ok) {
      if (response.status === 404) {
        if (!requestId) {
          await response.body?.cancel();
          throw new ProductionHostError("unavailable");
        }
        const serverError = await readProductionServerError(response, deadline);
        throw new ProductionHostError(
          serverError === "Connection request not found."
            ? "not_found"
            : "unknown",
        );
      }
      await response.body?.cancel();
      throw new ProductionHostError("unknown");
    }
    const state = ProductionRuntimeHostState.nullable().parse(
      await readProductionCreationBody(response, deadline),
    );
    return state;
  } catch (error) {
    if (error instanceof ProductionHostError) throw error;
    throw new ProductionHostError("unknown");
  }
}
export async function submitProductionHost(
  input: ProductionRuntimeHostInput,
  signal: AbortSignal,
  transport: Transport = apiFetch,
): Promise<z.infer<typeof ProductionRuntimeHostReceipt>> {
  try {
    const saved = ProductionRuntimeHostInput.parse(input);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(DEADLINE_MS),
    ]);
    const response = await transport("/api/instance/deployment-host", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(saved),
      cache: "no-store",
      signal: deadline,
    });
    if (!response.ok) {
      if ([400, 401, 403, 409, 413, 415, 429].includes(response.status)) {
        const serverError = await readProductionServerError(response, deadline);
        throw new ProductionHostError("rejected", serverError ?? undefined);
      }
      await response.body?.cancel();
      throw new ProductionHostError("unknown");
    }
    const receipt = ProductionRuntimeHostReceipt.parse(
      await readProductionCreationBody(response, deadline),
    );
    return receipt;
  } catch (error) {
    if (error instanceof ProductionHostError) throw error;
    throw new ProductionHostError("unknown");
  }
}
/** Closes an interrupted read-only check; it does not retry verification or create databases. */
export async function acknowledgeProductionHost(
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
      "/api/instance/deployment-host/acknowledge",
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
      throw new ProductionHostError("unknown");
    }
    const receipt = ProductionRuntimeHostReceipt.parse(
      await readProductionCreationBody(response, deadline),
    );
    if (receipt.connectionId !== connectionId || receipt.status !== "failed")
      throw new Error("Unconfirmed acknowledgement");
  } catch (error) {
    if (error instanceof ProductionHostError) throw error;
    throw new ProductionHostError("unknown");
  }
}
