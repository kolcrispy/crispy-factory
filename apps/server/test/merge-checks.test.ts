import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitMergeBaseResult, ProviderInfo } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { builderWorktreePath, reviewerWorktreePath } from "../src/config";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import {
  MERGE_CHECK_NAMES,
  allMergeChecksPass,
  parseStoredChecks,
} from "../src/factory/checks";
import { TickEngine } from "../src/factory/tick";
import { SessionService } from "../src/sessions/service";
import { cleanupPath, makeTempBase, writeFakeGh } from "./test-helpers";

class FakeMergeRunner {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  providerDetails: ProviderInfo[] = [
    { id: "antigravity", command: "agy", installed: true },
    { id: "omp", command: "omp", installed: true },
  ];
  failRemove = false;
  mergeBaseResult: GitMergeBaseResult = {
    status: "conflict",
    headSha: "a".repeat(40),
    conflictedFiles: ["src/changed.ts"],
  };
  private startCounter = 0;

  getProviderDetails(): ProviderInfo[] {
    return this.providerDetails;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const record = params as Record<string, unknown>;
    this.calls.push({ method, params: record });
    if (method === "worktree.ensure") {
      return {
        worktreePath: record.worktreePath,
        branch: record.branch ?? "HEAD",
        headSha: record.commit ?? "0".repeat(40),
      } as T;
    }
    if (method === "worktree.remove") {
      if (this.failRemove) throw new Error("worktree remove failed");
      return { removed: true } as T;
    }
    if (method === "session.start") {
      this.startCounter += 1;
      return { acpSessionId: `acp-merge-${this.startCounter}` } as T;
    }
    if (method === "session.prompt") return { accepted: true } as T;
    if (method === "session.cancel" || method === "session.stop") return { ok: true } as T;
    if (method === "git.push") return { pushed: true, headSha: record.headSha } as T;
    if (method === "git.mergeBase") return this.mergeBaseResult as T;
    if (method === "git.snapshot") {
      return {
        headSha: record.headSha ?? "a".repeat(40),
        committed: true,
        baseSha: "0".repeat(40),
        changedFiles: 1,
      } as T;
    }
    throw new Error(`Unexpected runner method: ${method}`);
  }

  callsOf(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.calls.filter((call) => call.method === method);
  }
}

interface TestStack {
  runner: FakeMergeRunner;
  ticker: TickEngine;
  clock: { now: number };
}

interface FakePr {
  number: number;
  url: string;
  state: string;
  head: string;
  base: string;
  title: string;
  body: string;
  headRefOid: string;
  mergeable: string;
  mergeStateStatus: string;
  statusCheckRollup: unknown[];
  files: Array<{ path: string }>;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  reviewDecision?: string | null;
  reviews?: Array<Record<string, unknown>>;
  restReviews?: Array<Record<string, unknown>>;
  reviewComments?: Array<Record<string, unknown>>;
}

let base: string;
let prisma: PrismaClient;
let fakeGhPath: string;
let ghLogPath: string;
let ghBodyLogPath: string;
let ghStatePath: string;
let ghFailFile: string;
let ghCiFile: string;
const originalEnv: Record<string, string | undefined> = {};
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

function setEnv(key: string, value: string): void {
  originalEnv[key] = process.env[key];
  process.env[key] = value;
}

function clearGhFiles(): void {
  for (const path of [ghLogPath, ghBodyLogPath, ghStatePath, ghFailFile, ghCiFile]) {
    rmSync(path, { force: true });
  }
}

function setFailMode(mode: string | null): void {
  if (!mode) {
    rmSync(ghFailFile, { force: true });
    return;
  }
  writeFileSync(ghFailFile, mode);
}

function writeCiFixture(fixture: {
  runs?: Array<Record<string, unknown>>;
  checkRuns?: Array<Record<string, unknown>>;
  annotations?: Record<string, Array<Record<string, unknown>>>;
}): void {
  writeFileSync(ghCiFile, JSON.stringify(fixture));
}

function ghCalls(): string[][] {
  if (!existsSync(ghLogPath)) return [];
  return readFileSync(ghLogPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

function readStateFile(): { nextNumber: number; prs: FakePr[] } {
  if (!existsSync(ghStatePath)) return { nextNumber: 1, prs: [] };
  return JSON.parse(readFileSync(ghStatePath, "utf8")) as { nextNumber: number; prs: FakePr[] };
}

function writeStateFile(state: { nextNumber: number; prs: FakePr[] }): void {
  writeFileSync(ghStatePath, JSON.stringify(state, null, 2));
}

function writePr(pr: FakePr): void {
  const state = readStateFile();
  state.prs = state.prs.filter((entry) => entry.number !== pr.number);
  state.prs.push(pr);
  state.nextNumber = Math.max(state.nextNumber, pr.number + 1);
  writeStateFile(state);
}

function updatePr(number: number, patch: Partial<FakePr>): void {
  const state = readStateFile();
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) throw new Error(`Missing fake PR #${number}`);
  Object.assign(pr, patch);
  writeStateFile(state);
}

function makePr(
  projectSlug: string,
  item: { branchName: string | null; headSha: string | null; prNumber: number | null; prUrl: string | null },
  overrides: Partial<FakePr> = {},
): FakePr {
  const number = item.prNumber ?? 1;
  return {
    number,
    url: item.prUrl ?? `https://github.com/acme/${projectSlug}/pull/${number}`,
    state: "OPEN",
    head: item.branchName ?? "",
    base: "main",
    title: "crispy: Change code",
    body: "",
    headRefOid: item.headSha ?? HEAD_A,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
    files: [{ path: "src/changed.ts" }],
    mergedAt: null,
    mergeCommit: null,
    ...overrides,
  };
}

async function createStack(clockStart = Date.now()): Promise<TestStack> {
  const runner = new FakeMergeRunner();
  const clock = { now: clockStart };
  const sessionService = new SessionService({ prisma, runner });
  const ticker = new TickEngine(prisma, {
    home: base,
    sessionService,
    runner,
    now: () => clock.now,
  });
  await ticker.stop();
  return { runner, ticker, clock };
}

async function createProject(slug: string, settings: Record<string, unknown> = {}) {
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
      settingsJson: JSON.stringify({ issueIntakeEnabled: false, prReviewIntakeEnabled: false, ...settings }),
    },
  });
}

function passReviewFor(headSha: string) {
  return {
    verdict: "pass",
    headSha,
    summary: "Looks good",
    findings: [],
    securityConcerns: [],
    provider: "omp",
    sessionId: "reviewer-session",
    at: new Date().toISOString(),
  };
}

async function seedPublishedItem(
  project: { id: string; slug: string },
  options: {
    stage?: "reviewing" | "ready" | "blocked";
    headSha?: string;
    prHeadSha?: string;
    prNumber?: number;
    prHeadObservedAt?: Date;
    reviewJson?: string | null;
    checksJson?: string;
    consumedPrReviewIdsJson?: string;
    revisionRounds?: number;
    autoSyncCount?: number;
    settingsJson?: string;
  } = {},
) {
  const id = randomUUID();
  const headSha = options.headSha ?? HEAD_A;
  const prNumber = options.prNumber ?? 1;
  const branchName = `crispy/${id}`;
  return prisma.item.create({
    data: {
      id,
      projectId: project.id,
      title: "Change code",
      body: "Implement change",
      type: "feature",
      stage: options.stage ?? "reviewing",
      branchName,
      headSha,
      prNumber,
      prUrl: `https://github.com/acme/${project.slug}/pull/${prNumber}`,
      prHeadSha: options.prHeadSha ?? headSha,
      prHeadObservedAt: options.prHeadObservedAt ?? new Date(Date.now() - 20 * 60_000),
      baseBranch: "main",
      builderSummary: "Done",
      acceptanceJson: JSON.stringify(["Works"]),
      reviewJson:
        options.reviewJson === undefined ? JSON.stringify(passReviewFor(headSha)) : options.reviewJson,
      checksJson: options.checksJson ?? "[]",
      ...(options.consumedPrReviewIdsJson !== undefined
        ? { consumedPrReviewIdsJson: options.consumedPrReviewIdsJson }
        : {}),
      ...(options.revisionRounds !== undefined ? { revisionRounds: options.revisionRounds } : {}),
      ...(options.autoSyncCount !== undefined ? { autoSyncCount: options.autoSyncCount } : {}),
      ...(options.settingsJson !== undefined ? { settingsJson: options.settingsJson } : {}),
    },
  });
}

async function itemEvents(itemId: string): Promise<Array<{ type: string; message: string }>> {
  return prisma.itemEvent.findMany({
    where: { itemId },
    orderBy: { seq: "asc" },
    select: { type: true, message: true },
  });
}

async function storedChecks(itemId: string) {
  const item = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
  return parseStoredChecks(item.checksJson);
}

describe("post-PR merge checks, ready, merge, and cleanup", () => {
  beforeAll(async () => {
    base = makeTempBase("crispy-merge-");
    const dbPath = join(base, "crispy.db");
    await runMigrations(dbPath);
    prisma = createPrismaClient(dbPath);
    await configureSqlite(prisma);
    fakeGhPath = writeFakeGh(base);
    ghLogPath = join(base, "gh.log");
    ghBodyLogPath = join(base, "gh-bodies.log");
    ghStatePath = join(base, "gh-pr-state.json");
    ghFailFile = join(base, "gh-fail-mode.txt");
    ghCiFile = join(base, "gh-ci-fixture.json");
    setEnv("CRISPY_GH_BIN", fakeGhPath);
    setEnv("FAKE_GH_LOG", ghLogPath);
    setEnv("FAKE_GH_BODY_LOG", ghBodyLogPath);
    setEnv("FAKE_GH_PR_STATE_FILE", ghStatePath);
    setEnv("FAKE_GH_FAIL_MODE_FILE", ghFailFile);
    setEnv("FAKE_GH_CI_FILE", ghCiFile);
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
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
    clearGhFiles();
  });

  test("all five checks pass to ready, wait for manual merge, then settle merged and clean builder/reviewer worktrees once", async () => {
    const project = await createProject("merge-ready-proj");
    const item = await seedPublishedItem(project);
    await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        provider: "omp",
        status: "closed",
        worktreePath: reviewerWorktreePath(base, project.slug, item.id, 1),
      },
    });
    writePr(makePr(project.slug, item));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const ready = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(ready.stage).toBe("ready");
      expect(ready.finishedAt).toBeNull();
      expect(ready.mergeFailures).toBe(0);
      const checks = parseStoredChecks(ready.checksJson);
      expect(checks).not.toBeNull();
      expect(checks!.map((check) => check.name)).toEqual([...MERGE_CHECK_NAMES]);
      expect(checks!.every((check) => check.state === "pass")).toBe(true);
      expect(allMergeChecksPass(checks!)).toBe(true);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("checks_evaluated");
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("ready");
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(0);

      await stack.ticker.runTickNow();
      expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("ready");

      const mergedAt = "2026-01-02T03:04:05.000Z";
      updatePr(1, { state: "MERGED", mergedAt, mergeCommit: { oid: "f".repeat(40) } });
      await stack.ticker.runTickNow();
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(merged.stage).toBe("merged");
      expect(merged.mergeSha).toBe("f".repeat(40));
      expect(merged.mergedAt?.toISOString()).toBe(mergedAt);
      expect(merged.finishedAt).not.toBeNull();
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("merged");
      const removals = stack.runner.callsOf("worktree.remove");
      expect(removals.map((call) => call.params.worktreePath)).toEqual([
        builderWorktreePath(base, project.slug, item.id),
        reviewerWorktreePath(base, project.slug, item.id, 1),
      ]);
      expect(removals[0]?.params.prune).toBe(false);
      expect(removals[1]?.params.prune).toBeUndefined();
      expect(removals.every((call) => call.params.force === true)).toBe(true);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("cleanup");

      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(2);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("CI failure triggers returnToBuilder with failed check feedback and does not re-evaluate old PR head while building", async () => {
    const project = await createProject("merge-ci-fail-proj", { maxRevisionRounds: 3 });
    const item = await seedPublishedItem(project);
    writePr(
      makePr(project.slug, item, {
        statusCheckRollup: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      expect(revised.builderFeedback).toContain("Merge checks failed");
      expect(revised.builderFeedback).toContain("unit");
      const checks = parseStoredChecks(revised.checksJson);
      expect(checks?.find((check) => check.name === "ci")?.state).toBe("fail");
      expect(checks).toHaveLength(5);
      expect(readStateFile().prs[0]?.state).toBe("OPEN");
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
      const prompts = stack.runner.callsOf("session.prompt");
      expect(prompts).toHaveLength(1);
      expect(String(prompts[0]?.params.text)).toContain("unit");
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("returned_to_builder");
      expect(
        (await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder"),
      ).toHaveLength(1);

      await stack.ticker.runTickNow();
      const stillRevised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(stillRevised.stage).toBe("building");
      expect(stillRevised.revisionRounds).toBe(1);
      expect(
        (await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder"),
      ).toHaveLength(1);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("CI failure injects sanitized Actions and Check Run diagnostics once per failing head", async () => {
    const project = await createProject("merge-ci-diag-proj", { maxRevisionRounds: 3 });
    const headSha = "d".repeat(40);
    const item = await seedPublishedItem(project, { headSha });
    writePr(
      makePr(project.slug, item, {
        statusCheckRollup: [
          {
            name: "unit",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/acme/merge-ci-diag-proj/actions/runs/7001/job/11",
          },
          {
            name: "lint",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://ci.example.com/lint/9",
          },
        ],
      }),
    );
    const appPath = join(base, "src", "app.ts");
    writeCiFixture({
      runs: [
        {
          databaseId: 7001,
          name: "CI",
          conclusion: "FAILURE",
          status: "completed",
          headSha,
          failedLog: `${"a".repeat(30_000)}\nERROR_TAIL_UNIT\npassword=hunter2\nat ${appPath}\nghp_secretToken12345`,
        },
      ],
      checkRuns: [
        {
          id: 7002,
          name: "lint",
          status: "COMPLETED",
          conclusion: "FAILURE",
          output: { title: "Lint failed", summary: "LINT_TAIL", text: "lint detail" },
        },
      ],
      annotations: {
        "7002": [
          {
            path: "src/a.ts",
            start_line: 2,
            annotation_level: "failure",
            message: "ANNOTATION_DETAIL",
          },
        ],
      },
    });
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      const feedback = revised.builderFeedback ?? "";
      expect(feedback.length).toBeLessThanOrEqual(12_000);
      expect(feedback).toContain("Merge checks failed");
      expect(feedback).toContain("ERROR_TAIL_UNIT");
      expect(feedback).toContain("LINT_TAIL");
      expect(feedback).toContain("ANNOTATION_DETAIL");
      expect(feedback).toContain("$CRISPY_HOME");
      expect(feedback).not.toContain("hunter2");
      expect(feedback).not.toContain("ghp_secretToken12345");
      expect(feedback).not.toContain(appPath);

      const prompts = stack.runner.callsOf("session.prompt");
      expect(prompts).toHaveLength(1);
      expect(String(prompts[0]?.params.text)).toContain("ERROR_TAIL_UNIT");

      const events = await prisma.itemEvent.findMany({
        where: { itemId: item.id, type: "ci_diagnostics" },
        orderBy: { seq: "asc" },
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.message).toContain("ERROR_TAIL_UNIT");
      expect(events[0]!.message).not.toContain("hunter2");
      expect(events[0]!.payloadJson ?? "").not.toContain("hunter2");
      expect(events[0]!.payloadJson ?? "").not.toContain(appPath);
      expect(events[0]!.payloadJson ?? "").toContain("ERROR_TAIL_UNIT");

      rmSync(ghLogPath, { force: true });
      await prisma.session.updateMany({
        where: { itemId: item.id, role: "builder" },
        data: { status: "closed" },
      });
      await prisma.item.update({ where: { id: item.id }, data: { stage: "reviewing" } });
      await stack.ticker.runTickNow();
      const calls = ghCalls();
      expect(
        calls.some(
          (args) =>
            args[0] === "run" ||
            (args[0] === "api" && (args[1] ?? "").includes("check-runs")),
        ),
      ).toBe(false);
      const diagnosticsEvents = await prisma.itemEvent.findMany({
        where: { itemId: item.id, type: "ci_diagnostics" },
      });
      expect(diagnosticsEvents).toHaveLength(1);
      const again = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(again.builderFeedback).toContain("ERROR_TAIL_UNIT");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("CI diagnostics gh failures fall back to failing check names without blocking the tick", async () => {
    const project = await createProject("merge-ci-diag-fallback-proj", { maxRevisionRounds: 3 });
    const item = await seedPublishedItem(project);
    writePr(
      makePr(project.slug, item, {
        statusCheckRollup: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    );
    setFailMode("ci-fail");
    const stack = await createStack();
    try {
      const status = await stack.ticker.runTickNow();
      expect(status.lastError).toBeNull();
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      expect(revised.builderFeedback).toContain("Merge checks failed");
      expect(revised.builderFeedback).toContain("unit");
      expect(revised.builderFeedback).not.toContain("CI failure diagnostics");
      expect((await itemEvents(item.id)).map((event) => event.type)).not.toContain("ci_diagnostics");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("review items enrich ci_failed block reason and record diagnostics at ready", async () => {
    const project = await createProject("merge-review-ci-diag-proj");
    const headSha = "e".repeat(40);
    const item = await seedPublishedItem(project, { stage: "ready", headSha });
    await prisma.item.update({ where: { id: item.id }, data: { type: "review" } });
    writePr(
      makePr(project.slug, item, {
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    );
    writeCiFixture({
      runs: [
        {
          databaseId: 8001,
          name: "ci",
          conclusion: "FAILURE",
          status: "completed",
          headSha,
          failedLog: "REVIEW_READY_FAILURE token=ghp_reviewsecret",
        },
      ],
    });
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("ci_failed");
      expect(blocked.reason).toContain("REVIEW_READY_FAILURE");
      expect(blocked.reason).not.toContain("ghp_reviewsecret");
      expect((blocked.reason ?? "").length).toBeLessThanOrEqual(2000);
      const diagnosticsEvents = await prisma.itemEvent.findMany({
        where: { itemId: item.id, type: "ci_diagnostics" },
      });
      expect(diagnosticsEvents).toHaveLength(1);
      expect(diagnosticsEvents[0]!.message).toContain("REVIEW_READY_FAILURE");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("mergeable CONFLICTING triggers revision and exhausted budget blocks revision_budget_exhausted", async () => {
    const conflictProject = await createProject("merge-conflict-proj");
    const conflictItem = await seedPublishedItem(conflictProject);
    writePr(makePr(conflictProject.slug, conflictItem, { mergeable: "CONFLICTING" }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: conflictItem.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      expect(revised.autoSyncCount).toBe(0);
      expect(revised.builderFeedback).toContain("mergeable");
      expect(revised.builderFeedback).toContain("merge conflicts");
      expect(revised.builderFeedback).toContain("src/changed.ts");
      expect(revised.builderFeedback).toContain("MERGE_HEAD");
      expect(revised.builderFeedback).toContain("<<<<<<<");
      expect(revised.builderFeedback).toContain("crispy_finish(done)");
      expect(revised.builderFeedback).toContain(
        "without running git commit, git push, or git merge --abort",
      );
      expect((await storedChecks(conflictItem.id))?.find((check) => check.name === "mergeable")?.state).toBe(
        "fail",
      );
    } finally {
      await stack.ticker.stop();
    }

    await prisma.sessionEvent.deleteMany();
    await prisma.itemEvent.deleteMany();
    await prisma.session.deleteMany();
    await prisma.item.deleteMany();
    await prisma.project.deleteMany();
    clearGhFiles();

    const budgetProject = await createProject("merge-budget-proj", { maxRevisionRounds: 0 });
    const budgetItem = await seedPublishedItem(budgetProject);
    writePr(
      makePr(budgetProject.slug, budgetItem, {
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    );
    const budgetStack = await createStack();
    try {
      await budgetStack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: budgetItem.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("revision_budget_exhausted");
      expect(blocked.resumeAction).toBe("build");
      expect(blocked.revisionRounds).toBe(0);
      expect(blocked.builderFeedback).toContain("Merge checks failed");
    } finally {
      await budgetStack.ticker.stop();
    }
  });

  test("CONFLICTING merge conflict handoff blocks revision_budget_exhausted when maxRevisionRounds is 0", async () => {
    const project = await createProject("merge-conflict-budget-proj", { maxRevisionRounds: 0 });
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item, { mergeable: "CONFLICTING" }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("revision_budget_exhausted");
      expect(blocked.resumeAction).toBe("build");
      expect(blocked.revisionRounds).toBe(0);
      expect(blocked.builderFeedback).toContain("origin/main");
      expect(blocked.builderFeedback).toContain("src/changed.ts");
      expect(blocked.builderFeedback).toContain("MERGE_HEAD");
      expect(blocked.builderFeedback).toContain("crispy_finish(done)");
      expect(
        (await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder"),
      ).toHaveLength(0);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("BEHIND with autoSyncBehind=false does not call git.mergeBase and advances to ready", async () => {
    const project = await createProject("merge-behind-disabled-proj");
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item, { mergeStateStatus: "BEHIND" }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(0);
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("ready");
      expect(after.autoSyncCount).toBe(0);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("BEHIND with autoSyncBehind=true calls git.mergeBase once and up_to_date proceeds to ready", async () => {
    const project = await createProject("merge-behind-uptodate-proj", { autoSyncBehind: true });
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item, { mergeStateStatus: "BEHIND" }));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = { status: "up_to_date", headSha: HEAD_A, conflictedFiles: [] };
      await stack.ticker.runTickNow();
      const calls = stack.runner.callsOf("git.mergeBase");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.params).toEqual({
        repoPath: project.repoPath,
        worktreePath: builderWorktreePath(base, project.slug, item.id),
        branch: item.branchName,
        baseBranch: "main",
      });
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("ready");
      expect(after.headSha).toBe(HEAD_A);
      expect(after.autoSyncCount).toBe(0);
      expect((await itemEvents(item.id)).map((event) => event.type)).not.toContain("auto_sync_merged");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("BEHIND auto-sync conflict falls back to builder revision with conflict feedback", async () => {
    const project = await createProject("merge-behind-conflict-proj", { autoSyncBehind: true });
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item, { mergeStateStatus: "BEHIND" }));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = {
        status: "conflict",
        headSha: HEAD_A,
        conflictedFiles: ["src/a.ts", "src/b.ts"],
      };
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      expect(revised.autoSyncCount).toBe(0);
      expect(revised.builderFeedback).toContain("origin/main");
      expect(revised.builderFeedback).toContain("src/a.ts, src/b.ts");
      expect(revised.builderFeedback).toContain("MERGE_HEAD");
      expect(revised.builderFeedback).toContain("crispy_finish(done)");
      expect(revised.builderFeedback).toContain(
        "without running git commit, git push, or git merge --abort",
      );
    } finally {
      await stack.ticker.stop();
    }
  });

  test("CONFLICTING clean merge resets review/check state, re-reviews, and pushes new head without force", async () => {
    const project = await createProject("merge-autosync-proj");
    const item = await seedPublishedItem(project, {
      revisionRounds: 2,
      checksJson: JSON.stringify([
        { name: "mergeable", state: "fail", detail: "conflict", at: new Date().toISOString() },
      ]),
    });
    writePr(makePr(project.slug, item, { mergeable: "CONFLICTING" }));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = { status: "merged", headSha: HEAD_B, conflictedFiles: [] };
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(merged.stage).toBe("reviewing");
      expect(merged.headSha).toBe(HEAD_B);
      expect(merged.prHeadSha).toBe(HEAD_A);
      expect(merged.autoSyncCount).toBe(1);
      expect(merged.revisionRounds).toBe(2);
      expect(merged.reviewJson).toBeNull();
      expect(merged.checksJson).toBe("[]");
      expect(merged.mergeFailures).toBe(0);
      expect(merged.nudges).toBe(0);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("auto_sync_merged");
      expect(stack.runner.callsOf("git.push")).toHaveLength(0);

      await stack.ticker.runTickNow();
      const reviewerSession = await prisma.session.findFirst({
        where: { itemId: item.id, role: "reviewer" },
        orderBy: { startedAt: "desc" },
      });
      expect(reviewerSession?.headSha).toBe(HEAD_B);
      const detached = stack.runner
        .callsOf("worktree.ensure")
        .filter((call) => call.params.mode === "detached");
      expect(detached.at(-1)?.params.commit).toBe(HEAD_B);
      expect(
        stack.runner
          .callsOf("session.prompt")
          .some((call) => String(call.params.text).includes(HEAD_B)),
      ).toBe(true);
      expect(stack.runner.callsOf("git.push")).toHaveLength(0);

      await prisma.item.update({
        where: { id: item.id },
        data: { reviewJson: JSON.stringify(passReviewFor(HEAD_B)) },
      });
      await stack.ticker.runTickNow();
      const pushes = stack.runner.callsOf("git.push");
      expect(pushes).toHaveLength(1);
      expect(pushes[0]?.params).toEqual({
        worktreePath: builderWorktreePath(base, project.slug, item.id),
        branch: item.branchName,
        headSha: HEAD_B,
      });
      const published = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(published.stage).toBe("reviewing");
      expect(published.prHeadSha).toBe(HEAD_B);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("pr_updated");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("clean auto-sync increments autoSyncCount and blocks auto_sync_limit_reached at 3", async () => {
    const project = await createProject("merge-autosync-cap-proj");
    const item = await seedPublishedItem(project, { autoSyncCount: 2 });
    writePr(makePr(project.slug, item, { mergeable: "CONFLICTING" }));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = { status: "merged", headSha: HEAD_B, conflictedFiles: [] };
      await stack.ticker.runTickNow();
      let after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("reviewing");
      expect(after.autoSyncCount).toBe(3);
      expect(after.headSha).toBe(HEAD_B);

      await prisma.item.update({
        where: { id: item.id },
        data: { prHeadSha: HEAD_B, reviewJson: JSON.stringify(passReviewFor(HEAD_B)) },
      });
      updatePr(1, { headRefOid: HEAD_B, mergeable: "CONFLICTING" });
      await stack.ticker.runTickNow();
      after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("blocked");
      expect(after.reasonCode).toBe("auto_sync_limit_reached");
      expect(after.resumeAction).toBe("review");
      expect(after.reason).toContain("Auto-sync limit");
      expect(after.autoSyncCount).toBe(3);
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("autoMerge out-of-date rejection triggers auto-sync even when autoSyncBehind=false", async () => {
    const project = await createProject("merge-automerge-outofdate-proj", {
      autoMerge: true,
      autoSyncBehind: false,
    });
    const item = await seedPublishedItem(project, { stage: "ready" });
    writePr(makePr(project.slug, item));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = { status: "merged", headSha: HEAD_B, conflictedFiles: [] };
      setFailMode("merge-out-of-date");
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("reviewing");
      expect(after.headSha).toBe(HEAD_B);
      expect(after.autoSyncCount).toBe(1);
      expect(after.mergeFailures).toBe(0);
      expect(after.reviewJson).toBeNull();
      expect(after.checksJson).toBe("[]");
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("auto_sync_merged");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("autoMerge out-of-date conflict returns to builder with merge conflict instructions", async () => {
    const project = await createProject("merge-automerge-conflict-proj", {
      autoMerge: true,
      autoSyncBehind: false,
    });
    const item = await seedPublishedItem(project, { stage: "ready" });
    writePr(makePr(project.slug, item));
    const stack = await createStack();
    try {
      stack.runner.mergeBaseResult = {
        status: "conflict",
        headSha: HEAD_A,
        conflictedFiles: ["src/conflict.ts"],
      };
      setFailMode("merge-out-of-date");
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(1);
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("building");
      expect(after.revisionRounds).toBe(1);
      expect(after.autoSyncCount).toBe(0);
      expect(after.builderFeedback).toContain("origin/main");
      expect(after.builderFeedback).toContain("src/conflict.ts");
      expect(after.builderFeedback).toContain("MERGE_HEAD");
      expect(after.builderFeedback).toContain("crispy_finish(done)");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("external PR review items never trigger git.mergeBase", async () => {
    const project = await createProject("merge-review-isolation-proj", { autoSyncBehind: true });
    const conflictItem = await seedPublishedItem(project, { stage: "ready", prNumber: 1 });
    await prisma.item.update({ where: { id: conflictItem.id }, data: { type: "review" } });
    writePr(makePr(project.slug, conflictItem, { number: 1, mergeable: "CONFLICTING" }));
    const behindItem = await seedPublishedItem(project, { stage: "ready", prNumber: 2 });
    await prisma.item.update({ where: { id: behindItem.id }, data: { type: "review" } });
    writePr(makePr(project.slug, behindItem, { number: 2, mergeStateStatus: "BEHIND" }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("git.mergeBase")).toHaveLength(0);
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: conflictItem.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("merge_conflict");
      const behind = await prisma.item.findUniqueOrThrow({ where: { id: behindItem.id } });
      expect(behind.stage).toBe("ready");
      expect(behind.autoSyncCount).toBe(0);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("empty CI waits during grace, blocks ci_not_reported after grace when requireCi=true, and skips when requireCi=false", async () => {
    const now = Date.now();
    const waitingProject = await createProject("merge-ci-wait-proj", { ciGraceMinutes: 10 });
    const waitingItem = await seedPublishedItem(waitingProject, {
      prHeadObservedAt: new Date(now - 60_000),
    });
    writePr(makePr(waitingProject.slug, waitingItem, { statusCheckRollup: [] }));
    const waitingStack = await createStack(now);
    try {
      await waitingStack.ticker.runTickNow();
      let item = await prisma.item.findUniqueOrThrow({ where: { id: waitingItem.id } });
      expect(item.stage).toBe("reviewing");
      let checks = await storedChecks(waitingItem.id);
      expect(checks?.find((check) => check.name === "ci")).toMatchObject({
        state: "pending",
        detail: "waiting for checks",
      });
      waitingStack.clock.now = now + 10 * 60_000;
      await waitingStack.ticker.runTickNow();
      item = await prisma.item.findUniqueOrThrow({ where: { id: waitingItem.id } });
      expect(item.stage).toBe("blocked");
      expect(item.reasonCode).toBe("ci_not_reported");
      expect(item.resumeAction).toBe("review");
      checks = await storedChecks(waitingItem.id);
      expect(checks?.find((check) => check.name === "ci")?.state).toBe("fail");
      expect(waitingStack.runner.callsOf("session.prompt")).toHaveLength(0);
    } finally {
      await waitingStack.ticker.stop();
    }

    await prisma.sessionEvent.deleteMany();
    await prisma.itemEvent.deleteMany();
    await prisma.session.deleteMany();
    await prisma.item.deleteMany();
    await prisma.project.deleteMany();
    clearGhFiles();

    const skipProject = await createProject("merge-ci-skip-proj", { requireCi: false, ciGraceMinutes: 10 });
    const skipItem = await seedPublishedItem(skipProject, {
      prHeadObservedAt: new Date(now - 20 * 60_000),
    });
    writePr(makePr(skipProject.slug, skipItem, { statusCheckRollup: [] }));
    const skipStack = await createStack(now);
    try {
      await skipStack.ticker.runTickNow();
      const item = await prisma.item.findUniqueOrThrow({ where: { id: skipItem.id } });
      expect(item.stage).toBe("ready");
      const checks = parseStoredChecks(item.checksJson);
      expect(checks?.find((check) => check.name === "ci")?.state).toBe("skipped");
      expect(allMergeChecksPass(checks!)).toBe(true);
    } finally {
      await skipStack.ticker.stop();
    }
  });

  test("protectedPaths blocks and prevents auto-merge, but manual merge from blocked is detected and cleaned", async () => {
    const project = await createProject("merge-protected-proj", {
      autoMerge: true,
      protectedPaths: ["src/secret/**"],
    });
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item, { files: [{ path: "src/secret/key.ts" }] }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("protected_paths");
      expect(blocked.resumeAction).toBe("build");
      const checks = parseStoredChecks(blocked.checksJson);
      expect(checks?.find((check) => check.name === "protected_paths")?.state).toBe("fail");
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

      updatePr(1, { state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: "e".repeat(40) } });
      await stack.ticker.runTickNow();
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(merged.stage).toBe("merged");
      expect(merged.mergeSha).toBe("e".repeat(40));
      expect(merged.reasonCode).toBeNull();
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(1);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("cleanup");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("autoMerge=false waits; autoMerge=true squash merges pinned to prHeadSha without --delete-branch", async () => {
    const project = await createProject("merge-auto-proj", { autoMerge: true });
    const item = await seedPublishedItem(project);
    writePr(makePr(project.slug, item));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(merged.stage).toBe("merged");
      expect(merged.mergeSha).toBe("f".repeat(40));
      expect(merged.mergedAt).not.toBeNull();
      expect(merged.finishedAt).not.toBeNull();
      const mergeCalls = ghCalls().filter((args) => args[0] === "pr" && args[1] === "merge");
      expect(mergeCalls).toHaveLength(1);
      const args = mergeCalls[0]!;
      expect(args[2]).toBe("1");
      expect(args).toContain("--squash");
      expect(args).toContain("--match-head-commit");
      expect(args[args.indexOf("--match-head-commit") + 1]).toBe(HEAD_A);
      expect(args).not.toContain("--delete-branch");
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(1);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("merged");
      await stack.ticker.runTickNow();
      expect(ghCalls().filter((args) => args[0] === "pr" && args[1] === "merge")).toHaveLength(1);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("autoMerge transient network keeps ready with note; real rejection blocks merge_failed after 3 attempts", async () => {
    const transientProject = await createProject("merge-transient-proj", { autoMerge: true });
    const transientItem = await seedPublishedItem(transientProject);
    writePr(makePr(transientProject.slug, transientItem));
    setFailMode("merge-network");
    const transientStack = await createStack();
    try {
      await transientStack.ticker.runTickNow();
      const waiting = await prisma.item.findUniqueOrThrow({ where: { id: transientItem.id } });
      expect(waiting.stage).toBe("ready");
      expect(waiting.mergeFailures).toBe(0);
      expect(waiting.note).toContain("Merge postponed");
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(true);

      setFailMode("merge-transient");
      await transientStack.ticker.runTickNow();
      const stillReady = await prisma.item.findUniqueOrThrow({ where: { id: transientItem.id } });
      expect(stillReady.stage).toBe("ready");
      expect(stillReady.mergeFailures).toBe(0);

      setFailMode(null);
      await transientStack.ticker.runTickNow();
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: transientItem.id } });
      expect(merged.stage).toBe("merged");
    } finally {
      await transientStack.ticker.stop();
    }

    await prisma.sessionEvent.deleteMany();
    await prisma.itemEvent.deleteMany();
    await prisma.session.deleteMany();
    await prisma.item.deleteMany();
    await prisma.project.deleteMany();
    clearGhFiles();

    const rejectProject = await createProject("merge-reject-proj", { autoMerge: true });
    const rejectItem = await seedPublishedItem(rejectProject);
    writePr(makePr(rejectProject.slug, rejectItem));
    const rejectStack = await createStack();
    try {
      setFailMode("merge-rejected");
      await rejectStack.ticker.runTickNow();
      let item = await prisma.item.findUniqueOrThrow({ where: { id: rejectItem.id } });
      expect(item.stage).toBe("ready");
      expect(item.mergeFailures).toBe(1);
      await rejectStack.ticker.runTickNow();
      item = await prisma.item.findUniqueOrThrow({ where: { id: rejectItem.id } });
      expect(item.stage).toBe("ready");
      expect(item.mergeFailures).toBe(2);
      await rejectStack.ticker.runTickNow();
      item = await prisma.item.findUniqueOrThrow({ where: { id: rejectItem.id } });
      expect(item.stage).toBe("blocked");
      expect(item.reasonCode).toBe("merge_failed");
      expect(item.resumeAction).toBe("merge");
      expect(item.mergeFailures).toBe(3);
      expect(ghCalls().filter((args) => args[0] === "pr" && args[1] === "merge")).toHaveLength(3);
    } finally {
      await rejectStack.ticker.stop();
    }
  });

  test("headRefOid mismatch keeps all checks pending; ready with changed head or stale review returns to reviewing", async () => {
    const project = await createProject("merge-head-proj");
    const mismatchItem = await seedPublishedItem(project, { prNumber: 1 });
    writePr(
      makePr(project.slug, mismatchItem, {
        headRefOid: "b".repeat(40),
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
        mergeable: "CONFLICTING",
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const mismatch = await prisma.item.findUniqueOrThrow({ where: { id: mismatchItem.id } });
      expect(mismatch.stage).toBe("reviewing");
      const checks = parseStoredChecks(mismatch.checksJson);
      expect(checks).toHaveLength(5);
      expect(checks!.every((check) => check.state === "pending")).toBe(true);
      expect(checks!.map((check) => check.name)).toEqual([...MERGE_CHECK_NAMES]);
      expect(stack.runner.callsOf("session.prompt")).toHaveLength(0);

      updatePr(1, { headRefOid: HEAD_A, statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], mergeable: "MERGEABLE" });
      await stack.ticker.runTickNow();
      expect((await prisma.item.findUniqueOrThrow({ where: { id: mismatchItem.id } })).stage).toBe("ready");

      await prisma.item.update({ where: { id: mismatchItem.id }, data: { stage: "ready" } });
      updatePr(1, { headRefOid: "c".repeat(40) });
      await stack.ticker.runTickNow();
      const changedHead = await prisma.item.findUniqueOrThrow({ where: { id: mismatchItem.id } });
      expect(changedHead.stage).toBe("reviewing");
      expect((await itemEvents(mismatchItem.id)).map((event) => event.type)).toContain("returned_to_reviewing");

      const staleItem = await seedPublishedItem(project, {
        stage: "ready",
        prNumber: 2,
        reviewJson: null,
      });
      writePr(makePr(project.slug, staleItem, { number: 2, url: staleItem.prUrl ?? "" }));
      await stack.ticker.runTickNow();
      const stale = await prisma.item.findUniqueOrThrow({ where: { id: staleItem.id } });
      expect(stale.stage).toBe("reviewing");
      expect(stale.note).toContain("Review approval is stale");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("PR closed in reviewing, ready, and blocked becomes cancelled; PR view errors handle network, auth, and not found", async () => {
    const project = await createProject("merge-close-proj");
    const reviewingItem = await seedPublishedItem(project, { stage: "reviewing", prNumber: 1 });
    const readyItem = await seedPublishedItem(project, { stage: "ready", prNumber: 2 });
    const blockedItem = await seedPublishedItem(project, { stage: "blocked", prNumber: 3 });
    writePr(makePr(project.slug, reviewingItem, { number: 1, state: "CLOSED" }));
    writePr(makePr(project.slug, readyItem, { number: 2, state: "CLOSED" }));
    writePr(makePr(project.slug, blockedItem, { number: 3, state: "CLOSED" }));
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      for (const id of [reviewingItem.id, readyItem.id, blockedItem.id]) {
        const item = await prisma.item.findUniqueOrThrow({ where: { id } });
        expect(item.stage).toBe("cancelled");
        expect(item.reasonCode).toBe("pr_closed_externally");
        expect(item.finishedAt).not.toBeNull();
      }
    } finally {
      await stack.ticker.stop();
    }

    await prisma.sessionEvent.deleteMany();
    await prisma.itemEvent.deleteMany();
    await prisma.session.deleteMany();
    await prisma.item.deleteMany();
    await prisma.project.deleteMany();
    clearGhFiles();

    const errorProject = await createProject("merge-error-proj");
    const networkItem = await seedPublishedItem(errorProject, { prNumber: 1 });
    writePr(makePr(errorProject.slug, networkItem, { number: 1 }));
    setFailMode("pr-view-network");
    const errorStack = await createStack();
    try {
      await errorStack.ticker.runTickNow();
      const transient = await prisma.item.findUniqueOrThrow({ where: { id: networkItem.id } });
      expect(transient.stage).toBe("reviewing");
      expect(transient.note).toContain("GitHub temporarily unavailable");
      expect(transient.checksJson).toBe("[]");
      setFailMode(null);
      await errorStack.ticker.runTickNow();
      expect((await prisma.item.findUniqueOrThrow({ where: { id: networkItem.id } })).stage).toBe("ready");

      setFailMode("pr-view-auth");
      await errorStack.ticker.runTickNow();
      expect((await prisma.item.findUniqueOrThrow({ where: { id: networkItem.id } })).reasonCode).toBe(
        "github_auth_required",
      );
    } finally {
      await errorStack.ticker.stop();
    }

    await prisma.sessionEvent.deleteMany();
    await prisma.itemEvent.deleteMany();
    await prisma.session.deleteMany();
    await prisma.item.deleteMany();
    await prisma.project.deleteMany();
    clearGhFiles();

    const missingProject = await createProject("merge-missing-proj");
    const missingItem = await seedPublishedItem(missingProject);
    setFailMode("pr-view-notfound");
    const missingStack = await createStack();
    try {
      await missingStack.ticker.runTickNow();
      const missing = await prisma.item.findUniqueOrThrow({ where: { id: missingItem.id } });
      expect(missing.stage).toBe("blocked");
      expect(missing.reasonCode).toBe("pr_not_found");
      expect(missing.resumeAction).toBe("review");
      const checks = parseStoredChecks(missing.checksJson);
      expect(checks).toHaveLength(5);
      expect(checks?.find((check) => check.name === "pr_open")?.state).toBe("fail");
    } finally {
      await missingStack.ticker.stop();
    }
  });

  test("terminal tick stops idle builder sessions before worktree cleanup", async () => {
    const project = await createProject("merge-close-sessions-proj");
    const mergedItem = await seedPublishedItem(project, { stage: "ready", prNumber: 1 });
    await prisma.item.update({
      where: { id: mergedItem.id },
      data: { stage: "merged", mergedAt: new Date(), finishedAt: new Date() },
    });
    const rejectedItem = await seedPublishedItem(project, { stage: "ready", prNumber: 2 });
    await prisma.item.update({
      where: { id: rejectedItem.id },
      data: { stage: "rejected", finishedAt: new Date() },
    });
    const cancelledItem = await seedPublishedItem(project, { stage: "ready", prNumber: 3 });
    await prisma.item.update({
      where: { id: cancelledItem.id },
      data: { stage: "cancelled", finishedAt: new Date() },
    });
    const mergedSession = await prisma.session.create({
      data: { projectId: project.id, itemId: mergedItem.id, role: "builder", provider: "omp", status: "idle" },
    });
    const rejectedSession = await prisma.session.create({
      data: { projectId: project.id, itemId: rejectedItem.id, role: "builder", provider: "omp", status: "idle" },
    });
    const cancelledSession = await prisma.session.create({
      data: { projectId: project.id, itemId: cancelledItem.id, role: "builder", provider: "antigravity", status: "idle" },
    });

    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const stopIdx = stack.runner.calls.findIndex(
        (call) => call.method === "session.stop" && call.params.sessionId === mergedSession.id,
      );
      const removeIdx = stack.runner.calls.findIndex((call) => call.method === "worktree.remove");
      expect(stopIdx).toBeGreaterThanOrEqual(0);
      expect(removeIdx).toBeGreaterThan(stopIdx);
      for (const id of [mergedSession.id, rejectedSession.id, cancelledSession.id]) {
        const session = await prisma.session.findUniqueOrThrow({ where: { id } });
        expect(session.status).toBe("closed");
        expect(session.endedAt).not.toBeNull();
      }
    } finally {
      await stack.ticker.stop();
    }
  });

  test("cleanup errors retry up to 3 attempts, log cleanup_failed honestly, and remove empty parent dir on success", async () => {
    const project = await createProject("merge-cleanup-proj");
    const permanentItem = await seedPublishedItem(project, { stage: "ready", prNumber: 1 });
    await prisma.item.update({
      where: { id: permanentItem.id },
      data: { stage: "merged", mergedAt: new Date(), finishedAt: new Date() },
    });
    const stack = await createStack();
    stack.runner.failRemove = true;
    try {
      await stack.ticker.runTickNow();
      await stack.ticker.runTickNow();
      expect((await itemEvents(permanentItem.id)).map((event) => event.type)).not.toContain("cleanup");
      expect((await itemEvents(permanentItem.id)).map((event) => event.type)).not.toContain("cleanup_failed");
      const status = await stack.ticker.runTickNow();
      expect(status.lastError).toBeNull();
      const merged = await prisma.item.findUniqueOrThrow({ where: { id: permanentItem.id } });
      expect(merged.stage).toBe("merged");
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(3);
      expect((await itemEvents(permanentItem.id)).map((event) => event.type)).not.toContain("cleanup");
      expect((await itemEvents(permanentItem.id)).map((event) => event.type)).toContain("cleanup_failed");
      await stack.ticker.runTickNow();
      expect(stack.runner.callsOf("worktree.remove")).toHaveLength(3);
    } finally {
      await stack.ticker.stop();
    }

    const transientItem = await seedPublishedItem(project, { stage: "ready", prNumber: 2 });
    await prisma.item.update({
      where: { id: transientItem.id },
      data: { stage: "merged", mergedAt: new Date(), finishedAt: new Date() },
    });
    const itemDir = join(base, "worktrees", project.slug, transientItem.id);
    mkdirSync(itemDir, { recursive: true });
    const transientStack = await createStack();
    transientStack.runner.failRemove = true;
    try {
      await transientStack.ticker.runTickNow();
      expect((await itemEvents(transientItem.id)).map((event) => event.type)).not.toContain("cleanup");
      expect(existsSync(itemDir)).toBe(true);
      transientStack.runner.failRemove = false;
      await transientStack.ticker.runTickNow();
      expect((await itemEvents(transientItem.id)).map((event) => event.type)).toContain("cleanup");
      expect(existsSync(itemDir)).toBe(false);
    } finally {
      await transientStack.ticker.stop();
    }
  });

  test("trusted CHANGES_REQUESTED review returns to builder with sanitized inline feedback and dedups across ticks and restarts", async () => {
    const project = await createProject("merge-human-feedback-proj", {
      autoMerge: false,
      maxRevisionRounds: 3,
      trustedAuthors: ["@Alice"],
    });
    const item = await seedPublishedItem(project);
    const submittedAt = "2026-12-28T10:00:00Z";
    const secretPath = join(base, "secret-repo", "app.ts");
    writePr(
      makePr(project.slug, item, {
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [
          {
            id: "PRR_trusted",
            author: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: `Please fix token=ghp_reviewsecret12345 and ${secretPath}`,
            submittedAt,
            commit: { oid: HEAD_A },
          },
          { id: "PRR_comment", author: { login: "alice" }, state: "COMMENTED", body: "COMMENTED_IGNORED", submittedAt },
          { id: "PRR_approved", author: { login: "alice" }, state: "APPROVED", body: "APPROVED_IGNORED", submittedAt },
          { id: "PRR_dismissed", author: { login: "alice" }, state: "DISMISSED", body: "DISMISSED_IGNORED", submittedAt },
          {
            id: "PRR_untrusted",
            author: { login: "mallory" },
            state: "CHANGES_REQUESTED",
            body: "UNTRUSTED_IGNORED",
            submittedAt,
          },
        ],
        restReviews: [
          {
            id: 9001,
            node_id: "PRR_trusted",
            user: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: submittedAt,
          },
        ],
        reviewComments: [
          {
            id: 501,
            pull_request_review_id: 9001,
            path: "src/app.ts",
            line: 42,
            body: "Inline token=ghp_commentsecret12345",
            user: { login: "alice" },
          },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      const feedback = revised.builderFeedback ?? "";
      expect(feedback).toContain("Human PR review requested changes from @alice:");
      expect(feedback).toContain("Please fix token=[redacted]");
      expect(feedback).toContain("- src/app.ts:42 - Inline token=[redacted]");
      expect(feedback).not.toContain("ghp_reviewsecret12345");
      expect(feedback).not.toContain("ghp_commentsecret12345");
      expect(feedback).not.toContain(secretPath);
      expect(feedback).not.toContain("COMMENTED_IGNORED");
      expect(feedback).not.toContain("APPROVED_IGNORED");
      expect(feedback).not.toContain("DISMISSED_IGNORED");
      expect(feedback).not.toContain("UNTRUSTED_IGNORED");
      expect(JSON.parse(revised.consumedPrReviewIdsJson)).toEqual(["PRR_trusted"]);
      const events = (await itemEvents(item.id)).map((event) => event.type);
      expect(events).toContain("pr_human_feedback");
      expect(events).toContain("returned_to_builder");
      const prompts = stack.runner.callsOf("session.prompt");
      expect(prompts).toHaveLength(1);
      expect(String(prompts[0]?.params.text)).toContain("src/app.ts:42");
      const calls = ghCalls().map((args) => args[1] ?? "");
      expect(calls.filter((path) => path.endsWith("/pulls/1/reviews"))).toHaveLength(1);
      expect(calls.filter((path) => path.endsWith("/pulls/1/comments"))).toHaveLength(1);

      await prisma.sessionEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.update({ where: { id: item.id }, data: { stage: "reviewing" } });
      rmSync(ghLogPath, { force: true });
      const restarted = await createStack();
      try {
        await restarted.ticker.runTickNow();
        const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(after.stage).toBe("ready");
        expect(after.revisionRounds).toBe(1);
        expect(after.consumedPrReviewIdsJson).toBe('["PRR_trusted"]');
        expect((await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder")).toHaveLength(1);
        expect((await itemEvents(item.id)).filter((event) => event.type === "pr_human_feedback")).toHaveLength(1);
        expect(
          ghCalls().some((args) => args[0] === "api" && (args[1] ?? "").includes("/pulls/1/")),
        ).toBe(false);
      } finally {
        await restarted.ticker.stop();
      }
    } finally {
      await stack.ticker.stop();
    }
  });

  test("untrusted authors and non-CHANGES_REQUESTED reviews are ignored with zero review API calls", async () => {
    const project = await createProject("merge-human-ignore-proj", {
      autoMerge: false,
      trustedAuthors: ["alice"],
    });
    const item = await seedPublishedItem(project);
    const submittedAt = "2026-12-28T10:00:00Z";
    writePr(
      makePr(project.slug, item, {
        reviewDecision: null,
        reviews: [
          {
            id: "PRR_untrusted",
            author: { login: "mallory" },
            state: "CHANGES_REQUESTED",
            body: "UNTRUSTED",
            submittedAt,
          },
          { id: "PRR_commented", author: { login: "alice" }, state: "COMMENTED", body: "COMMENT", submittedAt },
          { id: "PRR_approved", author: { login: "alice" }, state: "APPROVED", body: "APPROVED", submittedAt },
          { id: "PRR_dismissed", author: { login: "alice" }, state: "DISMISSED", body: "DISMISSED", submittedAt },
          { id: "", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "NO_ID", submittedAt },
        ],
        restReviews: [
          {
            id: 1,
            node_id: "PRR_untrusted",
            user: { login: "mallory" },
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: submittedAt,
          },
        ],
        reviewComments: [
          { id: 1, pull_request_review_id: 1, path: "src/a.ts", line: 1, body: "ignored", user: { login: "mallory" } },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("ready");
      expect(after.revisionRounds).toBe(0);
      expect(after.consumedPrReviewIdsJson).toBe("[]");
      expect(after.builderFeedback).toBeNull();
      expect(ghCalls().some((args) => args[0] === "api" && (args[1] ?? "").includes("/pulls/1/"))).toBe(false);
      expect((await itemEvents(item.id)).map((event) => event.type)).not.toContain("returned_to_builder");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("human PR feedback consumes revision budget and blocks revision_budget_exhausted keeping review ID consumed", async () => {
    const project = await createProject("merge-human-budget-proj", {
      autoMerge: false,
      maxRevisionRounds: 1,
      trustedAuthors: ["alice"],
    });
    const item = await seedPublishedItem(project, { revisionRounds: 1 });
    const submittedAt = "2026-12-28T10:00:00Z";
    writePr(
      makePr(project.slug, item, {
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [
          {
            id: "PRR_budget",
            author: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "Budget feedback",
            submittedAt,
          },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("revision_budget_exhausted");
      expect(blocked.resumeAction).toBe("build");
      expect(blocked.revisionRounds).toBe(1);
      expect(blocked.builderFeedback).toContain("Budget feedback");
      expect(JSON.parse(blocked.consumedPrReviewIdsJson)).toEqual(["PRR_budget"]);
      const events = (await itemEvents(item.id)).map((event) => event.type);
      expect(events).toContain("pr_human_feedback");
      expect(events).toContain("blocked");

      await stack.ticker.runTickNow();
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("blocked");
      expect(after.consumedPrReviewIdsJson).toBe('["PRR_budget"]');
      expect((await itemEvents(item.id)).filter((event) => event.type === "blocked")).toHaveLength(1);
      expect((await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder")).toHaveLength(0);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("autoMerge stays held in ready while reviewDecision is CHANGES_REQUESTED and merges after APPROVED", async () => {
    const project = await createProject("merge-human-hold-proj", {
      autoMerge: true,
      maxRevisionRounds: 3,
      trustedAuthors: ["alice"],
    });
    const newHead = "b".repeat(40);
    const item = await seedPublishedItem(project, {
      headSha: newHead,
      consumedPrReviewIdsJson: JSON.stringify(["PRR_old"]),
    });
    const submittedAt = "2026-12-28T10:00:00Z";
    writePr(
      makePr(project.slug, item, {
        headRefOid: newHead,
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [
          {
            id: "PRR_old",
            author: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "Old review on previous head",
            submittedAt,
            commit: { oid: HEAD_A },
          },
        ],
        restReviews: [
          {
            id: 1,
            node_id: "PRR_old",
            user: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: submittedAt,
          },
        ],
        reviewComments: [
          { id: 1, pull_request_review_id: 1, path: "src/a.ts", line: 1, body: "ignored", user: { login: "alice" } },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      let after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("ready");
      expect(after.note).toContain("Waiting for human PR approval");
      expect(after.note).toContain("CHANGES_REQUESTED");
      expect(after.revisionRounds).toBe(0);
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
      expect(ghCalls().some((args) => args[0] === "api" && (args[1] ?? "").includes("/pulls/1/"))).toBe(false);

      await stack.ticker.runTickNow();
      after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("ready");
      expect(after.note).toContain("Waiting for human PR approval");
      expect(ghCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

      updatePr(1, { reviewDecision: "APPROVED" });
      await stack.ticker.runTickNow();
      after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("merged");
      expect(ghCalls().filter((args) => args[0] === "pr" && args[1] === "merge")).toHaveLength(1);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("prHumanFeedbackEnabled=false item override skips feedback polling and autoMerge hold", async () => {
    const project = await createProject("merge-human-toggle-proj", {
      autoMerge: true,
      trustedAuthors: ["alice"],
    });
    const item = await seedPublishedItem(project, {
      stage: "ready",
      settingsJson: JSON.stringify({ prHumanFeedbackEnabled: false }),
    });
    const submittedAt = "2026-12-28T10:00:00Z";
    writePr(
      makePr(project.slug, item, {
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [
          {
            id: "PRR_ignored",
            author: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "Should be ignored",
            submittedAt,
          },
        ],
        restReviews: [
          {
            id: 1,
            node_id: "PRR_ignored",
            user: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: submittedAt,
          },
        ],
        reviewComments: [
          { id: 1, pull_request_review_id: 1, path: "src/a.ts", line: 1, body: "ignored", user: { login: "alice" } },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const after = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(after.stage).toBe("merged");
      expect(after.revisionRounds).toBe(0);
      expect(after.consumedPrReviewIdsJson).toBe("[]");
      expect(after.builderFeedback).toBeNull();
      expect(ghCalls().some((args) => args[0] === "api" && (args[1] ?? "").includes("/pulls/1/"))).toBe(false);
      expect(ghCalls().filter((args) => args[0] === "pr" && args[1] === "merge")).toHaveLength(1);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("inline review comment fetch failures fall back to sanitized review body", async () => {
    const project = await createProject("merge-human-fallback-proj", {
      autoMerge: false,
      trustedAuthors: ["alice"],
    });
    const item = await seedPublishedItem(project);
    const submittedAt = "2026-12-28T10:00:00Z";
    writePr(
      makePr(project.slug, item, {
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [
          {
            id: "PRR_fallback",
            author: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "Review body survives token=ghp_fallback12345",
            submittedAt,
          },
        ],
        restReviews: [
          {
            id: 1,
            node_id: "PRR_fallback",
            user: { login: "alice" },
            state: "CHANGES_REQUESTED",
            body: "",
            submitted_at: submittedAt,
          },
        ],
        reviewComments: [
          { id: 1, pull_request_review_id: 1, path: "src/a.ts", line: 1, body: "unavailable", user: { login: "alice" } },
        ],
      }),
    );
    setFailMode("pr-comments-api-fail");
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(revised.stage).toBe("building");
      expect(revised.revisionRounds).toBe(1);
      expect(revised.builderFeedback).toContain("Review body survives token=[redacted]");
      expect(revised.builderFeedback).not.toContain("ghp_fallback12345");
      expect(JSON.parse(revised.consumedPrReviewIdsJson)).toEqual(["PRR_fallback"]);
    } finally {
      await stack.ticker.stop();
    }
  });
});
