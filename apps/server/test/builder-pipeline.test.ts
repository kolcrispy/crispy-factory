import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderInfo, SessionAppliedConfig } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir } from "../src/config";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { TickEngine } from "../src/factory/tick";
import { McpServer } from "../src/mcp/server";
import { McpTokenRegistry } from "../src/mcp/tokens";
import { BUILDER_NUDGE_PROMPT } from "../src/prompts/builder";
import { SessionService } from "../src/sessions/service";
import { cleanupPath, makeTempBase } from "./test-helpers";

class FakePipelineRunner {
  providerDetails: ProviderInfo[];
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  snapshotChangedFiles = 1;
  snapshotHeadSha = "b".repeat(40);
  failSnapshot = false;
  snapshotError = "snapshot failed";
  worktreeFail = false;
  startSessionFail = false;
  appliedConfig?: SessionAppliedConfig;

  constructor(providersInstalled = true) {
    this.providerDetails = [
      { id: "antigravity", command: "agy", installed: providersInstalled },
      { id: "omp", command: "omp", installed: providersInstalled },
    ];
  }

  getProviderDetails(): ProviderInfo[] {
    return this.providerDetails;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const record = params as Record<string, unknown>;
    this.calls.push({ method, params: record });
    if (method === "worktree.ensure") {
      if (this.worktreeFail) throw new Error("worktree creation failed");
      return {
        worktreePath: record.worktreePath,
        branch: typeof record.branch === "string" ? record.branch : "HEAD",
        headSha: record.mode === "detached" && typeof record.commit === "string" ? record.commit : "a".repeat(40),
      } as T;
    }
    if (method === "session.start") {
      if (this.startSessionFail) throw new Error("provider start failed");
      return {
        acpSessionId: `acp-${String(record.provider)}`,
        ...(this.appliedConfig ? { appliedConfig: this.appliedConfig } : {}),
      } as T;
    }
    if (method === "session.prompt") return { accepted: true } as T;
    if (method === "session.cancel" || method === "session.stop") return { ok: true } as T;
    if (method === "git.snapshot") {
      if (this.failSnapshot) throw new Error(this.snapshotError);
      return {
        headSha: this.snapshotHeadSha,
        committed: this.snapshotChangedFiles > 0,
        baseSha: "a".repeat(40),
        changedFiles: this.snapshotChangedFiles,
      } as T;
    }
    if (method === "git.push") throw new Error("git.push must not be called by the builder pipeline");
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
  runner: FakePipelineRunner;
  tokens: McpTokenRegistry;
  sessionService: SessionService;
  ticker: TickEngine;
  mcp: McpServer;
  clock: { now: number };
}

interface ToolCallResult {
  isError: boolean;
  text: string;
  structured: Record<string, unknown> | null;
}

let base: string;
let prisma: PrismaClient;

async function createStack(
  options: { providersInstalled?: boolean; clockStart?: number; maxEventsPerSession?: number } = {},
): Promise<TestStack> {
  const runner = new FakePipelineRunner(options.providersInstalled ?? true);
  const tokens = new McpTokenRegistry();
  const clock = { now: options.clockStart ?? Date.now() };
  let tickerRef: TickEngine | null = null;
  const sessionService = new SessionService({
    prisma,
    runner,
    mcpTokens: tokens,
    mcpUrl: "http://127.0.0.1:4317/mcp",
    ...(options.maxEventsPerSession !== undefined
      ? { maxEventsPerSession: options.maxEventsPerSession }
      : {}),
    onTurnEnd: () => tickerRef?.scheduleTick(),
  });
  const ticker = new TickEngine(prisma, {
    home: base,
    sessionService,
    runner,
    now: () => clock.now,
  });
  tickerRef = ticker;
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
  return prisma.item.create({
    data: { projectId, title, body, type, stage: "backlog" },
  });
}

async function postMcp(
  mcp: McpServer,
  token: string | null,
  message: unknown,
): Promise<{ status: number; body: unknown; text: string }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await mcp.handleHttpRequest(
    new Request("http://127.0.0.1:4317/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    }),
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
): Promise<ToolCallResult> {
  const response = await postMcp(stack.mcp, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = response.body as {
    result?: {
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  const result = body.result;
  if (!result) throw new Error(`Missing MCP tool result: ${response.text}`);
  const text = result.content?.[0]?.text ?? "";
  let parsed: Record<string, unknown> | null = null;
  if (!result.isError) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  return {
    isError: result.isError === true,
    text,
    structured: result.structuredContent ?? parsed,
  };
}

async function itemEvents(itemId: string): Promise<Array<{ type: string; message: string; payloadJson: string | null }>> {
  return prisma.itemEvent.findMany({
    where: { itemId },
    orderBy: { seq: "asc" },
    select: { type: true, message: true, payloadJson: true },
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

describe("builder pipelines over MCP and tick scheduler", () => {
  beforeAll(async () => {
    base = makeTempBase("crispy-builder-");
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

  test(
    "docs pipeline: builder worktree/prompt, MCP auth and role filtering, snapshot to reviewing without push",
    async () => {
      const project = await createProject("docs-proj");
      const item = await createBacklogItem(project.id, "docs", "Update README", "Explain setup");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();

        const building = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(building.stage).toBe("building");
        expect(building.branchName).toBe(`crispy/${item.id}`);
        expect(building.baseBranch).toBe("main");
        expect(building.startedAt).not.toBeNull();
        expect(building.note).toBeNull();

        const worktreeCall = stack.runner.callsOf("worktree.ensure")[0];
        expect(worktreeCall?.params).toMatchObject({
          repoPath: project.repoPath,
          worktreePath: builderWorktreePath(base, project.slug, item.id),
          mode: "new",
          branch: `crispy/${item.id}`,
          baseRef: "origin/main",
          fetch: true,
        });
        const sessionStart = stack.runner.callsOf("session.start")[0];
        expect(sessionStart?.params.cwd).toBe(builderWorktreePath(base, project.slug, item.id));
        const mcpServers = sessionStart?.params.mcpServers as
          | Array<{ name?: string; type?: string; url?: string; headers?: Array<{ name?: string; value?: string }> }>
          | undefined;
        expect(mcpServers?.[0]).toMatchObject({
          name: "crispy-factory",
          type: "http",
          url: "http://127.0.0.1:4317/mcp",
        });
        expect(mcpServers?.[0]?.headers?.[0]?.value).toMatch(/^Bearer [0-9a-f]{64}$/);

        const promptCall = stack.runner.callsOf("session.prompt")[0];
        const prompt = String(promptCall?.params.text ?? "");
        expect(prompt).toContain("<request>");
        expect(prompt).toContain("Update README");
        expect(prompt).toContain("Explain setup");
        expect(prompt).toContain("<spec>");
        expect(prompt).toContain("<feedback>");
        expect(prompt).toContain("Do not commit, push, open a pull request, or merge");
        expect(prompt).toContain("Do not modify protected paths: (none)");
        expect(prompt).toContain("Make the documentation change");
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("builder_started");

        const token = stack.runner.latestToken();
        const noAuth = await postMcp(stack.mcp, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(noAuth.status).toBe(401);
        const badAuth = await postMcp(stack.mcp, "0".repeat(64), { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(badAuth.status).toBe(401);

        const initialized = await postMcp(stack.mcp, token, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        });
        expect(initialized.status).toBe(200);
        const initResult = (initialized.body as { result?: { serverInfo?: { name?: string; version?: string } } }).result;
        expect(initResult?.serverInfo).toEqual({ name: "crispy-factory", version: "test-version" });
        const notification = await postMcp(stack.mcp, token, {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        expect(notification.status).toBe(202);

        const listed = await postMcp(stack.mcp, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
        const tools = (listed.body as { result?: { tools?: Array<{ name?: string }> } }).result?.tools ?? [];
        expect(tools.map((tool) => tool.name)).toEqual([
          "crispy_report_reproduction",
          "crispy_submit_analysis",
          "crispy_finish",
        ]);
        for (const forbidden of ["crispy_create_pull_request", "crispy_attach_evidence"]) {
          const forbiddenResult = await callTool(stack, token, forbidden, {});
          expect(forbiddenResult.isError).toBe(true);
          expect(forbiddenResult.text).toContain("not available");
        }

        const reviewerToken = stack.tokens.issue({
          sessionId: "reviewer-session",
          itemId: item.id,
          projectId: project.id,
          role: "reviewer",
          provider: "omp",
        });
        const reviewerList = await postMcp(stack.mcp, reviewerToken.token, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
        });
        expect(
          ((reviewerList.body as { result?: { tools?: Array<{ name?: string }> } }).result?.tools ?? []).map(
            (tool) => tool.name,
          ),
        ).toEqual(["crispy_submit_review"]);
        const wrongRole = await callTool(stack, reviewerToken.token, "crispy_finish", {
          outcome: "done",
          summary: "x",
        });
        expect(wrongRole.isError).toBe(true);
        const wrongTool = await callTool(stack, token, "crispy_submit_review", {
          verdict: "pass",
          headSha: "a".repeat(40),
          summary: "ok",
        });
        expect(wrongTool.isError).toBe(true);
        stack.tokens.revokeSession("reviewer-session");

        const invalidArgs = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Updated docs",
          extra: "nope",
        });
        expect(invalidArgs.isError).toBe(true);
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("building");

        const finished = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Updated setup docs",
        });
        expect(finished.isError).toBe(false);
        expect(finished.structured).toEqual({
          recorded: true,
          headSha: stack.runner.snapshotHeadSha,
          stage: "reviewing",
        });

        const reviewed = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(reviewed.stage).toBe("reviewing");
        expect(reviewed.builderSummary).toBe("Updated setup docs");
        expect(reviewed.headSha).toBe(stack.runner.snapshotHeadSha);
        expect(reviewed.builderFeedback).toBeNull();
        expect(reviewed.reviewJson).toBeNull();
        expect(reviewed.checksJson).toBe("[]");
        expect(reviewed.nudges).toBe(0);
        expect(reviewed.prHeadSha).toBeNull();
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);
        const snapshotCall = stack.runner.callsOf("git.snapshot")[0];
        expect(snapshotCall?.params).toMatchObject({
          worktreePath: builderWorktreePath(base, project.slug, item.id),
          baseBranch: "main",
          commitMessage: "docs: Update README",
        });

        const events = await itemEvents(item.id);
        const finishedEvent = events.find((event) => event.type === "builder_finished");
        expect(finishedEvent?.payloadJson).toContain(stack.runner.snapshotHeadSha);
        expect(finishedEvent?.payloadJson).toContain('"changedFiles":1');

        const secondFinish = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "again",
        });
        expect(secondFinish.isError).toBe(true);
        await stack.ticker.runTickNow();
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("reviewing");
        expect(stack.runner.callsOf("session.start")).toHaveLength(1);

        const session = await prisma.session.findFirstOrThrow({ where: { itemId: item.id } });
        await stack.sessionService.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: session.id, status: "closed" },
        });
        const revoked = await postMcp(stack.mcp, token, { jsonrpc: "2.0", id: 4, method: "tools/list" });
        expect(revoked.status).toBe(401);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "bug pipeline: strict gate, reproduction report/reject, no_changes, snapshot error, and finish",
    async () => {
      const project = await createProject("bug-proj");
      const item = await createBacklogItem(project.id, "bug", "Fix crash", "App crashes on startup");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        expect(String(stack.runner.callsOf("session.prompt")[0]?.params.text)).toContain("Do not fix anything yet");
        const token = stack.runner.latestToken();

        const premature = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Fixed",
        });
        expect(premature.isError).toBe(true);
        expect(premature.text).toContain("Reproduction must be reported");
        expect(stack.runner.callsOf("git.snapshot")).toHaveLength(0);

        const wrongTool = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "implement",
          summary: "Spec",
          spec: "Spec",
          acceptanceCriteria: ["one"],
        });
        expect(wrongTool.isError).toBe(true);

        const reported = await callTool(stack, token, "crispy_report_reproduction", {
          reproduced: true,
          summary: "Probe fails",
          steps: "Run the probe",
          testPath: "tests/crash.test.ts",
          evidence: "stack trace",
        });
        expect(reported.isError).toBe(false);
        expect(reported.structured?.recorded).toBe(true);
        expect(String(reported.structured?.next)).toContain("Next: Create fix");
        const reproducedItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(reproducedItem.stage).toBe("building");
        const reproduction = JSON.parse(reproducedItem.reproductionJson ?? "{}") as Record<string, unknown>;
        expect(reproduction.summary).toBe("Probe fails");
        expect(reproduction.steps).toBe("Run the probe");
        expect(reproduction.testPath).toBe("tests/crash.test.ts");
        expect(reproduction.evidence).toBe("stack trace");
        expect(typeof reproduction.at).toBe("string");

        const repeated = await callTool(stack, token, "crispy_report_reproduction", {
          reproduced: true,
          summary: "Again",
        });
        expect(repeated.isError).toBe(false);
        expect(repeated.structured).toMatchObject({ recorded: false });
        expect(String(repeated.structured?.next)).toContain("Already recorded");

        stack.runner.snapshotChangedFiles = 0;
        const noChanges = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Tried",
        });
        expect(noChanges.isError).toBe(true);
        expect(noChanges.text).toContain("no_changes");
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("building");
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).headSha).toBeNull();

        stack.runner.snapshotChangedFiles = 1;
        stack.runner.failSnapshot = true;
        stack.runner.snapshotError = `git snapshot failed at ${base}/secret-worktree`;
        const snapshotFailure = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Tried",
        });
        expect(snapshotFailure.isError).toBe(true);
        expect(snapshotFailure.text).toContain("snapshot_failed");
        expect(snapshotFailure.text).toContain("$CRISPY_HOME");
        expect(snapshotFailure.text).not.toContain(base);
        expect(snapshotFailure.text).not.toContain(token);
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("building");
        stack.runner.failSnapshot = false;

        const finished = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Crash fixed",
        });
        expect(finished.isError).toBe(false);
        expect(finished.structured).toEqual({
          recorded: true,
          headSha: stack.runner.snapshotHeadSha,
          stage: "reviewing",
        });
        const doneItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(doneItem.stage).toBe("reviewing");
        expect(doneItem.builderSummary).toBe("Crash fixed");
        expect(doneItem.reproductionJson).not.toBeNull();
        expect(stack.runner.callsOf("git.push")).toHaveLength(0);

        const secondBug = await createBacklogItem(project.id, "bug", "Cannot reproduce bug", "Intermittent");
        await stack.ticker.runTickNow();
        const secondToken = stack.runner.latestToken();
        const rejected = await callTool(stack, secondToken, "crispy_report_reproduction", {
          reproduced: false,
          summary: "Not reproducible",
        });
        expect(rejected.isError).toBe(false);
        expect(rejected.structured?.recorded).toBe(true);
        expect(String(rejected.structured?.next)).toContain("Stop");
        const rejectedItem = await prisma.item.findUniqueOrThrow({ where: { id: secondBug.id } });
        expect(rejectedItem.stage).toBe("rejected");
        expect(rejectedItem.reasonCode).toBe("not_reproduced");
        expect(rejectedItem.reason).toBe("Not reproducible");
        expect(rejectedItem.finishedAt).not.toBeNull();
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "feature pipeline: analysis validation, implement, rejection decisions, and snapshot to reviewing",
    async () => {
      const project = await createProject("feature-proj");
      const item = await createBacklogItem(project.id, "feature", "Add CSV export", "Export rows to CSV");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        expect(String(stack.runner.callsOf("session.prompt")[0]?.params.text)).toContain("Do not implement yet");
        const token = stack.runner.latestToken();

        const premature = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Implemented",
        });
        expect(premature.isError).toBe(true);
        expect(premature.text).toContain("Feature analysis must be submitted");

        const missingSpec = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "implement",
          summary: "Plan",
          acceptanceCriteria: ["Exports rows"],
        });
        expect(missingSpec.isError).toBe(true);
        expect(missingSpec.text).toContain("spec");

        const missingCriteria = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "implement",
          summary: "Plan",
          spec: "Add CSV export",
          acceptanceCriteria: [],
        });
        expect(missingCriteria.isError).toBe(true);
        expect(missingCriteria.text).toContain("acceptanceCriteria");

        const badDecision = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "maybe",
          summary: "Plan",
        });
        expect(badDecision.isError).toBe(true);

        const analysis = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "implement",
          summary: "Plan",
          spec: "Add CSV export",
          acceptanceCriteria: ["Exports rows", "Shows button"],
        });
        expect(analysis.isError).toBe(false);
        expect(analysis.structured?.recorded).toBe(true);
        expect(String(analysis.structured?.next)).toContain("Next: Implement");
        const analyzedItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(analyzedItem.stage).toBe("building");
        expect(analyzedItem.specText).toBe("Add CSV export");
        expect(JSON.parse(analyzedItem.acceptanceJson)).toEqual(["Exports rows", "Shows button"]);
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("analysis_submitted");

        const repeated = await callTool(stack, token, "crispy_submit_analysis", {
          decision: "implement",
          summary: "Plan",
          spec: "Again",
          acceptanceCriteria: ["one"],
        });
        expect(repeated.isError).toBe(true);
        expect(repeated.text).toContain("already been recorded");

        const finished = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "CSV export implemented",
        });
        expect(finished.isError).toBe(false);
        expect(finished.structured?.stage).toBe("reviewing");
        const finishedItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(finishedItem.stage).toBe("reviewing");
        expect(finishedItem.headSha).toBe(stack.runner.snapshotHeadSha);

        const secondFeature = await createBacklogItem(project.id, "feature", "Existing feature", "Already exists");
        await stack.ticker.runTickNow();
        const secondToken = stack.runner.latestToken();
        const rejected = await callTool(stack, secondToken, "crispy_submit_analysis", {
          decision: "already_done",
          summary: "Already implemented",
        });
        expect(rejected.isError).toBe(false);
        expect(String(rejected.structured?.next)).toContain("Stop");
        const rejectedItem = await prisma.item.findUniqueOrThrow({ where: { id: secondFeature.id } });
        expect(rejectedItem.stage).toBe("rejected");
        expect(rejectedItem.reasonCode).toBe("already_done");
        expect(rejectedItem.reason).toBe("Already implemented");
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "scheduler enforces maxActiveItems, maxConcurrentSessions, building priority, and waiting-for-provider notes",
    async () => {
      const projectA = await createProject("slots-a", { maxActiveItems: 1, maxConcurrentSessions: 1 });
      const a1 = await createBacklogItem(projectA.id, "docs", "Doc one");
      const a2 = await createBacklogItem(projectA.id, "docs", "Doc two");
      const stackA = await createStack();
      try {
        await stackA.ticker.runTickNow();
        expect((await prisma.item.findUniqueOrThrow({ where: { id: a1.id } })).stage).toBe("building");
        const blockedItem = await prisma.item.findUniqueOrThrow({ where: { id: a2.id } });
        expect(blockedItem.stage).toBe("backlog");
        expect(blockedItem.note).toBe("Waiting for active item slot");
        expect(stackA.runner.callsOf("session.start")).toHaveLength(1);
      } finally {
        await stackA.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const projectB = await createProject("slots-b", { maxActiveItems: 2, maxConcurrentSessions: 1 });
      const b1 = await createBacklogItem(projectB.id, "docs", "Doc one");
      await createBacklogItem(projectB.id, "docs", "Doc two");
      const stackB = await createStack();
      try {
        await stackB.ticker.runTickNow();
        expect((await prisma.item.findUniqueOrThrow({ where: { id: b1.id } })).stage).toBe("building");
        const waited = await prisma.item.findFirstOrThrow({
          where: { projectId: projectB.id, stage: "backlog" },
        });
        expect(waited.note).toBe("Waiting for provider slot");
        expect(stackB.runner.callsOf("session.start")).toHaveLength(1);
      } finally {
        await stackB.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const projectC = await createProject("slots-c", { maxActiveItems: 2, maxConcurrentSessions: 1 });
      const revisionItem = await prisma.item.create({
        data: {
          projectId: projectC.id,
          title: "Revise docs",
          body: "Update details",
          type: "docs",
          stage: "building",
          branchName: "crispy/existing",
          baseBranch: "main",
          builderFeedback: "Fix finding from review",
          startedAt: new Date(),
        },
      });
      const backlogItem = await createBacklogItem(projectC.id, "docs", "New docs");
      const stackC = await createStack();
      try {
        await stackC.ticker.runTickNow();
        const startedRevision = await prisma.item.findUniqueOrThrow({ where: { id: revisionItem.id } });
        expect(startedRevision.stage).toBe("building");
        const prompt = String(stackC.runner.callsOf("session.prompt")[0]?.params.text ?? "");
        expect(prompt).toContain("Fix finding from review");
        expect(prompt).toContain("Address all feedback below");
        const stillWaiting = await prisma.item.findUniqueOrThrow({ where: { id: backlogItem.id } });
        expect(stillWaiting.stage).toBe("backlog");
        expect(stillWaiting.note).toBe("Waiting for provider slot");
        const starts = stackC.runner.callsOf("session.start");
        expect(starts).toHaveLength(1);
        expect(starts[0]?.params.cwd).toBe(builderWorktreePath(base, projectC.slug, revisionItem.id));
      } finally {
        await stackC.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const projectD = await createProject("slots-d");
      const waitingItem = await createBacklogItem(projectD.id, "docs", "Needs provider");
      const stackD = await createStack({ providersInstalled: false });
      try {
        await stackD.ticker.runTickNow();
        const stillBacklog = await prisma.item.findUniqueOrThrow({ where: { id: waitingItem.id } });
        expect(stillBacklog.stage).toBe("backlog");
        expect(stillBacklog.note).toBe("waiting for provider");
        expect(stackD.runner.callsOf("worktree.ensure")).toHaveLength(0);
        expect(stackD.runner.callsOf("session.start")).toHaveLength(0);
      } finally {
        await stackD.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "builder finish validates optional evidence before snapshot, persists manifest, resets stale evidence, and shares safe counts",
    async () => {
      const project = await createProject("evidence-proj");
      const item = await createBacklogItem(project.id, "docs", "Add docs", "Document setup");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const evidenceDir = itemEvidenceDir(base, project.slug, item.id);
        expect(existsSync(evidenceDir)).toBe(true);
        const firstPrompt = String(stack.runner.callsOf("session.prompt")[0]?.params.text ?? "");
        expect(firstPrompt).toContain(`Evidence dir: ${evidenceDir}`);
        expect(firstPrompt).toContain("Optional PR evidence");
        const token = stack.runner.latestToken();

        const blockedWithEvidence = await callTool(stack, token, "crispy_finish", {
          outcome: "blocked",
          summary: "Stuck",
          reason: "No access",
          evidence: { notes: "n" },
        });
        expect(blockedWithEvidence.isError).toBe(true);
        expect(blockedWithEvidence.text).toContain("evidence is only allowed");

        const outsideImage = join(base, "outside.png");
        writeFileSync(
          outsideImage,
          Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            Buffer.alloc(8),
          ]),
        );
        const escaped = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Done",
          evidence: { images: [{ path: outsideImage, caption: "Outside" }] },
        });
        expect(escaped.isError).toBe(true);
        expect(escaped.text).toContain("inside the evidence directory");
        expect(stack.runner.callsOf("git.snapshot")).toHaveLength(0);

        mkdirSync(join(evidenceDir, "shots"), { recursive: true });
        writeFileSync(join(evidenceDir, "bad.png"), Buffer.from("not png"));
        const badMagic = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Done",
          evidence: { images: [{ path: "bad.png", caption: "Bad" }] },
        });
        expect(badMagic.isError).toBe(true);
        expect(badMagic.text).toContain("does not match");
        expect(stack.runner.callsOf("git.snapshot")).toHaveLength(0);

        const tooMany = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Done",
          evidence: {
            images: Array.from({ length: 6 }, (_, index) => ({
              path: `shot-${index}.png`,
              caption: "x",
            })),
          },
        });
        expect(tooMany.isError).toBe(true);
        expect(stack.runner.callsOf("git.snapshot")).toHaveLength(0);
        expect((await prisma.item.findUniqueOrThrow({ where: { id: item.id } })).stage).toBe("building");

        writeFileSync(
          join(evidenceDir, "shots", "shot-1.webp"),
          Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(4)]),
        );
        const finished = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Updated docs",
          evidence: {
            notes: "Ran bun test: 222 passed",
            images: [{ path: "shots/shot-1.webp", caption: "Docs panel" }],
          },
        });
        expect(finished.isError).toBe(false);
        const manifestPath = join(evidenceDir, "manifest.json");
        expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({
          headSha: stack.runner.snapshotHeadSha,
          notes: "Ran bun test: 222 passed",
          images: [{ file: "shots/shot-1.webp", caption: "Docs panel" }],
        });
        const finishedEvent = (await itemEvents(item.id)).find(
          (event) => event.type === "builder_finished",
        );
        const finishedPayload = JSON.parse(finishedEvent?.payloadJson ?? "{}") as Record<
          string,
          unknown
        >;
        expect(finishedPayload.evidenceNotes).toBe(1);
        expect(finishedPayload.evidenceImages).toBe(1);
        expect(finishedEvent?.payloadJson).not.toContain("shot-1.webp");
        expect(finishedEvent?.payloadJson).not.toContain("Ran bun test");
        expect(stack.runner.callsOf("git.snapshot")).toHaveLength(1);

        await prisma.item.update({
          where: { id: item.id },
          data: { stage: "building", builderFeedback: "Revise docs" },
        });
        stack.runner.snapshotHeadSha = "c".repeat(40);
        const revised = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Revised docs",
        });
        expect(revised.isError).toBe(false);
        expect(existsSync(manifestPath)).toBe(false);

        writeFileSync(
          manifestPath,
          JSON.stringify({
            headSha: "d".repeat(40),
            notes: "Stale",
            images: [{ file: "shots/shot-1.webp", caption: "Old" }],
          }),
        );
        await prisma.item.update({
          where: { id: item.id },
          data: { stage: "building", builderFeedback: "Revise again" },
        });
        stack.runner.snapshotHeadSha = "e".repeat(40);
        const emptyEvidence = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Revised without images",
          evidence: { notes: "   ", images: [] },
        });
        expect(emptyEvidence.isError).toBe(false);
        expect(existsSync(manifestPath)).toBe(false);
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "capped session event log still detects builder turn end and nudges then blocks",
    async () => {
      const project = await createProject("cap-proj");
      const item = await createBacklogItem(project.id, "docs", "Capped event log");
      const stack = await createStack({ maxEventsPerSession: 3 });
      try {
        await stack.ticker.runTickNow();
        const session = await prisma.session.findFirstOrThrow({ where: { itemId: item.id } });
        expect(stack.runner.callsOf("session.prompt")).toHaveLength(1);

        for (let index = 0; index < 3; index += 1) {
          await stack.sessionService.handleNotification({
            jsonrpc: "2.0",
            method: "session.update",
            params: {
              sessionId: session.id,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tool-1",
                status: `update-${index}`,
              },
            },
          });
        }
        await simulateTurnEnd(stack, session.id);
        const capped = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        expect(capped).toHaveLength(3);
        expect(capped[2]?.type).toBe("truncated");
        expect(capped.map((event) => event.type)).not.toContain("session_turn_end");

        await stack.ticker.runTickNow();
        const nudged = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(nudged.stage).toBe("building");
        expect(nudged.nudges).toBe(1);
        const prompts = stack.runner.callsOf("session.prompt");
        expect(prompts).toHaveLength(2);
        expect(prompts[1]?.params.text).toBe(BUILDER_NUDGE_PROMPT);
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("builder_nudge");

        await simulateTurnEnd(stack, session.id);
        await stack.ticker.runTickNow();
        const blocked = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(blocked.stage).toBe("blocked");
        expect(blocked.reasonCode).toBe("builder_no_result");
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "timeout cancels and blocks, one nudge then builder_no_result, finish blocked, and failed session",
    async () => {
      const project = await createProject("timeout-proj", { sessionTimeoutMinutes: 1 });
      const item = await createBacklogItem(project.id, "docs", "Long task");
      const clockStart = Date.now();
      const timeoutStack = await createStack({ clockStart });
      try {
        await timeoutStack.ticker.runTickNow();
        const building = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(building.stage).toBe("building");
        const token = timeoutStack.runner.latestToken();
        timeoutStack.clock.now += 61_000;
        await timeoutStack.ticker.runTickNow();
        const timedOut = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(timedOut.stage).toBe("blocked");
        expect(timedOut.reasonCode).toBe("session_timeout");
        expect(timedOut.resumeAction).toBe("build");
        expect(timedOut.reason).toContain("timed out");
        expect(timedOut.note).toContain("timed out");
        expect(timeoutStack.runner.callsOf("session.cancel")).toHaveLength(1);
        const session = await prisma.session.findFirstOrThrow({ where: { itemId: item.id } });
        expect(session.status).toBe("closed");
        const revoked = await postMcp(timeoutStack.mcp, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(revoked.status).toBe(401);
        expect((await itemEvents(item.id)).map((event) => event.type)).toContain("blocked");
      } finally {
        await timeoutStack.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const nudgeProject = await createProject("nudge-proj");
      const nudgeItem = await createBacklogItem(nudgeProject.id, "docs", "Nudge me");
      const stack = await createStack();
      try {
        await stack.ticker.runTickNow();
        const session = await prisma.session.findFirstOrThrow({ where: { itemId: nudgeItem.id } });
        expect(stack.runner.callsOf("session.prompt")).toHaveLength(1);

        await simulateTurnEnd(stack, session.id);
        await stack.ticker.runTickNow();
        const nudgedItem = await prisma.item.findUniqueOrThrow({ where: { id: nudgeItem.id } });
        expect(nudgedItem.stage).toBe("building");
        expect(nudgedItem.nudges).toBe(1);
        const prompts = stack.runner.callsOf("session.prompt");
        expect(prompts).toHaveLength(2);
        expect(prompts[1]?.params.text).toBe(BUILDER_NUDGE_PROMPT);
        expect((await itemEvents(nudgeItem.id)).map((event) => event.type)).toContain("builder_nudge");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).status).toBe("busy");

        await simulateTurnEnd(stack, session.id);
        await stack.ticker.runTickNow();
        const noResult = await prisma.item.findUniqueOrThrow({ where: { id: nudgeItem.id } });
        expect(noResult.stage).toBe("blocked");
        expect(noResult.reasonCode).toBe("builder_no_result");
        expect(noResult.resumeAction).toBe("build");
        expect(noResult.nudges).toBe(0);
        expect(stack.runner.callsOf("session.prompt")).toHaveLength(2);
      } finally {
        await stack.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const blockedProject = await createProject("blocked-proj");
      const blockedItem = await createBacklogItem(blockedProject.id, "docs", "Blocked task");
      const blockedStack = await createStack();
      try {
        await blockedStack.ticker.runTickNow();
        const token = blockedStack.runner.latestToken();
        const missingReason = await callTool(blockedStack, token, "crispy_finish", {
          outcome: "blocked",
          summary: "Cannot continue",
        });
        expect(missingReason.isError).toBe(true);
        expect(missingReason.text).toContain("reason");

        const blocked = await callTool(blockedStack, token, "crispy_finish", {
          outcome: "blocked",
          summary: "Cannot continue",
          reason: "Missing credentials",
        });
        expect(blocked.isError).toBe(false);
        expect(blocked.structured).toEqual({ recorded: true });
        const updated = await prisma.item.findUniqueOrThrow({ where: { id: blockedItem.id } });
        expect(updated.stage).toBe("blocked");
        expect(updated.reasonCode).toBe("builder_blocked");
        expect(updated.reason).toBe("Missing credentials");
        expect(updated.resumeAction).toBe("build");
        expect(updated.headSha).toBeNull();
      } finally {
        await blockedStack.ticker.stop();
      }

      await prisma.sessionEvent.deleteMany();
      await prisma.itemEvent.deleteMany();
      await prisma.session.deleteMany();
      await prisma.item.deleteMany();
      await prisma.project.deleteMany();

      const failedProject = await createProject("failed-proj");
      const failedItem = await createBacklogItem(failedProject.id, "docs", "Failed session");
      const failedStack = await createStack();
      try {
        await failedStack.ticker.runTickNow();
        const session = await prisma.session.findFirstOrThrow({ where: { itemId: failedItem.id } });
        const token = failedStack.runner.latestToken();
        await failedStack.sessionService.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: session.id, status: "failed" },
        });
        await failedStack.ticker.runTickNow();
        const failedItemState = await prisma.item.findUniqueOrThrow({ where: { id: failedItem.id } });
        expect(failedItemState.stage).toBe("blocked");
        expect(failedItemState.reasonCode).toBe("session_interrupted");
        expect(failedItemState.resumeAction).toBe("build");
        const revoked = await postMcp(failedStack.mcp, token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
        expect(revoked.status).toBe(401);
      } finally {
        await failedStack.ticker.stop();
      }
    },
    60_000,
  );

  test(
    "forwards role model/thinking settings and preserves config warnings in item.note",
    async () => {
      const project = await createProject("config-proj", {
        builderModel: "gemini-4-neon",
        builderThinking: "xhigh",
        reviewerModel: "reviewer-model",
        reviewerThinking: "low",
      });
      const item = await createBacklogItem(project.id, "docs", "Configure roles", "Body");
      const stack = await createStack();
      stack.runner.snapshotHeadSha = "a".repeat(40);
      stack.runner.appliedConfig = {
        model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
        thinking: { requested: "xhigh", applied: "high" },
        warnings: ['Thinking level "xhigh" is not available; using "high" instead'],
      };
      try {
        await stack.ticker.runTickNow();
        const building = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(building.stage).toBe("building");
        expect(building.note).toContain('using "high"');
        const builderStart = stack.runner.callsOf("session.start")[0];
        expect(builderStart?.params).toMatchObject({
          model: "gemini-4-neon",
          thinking: "xhigh",
        });
        const builderSession = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "builder" },
        });
        const builderConfigEvent = await prisma.sessionEvent.findFirstOrThrow({
          where: { sessionId: builderSession.id, type: "session_config" },
        });
        expect(builderConfigEvent.payloadJson).toContain('"requested":"xhigh"');
        expect(builderConfigEvent.payloadJson).toContain('"applied":"high"');

        const token = stack.runner.latestToken();
        const finished = await callTool(stack, token, "crispy_finish", {
          outcome: "done",
          summary: "Done",
        });
        expect(finished.isError).toBe(false);
        expect(finished.structured).toMatchObject({ recorded: true, stage: "reviewing" });
        const reviewingItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(reviewingItem.stage).toBe("reviewing");
        expect(reviewingItem.headSha).toBe(stack.runner.snapshotHeadSha);
        await simulateTurnEnd(stack, builderSession.id);
        expect(
          (await prisma.session.findUniqueOrThrow({ where: { id: builderSession.id } })).status,
        ).toBe("idle");
        stack.runner.appliedConfig = {
          model: { requested: "reviewer-model", applied: "reviewer-model" },
          thinking: { requested: "low", applied: "off" },
          warnings: ['Thinking level "low" is not available; using "off" instead'],
        };
        await stack.ticker.runTickNow();
        const afterReviewTick = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(afterReviewTick.stage).toBe("reviewing");
        const reviewerSession = await prisma.session.findFirstOrThrow({
          where: { itemId: item.id, role: "reviewer" },
        });
        const reviewerStart = stack.runner
          .callsOf("session.start")
          .find((call) => call.params.sessionId === reviewerSession.id);
        expect(reviewerStart?.params).toMatchObject({
          model: "reviewer-model",
          thinking: "low",
        });
        const reviewing = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(reviewing.note).toContain('using "off"');
        const reviewerConfigEvent = await prisma.sessionEvent.findFirstOrThrow({
          where: { sessionId: reviewerSession.id, type: "session_config" },
        });
        expect(reviewerConfigEvent.payloadJson).toContain('"requested":"low"');
        expect(reviewerConfigEvent.payloadJson).toContain('"applied":"off"');
      } finally {
        await stack.ticker.stop();
      }
    },
    60_000,
  );
});
