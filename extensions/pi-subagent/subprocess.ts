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

/** Stops the child's process group once; every later reason still decides how the run is classified. */
class ChildStop {
  readonly reasons = new Set<StopReason>();
  /** Settles after process-group cleanup; undefined until a cleanup starts. */
  cleanup: Promise<void> | undefined;
  private readonly pid: number | undefined;
  private readonly killGraceMs: number;

  constructor(pid: number | undefined, killGraceMs: number) {
    this.pid = pid;
    this.killGraceMs = killGraceMs;
  }

  get requested(): boolean {
    return this.reasons.size > 0;
  }

  request(reason: StopReason): void {
    const alreadyStopping = this.requested;
    this.reasons.add(reason);
    // A failed spawn has no process group to clean up. Every child that received
    // a PID goes through the conservative group probe below.
    if (alreadyStopping || this.pid === undefined) return;
    this.cleanup = terminateProcessGroup(this.pid, this.killGraceMs);
  }
}

type ProgressUpdate = {
  content: Array<{ type: "text"; text: string }>;
  details: { running: true; model: string; thinking: Thinking };
};

/** Reports progress on demand and once per second until the run stops. */
class ProgressReporter {
  reportedTokens = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly onUpdate: ((update: ProgressUpdate) => void) | undefined;
  private readonly model: string;
  private readonly thinking: Thinking;
  private readonly startedAt: number;
  private readonly stop: ChildStop;

  constructor(
    options: { onUpdate?: (update: ProgressUpdate) => void; model: string; thinking: Thinking },
    startedAt: number,
    stop: ChildStop,
  ) {
    this.onUpdate = options.onUpdate;
    this.model = options.model;
    this.thinking = options.thinking;
    this.startedAt = startedAt;
    this.stop = stop;
  }

  emit(): void {
    if (this.stop.requested || !this.onUpdate) return;
    try {
      this.onUpdate({
        content: [{
          type: "text",
          text: formatProgress(this.model, this.thinking, Date.now() - this.startedAt, this.reportedTokens),
        }],
        details: { running: true, model: this.model, thinking: this.thinking },
      });
    } catch {
      // An unobservable investigation must stop, but callback errors must not
      // escape stream/timer handlers or bypass process-group cleanup.
      this.stop.request("progress");
    }
  }

  start(): void {
    this.emit();
    if (this.stop.requested || !this.onUpdate) return;
    this.timer = setInterval(() => this.emit(), 1_000);
    this.timer.unref?.();
  }

  end(): void {
    clearInterval(this.timer);
  }
}

function runDeadlines(startedAt: number, timeoutMs: number): { softDeadline: number; hardDeadline: number } {
  const hardDeadline = startedAt + timeoutMs;
  return {
    hardDeadline,
    softDeadline: hardDeadline - Math.min(CHILD_FINALIZATION_GRACE_MS, Math.floor(timeoutMs / 2)),
  };
}

export async function runChild(options: ChildLaunchOptions & {
  task: string;
  signal?: AbortSignal;
  onUpdate?: (update: ProgressUpdate) => void;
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
  const startedAt = Date.now();
  const { softDeadline, hardDeadline } = runDeadlines(startedAt, effectiveTimeoutMs);
  const invocation = buildChildInvocation({
    policy: options.policy,
    files: options.files,
    webExtensionPath: options.webExtensionPath,
    model: options.model,
    thinking: options.thinking,
    softDeadline,
  }, options.launcherOverride);

  const { child, stdin, stdout, stderr, parentLivenessPipe } = spawnChild(invocation, options.policy.cwd, startedAt);
  const stop = new ChildStop(child.pid, options.killGraceMs ?? 5_000);
  const progress = new ProgressReporter(options, startedAt, stop);
  const collector = new ChildJsonCollector(
    (usage) => {
      progress.reportedTokens = usage.totalTokens;
      progress.emit();
    },
    () => stop.request("protocol"),
  );
  const onAbort = () => stop.request("aborted");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let exit: ChildExit = { code: 1 };
  let waitError: unknown;
  // Register completion before initialization can call user code or request a stop.
  const exited = new Promise<ChildExit>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timeout);
      progress.end();
      // Descendants can outlive a natural exit and even hold stdout/stderr open,
      // delaying close. Reuse bounded group cleanup without changing the result.
      if (!isProcessGroupGone(child.pid)) stop.request("exit");
    });
    child.once("close", (code, signal) => resolveExit({ code: code ?? 1, signal: signal ?? undefined }));
  });
  try {
    parentLivenessPipe.on("error", () => undefined);
    stdout.on("data", (chunk: Buffer) => collector.push(chunk));
    stderr.resume();
    stdin.on("error", () => undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(() => stop.request("timeout"), Math.max(0, hardDeadline - Date.now()));
    timeout.unref?.();
    if (options.signal?.aborted) onAbort();
    progress.start();
    // Do not deliver the investigation when its first progress update failed.
    if (!stop.requested) stdin.end(buildChildPrompt(options.task, options.policy));
    exit = await exited;
  } catch (error) {
    waitError = error;
    stop.request("setup");
    await exited.catch(() => undefined);
  } finally {
    clearTimeout(timeout);
    progress.end();
    options.signal?.removeEventListener("abort", onAbort);
    // Finish before waiting: an unterminated final JSON line can request a stop too.
    collector.finish();
    // close only settles the direct child and its pipes, not its process group.
    await stop.cleanup;
  }
  return finishChildRun({
    completedAt: Date.now(), snapshot: collector.snapshot(), files: options.files,
    startedAt, softDeadline, exitCode: exit.code, exitSignal: exit.signal, effectiveTimeoutMs, waitError,
    progressFailed: stop.reasons.has("progress"), aborted: stop.reasons.has("aborted"), timedOut: stop.reasons.has("timeout"),
  });
}
