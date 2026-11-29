/** Only temporary admission failures may wait; retained storage cannot free itself through polling. */
import { AppDatabaseError } from "../../databases/database-contract";

export function admissionUnavailable(error: unknown): boolean {
  if (error instanceof AppDatabaseError &&
      (error.status === 503 || error.code === "DATABASE_QUEUE_FULL")) return true;
  let cause: unknown = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
    if ("code" in cause && ["55P03", "40001", "40P01"].includes(String(cause.code))) return true;
    cause = cause.cause;
  }
  return false;
}

/** These errors are authored by the database admission layer; never forward an arbitrary provider/SQL error. */
export function workflowFailureMessage(error: unknown): string {
  if (error instanceof AppDatabaseError && [400, 409, 429].includes(error.status))
    return error.message;
  return "This step could not be confirmed. Review its saved build/database activity before sending a new request; uncertain operations are never repeated.";
}
