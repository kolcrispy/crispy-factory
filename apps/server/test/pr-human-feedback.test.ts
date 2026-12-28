import { describe, expect, test } from "bun:test";
import type { PullRequestReview } from "@crispy-factory/contracts";
import {
  MAX_HUMAN_PR_FEEDBACK_CHARS,
  buildHumanPrFeedback,
  findPendingHumanReviews,
  matchInlineReviewComments,
  parseConsumedPrReviewIds,
} from "../src/factory/pr-human-feedback";

function review(overrides: Partial<PullRequestReview> = {}): PullRequestReview {
  return {
    id: "PRR_1",
    author: "alice",
    state: "CHANGES_REQUESTED",
    body: "Please fix this",
    submittedAt: "2026-12-28T10:00:00Z",
    commit: "a".repeat(40),
    ...overrides,
  };
}

describe("PR human feedback helpers", () => {
  test("parses consumed review IDs defensively", () => {
    expect(parseConsumedPrReviewIds('["PRR_1","PRR_2","PRR_1"]')).toEqual(["PRR_1", "PRR_2"]);
    expect(parseConsumedPrReviewIds('["", 4, null, "PRR_3"]')).toEqual(["PRR_3"]);
    expect(parseConsumedPrReviewIds("not-json")).toEqual([]);
    expect(parseConsumedPrReviewIds('{"id":"PRR_1"}')).toEqual([]);
    expect(parseConsumedPrReviewIds(null)).toEqual([]);
  });

  test("filters to unconsumed trusted CHANGES_REQUESTED reviews only", () => {
    const pending = findPendingHumanReviews(
      [
        review({ id: "PRR_keep" }),
        review({ id: "PRR_consumed" }),
        review({ id: "PRR_comment", state: "COMMENTED" }),
        review({ id: "PRR_approved", state: "APPROVED" }),
        review({ id: "PRR_dismissed", state: "DISMISSED" }),
        review({ id: "PRR_untrusted", author: "mallory" }),
        review({ id: "PRR_keep", body: "duplicate ID" }),
        review({ id: "", body: "missing id" }),
      ],
      ["PRR_consumed"],
      ["@Alice"],
    );
    expect(pending.map((entry) => entry.id)).toEqual(["PRR_keep"]);
  });

  test("matches inline comments by node ID, REST ID, or author+submittedAt fallback", () => {
    const comments = [
      { id: "1", reviewId: "9001", path: "src/a.ts", line: 4, body: "by node", author: "alice", submittedAt: null },
      { id: "2", reviewId: "9002", path: "src/b.ts", line: null, body: "by rest id", author: "alice", submittedAt: null },
      { id: "3", reviewId: "9003", path: "src/c.ts", line: 9, body: "by fallback", author: "alice", submittedAt: null },
      { id: "4", reviewId: "9999", path: "src/d.ts", line: 1, body: "other review", author: "alice", submittedAt: null },
    ];
    expect(
      matchInlineReviewComments(
        review({ id: "PRR_node" }),
        [{ id: "9001", nodeId: "PRR_node", author: "alice", state: "CHANGES_REQUESTED", body: "", submittedAt: null }],
        comments,
      ).map((entry) => entry.id),
    ).toEqual(["1"]);
    expect(
      matchInlineReviewComments(
        review({ id: "9002" }),
        [{ id: "9002", nodeId: "PRR_other", author: "alice", state: "CHANGES_REQUESTED", body: "", submittedAt: null }],
        comments,
      ).map((entry) => entry.id),
    ).toEqual(["2"]);
    expect(
      matchInlineReviewComments(
        review({ id: "PRR_fallback", author: "@Alice", submittedAt: "2026-12-28T10:00:00.000Z" }),
        [
          {
            id: "9003",
            nodeId: "PRR_unknown",
            author: "alice",
            state: "CHANGES_REQUESTED",
            body: "",
            submittedAt: "2026-12-28T10:00:00Z",
          },
        ],
        comments,
      ).map((entry) => entry.id),
    ).toEqual(["3"]);
  });

  test("builds sanitized feedback with inline context and caps length", () => {
    const feedback = buildHumanPrFeedback(
      [
        review({
          body: "Fix token=ghp_secretReview12345 at /home/alice/repo/src/a.ts",
        }),
      ],
      [{ id: "9001", nodeId: "PRR_1", author: "alice", state: "CHANGES_REQUESTED", body: "", submittedAt: null }],
      [
        {
          id: "1",
          reviewId: "9001",
          path: "src/a.ts",
          line: 12,
          body: "Inline token=ghp_secretComment12345",
          author: "alice",
          submittedAt: null,
        },
      ],
      "",
    );
    expect(feedback).toContain("- src/a.ts:12 - Inline token=[redacted]");
    expect(feedback).toContain("Human PR review requested changes from @alice:");
    expect(feedback).not.toContain("ghp_secretReview12345");
    expect(feedback).not.toContain("ghp_secretComment12345");

    const huge = buildHumanPrFeedback([review({ body: "x".repeat(20_000) })], [], [], "");
    expect(huge.length).toBeLessThanOrEqual(MAX_HUMAN_PR_FEEDBACK_CHARS);
    expect(huge.endsWith("...[truncated]")).toBe(true);
  });
});
