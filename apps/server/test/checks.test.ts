import { describe, expect, test } from "bun:test";
import type { ReviewRecord } from "../src/factory/review";
import {
  MERGE_CHECK_NAMES,
  allMergeChecksPass,
  buildFailedCheckFeedback,
  buildPendingMergeChecks,
  buildUnavailableMergeChecks,
  evaluateCiCheck,
  evaluateMergeChecks,
  evaluateMergeableCheck,
  evaluateReviewCheck,
  extractPrFilePaths,
  findProtectedMatches,
  normalizeStatusCheckRollup,
  parseStoredChecks,
} from "../src/factory/checks";

const headSha = "a".repeat(40);
const passReview: ReviewRecord = {
  verdict: "pass",
  headSha,
  summary: "Looks good",
  findings: [],
  securityConcerns: [],
  provider: "omp",
  sessionId: "s1",
  at: "2026-01-01T00:00:00.000Z",
};

describe("merge checks", () => {
  test("normalizes CheckRun and StatusContext rollups into pass/pending/fail/empty", () => {
    expect(normalizeStatusCheckRollup([]).state).toBe("empty");
    expect(normalizeStatusCheckRollup(null).state).toBe("empty");
    expect(
      normalizeStatusCheckRollup([
        { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED" },
        { __typename: "StatusContext", context: "docs", state: "NEUTRAL" },
      ]).state,
    ).toBe("pass");
    expect(
      normalizeStatusCheckRollup([
        { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: null },
        { __typename: "StatusContext", context: "deploy", state: "PENDING" },
      ]),
    ).toMatchObject({ state: "pending", pending: ["e2e", "deploy"] });
    for (const conclusion of [
      "FAILURE",
      "ERROR",
      "CANCELLED",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ]) {
      expect(
        normalizeStatusCheckRollup([{ name: "ci", status: "COMPLETED", conclusion }]).state,
      ).toBe("fail");
    }
    expect(normalizeStatusCheckRollup([{ context: "ci", state: "FAILURE" }])).toMatchObject({
      state: "fail",
      failing: ["ci"],
    });
    expect(normalizeStatusCheckRollup([{ state: "ERROR" }]).state).toBe("fail");
    expect(normalizeStatusCheckRollup([{ status: "QUEUED" }]).state).toBe("pending");
    expect(normalizeStatusCheckRollup([{ status: "WAITING" }]).state).toBe("pending");
    expect(normalizeStatusCheckRollup([{ state: "EXPECTED" }]).state).toBe("pending");
    expect(normalizeStatusCheckRollup([{ status: "REQUESTED" }]).state).toBe("pending");
  });

  test("ci grace, requireCi, and skipped behavior", () => {
    const now = new Date("2026-01-01T00:10:00.000Z");
    const recent = new Date(now.getTime() - 60_000);
    const old = new Date(now.getTime() - 11 * 60_000);
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: true,
        ciGraceMinutes: 10,
        prHeadObservedAt: recent,
        now,
      }),
    ).toMatchObject({ state: "pending", detail: "waiting for checks" });
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: true,
        ciGraceMinutes: 10,
        prHeadObservedAt: old,
        now,
      }),
    ).toMatchObject({ state: "fail", reasonCode: "ci_not_reported" });
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: false,
        ciGraceMinutes: 10,
        prHeadObservedAt: old,
        now,
      }).state,
    ).toBe("skipped");
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: false,
        ciGraceMinutes: 10,
        prHeadObservedAt: null,
        now,
      }).state,
    ).toBe("pending");
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: false,
        ciGraceMinutes: 0,
        prHeadObservedAt: now,
        now,
      }).state,
    ).toBe("skipped");
    expect(
      evaluateCiCheck({
        rollup: [],
        requireCi: true,
        ciGraceMinutes: 0,
        prHeadObservedAt: now,
        now,
      }),
    ).toMatchObject({ state: "fail", reasonCode: "ci_not_reported" });
    expect(
      evaluateCiCheck({
        rollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
        requireCi: false,
        ciGraceMinutes: 10,
        prHeadObservedAt: old,
        now,
      }).state,
    ).toBe("fail");
    expect(
      evaluateCiCheck({
        rollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        requireCi: true,
        ciGraceMinutes: 10,
        prHeadObservedAt: old,
        now,
      }).state,
    ).toBe("pass");
  });

  test("protected paths match globs against string or object file lists", () => {
    expect(
      extractPrFilePaths(["src/a.ts", { path: ".github/workflows/ci.yml" }, { path: "prisma/migrations/1/sql" }]),
    ).toEqual(["src/a.ts", ".github/workflows/ci.yml", "prisma/migrations/1/sql"]);
    expect(extractPrFilePaths([{ filename: "fallback.ts" }, null, 42])).toEqual(["fallback.ts"]);
    expect(
      findProtectedMatches(
        [".github/workflows/ci.yml", "src/a.ts", "prisma/migrations/001/migration.sql"],
        [".github/workflows/**", "prisma/migrations/**"],
      ),
    ).toEqual([".github/workflows/ci.yml", "prisma/migrations/001/migration.sql"]);
    expect(
      findProtectedMatches(["src/a.ts", "bun.lock"], ["*.lock", "src/**"]),
    ).toEqual(["src/a.ts", "bun.lock"]);
    expect(findProtectedMatches(["src/a.ts"], [])).toEqual([]);
  });

  test("review and mergeable checks bind review to PR head", () => {
    expect(
      evaluateReviewCheck({ requireReviewer: false, review: null, prHeadSha: headSha }),
    ).toMatchObject({ state: "skipped" });
    expect(
      evaluateReviewCheck({ requireReviewer: true, review: passReview, prHeadSha: headSha }),
    ).toMatchObject({ state: "pass" });
    expect(
      evaluateReviewCheck({
        requireReviewer: true,
        review: { ...passReview, headSha: "b".repeat(40) },
        prHeadSha: headSha,
      }),
    ).toMatchObject({ state: "pending" });
    expect(
      evaluateReviewCheck({
        requireReviewer: true,
        review: { ...passReview, verdict: "request_changes" },
        prHeadSha: headSha,
      }),
    ).toMatchObject({ state: "pending" });
    expect(evaluateMergeableCheck("MERGEABLE").state).toBe("pass");
    expect(evaluateMergeableCheck("CONFLICTING").state).toBe("fail");
    expect(evaluateMergeableCheck("UNKNOWN").state).toBe("pending");
    expect(evaluateMergeableCheck(null).state).toBe("pending");
  });

  test("evaluateMergeChecks always produces exactly five checks without test_results", () => {
    const now = new Date("2026-01-01T00:10:00.000Z");
    const result = evaluateMergeChecks({
      prState: "OPEN",
      files: [{ path: "src/a.ts" }, { path: "prisma/migrations/1/sql" }],
      protectedPaths: ["prisma/migrations/**"],
      requireReviewer: true,
      review: passReview,
      prHeadSha: headSha,
      statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      requireCi: true,
      ciGraceMinutes: 10,
      prHeadObservedAt: new Date(now.getTime() - 20 * 60_000),
      mergeable: "MERGEABLE",
      now,
    });
    expect(result.checks.map((check) => check.name)).toEqual([...MERGE_CHECK_NAMES]);
    expect(result.checks).toHaveLength(5);
    expect(result.checks.map((check) => check.name)).not.toContain("test_results");
    expect(result.checks.map((check) => check.state)).toEqual(["pass", "fail", "pass", "pass", "pass"]);
    expect(result.protectedMatches).toEqual(["prisma/migrations/1/sql"]);
    expect(allMergeChecksPass(result.checks)).toBe(false);

    const passing = evaluateMergeChecks({
      prState: "OPEN",
      files: ["src/a.ts"],
      protectedPaths: [],
      requireReviewer: false,
      review: null,
      prHeadSha: headSha,
      statusCheckRollup: [],
      requireCi: false,
      ciGraceMinutes: 10,
      prHeadObservedAt: new Date(now.getTime() - 20 * 60_000),
      mergeable: "MERGEABLE",
      now,
    });
    expect(passing.checks.map((check) => check.state)).toEqual(["pass", "pass", "skipped", "skipped", "pass"]);
    expect(allMergeChecksPass(passing.checks)).toBe(true);
    expect(parseStoredChecks(JSON.stringify(passing.checks))?.length).toBe(5);
    expect(parseStoredChecks("not json")).toBeNull();
    expect(parseStoredChecks(JSON.stringify([{ name: "test_results" }]))).toBeNull();
  });

  test("pending/unavailable check builders and failed-check feedback", () => {
    const now = new Date();
    const pending = buildPendingMergeChecks("Waiting for head", now);
    expect(pending.map((check) => check.name)).toEqual([...MERGE_CHECK_NAMES]);
    expect(pending.every((check) => check.state === "pending")).toBe(true);
    const unavailable = buildUnavailableMergeChecks("Pull request not found", now);
    expect(unavailable.find((check) => check.name === "pr_open")?.state).toBe("fail");
    expect(unavailable.slice(1).every((check) => check.state === "pending")).toBe(true);

    const result = evaluateMergeChecks({
      prState: "OPEN",
      files: [],
      protectedPaths: [],
      requireReviewer: false,
      review: null,
      prHeadSha: headSha,
      statusCheckRollup: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
      requireCi: true,
      ciGraceMinutes: 10,
      prHeadObservedAt: now,
      mergeable: "CONFLICTING",
      now,
    });
    const feedback = buildFailedCheckFeedback(result.checks);
    expect(feedback).toContain("ci:");
    expect(feedback).toContain("unit");
    expect(feedback).toContain("mergeable:");
    expect(feedback).toContain("merge conflicts");
    expect(feedback).not.toContain("pr_open");
  });
});
