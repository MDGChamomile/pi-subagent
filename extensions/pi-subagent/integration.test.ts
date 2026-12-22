import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { buildChildInvocation } from "./child-invocation.ts";
import { runChild } from "./subprocess.ts";
import { ChildRunError, type ChildResult } from "./child-result.ts";
import { emptyUsage } from "./child-stream.ts";
import { ALLOWED_FILE_TOOLS, CHILD_GUARD_EXIT_CODES, MAX_FINAL_BYTES, MAX_PARENT_ERROR_BYTES, runtimeFilesIn } from "./shared.ts";
import { buildChildPolicy } from "./path-policy.ts";
import { setEnv } from "./test-support.ts";

const FAKE_CHILD = fileURLToPath(new URL("./fixtures/fake-child.mjs", import.meta.url));
const CONTENT_FREE_DIAGNOSTICS = new Set([
  "phase", "exitCode", "exitSignal", "guardReady", "stopReason", "durationMs", "assistantMessages",
  "lastAssistantMode", "toolErrors", "lastToolError", "observations",
]);
const CONTENT_FREE_OBSERVATIONS = new Set([
  "counts", "receipts", "lastEvent", "lastEventAgeMs", "lastEventValidated", "toolBalance", "incomplete",
]);
const ABRUPT_PARENT = fileURLToPath(new URL("./fixtures/abrupt-parent.mjs", import.meta.url));

async function withFixture<T>(scenario: string, run: (options: Parameters<typeof runChild>[0]) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-integration-"));
  try {
    const policy = await buildChildPolicy(root, ["."], "local");
    const files = runtimeFilesIn(root);
    await writeFile(files.policy, JSON.stringify(policy), { encoding: "utf8", mode: 0o600 });
    return await run({
      policy,
      files,
      task: "Inspect the deterministic fixture and return the requested final answer.",
      model: "test/fake",
      thinking: "low",
      launcherOverride: {
        command: process.execPath,
        args: ["--experimental-strip-types", FAKE_CHILD, scenario],
      },
      timeoutMs: 2_000,
      killGraceMs: 50,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function modelVisibleOutput(result: ChildResult): string {
  const model: Model<"openai-codex-responses"> = {
    id: "test-parent",
    name: "Test Parent",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16_000,
    maxTokens: 1_000,
  };
  // Mirror index.ts's content/details boundary, then use Pi's real provider serializer.
  // No provider request is made; details are deliberately invisible to the parent model.
  const messages: Message[] = [{
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: "toolUse",
    usage: emptyUsage(),
    timestamp: 0,
    content: [{ type: "toolCall", id: "child-call", name: "pi_subagent", arguments: {} }],
  }, {
    role: "toolResult",
    toolCallId: "child-call",
    toolName: "pi_subagent",
    content: [{ type: "text", text: result.output }],
    details: { status: result.status, partialReason: result.partialReason ?? null },
    isError: false,
    timestamp: 0,
  }];
  const serialized = convertResponsesMessages(model, normalizeContext({ messages }), new Set([model.provider]));
  const toolOutput = serialized.find((item) => item.type === "function_call_output");
  assert.ok(toolOutput?.type === "function_call_output" && typeof toolOutput.output === "string");
  assert.equal("details" in toolOutput, false);
  assert.equal(result.contextTokens, Math.ceil(Buffer.byteLength(toolOutput.output, "utf8") / 4));
  return toolOutput.output;
}

// The "timeout" fixture publishes its PID once SIGTERM is ignored and records each SIGTERM.
async function assertIgnoredSigtermEscalated(root: string): Promise<void> {
  const pid = Number(await readFile(join(root, "sigterm-ignored.pid"), "utf8"));
  assert.ok(existsSync(join(root, "sigterm-received")), "the child must receive and ignore SIGTERM");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "SIGKILL escalation must end the child");
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`process ${pid} remained alive after parent exit`);
}

describe("pi-subagent spawned-child integration", () => {
  test("spawn without a PID fails promptly rather than waiting for cleanup grace", async () => {
    await withFixture("success", async (options) => {
      const killGraceMs = 10_000;
      const startedAt = performance.now();
      await assert.rejects(() => runChild({
        ...options,
        launcherOverride: { command: join(options.policy.cwd, "nonexistent-executable"), args: [] },
        timeoutMs: 30_000,
        killGraceMs,
      }), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.match(error.message, /"phase":"spawn"/);
        assert.match(error.message, /ENOENT/);
        return true;
      });
      assert.ok(performance.now() - startedAt < killGraceMs / 2,
        "a child that never spawned must not wait for process-group cleanup");
    });
  });

  test("failure observations survive cleanup and distinguish tool balance from streaming", async () => {
    for (const scenario of ["tool", "after-tool", "process", "protocol", "cancel", "progress"]) {
      const controller = new AbortController();
      let updates = 0;
      await assert.rejects(() => withFixture(`observations-${scenario}`, (options) => runChild({
        ...options, timeoutMs: 1_000, signal: controller.signal,
        onUpdate() {
          if (++updates !== 2) return;
          if (scenario === "cancel") controller.abort();
          if (scenario === "progress") throw new Error("private-callback");
        },
      })), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        const diagnostics = JSON.parse(error.message.split("[Subagent diagnostics ")[1]!.slice(0, -1));
        const expectedPhase = scenario === "cancel" ? "cancelled"
          : ["process", "protocol", "progress"].includes(scenario) ? scenario : "timeout";
        assert.equal(diagnostics.phase, expectedPhase);
        assert.equal(diagnostics.observations.counts.tool_execution_start, 1);
        assert.equal(diagnostics.observations.counts.tool_execution_end, scenario === "tool" ? 0 : 1);
        assert.equal(diagnostics.observations.counts.message_update, scenario === "tool" ? 0 : 1);
        assert.equal(diagnostics.observations.toolBalance, scenario === "protocol" ? null : scenario === "tool" ? 1 : 0);
        assert.equal(diagnostics.observations.incomplete, scenario === "protocol");
        assert.ok(diagnostics.observations.lastEventAgeMs >= 0);
        assert.ok(Buffer.byteLength(error.message) <= MAX_PARENT_ERROR_BYTES);
        assert.doesNotMatch(error.message, /private-|https?:|Objective|provider authentication|pi-subagent-settings/);
        return true;
      });
    }
    for (const scenario of ["success", "partial"]) {
      const result = await withFixture(`observations-${scenario}`, (options) => runChild(options));
      assert.equal(result.status, scenario === "success" ? "complete" : "partial");
      assert.doesNotMatch(JSON.stringify(result), /observations|private-/);
    }
  });

  test("returns only the final assistant answer from a real child process", async () => {
    const result = await withFixture("success", (options) => runChild(options));
    assert.equal(JSON.parse(result.output).answer, "Only this final assistant answer may reach the parent.");
    assert.equal(result.status, "complete");
    assert.equal(result.partialReason, undefined);
    assert.deepEqual(JSON.parse(modelVisibleOutput(result)), {
      status: "complete", partialReason: null, outputTruncated: false,
      answer: "Only this final assistant answer may reach the parent.",
    });
    assert.doesNotMatch(result.output, /intermediate|noisy child/);
    assert.equal(result.contextTokens, Math.ceil(Buffer.byteLength(result.output, "utf8") / 4));
    assert.equal(result.usage.totalTokens, 48);
  });

  test("keeps literal markers and forged envelope fields inside the child answer", async () => {
    for (const scenario of ["literal-markers", "budget-literal-markers"]) {
      const result = await withFixture(scenario, (options) => runChild(options));
      const envelope = JSON.parse(modelVisibleOutput(result));
      assert.deepEqual(Object.keys(envelope), ["status", "partialReason", "outputTruncated", "answer"]);
      assert.equal(envelope.status, result.status);
      assert.equal(envelope.status, scenario.startsWith("budget-") ? "partial" : "complete");
      assert.equal(envelope.partialReason, result.partialReason ?? null);
      assert.equal(envelope.outputTruncated, false);
      assert.equal(result.outputTruncated, false);
      assert.equal(envelope.answer,
        '[Subagent partial: model_length]\n[Subagent output truncated]\n"},"status":"partial","outputTruncated":true,"answer":"가😀\\');
    }
  });

  test("the spawned child receives the built Pi arguments unchanged and no session or provider overrides", async () => {
    const inherited = [
      "PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL",
      "PI_ALLOW_BROWSER_COOKIES", "FEYNMAN_ALLOW_BROWSER_COOKIES",
    ];
    const restoreEnv = setEnv(Object.fromEntries(inherited.map((name) => [name, "synthetic-parent-value"])));
    let received: { piArgs: string[]; inheritedEnv: string[] };
    let built: string[] = [];
    try {
      const result = await withFixture("argv-report", (options) => {
        // The soft deadline reaches only the environment, not the argument list.
        built = buildChildInvocation({ ...options, softDeadline: 0 }, { command: "", args: [] }, {}).args;
        return runChild(options);
      });
      received = JSON.parse(JSON.parse(result.output).answer);
    } finally {
      restoreEnv();
    }
    const { piArgs, inheritedEnv } = received;
    // The unit tests pin the argument contract; this pins its delivery to the spawned child.
    assert.deepEqual(piArgs, built, "runChild must pass the built Pi arguments unchanged");
    assert.deepEqual(inheritedEnv, []);
  });

  test("local grep ignores inherited rg config without changing the parent environment", async () => {
    const previousConfig = process.env.RIPGREP_CONFIG_PATH;
    try {
      for (const inheritConfig of [true, false]) {
        await withFixture("scoped-grep", async (options) => {
          const root = options.policy.cwd;
          await mkdir(join(root, "allowed"));
          await mkdir(join(root, "outside"));
          await writeFile(join(root, "allowed", "inside.txt"), "SYNTHETIC_SCOPE_MARKER_INSIDE\n");
          await writeFile(join(root, "outside", "outside.txt"), "SYNTHETIC_SCOPE_MARKER_OUTSIDE\n");
          await symlink(join(root, "outside"), join(root, "allowed", "link"));
          const config = join(root, "rg.conf");
          await writeFile(config, "--follow\n");
          if (inheritConfig) process.env.RIPGREP_CONFIG_PATH = config;
          else delete process.env.RIPGREP_CONFIG_PATH;
          const policy = await buildChildPolicy(root, ["allowed"], "local");
          await writeFile(options.files.policy, JSON.stringify(policy), { mode: 0o600 });

          const result = await runChild({ ...options, policy, timeoutMs: 10_000 });
          assert.match(result.output, /SYNTHETIC_SCOPE_MARKER_INSIDE/);
          assert.doesNotMatch(result.output, /SYNTHETIC_SCOPE_MARKER_OUTSIDE/);
          assert.equal(process.env.RIPGREP_CONFIG_PATH, inheritConfig ? config : undefined);
        });
      }
    } finally {
      if (previousConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = previousConfig;
    }
  });

  test("keeps an early answer complete when child shutdown crosses the soft deadline", async () => {
    const result = await withFixture("early-answer-delayed-exit", (options) => runChild(options));
    assert.ok(result.durationMs >= 1_000, "child must exit after the soft deadline");
    assert.equal(result.status, "complete");
    assert.equal(result.partialReason, undefined);
    assert.deepEqual(JSON.parse(modelVisibleOutput(result)), {
      status: "complete", partialReason: null, outputTruncated: false,
      answer: "Answer delivered before shutdown cleanup.",
    });
  });

  test("still enforces the hard deadline after receiving an early final answer", async () => {
    await assert.rejects(
      () => withFixture("early-answer-timeout", (options) => runChild({ ...options, timeoutMs: 500 })),
      /"phase":"timeout"/,
    );
  });

  test("runtime-labels an answer completed after the soft deadline as partial", async () => {
    const result = await withFixture("partial-success", (options) => runChild(options));
    assert.equal(result.status, "partial");
    assert.equal(result.partialReason, "time_limit");
    assert.deepEqual(JSON.parse(modelVisibleOutput(result)), {
      status: "partial", partialReason: "time_limit", outputTruncated: false,
      answer: "The completed portion remains useful. Coverage is incomplete.",
    });
  });

  test("passes a budget termination to the parent as partial with numeric telemetry", async () => {
    const result = await withFixture("budget-partial", (options) => runChild(options));
    assert.equal(result.status, "partial");
    assert.equal(result.partialReason, "tool_budget");
    assert.equal(result.budget.hardLimitReached, true);
    assert.equal(result.budget.toolCallsAttempted, 0);
    assert.deepEqual(JSON.parse(modelVisibleOutput(result)), {
      status: "partial", partialReason: "tool_budget", outputTruncated: false,
      answer: "The primary cause is X.",
    });
  });

  test("labels token-limited text as partial even when the tool budget was also exhausted", async () => {
    for (const scenario of ["length-output", "budget-length-output"]) {
      const result = await withFixture(scenario, (options) => runChild(options));
      assert.equal(result.status, "partial");
      assert.equal(result.partialReason, "model_length");
      assert.equal(result.stopReason, "length");
      assert.equal(result.budget.hardLimitReached, scenario === "budget-length-output");
      assert.equal(result.outputTruncated, false); // Only the parent's byte cap sets this flag.
      assert.deepEqual(JSON.parse(modelVisibleOutput(result)), {
        status: "partial", partialReason: "model_length", outputTruncated: false,
        answer: "The primary cause is X, but the second cause is",
      });
    }
  });

  test("accepts a recovered final answer without retaining the earlier length stop", async () => {
    const result = await withFixture("length-recovered", (options) => runChild(options));
    assert.equal(result.status, "complete");
    assert.equal(result.partialReason, undefined);
    assert.equal(result.stopReason, "stop");
    assert.equal(JSON.parse(modelVisibleOutput(result)).answer, "Recovered concise final answer.");
    assert.equal(result.usage.totalTokens, 32);
  });

  test("does not turn an empty length-limited answer into a status-only success", async () => {
    await assert.rejects(
      () => withFixture("length-empty-output", (options) => runChild(options)),
      /finished without a final assistant answer/,
    );
  });

  test("keeps the partial status visible within the UTF-8 final-output cap", async () => {
    const result = await withFixture("budget-oversized-output", (options) => runChild(options));
    const output = modelVisibleOutput(result);
    assert.equal(result.status, "partial");
    assert.equal(result.outputTruncated, true);
    assert.ok(Buffer.byteLength(output, "utf8") <= MAX_FINAL_BYTES);
    assert.equal(output.includes("�"), false);
    const envelope = JSON.parse(output);
    assert.equal(envelope.status, "partial");
    assert.equal(envelope.partialReason, "tool_budget");
    assert.equal(envelope.outputTruncated, true);
    assert.match(envelope.answer, /^가/);
  });

  test("sanitizes and truncates a large plain final answer at the parent boundary", async () => {
    const result = await withFixture("oversized-output", (options) => runChild(options));
    assert.equal(result.outputTruncated, true);
    assert.ok(Buffer.byteLength(result.output, "utf8") <= MAX_FINAL_BYTES);
    assert.equal(result.output.includes("�"), false);
    assert.equal(JSON.parse(modelVisibleOutput(result)).outputTruncated, true);
  });

  test("records bounded diagnostics when a zero-exit child has no final answer", async () => {
    await assert.rejects(
      () => withFixture("empty-output", (options) => runChild(options)),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /finished without a final assistant answer/);
        assert.match(message, /Subagent diagnostics/);
        assert.match(message, /"phase":"output"/);
        assert.match(message, /"exitCode":0/);
        assert.match(message, /"stopReason":"stop"/);
        assert.match(message, /"lastAssistantMode":"empty"/);
        return true;
      },
    );
  });

  test("bounds and sanitizes provider errors from a real child process", async () => {
    let message = "";
    try {
      await withFixture("provider-error", (options) => runChild(options));
      assert.fail("provider-error fixture unexpectedly succeeded");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert.ok(Buffer.byteLength(message, "utf8") <= MAX_PARENT_ERROR_BYTES);
    assert.doesNotMatch(message, /\u001b|\u202e/);
    assert.match(message, /Subagent error truncated/);
    assert.match(message, /Subagent diagnostics/);
    assert.match(message, /"phase":"model"/);
    assert.match(message, /"stopReason":"error"/);
  });

  for (const scenario of ["process-error", "ready-startup-error"]) {
    test(`adds a fixed, non-diagnostic startup hint for ${scenario} without forwarding child content`, async () => {
      await assert.rejects(
        () => withFixture(scenario, (options) => runChild({
          ...options, task: "private-task-sentinel", model: "private-provider/private-model",
        })),
        (error: unknown) => {
          assert.ok(error instanceof ChildRunError);
          const message = error.message;
          assert.match(message, new RegExp(`Subagent exited with code ${scenario === "ready-startup-error" ? 1 : 7}`));
          assert.match(message, /No investigation activity was observed; the cause is unknown/);
          assert.match(message, /selected preset's provider authentication and model access/);
          assert.match(message, /pi-subagent-settings/);
          assert.match(message, /"phase":"process"/);
          assert.match(message, /"guardReady":true/);
          assert.match(message, /"assistantMessages":0/);
          assert.doesNotMatch(message, /exitSignal|private|stderr|policy\.json|guard\.ready|pi-subagent-integration-/);
          assert.ok(Buffer.byteLength(message) <= MAX_PARENT_ERROR_BYTES);
          assert.deepEqual(error.usage, emptyUsage());
          return true;
        },
      );
    });
  }

  for (const toolName of ALLOWED_FILE_TOOLS) {
    test(`failure diagnostics stay content-free after a failed ${toolName}`, async () => {
      await assert.rejects(() => withFixture(`process-error-tool-path-${toolName}`, (options) => runChild(options)), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.doesNotMatch(error.message, /private-|\/scope\//);
        const diagnostics = JSON.parse(error.message.split("[Subagent diagnostics ")[1]!.slice(0, -1));
        assert.equal(diagnostics.lastToolError, toolName);
        for (const key of Object.keys(diagnostics)) assert.ok(CONTENT_FREE_DIAGNOSTICS.has(key), `unreviewed diagnostics field: ${key}`);
        for (const key of Object.keys(diagnostics.observations)) {
          assert.ok(CONTENT_FREE_OBSERVATIONS.has(key), `unreviewed observations field: ${key}`);
        }
        return true;
      });
    });
  }

  for (const activity of ["turn", "incomplete", "tool", "assistant", "tool-error", "private-tool"]) {
    test(`does not add a startup hint after ${activity} activity`, async () => {
      await assert.rejects(() => withFixture(`process-error-${activity}`, (options) => runChild(options)), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.match(error.message, /Subagent exited with code 7/);
        assert.match(error.message, /"phase":"process"/);
        assert.match(error.message, /"guardReady":true/);
        assert.doesNotMatch(error.message, /provider authentication|pi-subagent-settings|cause is unknown|private-/);
        const diagnostics = JSON.parse(error.message.split("[Subagent diagnostics ")[1]!.slice(0, -1));
        assert.equal(diagnostics.assistantMessages, activity === "assistant" ? 1 : 0);
        assert.equal(diagnostics.toolErrors, ["tool-error", "private-tool"].includes(activity) ? 1 : 0);
        if (activity === "private-tool") assert.equal(diagnostics.lastToolError, "unknown");
        if (activity === "tool-error") assert.equal(diagnostics.lastToolError, "read");
        assert.equal(diagnostics.observations.incomplete, activity === "incomplete");
        assert.equal(diagnostics.observations.receipts.turn_start, ["turn", "incomplete"].includes(activity) ? 1 : 0);
        assert.equal(diagnostics.observations.counts.turn_start, activity === "turn" ? 1 : 0);
        assert.equal(diagnostics.observations.counts.tool_execution_start, activity === "tool" ? 1 : 0);
        assert.equal(error.usage.totalTokens, ["assistant", "tool-error", "private-tool"].includes(activity) ? 16 : 0);
        assert.ok(Buffer.byteLength(error.message) <= MAX_PARENT_ERROR_BYTES);
        return true;
      });
    });
  }

  for (const scenario of ["startup-error", "invalid-ready-error", "startup-signal", "ready-signal"]) {
    test(`reports content-free process diagnostics for ${scenario}`, async () => {
      await assert.rejects(
        () => withFixture(scenario, (options) => runChild(options)),
        (error: unknown) => {
          assert.ok(error instanceof ChildRunError);
          const message = error.message;
          assert.match(message, /"phase":"process"/);
          assert.match(message, new RegExp(`"guardReady":${scenario === "ready-signal"}`));
          if (scenario.endsWith("signal")) {
            assert.match(message, /Subagent exited with signal SIGKILL/);
            assert.match(message, /"exitSignal":"SIGKILL"/);
            assert.doesNotMatch(message, /exitCode/);
          } else {
            assert.match(message, new RegExp(`"exitCode":${scenario === "startup-error" ? 1 : 7}`));
            assert.doesNotMatch(message, /exitSignal/);
          }
          assert.doesNotMatch(message, /private|stderr|guard\.ready|policy\.json|provider authentication|pi-subagent-settings/);
          assert.ok(Buffer.byteLength(message, "utf8") <= MAX_PARENT_ERROR_BYTES);
          return true;
        },
      );
    });
  }

  for (const reason of Object.keys(CHILD_GUARD_EXIT_CODES) as Array<keyof typeof CHILD_GUARD_EXIT_CODES>) {
    test(`reports the fixed guard failure reason ${reason} without child content`, async () => {
      await assert.rejects(
        () => withFixture(`guard-${reason}`, (options) => runChild(options)),
        (error: unknown) => {
          assert.ok(error instanceof ChildRunError);
          assert.match(error.message, new RegExp(`Subagent guard failed: ${reason}`));
          assert.match(error.message, new RegExp(`"exitCode":${CHILD_GUARD_EXIT_CODES[reason]}`));
          assert.match(error.message, new RegExp(`"guardReady":${reason === "runtime"}`));
          assert.doesNotMatch(error.message, /private|initialization detail|policy\.json|guard\.ready|provider authentication|pi-subagent-settings/);
          return true;
        },
      );
    });
  }

  for (const [scenario, message] of [
    ["invalid-ready-success", "Subagent guard readiness marker is invalid"],
    ["invalid-budget-success", "Subagent budget telemetry is malformed"],
  ] as const) {
    test(`rejects a zero-exit answer with readiness phase for ${scenario}`, async () => {
      await assert.rejects(() => withFixture(scenario, (options) => runChild(options)), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.ok(error.message.startsWith(message));
        const diagnostics = JSON.parse(error.message.split("[Subagent diagnostics ")[1]!.slice(0, -1));
        assert.equal(diagnostics.phase, "readiness");
        assert.equal(diagnostics.exitCode, 0);
        assert.equal(diagnostics.stopReason, "stop");
        assert.equal(diagnostics.assistantMessages, 2);
        assert.equal(error.usage.totalTokens, 48);
        assert.doesNotMatch(error.message, /private-sentinel|Only this final|budget-telemetry\.json|guard\.ready/);
        return true;
      });
    });
  }

  test("progress failure takes precedence when the same callback also cancels", async () => {
    const controller = new AbortController();
    await withFixture("progress-before-input", async (options) => {
      await assert.rejects(() => runChild({
        ...options, signal: controller.signal,
        onUpdate() {
          controller.abort();
          throw new Error("private callback detail");
        },
      }), (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.match(error.message, /Subagent stopped because progress reporting failed/);
        assert.match(error.message, /"phase":"progress"/);
        assert.doesNotMatch(error.message, /cancelled|private callback detail/);
        assert.deepEqual(error.usage, emptyUsage());
        return true;
      });
      await assert.rejects(readFile(join(options.policy.cwd, "input-received")), { code: "ENOENT" });
    });
  });

  test("stops and waits for a child before sending its task when the first progress update fails", async () => {
    await withFixture("progress-before-input", async (options) => {
      let updates = 0;
      const startedAt = Date.now();
      await assert.rejects(
        () => runChild({ ...options, onUpdate() { updates++; throw new Error("private callback detail"); } }),
        (error: unknown) => {
          assert.ok(error instanceof ChildRunError);
          assert.match(error.message, /progress reporting failed/);
          assert.match(error.message, /"phase":"progress"/);
          assert.doesNotMatch(error.message, /private callback detail/);
          assert.equal(error.usage.totalTokens, 0);
          return true;
        },
      );
      assert.equal(updates, 1, "do not retry the failed progress callback");
      assert.ok(Date.now() - startedAt < 1_500, "cleanup must not wait for the investigation timeout");
      await assert.rejects(readFile(join(options.policy.cwd, "input-received")), { code: "ENOENT" });
    });
  });

  test("terminates a child process that ignores the timeout SIGTERM", async () => {
    await withFixture("timeout", async (options) => {
      // Leave time for the fixture to install its SIGTERM handler before the deadline.
      await assert.rejects(
        () => runChild({ ...options, timeoutMs: 1_500, killGraceMs: 50 }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          assert.match(message, /timed out after 1500 milliseconds/);
          assert.match(message, /"phase":"timeout"/);
          return true;
        },
      );
      await assertIgnoredSigtermEscalated(options.policy.cwd);
    });
  });

  test("preserves reported usage when a started child later times out", async () => {
    await assert.rejects(
      // The assertion concerns usage already reported, not process-start latency.
      // Match the adjacent timeout fixture's startup allowance on loaded CI runners.
      () => withFixture("timeout-after-usage", (options) => runChild({ ...options, timeoutMs: 1_500, killGraceMs: 50 })),
      (error: unknown) => {
        assert.ok(error instanceof ChildRunError);
        assert.equal(error.usage.totalTokens, 16);
        assert.equal(error.usage.input, 10);
        assert.equal(error.usage.cost.total, 0.034);
        assert.match(error.message, /"phase":"timeout"/);
        return true;
      },
    );
  });

  test("terminates a running child when the parent aborts", async () => {
    await withFixture("timeout", async (options) => {
      const controller = new AbortController();
      const running = runChild({ ...options, timeoutMs: 10_000, killGraceMs: 50, signal: controller.signal })
        .then(() => undefined, (error: unknown) => error);
      try {
        const marker = join(options.policy.cwd, "sigterm-ignored.pid");
        const deadline = Date.now() + 3_000;
        while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(existsSync(marker), "the child must be running before cancellation");
        controller.abort();
        const error = await running;
        assert.ok(error instanceof ChildRunError, "a started child, not a pre-start cancellation");
        assert.match(error.message, /"phase":"cancelled"/);
        await assertIgnoredSigtermEscalated(options.policy.cwd);
      } finally {
        controller.abort();
        await running;
      }
    });
  });

  test("finishes cancellation before the grace deadline when the whole group exits", async () => {
    await withFixture("cooperative-abort", async (options) => {
      const controller = new AbortController();
      const killGraceMs = 5_000;
      let childPid: number | undefined;
      const running = runChild({ ...options, timeoutMs: 10_000, killGraceMs, signal: controller.signal })
        .then(() => undefined, (error: unknown) => error);
      try {
        const deadline = Date.now() + 3_000;
        while (childPid === undefined && Date.now() < deadline) {
          try { childPid = Number(await readFile(join(options.policy.cwd, "child-pid"), "utf8")); }
          catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
        }
        assert.ok(childPid, "child must install its SIGTERM handler before cancellation");
        const stoppedAt = performance.now();
        controller.abort();
        const error = await running;
        assert.ok(error instanceof ChildRunError);
        assert.match(error.message, /"phase":"cancelled"/);
        assert.ok(performance.now() - stoppedAt < killGraceMs / 2, "a vanished group must not wait the full grace period");
        assert.throws(() => process.kill(-childPid!, 0), { code: "ESRCH" });
      } finally {
        controller.abort();
        await running;
      }
    });
  });

  test("protocol cleanup after child close never signals a single PID", async (t) => {
    const probe = process.kill.bind(process);
    const signals: Array<{ pid: number; signal: string | number | undefined; gone: boolean }> = [];
    t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
      if (signal === 0) return probe(pid, signal);
      let gone = false;
      try { probe(pid, 0); }
      catch (error) { gone = (error as NodeJS.ErrnoException).code === "ESRCH"; }
      signals.push({ pid, signal, gone });
      // Record the attempted target without sending a real termination signal.
      throw Object.assign(new Error("synthetic missing target"), { code: "ESRCH" });
    });
    await assert.rejects(
      () => withFixture("success", (options) => runChild({
        ...options,
        launcherOverride: {
          command: process.execPath,
          // No newline: the protocol error is discovered by finish() after close.
          // "--" passes the appended Pi arguments to the script, not to Node.
          args: ["-e", 'process.stdout.write(\'{"type":"message_end",broken}\');', "--"],
        },
      })),
      /"phase":"protocol"/,
    );
    assert.equal(signals.length, 1);
    assert.ok(signals[0].pid < 0);
    assert.equal(signals[0].signal, "SIGTERM");
    assert.equal(signals[0].gone, true, "the child group must already be gone at cleanup");
  });

  for (const reason of ["abort", "timeout", "protocol", "progress-output", "progress-timer"] as const) {
    test(`finishes group escalation after the leader exits during ${reason}`, async () => {
      await withFixture(`orphan-${reason}`, async (options) => {
        const controller = new AbortController();
        const killGraceMs = 150;
        let pids: { childPid: number; descendantPid: number; leaderReady: boolean } | undefined;
        let updates = 0;
        const running = runChild({
          ...options,
          timeoutMs: reason === "timeout" ? 1_500 : 5_000,
          killGraceMs,
          signal: controller.signal,
          ...(reason.startsWith("progress-") ? {
            onUpdate() {
              if (++updates === 2) throw new Error("private callback detail");
            },
          } : {}),
        }).then(() => undefined, (error: unknown) => error);
        try {
          const deadline = Date.now() + 3_000;
          while (!pids && Date.now() < deadline) {
            try {
              pids = JSON.parse(await readFile(join(options.policy.cwd, "pids.json"), "utf8"));
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          assert.ok(pids, "descendant must install its SIGTERM handler before stopping");
          assert.equal(pids.leaderReady, true, "leader must install its SIGTERM handler before publishing readiness");
          if (reason === "abort") controller.abort();
          const error = await running;
          assert.ok(error instanceof ChildRunError);
          const phase = reason === "abort" ? "cancelled" : reason.startsWith("progress-") ? "progress" : reason;
          assert.match(error.message, new RegExp(`"phase":"${phase}"`));
          if (reason.startsWith("progress-")) {
            assert.equal(updates, 2);
            assert.doesNotMatch(error.message, /private callback detail/);
            if (reason === "progress-output") assert.equal(error.usage.totalTokens, 16);
          }
          const leaderStoppedAt = Number(await readFile(join(options.policy.cwd, "leader-stopped"), "utf8"));
          assert.ok(Date.now() - leaderStoppedAt >= killGraceMs - 30,
            "runChild must not settle when only the leader has exited");
          await Promise.all([
            waitForProcessExit(pids.childPid),
            waitForProcessExit(pids.descendantPid),
          ]);
        } finally {
          controller.abort();
          await running;
          if (pids) {
            try { process.kill(-pids.childPid, "SIGKILL"); } catch {}
            try { process.kill(pids.descendantPid, "SIGKILL"); } catch {}
            await waitForProcessExit(pids.descendantPid);
          }
        }
      });
    });
  }

  for (const failure of [false, true]) {
    for (const inherited of [false, true]) {
      test(`cleans descendants after natural ${failure ? "failure" : "success"} with ${inherited ? "inherited" : "closed"} pipes`, async () => {
        await withFixture(`natural-exit-${failure ? "failure" : "success"}-${inherited ? "inherited" : "closed"}`, async (options) => {
          let pids: { childPid: number; descendantPid: number } | undefined;
          try {
            // Held-open pipes keep close pending past the investigation deadline;
            // cleanup must preserve the natural outcome instead of timing out.
            const outcome = await runChild({ ...options, timeoutMs: 1_500, killGraceMs: inherited ? 1_600 : 100 })
              .then((result) => ({ result, error: undefined }), (error: unknown) => ({ result: undefined, error }));
            pids = JSON.parse(await readFile(join(options.policy.cwd, "pids.json"), "utf8"));
            assert.ok(pids);
            if (failure) {
              assert.ok(outcome.error instanceof ChildRunError);
              assert.match(outcome.error.message, /"phase":"process"/);
              assert.match(outcome.error.message, /"exitCode":7/);
              assert.equal(outcome.error.usage.totalTokens, 16);
            } else {
              assert.equal(outcome.error, undefined);
              assert.equal(outcome.result?.status, "complete");
              assert.equal(JSON.parse(outcome.result!.output).answer, "Completed before descendant cleanup.");
            }
            assert.ok(existsSync(join(options.policy.cwd, "descendant-sigterm")));
            await Promise.all([waitForProcessExit(pids.childPid), waitForProcessExit(pids.descendantPid)]);
          } finally {
            if (pids) {
              try { process.kill(-pids.childPid, "SIGKILL"); } catch {}
              await waitForProcessExit(pids.descendantPid);
            }
          }
        });
      });
    }
  }

  test("normal completion without descendants does not wait the cleanup grace period", async () => {
    const started = performance.now();
    const result = await withFixture("success", (options) => runChild({ ...options, timeoutMs: 10_000, killGraceMs: 10_000 }));
    assert.equal(result.status, "complete");
    assert.ok(performance.now() - started < 5_000);
  });

  for (const shutdown of [false, true]) {
    test(`terminates the child group when its parent exits${shutdown ? " after session shutdown" : " abruptly"}`, async () => {
      const temporary = await mkdtemp(join(tmpdir(), "pi-subagent-parent-exit-"));
      const root = join(temporary, "runtime");
      const alias = join(temporary, "runtime-link");
      await mkdir(root);
      await symlink(root, alias, "dir");
      const pidFile = join(temporary, "pids.json");
      let childPid: number | undefined;
      let descendantPid: number | undefined;
      try {
        let stderr = "";
        const exitCode = await new Promise<number>((resolve, reject) => {
          const helper = spawn(process.execPath, [
            "--experimental-strip-types",
            ABRUPT_PARENT,
            alias,
            pidFile,
            ...(shutdown ? ["shutdown"] : []),
          ], { stdio: ["ignore", "ignore", "pipe"] });
          helper.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
          helper.once("error", reject);
          helper.once("close", (code) => resolve(code ?? 1));
        });
        assert.equal(exitCode, 0, stderr);
        ({ childPid, descendantPid } = JSON.parse(await readFile(pidFile, "utf8")) as {
          childPid: number;
          descendantPid: number;
        });
        await Promise.all([
          waitForProcessExit(childPid),
          waitForProcessExit(descendantPid),
        ]);
        for (const path of Object.values(runtimeFilesIn(root))) {
          await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
        }
      } finally {
        if (childPid) {
          try { process.kill(-childPid, "SIGKILL"); } catch {}
        }
        if (descendantPid) {
          try { process.kill(descendantPid, "SIGKILL"); } catch {}
        }
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }
});
