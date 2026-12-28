import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInfo } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir, reviewerWorktreePath } from "../src/config";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { recoverAfterRunnerExit, recoverOnStartup } from "../src/factory/recovery";
import { TickEngine } from "../src/factory/tick";
import { BUILDER_NUDGE_PROMPT, BUILDER_STEP_INSTRUCTIONS } from "../src/prompts/builder";
import { AppError } from "../src/errors";
import {
  cancelItem,
  cleanupItem,
  retryItem,
  reviseItem,
  type OperatorContext,
} from "../src/operator/items";
import { RunnerHost } from "../src/runner/host";
import { SessionService } from "../src/sessions/service";
import { cleanupPath, makeTempBase } from "./test-helpers";

class FakeOperatorRunner {
  providerDetails: ProviderInfo[] = [
    { id: "antigravity", command: "agy", installed: true },
    { id: "omp", command: "omp", installed: true },
  ];
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  private startCounter = 0;

  getProviderDetails(): ProviderInfo[] {
    return this.providerDetails;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const record = params as Record<string, unknown>;
    this.calls.push({ method, params: record });
    if (method === "session.stop" || method === "session.cancel") return { ok: true } as T;
    if (method === "worktree.remove") return { removed: true } as T;
    if (method === "worktree.ensure") {
      return {
        worktreePath: record.worktreePath,
        branch: record.branch ?? "HEAD",
        headSha: record.commit ?? "0".repeat(40),
      } as T;
    }
    if (method === "session.start") {
      this.startCounter += 1;
      return { acpSessionId: `acp-op-${this.startCounter}` } as T;
    }
    if (method === "session.prompt") return { accepted: true } as T;
    if (method === "git.snapshot") {
      return {
        headSha: "0".repeat(40),
        committed: true,
        baseSha: "0".repeat(40),
        changedFiles: 1,
      } as T;
    }
    if (method === "git.push") return { pushed: true, headSha: record.headSha } as T;
    throw new Error(`Unexpected runner method: ${method}`);
  }

  callsOf(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.calls.filter((call) => call.method === method);
  }
}

class TokenSpy {
  revoked: string[] = [];
  revokeSession(sessionId: string): void {
    this.revoked.push(sessionId);
  }
}

let base: string;
let prisma: PrismaClient;

async function createProject(slug: string) {
  return prisma.project.create({
    data: {
      slug,
      name: slug,
      kind: "local",
      repoPath: join(base, slug),
      remoteUrl: `https://github.com/acme/${slug}.git`,
      githubOwner: "acme",
      githubRepo: slug,
      defaultBranch: "main",
      settingsJson: JSON.stringify({ issueIntakeEnabled: false, prReviewIntakeEnabled: false }),
    },
  });
}

async function createItem(
  projectId: string,
  stage: string,
  extra: Record<string, unknown> = {},
) {
  const id = randomUUID();
  return prisma.item.create({
    data: {
      id,
      projectId,
      title: `Item ${stage}`,
      body: "Body",
      type: "docs",
      stage,
      branchName: `crispy/${id}`,
      baseBranch: "main",
      ...extra,
    },
  });
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<void> {
  try {
    await promise;
    throw new Error("Expected operation to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).status).toBe(status);
  }
}

beforeAll(async () => {
  base = makeTempBase("crispy-operator-");
  const dbPath = join(base, "crispy.db");
  await runMigrations(dbPath);
  prisma = createPrismaClient(dbPath);
  await configureSqlite(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
  await cleanupPath(base);
});

beforeEach(async () => {
  await prisma.sessionEvent.deleteMany();
  await prisma.itemEvent.deleteMany();
  await prisma.session.deleteMany();
  await prisma.item.deleteMany();
  await prisma.project.deleteMany();
  await prisma.setting.deleteMany();
});

describe("operator item controls", () => {
  test("retry only works for blocked items, resets fields, increments attempts, and maps resumeAction", async () => {
    const project = await createProject("retry-proj");
    const runner = new FakeOperatorRunner();
    const ctx: OperatorContext = { prisma, runner, home: base };
    const blocked = await createItem(project.id, "blocked", {
      reason: "Publish failed",
      reasonCode: "pr_publish_failed",
      resumeAction: "review",
      finishedAt: new Date(),
      nudges: 2,
      revisionRounds: 3,
      mergeFailures: 2,
      autoSyncCount: 3,
      attempts: 1,
      prNumber: 9,
      prUrl: "https://github.com/acme/retry-proj/pull/9",
      prHeadSha: "a".repeat(40),
      headSha: "a".repeat(40),
      builderFeedback: "Keep me",
    });
    await retryItem(ctx, blocked.id);
    const retried = await prisma.item.findUniqueOrThrow({ where: { id: blocked.id } });
    expect(retried.stage).toBe("reviewing");
    expect(retried.reason).toBeNull();
    expect(retried.reasonCode).toBeNull();
    expect(retried.resumeAction).toBeNull();
    expect(retried.finishedAt).toBeNull();
    expect(retried.nudges).toBe(0);
    expect(retried.revisionRounds).toBe(0);
    expect(retried.mergeFailures).toBe(0);
    expect(retried.autoSyncCount).toBe(0);
    expect(retried.attempts).toBe(2);
    expect(retried.prNumber).toBe(9);
    expect(retried.prUrl).toBe("https://github.com/acme/retry-proj/pull/9");
    expect(retried.prHeadSha).toBe("a".repeat(40));
    expect(retried.branchName).toBe(blocked.branchName);
    expect(retried.builderFeedback).toBe("Keep me");
    expect(
      (await prisma.itemEvent.findMany({ where: { itemId: blocked.id }, orderBy: { seq: "asc" } })).map(
        (event) => event.type,
      ),
    ).toContain("retry");

    await expectAppError(retryItem(ctx, blocked.id), "item_not_retryable", 409);

    for (const [resumeAction, stage] of [
      ["build", "backlog"],
      ["merge", "ready"],
      [null, "backlog"],
    ] as const) {
      const item = await createItem(project.id, "blocked", { resumeAction });
      await retryItem(ctx, item.id);
      expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe(stage);
    }

    const budget = await createItem(project.id, "blocked", {
      reasonCode: "revision_budget_exhausted",
      resumeAction: "build",
      revisionRounds: 3,
      nudges: 1,
    });
    await retryItem(ctx, budget.id);
    const budgetReset = await prisma.item.findUniqueOrThrow({ where: { id: budget.id } });
    expect(budgetReset.stage).toBe("backlog");
    expect(budgetReset.reasonCode).toBeNull();
    expect(budgetReset.revisionRounds).toBe(0);
    expect(budgetReset.nudges).toBe(0);

    const missingPr = await createItem(project.id, "blocked", {
      reasonCode: "pr_not_found",
      resumeAction: "review",
      prNumber: 4,
      prUrl: "https://github.com/acme/retry-proj/pull/4",
      prHeadSha: "b".repeat(40),
      prHeadObservedAt: new Date(),
    });
    await retryItem(ctx, missingPr.id);
    const cleared = await prisma.item.findUniqueOrThrow({ where: { id: missingPr.id } });
    expect(cleared.stage).toBe("reviewing");
    expect(cleared.prNumber).toBeNull();
    expect(cleared.prUrl).toBeNull();
    expect(cleared.prHeadSha).toBeNull();
    expect(cleared.prHeadObservedAt).toBeNull();
  });

  test("retry with feedback resets fields, stores feedback, and overrides builder resumeAction to backlog", async () => {
    const project = await createProject("retry-feedback-proj");
    const ctx: OperatorContext = { prisma, runner: new FakeOperatorRunner(), home: base };
    const blocked = await createItem(project.id, "blocked", {
      type: "bug",
      reason: "Needs input",
      reasonCode: "builder_blocked",
      resumeAction: "merge",
      finishedAt: new Date(),
      nudges: 2,
      revisionRounds: 3,
      mergeFailures: 2,
      autoSyncCount: 2,
      attempts: 1,
      note: "old note",
      builderFeedback: "old feedback",
    });
    await retryItem(ctx, blocked.id, { feedback: "  Use the new API path  " });
    const retried = await prisma.item.findUniqueOrThrow({ where: { id: blocked.id } });
    expect(retried.stage).toBe("backlog");
    expect(retried.builderFeedback).toBe("Use the new API path");
    expect(retried.reason).toBeNull();
    expect(retried.reasonCode).toBeNull();
    expect(retried.resumeAction).toBeNull();
    expect(retried.finishedAt).toBeNull();
    expect(retried.note).toBeNull();
    expect(retried.nudges).toBe(0);
    expect(retried.revisionRounds).toBe(0);
    expect(retried.mergeFailures).toBe(0);
    expect(retried.autoSyncCount).toBe(0);
    expect(retried.attempts).toBe(2);
    const events = await prisma.itemEvent.findMany({
      where: { itemId: blocked.id },
      orderBy: { seq: "asc" },
    });
    expect(events.map((event) => event.type)).toContain("retry");
    expect(JSON.parse(events[events.length - 1]!.payloadJson!)).toMatchObject({
      resumeAction: "build",
      fromStage: "blocked",
      toStage: "backlog",
    });
  });

  test("retry allows all rejected reasons only with feedback and resets them to backlog", async () => {
    const project = await createProject("retry-rejected-proj");
    const ctx: OperatorContext = { prisma, runner: new FakeOperatorRunner(), home: base };
    for (const reasonCode of ["not_reproduced", "needs_info", "already_done", "out_of_scope"]) {
      const rejected = await createItem(project.id, "rejected", {
        type: reasonCode === "needs_info" || reasonCode === "already_done" ? "feature" : "bug",
        reasonCode,
        reason: "Rejected reason",
        finishedAt: new Date(),
        attempts: 1,
      });
      await expectAppError(retryItem(ctx, rejected.id), "validation_error", 400);
      await retryItem(ctx, rejected.id, { feedback: `Reopen after ${reasonCode}` });
      const retried = await prisma.item.findUniqueOrThrow({ where: { id: rejected.id } });
      expect(retried.stage).toBe("backlog");
      expect(retried.reason).toBeNull();
      expect(retried.reasonCode).toBeNull();
      expect(retried.finishedAt).toBeNull();
      expect(retried.builderFeedback).toBe(`Reopen after ${reasonCode}`);
      expect(retried.attempts).toBe(2);
    }
    for (const stage of ["ready", "building", "reviewing", "merged", "cancelled"]) {
      const item = await createItem(project.id, stage);
      await expectAppError(retryItem(ctx, item.id, { feedback: "feedback" }), "item_not_retryable", 409);
    }
  });

  test("retry with feedback on a review item resets review state and routes to reviewing", async () => {
    const project = await createProject("retry-review-feedback-proj");
    const ctx: OperatorContext = { prisma, runner: new FakeOperatorRunner(), home: base };
    const headSha = "a".repeat(40);
    const review = await createItem(project.id, "blocked", {
      type: "review",
      resumeAction: "merge",
      reason: "Merge failed",
      reasonCode: "merge_conflict",
      prNumber: 7,
      prUrl: "https://github.com/acme/retry-review-feedback-proj/pull/7",
      prHeadSha: headSha,
      headSha,
      reviewJson: JSON.stringify({ verdict: "pass", headSha }),
      prReviewPostedHeadSha: headSha,
      checksJson: JSON.stringify([{ name: "ci", state: "pass" }]),
      prHeadObservedAt: new Date(0),
      attempts: 1,
      revisionRounds: 1,
      mergeFailures: 1,
      autoSyncCount: 2,
      nudges: 1,
      finishedAt: new Date(),
      note: "old note",
    });
    await retryItem(ctx, review.id, { feedback: "Re-check the auth edge case" });
    const retried = await prisma.item.findUniqueOrThrow({ where: { id: review.id } });
    expect(retried.stage).toBe("reviewing");
    expect(retried.builderFeedback).toBe("Re-check the auth edge case");
    expect(retried.reviewJson).toBeNull();
    expect(retried.prReviewPostedHeadSha).toBeNull();
    expect(retried.checksJson).toBe("[]");
    expect(retried.prHeadObservedAt).not.toBeNull();
    expect(retried.resumeAction).toBeNull();
    expect(retried.reason).toBeNull();
    expect(retried.reasonCode).toBeNull();
    expect(retried.finishedAt).toBeNull();
    expect(retried.note).toBeNull();
    expect(retried.revisionRounds).toBe(0);
    expect(retried.mergeFailures).toBe(0);
    expect(retried.autoSyncCount).toBe(0);
    expect(retried.nudges).toBe(0);
    expect(retried.attempts).toBe(2);
  });

  test("revise requires ready stage, resets counters, records operator event, and routes builder items to building", async () => {
    const project = await createProject("revise-builder-proj");
    const ctx: OperatorContext = { prisma, runner: new FakeOperatorRunner(), home: base };
    const headSha = "a".repeat(40);
    const ready = await createItem(project.id, "ready", {
      type: "bug",
      reproductionJson: JSON.stringify({ summary: "reproduced" }),
      reason: "stale",
      reasonCode: "stale_code",
      resumeAction: "merge",
      finishedAt: new Date(),
      note: "stale note",
      nudges: 1,
      revisionRounds: 2,
      mergeFailures: 1,
      autoSyncCount: 3,
      attempts: 1,
      headSha,
    });
    await reviseItem(ctx, ready.id, "Add a regression test");
    const revised = await prisma.item.findUniqueOrThrow({ where: { id: ready.id } });
    expect(revised.stage).toBe("building");
    expect(revised.builderFeedback).toBe("Add a regression test");
    expect(revised.revisionRounds).toBe(0);
    expect(revised.mergeFailures).toBe(0);
    expect(revised.autoSyncCount).toBe(0);
    expect(revised.nudges).toBe(0);
    expect(revised.reason).toBeNull();
    expect(revised.reasonCode).toBeNull();
    expect(revised.resumeAction).toBeNull();
    expect(revised.finishedAt).toBeNull();
    expect(revised.note).toBeNull();
    expect(revised.attempts).toBe(2);
    const events = await prisma.itemEvent.findMany({
      where: { itemId: ready.id },
      orderBy: { seq: "asc" },
    });
    expect(events.map((event) => event.type)).toContain("operator_revision");

    for (const stage of ["queued", "backlog", "building", "reviewing", "blocked", "rejected", "merged", "cancelled"]) {
      const item = await createItem(project.id, stage);
      await expectAppError(reviseItem(ctx, item.id, "feedback"), "item_not_revisable", 409);
    }
  });

  test("revise on a review item clears review state and routes to reviewing", async () => {
    const project = await createProject("revise-review-proj");
    const ctx: OperatorContext = { prisma, runner: new FakeOperatorRunner(), home: base };
    const headSha = "b".repeat(40);
    const ready = await createItem(project.id, "ready", {
      type: "review",
      prNumber: 8,
      prUrl: "https://github.com/acme/revise-review-proj/pull/8",
      headSha,
      prHeadSha: headSha,
      reviewJson: JSON.stringify({ verdict: "pass", headSha }),
      prReviewPostedHeadSha: headSha,
      checksJson: JSON.stringify([{ name: "ci", state: "pass" }]),
      prHeadObservedAt: new Date(0),
      attempts: 1,
      revisionRounds: 1,
      mergeFailures: 1,
      autoSyncCount: 2,
      nudges: 1,
      finishedAt: new Date(),
      note: "old note",
    });
    await reviseItem(ctx, ready.id, "Check the new error path");
    const revised = await prisma.item.findUniqueOrThrow({ where: { id: ready.id } });
    expect(revised.stage).toBe("reviewing");
    expect(revised.builderFeedback).toBe("Check the new error path");
    expect(revised.reviewJson).toBeNull();
    expect(revised.prReviewPostedHeadSha).toBeNull();
    expect(revised.checksJson).toBe("[]");
    expect(revised.prHeadObservedAt).not.toBeNull();
    expect(revised.revisionRounds).toBe(0);
    expect(revised.mergeFailures).toBe(0);
    expect(revised.autoSyncCount).toBe(0);
    expect(revised.nudges).toBe(0);
    expect(revised.attempts).toBe(2);
    expect(revised.reason).toBeNull();
    expect(revised.reasonCode).toBeNull();
    expect(revised.resumeAction).toBeNull();
    expect(revised.finishedAt).toBeNull();
    expect(revised.note).toBeNull();
    const events = await prisma.itemEvent.findMany({
      where: { itemId: ready.id },
      orderBy: { seq: "asc" },
    });
    expect(events.map((event) => event.type)).toContain("operator_revision");
  });

  test("cancel stops active sessions, removes reviewer worktrees, preserves builder worktree/PR, and rejects terminal items", async () => {
    const project = await createProject("cancel-proj");
    const runner = new FakeOperatorRunner();
    const tokens = new TokenSpy();
    const ctx: OperatorContext = { prisma, runner, home: base, tokens };
    const item = await createItem(project.id, "reviewing", {
      prNumber: 3,
      prUrl: "https://github.com/acme/cancel-proj/pull/3",
      prHeadSha: "a".repeat(40),
      headSha: "a".repeat(40),
    });
    const builderPath = builderWorktreePath(base, project.slug, item.id);
    const reviewerPath = reviewerWorktreePath(base, project.slug, item.id, 1);
    mkdirSync(builderPath, { recursive: true });
    mkdirSync(reviewerPath, { recursive: true });
    const builderSession = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "builder",
        provider: "antigravity",
        status: "busy",
        worktreePath: builderPath,
      },
    });
    const reviewerSession = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        provider: "omp",
        status: "idle",
        worktreePath: reviewerPath,
      },
    });
    const closedSession = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        provider: "omp",
        status: "closed",
        worktreePath: reviewerPath,
      },
    });

    await cancelItem(ctx, item.id);
    const cancelled = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
    expect(cancelled.stage).toBe("cancelled");
    expect(cancelled.reasonCode).toBe("cancelled_by_user");
    expect(cancelled.finishedAt).not.toBeNull();
    expect(cancelled.prNumber).toBe(3);
    expect(cancelled.prUrl).toBe("https://github.com/acme/cancel-proj/pull/3");
    expect(existsSync(builderPath)).toBe(true);
    expect(runner.callsOf("session.stop").map((call) => call.params.sessionId).sort()).toEqual(
      [builderSession.id, reviewerSession.id].sort(),
    );
    expect(tokens.revoked.sort()).toEqual([builderSession.id, reviewerSession.id].sort());
    for (const id of [builderSession.id, reviewerSession.id]) {
      const row = await prisma.session.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe("closed");
      expect(row.endedAt).not.toBeNull();
      expect(row.lastError).toBe("cancelled_by_user");
    }
    expect((await prisma.session.findUniqueOrThrow({ where: { id: closedSession.id } })).status).toBe("closed");
    const removals = runner.callsOf("worktree.remove").map((call) => call.params.worktreePath);
    expect(removals).toContain(reviewerPath);
    expect(removals).not.toContain(builderPath);
    expect(
      (await prisma.itemEvent.findMany({ where: { itemId: item.id }, orderBy: { seq: "asc" } })).map(
        (event) => event.type,
      ),
    ).toContain("cancelled");

    for (const stage of ["merged", "rejected", "cancelled"]) {
      const terminal = await createItem(project.id, stage);
      await expectAppError(cancelItem(ctx, terminal.id), "item_not_cancellable", 409);
    }
  });

  test("cleanup is allowed only for terminal/blocked items, removes builder and reviewer worktrees with one prune, and preserves branch/PR", async () => {
    const project = await createProject("cleanup-proj");
    const runner = new FakeOperatorRunner();
    const ctx: OperatorContext = { prisma, runner, home: base };
    for (const stage of ["queued", "backlog", "building", "reviewing", "ready"]) {
      const active = await createItem(project.id, stage);
      await expectAppError(cleanupItem(ctx, active.id), "item_active", 409);
    }

    const item = await createItem(project.id, "blocked", {
      branchName: "crispy/keep-branch",
      headSha: "a".repeat(40),
      prNumber: 5,
      prUrl: "https://github.com/acme/cleanup-proj/pull/5",
    });
    const builderPath = builderWorktreePath(base, project.slug, item.id);
    const reviewerPath = reviewerWorktreePath(base, project.slug, item.id, 1);
    const evidenceDir = itemEvidenceDir(base, project.slug, item.id);
    mkdirSync(join(base, "worktrees", project.slug, item.id, "review-2"), { recursive: true });
    mkdirSync(join(evidenceDir, "shots"), { recursive: true });
    writeFileSync(join(evidenceDir, "manifest.json"), "{}");
    await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        provider: "omp",
        status: "closed",
        worktreePath: reviewerPath,
      },
    });
    await cleanupItem(ctx, item.id);
    expect(existsSync(evidenceDir)).toBe(false);
    const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.stage).toBe("blocked");
    expect(after.branchName).toBe("crispy/keep-branch");
    expect(after.headSha).toBe("a".repeat(40));
    expect(after.prNumber).toBe(5);
    expect(after.prUrl).toBe("https://github.com/acme/cleanup-proj/pull/5");
    const removals = runner.callsOf("worktree.remove");
    expect(removals.map((call) => call.params.worktreePath)).toEqual([
      builderPath,
      reviewerPath,
      join(base, "worktrees", project.slug, item.id, "review-2"),
    ]);
    expect(removals.every((call) => call.params.force === true)).toBe(true);
    expect(removals[0]?.params.prune).toBe(false);
    expect(removals[1]?.params.prune).toBe(false);
    expect(removals[2]?.params.prune).toBeUndefined();
    expect(
      (await prisma.itemEvent.findMany({ where: { itemId: item.id }, orderBy: { seq: "asc" } })).map(
        (event) => event.type,
      ),
    ).toContain("cleanup");

    for (const stage of ["merged", "rejected", "cancelled"]) {
      const terminal = await createItem(project.id, stage);
      await cleanupItem(ctx, terminal.id);
      expect((await prisma.item.findUniqueOrThrow({ where: { id: terminal.id } })).stage).toBe(stage);
    }
  });
});

describe("crash and runner failure recovery", () => {
  test("startup recovery fails active sessions, blocks building, keeps reviewing/ready, appends recovery markers, and cleans reviewer worktrees", async () => {
    const project = await createProject("recover-proj");
    const runner = new FakeOperatorRunner();
    const building = await createItem(project.id, "building");
    const reviewingChanges = await createItem(project.id, "reviewing", {
      headSha: "a".repeat(40),
      revisionRounds: 1,
      reviewJson: JSON.stringify({
        verdict: "request_changes",
        headSha: "a".repeat(40),
        summary: "Fix",
        findings: ["Fix it"],
        securityConcerns: [],
        provider: "omp",
        sessionId: "old",
        at: new Date().toISOString(),
      }),
    });
    const reviewingPending = await createItem(project.id, "reviewing", {
      headSha: "b".repeat(40),
    });
    const ready = await createItem(project.id, "ready");
    const builderSession = await prisma.session.create({
      data: { projectId: project.id, itemId: building.id, role: "builder", provider: "antigravity", status: "busy" },
    });
    const reviewerSession = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: reviewingPending.id,
        role: "reviewer",
        provider: "omp",
        status: "busy",
        worktreePath: reviewerWorktreePath(base, project.slug, reviewingPending.id, 1),
      },
    });
    const idleSession = await prisma.session.create({
      data: { projectId: project.id, itemId: ready.id, role: "builder", provider: "antigravity", status: "idle" },
    });
    const failedIds: string[] = [];
    await recoverOnStartup(prisma, {
      home: base,
      runner,
      onSessionFailed: (sessionId) => failedIds.push(sessionId),
    });

    expect(failedIds.sort()).toEqual([builderSession.id, reviewerSession.id, idleSession.id].sort());
    for (const sessionId of failedIds) {
      const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.status).toBe("failed");
      expect(session.lastError).toBe("server restarted");
      expect(session.endedAt).not.toBeNull();
    }
    const buildingAfter = await prisma.item.findUniqueOrThrow({ where: { id: building.id } });
    expect(buildingAfter.stage).toBe("blocked");
    expect(buildingAfter.reasonCode).toBe("session_interrupted");
    expect(buildingAfter.resumeAction).toBe("build");
    expect(buildingAfter.finishedAt).not.toBeNull();
    expect((await prisma.item.findUniqueOrThrow({ where: { id: reviewingChanges.id } })).stage).toBe("reviewing");
    expect((await prisma.item.findUniqueOrThrow({ where: { id: reviewingPending.id } })).stage).toBe("reviewing");
    expect((await prisma.item.findUniqueOrThrow({ where: { id: ready.id } })).stage).toBe("ready");
    expect(
      runner
        .callsOf("worktree.remove")
        .some((call) => call.params.worktreePath === reviewerSession.worktreePath),
    ).toBe(true);
    const events = await prisma.itemEvent.findMany({
      where: { itemId: { in: [building.id, reviewingChanges.id, reviewingPending.id, ready.id] } },
    });
    expect(events.filter((event) => event.type === "recovery").length).toBeGreaterThan(0);
    expect(events.filter((event) => event.type === "blocked").length).toBe(1);
  });

  test("tick after recovery continues reviewing items idempotently and replaces failed reviewer sessions", async () => {
    const project = await createProject("recover-tick-proj");
    const runner = new FakeOperatorRunner();
    const changes = await createItem(project.id, "reviewing", {
      headSha: "a".repeat(40),
      revisionRounds: 1,
      reviewJson: JSON.stringify({
        verdict: "request_changes",
        headSha: "a".repeat(40),
        summary: "Fix",
        findings: ["Fix it"],
        securityConcerns: [],
        provider: "omp",
        sessionId: "old",
        at: new Date().toISOString(),
      }),
    });
    const waiting = await createItem(project.id, "reviewing", { headSha: "b".repeat(40) });
    const staleReviewer1 = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: waiting.id,
        role: "reviewer",
        provider: "omp",
        status: "busy",
        headSha: "b".repeat(40),
        worktreePath: reviewerWorktreePath(base, project.slug, waiting.id, 1),
      },
    });
    const staleReviewer2 = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: changes.id,
        role: "reviewer",
        provider: "omp",
        status: "busy",
        headSha: "a".repeat(40),
        worktreePath: reviewerWorktreePath(base, project.slug, changes.id, 1),
      },
    });
    await recoverOnStartup(prisma, { home: base, runner });

    const sessionService = new SessionService({ prisma, runner });
    const ticker = new TickEngine(prisma, { home: base, sessionService, runner });
    await ticker.stop();
    try {
      await ticker.runTickNow();
      const changed = await prisma.item.findUniqueOrThrow({ where: { id: changes.id } });
      expect(changed.stage).toBe("building");
      expect(changed.revisionRounds).toBe(2);
      expect(changed.builderFeedback).toContain("Fix it");
      expect((await prisma.session.findUniqueOrThrow({ where: { id: staleReviewer2.id } })).status).toBe("failed");

      const waitingAfter = await prisma.item.findUniqueOrThrow({ where: { id: waiting.id } });
      expect(waitingAfter.stage).toBe("reviewing");
      const waitingEvents = await prisma.itemEvent.findMany({ where: { itemId: waiting.id } });
      expect(waitingEvents.some((event) => event.message.includes("reviewer_failed"))).toBe(false);
      const reviewerSessions = await prisma.session.findMany({
        where: { itemId: waiting.id, role: "reviewer" },
        orderBy: { startedAt: "asc" },
      });
      expect(reviewerSessions).toHaveLength(2);
      expect(reviewerSessions[0]!.id).toBe(staleReviewer1.id);
      expect(reviewerSessions[1]!.status).toBe("busy");
      expect(reviewerSessions[1]!.worktreePath).toBe(
        reviewerWorktreePath(base, project.slug, waiting.id, 2),
      );

      await ticker.runTickNow();
      expect((await prisma.item.findUniqueOrThrow({ where: { id: changes.id } })).revisionRounds).toBe(2);
      const promptCalls = runner.callsOf("session.prompt");
      expect(promptCalls.length).toBeGreaterThan(0);
    } finally {
      await ticker.stop();
    }
  });

  test("revise on a ready builder item prompts a warm idle builder session with feedback instead of nudging", async () => {
    const project = await createProject("revise-tick-proj");
    const runner = new FakeOperatorRunner();
    const ctx: OperatorContext = { prisma, runner, home: base };
    const ready = await createItem(project.id, "ready", {
      type: "bug",
      reproductionJson: JSON.stringify({ summary: "reproduced" }),
    });
    const session = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: ready.id,
        role: "builder",
        provider: "antigravity",
        status: "idle",
      },
    });
    await prisma.sessionEvent.create({
      data: { sessionId: session.id, seq: 1, type: "turn_started", payloadJson: "{}" },
    });
    await prisma.sessionEvent.create({
      data: { sessionId: session.id, seq: 2, type: "session_turn_end", payloadJson: "{}" },
    });
    await reviseItem(ctx, ready.id, "Handle the null case");

    const sessionService = new SessionService({ prisma, runner });
    const ticker = new TickEngine(prisma, { home: base, sessionService, runner });
    try {
      await ticker.runTickNow();
      const prompts = runner.callsOf("session.prompt");
      expect(prompts).toHaveLength(1);
      const prompt = String(prompts[0]!.params.text);
      expect(prompt).toContain("Handle the null case");
      expect(prompt).toContain(BUILDER_STEP_INSTRUCTIONS.revision);
      expect(prompt).not.toBe(BUILDER_NUDGE_PROMPT);
      const after = await prisma.item.findUniqueOrThrow({ where: { id: ready.id } });
      expect(after.stage).toBe("building");
      expect(after.nudges).toBe(0);
      const events = await prisma.itemEvent.findMany({
        where: { itemId: ready.id },
        orderBy: { seq: "asc" },
      });
      expect(events.map((event) => event.type)).toEqual(
        expect.arrayContaining(["operator_revision", "builder_revision_started"]),
      );
      expect((await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).status).toBe("busy");
      await ticker.runTickNow();
      expect(runner.callsOf("session.prompt")).toHaveLength(1);
    } finally {
      await ticker.stop();
    }
  });

  test("runner exit recovery marks active sessions failed and blocks building items while keeping reviewing/ready", async () => {
    const project = await createProject("runner-exit-proj");
    const building = await createItem(project.id, "building");
    const reviewing = await createItem(project.id, "reviewing", { headSha: "c".repeat(40) });
    const ready = await createItem(project.id, "ready");
    const busy = await prisma.session.create({
      data: { projectId: project.id, itemId: building.id, role: "builder", provider: "omp", status: "busy" },
    });
    const failedIds: string[] = [];
    await recoverAfterRunnerExit(prisma, 7, { onSessionFailed: (id) => failedIds.push(id) });
    expect(failedIds).toEqual([busy.id]);
    const session = await prisma.session.findUniqueOrThrow({ where: { id: busy.id } });
    expect(session.status).toBe("failed");
    expect(session.lastError).toContain("runner exited (7)");
    const buildingAfter = await prisma.item.findUniqueOrThrow({ where: { id: building.id } });
    expect(buildingAfter.stage).toBe("blocked");
    expect(buildingAfter.reasonCode).toBe("session_interrupted");
    expect(buildingAfter.resumeAction).toBe("build");
    expect((await prisma.item.findUniqueOrThrow({ where: { id: reviewing.id } })).stage).toBe("reviewing");
    expect((await prisma.item.findUniqueOrThrow({ where: { id: ready.id } })).stage).toBe("ready");
  });

  test("runner host invokes onExit when the runner process exits unexpectedly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crispy-runner-exit-"));
    const entry = join(dir, "exit-runner.ts");
    writeFileSync(
      entry,
      `#!/usr/bin/env bun
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let index = buffer.indexOf("\\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      const message = JSON.parse(line);
      if (message.method === "providers.list") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { providers: [] } }) + "\\n");
        setTimeout(() => process.exit(3), 30);
      } else if (message.method === "shutdown") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }) + "\\n");
        process.exit(0);
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
    );
    const exitInfo = Promise.withResolvers<{ code: number | null }>();
    const host = new RunnerHost({
      entryPath: entry,
      backoffMs: [10_000],
      onExit: (info) => exitInfo.resolve(info),
    });
    try {
      await host.start();
      const result = await Promise.race([
        exitInfo.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("onExit timeout")), 5000)),
      ]);
      expect(result.code).toBe(3);
    } finally {
      await host.stop();
      await cleanupPath(dir);
    }
  });
});
