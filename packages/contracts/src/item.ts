import * as v from "valibot";
import { parseContract } from "./parse";
import { parseSettingsOverride, SettingsValidationError, type SettingsOverride } from "./settings";

export const WORK_TYPES = ["bug", "feature", "docs"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const WorkTypeSchema = v.picklist(WORK_TYPES);

export const ITEM_STAGES = [
  "queued",
  "backlog",
  "building",
  "reviewing",
  "ready",
  "merged",
  "blocked",
  "rejected",
  "cancelled",
] as const;
export type ItemStage = (typeof ITEM_STAGES)[number];

export const ItemStageSchema = v.picklist(ITEM_STAGES);

export const TERMINAL_ITEM_STAGES = ["merged", "rejected", "cancelled"] as const;
export const ACTIVE_PROJECT_ITEM_STAGES = ["queued", "backlog", "building", "reviewing", "ready"] as const;

export function isItemStage(value: string): value is ItemStage {
  return (ITEM_STAGES as readonly string[]).includes(value);
}

export function isTerminalItemStage(value: string): boolean {
  return (TERMINAL_ITEM_STAGES as readonly string[]).includes(value);
}

const CreateItemInputSchema = v.strictObject({
  title: v.string(),
  body: v.optional(v.string()),
  type: v.optional(WorkTypeSchema),
  settings: v.optional(v.unknown()),
});

export interface ParsedCreateItemInput {
  title: string;
  body: string;
  type?: WorkType;
  settings?: SettingsOverride;
}

export function parseCreateItemInput(input: unknown): ParsedCreateItemInput {
  const parsed = parseContract(CreateItemInputSchema, input, "item");
  const title = parsed.title.trim();
  if (title.length < 1 || title.length > 200) {
    throw new SettingsValidationError("title: must be 1-200 characters");
  }
  const body = parsed.body ?? "";
  if (body.length > 60_000) {
    throw new SettingsValidationError("body: must be at most 60000 characters");
  }

  let settings: SettingsOverride | undefined;
  if (parsed.settings !== undefined) {
    if (typeof parsed.settings !== "object" || parsed.settings === null || Array.isArray(parsed.settings)) {
      throw new SettingsValidationError("settings: expected an object");
    }
    settings = parseSettingsOverride(parsed.settings, "item");
  }

  return {
    title,
    body,
    ...(parsed.type ? { type: parsed.type } : {}),
    ...(settings ? { settings } : {}),
  };
}
