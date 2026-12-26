import { describe, expect, test } from "bun:test";
import { parseReviewJson, reviewToFeedback } from "../src/factory/review";
import {
  MAX_COMMIT_MESSAGE_CHARS,
  MAX_PR_BODY_CHARS,
  MAX_PR_TITLE_CHARS,
  buildPullRequestBody,
  buildPullRequestReviewBody,
  buildPullRequestTitle,
  buildSnapshotCommitMessage,
  checkPublishGuard,
  sanitizePrText,
} from "../src/github/pr";

const headSha = "a".repeat(40);

describe("pull request body and publish guard", () => {
  test("title uses Conventional Commits format and respects max lengths", () => {
    expect(buildPullRequestTitle({ title: "Fix(cli):handle timeout", type: "bug" })).toBe(
      "fix(cli): handle timeout",
    );
    expect(buildPullRequestTitle({ title: "chore: update readme", type: "docs" })).toBe(
      "chore: update readme",
    );
    expect(buildPullRequestTitle({ title: "FEAT(API)!: remove v1", type: "bug" })).toBe(
      "feat(API)!: remove v1",
    );
    expect(buildPullRequestTitle({ title: "ci: update workflow", type: "feature" })).toBe(
      "ci: update workflow",
    );

    expect(buildPullRequestTitle({ title: "bug: crash on startup", type: "feature" })).toBe(
      "fix: crash on startup",
    );
    expect(buildPullRequestTitle({ title: "feature(cli): add flag", type: "bug" })).toBe(
      "feat(cli): add flag",
    );
    expect(buildPullRequestTitle({ title: "doc: update readme", type: "feature" })).toBe(
      "docs: update readme",
    );
    expect(buildPullRequestTitle({ title: "[Bug] Crash on startup", type: "feature" })).toBe(
      "fix: Crash on startup",
    );
    expect(buildPullRequestTitle({ title: "[Bug] Fix crash on startup", type: "bug" })).toBe(
      "fix: crash on startup",
    );
    expect(buildPullRequestTitle({ title: "[Chore] Bump deps", type: "feature" })).toBe(
      "chore: Bump deps",
    );
    expect(buildPullRequestTitle({ title: "[Tests] Cover parser", type: "feature" })).toBe(
      "test: Cover parser",
    );

    expect(buildPullRequestTitle({ title: "Crash on startup", type: "bug" })).toBe(
      "fix: Crash on startup",
    );
    expect(buildPullRequestTitle({ title: "Update README", type: "docs" })).toBe(
      "docs: Update README",
    );
    expect(buildPullRequestTitle({ title: "Refactor config loader", type: "feature" })).toBe(
      "refactor: config loader",
    );
    expect(buildPullRequestTitle({ title: "Bump prisma dependencies", type: "feature" })).toBe(
      "chore: Bump prisma dependencies",
    );
    expect(buildPullRequestTitle({ title: "Upgrade bun", type: "feature" })).toBe(
      "chore: Upgrade bun",
    );
    expect(buildPullRequestTitle({ title: "Clean up temp files", type: "feature" })).toBe(
      "chore: Clean up temp files",
    );
    expect(buildPullRequestTitle({ title: "Routine maintenance", type: "feature" })).toBe(
      "chore: Routine maintenance",
    );
    expect(buildPullRequestTitle({ title: "Add dark mode", type: "feature" })).toBe(
      "feat: Add dark mode",
    );
    expect(buildPullRequestTitle({ title: "Add\nthing", type: null, body: "" })).toBe(
      "feat: Add thing",
    );
    expect(buildPullRequestTitle("Crash in parser")).toBe("fix: Crash in parser");

    expect(buildPullRequestTitle({ title: "Fix crash on startup", type: "bug" })).toBe(
      "fix: crash on startup",
    );
    expect(buildPullRequestTitle({ title: "Fix - crash on startup", type: "bug" })).toBe(
      "fix: crash on startup",
    );
    expect(buildPullRequestTitle({ title: "Fix", type: "bug" })).toBe("fix: Fix");
    expect(buildPullRequestTitle({ title: "Fix-it tool", type: "bug" })).toBe("fix: Fix-it tool");

    const longPr = buildPullRequestTitle({ title: "x".repeat(400), type: "feature" });
    expect(longPr.length).toBe(MAX_PR_TITLE_CHARS);
    expect(longPr.startsWith("feat: ")).toBe(true);
    const longCommit = buildSnapshotCommitMessage({ title: "x".repeat(400), type: "feature" });
    expect(longCommit.length).toBe(MAX_COMMIT_MESSAGE_CHARS);
    expect(longCommit.startsWith("feat: ")).toBe(true);
  });

  test("body has required sections, sanitizes secrets/paths, and drops forbidden sections", () => {
    const item = {
      title: "Fix login",
      body: "Raw request body that must not appear",
      headSha,
      builderSummary: [
        "Implemented fix with token=secretvalue",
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
      acceptanceJson: JSON.stringify(["Login works"]),
    };
    const body = buildPullRequestBody({
      item,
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
    expect(body).not.toContain("## Request");
    expect(body).not.toContain("Raw request body that must not appear");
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
    const issueItem = {
      title: "Fix login",
      body: "Original GitHub issue body",
      headSha,
      builderSummary: `Use /Users/alice/secret token=ghp_secret123456\n${"line\n".repeat(20_000)}`,
      acceptanceJson: "[]",
      issueNumber: 42,
    };
    const body = buildPullRequestBody({
      item: issueItem,
      review,
      home: "/Users/alice",
    });
    expect(body.trimEnd().endsWith("Closes #42")).toBe(true);
    expect(body.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS);
    expect(body).not.toContain("## Request");
    expect(body).not.toContain("Original GitHub issue body");
    expect(body).not.toContain("ghp_secret123456");
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("## Evidence");

    const plain = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Done",
        acceptanceJson: "[]",
      },
      review,
      home: "/tmp/home",
    });
    expect(plain).not.toContain("Closes #");
    expect(plain).not.toContain("## Request");
  });

  test("body is truncated safely under 60000 chars and keeps the review", () => {
    const body = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "line of summary text\n".repeat(3500),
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
    expect(body).toContain("## Summary");
    expect(body).toContain("## Review");
    expect(body).toContain("Review summary stays visible");
    expect(body).toContain("## Acceptance criteria");
  });

  test("body orders sections with Closes # at the bottom", () => {
    const body = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Implemented feature",
        acceptanceJson: JSON.stringify(["Works"]),
        issueNumber: 99,
      },
      review: {
        verdict: "pass",
        headSha,
        summary: "Looks good",
        findings: [],
        securityConcerns: [],
        provider: "omp",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      home: "/tmp/home",
      evidence: {
        notes: "Verified locally",
        images: [],
      },
    });
    const summaryIdx = body.indexOf("## Summary");
    const acceptanceIdx = body.indexOf("## Acceptance criteria");
    const evidenceIdx = body.indexOf("## Evidence");
    const reviewIdx = body.indexOf("## Review");
    const closesIdx = body.indexOf("Closes #99");
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(acceptanceIdx).toBeGreaterThan(summaryIdx);
    expect(evidenceIdx).toBeGreaterThan(acceptanceIdx);
    expect(reviewIdx).toBeGreaterThan(evidenceIdx);
    expect(closesIdx).toBeGreaterThan(reviewIdx);
    expect(body.trimEnd().endsWith("\n\nCloses #99")).toBe(true);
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

  test("body emits sanitized server-authored evidence with notes and image links", () => {
    const body = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Implemented dark mode",
        acceptanceJson: "[]",
      },
      review: null,
      home: "/Users/alice",
      evidence: {
        notes:
          "Ran tests at /Users/alice/repo token=ghp_secret123456789\n## Test results\nraw output",
        images: [
          {
            file: "shots/shot-1.webp",
            caption: "Dark mode ] panel\nline",
          },
        ],
      },
    });

    expect(body).toContain("## Evidence");
    expect(body).toContain("![Dark mode \\] panel line](./shots/shot-1.webp)");
    expect(body).toContain("[section omitted]");
    expect(body).not.toContain("## Review");
    expect(body).not.toContain("skipped");
    expect(body).not.toContain("disabled");
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("ghp_secret123456789");
    expect(body).not.toContain("raw output");
    expect(body).not.toContain("## Test results");
  });

  test("body can omit evidence images while retaining notes and truncates large evidence notes", () => {
    const notesOnly = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Done",
        acceptanceJson: "[]",
      },
      review: null,
      home: "/tmp/home",
      evidence: {
        notes: "Verification report: bun test passed",
        images: [{ file: "shot.webp", caption: "UI" }],
      },
      includeImages: false,
    });
    expect(notesOnly).toContain("## Evidence");
    expect(notesOnly).toContain("Verification report: bun test passed");
    expect(notesOnly).not.toContain("![");
    expect(notesOnly).not.toContain("shot.webp");
    expect(notesOnly).not.toContain("## Review");
    expect(notesOnly).not.toContain("skipped");
    expect(notesOnly).not.toContain("disabled");

    const imagesOnly = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Done",
        acceptanceJson: "[]",
      },
      review: null,
      home: "/tmp/home",
      evidence: { images: [{ file: "shot.webp", caption: "UI" }] },
      includeImages: false,
    });
    expect(imagesOnly).not.toContain("## Evidence");
    expect(imagesOnly).not.toContain("## Review");
    expect(imagesOnly).not.toContain("skipped");
    expect(imagesOnly).not.toContain("disabled");

    const truncated = buildPullRequestBody({
      item: {
        headSha,
        builderSummary: "Summary stays visible",
        acceptanceJson: "[]",
      },
      review: {
        verdict: "pass",
        headSha,
        summary: "Review summary stays visible",
        findings: [],
        securityConcerns: [],
        provider: "omp",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      home: "/tmp/home",
      evidence: { notes: "Evidence detail ".repeat(5000), images: [] },
    });
    expect(truncated.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS);
    expect(truncated).toContain("## Summary\nSummary stays visible");
    expect(truncated).toContain("## Review");
    expect(truncated).toContain("Review summary stays visible");
    expect(truncated).toContain("## Evidence");
    expect(truncated).toContain("[truncated]");
  });

  test("review body formats verdict, findings, security concerns, sanitizes, and truncates", () => {
    const body = buildPullRequestReviewBody({
      review: {
        verdict: "request_changes",
        headSha,
        summary: "Found issue in /Users/alice/repo with token=ghp_reviewsecret12345",
        findings: ["Handle null in C:\\Users\\alice\\app.ts", "Line 1\nLine 2"],
        securityConcerns: ["Leaks Bearer abc.def.ghi"],
        provider: "omp",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      headSha,
      home: "/Users/alice",
    });

    expect(body).toContain("## Crispy Factory Review");
    expect(body).toContain("- Verdict: `request_changes`");
    expect(body).toContain(`- Head: \`${headSha}\``);
    expect(body).toContain("- Reviewer: `omp`");
    expect(body).toContain("### Summary");
    expect(body).toContain("### Findings");
    expect(body).toContain("- Line 1\n  Line 2");
    expect(body).toContain("### Security concerns");
    expect(body).not.toContain("ghp_reviewsecret12345");
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("C:\\Users\\alice");
    expect(body).not.toContain("abc.def.ghi");

    const huge = buildPullRequestReviewBody({
      review: {
        verdict: "pass",
        headSha,
        summary: "Summary stays visible",
        findings: ["Finding detail ".repeat(5000)],
        securityConcerns: [],
        provider: "omp",
        sessionId: "s1",
        at: "2026-01-01T00:00:00.000Z",
      },
      headSha,
      home: "/tmp/home",
    });
    expect(huge.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS);
    expect(huge).toContain("Summary stays visible");
    expect(huge).toContain("[truncated]");
  });
});
