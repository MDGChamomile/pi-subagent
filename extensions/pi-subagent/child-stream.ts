import { StringDecoder } from "node:string_decoder";
import type { StopReason, Usage } from "@earendil-works/pi-ai";
import { ChildObservations, isObservedEvent, MAX_OBSERVED_RECORD_BYTES } from "./child-observations.ts";
import { diagnosticToolName } from "./diagnostics.ts";
import {
  isRecord, MAX_JSON_LINE_BYTES,
  type ChildFailureObservations, type ObservedChildEvent, type SubagentFailureDiagnostics,
} from "./shared.ts";

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

const finiteNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function addUsage(total: Usage, usage: unknown): void {
  if (!isRecord(usage)) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
    total[key] += finiteNumber(usage[key]) ?? 0;
  }
  for (const key of ["cacheWrite1h", "reasoning"] as const) {
    const amount = finiteNumber(usage[key]);
    if (amount !== undefined) total[key] = (total[key] ?? 0) + amount;
  }
  if (!isRecord(usage.cost)) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
    total.cost[key] += finiteNumber(usage.cost[key]) ?? 0;
  }
}

function isTextPart(part: unknown): part is { type: "text"; text: string } {
  return isRecord(part) && part.type === "text" && typeof part.text === "string";
}

function assistantText(message: { content?: unknown }): string {
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter(isTextPart)
    .map((part) => part.text)
    .join("\n");
}

type AssistantMode = NonNullable<SubagentFailureDiagnostics["lastAssistantMode"]>;

function assistantMode(message: { content?: unknown }): AssistantMode {
  if (!Array.isArray(message.content)) return "empty";
  const hasText = message.content.some((part) => isTextPart(part) && part.text.trim().length > 0);
  const hasTool = message.content.some((part) => isRecord(part) && part.type === "toolCall");
  if (hasText && hasTool) return "mixed";
  if (hasTool) return "tool";
  if (hasText) return "text";
  return "empty";
}

// Child records are untrusted: keep only Pi's own stop reasons, never arbitrary text.
// Typechecking fails when an installed Pi adds one, so its meaning here gets decided.
const STOP_REASONS = {
  pending: true, stop: true, length: true, toolUse: true, error: true, aborted: true, deferred: true,
} satisfies Record<StopReason, true>;

function knownStopReason(value: unknown): StopReason | undefined {
  return typeof value === "string" && Object.hasOwn(STOP_REASONS, value) ? value as StopReason : undefined;
}

export type ChildJsonSnapshot = {
  finalOutput: string;
  finalOutputReceivedAt?: number;
  toolErrorCount: number;
  lastToolError?: string;
  assistantMessageCount: number;
  lastAssistantMode: AssistantMode;
  stopReason?: StopReason;
  errorMessage?: string;
  protocolError?: string;
  observations: ChildFailureObservations;
  usage: Usage;
};

/**
 * Consumes Pi's LF-delimited JSON stream while retaining only the last eligible
 * assistant answer. Intermediate assistant turns and ordinary child tool output are
 * discarded; large aggregate records are dropped from their bounded type prefix.
 * Usage also includes compaction summaries, which Pi reports only on compaction_end.
 */
export class ChildJsonCollector {
  private readonly decoder = new StringDecoder("utf8");
  private lineBuffer = "";
  private lineBytes = 0;
  private disposition: "unknown" | "capture" | "observe" | "discard" = "unknown";
  private capturedType: "message_end" | "compaction_end" | undefined;
  private pendingObservedType: ObservedChildEvent | undefined;
  private readonly observations = new ChildObservations();
  private finalOutput = "";
  private finalOutputReceivedAt: number | undefined;
  private toolErrorCount = 0;
  private lastToolError: string | undefined;
  private assistantMessageCount = 0;
  private lastAssistantMode: AssistantMode = "none";
  private stopReason: StopReason | undefined;
  private errorMessage: string | undefined;
  private protocolError: string | undefined;
  private readonly usage = emptyUsage();
  private readonly onAssistantMessage: ((usage: Usage) => void) | undefined;
  private readonly onProtocolError: (() => void) | undefined;

  constructor(
    onAssistantMessage?: (usage: Usage) => void,
    onProtocolError?: () => void,
  ) {
    this.onAssistantMessage = onAssistantMessage;
    this.onProtocolError = onProtocolError;
  }

  push(chunk: Buffer | string): void {
    if (this.protocolError) return;
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.consumeText(text);
  }

  finish(): void {
    if (this.protocolError) return;
    this.consumeText(this.decoder.end());
    if (this.disposition === "discard") {
      this.resetLine();
      return;
    }
    if (this.lineBuffer.trim()) this.processLine(this.lineBuffer);
    this.resetLine();
  }

  snapshot(): ChildJsonSnapshot {
    return {
      finalOutput: this.finalOutput,
      finalOutputReceivedAt: this.finalOutputReceivedAt,
      toolErrorCount: this.toolErrorCount,
      lastToolError: this.lastToolError,
      assistantMessageCount: this.assistantMessageCount,
      lastAssistantMode: this.lastAssistantMode,
      stopReason: this.stopReason,
      errorMessage: this.errorMessage,
      protocolError: this.protocolError,
      observations: this.observations.snapshot(this.protocolError !== undefined),
      usage: this.usage,
    };
  }

  private consumeText(text: string): void {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const ended = newline >= 0;
      const fragment = text.slice(start, ended ? newline : text.length);
      this.consumeFragment(fragment, ended);
      if (this.protocolError || !ended) return;
      start = newline + 1;
    }
  }

  private consumeFragment(fragment: string, ended: boolean): void {
    if (this.disposition !== "discard" && fragment) {
      if (this.disposition === "unknown") {
        const probeLength = Math.min(fragment.length, 512);
        this.append(fragment.slice(0, probeLength));
        const classified = this.classifyLine();
        if (classified !== "discard") this.append(fragment.slice(probeLength));
      } else {
        this.append(fragment);
      }
      const classified = this.disposition === "unknown" ? this.classifyLine() : this.disposition;
      if (classified !== "discard" && this.lineBytes > MAX_JSON_LINE_BYTES) {
        this.fail(`Subagent JSON ${this.capturedType ?? "message_end"} record exceeded ${MAX_JSON_LINE_BYTES} bytes`);
        return;
      }
    }

    if (!ended) return;
    if (this.disposition !== "discard" && this.lineBuffer.trim()) this.processLine(this.lineBuffer);
    this.resetLine();
  }

  private append(value: string): void {
    if (!value) return;
    // Observations never need a full streaming message or tool payload. Drop
    // selected records above 4 KiB rather than growing the capture buffer.
    const bytes = Buffer.byteLength(value);
    if (this.disposition === "observe" && this.lineBytes + bytes > MAX_OBSERVED_RECORD_BYTES) {
      this.observations.markIncomplete();
      this.discardLine();
      return;
    }
    this.lineBuffer += value;
    this.lineBytes += bytes;
  }

  private classifyLine(): "unknown" | "capture" | "observe" | "discard" {
    if (this.disposition !== "unknown") return this.disposition;
    const match = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/.exec(this.lineBuffer);
    if (!match) return this.disposition;
    if (match[1] === "message_end" || match[1] === "compaction_end") {
      this.disposition = "capture";
      this.capturedType = match[1];
    } else if (isObservedEvent(match[1])) {
      this.disposition = "observe";
      this.pendingObservedType = match[1];
      this.observations.receive(match[1]);
      if (this.lineBytes > MAX_OBSERVED_RECORD_BYTES) {
        this.observations.markIncomplete();
        this.discardLine();
      }
    } else {
      this.discardLine();
    }
    return this.disposition;
  }

  private processLine(line: string): void {
    if (this.protocolError) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      if (this.disposition === "observe") this.observations.markIncomplete();
      else this.fail("Subagent emitted malformed JSON");
      return;
    }
    if (!isRecord(event)) return;
    if (this.pendingObservedType && event.type !== this.pendingObservedType) {
      this.observations.markIncomplete();
    } else if (isObservedEvent(event.type)) {
      this.processObservedEvent(event.type, event, line);
    } else if (event.type === "compaction_end") {
      // Summary requests produce no message_end; a failed or cancelled compaction has no result.
      if (isRecord(event.result)) addUsage(this.usage, event.result.usage);
    } else if (event.type === "message_end" && isRecord(event.message)) {
      if (event.message.role === "toolResult") this.processToolResult(event.message);
      else if (event.message.role === "assistant") this.processAssistantMessage(event.message);
    }
  }

  private processObservedEvent(type: ObservedChildEvent, event: Record<string, unknown>, line: string): void {
    if (!this.pendingObservedType) this.observations.receive(type);
    if (Buffer.byteLength(line) <= MAX_OBSERVED_RECORD_BYTES) this.observations.validate(type, event);
    else this.observations.markIncomplete();
  }

  private processToolResult(message: Record<string, unknown>): void {
    addUsage(this.usage, message.usage);
    if (message.isError !== true) return;
    this.toolErrorCount += 1;
    this.lastToolError = diagnosticToolName(message.toolName);
  }

  private processAssistantMessage(message: Record<string, unknown>): void {
    this.assistantMessageCount += 1;
    this.lastAssistantMode = assistantMode(message);
    addUsage(this.usage, message.usage);
    this.stopReason = knownStopReason(message.stopReason);
    this.errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
    // Keep length-limited text as evidence; selectPartialReason marks an unrecovered length stop as partial.
    const eligible = this.lastAssistantMode === "text"
      && (this.stopReason === "stop" || this.stopReason === "length");
    this.finalOutput = eligible ? assistantText(message) : "";
    // Use the parent's receipt clock, never an untrusted child timestamp or exit time.
    this.finalOutputReceivedAt = eligible ? Date.now() : undefined;
    this.onAssistantMessage?.(this.usage);
  }

  private fail(message: string): void {
    if (this.protocolError) return;
    this.protocolError = message;
    this.onProtocolError?.();
  }

  private discardLine(): void {
    this.disposition = "discard";
    this.lineBuffer = "";
    this.lineBytes = 0;
  }

  private resetLine(): void {
    this.lineBuffer = "";
    this.lineBytes = 0;
    this.disposition = "unknown";
    this.capturedType = undefined;
    this.pendingObservedType = undefined;
  }
}
