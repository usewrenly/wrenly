import { expect, test } from "bun:test";
import {
  createGitHubConnectionHandlers,
  type GitHubConnectionService,
} from "../http";
const principal = {
  userId: "owner",
  sessionId: "session",
  revision: crypto.randomUUID(),
};
function fixture(authenticated = true) {
  const calls: string[] = [];
  const service: GitHubConnectionService = {
    status: async () => ({ connected: false }),
    begin: async () => {
      calls.push("start");
      return { kind: "authorization" };
    },
    complete: async () => {
      calls.push("complete");
    },
    disconnect: async () => {
      calls.push("disconnect");
    },
    repositories: async () => ({ repositories: [] }),
  };
  return {
    calls,
    service,
    handlers: createGitHubConnectionHandlers({
      webUrl: "https://instance.example",
      principal: async () => (authenticated ? principal : null),
      service,
    }),
  };
}
function start(
  origin = "https://instance.example",
  body: unknown = { action: "connect" },
): Request {
  return new Request("https://instance.example/api/source/github/start", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
test("session, trusted origin and strict bounds precede source side effects", async () => {
  const anonymous = fixture(false);
  expect((await anonymous.handlers.start(start())).status).toBe(401);
  expect(anonymous.calls).toEqual([]);
  const f = fixture();
  expect((await f.handlers.start(start("https://evil.example"))).status).toBe(
    403,
  );
  expect(
    (
      await f.handlers.start(
        start(undefined, { action: "connect", userId: "someone-else" }),
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await f.handlers.start(
        start(undefined, { action: "register", name: "x".repeat(3000) }),
      )
    ).status,
  ).toBe(400);
  expect(f.calls).toEqual([]);
  expect((await f.handlers.start(start())).status).toBe(200);
  expect(f.calls).toEqual(["start"]);
});
test("callbacks remove codes from the URL and return only a fixed outcome", async () => {
  const f = fixture(),
    state = "s".repeat(43),
    code = "c".repeat(40);
  const response = await f.handlers.authorizationCallback(
    new Request(
      `https://instance.example/api/source/github/authorization/callback?state=${state}&code=${code}`,
    ),
  );
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(
    "https://instance.example/settings/connections?github=connected",
  );
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(f.calls).toEqual(["complete"]);
  const duplicate = await f.handlers.authorizationCallback(
    new Request(
      `https://instance.example/callback?state=${state}&state=${state}&code=${code}`,
    ),
  );
  expect(duplicate.headers.get("location")).toEndWith("github=failed");
  expect(f.calls).toEqual(["complete"]);
  f.service.complete = async () => {
    throw new Error("private-provider-response");
  };
  const failed = await f.handlers.authorizationCallback(
    new Request(
      `https://instance.example/callback?state=${state}&code=${code}`,
    ),
  );
  expect(await failed.text()).not.toContain("private-provider-response");
  expect(failed.headers.get("location")).toEndWith("github=failed");
});

test("import review and confirmation enforce session and origin before reading source or admitting a project", async () => {
  const f = fixture();
  f.service.prepareImport = async (_principal, input) => {
    f.calls.push("review");
    return input;
  };
  f.service.confirmImport = async (_principal, input) => {
    f.calls.push("confirm");
    return input;
  };
  expect(
    (await f.handlers.prepareImport(start("https://evil.example", {}))).status,
  ).toBe(403);
  expect(f.calls).toEqual([]);
  expect(
    (
      await f.handlers.prepareImport(
        start("https://instance.example", { repositoryId: "12" }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await f.handlers.confirmImport(
        start("https://instance.example", { reviewId: "review" }),
      )
    ).status,
  ).toBe(200);
  expect(f.calls).toEqual(["review", "confirm"]);
  const anonymous = fixture(false);
  expect((await anonymous.handlers.confirmImport(start())).status).toBe(401);
});

test("import policy and provider failures return actionable JSON without remote content", async () => {
  const { SourceControlError, GitHubRequestError } =
    await import("@wrenly/source-control");
  for (const error of [
    new SourceControlError("invalid_content"),
    new GitHubRequestError("http_error", 404),
    new Error("private fixture detail"),
  ]) {
    const f = fixture();
    f.service.prepareImport = async () => {
      throw error;
    };
    const response = await f.handlers.prepareImport(start());
    const body = (await response.json()) as { error: string };
    expect(response.status).toBe(
      error instanceof SourceControlError
        ? 400
        : error instanceof GitHubRequestError
          ? 502
          : 503,
    );
    expect(body.error).not.toContain("private fixture detail");
    expect(body.error).toContain(
      error instanceof SourceControlError
        ? "asset"
        : error instanceof GitHubRequestError
          ? "branch"
          : "Reload",
    );
  }
});

test("size_limit errors expose measured vs limit details and Settings hint, and updateLimits enforces origin and auth", async () => {
  const { SourceControlError } = await import("@wrenly/source-control");
  const f = fixture();
  f.service.prepareImport = async () => {
    throw new SourceControlError(
      "size_limit",
      "public/hero.png",
      20 * 1024 * 1024,
      12 * 1024 * 1024,
    );
  };
  const errRes = await f.handlers.prepareImport(start());
  expect(errRes.status).toBe(400);
  const errBody = (await errRes.json()) as { error: string };
  expect(errBody.error).toContain("20.0 MB used vs 12.0 MB limit");
  expect(errBody.error).toContain("Settings → Connections → GitHub");

  f.service.updateLimits = async (_principal, input) => {
    f.calls.push("updateLimits");
    return input;
  };
  const denied = await f.handlers.updateLimits!(
    start("https://evil.example", { preset: "large" }),
  );
  expect(denied.status).toBe(403);
  const ok = await f.handlers.updateLimits!(
    start("https://instance.example", { preset: "large" }),
  );
  expect(ok.status).toBe(200);
  expect(f.calls).toContain("updateLimits");
});

test("timed-out GitHub reads return HTTP 504 with actionable directory guidance", async () => {
  const { GitHubRequestError } = await import("@wrenly/source-control");
  const f = fixture();
  f.service.prepareImport = async () => {
    throw new GitHubRequestError("request_failed", undefined, true);
  };
  const response = await f.handlers.prepareImport(start());
  expect(response.status).toBe(504);
  const body = (await response.json()) as { error: string };
  expect(body.error).toContain("timed out");
  expect(body.error).toContain("Application directory");
});

test("bind review and branch listing endpoints enforce auth, origin and forward queries cleanly", async () => {
  const f = fixture();
  f.service.prepareBind = async (_principal, input) => {
    f.calls.push("prepareBind");
    return input;
  };
  f.service.branches = async (_principal, repositoryId) => {
    f.calls.push(`branches:${repositoryId}`);
    return { defaultBranch: "main", branches: ["main", "dev-01"], empty: false };
  };

  expect(
    (await f.handlers.prepareBind!(start("https://evil.example", {}))).status,
  ).toBe(403);
  expect(f.calls).toEqual([]);

  const bindOk = await f.handlers.prepareBind!(
    start("https://instance.example", {
      repositoryId: "12",
      ref: "main",
      stack: "laravel",
    }),
  );
  expect(bindOk.status).toBe(200);

  const branchesRes = await f.handlers.branches!(
    new Request("https://instance.example/api/source/github/branches?repositoryId=12", {
      headers: { authorization: "owner" },
    }),
  );
  expect(branchesRes.status).toBe(200);
  expect(await branchesRes.json()).toEqual({
    defaultBranch: "main",
    branches: ["main", "dev-01"],
    empty: false,
  });

  const unauthBranches = await fixture(false).handlers.branches!(
    new Request("https://instance.example/api/source/github/branches?repositoryId=12"),
  );
  expect(unauthBranches.status).toBe(401);
  expect(f.calls).toEqual(["prepareBind", "branches:12"]);
});
