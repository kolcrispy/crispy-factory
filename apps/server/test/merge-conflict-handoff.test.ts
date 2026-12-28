import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitMergeBaseResult, GitPushResult, WorktreeEnsureResult } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { builderWorktreePath, reviewerWorktreePath } from "../src/config";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { recoverAfterRunnerExit, recoverOnStartup } from "../src/factory/recovery";
import { TickEngine } from "../src/factory/tick";
import { McpServer } from "../src/mcp/server";
import { McpTokenRegistry } from "../src/mcp/tokens";
import { cancelItem, cleanupItem, retryItem, type OperatorContext } from "../src/operator/items";
import { RunnerHost } from "../src/runner/host";
import { SessionService } from "../src/sessions/service";
import { cleanupPath, makeTempBase, writeFakeGh } from "./test-helpers";

function gitSync(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function gitExitCode(args: string[], cwd?: string): number {
  return Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" }).exitCode ?? -1;
}

function createGitFixture(dir: string): { bare: string; repo: string } {
  mkdirSync(dir, { recursive: true });
  const bare = join(dir, "remote.git");
  const repo = join(dir, "repo");
  gitSync(["init", "--bare", bare]);
  gitSync(["init", "-b", "main", repo]);
  gitSync(["config", "user.name", "Crispy Test"], repo);
  gitSync(["config", "user.email", "crispy@example.com"], repo);
  writeFileSync(join(repo, "README.md"), "# test\n");
  gitSync(["add", "-A"], repo);
  gitSync(["commit", "-m", "init"], repo);
  gitSync(["remote", "add", "origin", bare], repo);
  gitSync(["push", "-u", "origin", "main"], repo);
  return { bare, repo };
}

function writeFakeAcp(directory: string): string {
  const path = join(directory, "fake-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
const send = async (message) => { process.stdout.write(JSON.stringify(message) + "\\n"); };
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";
let sessionSeq = 0;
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
      if (message.method === "initialize") {
        await send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (message.method === "session/new") {
        sessionSeq += 1;
        await send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-" + sessionSeq, configOptions: [] } });
      } else if (message.method === "session/prompt") {
        // Separate ACP child process: real prompt latency avoids the busy/turnEnd DB race.
        await Bun.sleep(80);
        await send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: message.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
          },
        });
        await send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

class RecordingRunner {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  constructor(private readonly host: RunnerHost) { }

  getProviderDetails() {
    return this.host.getProviderDetails();
  }

  async request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    this.calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
    return this.host.request<T>(method, params, timeoutMs);
  }

  callsOf(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.calls.filter((call) => call.method === method);
  }
}

function tokenForSession(runner: RecordingRunner, sessionId: string): string {
  const start = runner.callsOf("session.start").find((call) => call.params.sessionId === sessionId);
  const servers = start?.params.mcpServers as
    | Array<{ name?: string; headers?: Array<{ name?: string; value?: string }> }>
    | undefined;
  const header = servers
    ?.find((server) => server.name === "crispy-factory")
    ?.headers?.find((entry) => entry.name === "Authorization");
  if (!header?.value?.startsWith("Bearer ")) {
    throw new Error(`No MCP token found for session ${sessionId}`);
  }
  return header.value.slice("Bearer ".length);
}

async function callTool(
  mcp: McpServer,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; structured: Record<string, unknown> | null }> {
  const response = await mcp.handleHttpRequest(
    new Request("http://127.0.0.1:4317/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await response.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };
  const result = body.result;
  if (!result) throw new Error(`Missing MCP tool result: ${JSON.stringify(body)}`);
  return {
    isError: result.isError === true,
    text: result.content?.[0]?.text ?? "",
    structured: result.structuredContent ?? null,
  };
}

let base: string;
let prisma: PrismaClient;
let ghLogPath: string;
let ghStatePath: string;
const originalEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  originalEnv[key] = process.env[key];
  process.env[key] = value;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    // Integration test polls a separate runner/ACP child process; deterministic timers cannot observe it.
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForSessionIdle(sessionId: string): Promise<void> {
  try {
    await waitFor(async () => {
      const row = await prisma.session.findUnique({ where: { id: sessionId } });
      return row?.status === "idle";
    });
  } catch (error) {
    const row = await prisma.session.findUnique({ where: { id: sessionId } });
    const events = await prisma.sessionEvent.findMany({
      where: { sessionId },
      orderBy: { seq: "asc" },
      select: { type: true },
    });
    throw new Error(
      `Session ${sessionId} not idle (status=${row?.status}, lastError=${row?.lastError}, events=${events.map((event) => event.type).join(",")})`,
    );
  }
}

function writeFakePr(state: Record<string, unknown>): void {
  writeFileSync(ghStatePath, JSON.stringify({ nextNumber: 2, prs: [state] }, null, 2));
}

function ghCalls(): string[][] {
  if (!existsSync(ghLogPath)) return [];
  return readFileSync(ghLogPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

beforeAll(async () => {
  base = makeTempBase("crispy-conflict-handoff-");
  const dbPath = join(base, "crispy.db");
  await runMigrations(dbPath);
  prisma = createPrismaClient(dbPath);
  await configureSqlite(prisma);
  const fakeGhPath = writeFakeGh(base);
  ghLogPath = join(base, "gh.log");
  ghStatePath = join(base, "gh-pr-state.json");
  setEnv("CRISPY_GH_BIN", fakeGhPath);
  setEnv("FAKE_GH_LOG", ghLogPath);
  setEnv("FAKE_GH_PR_STATE_FILE", ghStatePath);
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
  for (const path of [ghLogPath, ghStatePath]) rmSync(path, { force: true });
});

describe("in-worktree merge conflict handoff", () => {
  test(
    "CONFLICTING handoff keeps MERGE_HEAD, guards crispy_finish(done), then reviews and pushes the merge commit without force",
    async () => {
      const fixture = createGitFixture(join(base, "git-e2e"));
      const fakeAcp = writeFakeAcp(base);
      let sessionService: SessionService | null = null;
      const host = new RunnerHost({
        env: {
          CRISPY_ANTIGRAVITY_BIN: fakeAcp,
          CRISPY_OMP_BIN: join(base, "missing-omp"),
        },
        onNotification: (notification) => sessionService?.handleNotification(notification),
      });
      let ticker: TickEngine | null = null;
      try {
        await host.start();
        const runner = new RecordingRunner(host);

        const project = await prisma.project.create({
          data: {
            slug: "conflict-handoff-proj",
            name: "conflict-handoff-proj",
            kind: "local",
            repoPath: fixture.repo,
            remoteUrl: "https://github.com/acme/conflict-handoff-proj.git",
            githubOwner: "acme",
            githubRepo: "conflict-handoff-proj",
            defaultBranch: "main",
            settingsJson: JSON.stringify({ issueIntakeEnabled: false, prReviewIntakeEnabled: false }),
          },
        });

        const itemId = randomUUID();
        const branchName = `crispy/${itemId}`;
        const builderWorktree = builderWorktreePath(base, project.slug, itemId);
        await runner.request("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: builderWorktree,
          mode: "new",
          branch: branchName,
          baseRef: "origin/main",
          fetch: true,
        });
        writeFileSync(join(builderWorktree, "shared.txt"), "local version\n");
        gitSync(["add", "-A"], builderWorktree);
        gitSync(["commit", "-m", "local work"], builderWorktree);
        const oldHead = gitSync(["rev-parse", "HEAD"], builderWorktree);
        gitSync(["push", "origin", `${branchName}:refs/heads/${branchName}`], builderWorktree);

        const upstream = join(base, "git-e2e-upstream");
        gitSync(["clone", "-b", "main", fixture.bare, upstream], base);
        gitSync(["config", "user.name", "Upstream"], upstream);
        gitSync(["config", "user.email", "upstream@example.com"], upstream);
        writeFileSync(join(upstream, "shared.txt"), "upstream version\n");
        gitSync(["add", "-A"], upstream);
        gitSync(["commit", "-m", "upstream change"], upstream);
        gitSync(["push", "origin", "main"], upstream);
        const upstreamSha = gitSync(["rev-parse", "HEAD"], upstream);

        const item = await prisma.item.create({
          data: {
            id: itemId,
            projectId: project.id,
            title: "Change code",
            body: "Implement change",
            type: "docs",
            stage: "reviewing",
            branchName,
            baseBranch: "main",
            headSha: oldHead,
            prNumber: 1,
            prUrl: "https://github.com/acme/conflict-handoff-proj/pull/1",
            prHeadSha: oldHead,
            prHeadObservedAt: new Date(Date.now() - 20 * 60_000),
            builderSummary: "Done",
            acceptanceJson: JSON.stringify(["Works"]),
            reviewJson: JSON.stringify({
              verdict: "pass",
              headSha: oldHead,
              summary: "Looks good",
              findings: [],
              securityConcerns: [],
              provider: "omp",
              sessionId: "old-reviewer",
              at: new Date().toISOString(),
            }),
            checksJson: "[]",
          },
        });
        writeFakePr({
          number: 1,
          url: item.prUrl,
          state: "OPEN",
          head: branchName,
          base: "main",
          title: "crispy: Change code",
          body: "",
          headRefOid: oldHead,
          mergeable: "CONFLICTING",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
          files: [{ path: "shared.txt" }],
          mergedAt: null,
          mergeCommit: null,
        });

        const tokens = new McpTokenRegistry();
        sessionService = new SessionService({
          prisma,
          runner,
          mcpTokens: tokens,
          mcpUrl: "http://127.0.0.1:4317/mcp",
        });
        ticker = new TickEngine(prisma, {
          home: base,
          sessionService,
          runner,
          now: () => Date.now(),
        });
        await ticker.stop();
        const mcp = new McpServer({
          prisma,
          runner,
          ticker,
          tokens,
          home: base,
          version: "test-version",
        });

        // Tick 1: CONFLICTING PR triggers git.mergeBase conflict and returns item to builder.
        await ticker.runTickNow();
        const afterHandoff = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
        expect(afterHandoff.stage).toBe("building");
        expect(afterHandoff.revisionRounds).toBe(1);
        const feedback = afterHandoff.builderFeedback ?? "";
        expect(feedback).toContain("shared.txt");
        expect(feedback).toContain("MERGE_HEAD");
        expect(feedback).toContain("crispy_finish(done)");
        expect(feedback).toContain("<<<<<<<");
        expect(feedback).toContain("without running git commit, git push, or git merge --abort");
        expect(runner.callsOf("git.mergeBase")).toHaveLength(1);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], builderWorktree)).toBe(0);
        expect(readFileSync(join(builderWorktree, "shared.txt"), "utf8")).toContain("<<<<<<<");

        // Tick 2: builder session starts on the same conflicted worktree and receives the instructions.
        await ticker.runTickNow();
        const builderSession = await prisma.session.findFirstOrThrow({
          where: { itemId, role: "builder" },
          orderBy: { startedAt: "desc" },
        });
        await waitForSessionIdle(builderSession.id);
        const builderToken = tokenForSession(runner, builderSession.id);
        const builderPrompt = String(
          runner
            .callsOf("session.prompt")
            .find((call) => call.params.sessionId === builderSession.id)?.params.text ?? "",
        );
        expect(builderPrompt).toContain("shared.txt");
        expect(builderPrompt).toContain("MERGE_HEAD");
        expect(builderPrompt).toContain("crispy_finish(done)");
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], builderWorktree)).toBe(0);

        // Unresolved markers are rejected with actionable unresolved_conflicts feedback.
        const rejected = await callTool(mcp, builderToken, "crispy_finish", {
          outcome: "done",
          summary: "Resolve merge conflict",
        });
        expect(rejected.isError).toBe(true);
        expect(rejected.text).toContain("unresolved_conflicts");
        expect(rejected.text).toContain("shared.txt");
        const stillBuilding = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
        expect(stillBuilding.stage).toBe("building");
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], builderWorktree)).toBe(0);

        // Resolving on disk without staging lets crispy_finish create the merge commit.
        writeFileSync(join(builderWorktree, "shared.txt"), "resolved by builder\n");
        const finished = await callTool(mcp, builderToken, "crispy_finish", {
          outcome: "done",
          summary: "Resolved merge conflict",
        });
        expect(finished.isError).toBe(false);
        const newHead = String(finished.structured?.headSha ?? "");
        expect(newHead).toMatch(/^[0-9a-f]{40}$/);
        expect(finished.structured?.stage).toBe("reviewing");
        const afterFinish = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
        expect(afterFinish.stage).toBe("reviewing");
        expect(afterFinish.headSha).toBe(newHead);
        expect(afterFinish.prHeadSha).toBe(oldHead);
        expect(afterFinish.builderFeedback).toBeNull();
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], builderWorktree)).not.toBe(0);
        const parents = gitSync(["rev-list", "--parents", "-n", "1", newHead], builderWorktree).split(" ");
        expect(parents).toHaveLength(3);
        expect(parents[1]).toBe(oldHead);
        expect(parents[2]).toBe(upstreamSha);
        expect(gitSync(["show", `${newHead}:shared.txt`], builderWorktree)).toBe("resolved by builder");

        // Tick 3: independent reviewer starts on the merge commit.
        await ticker.runTickNow();
        const reviewerSession = await prisma.session.findFirstOrThrow({
          where: { itemId, role: "reviewer" },
          orderBy: { startedAt: "desc" },
        });
        expect(reviewerSession.headSha).toBe(newHead);
        const reviewerWorktree = reviewerWorktreePath(base, project.slug, itemId, 1);
        expect(reviewerSession.worktreePath).toBe(reviewerWorktree);
        const detached = runner
          .callsOf("worktree.ensure")
          .filter((call) => call.params.mode === "detached")
          .at(-1);
        expect(detached?.params.commit).toBe(newHead);
        await waitForSessionIdle(reviewerSession.id);
        const reviewerToken = tokenForSession(runner, reviewerSession.id);

        const passed = await callTool(mcp, reviewerToken, "crispy_submit_review", {
          verdict: "pass",
          headSha: newHead,
          summary: "Merge resolution is correct",
        });
        expect(passed.isError).toBe(false);
        const reviewed = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
        expect(reviewed.stage).toBe("reviewing");
        expect(reviewed.prHeadSha).toBe(oldHead);
        expect(existsSync(reviewerWorktree)).toBe(false);

        // Tick 4: non-force fast-forward push publishes the merge commit to the PR.
        await ticker.runTickNow();
        const pushes = runner.callsOf("git.push");
        expect(pushes).toHaveLength(1);
        expect(pushes[0]?.params).toEqual({
          worktreePath: builderWorktree,
          branch: branchName,
          headSha: newHead,
        });
        const published = await prisma.item.findUniqueOrThrow({ where: { id: itemId } });
        expect(published.prNumber).toBe(1);
        expect(published.prHeadSha).toBe(newHead);
        expect(published.prUrl).toBe(item.prUrl);
        expect(gitSync(["rev-parse", `refs/heads/${branchName}`], fixture.bare)).toBe(newHead);
        gitSync(["merge-base", "--is-ancestor", oldHead, newHead], fixture.bare);
        expect(gitSync(["show", `${newHead}:shared.txt`], fixture.bare)).toBe("resolved by builder");
        expect(
          ghCalls().some((args) => args[0] === "pr" && args[1] === "edit"),
        ).toBe(true);
      } finally {
        await ticker?.stop();
        await host.stop();
      }
    },
    60_000,
  );

  test(
    "retry, recovery, cancel, and cleanup preserve or remove an active MERGE_HEAD worktree safely",
    async () => {
      const fixture = createGitFixture(join(base, "git-operator"));
      const upstreamDir = join(base, "git-operator-upstream");
      const host = new RunnerHost();
      try {
        await host.start();
        const ctx: OperatorContext = { prisma, runner: host, home: base };
        const project = await prisma.project.create({
          data: {
            slug: "operator-conflict-proj",
            name: "operator-conflict-proj",
            kind: "local",
            repoPath: fixture.repo,
            remoteUrl: "https://github.com/acme/operator-conflict-proj.git",
            githubOwner: "acme",
            githubRepo: "operator-conflict-proj",
            defaultBranch: "main",
            settingsJson: JSON.stringify({ issueIntakeEnabled: false, prReviewIntakeEnabled: false }),
          },
        });

        const prepare = async (branch: string, worktreePath: string, label: string): Promise<string> => {
          await host.request("worktree.ensure", {
            repoPath: fixture.repo,
            worktreePath,
            mode: "new",
            branch,
            baseRef: "origin/main",
            fetch: true,
          });
          writeFileSync(join(worktreePath, "shared.txt"), `local ${label}\n`);
          gitSync(["add", "-A"], worktreePath);
          gitSync(["commit", "-m", `local ${label}`], worktreePath);
          const head = gitSync(["rev-parse", "HEAD"], worktreePath);
          if (!existsSync(upstreamDir)) {
            gitSync(["clone", "-b", "main", fixture.bare, upstreamDir], base);
            gitSync(["config", "user.name", "Upstream"], upstreamDir);
            gitSync(["config", "user.email", "upstream@example.com"], upstreamDir);
          } else {
            gitSync(["fetch", "origin", "main"], upstreamDir);
            gitSync(["reset", "--hard", "origin/main"], upstreamDir);
          }
          writeFileSync(join(upstreamDir, "shared.txt"), `upstream ${label}\n`);
          gitSync(["add", "-A"], upstreamDir);
          gitSync(["commit", "-m", `upstream ${label}`], upstreamDir);
          gitSync(["push", "origin", "main"], upstreamDir);
          const conflict = await host.request<GitMergeBaseResult>("git.mergeBase", {
            repoPath: fixture.repo,
            worktreePath,
            branch,
            baseBranch: "main",
          });
          expect(conflict.status).toBe("conflict");
          expect(conflict.conflictedFiles).toEqual(["shared.txt"]);
          expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreePath)).toBe(0);
          return head;
        };

        // Retry: worktree.ensure keeps MERGE_HEAD and markers for a blocked budget item.
        const idA = randomUUID();
        const branchA = `crispy/${idA}`;
        const worktreeA = builderWorktreePath(base, project.slug, idA);
        const headA = await prepare(branchA, worktreeA, "a");
        await prisma.item.create({
          data: {
            id: idA,
            projectId: project.id,
            title: "Conflict budget",
            body: "Body",
            type: "docs",
            stage: "blocked",
            reasonCode: "revision_budget_exhausted",
            reason: "Revision budget exhausted",
            resumeAction: "build",
            revisionRounds: 1,
            attempts: 1,
            finishedAt: new Date(),
            branchName: branchA,
            baseBranch: "main",
            headSha: headA,
            prNumber: 21,
            prUrl: "https://github.com/acme/operator-conflict-proj/pull/21",
            prHeadSha: headA,
            builderFeedback: "Resolve the merge conflict and call crispy_finish(done)",
          },
        });
        await retryItem(ctx, idA);
        const retried = await prisma.item.findUniqueOrThrow({ where: { id: idA } });
        expect(retried.stage).toBe("backlog");
        expect(retried.reasonCode).toBeNull();
        expect(retried.resumeAction).toBeNull();
        expect(retried.revisionRounds).toBe(0);
        expect(retried.prNumber).toBe(21);
        expect(retried.prUrl).toBe("https://github.com/acme/operator-conflict-proj/pull/21");
        expect(retried.prHeadSha).toBe(headA);
        expect(retried.builderFeedback).toBe("Resolve the merge conflict and call crispy_finish(done)");
        const ensuredA = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: worktreeA,
          mode: "new",
          branch: branchA,
          baseRef: "origin/main",
          fetch: true,
        });
        expect(ensuredA.headSha).toBe(headA);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreeA)).toBe(0);
        expect(readFileSync(join(worktreeA, "shared.txt"), "utf8")).toContain("<<<<<<<");

        // Startup and runner-exit recovery block building items while preserving MERGE_HEAD.
        const idB = randomUUID();
        const branchB = `crispy/${idB}`;
        const worktreeB = builderWorktreePath(base, project.slug, idB);
        const headB = await prepare(branchB, worktreeB, "b");
        await prisma.item.create({
          data: {
            id: idB,
            projectId: project.id,
            title: "Conflict recovery",
            body: "Body",
            type: "docs",
            stage: "building",
            branchName: branchB,
            baseBranch: "main",
            headSha: headB,
            prNumber: 22,
            prUrl: "https://github.com/acme/operator-conflict-proj/pull/22",
            prHeadSha: headB,
          },
        });
        const sessionB = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: idB,
            role: "builder",
            provider: "antigravity",
            status: "busy",
            worktreePath: worktreeB,
          },
        });
        await recoverOnStartup(prisma, { home: base, runner: host });
        const recoveredB = await prisma.item.findUniqueOrThrow({ where: { id: idB } });
        expect(recoveredB.stage).toBe("blocked");
        expect(recoveredB.reasonCode).toBe("session_interrupted");
        expect(recoveredB.resumeAction).toBe("build");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: sessionB.id } })).status).toBe("failed");
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreeB)).toBe(0);
        expect(readFileSync(join(worktreeB, "shared.txt"), "utf8")).toContain("<<<<<<<");

        await prisma.item.update({ where: { id: idB }, data: { stage: "building" } });
        const sessionB2 = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: idB,
            role: "builder",
            provider: "antigravity",
            status: "busy",
            worktreePath: worktreeB,
          },
        });
        await recoverAfterRunnerExit(prisma, 9);
        const afterExitB = await prisma.item.findUniqueOrThrow({ where: { id: idB } });
        expect(afterExitB.stage).toBe("blocked");
        expect(afterExitB.reasonCode).toBe("session_interrupted");
        expect((await prisma.session.findUniqueOrThrow({ where: { id: sessionB2.id } })).lastError).toContain(
          "runner exited (9)",
        );
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreeB)).toBe(0);
        expect(readFileSync(join(worktreeB, "shared.txt"), "utf8")).toContain("<<<<<<<");

        // Cancel keeps the conflicted builder worktree and PR metadata; cleanup removes the worktree cleanly and keeps the branch.
        const idD = randomUUID();
        const branchD = `crispy/${idD}`;
        const worktreeD = builderWorktreePath(base, project.slug, idD);
        const headD = await prepare(branchD, worktreeD, "d");
        await prisma.item.create({
          data: {
            id: idD,
            projectId: project.id,
            title: "Conflict cancel",
            body: "Body",
            type: "docs",
            stage: "reviewing",
            branchName: branchD,
            baseBranch: "main",
            headSha: headD,
            prNumber: 23,
            prUrl: "https://github.com/acme/operator-conflict-proj/pull/23",
            prHeadSha: headD,
          },
        });
        const reviewerPathD = reviewerWorktreePath(base, project.slug, idD, 1);
        await host.request("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: reviewerPathD,
          mode: "detached",
          commit: headD,
        });
        const reviewerSessionD = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: idD,
            role: "reviewer",
            provider: "omp",
            status: "idle",
            worktreePath: reviewerPathD,
            headSha: headD,
          },
        });
        const builderSessionD = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: idD,
            role: "builder",
            provider: "antigravity",
            status: "busy",
            worktreePath: worktreeD,
          },
        });
        await cancelItem(ctx, idD);
        const cancelledD = await prisma.item.findUniqueOrThrow({ where: { id: idD } });
        expect(cancelledD.stage).toBe("cancelled");
        expect(cancelledD.reasonCode).toBe("cancelled_by_user");
        expect(cancelledD.prNumber).toBe(23);
        expect(cancelledD.prUrl).toBe("https://github.com/acme/operator-conflict-proj/pull/23");
        expect(cancelledD.prHeadSha).toBe(headD);
        expect(existsSync(worktreeD)).toBe(true);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreeD)).toBe(0);
        expect(existsSync(reviewerPathD)).toBe(false);
        expect((await prisma.session.findUniqueOrThrow({ where: { id: builderSessionD.id } })).status).toBe(
          "closed",
        );
        expect((await prisma.session.findUniqueOrThrow({ where: { id: reviewerSessionD.id } })).status).toBe(
          "closed",
        );

        const worktreeCountBeforeCleanup = gitSync(["worktree", "list", "--porcelain"], fixture.repo)
          .split(/\r?\n/)
          .filter((line) => line.startsWith("worktree ")).length;
        await cleanupItem(ctx, idD);
        const cleanedD = await prisma.item.findUniqueOrThrow({ where: { id: idD } });
        expect(cleanedD.stage).toBe("cancelled");
        expect(cleanedD.prNumber).toBe(23);
        expect(cleanedD.prUrl).toBe("https://github.com/acme/operator-conflict-proj/pull/23");
        expect(existsSync(worktreeD)).toBe(false);
        expect(gitSync(["rev-parse", `refs/heads/${branchD}`], fixture.repo)).toBe(headD);
        const worktreeCount = gitSync(["worktree", "list", "--porcelain"], fixture.repo)
          .split(/\r?\n/)
          .filter((line) => line.startsWith("worktree ")).length;
        expect(worktreeCount).toBe(worktreeCountBeforeCleanup - 1);
      } finally {
        await host.stop();
      }
    },
    60_000,
  );
});
