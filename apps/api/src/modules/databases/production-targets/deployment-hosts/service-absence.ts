/**
 * Prove removal from successful complete Docker inventories, never from an inspect error.
 * Inventory original IDs and both ownership labels under the deployment lock. Any
 * remaining or replacement container keeps retirement blocked by the normal inspector.
 */
import { z } from "zod";
import {
  ProductionRuntimeServiceAbsence,
  ProductionRuntimeServiceAbsenceReply,
} from "@wrenly/db/production-host-contract";
import { acquireRuntimeHostLock } from "./host-lock";
import { runRuntimeHostDocker } from "./docker-command";
/** Invalid or truncated output cannot establish absence. */
export function parseContainerInventory(output: string): string[] {
  if (output === "") return [];
  return z.array(z.string().regex(/^[a-f0-9]{64}$/)).parse(output.split("\n"));
}
/** No Docker mutation is performed; a nonempty inventory is not an absence receipt. */
export async function inspectRetirementServiceAbsence(
  raw: unknown,
  dockerId: string,
  signal: AbortSignal,
  runDocker: typeof runRuntimeHostDocker = runRuntimeHostDocker,
): Promise<z.infer<typeof ProductionRuntimeServiceAbsenceReply>> {
  const input = ProductionRuntimeServiceAbsence.parse(raw);
  if (input.expectedDockerId !== dockerId)
    throw new Error("Deployment Docker identity changed.");
  const lock = await acquireRuntimeHostLock(input.deploymentId);
  try {
    const filters = [
      [`id=${input.applicationId}`],
      [`id=${input.ingressId}`],
      [
        `label=io.wrenly.deployment-id=${input.deploymentId}`,
        "label=io.wrenly.role=production-application",
      ],
      [
        `label=io.wrenly.deployment-id=${input.deploymentId}`,
        "label=io.wrenly.role=production-ingress",
      ],
      [`label=com.docker.compose.project=${input.serviceId}`],
    ];
    let absent = true;
    for (const group of filters) {
      lock.assertHeld();
      signal.throwIfAborted();
      const ids = parseContainerInventory(
        await runDocker(
          [
            "container",
            "ls",
            "--all",
            "--no-trunc",
            ...group.flatMap((filter) => ["--filter", filter]),
            "--format",
            "{{.ID}}",
          ],
          signal,
        ),
      );
      if (ids.length) absent = false;
    }
    lock.assertHeld();
    signal.throwIfAborted();
    return ProductionRuntimeServiceAbsenceReply.parse({
      version: 1,
      nonce: input.nonce,
      dockerId,
      applicationId: input.applicationId,
      ingressId: input.ingressId,
      absent,
    });
  } finally {
    await lock.release();
  }
}
