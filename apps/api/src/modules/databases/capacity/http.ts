/** Owner-only capacity boundary; reads never alter settings or start work. */
import { z } from "zod";
import { DatabaseCapacityChange } from "@wrenly/db/database-capacity-contract";
import { readDatabaseActionInput } from "../http/action-input";
import { AppDatabaseError } from "../database-contract";
import { logger } from "../../../lib/logger";
const HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
};
export interface CapacityHandlers {
  read: (request: Request) => Promise<Response>;
  save: (request: Request) => Promise<Response>;
}
export function createCapacityHandlers(
  services: {
    userId: (headers: Headers) => Promise<string | null>;
    read: (actor: string) => Promise<unknown>;
    save: (
      actor: string,
      input: z.infer<typeof DatabaseCapacityChange>,
    ) => Promise<unknown>;
  },
  webUrl: string,
): CapacityHandlers {
  const origin = new URL(webUrl).origin;
  const handle = async (
    request: Request,
    write: boolean,
  ): Promise<Response> => {
    try {
      const actor = await services.userId(request.headers);
      if (!actor)
        return Response.json(
          { error: "Sign in to manage capacity." },
          { status: 401, headers: HEADERS },
        );
      if (
        request.method !== (write ? "PUT" : "GET") ||
        new URL(request.url).search
      )
        return Response.json(
          {
            error:
              "Use the capacity settings endpoint without query parameters.",
          },
          { status: 400, headers: HEADERS },
        );
      if (write && request.headers.get("origin") !== origin)
        return Response.json(
          { error: "Save capacity from this instance’s trusted address." },
          { status: 403, headers: HEADERS },
        );
      let input: z.infer<typeof DatabaseCapacityChange> | undefined;
      if (write)
        input = DatabaseCapacityChange.parse(
          await readDatabaseActionInput(request),
        );
      if ((await services.userId(request.headers)) !== actor)
        return Response.json(
          { error: "Your session changed. Sign in again." },
          { status: 401, headers: HEADERS },
        );
      request.signal.throwIfAborted();
      const result = write
        ? await services.save(actor, input!)
        : await services.read(actor);
      return Response.json(result, { headers: HEADERS });
    } catch (error) {
      if (error instanceof AppDatabaseError)
        return Response.json(
          { error: error.message },
          { status: error.status, headers: HEADERS },
        );
      if (error instanceof z.ZodError)
        return Response.json(
          {
            error:
              "Choose resource and backup limits from 1–128 and queue capacity from 1–32.",
          },
          { status: 400, headers: HEADERS },
        );
      logger.error("Database capacity request failed", {
        operation: write ? "save" : "read",
        errorName: error instanceof Error ? error.name : "Unknown",
      });
      return Response.json(
        {
          error:
            "Capacity could not be confirmed. Retry the same saved request before making another change.",
        },
        { status: 503, headers: HEADERS },
      );
    }
  };
  return {
    read: (request) => handle(request, false),
    save: (request) => handle(request, true),
  };
}
