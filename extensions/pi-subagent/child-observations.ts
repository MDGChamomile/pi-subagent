import {
  isRecord, MAX_OBSERVATION_COUNT, OBSERVED_CHILD_EVENTS, observedEventRecord,
  type ChildFailureObservations, type ObservedChildEvent,
} from "./shared.ts";

export const MAX_OBSERVED_RECORD_BYTES = 4096;

const isPositiveInteger = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

const OBSERVED_EVENT_VALIDATORS = {
  turn_start: () => true,
  tool_execution_start: (event) =>
    typeof event.toolCallId === "string" && typeof event.toolName === "string" && isRecord(event.args),
  tool_execution_end: (event) =>
    typeof event.toolCallId === "string" && typeof event.toolName === "string" && isRecord(event.result)
    && typeof event.isError === "boolean",
  // Pi's JSON mode emits delta-only updates without the SDK's cumulative message.
  message_update: (event) => isRecord(event.assistantMessageEvent) && typeof event.assistantMessageEvent.type === "string"
    && ["start", "text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end", "toolcall_start", "toolcall_delta", "toolcall_end"].includes(event.assistantMessageEvent.type),
  auto_retry_start: (event) =>
    isPositiveInteger(event.attempt) && isPositiveInteger(event.maxAttempts)
    && typeof event.delayMs === "number" && Number.isFinite(event.delayMs) && event.delayMs >= 0,
  auto_retry_end: (event) => isPositiveInteger(event.attempt) && typeof event.success === "boolean",
} satisfies Record<ObservedChildEvent, (event: Record<string, unknown>) => boolean>;

export function isObservedEvent(type: unknown): type is ObservedChildEvent {
  return OBSERVED_CHILD_EVENTS.includes(type as ObservedChildEvent);
}

/** Content-free counts of allowlisted child events, for failure diagnostics only. */
export class ChildObservations {
  private readonly counts = observedEventRecord(() => 0);
  private readonly receipts = observedEventRecord(() => 0);
  private lastEvent: ObservedChildEvent | undefined;
  private lastEventAt: number | undefined;
  private lastEventValidated = false;
  private incomplete = false;

  markIncomplete(): void {
    this.incomplete = true;
  }

  /**
   * A recognized prefix is evidence of bytes arriving, not of valid JSON or
   * actual execution. Keep these counts separate from validated events.
   */
  receive(type: ObservedChildEvent): void {
    this.record(this.receipts, type, false);
  }

  validate(type: ObservedChildEvent, event: Record<string, unknown>): void {
    if (!OBSERVED_EVENT_VALIDATORS[type](event)) {
      this.incomplete = true;
      return;
    }
    this.record(this.counts, type, true);
    if (this.counts.tool_execution_end > this.counts.tool_execution_start) this.incomplete = true;
  }

  snapshot(protocolFailed: boolean): ChildFailureObservations {
    const incomplete = this.incomplete || protocolFailed;
    return {
      counts: { ...this.counts },
      receipts: { ...this.receipts },
      lastEvent: this.lastEvent,
      lastEventAgeMs: this.lastEventAt === undefined ? undefined : Math.round(performance.now() - this.lastEventAt),
      lastEventValidated: this.lastEventValidated,
      toolBalance: incomplete ? null : Math.max(0, this.counts.tool_execution_start - this.counts.tool_execution_end),
      incomplete,
    };
  }

  private record(counts: Record<ObservedChildEvent, number>, type: ObservedChildEvent, validated: boolean): void {
    if (counts[type] === MAX_OBSERVATION_COUNT) this.incomplete = true;
    else counts[type]++;
    this.lastEvent = type;
    this.lastEventAt = performance.now();
    this.lastEventValidated = validated;
  }
}
