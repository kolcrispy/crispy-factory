import type { ReviewRecord } from "./review";

export type MergeCheckState = "pass" | "pending" | "fail" | "skipped";
export type MergeCheckName = "pr_open" | "protected_paths" | "review" | "ci" | "mergeable";

export interface MergeCheck {
  name: MergeCheckName;
  state: MergeCheckState;
  detail: string;
  at: string;
}

export const MERGE_CHECK_NAMES: readonly MergeCheckName[] = [
  "pr_open",
  "protected_paths",
  "review",
  "ci",
  "mergeable",
];

const FAIL_TOKENS: Record<string, true> = {
  FAILURE: true,
  FAIL: true,
  ERROR: true,
  CANCELLED: true,
  TIMED_OUT: true,
  ACTION_REQUIRED: true,
  STARTUP_FAILURE: true,
  STALE: true,
};
const PENDING_TOKENS: Record<string, true> = {
  PENDING: true,
  IN_PROGRESS: true,
  QUEUED: true,
  WAITING: true,
  REQUESTED: true,
  EXPECTED: true,
};
const PASS_TOKENS: Record<string, true> = { SUCCESS: true, SKIPPED: true, NEUTRAL: true, PASS: true };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function upper(value: unknown): string {
  return typeof value === "string" ? value.toUpperCase() : "";
}

export interface FailingCheckDetail {
  name: string;
  url: string | null;
}

export interface CiRollupResult {
  state: "pass" | "pending" | "fail" | "empty";
  detail: string;
  failing: string[];
  failingDetails: FailingCheckDetail[];
  pending: string[];
  total: number;
}

export function isFailedConclusion(value: string | null | undefined): boolean {
  return Boolean(value && FAIL_TOKENS[value.toUpperCase()]);
}

export function normalizeStatusCheckRollup(rollup: unknown): CiRollupResult {
  const entries = Array.isArray(rollup) ? rollup : [];
  const failing: string[] = [];
  const failingDetails: FailingCheckDetail[] = [];
  const pending: string[] = [];
  let passed = 0;
  let processed = 0;

  for (const raw of entries) {
    const record = asRecord(raw);
    if (!record) continue;
    processed += 1;
    const name =
      (typeof record.name === "string" && record.name) ||
      (typeof record.context === "string" && record.context) ||
      `check-${processed}`;
    const conclusion = upper(record.conclusion);
    const stateValue = upper(record.state);
    const status = upper(record.status);
    const values = [conclusion, stateValue].filter((value) => value.length > 0);
    if (values.some((value) => FAIL_TOKENS[value])) {
      failing.push(name);
      const url =
        (typeof record.detailsUrl === "string" && record.detailsUrl.length > 0 ? record.detailsUrl : null) ??
        (typeof record.targetUrl === "string" && record.targetUrl.length > 0 ? record.targetUrl : null);
      failingDetails.push({ name, url });
    } else if (
      [...values, status].some((value) => PENDING_TOKENS[value]) ||
      (status === "COMPLETED" && values.length === 0)
    ) {
      pending.push(name);
    } else if (values.length > 0 && values.every((value) => PASS_TOKENS[value])) {
      passed += 1;
    } else {
      pending.push(name);
    }
  }

  if (processed === 0) {
    return {
      state: "empty",
      detail: "No checks reported",
      failing: [],
      failingDetails: [],
      pending: [],
      total: 0,
    };
  }
  if (failing.length > 0) {
    return {
      state: "fail",
      detail: `${failing.length} failing check(s): ${failing.join(", ")}`,
      failing,
      failingDetails,
      pending,
      total: processed,
    };
  }
  if (pending.length > 0) {
    return {
      state: "pending",
      detail: `${pending.length} pending check(s): ${pending.join(", ")}`,
      failing,
      failingDetails: [],
      pending,
      total: processed,
    };
  }
  return {
    state: "pass",
    detail: `${passed} check(s) passed`,
    failing,
    failingDetails: [],
    pending,
    total: processed,
  };
}

export interface CiCheckInput {
  rollup: unknown;
  requireCi: boolean;
  ciGraceMinutes: number;
  prHeadObservedAt: Date | null;
  now: Date;
}

export interface CiCheckResult {
  state: MergeCheckState;
  detail: string;
  reasonCode?: "ci_not_reported";
}

export function evaluateCiCheck(input: CiCheckInput): CiCheckResult {
  const normalized = normalizeStatusCheckRollup(input.rollup);
  if (normalized.state === "fail") return { state: "fail", detail: normalized.detail };
  if (normalized.state === "pending") return { state: "pending", detail: normalized.detail };
  if (normalized.state === "pass") return { state: "pass", detail: normalized.detail };

  const observedAt = input.prHeadObservedAt ?? input.now;
  const elapsedMs = input.now.getTime() - observedAt.getTime();
  if (elapsedMs < input.ciGraceMinutes * 60_000) {
    return { state: "pending", detail: "waiting for checks" };
  }
  if (input.requireCi) {
    return {
      state: "fail",
      detail: "CI checks were not reported within the grace period",
      reasonCode: "ci_not_reported",
    };
  }
  return { state: "skipped", detail: "CI checks were not reported (requireCi=false)" };
}

export function extractPrFilePaths(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  const paths: string[] = [];
  for (const entry of files) {
    if (typeof entry === "string" && entry.length > 0) {
      paths.push(entry);
      continue;
    }
    const record = asRecord(entry);
    if (!record) continue;
    if (typeof record.path === "string" && record.path.length > 0) paths.push(record.path);
    else if (typeof record.filename === "string" && record.filename.length > 0) paths.push(record.filename);
  }
  return paths;
}

export function findProtectedMatches(files: string[], protectedPaths: string[]): string[] {
  if (protectedPaths.length === 0) return [];
  const matchers = protectedPaths
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => {
      try {
        return { pattern, glob: new Bun.Glob(pattern) };
      } catch {
        return { pattern, glob: null };
      }
    });
  if (matchers.length === 0) return [];
  const matched: string[] = [];
  for (const file of files) {
    const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
    const hit = matchers.some(({ pattern, glob }) => (glob ? glob.match(normalized) : normalized === pattern));
    if (hit) matched.push(file);
  }
  return matched;
}

export function evaluateReviewCheck(input: {
  requireReviewer: boolean;
  review: ReviewRecord | null;
  prHeadSha: string;
}): CiCheckResult {
  if (!input.requireReviewer) return { state: "skipped", detail: "Reviewer is disabled" };
  if (input.review?.verdict === "pass" && input.review.headSha === input.prHeadSha) {
    return { state: "pass", detail: "Review approved for PR head" };
  }
  return { state: "pending", detail: "Waiting for review approval for PR head" };
}

export function evaluateMergeableCheck(mergeable: string | null | undefined): CiCheckResult {
  const value = (mergeable ?? "").toUpperCase();
  if (value === "MERGEABLE") return { state: "pass", detail: "Pull request is mergeable" };
  if (value === "CONFLICTING") return { state: "fail", detail: "Pull request has merge conflicts" };
  return { state: "pending", detail: "Mergeability is unknown" };
}

export interface MergeChecksInput {
  prState: string;
  files: unknown;
  protectedPaths: string[];
  requireReviewer: boolean;
  review: ReviewRecord | null;
  prHeadSha: string;
  statusCheckRollup: unknown;
  requireCi: boolean;
  ciGraceMinutes: number;
  prHeadObservedAt: Date | null;
  mergeable: string | null;
  now: Date;
}

export interface MergeChecksResult {
  checks: MergeCheck[];
  protectedMatches: string[];
  ciReasonCode?: "ci_not_reported";
}

export function evaluateMergeChecks(input: MergeChecksInput): MergeChecksResult {
  const at = input.now.toISOString();
  const prState = input.prState.toUpperCase();
  const prOpen =
    prState === "OPEN"
      ? { state: "pass" as const, detail: "Pull request is open" }
      : { state: "fail" as const, detail: `Pull request state is ${prState || "unknown"}` };

  const files = extractPrFilePaths(input.files);
  const protectedMatches = findProtectedMatches(files, input.protectedPaths);
  const protectedCheck =
    protectedMatches.length > 0
      ? {
        state: "fail" as const,
        detail: `Protected paths changed: ${protectedMatches.join(", ")}`,
      }
      : { state: "pass" as const, detail: "No protected paths changed" };

  const review = evaluateReviewCheck({
    requireReviewer: input.requireReviewer,
    review: input.review,
    prHeadSha: input.prHeadSha,
  });
  const ci = evaluateCiCheck({
    rollup: input.statusCheckRollup,
    requireCi: input.requireCi,
    ciGraceMinutes: input.ciGraceMinutes,
    prHeadObservedAt: input.prHeadObservedAt,
    now: input.now,
  });
  const mergeable = evaluateMergeableCheck(input.mergeable);

  const checks: MergeCheck[] = [
    { name: "pr_open", state: prOpen.state, detail: prOpen.detail.slice(0, 500), at },
    {
      name: "protected_paths",
      state: protectedCheck.state,
      detail: protectedCheck.detail.slice(0, 500),
      at,
    },
    { name: "review", state: review.state, detail: review.detail.slice(0, 500), at },
    { name: "ci", state: ci.state, detail: ci.detail.slice(0, 500), at },
    { name: "mergeable", state: mergeable.state, detail: mergeable.detail.slice(0, 500), at },
  ];
  return {
    checks,
    protectedMatches,
    ...(ci.reasonCode ? { ciReasonCode: ci.reasonCode } : {}),
  };
}

export function buildPendingMergeChecks(detail: string, at: Date): MergeCheck[] {
  const timestamp = at.toISOString();
  return MERGE_CHECK_NAMES.map((name) => ({
    name,
    state: "pending",
    detail: detail.slice(0, 500),
    at: timestamp,
  }));
}

export function buildUnavailableMergeChecks(detail: string, at: Date): MergeCheck[] {
  const timestamp = at.toISOString();
  return MERGE_CHECK_NAMES.map((name) => ({
    name,
    state: name === "pr_open" ? "fail" : "pending",
    detail: detail.slice(0, 500),
    at: timestamp,
  }));
}

export function allMergeChecksPass(checks: readonly MergeCheck[]): boolean {
  return (
    checks.length === MERGE_CHECK_NAMES.length &&
    MERGE_CHECK_NAMES.every((name) => {
      const check = checks.find((entry) => entry.name === name);
      return check !== undefined && (check.state === "pass" || check.state === "skipped");
    })
  );
}

export function parseStoredChecks(value: string): MergeCheck[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const checks: MergeCheck[] = [];
  for (const entry of parsed) {
    const record = asRecord(entry);
    if (!record) return null;
    if (
      typeof record.name !== "string" ||
      !(MERGE_CHECK_NAMES as readonly string[]).includes(record.name) ||
      typeof record.state !== "string" ||
      !["pass", "pending", "fail", "skipped"].includes(record.state) ||
      typeof record.detail !== "string" ||
      typeof record.at !== "string"
    ) {
      return null;
    }
    checks.push({
      name: record.name as MergeCheckName,
      state: record.state as MergeCheckState,
      detail: record.detail,
      at: record.at,
    });
  }
  return checks;
}

export function buildFailedCheckFeedback(checks: readonly MergeCheck[], maxChars = 12_000): string {
  const failed = checks.filter(
    (check) => check.state === "fail" && (check.name === "ci" || check.name === "mergeable"),
  );
  const lines = ["Merge checks failed:"];
  for (const check of failed) {
    lines.push(`- ${check.name}: ${check.detail}`);
  }
  const text = lines.join("\n");
  if (text.length <= maxChars) return text;
  const suffix = "\n...[truncated]";
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}
