import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderInfo } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir, reviewerWorktreePath } from "../src/config";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { saveEvidenceManifest } from "../src/factory/evidence";
import { parseReviewJson } from "../src/factory/review";
import { TickEngine } from "../src/factory/tick";
import { McpServer } from "../src/mcp/server";
import { McpTokenRegistry } from "../src/mcp/tokens";
import { REVIEWER_NUDGE_PROMPT } from "../src/prompts/reviewer";
import { SessionService } from "../src/sessions/service";
import { cleanupPath, makeTempBase, writeFakeGh } from "./test-helpers";

type Provider = "antigravity" | "omp";

class FakeReviewRunner {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  providerDetails: ProviderInfo[];
  snapshotHeadSha = "a".repeat(40);
  snapshotChangedFiles = 1;
  failPush = false;
  failStart = false;
  private startCounter = 0;

  constructor(providers: Provider[] = ["antigravity", "omp"]) {
    this.providerDetails = [
      { id: "antigravity", command: "agy", installed: providers.includes("antigravity") },
      { id: "omp", command: "omp", installed: providers.includes("omp") },
    ];
  }

  getProviderDetails(): ProviderInfo[] {
    return this.providerDetails;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const record = params as Record<string, unknown>;
    this.calls.push({ method, params: record });
    if (method === "worktree.ensure") {
      if (record.mode === "detached") {
        return { worktreePath: record.worktreePath, branch: "HEAD", headSha: record.commit } as T;
      }
      return {
        worktreePath: record.worktreePath,
        branch: record.branch ?? "HEAD",
        headSha: "0".repeat(40),
      } as T;
    }
    if (method === "worktree.remove") return { removed: true } as T;
    if (method === "session.start") {
      if (this.failStart) throw new Error("provider start failed");
      this.startCounter += 1;
      return { acpSessionId: `acp-${String(record.provider)}-${this.startCounter}` } as T;
    }
    if (method === "session.prompt") return { accepted: true } as T;
    if (method === "session.cancel" || method === "session.stop") return { ok: true } as T;
    if (method === "git.snapshot") {
      return {
        headSha: this.snapshotHeadSha,
        committed: true,
        baseSha: "0".repeat(40),
        changedFiles: this.snapshotChangedFiles,
      } as T;
    }
    if (method === "git.push") {
      if (this.failPush) throw new Error("git push rejected by remote");
      return { pushed: true, headSha: record.headSha } as T;
    }
    throw new Error(`Unexpected runner method: ${method}`);
  }

  callsOf(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.calls.filter((call) => call.method === method);
  }

  latestToken(): string {
    const starts = this.callsOf("session.start");
    for (let index = starts.length - 1; index >= 0; index -= 1) {
      const servers = starts[index]!.params.mcpServers as
        | Array<{ name?: string; headers?: Array<{ name?: string; value?: string }> }>
        | undefined;
      const crispy = servers?.find((server) => server.name === "crispy-factory");
      const header = crispy?.headers?.find((entry) => entry.name === "Authorization");
      if (header?.value?.startsWith("Bearer ")) return header.value.slice("Bearer ".length);
    }
    throw new Error("No MCP token found in session.start calls");
  }
}

interface TestStack {
  runner: FakeReviewRunner;
  tokens: McpTokenRegistry;
  sessionService: SessionService;
  ticker: TickEngine;
  mcp: McpServer;
  clock: { now: number };
}

let base: string;
let prisma: PrismaClient;
let fakeGhPath: string;
let ghLogPath: string;
let ghBodyLogPath: string;
let ghStatePath: string;
let ghFailFile: string;
const originalEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  originalEnv[key] = process.env[key];
  process.env[key] = value;
}

function clearGhFiles(): void {
  for (const path of [ghLogPath, ghBodyLogPath, ghStatePath, ghFailFile]) {
    rmSync(path, { force: true });
  }
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

function ghCalls(): string[][] {
  return readLines(ghLogPath).map((line) => JSON.parse(line) as string[]);
}

function ghBodies(): Array<{ args: string[]; body: string; cwd: string }> {
  return readLines(ghBodyLogPath).map(
    (line) => JSON.parse(line) as { args: string[]; body: string; cwd: string },
  );
}

async function createStack(
  options: { providers?: Provider[]; clockStart?: number } = {},
): Promise<TestStack> {
  const runner = new FakeReviewRunner(options.providers);
  const tokens = new McpTokenRegistry();
  const clock = { now: options.clockStart ?? Date.now() };
  let tickerRef: TickEngine | null = null;
  const sessionService = new SessionService({
    prisma,
    runner,
    mcpTokens: tokens,
    mcpUrl: "http://127.0.0.1:4317/mcp",
    onTurnEnd: () => tickerRef?.scheduleTick(),
  });
  const ticker = new TickEngine(prisma, {
    home: base,
    sessionService,
    runner,
    now: () => clock.now,
  });
  tickerRef = ticker;
  await ticker.stop();
  const mcp = new McpServer({ prisma, runner, ticker, tokens, home: base, version: "test-version" });
  return { runner, tokens, sessionService, ticker, mcp, clock };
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

async function createBacklogItem(projectId: string, type: "bug" | "feature" | "docs", title: string, body = "Details") {
  return prisma.item.create({ data: { projectId, title, body, type, stage: "backlog" } });
}

async function createReviewingItem(
  project: { id: string; slug: string },
  options: { headSha?: string; provider?: Provider } = {},
) {
  const id = randomUUID();
  const headSha = options.headSha ?? "a".repeat(40);
  const branchName = `crispy/${id}`;
  const item = await prisma.item.create({
    data: {
      id,
      projectId: project.id,
      title: "Update docs",
      body: "Make the docs clearer",
      type: "docs",
      stage: "reviewing",
      branchName,
      headSha,
      baseBranch: "main",
      builderSummary: "Updated docs",
      acceptanceJson: "[]",
    },
  });
  const builderSession = await prisma.session.create({
    data: {
      projectId: project.id,
      itemId: item.id,
      role: "builder",
      provider: options.provider ?? "antigravity",
      status: "idle",
      worktreePath: builderWorktreePath(base, project.slug, item.id),
      branchName,
    },
  });
  return { item, builderSession };
}

async function postMcp(
  mcp: McpServer,
  token: string | null,
  message: unknown,
): Promise<{ status: number; body: unknown; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await mcp.handleHttpRequest(
    new Request("http://127.0.0.1:4317/mcp", { method: "POST", headers, body: JSON.stringify(message) }),
  );
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function callTool(
  stack: TestStack,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; structured: Record<string, unknown> | null }> {
  const response = await postMcp(stack.mcp, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = response.body as {
    result?: { content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
  };
  const result = body.result;
  if (!result) throw new Error(`Missing MCP tool result: ${response.text}`);
  return {
    isError: result.isError === true,
    text: result.content?.[0]?.text ?? "",
    structured: result.structuredContent ?? null,
  };
}

async function itemEvents(itemId: string): Promise<Array<{ type: string; payloadJson: string | null }>> {
  return prisma.itemEvent.findMany({
    where: { itemId },
    orderBy: { seq: "asc" },
    select: { type: true, payloadJson: true },
  });
}

async function simulateTurnEnd(stack: TestStack, sessionId: string): Promise<void> {
  await stack.sessionService.handleNotification({
    jsonrpc: "2.0",
    method: "session.state",
    params: { sessionId, status: "idle" },
  });
  await stack.sessionService.handleNotification({
    jsonrpc: "2.0",
    method: "session.turnEnd",
    params: { sessionId, stopReason: "end_turn" },
  });
}

function seedEvidence(
  project: { slug: string },
  itemId: string,
  headSha: string,
  options: { notes?: string } = {},
): { evidenceDir: string; imagePath: string } {
  const evidenceDir = itemEvidenceDir(base, project.slug, itemId);
  const imagePath = join(evidenceDir, "shots", "shot-1.webp");
  mkdirSync(dirname(imagePath), { recursive: true });
  writeFileSync(
    imagePath,
    Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)]),
  );
  saveEvidenceManifest(evidenceDir, {
    headSha,
    ...(options.notes ? { notes: options.notes } : {}),
    images: [{ file: "shots/shot-1.webp", caption: "Docs panel" }],
  });
  return { evidenceDir, imagePath };
}

async function finishBuilder(
  stack: TestStack,
  token: string,
  headSha?: string,
): Promise<{ headSha: string }> {
  if (headSha) stack.runner.snapshotHeadSha = headSha;
  const head = stack.runner.snapshotHeadSha;
  const result = await callTool(stack, token, "crispy_finish", { outcome: "done", summary: "Implemented docs" });
  expect(result.isError).toBe(false);
  expect(result.structured).toMatchObject({ recorded: true, headSha: head, stage: "reviewing" });
  return { headSha: head };
}

describe("reviewer, revision loop, and PR publishing", () => {
  beforeAll(async () => {
    base = makeTempBase("crispy-review-");
    const dbPath = join(base, "crispy.db");
    await runMigrations(dbPath);
    prisma = createPrismaClient(dbPath);
    await configureSqlite(prisma);
    fakeGhPath = writeFakeGh(base);
    ghLogPath = join(base, "gh.log");
    ghBodyLogPath = join(base, "gh-bodies.log");
    ghStatePath = join(base, "gh-pr-state.json");
    ghFailFile = join(base, "gh-fail-mode.txt");
    setEnv("CRISPY_GH_BIN", fakeGhPath);
    setEnv("FAKE_GH_LOG", ghLogPath);
    setEnv("FAKE_GH_BODY_LOG", ghBodyLogPath);
    setEnv("FAKE_GH_PR_STATE_FILE", ghStatePath);
    setEnv("FAKE_GH_FAIL_MODE_FILE", ghFailFile);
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

  test(
    "pass review starts a different provider in detached review worktree, closes on verdict, publishes once, and updates the PR",
    async () => {
      const project = await createProject("review-pass-proj");
      const item = await createBacklogItem(
        project.id,
        "docs",
        "Update README",
        `Explain setup at ${base}\\secret and token=ghp_reviewsecret123`,
      );
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const builderToken = stack.runner.latestToken();
        const headSha = "a".repeat(40);
        await finishBuilder(stack, builderToken, headSha);
        const builderSession = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "builder" } });
        expect(builderSession.status).toBe("busy");

        await stack.ticker.runTickNow();
        expect(await prisma.session.count({ where: { itemId: item.id, role: "reviewer" } })).toBe(0);
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);
        expect(ghCalls()).toHaveLength(0);

        await simulateTurnEnd(stack, builderSession.id);
        await stack.ticker.runTickNow();

        const reviewer = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
        expect(reviewer.provider).toBe("omp");
        expect(reviewer.status).toBe("busy");
        expect(reviewer.headSha).toBe(headSha);
        expect(reviewer.worktreePath).toBe(reviewerWorktreePath(base, project.slug, item.id, 1));
        const ensureCall = stack.runner
          .callsOf("worktree.ensure")
          .find((call) => call.params.mode === "detached");
        expect(ensureCall?.params).toMatchObject({
          repoPath: project.repoPath,
          worktreePath: reviewerWorktreePath(base, project.slug, item.id, 1),
          mode: "detached",
          commit: headSha,
        });
        const reviewerStartCall = stack.runner
          .callsOf("session.start")
          .find((call) => call.params.sessionId === reviewer.id);
        expect(reviewerStartCall?.params).toMatchObject({
          sessionId: reviewer.id,
          provider: "omp",
          cwd: reviewer.worktreePath,
        });
        const reviewerPromptCall = stack.runner
          .callsOf("session.prompt")
          .find((call) => call.params.sessionId === reviewer.id);
        const reviewerPrompt = String(reviewerPromptCall?.params.text ?? "");
        expect(reviewerPrompt).toContain("You are an independent reviewer for Crispy Factory.");
        expect(reviewerPrompt).toContain("Update README");
        expect(reviewerPrompt).toContain(`Review commit ${headSha} against base main.`);
        expect(reviewerPrompt).toContain("Do not modify files, do not commit, do not push, do not create a PR.");
        expect(reviewerPrompt).not.toContain("SECRET-EVIDENCE");
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("review_started");

        const reviewerToken = stack.runner.latestToken();
        const verdict = await callTool(stack, reviewerToken, "crispy_submit_review", {
          verdict: "pass",
          headSha,
          summary: "Change looks correct and tested",
        });
        expect(verdict.isError).toBe(false);
        expect(verdict.structured).toMatchObject({ recorded: true });

        const afterVerdict = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(afterVerdict.stage).toBe("reviewing");
        expect(afterVerdict.prHeadSha).toBeNull();
        const review = parseReviewJson(afterVerdict.reviewJson);
        expect(review).toMatchObject({
          verdict: "pass",
          headSha,
          summary: "Change looks correct and tested",
          findings: [],
          securityConcerns: [],
          provider: "omp",
          sessionId: reviewer.id,
        });
        expect(typeof review?.at).toBe("string");

        const closedReviewer = await prisma.session.findUniqueOrThrow({ where: { id: reviewer.id } });
        expect(closedReviewer.status).toBe("closed");
        expect(
          stack.runner
            .callsOf("worktree.remove")
            .some((call) => call.params.worktreePath === reviewer.worktreePath),
        ).toBe(true);
        expect((await postMcp(stack.mcp, reviewerToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);
        expect(ghCalls()).toHaveLength(0);

        await stack.ticker.runTickNow();
        const pushed = stack.runner.callsOf("git.push");
        expect(pushed).toHaveLength(1);
        expect(pushed[0]?.params).toEqual({
          worktreePath: builderWorktreePath(base, project.slug, item.id),
          branch: `crispy/${item.id}`,
          headSha,
        });
        const calls = ghCalls();
        expect(calls[0]?.slice(0, 2)).toEqual(["pr", "list"]);
        expect(calls.some((args) => args[0] === "pr" && args[1] === "create")).toBe(true);
        expect(calls.some((args) => args[0] === "pr" && args[1] === "edit")).toBe(false);

        const published = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(published.prNumber).toBe(1);
        expect(published.prUrl).toBe("https://github.com/acme/review-pass-proj/pull/1");
        expect(published.prHeadSha).toBe(headSha);
        expect(published.prHeadObservedAt).not.toBeNull();
        expect(published.baseBranch).toBe("main");
        expect(published.note).toBeNull();
        const eventTypes = (await itemEvents(item.id)).map((event) => event.type);
        expect(eventTypes).toContain("publish_started");
        expect(eventTypes).toContain("pr_created");

        const bodies = ghBodies();
        expect(bodies.length).toBeGreaterThan(0);
        const body = bodies[0]!.body;
        expect(body).toContain("## Summary");
        expect(body).not.toContain("## Request");
        expect(body).toContain("## Review");
        expect(body).toContain("- Verdict: `pass`");
        expect(body).toContain(`- Head: \`${headSha}\``);
        expect(body).toContain("Change looks correct and tested");
        expect(body).not.toContain("ghp_reviewsecret123");
        expect(body).not.toContain(base);
        const createCall = calls.find((args) => args[0] === "pr" && args[1] === "create");
        expect(createCall).toContain(`docs: Update README`);
        expect(createCall).toContain("--body-file");

        await stack.ticker.runTickNow();
        expect(stack.runner.callsOf("git.push")).toHaveLength(1);
        expect(
          ghCalls().filter((args) => args[1] === "create" || args[1] === "edit"),
        ).toHaveLength(1);
        const republished = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(republished.prHeadObservedAt?.getTime()).toBe(published.prHeadObservedAt?.getTime());
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "request_changes returns to builder idempotently, prompts the existing builder, and a new head runs review-2 and publishes",
    async () => {
      const project = await createProject("review-revise-proj");
      const item = await createBacklogItem(project.id, "docs", "Update docs", "Clarify setup");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const builderToken = stack.runner.latestToken();
        const firstHead = "a".repeat(40);
        await finishBuilder(stack, builderToken, firstHead);
        const builderSession = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "builder" } });
        await simulateTurnEnd(stack, builderSession.id);
        await stack.ticker.runTickNow();
        const reviewer1 = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
        const reviewerToken1 = stack.runner.latestToken();

        const rejected = await callTool(stack, reviewerToken1, "crispy_submit_review", {
          verdict: "request_changes",
          headSha: firstHead,
          findings: ["Handle empty input", "Add a regression test"],
        });
        expect(rejected.isError).toBe(false);
        expect(rejected.structured).toMatchObject({ recorded: true });

        const returned = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(returned.stage).toBe("building");
        expect(returned.revisionRounds).toBe(1);
        expect(returned.nudges).toBe(0);
        expect(returned.headSha).toBe(firstHead);
        expect(returned.builderFeedback).toContain("Handle empty input");
        expect(returned.builderFeedback).toContain("Add a regression test");
        expect(parseReviewJson(returned.reviewJson)?.verdict).toBe("request_changes");
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);
        expect(ghCalls()).toHaveLength(0);
        expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewer1.id } })).status).toBe("closed");

        const revisionPrompts = stack.runner
          .callsOf("session.prompt")
          .filter((call) => call.params.sessionId === builderSession.id);
        expect(revisionPrompts.length).toBe(2);
        const revisionPrompt = String(revisionPrompts[1]?.params.text ?? "");
        expect(revisionPrompt).toContain("Handle empty input");
        expect(revisionPrompt).toContain("Add a regression test");
        expect(revisionPrompt).toContain("Address all feedback below");
        expect(revisionPrompt).toContain("crispy_finish(done)");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: builderSession.id } })).status).toBe("busy");
        const afterReturnEvents = (await itemEvents(item.id)).map((event) => event.type);
        expect(afterReturnEvents).toContain("returned_to_builder");
        expect(afterReturnEvents).toContain("builder_revision_started");

        await stack.ticker.runTickNow();
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).revisionRounds).toBe(1);
        expect((await itemEvents(item.id)).filter((event) => event.type === "returned_to_builder")).toHaveLength(1);

        const secondHead = "b".repeat(40);
        await finishBuilder(stack, builderToken, secondHead);
        const afterSecondFinish = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(afterSecondFinish.stage).toBe("reviewing");
        expect(afterSecondFinish.headSha).toBe(secondHead);
        expect(afterSecondFinish.reviewJson).toBeNull();
        expect(afterSecondFinish.builderFeedback).toBeNull();
        expect(afterSecondFinish.revisionRounds).toBe(1);
        expect(afterSecondFinish.prHeadSha).toBeNull();

        await stack.ticker.runTickNow();
        expect(await prisma.session.count({ where: { itemId: item.id, role: "reviewer" } })).toBe(1);
        await simulateTurnEnd(stack, builderSession.id);
        await stack.ticker.runTickNow();
        const reviewer2 = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "reviewer", status: { not: "closed" } },
        });
        expect(reviewer2.worktreePath).toBe(reviewerWorktreePath(base, project.slug, item.id, 2));
        expect(reviewer2.headSha).toBe(secondHead);
        const reviewerToken2 = stack.runner.latestToken();
        const prompt2 = String(
          stack.runner.callsOf("session.prompt").find((call) => call.params.sessionId === reviewer2.id)?.params.text ?? "",
        );
        expect(prompt2).toContain(`Review commit ${secondHead} against base main.`);

        const pass = await callTool(stack, reviewerToken2, "crispy_submit_review", {
          verdict: "pass",
          headSha: secondHead,
          summary: "Fixed findings",
        });
        expect(pass.isError).toBe(false);
        await stack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(secondHead);
        expect(published.stage).toBe("reviewing");
        const pushes = stack.runner.callsOf("git.push");
        expect(pushes).toHaveLength(1);
        expect(pushes[0]?.params.headSha).toBe(secondHead);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "revision_budget_exhausted blocks with builder feedback and repeated ticks do not double increment",
    async () => {
      const project = await createProject("review-budget-proj", { maxRevisionRounds: 0 });
      const { item } = await createReviewingItem(project);
      const review = {
        verdict: "request_changes",
        headSha: "a".repeat(40),
        summary: "Fix it",
        findings: ["Missing validation"],
        securityConcerns: [],
        provider: "omp",
        sessionId: "old-reviewer",
        at: new Date().toISOString(),
      };
      await prisma.item.update({
        where: { id: item.id },
        data: { reviewJson: JSON.stringify(review) },
      });
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        await stack.ticker.runTickNow();
        const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(blocked.stage).toBe("blocked");
        expect(blocked.reasonCode).toBe("revision_budget_exhausted");
        expect(blocked.resumeAction).toBe("build");
        expect(blocked.revisionRounds).toBe(0);
        expect(blocked.builderFeedback).toContain("Missing validation");
        expect(blocked.nudges).toBe(0);
        expect(blocked.finishedAt).not.toBeNull();
        expect(stack.runner.callsOf("session.prompt")).toHaveLength(0);
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);
        expect((await itemEvents(item.id)).filter((event) => event.type === "blocked")).toHaveLength(1);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "crash recovery returnToBuilder starts a new builder session when the old one is closed and increments once",
    async () => {
      const project = await createProject("review-recover-proj", { maxRevisionRounds: 3 });
      const { item, builderSession } = await createReviewingItem(project);
      await prisma.session.update({ where: { id: builderSession.id }, data: { status: "closed" } });
      const headSha = "a".repeat(40);
      const review = {
        verdict: "request_changes",
        headSha,
        summary: "Needs edge case handling",
        findings: ["Handle empty list"],
        securityConcerns: [],
        provider: "omp",
        sessionId: "reviewer-old",
        at: new Date().toISOString(),
      };
      await prisma.item.update({
        where: { id: item.id },
        data: { reviewJson: JSON.stringify(review) },
      });
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const revised = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(revised.stage).toBe("building");
        expect(revised.revisionRounds).toBe(1);
        expect(revised.builderFeedback).toContain("Handle empty list");
        const newBuilder = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "builder", status: { not: "closed" } },
        });
        expect(newBuilder.id).not.toBe(builderSession.id);
        const ensureBuilder = stack.runner
          .callsOf("worktree.ensure")
          .find((call) => call.params.worktreePath === builderWorktreePath(base, project.slug, item.id));
        expect(ensureBuilder?.params).toMatchObject({ mode: "new", branch: `crispy/${item.id}` });
        const prompt = String(
          stack.runner.callsOf("session.prompt").find((call) => call.params.sessionId === newBuilder.id)?.params.text ?? "",
        );
        expect(prompt).toContain("Handle empty list");
        expect(prompt).toContain("Address all feedback below");

        await stack.ticker.runTickNow();
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).revisionRounds).toBe(1);
        expect((await prisma.session.count({ where: { itemId: item.id, role: "builder" } }))).toBe(2);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "stale_review rejects the verdict, closes the reviewer and worktree, and the next tick starts review-2",
    async () => {
      const project = await createProject("review-stale-proj");
      const { item } = await createReviewingItem(project);
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const reviewer1 = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
        const token1 = stack.runner.latestToken();
        const stale = await callTool(stack, token1, "crispy_submit_review", {
          verdict: "pass",
          headSha: "b".repeat(40),
          summary: "Old head",
        });
        expect(stale.isError).toBe(true);
        expect(stale.text).toContain("stale_review");
        const stillUnreviewed = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(stillUnreviewed.reviewJson).toBeNull();
        expect(stillUnreviewed.stage).toBe("reviewing");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewer1.id } })).status).toBe("closed");
        expect(
          stack.runner
            .callsOf("worktree.remove")
            .some((call) => call.params.worktreePath === reviewer1.worktreePath),
        ).toBe(true);
        expect((await postMcp(stack.mcp, token1, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("review_stale");
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);

        await stack.ticker.runTickNow();
        const reviewer2 = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "reviewer", status: { not: "closed" } },
        });
        expect(reviewer2.worktreePath).toBe(reviewerWorktreePath(base, project.slug, item.id, 2));
        expect(await prisma.session.count({ where: { itemId: item.id, role: "reviewer" } })).toBe(2);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "reviewer without verdict is nudged once then blocked as reviewer_no_verdict, and timeout/failed are blocked with resume review",
    async () => {
      const project = await createProject("review-noverdict-proj");
      const { item } = await createReviewingItem(project);
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const reviewer = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
        const token = stack.runner.latestToken();
        const initialPromptCount = stack.runner.callsOf("session.prompt").length;
        await simulateTurnEnd(stack, reviewer.id);
        await stack.ticker.runTickNow();
        const nudged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(nudged.stage).toBe("reviewing");
        expect(nudged.nudges).toBe(1);
        const prompts = stack.runner.callsOf("session.prompt");
        expect(prompts).toHaveLength(initialPromptCount + 1);
        expect(prompts[prompts.length - 1]?.params.text).toBe(REVIEWER_NUDGE_PROMPT);
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("reviewer_nudge");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewer.id } })).status).toBe("busy");

        await simulateTurnEnd(stack, reviewer.id);
        await stack.ticker.runTickNow();
        const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(blocked.stage).toBe("blocked");
        expect(blocked.reasonCode).toBe("reviewer_no_verdict");
        expect(blocked.resumeAction).toBe("review");
        expect(blocked.nudges).toBe(0);
        expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewer.id } })).status).toBe("closed");
        expect(
          stack.runner
            .callsOf("worktree.remove")
            .some((call) => call.params.worktreePath === reviewer.worktreePath),
        ).toBe(true);
        expect((await postMcp(stack.mcp, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test("reviewer timeout cancels, blocks session_timeout with resume review, and removes the worktree", async () => {
    const project = await createProject("review-timeout-proj", { sessionTimeoutMinutes: 1 });
    const { item } = await createReviewingItem(project);
    const clock = Date.now();
    const stack = await createStack({ clockStart: clock });
    try {
      await stack.ticker.runTickNow();
      const reviewer = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
      const token = stack.runner.latestToken();
      stack.clock.now = clock + 61_000;
      await stack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("session_timeout");
      expect(blocked.resumeAction).toBe("review");
      expect(blocked.reason).toContain("timed out");
      expect(blocked.note).toContain("timed out");
      expect(stack.runner.callsOf("session.cancel")).toHaveLength(1);
      expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewer.id } })).status).toBe("closed");
      expect(
        stack.runner
          .callsOf("worktree.remove")
          .some((call) => call.params.worktreePath === reviewer.worktreePath),
      ).toBe(true);
      expect((await postMcp(stack.mcp, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("failed reviewer session blocks reviewer_failed with resume review and keeps failed session for audit", async () => {
    const project = await createProject("review-failed-proj");
    const { item } = await createReviewingItem(project);
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const reviewer = await prisma.session.findFirstOrThrow({ where: { itemId: item.id, role: "reviewer" } });
      const token = stack.runner.latestToken();
      await stack.sessionService.handleNotification({
        jsonrpc: "2.0",
        method: "session.state",
        params: { sessionId: reviewer.id, status: "failed" },
      });
      await stack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("reviewer_failed");
      expect(blocked.resumeAction).toBe("review");
      const failedSession = await prisma.session.findUniqueOrThrow({ where: { id: reviewer.id } });
      expect(failedSession.status).toBe("failed");
      expect(
        stack.runner
          .callsOf("worktree.remove")
          .some((call) => call.params.worktreePath === reviewer.worktreePath),
      ).toBe(true);
      expect((await postMcp(stack.mcp, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    } finally {
      await stack.ticker.stop();
    }
  });

  test("requireReviewer=false publishes directly without a reviewer session and without sessions.start", async () => {
    const project = await createProject("review-disabled-proj", { requireReviewer: false });
    const { item } = await createReviewingItem(project);
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(await prisma.session.count({ where: { itemId: item.id, role: "reviewer" } })).toBe(0);
      expect(stack.runner.callsOf("session.start")).toHaveLength(0);
      expect(stack.runner.callsOf("git.push")).toHaveLength(1);
      const published = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(published.prNumber).toBe(1);
      expect(published.prHeadSha).toBe("a".repeat(40));
      expect(published.prHeadObservedAt).not.toBeNull();
      const body = ghBodies()[0]?.body ?? "";
      expect(body).toContain("## Summary");
      expect(body).not.toContain("## Request");
      expect(body).not.toContain("## Review");
      expect(body).not.toContain("skipped");
      expect(body).not.toContain("disabled");
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("pr_created");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("only one installed provider still starts a separate reviewer session", async () => {
    const project = await createProject("review-single-proj");
    const { item } = await createReviewingItem(project, { provider: "antigravity" });
    const stack = await createStack({ providers: ["antigravity"] });
    try {
      await stack.ticker.runTickNow();
      const sessions = await prisma.session.findMany({ where: { itemId: item.id }, orderBy: { startedAt: "asc" } });
      expect(sessions).toHaveLength(2);
      expect(sessions[0]!.id).not.toBe(sessions[1]!.id);
      expect(sessions[1]!.role).toBe("reviewer");
      expect(sessions[1]!.provider).toBe("antigravity");
      expect(sessions[1]!.status).toBe("busy");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("publish auth failure, git push failure, and retry after create actually succeeded edit instead of duplicating", async () => {
    const authProject = await createProject("publish-auth-proj", { requireReviewer: false });
    const authItem = (await createReviewingItem(authProject)).item;
    const authStack = await createStack();
    try {
      writeFileSync(ghFailFile, "pr-auth");
      await authStack.ticker.runTickNow();
      const blocked = await prisma.item.findUniqueOrThrow({ where: { id: authItem.id } });
      expect(blocked.stage).toBe("blocked");
      expect(blocked.reasonCode).toBe("github_auth_required");
      expect(blocked.resumeAction).toBe("review");
      expect(blocked.prNumber).toBeNull();
      expect(blocked.prUrl).toBeNull();
      expect(blocked.prHeadSha).toBeNull();
      expect(blocked.prHeadObservedAt).toBeNull();
      expect((await itemEvents(authItem.id)).map((event) => event.type)).toContain("publish_failed");
    } finally {
      await authStack.ticker.stop();
    }

    rmSync(ghFailFile, { force: true });
    clearGhFiles();
    let pushFailProject: { id: string; slug: string } | null = null;
    let pushFailItem: { id: string } | null = null;
    let pushFailStack: TestStack | null = null;
    try {
      pushFailProject = await createProject("publish-push-proj", { requireReviewer: false });
      pushFailItem = (await createReviewingItem(pushFailProject)).item;
      pushFailStack = await createStack();
      pushFailStack.runner.failPush = true;
      await pushFailStack.ticker.runTickNow();
      const pushBlocked = await prisma.item.findUniqueOrThrow({ where: { id: pushFailItem.id } });
      expect(pushBlocked.stage).toBe("blocked");
      expect(pushBlocked.reasonCode).toBe("pr_publish_failed");
      expect(pushBlocked.resumeAction).toBe("review");
      expect(pushBlocked.prNumber).toBeNull();
      expect(pushBlocked.prHeadSha).toBeNull();
      expect(ghCalls()).toHaveLength(0);
    } finally {
      await pushFailStack?.ticker.stop();
    }

    let retryProject: { id: string; slug: string } | null = null;
    let retryItem: { id: string } | null = null;
    let retryStack: TestStack | null = null;
    try {
      retryProject = await createProject("publish-retry-proj", { requireReviewer: false });
      retryItem = (await createReviewingItem(retryProject)).item;
      retryStack = await createStack();
      clearGhFiles();
      writeFileSync(ghFailFile, "pr-create-once-fail");
      await retryStack.ticker.runTickNow();
      const failedOnce = await prisma.item.findUniqueOrThrow({ where: { id: retryItem.id } });
      expect(failedOnce.stage).toBe("blocked");
      expect(failedOnce.reasonCode).toBe("pr_publish_failed");
      expect(failedOnce.prNumber).toBeNull();
      expect(failedOnce.prHeadSha).toBeNull();
      const stateAfterFail = JSON.parse(readFileSync(ghStatePath, "utf8")) as {
        prs: Array<{ title?: string }>;
      };
      expect(stateAfterFail.prs).toHaveLength(1);
      stateAfterFail.prs[0]!.title = "chore: Manual PR title";
      writeFileSync(ghStatePath, JSON.stringify(stateAfterFail));

      rmSync(ghFailFile, { force: true });
      await prisma.item.update({
        where: { id: retryItem.id },
        data: { stage: "reviewing", reason: null, reasonCode: null, resumeAction: null, finishedAt: null },
      });
      await retryStack.ticker.runTickNow();
      const retried = await prisma.item.findUniqueOrThrow({ where: { id: retryItem.id } });
      expect(retried.stage).toBe("reviewing");
      expect(retried.prNumber).toBe(1);
      expect(retried.prUrl).toBe("https://github.com/acme/publish-retry-proj/pull/1");
      expect(retried.prHeadSha).toBe("a".repeat(40));
      const stateAfterRetry = JSON.parse(readFileSync(ghStatePath, "utf8")) as {
        prs: Array<{ title?: string }>;
      };
      expect(stateAfterRetry.prs).toHaveLength(1);
      expect(stateAfterRetry.prs[0]?.title).toBe("chore: Manual PR title");
      const calls = ghCalls();
      expect(calls.filter((args) => args[0] === "pr" && args[1] === "create")).toHaveLength(1);
      const editCalls = calls.filter((args) => args[0] === "pr" && args[1] === "edit");
      expect(editCalls).toHaveLength(1);
      expect(editCalls[0]).not.toContain("--title");
    } finally {
      await retryStack?.ticker.stop();
    }
  });

  test(
    "reviewer prompt includes submitted evidence and publishing attaches images from evidence dir",
    async () => {
      const project = await createProject("evidence-review-proj");
      const { item } = await createReviewingItem(project);
      const headSha = "a".repeat(40);
      const { evidenceDir, imagePath } = seedEvidence(project, item.id, headSha, {
        notes: "Ran bun test: 12 passed",
      });
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const reviewer = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "reviewer" },
        });
        const reviewerPrompt = String(
          stack.runner
            .callsOf("session.prompt")
            .find((call) => call.params.sessionId === reviewer.id)?.params.text ?? "",
        );
        expect(reviewerPrompt).toContain("<evidence>");
        expect(reviewerPrompt).toContain("Ran bun test: 12 passed");
        expect(reviewerPrompt).toContain(imagePath);
        expect(reviewerPrompt).toContain("Docs panel");

        const reviewerToken = stack.runner.latestToken();
        const pass = await callTool(stack, reviewerToken, "crispy_submit_review", {
          verdict: "pass",
          headSha,
          summary: "Evidence verified",
        });
        expect(pass.isError).toBe(false);

        await stack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(headSha);
        expect(published.note).toBeNull();
        const events = (await itemEvents(item.id)).map((event) => event.type);
        expect(events).toContain("pr_created");
        expect(events).not.toContain("pr_evidence_warning");

        const createCall = ghCalls().find((args) => args[0] === "pr" && args[1] === "create");
        expect(createCall).toContain("--attach");
        expect(createCall).toContain("./shots/shot-1.webp");
        const bodyRecord = ghBodies().find((entry) => entry.args[0] === "pr" && entry.args[1] === "create");
        expect(bodyRecord?.cwd).toBe(evidenceDir);
        expect(bodyRecord?.body).toContain("## Evidence");
        expect(bodyRecord?.body).toContain("Ran bun test: 12 passed");
        expect(bodyRecord?.body).toContain("![Docs panel](./shots/shot-1.webp)");
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "publishes with partial attach warning and falls back without images on total attach failure",
    async () => {
      const partialProject = await createProject("evidence-partial-proj", { requireReviewer: false });
      const partialItem = (await createReviewingItem(partialProject)).item;
      const partialHead = "a".repeat(40);
      seedEvidence(partialProject, partialItem.id, partialHead, { notes: "Ran tests" });
      const partialStack = await createStack();
      try {
        writeFileSync(ghFailFile, "pr-attach-partial");
        await partialStack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: partialItem.id } });
        expect(published.stage).toBe("reviewing");
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(partialHead);
        expect(published.note).toContain("PR evidence attachments failed to upload");
        expect(published.note).not.toContain(base);
        const events = (await itemEvents(partialItem.id)).map((event) => event.type);
        expect(events).toContain("pr_created");
        expect(events).toContain("pr_evidence_warning");
        const createCall = ghCalls().find((args) => args[0] === "pr" && args[1] === "create");
        expect(createCall).toContain("--attach");
        expect(createCall).toContain("./shots/shot-1.webp");
      } finally {
        await partialStack.ticker.stop();
      }

      clearGhFiles();
      const fallbackProject = await createProject("evidence-fallback-proj", { requireReviewer: false });
      const fallbackItem = (await createReviewingItem(fallbackProject)).item;
      const fallbackHead = "a".repeat(40);
      seedEvidence(fallbackProject, fallbackItem.id, fallbackHead, {
        notes: "Verification: all tests passed",
      });
      const fallbackStack = await createStack();
      try {
        writeFileSync(ghFailFile, "pr-attach-fail");
        await fallbackStack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: fallbackItem.id } });
        expect(published.stage).toBe("reviewing");
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(fallbackHead);
        expect(published.note).toContain("PR evidence attachments failed to upload");
        expect(published.note).not.toContain(base);
        const events = (await itemEvents(fallbackItem.id)).map((event) => event.type);
        expect(events).toContain("pr_created");
        expect(events).toContain("pr_evidence_warning");
        const creates = ghCalls().filter((args) => args[0] === "pr" && args[1] === "create");
        expect(creates).toHaveLength(2);
        expect(creates[0]).toContain("--attach");
        expect(creates[0]).toContain("./shots/shot-1.webp");
        expect(creates[1]).not.toContain("--attach");
        const bodyRecord = ghBodies().find(
          (entry) => entry.args[0] === "pr" && entry.args[1] === "create",
        );
        expect(bodyRecord?.body).toContain("## Evidence");
        expect(bodyRecord?.body).toContain("Verification: all tests passed");
        expect(bodyRecord?.body).not.toContain("![");
        expect(bodyRecord?.body).not.toContain("shot-1.webp");
      } finally {
        await fallbackStack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "gh pr edit attaches evidence from evidence cwd and falls back on total attach failure",
    async () => {
      const editProject = await createProject("evidence-edit-proj", { requireReviewer: false });
      const editItem = (await createReviewingItem(editProject)).item;
      const editHead = "a".repeat(40);
      const { evidenceDir } = seedEvidence(editProject, editItem.id, editHead, { notes: "Edit notes" });
      writeFileSync(
        ghStatePath,
        JSON.stringify({
          nextNumber: 2,
          prs: [
            {
              number: 1,
              url: "https://github.com/acme/evidence-edit-proj/pull/1",
              state: "OPEN",
              head: `crispy/${editItem.id}`,
              base: "main",
              title: "Existing PR",
              body: "Old body",
              headRefOid: editHead,
            },
          ],
        }),
      );
      const editStack = await createStack();
      try {
        writeFileSync(ghFailFile, "pr-attach-partial");
        await editStack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: editItem.id } });
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(editHead);
        expect(published.note).toContain("PR evidence attachments failed to upload");
        expect(published.note).not.toContain(base);
        const editCall = ghCalls().find((args) => args[0] === "pr" && args[1] === "edit");
        expect(editCall).toContain("--attach");
        expect(editCall).toContain("./shots/shot-1.webp");
        const bodyRecord = ghBodies().find((entry) => entry.args[0] === "pr" && entry.args[1] === "edit");
        expect(bodyRecord?.cwd).toBe(evidenceDir);
        expect(bodyRecord?.body).toContain("## Evidence");
        expect(bodyRecord?.body).toContain("Edit notes");
      } finally {
        await editStack.ticker.stop();
      }

      clearGhFiles();
      const fallbackProject = await createProject("evidence-edit-fallback-proj", {
        requireReviewer: false,
      });
      const fallbackItem = (await createReviewingItem(fallbackProject)).item;
      const fallbackHead = "a".repeat(40);
      seedEvidence(fallbackProject, fallbackItem.id, fallbackHead, { notes: "Fallback edit notes" });
      writeFileSync(
        ghStatePath,
        JSON.stringify({
          nextNumber: 2,
          prs: [
            {
              number: 1,
              url: "https://github.com/acme/evidence-edit-fallback-proj/pull/1",
              state: "OPEN",
              head: `crispy/${fallbackItem.id}`,
              base: "main",
              title: "Existing PR",
              body: "Old body",
              headRefOid: fallbackHead,
            },
          ],
        }),
      );
      const fallbackStack = await createStack();
      try {
        writeFileSync(ghFailFile, "pr-attach-fail");
        await fallbackStack.ticker.runTickNow();
        const published = await prisma.item.findUniqueOrThrow({ where: { id: fallbackItem.id } });
        expect(published.prNumber).toBe(1);
        expect(published.note).toContain("PR evidence attachments failed to upload");
        const edits = ghCalls().filter((args) => args[0] === "pr" && args[1] === "edit");
        expect(edits).toHaveLength(2);
        expect(edits[0]).toContain("--attach");
        expect(edits[1]).not.toContain("--attach");
        const bodyRecord = ghBodies().find(
          (entry) => entry.args[0] === "pr" && entry.args[1] === "edit",
        );
        expect(bodyRecord?.body).toContain("Fallback edit notes");
        expect(bodyRecord?.body).not.toContain("![");
      } finally {
        await fallbackStack.ticker.stop();
      }
    },
    60_000,
  );

  test("cleanupMergedItems removes merged item evidence directories", async () => {
    const project = await createProject("cleanup-evidence-proj");
    const item = await prisma.item.create({
      data: {
        projectId: project.id,
        title: "Merged item",
        body: "Done",
        type: "docs",
        stage: "merged",
        mergedAt: new Date(),
        branchName: "crispy/merged",
        headSha: "a".repeat(40),
        prNumber: 1,
        prUrl: "https://github.com/acme/cleanup-evidence-proj/pull/1",
        prHeadSha: "a".repeat(40),
      },
    });
    const evidenceDir = itemEvidenceDir(base, project.slug, item.id);
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, "manifest.json"), "{}");
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      expect(existsSync(evidenceDir)).toBe(false);
      expect((await itemEvents(item.id)).map((event) => event.type)).toContain("cleanup");
    } finally {
      await stack.ticker.stop();
    }
  });

  test("submitReview clears operator feedback on review items", async () => {
    const project = await createProject("review-feedback-clear-proj");
    const headSha = "a".repeat(40);
    const item = await prisma.item.create({
      data: {
        projectId: project.id,
        title: "Review PR",
        body: "Check the change",
        type: "review",
        stage: "reviewing",
        prNumber: 21,
        headSha,
        prHeadSha: headSha,
        baseBranch: "main",
        builderFeedback: "Focus on the auth edge case",
      },
    });
    const session = await prisma.session.create({
      data: {
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        provider: "omp",
        status: "busy",
        headSha,
      },
    });
    const stack = await createStack();
    try {
      const issued = stack.tokens.issue({
        sessionId: session.id,
        itemId: item.id,
        projectId: project.id,
        role: "reviewer",
        provider: "omp",
      });
      const result = await callTool(stack, issued.token, "crispy_submit_review", {
        verdict: "pass",
        headSha,
        summary: "Looks good",
        findings: [],
        securityConcerns: [],
      });
      expect(result.isError).toBe(false);
      const updated = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(updated.reviewJson).not.toBeNull();
      expect(updated.builderFeedback).toBeNull();
    } finally {
      await stack.ticker.stop();
    }
  });

  test("external PR head change clears operator feedback on review items", async () => {
    const project = await createProject("review-feedback-head-proj");
    const oldHead = "a".repeat(40);
    const newHead = "b".repeat(40);
    const item = await prisma.item.create({
      data: {
        projectId: project.id,
        title: "Review PR",
        body: "Check the change",
        type: "review",
        stage: "reviewing",
        prNumber: 22,
        prUrl: "https://github.com/acme/review-feedback-head-proj/pull/22",
        headSha: oldHead,
        prHeadSha: oldHead,
        prHeadObservedAt: new Date(),
        baseBranch: "main",
        builderFeedback: "Old guidance",
        reviewJson: JSON.stringify({ verdict: "pass", headSha: oldHead }),
        prReviewPostedHeadSha: oldHead,
        checksJson: JSON.stringify([{ name: "ci", state: "pass" }]),
      },
    });
    writeFileSync(
      ghStatePath,
      JSON.stringify({
        nextNumber: 23,
        prs: [
          {
            number: 22,
            url: "https://github.com/acme/review-feedback-head-proj/pull/22",
            state: "OPEN",
            head: "feat",
            base: "main",
            headRefOid: newHead,
            title: "PR 22",
            body: "Body",
            author: "alice",
            labels: [],
            files: [],
            statusCheckRollup: [],
          },
        ],
      }),
    );
    const stack = await createStack();
    try {
      await stack.ticker.runTickNow();
      const updated = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
      expect(updated.stage).toBe("reviewing");
      expect(updated.headSha).toBe(newHead);
      expect(updated.builderFeedback).toBeNull();
      expect(updated.reviewJson).toBeNull();
      expect(updated.prReviewPostedHeadSha).toBeNull();
      expect(updated.checksJson).toBe("[]");
    } finally {
      await stack.ticker.stop();
    }
  });
});
