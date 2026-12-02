import { expect, test } from "bun:test";
import { matchesRuntimeEnvironment } from "./runtime-environment";
const deploymentId = "182ba85e-2292-4d64-b519-6b414b8e20d0";
const labels = { "coolify.serviceUuid": "fixture-service" };
const image = ["PATH=/usr/bin", "NODE_ENV=production"];
function metadata(service: "application" | "ingress"): string[] {
  return [
    "COOLIFY_RESOURCE_UUID=fixture-service",
    `COOLIFY_CONTAINER_NAME=${service}-fixture-service`,
    `COOLIFY_APP_NAME=wrenly-${deploymentId}`,
    "SERVICE_NAME_APPLICATION=application", "SERVICE_NAME_INGRESS=ingress",
    "COOLIFY_PROJECT_NAME=Example project", "COOLIFY_ENVIRONMENT_NAME=production",
    "COOLIFY_SERVER_IP=10.0.2.15",
  ];
}
test("accepts unchanged native images and complete Coolify metadata in any order", () => {
  expect(matchesRuntimeEnvironment(image, image, {}, deploymentId, "application")).toBe(true);
  for (const service of ["application", "ingress"] as const) {
    expect(matchesRuntimeEnvironment([...metadata(service), ...image].reverse(), image, labels, deploymentId, service)).toBe(true);
  }
});
test("rejects every partial metadata set and changed fixed identity", () => {
  const fields = metadata("application");
  for (let index = 0; index < fields.length; index++) {
    expect(matchesRuntimeEnvironment([...image, ...fields.filter((_, i) => i !== index)], image, labels, deploymentId, "application")).toBe(false);
  }
  for (const field of fields.slice(0, 5)) {
    expect(matchesRuntimeEnvironment([...image, ...fields.map(value => value === field ? `${value}-changed` : value)], image, labels, deploymentId, "application")).toBe(false);
  }
});
test("rejects credentials, executable overrides, duplicates, malformed keys and malformed server addresses", () => {
  const valid = [...image, ...metadata("application")];
  for (const addition of ["DATABASE_URL=secret", "NODE_OPTIONS=--require=/tmp/code", "COOLIFY_UNKNOWN=value", "PATH=/other", "=bad", "BAD-KEY=value"]) {
    expect(matchesRuntimeEnvironment([...valid, addition], image, labels, deploymentId, "application")).toBe(false);
  }
  expect(matchesRuntimeEnvironment(valid, image, {}, deploymentId, "application")).toBe(false);
  expect(matchesRuntimeEnvironment(valid.map(value => value.startsWith("COOLIFY_SERVER_IP=") ? "COOLIFY_SERVER_IP=https://example.com" : value), image, labels, deploymentId, "application")).toBe(false);
  expect(matchesRuntimeEnvironment(valid.map(value => value.startsWith("COOLIFY_PROJECT_NAME=") ? "COOLIFY_PROJECT_NAME=bad\nname" : value), image, labels, deploymentId, "application")).toBe(false);
  expect(matchesRuntimeEnvironment(valid.filter(value => value !== image[0]), image, labels, deploymentId, "application")).toBe(false);
});

test("accepts DNS server metadata without allowing URLs or connection syntax", () => {
  const check = (address: string): boolean => matchesRuntimeEnvironment(
    [...image, ...metadata("application").map(value => value.startsWith("COOLIFY_SERVER_IP=") ? `COOLIFY_SERVER_IP=${address}` : value)],
    image, labels, deploymentId, "application");
  for (const address of ["host.docker.internal", "server.example.com", "localhost", "10.0.2.15", "::1"]) expect(check(address)).toBe(true);
  for (const address of ["", "https://host", "host:22", "user@host", "host..internal", "-host", "host-", "host/path", "host name", "host\nname", "a".repeat(64), Array(5).fill("a".repeat(63)).join(".")]) expect(check(address)).toBe(false);
});


test("relay route metadata must match the independent route and never applies to applications", () => {
  const base = [...image, ...metadata("ingress")];
  const route = ["COOLIFY_URL=http://team.localhost", "COOLIFY_FQDN=team.localhost"];
  const check = (fields: string[], expected = "http://team.localhost/", service: "application" | "ingress" = "ingress"): boolean =>
    matchesRuntimeEnvironment([...base, ...fields], image, labels, deploymentId, service, expected);
  expect(check(route)).toBe(true);
  expect(check(route, "http://other.localhost")).toBe(false);
  expect(check(route, "http://user:password@team.localhost")).toBe(false);
  expect(check(route, "http://team.localhost/path")).toBe(false);
  expect(check(route, "http://team.localhost", "application")).toBe(false);
  expect(check(route.slice(0, 1))).toBe(false);
  expect(check(route.slice(1))).toBe(false);
  expect(check([...route, "DATABASE_URL=secret"])).toBe(false);
  expect(matchesRuntimeEnvironment([...base, ...route], image, labels, deploymentId, "ingress")).toBe(false);
});

test("generated ingress variables must match the independently verified domain and fixed port", () => {
  const generated = [
    "SERVICE_URL_INGRESS=http://team.localhost",
    "SERVICE_FQDN_INGRESS=team.localhost",
    "SERVICE_URL_INGRESS_3000=http://team.localhost:3000",
    "SERVICE_FQDN_INGRESS_3000=team.localhost:3000",
  ];
  const ingressSlash = generated.map((value) =>
    value.startsWith("SERVICE_URL_INGRESS_3000=")
      ? "SERVICE_URL_INGRESS_3000=/"
      : value,
  );
  const check = (
    values: string[],
    service: "ingress" | "application" = "ingress",
    route?: string,
  ): boolean =>
    matchesRuntimeEnvironment(
      [...image, ...metadata(service), ...values],
      image,
      labels,
      deploymentId,
      service,
      route,
    );

  // Ingress accepts both full :3000 URL and literal "/" when expectedRoute is verified.
  expect(check(generated, "ingress", "http://team.localhost/")).toBe(true);
  expect(check(ingressSlash, "ingress", "http://team.localhost/")).toBe(true);
  expect(check(generated, "ingress")).toBe(false);
  expect(check(ingressSlash, "ingress")).toBe(false);
  expect(check(generated, "ingress", "http://other.localhost/")).toBe(false);
  for (let index = 0; index < generated.length; index++) {
    expect(
      check(
        generated.map((value, i) => (i === index ? `${value}/wrong` : value)),
        "ingress",
        "http://team.localhost/",
      ),
    ).toBe(false);
  }

  // Application receives all four Coolify generated vars cleanly with or without expectedRoute.
  expect(check(generated, "application", "http://team.localhost/")).toBe(true);
  expect(check(generated, "application")).toBe(true);
  expect(check(generated, "application", "http://other.localhost/")).toBe(false);
  expect(check(ingressSlash, "application", "http://team.localhost/")).toBe(false);
  expect(check(ingressSlash, "application")).toBe(false);
  expect(check(generated.slice(0, 3), "application")).toBe(false);
  expect(
    check(
      [...generated, "COOLIFY_URL=http://team.localhost"],
      "application",
      "http://team.localhost/",
    ),
  ).toBe(false);
  expect(
    check(
      [...generated, "COOLIFY_FQDN=team.localhost"],
      "application",
      "http://team.localhost/",
    ),
  ).toBe(false);
  for (const invalidUrl of [
    "https://user:pass@team.localhost",
    "http://team.localhost/path",
    "http://team.localhost:8080",
    "not-a-url",
  ]) {
    expect(
      check(
        generated.map((value) =>
          value.startsWith("SERVICE_URL_INGRESS=")
            ? `SERVICE_URL_INGRESS=${invalidUrl}`
            : value,
        ),
        "application",
      ),
    ).toBe(false);
  }
  expect(
    check(
      generated.map((value) =>
        value.startsWith("SERVICE_FQDN_INGRESS=")
          ? "SERVICE_FQDN_INGRESS=other.localhost"
          : value,
      ),
      "application",
    ),
  ).toBe(false);
  expect(
    check([...generated, "SERVICE_URL_APPLICATION=http://team.localhost"], "ingress", "http://team.localhost/"),
  ).toBe(false);
  expect(
    check([...generated, "SERVICE_URL_INGRESS_4000=http://team.localhost:4000"], "application"),
  ).toBe(false);
});
