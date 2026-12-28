import {
  isTrustedIssueAuthor,
  normalizeGithubUsername,
  type PullRequestReview,
} from "@crispy-factory/contracts";
import type { GhPrRestReview, GhPrReviewComment } from "../github/gh";
import { sanitizePrText } from "../github/pr";

export const MAX_HUMAN_PR_FEEDBACK_CHARS = 12_000;

export function parseConsumedPrReviewIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === "string" && entry.trim().length > 0 && !ids.includes(entry)) {
        ids.push(entry);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export function findPendingHumanReviews(
  reviews: readonly PullRequestReview[],
  consumedIds: readonly string[],
  trustedAuthors: readonly string[],
): PullRequestReview[] {
  const consumed = new Set(consumedIds);
  const seen = new Set<string>();
  const pending: PullRequestReview[] = [];
  for (const review of reviews) {
    const id = review.id.trim();
    if (!id || consumed.has(id) || seen.has(id)) continue;
    if (review.state.trim().toUpperCase() !== "CHANGES_REQUESTED") continue;
    if (!isTrustedIssueAuthor(review.author, trustedAuthors, null)) continue;
    seen.add(id);
    pending.push(review);
  }
  return pending;
}

function sameInstant(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  return Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime === rightTime;
}

export function matchInlineReviewComments(
  review: PullRequestReview,
  restReviews: readonly GhPrRestReview[],
  comments: readonly GhPrReviewComment[],
): GhPrReviewComment[] {
  const ids = new Set<string>();
  const reviewId = review.id.trim();
  if (reviewId) ids.add(reviewId);
  let matchedRest = restReviews.filter(
    (entry) =>
      (entry.nodeId.length > 0 && entry.nodeId === reviewId) ||
      (entry.id.length > 0 && entry.id === reviewId),
  );
  if (matchedRest.length === 0 && review.author && review.submittedAt) {
    const author = normalizeGithubUsername(review.author);
    matchedRest = restReviews.filter(
      (entry) =>
        entry.author.length > 0 &&
        normalizeGithubUsername(entry.author) === author &&
        sameInstant(entry.submittedAt, review.submittedAt),
    );
  }
  for (const entry of matchedRest) {
    if (entry.id) ids.add(entry.id);
    if (entry.nodeId) ids.add(entry.nodeId);
  }
  return comments.filter((comment) => comment.reviewId.length > 0 && ids.has(comment.reviewId));
}

function clipFeedback(text: string): string {
  if (text.length <= MAX_HUMAN_PR_FEEDBACK_CHARS) return text;
  const suffix = "\n...[truncated]";
  return `${text.slice(0, MAX_HUMAN_PR_FEEDBACK_CHARS - suffix.length).trimEnd()}${suffix}`;
}

export function buildHumanPrFeedback(
  reviews: readonly PullRequestReview[],
  restReviews: readonly GhPrRestReview[],
  comments: readonly GhPrReviewComment[],
  home: string,
): string {
  const sections: string[] = [];
  for (const review of reviews) {
    const author = review.author.trim();
    const lines = [`Human PR review requested changes${author ? ` from @${author}` : ""}:`];
    const body = sanitizePrText(review.body, home).trim();
    if (body) lines.push(body);
    const inline = matchInlineReviewComments(review, restReviews, comments);
    if (inline.length > 0) {
      lines.push("Inline review comments:");
      for (const comment of inline) {
        const path = comment.path.trim() || "(unknown file)";
        const location = comment.line !== null ? `${path}:${comment.line}` : path;
        const commentBody = sanitizePrText(comment.body, home).replace(/\s+/g, " ").trim();
        lines.push(`- ${location} - ${commentBody}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  const text = sections.join("\n\n").trim();
  return clipFeedback(text || "Human PR review requested changes.");
}
