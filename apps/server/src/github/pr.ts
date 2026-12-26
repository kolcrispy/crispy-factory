import type { Item } from "@prisma/client";
import { classifyHeuristic } from "../factory/classify";
import type { ReviewRecord } from "../factory/review";

export const MAX_PR_BODY_CHARS = 60_000;
export const MAX_PR_TITLE_CHARS = 256;
export const MAX_COMMIT_MESSAGE_CHARS = 240;

export interface PullRequestTitleInput {
  title: string;
  type?: string | null;
  body?: string;
}

const STANDARD_PREFIX_RE =
  /^(feat|fix|docs|chore|refactor|style|perf|test|build|ci|revert)(\([^()\r\n]*\S[^()\r\n]*\))?(!)?\s*:\s*(.+)$/i;
const ALIAS_PREFIX_RE =
  /^(bug|feature|doc|documentation)(\([^()\r\n]*\S[^()\r\n]*\))?(!)?\s*:\s*(.+)$/i;
const BRACKET_TAG_RE =
  /^\[(bug|fix|feat|feature|doc|docs|documentation|chore|refactor|style|perf|test|tests|build|ci|revert)\]\s*:?\s*(.+)$/i;
const REFACTOR_KEYWORD_RE = /\brefactor(ing|ed|s)?\b/i;
const CHORE_KEYWORD_RE =
  /\b(chore|deps|dependencies|bump|upgrade|cleanup|clean\s+up|maintenance)\b/i;

const PREFIX_ALIAS_MAP: Record<string, string> = {
  bug: "fix",
  feature: "feat",
  doc: "docs",
  documentation: "docs",
  tests: "test",
};

function stripDuplicateLeadingWord(prefix: string, description: string): string {
  const pattern =
    prefix === "docs"
      ? /^docs?(?:\s+[-–—]\s+|\s+)/i
      : new RegExp(`^${prefix}(?:\\s+[-–—]\\s+|\\s+)`, "i");
  const stripped = description.replace(pattern, "").trim();
  return stripped.length > 0 ? stripped : description;
}

function formatConventionalTitle(input: string | PullRequestTitleInput, maxChars: number): string {
  const raw = typeof input === "string" ? { title: input } : input;
  const clean = raw.title.replace(/[\r\n]+/g, " ").trim();

  const standard = STANDARD_PREFIX_RE.exec(clean);
  if (standard) {
    const prefix = standard[1]!.toLowerCase();
    const scope = standard[2] ?? "";
    const breaking = standard[3] ?? "";
    return `${prefix}${scope}${breaking}: ${standard[4]!.trim()}`.slice(0, maxChars);
  }

  const alias = ALIAS_PREFIX_RE.exec(clean);
  if (alias) {
    const rawPrefix = alias[1]!.toLowerCase();
    const prefix = PREFIX_ALIAS_MAP[rawPrefix] ?? rawPrefix;
    const scope = alias[2] ?? "";
    const breaking = alias[3] ?? "";
    const description = stripDuplicateLeadingWord(prefix, alias[4]!.trim());
    return `${prefix}${scope}${breaking}: ${description}`.slice(0, maxChars);
  }

  const bracket = BRACKET_TAG_RE.exec(clean);
  if (bracket) {
    const rawPrefix = bracket[1]!.toLowerCase();
    const prefix = PREFIX_ALIAS_MAP[rawPrefix] ?? rawPrefix;
    const description = stripDuplicateLeadingWord(prefix, bracket[2]!.trim());
    return `${prefix}: ${description}`.slice(0, maxChars);
  }

  const effectiveType =
    raw.type === "bug" || raw.type === "docs" || raw.type === "feature"
      ? raw.type
      : classifyHeuristic(clean, raw.body ?? "").type;

  let prefix: string;
  if (effectiveType === "bug") {
    prefix = "fix";
  } else if (effectiveType === "docs") {
    prefix = "docs";
  } else if (REFACTOR_KEYWORD_RE.test(clean)) {
    prefix = "refactor";
  } else if (CHORE_KEYWORD_RE.test(clean)) {
    prefix = "chore";
  } else {
    prefix = "feat";
  }

  const description = stripDuplicateLeadingWord(prefix, clean);
  return `${prefix}: ${description}`.slice(0, maxChars);
}

export function buildPullRequestTitle(input: string | PullRequestTitleInput): string {
  return formatConventionalTitle(input, MAX_PR_TITLE_CHARS);
}

export function buildSnapshotCommitMessage(input: string | PullRequestTitleInput): string {
  return formatConventionalTitle(input, MAX_COMMIT_MESSAGE_CHARS);
}

function stripForbiddenSections(text: string): string {
  return text
    .replace(/^#{1,6}\s*(?:evidence|test\s+results)\b[^\n]*\n?[\s\S]*?(?=^#{1,6}\s|$)/gim, "[section omitted]\n")
    .replace(/#{1,6}\s*(?:evidence|test\s+results)\b/gi, "[section omitted]");
}

export function sanitizePrText(text: string, home = ""): string {
  let out = text.replace(/\r\n/g, "\n");
  out = stripForbiddenSections(out);
  if (home.length > 0) {
    out = out.replaceAll(home, "$CRISPY_HOME");
    const normalizedHome = home.replace(/\\/g, "/");
    out = out.replaceAll(normalizedHome, "$CRISPY_HOME");
  }
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted-secret]");
  out = out.replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_*.-]+/gi, "[redacted-secret]");
  out = out.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-secret]");
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  out = out.replace(
    /\b(token|secret|password|passwd|api[_-]?key|authorization)\b(\s*[:=]\s*)(["']?)[^\s"'`,;]+/gi,
    "$1$2[redacted]",
  );
  out = out.replace(/\b[a-f0-9]{64,}\b/gi, "[redacted-secret]");
  out = out.replace(/(?<!:)\/\/[^\s<>"'`)]+/g, "[local path]");
  out = out.replace(/\\\\[^\s<>"'`)]+/g, "[local path]");
  out = out.replace(/[A-Za-z]:[\\/][^\s<>"'`)]+/g, "[local path]");
  out = out.replace(
    /(?<![\w:.\/-])\/(?:home|Users|tmp|var|private|mnt|opt|root|workspace|repo|etc|usr|srv|lib|bin|proc|dev|app|data|projects)(?:\/[^\s<>"'`)]*)+/g,
    "[local path]",
  );
  out = out.replace(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g, "[internal-ip]");
  return out;
}

function sanitizeOneLine(text: string, home: string): string {
  return sanitizePrText(text, home).replace(/\s+/g, " ").trim();
}

function cutText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const suffix = "\n...[truncated]";
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

function parseAcceptance(item: Pick<Item, "acceptanceJson">): string[] {
  try {
    const parsed: unknown = JSON.parse(item.acceptanceJson);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export interface PullRequestEvidenceImage {
  file: string;
  caption: string;
}

export interface PullRequestEvidence {
  notes?: string;
  images: PullRequestEvidenceImage[];
}

export interface PullRequestBodyInput {
  item: Pick<Item, "headSha" | "builderSummary" | "acceptanceJson"> & {
    issueNumber?: number | null;
  };
  review: ReviewRecord | null;
  home: string;
  evidence?: PullRequestEvidence | null;
  includeImages?: boolean;
}

export function buildPullRequestBody(input: PullRequestBodyInput): string {
  const { item, review, home, evidence = null, includeImages = true } = input;
  const headSha = item.headSha ?? "";
  let summaryText = sanitizePrText(
    item.builderSummary?.trim() || "Builder completed the requested change.",
    home,
  );
  const acceptanceItems = parseAcceptance(item)
    .map((entry) => cutText(sanitizeOneLine(entry, home), 500))
    .filter((entry) => entry.length > 0);
  let acceptanceText = acceptanceItems.map((entry) => `- ${entry}`).join("\n");
  let reviewSummaryText = review ? sanitizePrText(review.summary, home) : "";
  let evidenceNotesText = evidence?.notes ? sanitizePrText(evidence.notes, home).trim() : "";
  const evidenceImagesText =
    includeImages && evidence
      ? evidence.images
        .filter((image) => image.file.trim().length > 0)
        .map((image) => {
          const caption = sanitizeOneLine(image.caption, home).replace(/\]/g, "\\]");
          const file = image.file.replace(/\\/g, "/").replace(/^\.\/+/, "");
          return `![${caption}](./${file})`;
        })
        .join("\n")
      : "";

  const assemble = (): string => {
    const sections: string[] = [];
    sections.push(`## Summary\n${summaryText}`);
    if (acceptanceText.trim().length > 0) sections.push(`## Acceptance criteria\n${acceptanceText}`);
    if (evidenceNotesText.trim().length > 0 || evidenceImagesText.length > 0) {
      const evidenceLines = ["## Evidence"];
      if (evidenceNotesText.trim().length > 0) evidenceLines.push(evidenceNotesText);
      if (evidenceImagesText.length > 0) evidenceLines.push(evidenceImagesText);
      sections.push(evidenceLines.join("\n\n"));
    }
    if (review) {
      const reviewLines = ["## Review"];
      reviewLines.push("- Verdict: `pass`");
      reviewLines.push(`- Head: \`${headSha}\``);
      reviewLines.push(`- Reviewer: \`${sanitizeOneLine(review.provider || "unknown", home)}\``);
      if (reviewSummaryText.trim().length > 0) {
        reviewLines.push(`- ${reviewSummaryText.replace(/\n/g, "\n  ")}`);
      }
      sections.push(reviewLines.join("\n"));
    }
    if (typeof item.issueNumber === "number") sections.push(`Closes #${item.issueNumber}`);
    return sections.join("\n\n");
  };

  let body = assemble();
  if (body.length > MAX_PR_BODY_CHARS) {
    evidenceNotesText = cutText(evidenceNotesText, evidenceNotesText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  if (body.length > MAX_PR_BODY_CHARS) {
    summaryText = cutText(summaryText, summaryText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  if (body.length > MAX_PR_BODY_CHARS) {
    acceptanceText = cutText(acceptanceText, acceptanceText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  if (body.length > MAX_PR_BODY_CHARS) {
    reviewSummaryText = cutText(reviewSummaryText, reviewSummaryText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  return body.length > MAX_PR_BODY_CHARS ? body.slice(0, MAX_PR_BODY_CHARS) : body;
}

export interface PublishGuardItem {
  stage: string;
  headSha: string | null;
  prNumber: number | null;
  prHeadSha: string | null;
}

export interface PublishGuardSettings {
  requireReviewer: boolean;
}

export type PublishGuardResult = { allowed: true } | { allowed: false; reason: string };

export function checkPublishGuard(
  item: PublishGuardItem,
  settings: PublishGuardSettings,
  review: ReviewRecord | null,
): PublishGuardResult {
  if (item.stage !== "reviewing") return { allowed: false, reason: "wrong_stage" };
  if (!item.headSha) return { allowed: false, reason: "no_head" };
  if (settings.requireReviewer) {
    if (!review) return { allowed: false, reason: "review_required" };
    if (review.headSha !== item.headSha) return { allowed: false, reason: "review_head_mismatch" };
    if (review.verdict !== "pass") return { allowed: false, reason: "review_not_pass" };
  }
  if (item.prNumber !== null && item.prHeadSha === item.headSha) {
    return { allowed: false, reason: "already_published" };
  }
  return { allowed: true };
}

export interface PullRequestReviewBodyInput {
  review: ReviewRecord;
  headSha: string;
  home: string;
}

export function buildPullRequestReviewBody(input: PullRequestReviewBodyInput): string {
  const { review, headSha, home } = input;
  const verdict = review.verdict === "pass" ? "pass" : "request_changes";
  const reviewer = sanitizeOneLine(review.provider || "unknown", home) || "unknown";
  let summaryText =
    sanitizePrText(review.summary ?? "", home).trim() ||
    (verdict === "pass" ? "Review passed." : "Changes requested.");
  const formatBullets = (entries: string[]) =>
    entries
      .map((entry) => sanitizePrText(entry, home).trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => `- ${entry.replace(/\n/g, "\n  ")}`)
      .join("\n");
  let findingsText = formatBullets(review.findings);
  let securityText = formatBullets(review.securityConcerns);

  const assemble = (): string => {
    const sections = [
      [
        "## Crispy Factory Review",
        `- Verdict: \`${verdict}\``,
        `- Head: \`${headSha}\``,
        `- Reviewer: \`${reviewer}\``,
      ].join("\n"),
      `### Summary\n${summaryText}`,
    ];
    if (findingsText.length > 0) sections.push(`### Findings\n${findingsText}`);
    if (securityText.length > 0) sections.push(`### Security concerns\n${securityText}`);
    return sections.join("\n\n");
  };

  let body = assemble();
  if (body.length > MAX_PR_BODY_CHARS) {
    findingsText = cutText(findingsText, findingsText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  if (body.length > MAX_PR_BODY_CHARS) {
    securityText = cutText(securityText, securityText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  if (body.length > MAX_PR_BODY_CHARS) {
    summaryText = cutText(summaryText, summaryText.length - (body.length - MAX_PR_BODY_CHARS) - 1);
    body = assemble();
  }
  return body.length > MAX_PR_BODY_CHARS ? body.slice(0, MAX_PR_BODY_CHARS) : body;
}
