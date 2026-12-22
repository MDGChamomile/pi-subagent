import { chmod, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { ChildRunError } from "./child-result.ts";
import { boundedParentError } from "./diagnostics.ts";
import { makeCanonicalTempDirectory } from "./path-policy.ts";
import {
  runtimeFilesIn, type Capability, type ChildPolicy, type PartialReason, type Preset, type ResultStatus, type Thinking,
} from "./shared.ts";
import { runChild } from "./subprocess.ts";

type SubagentDetails = {
  capability: Capability;
  preset: Preset;
  model: string;
  thinking: Thinking;
  scopeRoots: number;
  status: ResultStatus;
  partialReason?: PartialReason;
  toolCallsAttempted: number;
  toolCallsExecuted: number;
  deniedCalls: number;
  hardLimitReached: boolean;
  durationMs: number;
  exitCode: number;
  stopReason?: string;
  outputTruncated: boolean;
  contextTokens: number;
  usage: Usage;
};

export type ExtensionRuntime = { runChild: typeof runChild; removeTempDirectory: typeof rm };

export type PreparedRun = {
  capability: Capability;
  preset: Preset;
  model: string;
  thinking: Thinking;
  webExtensionPath: string | undefined;
  policy: ChildPolicy;
};

/** Runs one child with private per-run files, and removes them on success and failure. */
export async function runInTempDirectory(
  runtime: ExtensionRuntime,
  run: PreparedRun & Pick<Parameters<typeof runChild>[0], "task" | "signal" | "onUpdate">,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SubagentDetails; usage: Usage }> {
  const { capability, preset, model, thinking, webExtensionPath, policy } = run;
  let tempDir: string;
  try {
    tempDir = await makeCanonicalTempDirectory(join(tmpdir(), "pi-subagent-"));
  } catch (error) {
    throw new Error(boundedParentError(error, { phase: "setup" }));
  }
  let executionError: unknown;
  let completedUsage: ChildRunError["usage"] | undefined;
  let childStarted = false;
  try {
    await chmod(tempDir, 0o700);
    const files = runtimeFilesIn(tempDir);
    await writeFile(files.policy, JSON.stringify(policy), { encoding: "utf8", mode: 0o600, flag: "wx" });
    childStarted = true;
    const result = await runtime.runChild({
      policy,
      files,
      webExtensionPath,
      task: run.task,
      model,
      thinking,
      signal: run.signal,
      onUpdate: run.onUpdate,
    });
    completedUsage = result.usage;
    return {
      content: [{ type: "text", text: result.output }],
      details: {
        capability,
        preset,
        model,
        thinking,
        scopeRoots: policy.roots.length,
        status: result.status,
        partialReason: result.partialReason,
        toolCallsAttempted: result.budget.toolCallsAttempted,
        toolCallsExecuted: result.budget.toolCallsExecuted,
        deniedCalls: result.budget.deniedCalls,
        hardLimitReached: result.budget.hardLimitReached,
        durationMs: result.durationMs,
        exitCode: result.exitCode,
        stopReason: result.stopReason,
        outputTruncated: result.outputTruncated,
        contextTokens: result.contextTokens,
        usage: result.usage,
      },
      usage: result.usage,
    };
  } catch (error) {
    executionError = error;
    if (!childStarted) throw new Error(boundedParentError(error, { phase: "setup" }));
    throw error;
  } finally {
    try {
      await runtime.removeTempDirectory(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      if (executionError === undefined) {
        const message = boundedParentError(cleanupError, { phase: "cleanup" });
        throw completedUsage ? new ChildRunError(message, completedUsage) : new Error(message);
      }
    }
  }
}
