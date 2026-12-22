import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import {
  isRecord, modelRef, PRESET_NAMES, SETTINGS_COMMAND, splitModelRef, SUBAGENT_PRESETS, THINKING_LEVELS, type Preset, type Thinking,
} from "./shared.ts";

export type PresetSelection = { model: string; thinking: Thinking };
export type PresetSelections = Record<Preset, PresetSelection>;
const HELP = "Check presets in pi-subagent.json in the Pi agent directory; configure provider and model together, and a supported thinking level";
const SELECTION_HELP = `Run /${SETTINGS_COMMAND} to choose an accessible model and a supported thinking level, or check presets in pi-subagent.json in the Pi agent directory`;
const keysAllowed = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** Settings syntax for a provider and model ID; registry availability is checked separately. */
export function isValidProviderModel(provider: unknown, model: unknown): boolean {
  return typeof provider === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(provider) &&
    typeof model === "string" && model.length > 0 && model.trim() === model && model.length <= 256 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(model);
}

function parsePresetOverride(override: unknown): Partial<PresetSelection> {
  if (!isRecord(override) || !keysAllowed(override, ["provider", "model", "thinking"])) {
    throw new Error(`Invalid subagent preset settings. ${HELP}`);
  }
  const selection: Partial<PresetSelection> = {};
  if (override.provider !== undefined || override.model !== undefined) {
    if (!isValidProviderModel(override.provider, override.model)) {
      throw new Error(`Invalid subagent provider/model settings. ${HELP}`);
    }
    selection.model = modelRef({ provider: override.provider as string, id: override.model as string });
  }
  if (override.thinking !== undefined) {
    if (!THINKING_LEVELS.includes(override.thinking as Thinking)) {
      throw new Error(`Invalid subagent thinking setting. ${HELP}`);
    }
    selection.thinking = override.thinking as Thinking;
  }
  return selection;
}

export function parsePresetSettings(value: unknown): PresetSelections {
  if (!isRecord(value) || !keysAllowed(value, ["presets"]) ||
    (value.presets !== undefined && (!isRecord(value.presets) || !keysAllowed(value.presets, PRESET_NAMES)))) {
    throw new Error(`Invalid subagent settings. ${HELP}`);
  }
  const selections = Object.fromEntries(PRESET_NAMES.map((name) => [name, { ...SUBAGENT_PRESETS[name] }])) as PresetSelections;
  for (const name of PRESET_NAMES) {
    const override = (value.presets as Record<string, unknown> | undefined)?.[name];
    if (override !== undefined) selections[name] = { ...selections[name], ...parsePresetOverride(override) };
  }
  return selections;
}

export type PresetSettings = {
  presets?: Partial<Record<Preset, { provider?: string; model?: string; thinking?: Thinking }>>;
};
export type SettingsSnapshot = { path: string; text: string | null; settings: PresetSettings; selections: PresetSelections };

// Only the user's agent directory is consulted, never project files or tool arguments.
export function presetSettingsPath(): string {
  return join(getAgentDir(), "pi-subagent.json");
}

export async function readPresetSettingsSnapshot(path = presetSettingsPath()): Promise<SettingsSnapshot> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path, text: null, settings: {}, selections: parsePresetSettings({}) };
    }
    throw new Error(`Could not read subagent settings. ${HELP}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`Invalid subagent settings JSON. ${HELP}`); }
  return { path, text, settings: value as PresetSettings, selections: parsePresetSettings(value) };
}

export async function loadPresetSettings(): Promise<PresetSelections> {
  return (await readPresetSettingsSnapshot()).selections;
}

export function validatePresetSelection(
  selection: PresetSelection,
  registry: { find(provider: string, model: string): Model<Api> | undefined },
): void {
  const { provider, id } = splitModelRef(selection.model);
  const model = registry.find(provider, id);
  if (!model) throw new Error(`Configured subagent model is unavailable. ${SELECTION_HELP}`);
  if (!getSupportedThinkingLevels(model).includes(selection.thinking)) {
    throw new Error(`Configured subagent thinking level is unsupported. ${SELECTION_HELP}`);
  }
}
