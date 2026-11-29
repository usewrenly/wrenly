import { describe, expect, test } from "bun:test";
import {
  executeClaimedBuild,
  type BuildExecutorDependencies,
} from "../../execution/build-executor";
import type {
  BuildClaim,
  BuildProgress,
} from "../../persistence/build-job-store";
import type { AgentInput } from "../../../mcp/agent-client";
import { laravelFixture } from "../../../../../../../packages/sandbox/tests/laravel-fixture";
import { BuildExecutionInterruptedError } from "../../execution/build-interruption";
import { McpGenerationToolError } from "../../../mcp/mcp-generation";

test("unknown database work stops repair and preserves the interruption identity", async () => {
  const f = fixture();
  f.claim.input.databaseV1 = {
    version: 1,
    environment: "development",
    resourceId: crypto.randomUUID(),
    resourceRevision: crypto.randomUUID(),
  };
  f.dependencies.validate = async () => {
    throw new BuildExecutionInterruptedError();
  };
  await expect(
    executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies),
  ).rejects.toBeInstanceOf(BuildExecutionInterruptedError);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]?.prompt).toContain("managed Development PostgreSQL");
  expect(f.requests[0]?.prompt).not.toContain(
    f.claim.input.databaseV1.resourceId,
  );
});

function fixture(): {
  claim: BuildClaim;
  dependencies: BuildExecutorDependencies;
  events: BuildProgress[];
  requests: AgentInput[];
} {
  const claim: BuildClaim = {
    buildId: "build",
    projectId: "project",
    token: "token",
    input: {
      prompt: "Add search",
      stack: "nextjs",
      model: "saved-model",
      provider: "saved-provider",
      previousFiles: [{ path: "package.json", content: '{"original":true}' }],
      previousErrors: ["Saved failure"],
    },
  };
  const events: BuildProgress[] = [];
  const requests: AgentInput[] = [];
  const dependencies: BuildExecutorDependencies = {
    generate: async (_stack, input) => {
      requests.push(input);
      return { files: [{ path: "package.json", content: '{"new":true}' }] };
    },
    validate: async () => ({ success: true, output: "Compiled" }),
    progress: async (_claim, event) => {
      events.push(event);
    },
  };
  return { claim, dependencies, events, requests };
}

describe("claimed build attempts", () => {
  test("Laravel repairs keep complete source in the versioned editing contract", async () => {
    const f = fixture();
    f.claim.input.stack = "laravel";
    f.claim.input.previousFiles = laravelFixture();
    f.dependencies.generate = async (_stack, input) => {
      f.requests.push(input);
      return { files: laravelFixture() };
    };
    let validations = 0;
    f.dependencies.validate = async () =>
      ++validations === 1
        ? { success: false, output: "Invalid Blade directive" }
        : { success: true, output: "Rendered" };
    expect(
      (
        await executeClaimedBuild(
          f.claim,
          new AbortController().signal,
          f.dependencies,
        )
      ).status,
    ).toBe("success");
    expect(f.requests).toHaveLength(2);
    expect(
      f.requests.every(
        (request) => request.previousFiles?.length === laravelFixture().length,
      ),
    ).toBe(true);
    expect(f.requests.every((request) => request.prompt === "Add search")).toBe(
      true,
    );
    expect(f.requests[1]?.previousErrors.at(-1)).toContain(
      "Invalid Blade directive",
    );
  });
  test("uses immutable saved settings and source, persisting source before validation", async () => {
    const f = fixture();
    f.dependencies.validate = async () => {
      expect(f.events.some((event) => event.type === "file_tree")).toBe(true);
      return { success: true, output: "Compiled" };
    };
    expect(
      await executeClaimedBuild(
        f.claim,
        new AbortController().signal,
        f.dependencies,
      ),
    ).toEqual({ status: "success" });
    expect(f.requests[0]?.model).toBe("saved-model");
    expect(f.requests[0]?.provider).toBe("saved-provider");
    expect(f.requests[0]?.prompt).toBe("Add search");
    expect(f.requests[0]?.previousFiles?.[0]?.content).toContain("original");
    expect(f.requests[0]?.previousErrors).toEqual(["Saved failure"]);
    expect(f.claim.input.previousErrors).toEqual(["Saved failure"]);
  });
  test("repair receives current generated source and compiler output", async () => {
    const f = fixture();
    let attempts = 0;
    f.dependencies.validate = async () =>
      ++attempts === 1
        ? {
            success: false,
            output: "Missing component",
            error: "Compiler failed",
          }
        : { success: true, output: "Compiled" };
    expect(
      (
        await executeClaimedBuild(
          f.claim,
          new AbortController().signal,
          f.dependencies,
        )
      ).status,
    ).toBe("success");
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.previousFiles?.[0]?.content).toContain("new");
    expect(f.requests[1]?.previousFiles?.[0]?.content).not.toContain(
      "original",
    );
    expect(f.requests[1]?.previousErrors.at(-1)).toContain("Missing component");
  });
  test("caps attempts and preserves diagnostic progress for all failures", async () => {
    const f = fixture();
    f.dependencies.validate = async () => ({
      success: false,
      output: "Compiler detail",
      error: "Failed",
    });
    const result = await executeClaimedBuild(
      f.claim,
      new AbortController().signal,
      f.dependencies,
    );
    expect(result.status).toBe("failed");
    expect(f.requests).toHaveLength(3);
    expect(f.events.filter((event) => event.type === "log_line")).toHaveLength(
      3,
    );
  });
  test("malformed generation is repairable but never reaches the sandbox", async () => {
    const f = fixture();
    let generations = 0;
    let validations = 0;
    f.dependencies.generate = async () => {
      generations++;
      return { files: [{ path: "readme.md", content: "No package manifest" }] };
    };
    f.dependencies.validate = async () => {
      validations++;
      return { success: true, output: "" };
    };
    expect(
      (
        await executeClaimedBuild(
          f.claim,
          new AbortController().signal,
          f.dependencies,
        )
      ).status,
    ).toBe("failed");
    expect(generations).toBe(3);
    expect(validations).toBe(0);
  });
  test("failed persistence never causes another model call", async () => {
    const f = fixture();
    f.dependencies.progress = async (_claim, event) => {
      if (event.type === "file_tree") throw new Error("Database unavailable");
    };
    await expect(
      executeClaimedBuild(
        f.claim,
        new AbortController().signal,
        f.dependencies,
      ),
    ).rejects.toThrow("Database unavailable");
    expect(f.requests).toHaveLength(1);
  });
  test("abort prevents further attempts and propagates through the same signal", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.dependencies.generate = async (_stack, _input, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error("Cancelled"));
      throw signal.reason;
    };
    await expect(
      executeClaimedBuild(f.claim, controller.signal, f.dependencies),
    ).rejects.toThrow("Cancelled");
    expect(f.events.filter((event) => event.type === "status")).toHaveLength(1);
  });
  test("validation success remains success when cancellation arrives at completion", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.dependencies.validate = async () => {
      controller.abort(new Error("Late cancel"));
      return { success: true, output: "Compiled" };
    };
    expect(
      await executeClaimedBuild(f.claim, controller.signal, f.dependencies),
    ).toEqual({ status: "success" });
  });
  test("streamed validation output is not appended again in the terminal summary", async () => {
    const f = fixture();
    f.dependencies.streamsValidationLogs = true;
    await executeClaimedBuild(
      f.claim,
      new AbortController().signal,
      f.dependencies,
    );
    const diagnostics = f.events.filter((event) => event.type === "log_line");
    expect(diagnostics).toHaveLength(1);
    expect(JSON.stringify(diagnostics)).not.toContain("Compiled");
    expect(JSON.stringify(diagnostics)).toContain("Sandbox succeeded");
  });
  test("unexpected sandbox errors stop retries until scheduler cleanup", async () => {
    const f = fixture();
    f.dependencies.validate = async () => {
      throw new Error("Container status unknown");
    };
    await expect(
      executeClaimedBuild(
        f.claim,
        new AbortController().signal,
        f.dependencies,
      ),
    ).rejects.toThrow("safely");
    expect(f.requests).toHaveLength(1);
  });
  test("non-retryable provider errors stop immediately after one attempt", async () => {
    const f = fixture();
    let generations = 0;
    f.dependencies.generate = async (_stack, input) => {
      generations++;
      f.requests.push(input);
      throw new McpGenerationToolError(
        "provider_rate_limited",
        "The model provider rate-limited this request (HTTP 429 — token or request limit reached).",
        false,
      );
    };
    const outcome = await executeClaimedBuild(
      f.claim,
      new AbortController().signal,
      f.dependencies,
    );
    expect(outcome.status).toBe("failed");
    expect(outcome).toHaveProperty("error", expect.stringContaining("rate-limited"));
    expect(generations).toBe(1);
    expect(f.requests).toHaveLength(1);
  });
});

test("actual generation boundaries preserve attempt identity and persistence failures never become model repairs", async () => {
  const f = fixture();
  expect(
    (
      await executeClaimedBuild(
        f.claim,
        new AbortController().signal,
        f.dependencies,
      )
    ).status,
  ).toBe("success");
  expect(f.events.filter((event) => event.type === "activity_v1")).toEqual([
    {
      type: "activity_v1",
      attempt: 1,
      operation: "generation",
      state: "started",
    },
    {
      type: "activity_v1",
      attempt: 1,
      operation: "generation",
      state: "completed",
    },
    {
      type: "activity_v1",
      attempt: 1,
      operation: "source",
      state: "completed",
    },
  ]);
  const failing = fixture();
  failing.dependencies.progress = async (_claim, event) => {
    if (event.type === "activity_v1" && event.state === "completed")
      throw new Error("Lost persistence");
  };
  await expect(
    executeClaimedBuild(
      failing.claim,
      new AbortController().signal,
      failing.dependencies,
    ),
  ).rejects.toThrow("Lost persistence");
  expect(failing.requests).toHaveLength(1);
});

describe("exact imported source validation", () => {
  test("validates once without asking a model to rewrite the imported files", async () => {
    const f = fixture();
    f.claim.input.sourceValidationV1 = { version: 1, commitId: "a".repeat(40) };
    let validations = 0;
    f.dependencies.validate = async files => { validations++; expect(files).toEqual(f.claim.input.previousFiles); return { status: undefined, success: true, output: "Checked" }; };
    expect(await executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies)).toEqual({ status: "success" });
    expect(validations).toBe(1);
    expect(f.requests).toHaveLength(0);
    expect(f.events.some(event => event.type === "file_tree")).toBe(true);
  });
  test("compiler failure preserves source and never enters the generation repair loop", async () => {
    const f = fixture();
    f.claim.input.sourceValidationV1 = { version: 1, commitId: "a".repeat(40) };
    let validations = 0;
    f.dependencies.validate = async () => { validations++; return { success: false, output: "Compiler diagnostic" }; };
    const outcome = await executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies);
    expect(outcome.status).toBe("failed");
    expect(outcome).toHaveProperty("error", expect.stringContaining("files were preserved"));
    expect(validations).toBe(1);
    expect(f.requests).toHaveLength(0);
  });
  test("unconfirmed cleanup and cancellation retain the existing worker recovery boundary", async () => {
    const f = fixture();
    f.claim.input.sourceValidationV1 = { version: 1, commitId: "a".repeat(40) };
    f.dependencies.validate = async () => { throw new BuildExecutionInterruptedError(); };
    await expect(executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies)).rejects.toBeInstanceOf(BuildExecutionInterruptedError);
    const controller = new AbortController(); controller.abort(new Error("Stopped"));
    await expect(executeClaimedBuild(f.claim, controller.signal, f.dependencies)).rejects.toThrow("Stopped");
    expect(f.requests).toHaveLength(0);
  });
});

test("saved references resolve once and remain identical through repair attempts", async () => {
  const f = fixture();
  f.claim.input.attachmentsV1 = { version: 1, files: [{ id: crypto.randomUUID(), objectId: crypto.randomUUID(), name: "reference.txt", mediaType: "text/plain", byteLength: 1, sha256: "a".repeat(64) }] };
  let resolutions = 0;
  const payload = { version: 1 as const, files: [{ mediaType: "text/plain" as const, dataBase64: "YQ==", sha256: "a".repeat(64) }] };
  f.dependencies.resolveAttachments = async snapshot => { expect(snapshot.files[0]?.id).toBe(f.claim.input.attachmentsV1?.files[0]?.id); resolutions++; return payload; };
  let validations = 0;
  f.dependencies.validate = async () => (++validations === 1 ? { success: false, output: "Repair needed" } : { success: true, output: "Compiled" });
  const outcome = await executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies);
  expect(outcome.status).toBe("success");
  expect(resolutions).toBe(1);
  expect(f.requests).toHaveLength(2);
  expect(f.requests.every(request => request.attachments_v1 === payload)).toBe(true);
});
test("missing reference resolution stops before inference instead of dropping files", async () => {
  const f = fixture();
  f.claim.input.attachmentsV1 = { version: 1, files: [{ id: crypto.randomUUID(), objectId: crypto.randomUUID(), name: "reference.txt", mediaType: "text/plain", byteLength: 1, sha256: "a".repeat(64) }] };
  await expect(executeClaimedBuild(f.claim, new AbortController().signal, f.dependencies)).rejects.toThrow("No attachment was dropped");
  expect(f.requests).toHaveLength(0);
});

test("official inspection reaches only the next repair of the matching source", async () => {
  const { runtimeErrorsReport, frameworkSourceHash } =
    await import("@wrenly/inference/framework-tooling");
  const f = fixture();
  let calls = 0;
  f.dependencies.validate = async (files) =>
    ++calls === 1
      ? {
          success: false,
          output: "Compiler error",
          frameworkInspection: runtimeErrorsReport(
            {
              framework: "nextjs",
              sourceHash: frameworkSourceHash(files),
              toolchainHash: "b".repeat(64),
            },
            ["Known framework error"],
          ),
        }
      : { success: true, output: "Compiled" };
  expect(
    (
      await executeClaimedBuild(
        f.claim,
        new AbortController().signal,
        f.dependencies,
      )
    ).status,
  ).toBe("success");
  expect(f.requests[0]?.framework_inspection_v1).toBeUndefined();
  expect(f.requests[1]?.framework_inspection_v1?.facts).toEqual({
    errors: ["Known framework error"],
  });
  const stale = fixture();
  stale.dependencies.validate = async () => ({
    success: false,
    output: "Error",
    frameworkInspection: runtimeErrorsReport(
      {
        framework: "nextjs",
        sourceHash: "c".repeat(64),
        toolchainHash: "b".repeat(64),
      },
      [],
    ),
  });
  await expect(
    executeClaimedBuild(
      stale.claim,
      new AbortController().signal,
      stale.dependencies,
    ),
  ).rejects.toThrow("does not match");
  expect(stale.requests).toHaveLength(1);
});
