import { describe, expect, test } from "bun:test";
import { DEFAULT_FACTORY_SETTINGS, type FactorySettings } from "@crispy-factory/contracts";
import type { Item, Project } from "@prisma/client";
import {
  BUILDER_NUDGE_PROMPT,
  BUILDER_STEP_INSTRUCTIONS,
  buildBuilderPrompt,
  resolveBuilderStep,
} from "../src/prompts/builder";
import { REVIEWER_NUDGE_PROMPT, buildReviewerPrompt } from "../src/prompts/reviewer";

const project = {
  id: "project-1",
  slug: "demo",
  name: "Demo",
  kind: "local",
  repoPath: "/repo",
  remoteUrl: "https://github.com/acme/demo.git",
  githubOwner: "acme",
  githubRepo: "demo",
  defaultBranch: "main",
  settingsJson: "{}",
  createdAt: new Date(),
  updatedAt: new Date(),
  archivedAt: null,
} as Project;

function makeItem(overrides: Partial<Item> = {}): Item {
  const now = new Date();
  return {
    id: "item-1",
    projectId: project.id,
    title: "Add feature",
    body: "Some request body",
    type: "feature",
    stage: "building",
    source: "cli",
    issueNumber: null,
    issueUrl: null,
    issueAuthor: null,
    issueTriggerLabelsJson: null,
    issueLabelCleanupStatus: null,
    prAuthor: null,
    prTriggerLabelsJson: null,
    prLabelCleanupStatus: null,
    prReviewPostedHeadSha: null,
    consumedPrReviewIdsJson: "[]",
    classificationJson: null,
    settingsJson: "{}",
    branchName: "crispy/item-1",
    headSha: null,
    prNumber: null,
    prUrl: null,
    prHeadSha: null,
    prHeadObservedAt: null,
    baseBranch: "main",
    specText: null,
    acceptanceJson: "[]",
    reproductionJson: null,
    builderSummary: null,
    builderFeedback: null,
    reviewJson: null,
    checksJson: "[]",
    revisionRounds: 0,
    mergeFailures: 0,
    autoSyncCount: 0,
    attempts: 0,
    nudges: 0,
    resumeAction: null,
    reasonCode: null,
    reason: null,
    note: null,
    mergeSha: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    mergedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

const settings: FactorySettings = { ...DEFAULT_FACTORY_SETTINGS, protectedPaths: ["prisma/migrations/**"] };

describe("builder prompts", () => {
  test("prompt includes request, spec, feedback, protected paths, rules, and step instructions", () => {
    const item = makeItem({
      type: "bug",
      reproductionJson: JSON.stringify({ summary: "reproduced" }),
      specText: "Fix startup crash",
      acceptanceJson: JSON.stringify(["Crash no longer occurs"]),
      builderFeedback: "Handle null config",
    });
    const prompt = buildBuilderPrompt({
      item,
      project,
      worktreePath: "/home/worktrees/demo/item-1/builder",
      evidenceDir: "/home/evidence/demo/item-1",
      branchName: "crispy/item-1",
      baseBranch: "main",
      settings,
    });

    expect(prompt).toContain("You are a builder agent for Crispy Factory.");
    expect(prompt).toContain("Evidence dir: /home/evidence/demo/item-1");
    expect(prompt).toContain("Optional PR evidence");
    expect(prompt).toContain("prefer .webp");
    expect(prompt).toContain("evidence.notes");
    expect(prompt).toContain("re-submit any still-relevant evidence");
    expect(prompt).toContain("bound to each snapshot");
    expect(prompt).toContain("<request>");
    expect(prompt).toContain("Title: Add feature");
    expect(prompt).toContain("Some request body");
    expect(prompt).toContain("</request>");
    expect(prompt).toContain("<spec>");
    expect(prompt).toContain("Fix startup crash");
    expect(prompt).toContain("- Crash no longer occurs");
    expect(prompt).toContain("<feedback>");
    expect(prompt).toContain("Handle null config");
    expect(prompt).toContain("Do not modify protected paths: prisma/migrations/**");
    expect(prompt).toContain("Do not commit, push, open a pull request, or merge");
    expect(prompt).toContain("Work only in this worktree");
    expect(prompt).toContain(BUILDER_STEP_INSTRUCTIONS.revision);
    expect(prompt).toContain("/home/worktrees/demo/item-1/builder");
    expect(prompt).toContain("Branch: crispy/item-1, based on origin/main");
    expect(prompt).not.toContain("agent skills");
    expect(prompt).not.toContain("GitHub issue:");
  });

  test("prompt includes GitHub issue reference when present without local paths or secrets", () => {
    const prompt = buildBuilderPrompt({
      item: makeItem({
        type: "bug",
        issueNumber: 42,
        issueUrl: "https://github.com/acme/demo/issues/42",
        issueAuthor: "octocat",
      }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/builder",
      evidenceDir: "/home/evidence/demo/item-1",
      branchName: "crispy/item-1",
      baseBranch: "main",
      settings,
    });
    expect(prompt).toContain("GitHub issue: #42 by @octocat https://github.com/acme/demo/issues/42");
    expect(prompt).not.toContain("SECRET");
  });

  test("prompt includes builderSkills when set and ignores reviewerSkills", () => {
    const prompt = buildBuilderPrompt({
      item: makeItem({ type: "docs" }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/builder",
      evidenceDir: "/home/evidence/demo/item-1",
      branchName: "crispy/item-1",
      baseBranch: "main",
      settings: {
        ...settings,
        builderSkills: ["ponytail", "domain-modeling"],
        reviewerSkills: ["code-review"],
      },
    });
    expect(prompt).toContain("Before starting, load and follow these agent skills");
    expect(prompt).toContain("ponytail, domain-modeling");
    expect(prompt).not.toContain("code-review");
  });

  test("resolveBuilderStep follows pipeline rules and keeps strict gates before feedback", () => {
    expect(resolveBuilderStep(makeItem({ type: "bug" }))).toBe("reproduce");
    expect(resolveBuilderStep(makeItem({ type: "bug", reproductionJson: "{}" }))).toBe("fix");
    expect(resolveBuilderStep(makeItem({ type: "feature" }))).toBe("analyze");
    expect(resolveBuilderStep(makeItem({ type: "feature", specText: "spec" }))).toBe("implement");
    expect(resolveBuilderStep(makeItem({ type: "docs" }))).toBe("docs");
    expect(
      resolveBuilderStep(makeItem({ type: "bug", reproductionJson: "{}", builderFeedback: "fix this" })),
    ).toBe("revision");
    expect(resolveBuilderStep(makeItem({ type: "bug", builderFeedback: "fix this" }))).toBe("reproduce");
    expect(resolveBuilderStep(makeItem({ type: "feature", builderFeedback: "fix this" }))).toBe("analyze");
  });

  test("gated builder steps still render feedback in the prompt", () => {
    for (const [type, expectedStep] of [
      ["bug", "reproduce"],
      ["feature", "analyze"],
    ] as const) {
      const prompt = buildBuilderPrompt({
        item: makeItem({ type, builderFeedback: "Use the new API path" }),
        project,
        worktreePath: "/home/worktrees/demo/item-1/builder",
        evidenceDir: "/home/evidence/demo/item-1",
        branchName: "crispy/item-1",
        baseBranch: "main",
        settings,
      });
      expect(prompt).toContain(BUILDER_STEP_INSTRUCTIONS[expectedStep]);
      expect(prompt).toContain("<feedback>\nUse the new API path\n</feedback>");
    }
  });

  test("nudge prompt asks for crispy_finish", () => {
    expect(BUILDER_NUDGE_PROMPT).toContain("crispy_finish");
    expect(BUILDER_NUDGE_PROMPT).toContain("Continue the current step");
  });
});

describe("reviewer prompts", () => {
  test("prompt includes request, spec, acceptance criteria, headSha and read-only rules without evidence", () => {
    const item = makeItem({
      type: "feature",
      title: "Add CSV export",
      body: "Export rows to CSV",
      specText: "Use streaming CSV encoding",
      acceptanceJson: JSON.stringify(["Exports rows", "Handles empty input"]),
      reproductionJson: JSON.stringify({ evidence: "SECRET-EVIDENCE-LOG" }),
    });
    const prompt = buildReviewerPrompt({
      item,
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "a".repeat(40),
    });

    expect(prompt).toContain("You are an independent reviewer for Crispy Factory.");
    expect(prompt).toContain("Review commit " + "a".repeat(40) + " against base main.");
    expect(prompt).toContain("Repository: acme/demo");
    expect(prompt).toContain("/home/worktrees/demo/item-1/review-1");
    expect(prompt).toContain("<request>");
    expect(prompt).toContain("Export rows to CSV");
    expect(prompt).toContain("<spec>");
    expect(prompt).toContain("Use streaming CSV encoding");
    expect(prompt).toContain("<acceptance>");
    expect(prompt).toContain("- Handles empty input");
    expect(prompt).toContain("Do not modify files, do not commit, do not push, do not create a PR.");
    expect(prompt).toContain('using headSha "' + "a".repeat(40) + '"');
    expect(prompt).not.toContain("SECRET-EVIDENCE-LOG");
    expect(prompt).not.toContain("agent skills");
    expect(prompt).not.toContain("GitHub issue:");
    expect(prompt).not.toContain("<evidence>");
  });

  test("prompt adapts for external PR review items", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({
        type: "review",
        title: "Refactor auth helper",
        body: "Simplifies token parsing",
        prNumber: 42,
      }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "b".repeat(40),
    });

    expect(prompt).toContain("Review pull request #42 at commit " + "b".repeat(40) + " against base main.");
    expect(prompt).toContain("Pull request: #42");
    expect(prompt).toContain("git diff origin/main...HEAD");
    expect(prompt).toContain("do not comment directly via gh");
    expect(prompt).not.toContain("before any pull request is published");
  });

  test("external PR review prompt includes operator feedback when set", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({
        type: "review",
        prNumber: 42,
        builderFeedback: "Focus on the auth edge case",
      }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "b".repeat(40),
    });
    expect(prompt).toContain("<operator_feedback>");
    expect(prompt).toContain("Focus on the auth edge case");
    expect(prompt).toContain("</operator_feedback>");
  });

  test("builder review prompt omits operator feedback section", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({
        type: "feature",
        specText: "Add dark mode",
        builderFeedback: "Should not appear as operator feedback",
      }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "a".repeat(40),
    });
    expect(prompt).not.toContain("<operator_feedback>");
    expect(prompt).not.toContain("Should not appear as operator feedback");
  });

  test("prompt includes builder-submitted evidence when provided", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({ type: "feature", specText: "Add dark mode" }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "a".repeat(40),
      evidence: {
        notes: "Ran bun test: 12 passed",
        images: [
          {
            path: "/home/evidence/demo/item-1/shot.webp",
            caption: "Dark mode panel",
          },
        ],
      },
    });
    expect(prompt).toContain("<evidence>");
    expect(prompt).toContain("Ran bun test: 12 passed");
    expect(prompt).toContain("- /home/evidence/demo/item-1/shot.webp - Dark mode panel");
    expect(prompt).toContain("</evidence>");
  });

  test("prompt includes GitHub issue reference when present", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({
        type: "bug",
        issueNumber: 42,
        issueUrl: "https://github.com/acme/demo/issues/42",
        issueAuthor: "octocat",
      }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "a".repeat(40),
    });
    expect(prompt).toContain("GitHub issue: #42 by @octocat https://github.com/acme/demo/issues/42");
  });

  test("prompt includes reviewerSkills when set", () => {
    const prompt = buildReviewerPrompt({
      item: makeItem({ type: "feature" }),
      project,
      worktreePath: "/home/worktrees/demo/item-1/review-1",
      baseBranch: "main",
      headSha: "a".repeat(40),
      settings: { reviewerSkills: ["code-review", "security-review"] },
    });
    expect(prompt).toContain("Before starting, load and follow these agent skills");
    expect(prompt).toContain("code-review, security-review");
  });

  test("reviewer nudge asks for crispy_submit_review", () => {
    expect(REVIEWER_NUDGE_PROMPT).toContain("crispy_submit_review");
  });
});
