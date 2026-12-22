import { rm } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import {
  CAPABILITIES,
  MAX_SCOPE_PATH_LENGTH,
  MAX_SCOPE_ROOTS,
  MAX_TASK_LENGTH,
  PRESET_NAMES,
  TOOL_NAME,
  type Capability,
  type ChildPolicy,
  type Preset,
} from "./shared.ts";
import { buildChildPolicy } from "./path-policy.ts";
import { resolveWebExtensionPath } from "./web-provenance.ts";
import { invocationLimitBlock, MAX_SUBAGENT_CALLS, ModelInvocationGate } from "./invocation-gate.ts";
import { boundedParentError } from "./diagnostics.ts";
import { renderSubagentCall, renderSubagentResult } from "./call-display.ts";
import { runChild } from "./subprocess.ts";
import { runInTempDirectory, type ExtensionRuntime, type PreparedRun } from "./temp-run.ts";
import { ChildRunError } from "./child-result.ts";
import { loadPresetSettings, validatePresetSelection, type PresetSelection } from "./config.ts";
import { registerSubagentSettingsCommand } from "./settings-command.ts";

const PresetSchema = StringEnum(PRESET_NAMES, {
  description: "Child model preset: lookup-standard for fact-finding, analysis-standard for synthesis, or review-standard for adversarial review",
});
const CapabilitySchema = StringEnum(CAPABILITIES, {
  description: "local=files only, web=web research tools only (not a credential-isolated sandbox); use separate calls if both investigations are delegated",
});
const Parameters = Type.Object({
  task: Type.String({ minLength: 1, maxLength: MAX_TASK_LENGTH, description: "One focused local or web investigation and required deliverable" }),
  scope: Type.Array(Type.String({ minLength: 1, maxLength: MAX_SCOPE_PATH_LENGTH }), {
    minItems: 0,
    maxItems: MAX_SCOPE_ROOTS,
    description: "Existing local files/directories inside cwd; use [] for web-only research",
  }),
  capability: CapabilitySchema,
  preset: PresetSchema,
}, { additionalProperties: false });

export default function piSubagentExtension(
  pi: ExtensionAPI,
  runtime: ExtensionRuntime = { runChild, removeTempDirectory: rm },
  platform: NodeJS.Platform = process.platform,
): void {
  registerSubagentSettingsCommand(pi);
  const gate = new ModelInvocationGate();
  // Pi turns thrown tool errors into fresh results; reattach the child's nested usage in tool_result.
  const failedUsage = new Map<string, ChildRunError["usage"]>();

  const clearRun = () => {
    gate.endRun();
    failedUsage.clear();
  };
  const preflight = async (
    toolCallId: string,
    params: Static<typeof Parameters>,
    ctx: Pick<ExtensionContext, "cwd" | "modelRegistry">,
  ): Promise<PreparedRun> => {
    if (!gate.start(toolCallId)) {
      throw new Error(boundedParentError(
        `pi_subagent allows at most ${MAX_SUBAGENT_CALLS} model-selected calls per parent agent run`,
        { phase: "preflight" },
      ));
    }
    // Newer Pi versions build StringEnum on their own schema type, which typebox's Static reads as unknown.
    const capability = params.capability as Capability;
    const preset = params.preset as Preset;
    let selection: PresetSelection;
    let webExtensionPath: string | undefined;
    let policy: ChildPolicy;
    try {
      if (platform === "win32") {
        throw new Error("pi_subagent does not support native Windows; use Linux, WSL, or macOS");
      }
      if (params.task.includes("\0")) throw new Error("task must not contain NUL bytes");
      selection = (await loadPresetSettings())[preset];
      validatePresetSelection(selection, ctx.modelRegistry);
      if (capability === "web") webExtensionPath = await resolveWebExtensionPath(pi.getAllTools());
      policy = await buildChildPolicy(ctx.cwd, params.scope, capability);
    } catch (error) {
      throw new Error(boundedParentError(error, { phase: "preflight" }));
    }
    const { model, thinking } = selection;
    return { capability, preset, model, thinking, webExtensionPath, policy };
  };

  pi.registerTool({
    name: TOOL_NAME,
    label: "Pi Subagent",
    executionMode: "parallel",
    description: "Run one bounded investigation in an isolated child context. Use one by default and up to three parallel calls only for distinct, independent research tracks; use the parent for simple lookups, implementation, or tests.",
    parameters: Parameters,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        const prepared = await preflight(toolCallId, params, ctx);
        return await runInTempDirectory(runtime, { ...prepared, task: params.task, signal, onUpdate });
      } catch (error) {
        if (error instanceof ChildRunError) failedUsage.set(toolCallId, error.usage);
        throw new Error(boundedParentError(error));
      }
    },
    renderCall: (args, theme, { expanded }) => renderSubagentCall(args, theme, expanded),
    renderResult: (result, options, theme) => renderSubagentResult(result, options, theme),
  });

  pi.on("session_start", clearRun);
  pi.on("agent_start", () => {
    failedUsage.clear();
    gate.startRun();
  });
  pi.on("tool_call", (event) => {
    if (event.toolName !== TOOL_NAME) return;
    if (!gate.authorize(event.toolCallId)) return invocationLimitBlock();
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== TOOL_NAME) return;
    const usage = failedUsage.get(event.toolCallId);
    failedUsage.delete(event.toolCallId);
    if (usage) return { usage };
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolName !== TOOL_NAME) return;
    gate.releaseUnstarted(event.toolCallId);
  });
  pi.on("agent_settled", clearRun);
  pi.on("session_shutdown", clearRun);
}
