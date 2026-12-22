import { spawn, type ChildProcess } from "node:child_process";
import { buildChildInvocation, buildChildPrompt, type ChildInvocation, type ChildLauncher, type ChildLaunchOptions } from "./child-invocation.ts";
import { isProcessGroupGone, killProcessGroup, PARENT_LIVENESS_FD, terminateProcessGroup } from "./parent-liveness.ts";
import { CHILD_FINALIZATION_GRACE_MS, CHILD_TIMEOUT_MS, type Thinking } from "./shared.ts";
import { formatProgress } from "./call-display.ts";
import { boundedParentError } from "./diagnostics.ts";
import { ChildJsonCollector } from "./child-stream.ts";
import { finishChildRun, type ChildResult } from "./child-result.ts";

function spawnChild(
  invocation: ChildInvocation,
  cwd: string,
  startedAt: number,
) {
  let child: ChildProcess;
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd,
      env: invocation.env,
      detached: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(boundedParentError(error, { phase: "spawn", durationMs: Date.now() - startedAt }));
  }
  const parentLivenessPipe = child.stdio[PARENT_LIVENESS_FD];
  if (!child.stdin || !child.stdout || !child.stderr || !parentLivenessPipe) {
    killProcessGroup(child.pid, "SIGKILL");
    throw new Error(boundedParentError("Subagent process pipes are unavailable", {
      phase: "spawn",
      durationMs: Date.now() - startedAt,
    }));
  }
  return { child, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, parentLivenessPipe };
}

type StopReason = "timeout" | "aborted" | "protocol" | "progress" | "setup" | "exit";
type ChildExit = { code: number; signal?: NodeJS.Signals };

export async function runChild(options: ChildLaunchOptions & {
  task: string;
  signal?: AbortSignal;
  onUpdate?: (update: {
    content: Array<{ type: "text"; text: string }>;
    details: { running: true; model: string; thinking: Thinking };
  }) => void;
  /**
   * Deterministic subprocess integration tests only; never exposed through the parent tool schema.
   * Replaces the Pi launcher prefix; the built Pi arguments are still appended once.
   */
  launcherOverride?: ChildLauncher;
  timeoutMs?: number;
  killGraceMs?: number;
}): Promise<ChildResult> {
  if (options.signal?.aborted) {
    throw new Error(boundedParentError("Subagent invocation was cancelled before start", { phase: "cancelled" }));
  }
  const effectiveTimeoutMs = options.timeoutMs ?? CHILD_TIMEOUT_MS;
  const finalizationGraceMs = Math.min(CHILD_FINALIZATION_GRACE_MS, Math.floor(effectiveTimeoutMs / 2));
  const startedAt = Date.now();
  const hardDeadline = startedAt + effectiveTimeoutMs;
  const softDeadline = hardDeadline - finalizationGraceMs;
  const invocation = buildChildInvocation({
    policy: options.policy,
    files: options.files,
    webExtensionPath: options.webExtensionPath,
    model: options.model,
    thinking: options.thinking,
    softDeadline,
  }, options.launcherOverride);

  const { child, stdin, stdout, stderr, parentLivenessPipe } = spawnChild(invocation, options.policy.cwd, startedAt);
  // The first reason starts cleanup; later ones still decide how the run is classified.
  const stopReasons = new Set<StopReason>();
  const stopping = () => stopReasons.size > 0;
  let latestReportedTokens = 0;
  let stopCleanup: Promise<void> | undefined;
  let progressTimer: ReturnType<typeof setInterval> | undefined;

  const requestStop = (reason: StopReason) => {
    const alreadyStopping = stopping();
    stopReasons.add(reason);
    // A failed spawn has no process group to clean up. Every child that received
    // a PID goes through the conservative group probe below.
    if (alreadyStopping || child.pid === undefined) return;
    stopCleanup = terminateProcessGroup(child.pid, options.killGraceMs ?? 5_000);
  };

  const emitProgress = () => {
    if (stopping() || !options.onUpdate) return;
    try {
      options.onUpdate({
        content: [{
          type: "text",
          text: formatProgress(options.model, options.thinking, Date.now() - startedAt, latestReportedTokens),
        }],
        details: { running: true, model: options.model, thinking: options.thinking },
      });
    } catch {
      // An unobservable investigation must stop, but callback errors must not
      // escape stream/timer handlers or bypass process-group cleanup.
      requestStop("progress");
    }
  };

  const collector = new ChildJsonCollector(
    (usage) => {
      latestReportedTokens = usage.totalTokens;
      emitProgress();
    },
    () => requestStop("protocol"),
  );
  const onAbort = () => requestStop("aborted");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let exit: ChildExit = { code: 1 };
  let waitError: unknown;
  // Register completion before initialization can call user code or request a stop.
  const exited = new Promise<ChildExit>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timeout);
      if (progressTimer) clearInterval(progressTimer);
      // Descendants can outlive a natural exit and even hold stdout/stderr open,
      // delaying close. Reuse bounded group cleanup without changing the result.
      if (!isProcessGroupGone(child.pid)) requestStop("exit");
    });
    child.once("close", (code, signal) => resolveExit({ code: code ?? 1, signal: signal ?? undefined }));
  });
  try {
    parentLivenessPipe.on("error", () => undefined);
    stdout.on("data", (chunk: Buffer) => collector.push(chunk));
    stderr.resume();
    stdin.on("error", () => undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(() => requestStop("timeout"), Math.max(0, hardDeadline - Date.now()));
    timeout.unref?.();
    if (options.signal?.aborted) onAbort();
    if (!stopping()) emitProgress();
    if (!stopping() && options.onUpdate) {
      progressTimer = setInterval(emitProgress, 1_000);
      progressTimer.unref?.();
    }
    // Do not deliver the investigation when its first progress update failed.
    if (!stopping()) stdin.end(buildChildPrompt(options.task, options.policy));
    exit = await exited;
  } catch (error) {
    waitError = error;
    requestStop("setup");
    await exited.catch(() => undefined);
  } finally {
    clearTimeout(timeout);
    if (progressTimer) clearInterval(progressTimer);
    options.signal?.removeEventListener("abort", onAbort);
    // Finish before waiting: an unterminated final JSON line can request a stop too.
    collector.finish();
    // close only settles the direct child and its pipes, not its process group.
    await stopCleanup;
  }
  return finishChildRun({
    completedAt: Date.now(), snapshot: collector.snapshot(), files: options.files,
    startedAt, softDeadline, exitCode: exit.code, exitSignal: exit.signal, effectiveTimeoutMs, waitError,
    progressFailed: stopReasons.has("progress"), aborted: stopReasons.has("aborted"), timedOut: stopReasons.has("timeout"),
  });
}
