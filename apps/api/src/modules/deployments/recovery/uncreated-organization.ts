/** Verifies organization visibility before correcting an initial publication's destination. */
import { z } from "zod";
import type { DeploymentProviderClient } from "../../../../../../packages/deploy/src/http/provider-client";
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const Identity = z.object({ is_admin: z.literal(true) });
const Organization = z.object({ username: z.string() });
/** Administrator enumeration distinguishes a missing organization from a hidden private one. No provider writes occur. */
export async function verifyUncreatedOrganizationReplacement(
  client: DeploymentProviderClient,
  original: string,
  replacement: string,
  signal: AbortSignal,
): Promise<void> {
  Identity.parse(
    await client.request("GET", "/api/v1/user", undefined, signal),
  );
  if (original.toLowerCase() === replacement.toLowerCase())
    throw new Error("Choose a different organization for replacement.");
  let replacementFound = false;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const organizations = z
      .array(Organization)
      .max(PAGE_SIZE)
      .parse(
        await client.request(
          "GET",
          `/api/v1/admin/orgs?limit=${PAGE_SIZE}&page=${page}`,
          undefined,
          signal,
        ),
      );
    for (const organization of organizations) {
      if (organization.username.toLowerCase() === replacement.toLowerCase())
        replacementFound = true;
    }
    if (organizations.length < PAGE_SIZE) {
      if (!replacementFound)
        throw new Error("Replacement organization was not verified.");
      return;
    }
  }
  throw new Error(
    "Organization enumeration exceeded its bound; recovery remains blocked.",
  );
}
