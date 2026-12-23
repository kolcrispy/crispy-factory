import * as v from "valibot";
import { parseContract } from "./parse";
import { SettingsValidationError } from "./settings";

function nonBlankString(maxLength: number, label: string) {
  return v.pipe(
    v.string(),
    v.maxLength(maxLength, `${label} must be at most ${maxLength} characters`),
    v.check((value) => value.trim().length > 0, `${label} must not be empty`),
  );
}

export const ReportReproductionArgsSchema = v.strictObject({
  reproduced: v.boolean(),
  summary: nonBlankString(4000, "summary"),
  steps: v.optional(v.pipe(v.string(), v.maxLength(12000, "steps must be at most 12000 characters"))),
  testPath: v.optional(v.pipe(v.string(), v.maxLength(1000, "testPath must be at most 1000 characters"))),
  evidence: v.optional(v.pipe(v.string(), v.maxLength(20000, "evidence must be at most 20000 characters"))),
});

export type ReportReproductionArgs = v.InferOutput<typeof ReportReproductionArgsSchema>;

export function parseReportReproductionArgs(input: unknown): ReportReproductionArgs {
  return parseContract(ReportReproductionArgsSchema, input, "crispy_report_reproduction");
}

export const ANALYSIS_DECISIONS = ["implement", "already_done", "needs_info", "out_of_scope"] as const;
export type AnalysisDecision = (typeof ANALYSIS_DECISIONS)[number];

export const SubmitAnalysisArgsSchema = v.strictObject({
  decision: v.picklist(ANALYSIS_DECISIONS),
  summary: nonBlankString(4000, "summary"),
  spec: v.optional(v.pipe(v.string(), v.maxLength(20000, "spec must be at most 20000 characters"))),
  acceptanceCriteria: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(500, "acceptance criterion must be at most 500 characters"))),
      v.check((items) => items.length <= 20, "acceptanceCriteria must contain at most 20 items"),
    ),
    [],
  ),
});

export type SubmitAnalysisArgs = v.InferOutput<typeof SubmitAnalysisArgsSchema>;

export function parseSubmitAnalysisArgs(input: unknown): SubmitAnalysisArgs {
  const parsed = parseContract(SubmitAnalysisArgsSchema, input, "crispy_submit_analysis");
  if (parsed.acceptanceCriteria.length > 20) {
    throw new SettingsValidationError("acceptanceCriteria must contain at most 20 items");
  }
  if (parsed.decision === "implement") {
    if (!parsed.spec || parsed.spec.trim().length === 0) {
      throw new SettingsValidationError("spec is required when decision is implement");
    }
    if (parsed.acceptanceCriteria.length === 0) {
      throw new SettingsValidationError("acceptanceCriteria must contain at least one item when decision is implement");
    }
  }
  return parsed;
}

export const FinishEvidenceImageSchema = v.strictObject({
  path: nonBlankString(1000, "evidence image path"),
  caption: v.pipe(
    v.string(),
    v.maxLength(300, "evidence image caption must be at most 300 characters"),
  ),
});

export type FinishEvidenceImage = v.InferOutput<typeof FinishEvidenceImageSchema>;

export const FinishEvidenceSchema = v.strictObject({
  notes: v.optional(
    v.pipe(v.string(), v.maxLength(10000, "evidence notes must be at most 10000 characters")),
  ),
  images: v.optional(
    v.pipe(
      v.array(FinishEvidenceImageSchema),
      v.check((images) => images.length <= 5, "evidence.images must contain at most 5 images"),
    ),
  ),
});

export type FinishEvidence = v.InferOutput<typeof FinishEvidenceSchema>;

export const FinishArgsSchema = v.strictObject({
  outcome: v.picklist(["done", "blocked"]),
  summary: nonBlankString(4000, "summary"),
  reason: v.optional(v.pipe(v.string(), v.maxLength(2000, "reason must be at most 2000 characters"))),
  evidence: v.optional(FinishEvidenceSchema),
});

export type FinishArgs = v.InferOutput<typeof FinishArgsSchema>;

export function parseFinishArgs(input: unknown): FinishArgs {
  const parsed = parseContract(FinishArgsSchema, input, "crispy_finish");
  if (parsed.outcome === "blocked") {
    if (parsed.evidence !== undefined) {
      throw new SettingsValidationError("evidence is only allowed when outcome is done");
    }
    if (!parsed.reason || parsed.reason.trim().length === 0) {
      throw new SettingsValidationError("reason is required when outcome is blocked");
    }
  }
  return parsed;
}

export const SubmitReviewArgsSchema = v.strictObject({
  verdict: v.picklist(["pass", "request_changes"]),
  headSha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40,64}$/i, "headSha must be 40-64 hex characters")),
  summary: v.optional(v.pipe(v.string(), v.maxLength(20000, "summary must be at most 20000 characters")), ""),
  findings: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(2000, "finding must be at most 2000 characters"))),
      v.check((items) => items.length <= 20, "findings must contain at most 20 items"),
    ),
    [],
  ),
  securityConcerns: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(2000, "security concern must be at most 2000 characters"))),
      v.check((items) => items.length <= 20, "securityConcerns must contain at most 20 items"),
    ),
    [],
  ),
});

export type SubmitReviewArgs = v.InferOutput<typeof SubmitReviewArgsSchema>;

export function parseSubmitReviewArgs(input: unknown): SubmitReviewArgs {
  const parsed = parseContract(SubmitReviewArgsSchema, input, "crispy_submit_review");
  if (parsed.verdict === "pass") {
    if (parsed.securityConcerns.length > 0) {
      throw new SettingsValidationError("pass verdict cannot include securityConcerns");
    }
    if (parsed.summary.trim().length === 0) {
      throw new SettingsValidationError("pass verdict requires a summary");
    }
  }
  if (
    parsed.verdict === "request_changes" &&
    !parsed.findings.some((finding) => finding.trim().length > 0) &&
    parsed.summary.trim().length === 0
  ) {
    throw new SettingsValidationError("request_changes requires findings or a summary");
  }
  return parsed;
}

export const BUILDER_TOOL_NAMES = [
  "crispy_report_reproduction",
  "crispy_submit_analysis",
  "crispy_finish",
] as const;

export const REVIEWER_TOOL_NAMES = ["crispy_submit_review"] as const;
