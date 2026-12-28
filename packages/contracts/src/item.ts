import * as v from "valibot";
import { parseContract } from "./parse";
import { parseSettingsOverride, SettingsValidationError, type SettingsOverride } from "./settings";

export const WORK_TYPES = ["bug", "feature", "docs"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const WorkTypeSchema = v.picklist(WORK_TYPES);

export const ITEM_TYPES = ["bug", "feature", "docs", "review"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

export const ItemTypeSchema = v.picklist(ITEM_TYPES);

export const ITEM_SOURCES = ["cli", "github_issue", "github_pr"] as const;
export type ItemSource = (typeof ITEM_SOURCES)[number];

export const ItemSourceSchema = v.picklist(ITEM_SOURCES);

export const ISSUE_LABEL_CLEANUP_STATUSES = ["pending", "cleaned"] as const;
export type IssueLabelCleanupStatus = (typeof ISSUE_LABEL_CLEANUP_STATUSES)[number];

export const IssueLabelCleanupStatusSchema = v.picklist(ISSUE_LABEL_CLEANUP_STATUSES);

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

export function parseItemSettingsValue(settings: unknown): SettingsOverride | undefined {
  if (settings === undefined) return undefined;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new SettingsValidationError("settings: expected an object");
  }
  return parseSettingsOverride(settings, "item");
}

const OperatorFeedbackSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, "feedback: must not be empty"),
  v.maxLength(20_000, "feedback: must be at most 20000 characters"),
);

const RetryItemInputSchema = v.strictObject({
  feedback: v.optional(OperatorFeedbackSchema),
});

export interface ParsedRetryItemInput {
  feedback?: string;
}

export function parseRetryItemInput(input: unknown): ParsedRetryItemInput {
  const parsed = parseContract(RetryItemInputSchema, input, "retry item");
  return parsed.feedback !== undefined ? { feedback: parsed.feedback } : {};
}

const ReviseItemInputSchema = v.strictObject({
  feedback: OperatorFeedbackSchema,
});

export interface ParsedReviseItemInput {
  feedback: string;
}

export function parseReviseItemInput(input: unknown): ParsedReviseItemInput {
  const parsed = parseContract(ReviseItemInputSchema, input, "revise item");
  return { feedback: parsed.feedback };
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

  const settings = parseItemSettingsValue(parsed.settings);

  return {
    title,
    body,
    ...(parsed.type ? { type: parsed.type } : {}),
    ...(settings ? { settings } : {}),
  };
}
