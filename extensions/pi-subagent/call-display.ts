import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import {
  sanitizeDisplayText, singleLineDisplayText, splitModelRef, TOOL_NAME, type ResultStatus, type Thinking,
} from "./shared.ts";

export function formatElapsed(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export function formatProgress(model: string, thinking: Thinking, durationMs: number, reportedTokens: number): string {
  const displayModel = splitModelRef(model).id;
  const tokens = Math.max(0, Math.trunc(reportedTokens)).toLocaleString("en-US");
  return `${formatElapsed(durationMs)} · ${displayModel} (${thinking}) running · ${tokens} reported tokens`;
}

export function estimateContextTokens(text: string): number {
  // Model-independent size heuristic, not tokenizer-measured usage.
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export function formatResultSummary(status: ResultStatus, durationMs: number, contextTokens: number): string {
  const marker = status === "partial" ? "⚠" : "✓";
  const label = status === "partial" ? "Partial" : "Complete";
  const duration = durationMs < 60_000 ? `${(Math.max(0, durationMs) / 1000).toFixed(1)}s` : formatElapsed(durationMs);
  const tokens = Math.max(0, Math.trunc(contextTokens)).toLocaleString("en-US");
  return `${marker} ${label} · ${duration} · Context injected: ~${tokens} tokens`;
}

/** The tool-call row: a one-line task preview, or every input when expanded. */
export function renderSubagentCall(args: { task?: unknown } | undefined, theme: Theme, expanded: boolean): Text | TruncatedText {
  const title = theme.fg("toolTitle", theme.bold(TOOL_NAME));
  if (expanded) {
    const inputs = Object.entries(args ?? {}).map(([key, value]) =>
      theme.fg("muted", sanitizeDisplayText(`${key}: ${JSON.stringify(value)}`)));
    return new Text([title, ...inputs].join("\n"), 0, 0);
  }
  const task = typeof args?.task === "string" ? singleLineDisplayText(args.task).trim() : "";
  const preview = truncateToWidth(task, 100);
  return new TruncatedText(title + (preview ? ` ${theme.fg("accent", preview)}` : ""), 0, 0);
}

type DisplayedDetails = { status: ResultStatus; durationMs: number; contextTokens: number; outputTruncated: boolean };

/** The result row: progress while running, then a summary, with the answer when expanded. */
export function renderSubagentResult(
  result: AgentToolResult<unknown>, { expanded, isPartial }: { expanded: boolean; isPartial: boolean }, theme: Theme,
): Text {
  const text = result.content.find((part) => part.type === "text");
  const output = text?.type === "text" ? text.text : "";
  if (isPartial) return new Text(theme.fg("muted", output), 0, 0);

  const details = result.details as Partial<DisplayedDetails> | undefined;
  if (!details?.status || details.durationMs === undefined || details.contextTokens === undefined) {
    return new Text(output, 0, 0);
  }

  const summary = formatResultSummary(details.status, details.durationMs, details.contextTokens);
  const styled = theme.fg(details.status === "partial" ? "warning" : "success", summary)
    + (details.outputTruncated ? theme.fg("warning", " · Output truncated") : "");
  return new Text(expanded && output ? `${styled}\n\n${output}` : styled, 0, 0);
}
