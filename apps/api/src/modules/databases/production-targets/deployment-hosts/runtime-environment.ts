/** Verify provider metadata separately from the immutable image environment. */
import { isIP } from "node:net";
const MAX_METADATA_LENGTH = 100;
const MAX_DNS_NAME_LENGTH = 253;
const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
function isServerAddress(value: string): boolean {
  // Coolify retains the IP field name when its server is configured with DNS.
  // This metadata never selects a connection destination.
  return Boolean(isIP(value)) || (value.length <= MAX_DNS_NAME_LENGTH &&
    value.split(".").every(label => DNS_LABEL.test(label)));
}
function parseSafeRouteOrigin(value: string): URL | null {
  try {
    const route = new URL(value);
    if (
      !["http:", "https:"].includes(route.protocol) ||
      route.username ||
      route.password ||
      route.pathname !== "/" ||
      route.search ||
      route.hash ||
      route.port ||
      !isServerAddress(route.hostname)
    )
      return null;
    return route;
  } catch {
    return null;
  }
}

const SERVICE_ID = /^[a-zA-Z0-9_-]{1,100}$/;
function entries(values: string[] | null): Map<string, string> | null {
  const result = new Map<string, string>();
  for (const entry of values ?? []) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator);
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || result.has(name)) return null;
    result.set(name, entry.slice(separator + 1));
  }
  return result;
}
/**
 * COMPONENT: Runtime environment verification
 * PURPOSE: Permit fixed Coolify service metadata without accepting executable settings.
 * INPUTS: Image/container environments, ownership labels and selected deployment.
 * OUTPUTS: Whether image values and the complete optional provider metadata match.
 * STEPS: Reject malformed/duplicate keys; compare image values; verify metadata identity.
 * EDGE CASES: Native runtimes need no metadata; partial provider metadata is refused.
 * ERROR STATES: Unknown keys, overrides or changed service identity return false.
 */
export function matchesRuntimeEnvironment(
  actual: string[] | null,
  image: string[] | null,
  labels: Record<string, string>,
  deploymentId: string,
  service: "application" | "ingress",
  expectedRoute?: string,
): boolean {
  const expected = entries(image), received = entries(actual);
  if (!expected || !received) return false;
  for (const [name, value] of expected) {
    if (received.get(name) !== value) return false;
    received.delete(name);
  }
  if (received.size === 0) return true;
  const serviceId = labels["coolify.serviceUuid"] ?? "";
  if (!SERVICE_ID.test(serviceId)) return false;
  const fixed: Record<string, string> = {
    COOLIFY_RESOURCE_UUID: serviceId,
    COOLIFY_CONTAINER_NAME: `${service}-${serviceId}`,
    COOLIFY_APP_NAME: `wrenly-${deploymentId}`,
    SERVICE_NAME_APPLICATION: "application",
    SERVICE_NAME_INGRESS: "ingress",
  };
  for (const [name, value] of Object.entries(fixed)) {
    if (received.get(name) !== value) return false;
    received.delete(name);
  }
  for (const name of ["COOLIFY_PROJECT_NAME", "COOLIFY_ENVIRONMENT_NAME"]) {
    const value = received.get(name);
    if (!value || value.length > MAX_METADATA_LENGTH || [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return false;
    received.delete(name);
  }
  const address = received.get("COOLIFY_SERVER_IP");
  if (!address || !isServerAddress(address)) return false;
  received.delete("COOLIFY_SERVER_IP");
  if (received.has("COOLIFY_URL") || received.has("COOLIFY_FQDN")) {
    if (service !== "ingress" || !expectedRoute) return false;
    try {
      const route = new URL(expectedRoute);
      if (!["http:", "https:"].includes(route.protocol) || route.username || route.password ||
          route.pathname !== "/" || route.search || route.hash ||
          received.get("COOLIFY_URL") !== route.origin ||
          received.get("COOLIFY_FQDN") !== route.host) return false;
    } catch { return false; }
    received.delete("COOLIFY_URL");
    received.delete("COOLIFY_FQDN");
  }
  const generatedKeys = [
    "SERVICE_URL_INGRESS",
    "SERVICE_FQDN_INGRESS",
    "SERVICE_URL_INGRESS_3000",
    "SERVICE_FQDN_INGRESS_3000",
  ];
  if (generatedKeys.some((name) => received.has(name))) {
    // Coolify injects all four SERVICE_*_INGRESS* variables into every service in
    // the stack (preserving "/" on ingress when declared in Compose v2).
    const route = expectedRoute
      ? parseSafeRouteOrigin(expectedRoute)
      : service === "application" &&
          generatedKeys.every((name) => received.has(name))
        ? parseSafeRouteOrigin(received.get("SERVICE_URL_INGRESS") ?? "")
        : null;
    if (!route) return false;
    const expectedValues: Record<string, string[]> = {
      SERVICE_URL_INGRESS: [route.origin],
      SERVICE_FQDN_INGRESS: [route.host],
      SERVICE_URL_INGRESS_3000:
        service === "ingress"
          ? ["/", `${route.origin}:3000`]
          : [`${route.origin}:3000`],
      SERVICE_FQDN_INGRESS_3000: [`${route.host}:3000`],
    };
    for (const name of generatedKeys) {
      if (received.has(name)) {
        const value = received.get(name);
        if (value === undefined || !expectedValues[name]!.includes(value))
          return false;
        received.delete(name);
      }
    }
  }
  // No prefix wildcard: NODE_OPTIONS, database URLs and all unknown additions fail.
  return received.size === 0;
}
