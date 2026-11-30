import { expect, test } from "bun:test";
import { verifyUncreatedOrganizationReplacement } from "./uncreated-organization";
import type { DeploymentProviderClient } from "../../../../../../packages/deploy/src/http/provider-client";
function client(admin: boolean, names: string[]): DeploymentProviderClient {
  return {
    request: async (method, path) => {
      expect(method).toBe("GET");
      return path === "/api/v1/user"
        ? { is_admin: admin }
        : names.map((username) => ({ username }));
    },
  };
}
test("replacement requires authoritative original absence and a visible replacement", async () => {
  const signal = AbortSignal.timeout(5000);
  await verifyUncreatedOrganizationReplacement(
    client(true, ["apps"]),
    "missing",
    "apps",
    signal,
  );
  await expect(
    verifyUncreatedOrganizationReplacement(
      client(false, ["apps"]),
      "missing",
      "apps",
      signal,
    ),
  ).rejects.toThrow();
  await verifyUncreatedOrganizationReplacement(
    client(true, ["missing", "apps"]),
    "missing",
    "apps",
    signal,
  );
  await expect(
    verifyUncreatedOrganizationReplacement(
      client(true, []),
      "missing",
      "apps",
      signal,
    ),
  ).rejects.toThrow("Replacement organization");
});
test("full pages cannot establish absence until enumeration finishes", async () => {
  let calls = 0;
  const provider: DeploymentProviderClient = {
    request: async (_method, path) => {
      if (path === "/api/v1/user") return { is_admin: true };
      calls++;
      return Array.from({ length: 50 }, (_, index) => ({
        username: index === 0 ? "apps" : `org${index}`,
      }));
    },
  };
  await expect(
    verifyUncreatedOrganizationReplacement(
      provider,
      "missing",
      "apps",
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow("exceeded");
  expect(calls).toBe(20);
});
