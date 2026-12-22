import { describe, expect, test } from "bun:test";
import { parseReviewJson, reviewToFeedback } from "../src/factory/review";
import {
  MAX_PR_BODY_CHARS,
  MAX_PR_TITLE_CHARS,
  buildPullRequestBody,
  buildPullRequestTitle,
  checkPublishGuard,
  sanitizePrText,
} from "../src/github/pr";

const headSha = "a".repeat(40);

describe("pull request body and publish guard", () => {
  test("title is prefixed and capped at 256 characters", () => {
    expect(buildPullRequestTitle("Add thing")).toBe("crispy: Add thing");
    const long = buildPullRequestTitle("x".repeat(400));
    expect(long.length).toBe(MAX_PR_TITLE_CHARS);
    expect(long.startsWith("crispy: ")).toBe(true);
  });

  test("body has required sections, sanitizes secrets/paths, and drops forbidden sections", () => {
    const body = buildPullRequestBody({
      item: {
        title: "Fix login",
        body: [
          "Use the config at C:\\Users\\alice\\secret\\config.json",
          "Home copy: /home/alice/project/.env",
          "Token: ghp_superSecret123456 and Bearer abc.def.ghi",
          "Internal host 192.168.1.25 and 10.0.0.7",
          "## Evidence",
          "raw log line with stack trace",
          "## Test results",
          "- raw passing output",
          "## Notes",
          "Keep this line",
        ].join("\n"),
        headSha,
        builderSummary: "Implemented fix with token=secretvalue",
        acceptanceJson: JSON.stringify(["Login works"]),
      },
      review: {
        verdict: "pass",
        headSha,
        summary: "Looks correct in /Users/alice/repo and 127.0.0.1",
        findings: [],
        securityConcerns: [],
        provider: "omp",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      home: "/Users/alice",
    });

    expect(body).toContain("## Summary");
    expect(body).toContain("## Request");
    expect(body).toContain("## Acceptance criteria");
    expect(body).toContain("- Login works");
    expect(body).toContain("## Review");
    expect(body).toContain("- Verdict: `pass`");
    expect(body).toContain(`- Head: \`${headSha}\``);
    expect(body).toContain("- Reviewer: `omp`");
    expect(body).toContain("Looks correct");
    expect(body).toContain("Keep this line");
    expect(body).not.toContain("raw log line");
    expect(body).not.toContain("raw passing output");
    expect(body).not.toContain("## Evidence");
    expect(body).not.toContain("## Test results");
    expect(body).not.toContain("ghp_superSecret123456");
    expect(body).not.toContain("abc.def.ghi");
    expect(body).not.toContain("secretvalue");
    expect(body).not.toContain("C:\\Users\\alice");
    expect(body).not.toContain("/home/alice");
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("192.168.1.25");
    expect(body).not.toContain("127.0.0.1");
    expect(body).not.toContain("10.0.0.7");
  });

  test("body includes Closes #issueNumber for GitHub issue items and keeps it after truncation", () => {
    const review = {
      verdict: "pass" as const,
      headSha,
      summary: "Looks good",
      findings: [],
      securityConcerns: [],
      provider: "omp",
      sessionId: "s1",
      at: "2026-01-01T00:00:00.000Z",
    };
    const body = buildPullRequestBody({
      item: {
        title: "Fix login",
        body: `Use /Users/alice/secret token=ghp_secret123456\n${"line\n".repeat(20_000)}`,
        headSha,
        builderSummary: "Done",
        acceptanceJson: "[]",
        issueNumber: 42,
      },
      review,
      home: "/Users/alice",
    });
    expect(body).toContain("Closes #42");
    expect(body.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS);
    expect(body).not.toContain("ghp_secret123456");
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("## Evidence");

    const plain = buildPullRequestBody({
      item: {
        title: "No issue",
        body: "Details",
        headSha,
        builderSummary: "Done",
        acceptanceJson: "[]",
      },
      review,
      home: "/tmp/home",
    });
    expect(plain).not.toContain("Closes #");
  });

  test("body is truncated safely under 60000 chars and keeps the review", () => {
    const body = buildPullRequestBody({
      item: {
        title: "Huge item",
        body: "line of request text\n".repeat(3500),
        headSha,
        builderSummary: "short summary",
        acceptanceJson: JSON.stringify(Array.from({ length: 20 }, (_, i) => `criterion ${i}`)),
      },
      review: {
        verdict: "pass",
        headSha,
        summary: "Review summary stays visible",
        findings: [],
        securityConcerns: [],
        provider: "antigravity",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      home: "/tmp/home",
    });
    expect(body.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS);
    expect(body).toContain("## Review");
    expect(body).toContain("Review summary stays visible");
    expect(body).toContain("## Acceptance criteria");
  });

  test("publish guard enforces stage, head, review binding, and approval", () => {
    const baseItem = { stage: "reviewing", headSha, prNumber: null, prHeadSha: null };
    const review = parseReviewJson(
      JSON.stringify({
        verdict: "pass",
        headSha,
        summary: "ok",
        findings: [],
        securityConcerns: [],
        provider: "omp",
        sessionId: "s",
        at: "t",
      }),
    )!;
    expect(checkPublishGuard(baseItem, { requireReviewer: true }, review)).toEqual({ allowed: true });
    expect(checkPublishGuard({ ...baseItem, stage: "building" }, { requireReviewer: true }, review).allowed).toBe(false);
    expect(checkPublishGuard({ ...baseItem, headSha: null }, { requireReviewer: true }, review).allowed).toBe(false);
    expect(checkPublishGuard(baseItem, { requireReviewer: true }, null)).toEqual({
      allowed: false,
      reason: "review_required",
    });
    expect(checkPublishGuard(baseItem, { requireReviewer: true }, { ...review, headSha: "b".repeat(40) }).allowed).toBe(false);
    expect(checkPublishGuard(baseItem, { requireReviewer: true }, { ...review, verdict: "request_changes" }).allowed).toBe(false);
    expect(checkPublishGuard({ ...baseItem, prNumber: 4, prHeadSha: headSha }, { requireReviewer: true }, review)).toEqual({
      allowed: false,
      reason: "already_published",
    });
    expect(checkPublishGuard({ ...baseItem, prNumber: 4, prHeadSha: "c".repeat(40) }, { requireReviewer: true }, review).allowed).toBe(true);
    expect(checkPublishGuard(baseItem, { requireReviewer: false }, null)).toEqual({ allowed: true });
  });

  test("review feedback and sanitizer handle malformed review JSON", () => {
    expect(parseReviewJson(null)).toBeNull();
    expect(parseReviewJson("not json")).toBeNull();
    expect(parseReviewJson(JSON.stringify({ verdict: "reject", headSha }))).toBeNull();
    const review = parseReviewJson(
      JSON.stringify({
        verdict: "request_changes",
        headSha,
        summary: "",
        findings: ["Fix the edge case", "Add a test"],
        securityConcerns: ["Do not log secrets"],
        provider: "omp",
        sessionId: "s",
        at: "t",
      }),
    );
    expect(review).not.toBeNull();
    const feedback = reviewToFeedback(review!, 200);
    expect(feedback).toContain("request_changes");
    expect(feedback).toContain("Fix the edge case");
    expect(feedback).toContain("Do not log secrets");
    expect(feedback.length).toBeLessThanOrEqual(200);
    expect(sanitizePrText("token=abc123 gh auth login", "")).not.toContain("abc123");
  });
});
