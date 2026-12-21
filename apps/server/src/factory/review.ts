export type ReviewVerdict = "pass" | "request_changes";

export interface ReviewRecord {
  verdict: ReviewVerdict;
  headSha: string;
  summary: string;
  findings: string[];
  securityConcerns: string[];
  provider: string;
  sessionId: string;
  at: string;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export function parseReviewJson(value: string | null): ReviewRecord | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.verdict !== "pass" && record.verdict !== "request_changes") return null;
  if (typeof record.headSha !== "string" || record.headSha.length === 0) return null;
  return {
    verdict: record.verdict,
    headSha: record.headSha,
    summary: typeof record.summary === "string" ? record.summary : "",
    findings: stringArray(record.findings),
    securityConcerns: stringArray(record.securityConcerns),
    provider: typeof record.provider === "string" ? record.provider : "",
    sessionId: typeof record.sessionId === "string" ? record.sessionId : "",
    at:
      typeof record.at === "string"
        ? record.at
        : typeof record.reviewedAt === "string"
          ? record.reviewedAt
          : "",
  };
}

export function reviewToFeedback(review: ReviewRecord, maxChars = 12_000): string {
  const lines = ["Review verdict: request_changes", `Summary: ${review.summary.trim() || "(no summary)"}`];
  if (review.findings.length > 0) {
    lines.push("Findings:");
    for (const finding of review.findings) lines.push(`- ${finding}`);
  }
  if (review.securityConcerns.length > 0) {
    lines.push("Security concerns:");
    for (const concern of review.securityConcerns) lines.push(`- ${concern}`);
  }
  const text = lines.join("\n");
  if (text.length <= maxChars) return text;
  const suffix = "\n...[truncated]";
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}
