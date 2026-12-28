import * as v from "valibot";

export const FACTORY_SETTINGS_KEY = "factory.settings";

export class SettingsValidationError extends Error {
  override name = "SettingsValidationError";
}

export type SettingsLevel = "global" | "project" | "item";

const providerPreferenceSchema = v.picklist(["auto", "antigravity", "omp"]);
export const THINKING_LEVELS = ["default", "off", "auto", "low", "medium", "high", "xhigh", "max"] as const;
export const ThinkingLevelSchema = v.picklist(THINKING_LEVELS);
export type ThinkingLevel = v.InferOutput<typeof ThinkingLevelSchema>;
const positiveIntegerSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const nonNegativeIntegerSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const stringArraySchema = v.array(v.string());
const skillListSchema = v.array(v.pipe(v.string(), v.trim(), v.minLength(1)));
const nonEmptyStringSchema = v.pipe(v.string(), v.trim(), v.minLength(1));
const trustedAuthorSchema = v.pipe(
  v.string(),
  v.trim(),
  v.check((value) => value.replace(/^@+/, "").trim().length > 0, "must not be empty"),
);
const trustedAuthorsSchema = v.array(trustedAuthorSchema);

export const FactorySettingsSchema = v.strictObject({
  builderProvider: providerPreferenceSchema,
  reviewerProvider: providerPreferenceSchema,
  builderModel: nonEmptyStringSchema,
  reviewerModel: nonEmptyStringSchema,
  builderThinking: ThinkingLevelSchema,
  reviewerThinking: ThinkingLevelSchema,
  builderSkills: skillListSchema,
  reviewerSkills: skillListSchema,
  requireReviewer: v.boolean(),
  autoMerge: v.boolean(),
  autoSyncBehind: v.boolean(),
  requireCi: v.boolean(),
  maxConcurrentSessions: positiveIntegerSchema,
  maxActiveItems: positiveIntegerSchema,
  maxRevisionRounds: nonNegativeIntegerSchema,
  sessionTimeoutMinutes: positiveIntegerSchema,
  ciGraceMinutes: nonNegativeIntegerSchema,
  protectedPaths: stringArraySchema,
  issueIntakeEnabled: v.boolean(),
  issuePollIntervalSeconds: positiveIntegerSchema,
  issueLabel: nonEmptyStringSchema,
  prReviewIntakeEnabled: v.boolean(),
  prPollIntervalSeconds: positiveIntegerSchema,
  prReviewLabel: nonEmptyStringSchema,
  prHumanFeedbackEnabled: v.boolean(),
  trustedAuthors: trustedAuthorsSchema,
});

export type FactorySettings = v.InferOutput<typeof FactorySettingsSchema>;

export const DEFAULT_FACTORY_SETTINGS: FactorySettings = {
  builderProvider: "auto",
  reviewerProvider: "auto",
  builderModel: "default",
  reviewerModel: "default",
  builderThinking: "default",
  reviewerThinking: "default",
  builderSkills: [],
  reviewerSkills: [],
  requireReviewer: true,
  autoMerge: false,
  autoSyncBehind: false,
  requireCi: true,
  maxConcurrentSessions: 2,
  maxActiveItems: 2,
  maxRevisionRounds: 3,
  sessionTimeoutMinutes: 60,
  ciGraceMinutes: 10,
  protectedPaths: [],
  issueIntakeEnabled: true,
  issuePollIntervalSeconds: 60,
  issueLabel: "factory",
  prReviewIntakeEnabled: true,
  prPollIntervalSeconds: 60,
  prReviewLabel: "factory:review",
  prHumanFeedbackEnabled: true,
  trustedAuthors: [],
};

export const FACTORY_SETTING_KEYS = [
  "builderProvider",
  "reviewerProvider",
  "builderModel",
  "reviewerModel",
  "builderThinking",
  "reviewerThinking",
  "builderSkills",
  "reviewerSkills",
  "requireReviewer",
  "autoMerge",
  "autoSyncBehind",
  "requireCi",
  "maxConcurrentSessions",
  "maxActiveItems",
  "maxRevisionRounds",
  "sessionTimeoutMinutes",
  "ciGraceMinutes",
  "protectedPaths",
  "issueIntakeEnabled",
  "issuePollIntervalSeconds",
  "issueLabel",
  "prReviewIntakeEnabled",
  "prPollIntervalSeconds",
  "prReviewLabel",
  "prHumanFeedbackEnabled",
  "trustedAuthors",
] as const;

export type FactorySettingKey = (typeof FACTORY_SETTING_KEYS)[number];

export const ITEM_OVERRIDABLE_KEYS = [
  "builderProvider",
  "reviewerProvider",
  "builderModel",
  "reviewerModel",
  "builderThinking",
  "reviewerThinking",
  "builderSkills",
  "reviewerSkills",
  "requireReviewer",
  "autoMerge",
  "autoSyncBehind",
  "requireCi",
  "maxRevisionRounds",
  "sessionTimeoutMinutes",
  "ciGraceMinutes",
  "prHumanFeedbackEnabled",
] as const;

export type ItemOverridableKey = (typeof ITEM_OVERRIDABLE_KEYS)[number];

export type SettingsOverride = {
  [K in FactorySettingKey]?: FactorySettings[K] | null;
};

export type SettingsSet = {
  [K in FactorySettingKey]?: FactorySettings[K];
};

export interface SettingsPatch {
  set?: SettingsSet;
  unset?: FactorySettingKey[];
}

const parseValueByKey: Record<FactorySettingKey, (value: unknown) => unknown> = {
  builderProvider: (value) => parseWith(providerPreferenceSchema, value, "builderProvider"),
  reviewerProvider: (value) => parseWith(providerPreferenceSchema, value, "reviewerProvider"),
  builderModel: (value) => parseWith(nonEmptyStringSchema, value, "builderModel"),
  reviewerModel: (value) => parseWith(nonEmptyStringSchema, value, "reviewerModel"),
  builderThinking: (value) => parseWith(ThinkingLevelSchema, value, "builderThinking"),
  reviewerThinking: (value) => parseWith(ThinkingLevelSchema, value, "reviewerThinking"),
  builderSkills: (value) => parseWith(skillListSchema, value, "builderSkills"),
  reviewerSkills: (value) => parseWith(skillListSchema, value, "reviewerSkills"),
  requireReviewer: (value) => parseWith(v.boolean(), value, "requireReviewer"),
  autoMerge: (value) => parseWith(v.boolean(), value, "autoMerge"),
  autoSyncBehind: (value) => parseWith(v.boolean(), value, "autoSyncBehind"),
  requireCi: (value) => parseWith(v.boolean(), value, "requireCi"),
  maxConcurrentSessions: (value) => parseWith(positiveIntegerSchema, value, "maxConcurrentSessions"),
  maxActiveItems: (value) => parseWith(positiveIntegerSchema, value, "maxActiveItems"),
  maxRevisionRounds: (value) => parseWith(nonNegativeIntegerSchema, value, "maxRevisionRounds"),
  sessionTimeoutMinutes: (value) => parseWith(positiveIntegerSchema, value, "sessionTimeoutMinutes"),
  ciGraceMinutes: (value) => parseWith(nonNegativeIntegerSchema, value, "ciGraceMinutes"),
  protectedPaths: (value) => parseWith(stringArraySchema, value, "protectedPaths"),
  issueIntakeEnabled: (value) => parseWith(v.boolean(), value, "issueIntakeEnabled"),
  issuePollIntervalSeconds: (value) =>
    parseWith(positiveIntegerSchema, value, "issuePollIntervalSeconds"),
  issueLabel: (value) => parseWith(nonEmptyStringSchema, value, "issueLabel"),
  prReviewIntakeEnabled: (value) => parseWith(v.boolean(), value, "prReviewIntakeEnabled"),
  prPollIntervalSeconds: (value) =>
    parseWith(positiveIntegerSchema, value, "prPollIntervalSeconds"),
  prReviewLabel: (value) => parseWith(nonEmptyStringSchema, value, "prReviewLabel"),
  prHumanFeedbackEnabled: (value) => parseWith(v.boolean(), value, "prHumanFeedbackEnabled"),
  trustedAuthors: (value) => parseWith(trustedAuthorsSchema, value, "trustedAuthors"),
};

function describeIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  return issues
    .map((issue) => {
      const path = issue.path
        ?.map((item) => String(item.key))
        .filter((key) => key.length > 0)
        .join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function parseWith<TSchema extends v.GenericSchema>(
  schema: TSchema,
  value: unknown,
  context: string,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, value);
  if (result.success) return result.output;
  throw new SettingsValidationError(`${context}: ${describeIssues(result.issues)}`);
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SettingsValidationError(`${context}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function isKnownKey(key: string): key is FactorySettingKey {
  return (FACTORY_SETTING_KEYS as readonly string[]).includes(key);
}

function assertKeyAllowed(key: string, level: SettingsLevel): asserts key is FactorySettingKey {
  if (!isKnownKey(key)) {
    throw new SettingsValidationError(`Unknown setting key: ${key}`);
  }
  if (level === "item" && !(ITEM_OVERRIDABLE_KEYS as readonly string[]).includes(key)) {
    throw new SettingsValidationError(`Setting "${key}" cannot be overridden at item level`);
  }
}

export function parseSettingsOverride(input: unknown, level: SettingsLevel): SettingsOverride {
  const record = asRecord(input, `${level} settings override`);
  const parsed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    assertKeyAllowed(key, level);
    if (value === null) {
      parsed[key] = null;
      continue;
    }
    parsed[key] = parseValueByKey[key](value);
  }
  return parsed as SettingsOverride;
}

export function parseSettingsPatch(input: unknown, level: SettingsLevel = "global"): SettingsPatch {
  const record = asRecord(input, "settings patch");
  for (const field of Object.keys(record)) {
    if (field !== "set" && field !== "unset") {
      throw new SettingsValidationError(`Unknown settings patch field: ${field}`);
    }
  }

  const patch: SettingsPatch = {};

  if (record.set !== undefined) {
    const setRecord = asRecord(record.set, "set");
    const parsedSet: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(setRecord)) {
      assertKeyAllowed(key, level);
      if (value === null) {
        throw new SettingsValidationError(`Setting "${key}" cannot be null in set; use unset`);
      }
      parsedSet[key] = parseValueByKey[key](value);
    }
    patch.set = parsedSet as SettingsSet;
  }

  if (record.unset !== undefined) {
    if (!Array.isArray(record.unset)) {
      throw new SettingsValidationError("unset: expected an array of setting keys");
    }
    const keys: FactorySettingKey[] = [];
    for (const key of record.unset) {
      if (typeof key !== "string") {
        throw new SettingsValidationError("unset: expected setting key strings");
      }
      assertKeyAllowed(key, level);
      keys.push(key);
    }
    patch.unset = keys;
  }

  return patch;
}

export function applySettingsPatch(current: SettingsOverride, patch: SettingsPatch): SettingsOverride {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (value !== undefined && value !== null) next[key] = value;
  }
  if (patch.set) {
    for (const [key, value] of Object.entries(patch.set)) {
      if (value !== undefined) next[key] = value;
    }
  }
  if (patch.unset) {
    for (const key of patch.unset) delete next[key];
  }
  return next as SettingsOverride;
}

export interface SettingsLayers {
  global?: unknown;
  project?: unknown;
  item?: unknown;
}

export function resolveFactorySettings(layers: SettingsLayers = {}): FactorySettings {
  const merged: Record<string, unknown> = { ...DEFAULT_FACTORY_SETTINGS };

  const applyLayer = (level: SettingsLevel, layer: unknown): void => {
    if (layer === undefined) return;
    const override = parseSettingsOverride(layer, level);
    for (const [key, value] of Object.entries(override)) {
      if (value !== undefined && value !== null) merged[key] = value;
    }
  };

  applyLayer("global", layers.global);
  applyLayer("project", layers.project);
  applyLayer("item", layers.item);

  return parseWith(FactorySettingsSchema, merged, "resolved factory settings");
}

export function parseFactorySettings(input: unknown): FactorySettings {
  return parseWith(FactorySettingsSchema, input, "factory settings");
}

export function parseSettingValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new SettingsValidationError(`Invalid JSON value for setting: ${raw}`);
    }
  }
  return raw;
}

export function parseSettingArg(raw: string): { key: string; value: unknown } {
  const separator = raw.indexOf("=");
  if (separator <= 0) {
    throw new SettingsValidationError(`Invalid setting "${raw}": expected key=value`);
  }
  const key = raw.slice(0, separator);
  const value = parseSettingValue(raw.slice(separator + 1));
  return { key, value };
}
