import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FACTORY_SETTINGS,
  FactorySettingsSchema,
  ITEM_OVERRIDABLE_KEYS,
  SettingsValidationError,
  applySettingsPatch,
  parseServerFile,
  parseSettingArg,
  parseSettingsOverride,
  parseSettingsPatch,
  parseStatusResponse,
  resolveFactorySettings,
} from "../src/index";
import * as v from "valibot";

describe("FactorySettings defaults and precedence", () => {
  test("defaults match the MVP table and pass schema validation", () => {
    expect(resolveFactorySettings()).toEqual(DEFAULT_FACTORY_SETTINGS);
    expect(v.safeParse(FactorySettingsSchema, DEFAULT_FACTORY_SETTINGS).success).toBe(true);
  });

  test("project overrides global and item overrides project; null falls back to parent", () => {
    const resolved = resolveFactorySettings({
      global: {
        autoMerge: true,
        maxConcurrentSessions: 4,
        maxRevisionRounds: 5,
        protectedPaths: ["global/**"],
      },
      project: {
        autoMerge: false,
        requireCi: false,
        protectedPaths: null,
      },
      item: {
        autoMerge: null,
        requireCi: true,
        maxRevisionRounds: null,
        builderProvider: "omp",
      },
    });

    expect(resolved.autoMerge).toBe(false);
    expect(resolved.requireCi).toBe(true);
    expect(resolved.maxConcurrentSessions).toBe(4);
    expect(resolved.maxRevisionRounds).toBe(5);
    expect(resolved.protectedPaths).toEqual(["global/**"]);
    expect(resolved.builderProvider).toBe("omp");
    expect(resolved.reviewerProvider).toBe("auto");
  });

  test("role model and thinking settings default to default, support precedence, item overrides, and validation", () => {
    expect(DEFAULT_FACTORY_SETTINGS.builderModel).toBe("default");
    expect(DEFAULT_FACTORY_SETTINGS.reviewerModel).toBe("default");
    expect(DEFAULT_FACTORY_SETTINGS.builderThinking).toBe("default");
    expect(DEFAULT_FACTORY_SETTINGS.reviewerThinking).toBe("default");

    const resolved = resolveFactorySettings({
      global: {
        builderModel: "  gemini-4-neon  ",
        reviewerModel: "Claude Reviewer",
        builderThinking: "xhigh",
        reviewerThinking: "auto",
      },
      project: {
        builderModel: "default",
        builderThinking: "high",
        reviewerThinking: "off",
      },
      item: {
        reviewerModel: null,
        builderThinking: "max",
      },
    });
    expect(resolved.builderModel).toBe("default");
    expect(resolved.reviewerModel).toBe("Claude Reviewer");
    expect(resolved.builderThinking).toBe("max");
    expect(resolved.reviewerThinking).toBe("off");

    const projectReset = resolveFactorySettings({
      global: { builderModel: "model-a", builderThinking: "high" },
      project: { builderModel: "default", builderThinking: "default" },
    });
    expect(projectReset.builderModel).toBe("default");
    expect(projectReset.builderThinking).toBe("default");

    for (const key of ["builderModel", "reviewerModel", "builderThinking", "reviewerThinking"] as const) {
      expect(parseSettingsOverride({ [key]: null }, "item")[key]).toBeNull();
    }
    expect(() => resolveFactorySettings({ global: { builderModel: "   " } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { reviewerModel: 123 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { builderThinking: "turbo" } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ item: { reviewerThinking: "turbo" } })).toThrow(SettingsValidationError);
  });

  test("builderSkills and reviewerSkills default to [], support global/project/item precedence, and validate items", () => {
    expect(DEFAULT_FACTORY_SETTINGS.builderSkills).toEqual([]);
    expect(DEFAULT_FACTORY_SETTINGS.reviewerSkills).toEqual([]);

    const resolved = resolveFactorySettings({
      global: { builderSkills: ["ponytail"], reviewerSkills: ["code-review"] },
      project: { builderSkills: ["  ponytail  ", "tdd"], reviewerSkills: null },
      item: { builderSkills: null, reviewerSkills: ["security-review"] },
    });
    expect(resolved.builderSkills).toEqual(["ponytail", "tdd"]);
    expect(resolved.reviewerSkills).toEqual(["security-review"]);

    expect(() => resolveFactorySettings({ global: { builderSkills: [""] } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { reviewerSkills: ["   "] } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ item: { builderSkills: [123] } })).toThrow(SettingsValidationError);
  });

  test("null project override falls back to defaults when global has no value", () => {
    const resolved = resolveFactorySettings({ project: { protectedPaths: null, autoMerge: true } });
    expect(resolved.protectedPaths).toEqual([]);
    expect(resolved.autoMerge).toBe(true);
  });

  test("null global override falls back to defaults", () => {
    const resolved = resolveFactorySettings({ global: { autoMerge: null, maxActiveItems: null } });
    expect(resolved.autoMerge).toBe(false);
    expect(resolved.maxActiveItems).toBe(2);
  });

  test("item rejects keys outside ITEM_OVERRIDABLE_KEYS", () => {
    for (const key of ["protectedPaths", "maxConcurrentSessions", "maxActiveItems"] as const) {
      const value = key === "protectedPaths" ? ["src/**"] : 3;
      expect(() => resolveFactorySettings({ item: { [key]: value } })).toThrow(SettingsValidationError);
      expect(() => resolveFactorySettings({ item: { [key]: value } })).toThrow(key);
      expect(() => parseSettingsOverride({ [key]: value }, "item")).toThrow(key);
      expect(() => parseSettingsPatch({ set: { [key]: value } }, "item")).toThrow(key);
      expect(() => parseSettingsPatch({ unset: [key] }, "item")).toThrow(key);
    }

    for (const key of ITEM_OVERRIDABLE_KEYS) {
      const valid = parseSettingsOverride({ [key]: null }, "item");
      expect(valid[key]).toBeNull();
    }
  });

  test("legacy keys and unknown keys are rejected at every level", () => {
    for (const level of ["global", "project", "item"] as const) {
      expect(() => parseSettingsOverride({ testCommand: "echo hi" }, level)).toThrow("Unknown setting key: testCommand");
      expect(() => parseSettingsOverride({ evidenceCommand: "echo hi" }, level)).toThrow("Unknown setting key: evidenceCommand");
      expect(() => parseSettingsOverride({ bogusKey: true }, level)).toThrow("Unknown setting key: bogusKey");
    }
    expect(() => resolveFactorySettings({ global: { testCommand: "x" } })).toThrow("Unknown setting key: testCommand");
    expect(() => parseSettingsPatch({ set: { evidenceCommand: "x" } })).toThrow(
      "Unknown setting key: evidenceCommand",
    );
  });

  test("issue intake settings have defaults, precedence, validation, and item-level rejection", () => {
    const resolved = resolveFactorySettings();
    expect(resolved.issueIntakeEnabled).toBe(true);
    expect(resolved.issuePollIntervalSeconds).toBe(60);
    expect(resolved.issueLabel).toBe("factory");
    expect(resolved.trustedAuthors).toEqual([]);

    const overridden = resolveFactorySettings({
      global: {
        issueIntakeEnabled: false,
        issuePollIntervalSeconds: 120,
        issueLabel: "  triage  ",
        trustedAuthors: ["alice", "@Bob"],
      },
      project: {
        issueIntakeEnabled: true,
        issuePollIntervalSeconds: 30,
        issueLabel: "bugs",
        trustedAuthors: ["@carol"],
      },
    });
    expect(overridden.issueIntakeEnabled).toBe(true);
    expect(overridden.issuePollIntervalSeconds).toBe(30);
    expect(overridden.issueLabel).toBe("bugs");
    expect(overridden.trustedAuthors).toEqual(["@carol"]);
    expect(resolveFactorySettings({ project: { issueLabel: "  local  " } }).issueLabel).toBe("local");

    expect(() => resolveFactorySettings({ global: { issueIntakeEnabled: "true" } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { issuePollIntervalSeconds: 0 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { issuePollIntervalSeconds: 1.5 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { issueLabel: "   " } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { trustedAuthors: [""] } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { trustedAuthors: ["  "] } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { trustedAuthors: ["@"] } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { trustedAuthors: [123] } })).toThrow(SettingsValidationError);

    for (const key of ["issueIntakeEnabled", "issuePollIntervalSeconds", "issueLabel", "trustedAuthors"] as const) {
      const value =
        key === "issueIntakeEnabled"
          ? true
          : key === "issuePollIntervalSeconds"
            ? 30
            : key === "issueLabel"
              ? "factory"
              : ["alice"];
      expect(() => resolveFactorySettings({ item: { [key]: value } })).toThrow(key);
      expect(() => parseSettingsPatch({ set: { [key]: value } }, "item")).toThrow(key);
    }
  });

  test("PR review intake settings have defaults, precedence, validation, and item-level rejection", () => {
    const resolved = resolveFactorySettings();
    expect(resolved.prReviewIntakeEnabled).toBe(true);
    expect(resolved.prPollIntervalSeconds).toBe(60);
    expect(resolved.prReviewLabel).toBe("factory:review");

    const overridden = resolveFactorySettings({
      global: {
        prReviewIntakeEnabled: false,
        prPollIntervalSeconds: 120,
        prReviewLabel: "  review-me  ",
      },
      project: {
        prReviewIntakeEnabled: true,
        prPollIntervalSeconds: 30,
        prReviewLabel: "pr-review",
      },
    });
    expect(overridden.prReviewIntakeEnabled).toBe(true);
    expect(overridden.prPollIntervalSeconds).toBe(30);
    expect(overridden.prReviewLabel).toBe("pr-review");

    expect(() => resolveFactorySettings({ global: { prReviewIntakeEnabled: "true" } })).toThrow(
      SettingsValidationError,
    );
    expect(() => resolveFactorySettings({ global: { prPollIntervalSeconds: 0 } })).toThrow(
      SettingsValidationError,
    );
    expect(() => resolveFactorySettings({ global: { prPollIntervalSeconds: 1.5 } })).toThrow(
      SettingsValidationError,
    );
    expect(() => resolveFactorySettings({ global: { prReviewLabel: "   " } })).toThrow(
      SettingsValidationError,
    );

    for (const key of ["prReviewIntakeEnabled", "prPollIntervalSeconds", "prReviewLabel"] as const) {
      const value =
        key === "prReviewIntakeEnabled"
          ? true
          : key === "prPollIntervalSeconds"
            ? 30
            : "factory:review";
      expect(() => resolveFactorySettings({ item: { [key]: value } })).toThrow(key);
      expect(() => parseSettingsPatch({ set: { [key]: value } }, "item")).toThrow(key);
    }
  });

  test("autoSyncBehind defaults false and supports global, project, and item overrides", () => {
    expect(DEFAULT_FACTORY_SETTINGS.autoSyncBehind).toBe(false);
    expect(resolveFactorySettings().autoSyncBehind).toBe(false);

    const resolved = resolveFactorySettings({
      global: { autoSyncBehind: true },
      project: { autoSyncBehind: false },
      item: { autoSyncBehind: true },
    });
    expect(resolved.autoSyncBehind).toBe(true);
    expect(resolveFactorySettings({ item: { autoSyncBehind: null } }).autoSyncBehind).toBe(false);
    expect(parseSettingsOverride({ autoSyncBehind: true }, "item").autoSyncBehind).toBe(true);
    expect(parseSettingArg("autoSyncBehind=true").value).toBe(true);
    expect(() => resolveFactorySettings({ global: { autoSyncBehind: "true" } })).toThrow(
      SettingsValidationError,
    );
  });

  test("prHumanFeedbackEnabled defaults true and supports global, project, and item overrides", () => {
    expect(DEFAULT_FACTORY_SETTINGS.prHumanFeedbackEnabled).toBe(true);
    expect(resolveFactorySettings().prHumanFeedbackEnabled).toBe(true);

    const resolved = resolveFactorySettings({
      global: { prHumanFeedbackEnabled: false },
      project: { prHumanFeedbackEnabled: true },
      item: { prHumanFeedbackEnabled: false },
    });
    expect(resolved.prHumanFeedbackEnabled).toBe(false);
    expect(resolveFactorySettings({ item: { prHumanFeedbackEnabled: null } }).prHumanFeedbackEnabled).toBe(true);
    expect(parseSettingsOverride({ prHumanFeedbackEnabled: false }, "item").prHumanFeedbackEnabled).toBe(false);
    expect(() => resolveFactorySettings({ global: { prHumanFeedbackEnabled: "true" } })).toThrow(
      SettingsValidationError,
    );
  });

  test("value types are validated by Valibot", () => {
    expect(() => resolveFactorySettings({ global: { maxConcurrentSessions: 0 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { maxConcurrentSessions: 1.5 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { maxRevisionRounds: -1 } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { ciGraceMinutes: -1 } })).toThrow(SettingsValidationError);
    expect(resolveFactorySettings({ global: { ciGraceMinutes: 0 } }).ciGraceMinutes).toBe(0);
    expect(() => resolveFactorySettings({ global: { autoMerge: "true" } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { builderProvider: "claude" } })).toThrow(SettingsValidationError);
    expect(() => resolveFactorySettings({ global: { protectedPaths: [".github/**", 1] } })).toThrow(
      SettingsValidationError,
    );
    expect(resolveFactorySettings({ global: { maxRevisionRounds: 0 } }).maxRevisionRounds).toBe(0);
  });
});

describe("settings patches", () => {
  test("set and unset update overrides and null stored overrides are dropped", () => {
    const current = parseSettingsOverride({ autoMerge: true, protectedPaths: null, requireCi: false }, "project");
    const patch = parseSettingsPatch({ set: { maxRevisionRounds: 6, autoMerge: false }, unset: ["requireCi"] }, "project");
    const next = applySettingsPatch(current, patch);
    expect(next).toEqual({ maxRevisionRounds: 6, autoMerge: false });
  });

  test("patch validation rejects null in set, unknown fields, and wrong unset shape", () => {
    expect(() => parseSettingsPatch({ set: { autoMerge: null } })).toThrow("cannot be null in set");
    expect(() => parseSettingsPatch({ delete: ["autoMerge"] })).toThrow("Unknown settings patch field: delete");
    expect(() => parseSettingsPatch({ unset: "autoMerge" })).toThrow("expected an array");
    expect(() => parseSettingsPatch({ unset: ["nope"] })).toThrow("Unknown setting key: nope");
    expect(() => parseSettingsPatch({ set: "autoMerge" })).toThrow("expected an object");
  });
});

describe("key=value parsing", () => {
  test("parses booleans, numbers, JSON objects/arrays, and strings", () => {
    expect(parseSettingArg("requireCi=true").value).toBe(true);
    expect(parseSettingArg("autoMerge=false").value).toBe(false);
    expect(parseSettingArg("maxConcurrentSessions=2").value).toBe(2);
    expect(parseSettingArg("ratio=-1.5").value).toBe(-1.5);
    expect(parseSettingArg("maxRevisionRounds=1e2").value).toBe(100);
    expect(parseSettingArg('protectedPaths=[".github/workflows/**","prisma/migrations/**"]').value).toEqual([
      ".github/workflows/**",
      "prisma/migrations/**",
    ]);
    expect(parseSettingArg('extra={"a":1}').value).toEqual({ a: 1 });
    expect(parseSettingArg("builderProvider=omp").value).toBe("omp");
    expect(parseSettingArg("note=123abc").value).toBe("123abc");
    expect(parseSettingArg("url=https://example.com/?a=b").value).toBe("https://example.com/?a=b");
    expect(parseSettingArg("empty=").value).toBe("");
  });

  test("rejects malformed assignments", () => {
    expect(() => parseSettingArg("autoMerge")).toThrow("expected key=value");
    expect(() => parseSettingArg("=true")).toThrow("expected key=value");
    expect(() => parseSettingArg("protectedPaths=[broken")).toThrow(SettingsValidationError);
  });
});

describe("contract schemas", () => {
  test("server file schema requires a URL and a 32+ character token", () => {
    expect(parseServerFile({ url: "http://127.0.0.1:4317", token: "a".repeat(64) })).toEqual({
      url: "http://127.0.0.1:4317",
      token: "a".repeat(64),
    });
    expect(() => parseServerFile({ url: "http://127.0.0.1:4317", token: "short" })).toThrow();
    expect(() => parseServerFile({ url: "not a url", token: "a".repeat(64) })).toThrow();
  });

  test("status response schema validates the documented shape", () => {
    const status = parseStatusResponse({
      server: { url: "http://127.0.0.1:4317" },
      tick: { lastAt: null, lastError: null },
      runner: { ok: false, providers: [] },
      projects: [{ slug: "demo", activeItems: 1, queued: 0, blocked: 2 }],
    });
    expect(status.projects[0]?.slug).toBe("demo");
    expect(() => parseStatusResponse({ server: {} })).toThrow();
  });
});
