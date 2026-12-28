import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  GitMergeBaseResult,
  GitPushResult,
  GitSnapshotResult,
  JsonRpcNotification,
  WorktreeEnsureResult,
  WorktreeRemoveResult,
} from "@crispy-factory/contracts";
import { RunnerHost } from "../src/runner/host";
import { cleanupPath, makeTempBase } from "./test-helpers";

function runGitSync(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function gitExitCode(args: string[], cwd?: string): number {
  return Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" }).exitCode ?? -1;
}

function createGitFixture(base: string): { bare: string; repo: string; baseSha: string } {
  const bare = join(base, "remote.git");
  const repo = join(base, "repo");
  runGitSync(["init", "--bare", bare]);
  runGitSync(["init", "-b", "main", repo]);
  runGitSync(["config", "user.name", "Crispy Test"], repo);
  runGitSync(["config", "user.email", "crispy@example.com"], repo);
  writeFileSync(join(repo, "README.md"), "# test\n");
  runGitSync(["add", "-A"], repo);
  runGitSync(["commit", "-m", "init"], repo);
  runGitSync(["remote", "add", "origin", bare], repo);
  runGitSync(["push", "-u", "origin", "main"], repo);
  const baseSha = runGitSync(["rev-parse", "HEAD"], repo);
  return { bare, repo, baseSha };
}

async function prepareConflict(
  base: string,
  fixture: { bare: string; repo: string },
  host: RunnerHost,
  worktree: string,
  branch: string,
): Promise<{ beforeHead: string; upstreamSha: string }> {
  await host.request<GitMergeBaseResult>("git.mergeBase", {
    repoPath: fixture.repo,
    worktreePath: worktree,
    branch,
    baseBranch: "main",
  });
  writeFileSync(join(worktree, "shared.txt"), "local version\n");
  runGitSync(["add", "-A"], worktree);
  runGitSync(["commit", "-m", "local change"], worktree);
  const beforeHead = runGitSync(["rev-parse", "HEAD"], worktree);
  runGitSync(["push", "origin", `${branch}:refs/heads/${branch}`], worktree);

  const upstream = join(base, `upstream-${branch.replace(/[^a-z0-9]/gi, "-")}`);
  runGitSync(["clone", "-b", "main", fixture.bare, upstream], base);
  runGitSync(["config", "user.name", "Upstream"], upstream);
  runGitSync(["config", "user.email", "upstream@example.com"], upstream);
  writeFileSync(join(upstream, "shared.txt"), `upstream version ${branch}\n`);
  runGitSync(["add", "-A"], upstream);
  runGitSync(["commit", "-m", "upstream change"], upstream);
  runGitSync(["push", "origin", "main"], upstream);
  const upstreamSha = runGitSync(["rev-parse", "HEAD"], upstream);

  const conflict = await host.request<GitMergeBaseResult>("git.mergeBase", {
    repoPath: fixture.repo,
    worktreePath: worktree,
    branch,
    baseBranch: "main",
  });
  if (conflict.status !== "conflict") {
    throw new Error(`Expected conflict, got ${conflict.status}`);
  }
  return { beforeHead, upstreamSha };
}

function writeFakeAcpForRunner(directory: string): string {
  const path = join(directory, "fake-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_ACP_LOG;
const record = (value) => { if (log) appendFileSync(log, JSON.stringify(value) + "\\n"); };
const writer = Bun.stdout.writer();
const send = async (message) => { writer.write(JSON.stringify(message) + "\\n"); await writer.flush(); };
process.stderr.write("fake acp stderr\\n");

let pendingPrompt = null;
let promptSeq = 0;
let sessionCwd = "";
let currentModel = "model-alpha";
let currentThinking = "medium";
const thinkingChoices = () => currentModel === "model-beta"
  ? [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }]
  : [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }];
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "model-alpha", name: "Model Alpha" },
      { value: "model-beta", name: "Model Beta" },
      { value: "model-extra-1", name: "Model Extra 1" },
      { value: "model-extra-2", name: "Model Extra 2" },
      { value: "model-extra-3", name: "Model Extra 3" },
      { value: "model-extra-4", name: "Model Extra 4" },
      { value: "model-extra-5", name: "Model Extra 5" },
    ],
  },
  ...(sessionCwd.includes("no-thinking") ? [] : [{
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: currentThinking,
    options: thinkingChoices(),
  }]),
];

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
      record({ received: message });
      if (message.method === "initialize") {
        await send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (message.method === "session/new") {
        const cwd = message.params?.cwd ?? "";
        sessionCwd = cwd;
        const mcpJson = JSON.stringify(message.params?.mcpServers ?? []);
        if (cwd.includes("auth-fail")) {
          await send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "not logged in to provider" } });
        } else if (cwd.includes("reject-mcp") && mcpJson.includes('"http"')) {
          await send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "HTTP MCP servers are not supported" } });
        } else {
          await send({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              sessionId: cwd.includes("reject-mcp") ? "acp-mcp" : "acp-session-1",
              configOptions: configOptions(),
            },
          });
        }
      } else if (message.method === "session/set_config_option") {
        const configId = message.params?.configId;
        const value = message.params?.value;
        if (configId === "model" && (value === "model-alpha" || value === "model-beta")) {
          currentModel = value;
          if (!thinkingChoices().some((choice) => choice.value === currentThinking)) currentThinking = "medium";
          await send({ jsonrpc: "2.0", id: message.id, result: { configOptions: configOptions() } });
        } else if (configId === "thinking" && sessionCwd.includes("thinking-fail")) {
          await send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "thinking rejected" } });
        } else if (configId === "thinking" && thinkingChoices().some((choice) => choice.value === value)) {
          currentThinking = value;
          await send({ jsonrpc: "2.0", id: message.id, result: { configOptions: configOptions() } });
        } else {
          await send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unsupported config option" } });
        }
      } else if (message.method === "session/prompt") {
        const text = message.params?.prompt?.[0]?.text ?? "";
        await send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: message.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } },
          },
        });
        pendingPrompt = { id: message.id, sessionId: message.params.sessionId, text, permId: 3000 + promptSeq++ };
        await send({
          jsonrpc: "2.0",
          id: pendingPrompt.permId,
          method: "session/request_permission",
          params: {
            sessionId: message.params.sessionId,
            toolCall: { toolCallId: "tool-1", title: "Run" },
            options: [
              { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-1", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      } else if (message.method === "session/cancel") {
        record({ cancelled: message.params.sessionId });
        if (pendingPrompt && pendingPrompt.text === "cancel-me") {
          await send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } });
          pendingPrompt = null;
        }
      } else if (message.id !== undefined && message.method === undefined) {
        if (pendingPrompt && message.id === pendingPrompt.permId) {
          await send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: pendingPrompt.sessionId,
              update: { sessionUpdate: "tool_call", toolCallId: "tool-1", status: "completed" },
            },
          });
          if (pendingPrompt.text !== "cancel-me") {
            await send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
            pendingPrompt = null;
          }
        }
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

function readAcpLog(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function captureRejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("Expected promise to reject");
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    // Integration test polls separate runner/ACP child processes; deterministic timers cannot observe them.
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

describe("runner git operations", () => {
  test(
    "worktree.ensure/remove, git.fetch, git.snapshot, and fast-forward-only git.push",
    async () => {
      const base = makeTempBase("crispy-git-ops-");
      const fixture = createGitFixture(base);
      const host = new RunnerHost();
      try {
        await host.start();
        expect(await host.request("git.fetch", { repoPath: fixture.repo })).toEqual({ ok: true });

        const builderWorktree = join(base, "wt-builder");
        const ensured = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: builderWorktree,
          mode: "new",
          branch: "crispy/item-1",
          baseRef: "origin/main",
          fetch: true,
        });
        expect(ensured.worktreePath).toBe(builderWorktree);
        expect(ensured.branch).toBe("crispy/item-1");
        expect(ensured.headSha).toBe(fixture.baseSha);
        expect(existsSync(join(builderWorktree, "README.md"))).toBe(true);

        const ensuredAgain = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: builderWorktree,
          mode: "new",
          branch: "crispy/item-1",
          baseRef: "origin/main",
          fetch: true,
        });
        expect(ensuredAgain).toEqual(ensured);

        const noChanges = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: builderWorktree,
          baseBranch: "main",
          commitMessage: "crispy: noop",
        });
        expect(noChanges.committed).toBe(false);
        expect(noChanges.changedFiles).toBe(0);
        expect(noChanges.headSha).toBe(fixture.baseSha);
        expect(noChanges.baseSha).toBe(fixture.baseSha);

        writeFileSync(join(builderWorktree, "README.md"), "# updated\n");
        writeFileSync(join(builderWorktree, "new-file.txt"), "hello\n");
        const snapshot = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: builderWorktree,
          baseBranch: "main",
          commitMessage: "crispy: implement item",
        });
        expect(snapshot.committed).toBe(true);
        expect(snapshot.changedFiles).toBe(2);
        expect(snapshot.baseSha).toBe(fixture.baseSha);
        expect(snapshot.headSha).not.toBe(fixture.baseSha);
        expect(runGitSync(["log", "-1", "--pretty=%s"], builderWorktree)).toBe("crispy: implement item");

        const snapshotAgain = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: builderWorktree,
          baseBranch: "main",
          commitMessage: "crispy: noop 2",
        });
        expect(snapshotAgain.committed).toBe(false);
        expect(snapshotAgain.changedFiles).toBe(2);
        expect(snapshotAgain.headSha).toBe(snapshot.headSha);

        const mismatchedPush = await captureRejection(
          host.request("git.push", {
            worktreePath: builderWorktree,
            branch: "crispy/item-1",
            headSha: fixture.baseSha,
          }),
        );
        expect(mismatchedPush.message).toMatch(/does not match/);

        const pushed = await host.request<GitPushResult>("git.push", {
          worktreePath: builderWorktree,
          branch: "crispy/item-1",
          headSha: snapshot.headSha,
        });
        expect(pushed).toEqual({ pushed: true, headSha: snapshot.headSha });
        expect(runGitSync(["--git-dir", fixture.bare, "rev-parse", "refs/heads/crispy/item-1"])).toBe(
          snapshot.headSha,
        );

        const other = join(base, "other");
        runGitSync(["clone", fixture.bare, other], base);
        runGitSync(["config", "user.name", "Other"], other);
        runGitSync(["config", "user.email", "other@example.com"], other);
        runGitSync(["checkout", "-b", "crispy/item-1", "origin/crispy/item-1"], other);
        writeFileSync(join(other, "remote-change.txt"), "remote\n");
        runGitSync(["add", "-A"], other);
        runGitSync(["commit", "-m", "remote change"], other);
        runGitSync(["push", "origin", "crispy/item-1"], other);
        const remoteDivergedSha = runGitSync(["--git-dir", fixture.bare, "rev-parse", "refs/heads/crispy/item-1"]);
        expect(remoteDivergedSha).not.toBe(snapshot.headSha);

        writeFileSync(join(builderWorktree, "local-change.txt"), "local\n");
        const snapshot2 = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: builderWorktree,
          baseBranch: "main",
          commitMessage: "crispy: local change",
        });
        expect(snapshot2.committed).toBe(true);

        const rejectedPush = await captureRejection(
          host.request("git.push", {
            worktreePath: builderWorktree,
            branch: "crispy/item-1",
            headSha: snapshot2.headSha,
          }),
        );
        expect(rejectedPush.message).toMatch(/reject|non-fast-forward|fetch first/i);
        expect(runGitSync(["--git-dir", fixture.bare, "rev-parse", "refs/heads/crispy/item-1"])).toBe(
          remoteDivergedSha,
        );

        const reviewWorktree = join(base, "review-1");
        const detached = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: reviewWorktree,
          mode: "detached",
          commit: snapshot2.headSha,
        });
        expect(detached.headSha).toBe(snapshot2.headSha);
        expect(detached.branch).toBe("HEAD");
        expect(existsSync(join(reviewWorktree, "local-change.txt"))).toBe(true);
        expect(
          await host.request<WorktreeEnsureResult>("worktree.ensure", {
            repoPath: fixture.repo,
            worktreePath: reviewWorktree,
            mode: "detached",
            commit: snapshot2.headSha,
          }),
        ).toEqual(detached);

        runGitSync(["branch", "existing-b", "main"], fixture.repo);
        const existingWorktree = join(base, "wt-existing");
        const existing = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: existingWorktree,
          mode: "existing",
          branch: "existing-b",
        });
        expect(existing.branch).toBe("existing-b");
        expect(existing.headSha).toBe(fixture.baseSha);
        expect(
          await host.request<WorktreeEnsureResult>("worktree.ensure", {
            repoPath: fixture.repo,
            worktreePath: existingWorktree,
            mode: "existing",
            branch: "existing-b",
          }),
        ).toEqual(existing);

        for (const worktreePath of [builderWorktree, reviewWorktree, existingWorktree]) {
          const removed = await host.request<WorktreeRemoveResult>("worktree.remove", {
            repoPath: fixture.repo,
            worktreePath,
            force: true,
          });
          expect(removed).toEqual({ removed: true });
          expect(existsSync(worktreePath)).toBe(false);
        }
        expect(
          await host.request<WorktreeRemoveResult>("worktree.remove", {
            repoPath: fixture.repo,
            worktreePath: join(base, "never-existed"),
            force: true,
          }),
        ).toEqual({ removed: true });
        const staleDir = join(base, "stale-non-worktree");
        mkdirSync(join(staleDir, "nested"), { recursive: true });
        writeFileSync(join(staleDir, "nested", "leftover.txt"), "stale\n");
        expect(
          await host.request<WorktreeRemoveResult>("worktree.remove", {
            repoPath: fixture.repo,
            worktreePath: staleDir,
            force: true,
          }),
        ).toEqual({ removed: true });
        expect(existsSync(staleDir)).toBe(false);
        const worktreeList = runGitSync(["worktree", "list", "--porcelain"], fixture.repo);
        expect(worktreeList).not.toContain(builderWorktree);
        expect(worktreeList).not.toContain(reviewWorktree);
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "git.mergeBase ensures the worktree, fetches origin/<baseBranch>, merges cleanly, and keeps MERGE_HEAD active on conflicts",
    async () => {
      const base = makeTempBase("crispy-merge-base-");
      const fixture = createGitFixture(base);
      const host = new RunnerHost();
      try {
        await host.start();
        const worktree = join(base, "wt-merge");
        const branch = "crispy/item-merge";

        const upToDate = await host.request<GitMergeBaseResult>("git.mergeBase", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          branch,
          baseBranch: "main",
        });
        expect(upToDate).toEqual({
          status: "up_to_date",
          headSha: fixture.baseSha,
          conflictedFiles: [],
        });
        expect(runGitSync(["branch", "--show-current"], worktree)).toBe(branch);
        expect(runGitSync(["rev-parse", "HEAD"], worktree)).toBe(fixture.baseSha);

        writeFileSync(join(worktree, "local.txt"), "local\n");
        runGitSync(["add", "-A"], worktree);
        runGitSync(["commit", "-m", "local work"], worktree);
        const localSha = runGitSync(["rev-parse", "HEAD"], worktree);

        const upstream = join(base, "upstream");
        runGitSync(["clone", "-b", "main", fixture.bare, upstream], base);
        runGitSync(["config", "user.name", "Upstream"], upstream);
        runGitSync(["config", "user.email", "upstream@example.com"], upstream);
        writeFileSync(join(upstream, "upstream.txt"), "upstream\n");
        runGitSync(["add", "-A"], upstream);
        runGitSync(["commit", "-m", "upstream change"], upstream);
        runGitSync(["push", "origin", "main"], upstream);
        const upstreamSha = runGitSync(["rev-parse", "HEAD"], upstream);

        const merged = await host.request<GitMergeBaseResult>("git.mergeBase", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          branch,
          baseBranch: "main",
        });
        expect(merged.status).toBe("merged");
        expect(merged.headSha).not.toBe(localSha);
        expect(merged.conflictedFiles).toEqual([]);
        expect(existsSync(join(worktree, "upstream.txt"))).toBe(true);
        runGitSync(["merge-base", "--is-ancestor", upstreamSha, merged.headSha], worktree);
        runGitSync(["merge-base", "--is-ancestor", localSha, merged.headSha], worktree);
        expect(runGitSync(["branch", "--show-current"], worktree)).toBe(branch);

        writeFileSync(join(upstream, "upstream.txt"), "upstream conflicting\n");
        runGitSync(["add", "-A"], upstream);
        runGitSync(["commit", "-m", "upstream conflict"], upstream);
        runGitSync(["push", "origin", "main"], upstream);
        writeFileSync(join(worktree, "upstream.txt"), "local conflicting\n");
        runGitSync(["add", "-A"], worktree);
        runGitSync(["commit", "-m", "local conflict"], worktree);
        const beforeConflictHead = runGitSync(["rev-parse", "HEAD"], worktree);

        const conflict = await host.request<GitMergeBaseResult>("git.mergeBase", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          branch,
          baseBranch: "main",
        });
        expect(conflict).toEqual({
          status: "conflict",
          headSha: beforeConflictHead,
          conflictedFiles: ["upstream.txt"],
        });
        expect(runGitSync(["rev-parse", "HEAD"], worktree)).toBe(beforeConflictHead);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktree)).toBe(0);
        expect(runGitSync(["status", "--porcelain"], worktree)).toContain("UU upstream.txt");
        expect(readFileSync(join(worktree, "upstream.txt"), "utf8")).toContain("<<<<<<<");

        const conflictAgain = await host.request<GitMergeBaseResult>("git.mergeBase", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          branch,
          baseBranch: "main",
        });
        expect(conflictAgain).toEqual({
          status: "conflict",
          headSha: beforeConflictHead,
          conflictedFiles: ["upstream.txt"],
        });
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktree)).toBe(0);
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "git.snapshot rejects unresolved_conflicts (unstaged and staged), then commits resolved conflicts as a 2-parent merge pushed without force",
    async () => {
      const base = makeTempBase("crispy-snapshot-conflict-");
      const fixture = createGitFixture(base);
      const host = new RunnerHost();
      try {
        await host.start();

        const unstagedWorktree = join(base, "wt-unstaged");
        const unstagedBranch = "crispy/item-unstaged";
        const unstaged = await prepareConflict(base, fixture, host, unstagedWorktree, unstagedBranch);
        const unstagedError = await captureRejection(
          host.request("git.snapshot", {
            worktreePath: unstagedWorktree,
            baseBranch: "main",
            commitMessage: "merge main",
          }),
        );
        expect(unstagedError.message).toContain("unresolved_conflicts");
        expect(unstagedError.message).toContain("shared.txt");
        expect(runGitSync(["rev-parse", "HEAD"], unstagedWorktree)).toBe(unstaged.beforeHead);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], unstagedWorktree)).toBe(0);

        runGitSync(["add", "shared.txt"], unstagedWorktree);
        const stagedError = await captureRejection(
          host.request("git.snapshot", {
            worktreePath: unstagedWorktree,
            baseBranch: "main",
            commitMessage: "merge main",
          }),
        );
        expect(stagedError.message).toContain("unresolved_conflicts");
        expect(stagedError.message).toContain("shared.txt");
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], unstagedWorktree)).toBe(0);

        const customWorktree = join(base, "wt-custom");
        const customBranch = "crispy/item-custom";
        const custom = await prepareConflict(base, fixture, host, customWorktree, customBranch);
        writeFileSync(join(customWorktree, "shared.txt"), "custom resolved\n");
        expect(runGitSync(["diff", "--name-only", "--diff-filter=U"], customWorktree)).toBe("shared.txt");
        const snapshot = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: customWorktree,
          baseBranch: "main",
          commitMessage: "merge main",
        });
        expect(snapshot.committed).toBe(true);
        expect(snapshot.headSha).not.toBe(custom.beforeHead);
        expect(snapshot.headSha).not.toBe(custom.upstreamSha);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], customWorktree)).not.toBe(0);
        const parents = runGitSync(
          ["rev-list", "--parents", "-n", "1", snapshot.headSha],
          customWorktree,
        ).split(" ");
        expect(parents).toHaveLength(3);
        expect(parents[1]).toBe(custom.beforeHead);
        expect(parents[2]).toBe(custom.upstreamSha);
        runGitSync(["merge-base", "--is-ancestor", "origin/main", snapshot.headSha], customWorktree);
        expect(runGitSync(["show", `${snapshot.headSha}:shared.txt`], customWorktree)).toBe("custom resolved");
        expect(runGitSync(["status", "--porcelain"], customWorktree)).toBe("");

        expect(runGitSync(["rev-parse", `refs/heads/${customBranch}`], fixture.bare)).toBe(custom.beforeHead);
        const pushed = await host.request<GitPushResult>("git.push", {
          worktreePath: customWorktree,
          branch: customBranch,
          headSha: snapshot.headSha,
        });
        expect(pushed).toEqual({ pushed: true, headSha: snapshot.headSha });
        expect(runGitSync(["rev-parse", `refs/heads/${customBranch}`], fixture.bare)).toBe(snapshot.headSha);
        runGitSync(["merge-base", "--is-ancestor", custom.beforeHead, snapshot.headSha], fixture.bare);
        expect(runGitSync(["show", `${snapshot.headSha}:shared.txt`], fixture.bare)).toBe("custom resolved");

        const oursWorktree = join(base, "wt-ours");
        const oursBranch = "crispy/item-ours";
        const ours = await prepareConflict(base, fixture, host, oursWorktree, oursBranch);
        runGitSync(["checkout", "--ours", "shared.txt"], oursWorktree);
        expect(readFileSync(join(oursWorktree, "shared.txt"), "utf8")).toBe("local version\n");
        expect(runGitSync(["diff", "--name-only", "--diff-filter=U"], oursWorktree)).toBe("shared.txt");
        const oursSnapshot = await host.request<GitSnapshotResult>("git.snapshot", {
          worktreePath: oursWorktree,
          baseBranch: "main",
          commitMessage: "merge main ours",
        });
        expect(oursSnapshot.committed).toBe(true);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], oursWorktree)).not.toBe(0);
        const oursParents = runGitSync(
          ["rev-list", "--parents", "-n", "1", oursSnapshot.headSha],
          oursWorktree,
        ).split(" ");
        expect(oursParents).toHaveLength(3);
        expect(oursParents[1]).toBe(ours.beforeHead);
        expect(oursParents[2]).toBe(ours.upstreamSha);
        expect(runGitSync(["show", `${oursSnapshot.headSha}:shared.txt`], oursWorktree)).toBe("local version");
        runGitSync(["merge-base", "--is-ancestor", "origin/main", oursSnapshot.headSha], oursWorktree);
        expect(runGitSync(["status", "--porcelain"], oursWorktree)).toBe("");
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "worktree.ensure preserves active MERGE_HEAD and worktree.remove --force cleans a conflicted worktree without deleting its branch",
    async () => {
      const base = makeTempBase("crispy-worktree-conflict-");
      const fixture = createGitFixture(base);
      const host = new RunnerHost();
      try {
        await host.start();
        const worktree = join(base, "wt-remove-conflict");
        const branch = "crispy/item-remove-conflict";
        const { beforeHead } = await prepareConflict(base, fixture, host, worktree, branch);

        const ensured = await host.request<WorktreeEnsureResult>("worktree.ensure", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          mode: "new",
          branch,
          baseRef: "origin/main",
          fetch: true,
        });
        expect(ensured.headSha).toBe(beforeHead);
        expect(ensured.branch).toBe(branch);
        expect(gitExitCode(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktree)).toBe(0);
        expect(readFileSync(join(worktree, "shared.txt"), "utf8")).toContain("<<<<<<<");

        const removed = await host.request<WorktreeRemoveResult>("worktree.remove", {
          repoPath: fixture.repo,
          worktreePath: worktree,
          force: true,
        });
        expect(removed).toEqual({ removed: true });
        expect(existsSync(worktree)).toBe(false);
        const worktreeCount = runGitSync(["worktree", "list", "--porcelain"], fixture.repo)
          .split(/\r?\n/)
          .filter((line) => line.startsWith("worktree ")).length;
        expect(worktreeCount).toBe(1);
        expect(runGitSync(["rev-parse", `refs/heads/${branch}`], fixture.repo)).toBe(beforeHead);
        expect(runGitSync(["rev-parse", `refs/heads/${branch}`], fixture.bare)).toBe(beforeHead);
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );
});

describe("runner session host over JSON-RPC", () => {
  test(
    "session.start applies model then thinking, clamps levels, warns on skips/errors, and rejects unknown models",
    async () => {
      const base = makeTempBase("crispy-runner-config-");
      const fakeAcp = writeFakeAcpForRunner(base);
      const acpLog = join(base, "acp.log");
      const host = new RunnerHost({
        env: { CRISPY_ANTIGRAVITY_BIN: fakeAcp, FAKE_ACP_LOG: acpLog },
      });
      try {
        await host.start();
        const cwd = join(base, "work");
        mkdirSync(cwd, { recursive: true });

        const started = await host.request<{
          acpSessionId: string;
          appliedConfig?: {
            model?: { requested: string; applied: string | null };
            thinking?: { requested: string; applied: string | null };
            warnings: string[];
          };
        }>(
          "session.start",
          {
            sessionId: "cfg-1",
            provider: "antigravity",
            cwd,
            mcpServers: [],
            model: "Model Beta",
            thinking: "xhigh",
          },
          15_000,
        );
        expect(started.acpSessionId).toBe("acp-session-1");
        expect(started.appliedConfig?.model).toEqual({ requested: "Model Beta", applied: "model-beta" });
        expect(started.appliedConfig?.thinking).toEqual({ requested: "xhigh", applied: "medium" });
        expect(started.appliedConfig?.warnings).toEqual([
          'Thinking level "xhigh" is not available; using "medium" instead',
        ]);
        const configCalls = readAcpLog(acpLog)
          .map((entry) => entry.received as { method?: string; params?: Record<string, unknown> } | undefined)
          .filter((received) => received?.method === "session/set_config_option")
          .map((received) => received?.params);
        expect(configCalls).toEqual([
          { sessionId: "acp-session-1", configId: "model", value: "model-beta" },
          { sessionId: "acp-session-1", configId: "thinking", value: "medium" },
        ]);
        await host.request("session.stop", { sessionId: "cfg-1" });

        const startedAuto = await host.request<{
          appliedConfig?: { thinking?: { requested: string; applied: string | null }; warnings: string[] };
        }>(
          "session.start",
          {
            sessionId: "cfg-auto",
            provider: "antigravity",
            cwd,
            mcpServers: [],
            thinking: "auto",
          },
          15_000,
        );
        expect(startedAuto.appliedConfig?.thinking).toEqual({ requested: "auto", applied: "medium" });
        expect(startedAuto.appliedConfig?.warnings).toEqual([
          'Thinking level "auto" is not supported; keeping current level "medium"',
        ]);
        await host.request("session.stop", { sessionId: "cfg-auto" });

        const noThinkingCwd = join(base, "no-thinking");
        mkdirSync(noThinkingCwd, { recursive: true });
        const startedNoThinking = await host.request<{
          appliedConfig?: { thinking?: { requested: string; applied: string | null }; warnings: string[] };
        }>(
          "session.start",
          {
            sessionId: "cfg-no-thinking",
            provider: "antigravity",
            cwd: noThinkingCwd,
            mcpServers: [],
            thinking: "high",
          },
          15_000,
        );
        expect(startedNoThinking.appliedConfig?.thinking).toEqual({ requested: "high", applied: null });
        expect(startedNoThinking.appliedConfig?.warnings).toEqual([
          'Thinking level "high" was skipped because the provider exposes no thinking setting',
        ]);
        await host.request("session.stop", { sessionId: "cfg-no-thinking" });

        const thinkingFailCwd = join(base, "thinking-fail");
        mkdirSync(thinkingFailCwd, { recursive: true });
        const startedThinkingFail = await host.request<{
          appliedConfig?: { thinking?: { requested: string; applied: string | null }; warnings: string[] };
        }>(
          "session.start",
          {
            sessionId: "cfg-thinking-fail",
            provider: "antigravity",
            cwd: thinkingFailCwd,
            mcpServers: [],
            thinking: "high",
          },
          15_000,
        );
        expect(startedThinkingFail.appliedConfig?.thinking).toEqual({ requested: "high", applied: "medium" });
        expect(startedThinkingFail.appliedConfig?.warnings[0]).toContain(
          'Could not set thinking level "high"',
        );
        expect(startedThinkingFail.appliedConfig?.warnings[0]).toContain("thinking rejected");
        await host.request("session.stop", { sessionId: "cfg-thinking-fail" });

        const missing = await captureRejection(
          host.request(
            "session.start",
            {
              sessionId: "cfg-missing",
              provider: "antigravity",
              cwd,
              mcpServers: [],
              model: "missing-model",
            },
            15_000,
          ),
        );
        expect(missing.message).toContain('Model "missing-model" is not available');
        expect(missing.message).toContain("model-alpha");
        expect(missing.message).toContain("... (+2 more; run `crispy models`)");
        expect(missing.message).not.toContain("model-extra-5");
        expect(missing.message.length).toBeLessThan(300);
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "session.start/prompt/cancel/stop emits updates, states, turnEnd, permission events, and auth/MCP errors",
    async () => {
      const base = makeTempBase("crispy-runner-session-");
      const fakeAcp = writeFakeAcpForRunner(base);
      const acpLog = join(base, "acp.log");
      const notifications: JsonRpcNotification[] = [];
      const host = new RunnerHost({
        env: { CRISPY_ANTIGRAVITY_BIN: fakeAcp, FAKE_ACP_LOG: acpLog },
        onNotification: (notification) => {
          notifications.push(notification);
        },
      });
      try {
        await host.start();
        expect(host.getProviderDetails().find((provider) => provider.id === "antigravity")?.installed).toBe(true);

        const cwd = join(base, "work");
        mkdirSync(cwd, { recursive: true });
        const mcpServers = [
          {
            type: "http",
            name: "crispy",
            url: "http://127.0.0.1:4317/mcp",
            headers: [{ name: "Authorization", value: "Bearer secret-session-token" }],
          },
        ];

        const started = await host.request<{ acpSessionId: string }>(
          "session.start",
          { sessionId: "sess-1", provider: "antigravity", cwd, mcpServers },
          15_000,
        );
        expect(started.acpSessionId).toBe("acp-session-1");
        await waitFor(() =>
          notifications.some(
            (notification) =>
              notification.method === "session.state" &&
              (notification.params as { sessionId?: string; status?: string }).sessionId === "sess-1" &&
              (notification.params as { status?: string }).status === "idle",
          ),
        );

        const newSessionEntry = readAcpLog(acpLog).find((entry) => {
          const received = entry.received as Record<string, unknown> | undefined;
          return received?.method === "session/new";
        });
        expect((newSessionEntry?.received as { params?: { mcpServers?: unknown } } | undefined)?.params?.mcpServers).toEqual(
          mcpServers,
        );

        const accepted = await host.request<{ accepted: boolean }>("session.prompt", {
          sessionId: "sess-1",
          text: "hello",
        });
        expect(accepted.accepted).toBe(true);
        await waitFor(() =>
          notifications.some(
            (notification) =>
              notification.method === "session.turnEnd" &&
              (notification.params as { sessionId?: string; stopReason?: string }).sessionId === "sess-1" &&
              (notification.params as { stopReason?: string }).stopReason === "end_turn",
          ),
        );

        const updates = notifications
          .filter((notification) => notification.method === "session.update")
          .map((notification) => (notification.params as { update: Record<string, unknown> }).update);
        expect(updates.map((update) => update.type)).toContain("agent_message_chunk");
        const permissionUpdate = updates.find((update) => update.type === "permission_request");
        expect(permissionUpdate?.selectedOptionId).toBe("allow-1");
        expect(permissionUpdate?.outcome).toBe("selected");

        const log = readAcpLog(acpLog);
        const permissionResponse = log.find((entry) => {
          const received = entry.received as Record<string, unknown> | undefined;
          const result = received?.result as { outcome?: { optionId?: string } } | undefined;
          return received?.method === undefined && result?.outcome?.optionId === "allow-1";
        });
        expect(permissionResponse).toBeDefined();
        const promptRequest = log.find((entry) => {
          const received = entry.received as Record<string, unknown> | undefined;
          return received?.method === "session/prompt";
        });
        expect(
          (promptRequest?.received as { params?: { prompt?: Array<{ text?: string }> } } | undefined)?.params?.prompt?.[0]
            ?.text,
        ).toBe("hello");

        const cancelTurn = await host.request<{ accepted: boolean }>("session.prompt", {
          sessionId: "sess-1",
          text: "cancel-me",
        });
        expect(cancelTurn.accepted).toBe(true);
        await waitFor(() => {
          const entries = readAcpLog(acpLog);
          const cancelPromptSeen = entries.some((entry) => {
            const received = entry.received as Record<string, unknown> | undefined;
            const params = received?.params as { prompt?: Array<{ text?: string }> } | undefined;
            return received?.method === "session/prompt" && params?.prompt?.[0]?.text === "cancel-me";
          });
          const permissionResponses = entries.filter((entry) => {
            const received = entry.received as Record<string, unknown> | undefined;
            const result = received?.result as { outcome?: unknown } | undefined;
            return received?.method === undefined && result?.outcome !== undefined;
          });
          return cancelPromptSeen && permissionResponses.length >= 2;
        });
        expect(await host.request("session.cancel", { sessionId: "sess-1" })).toEqual({ ok: true });
        await waitFor(() =>
          notifications.some(
            (notification) =>
              notification.method === "session.turnEnd" &&
              (notification.params as { sessionId?: string; stopReason?: string }).sessionId === "sess-1" &&
              (notification.params as { stopReason?: string }).stopReason === "cancelled",
          ),
        );

        expect(await host.request("session.stop", { sessionId: "sess-1" })).toEqual({ ok: true });
        await waitFor(() =>
          notifications.some(
            (notification) =>
              notification.method === "session.state" &&
              (notification.params as { sessionId?: string; status?: string }).sessionId === "sess-1" &&
              (notification.params as { status?: string }).status === "closed",
          ),
        );
        const promptAfterStop = await captureRejection(
          host.request("session.prompt", { sessionId: "sess-1", text: "after stop" }),
        );
        expect(promptAfterStop.message).toMatch(/Unknown session/);

        const authCwd = join(base, "auth-fail");
        mkdirSync(authCwd, { recursive: true });
        const authFailure = await captureRejection(
          host.request("session.start", {
            sessionId: "sess-auth",
            provider: "antigravity",
            cwd: authCwd,
            mcpServers: [],
          }),
        );
        expect(authFailure.message).toMatch(/not logged in/);
        expect(authFailure.message).toContain("Antigravity");
        expect(authFailure.message.toLowerCase()).toContain("login");
        await waitFor(() =>
          notifications.some(
            (notification) =>
              notification.method === "session.state" &&
              (notification.params as { sessionId?: string; status?: string }).sessionId === "sess-auth" &&
              (notification.params as { status?: string }).status === "failed",
          ),
        );

        const rejectMcpCwd = join(base, "reject-mcp");
        mkdirSync(rejectMcpCwd, { recursive: true });
        const startedWithFallback = await host.request<{ acpSessionId: string }>(
          "session.start",
          {
            sessionId: "sess-mcp",
            provider: "antigravity",
            cwd: rejectMcpCwd,
            mcpServers,
          },
          15_000,
        );
        expect(startedWithFallback.acpSessionId).toBe("acp-mcp");
        const sessionNewRequests = readAcpLog(acpLog).filter((entry) => {
          const received = entry.received as Record<string, unknown> | undefined;
          const params = received?.params as { cwd?: string } | undefined;
          return received?.method === "session/new" && params?.cwd === rejectMcpCwd;
        });
        expect(sessionNewRequests.length).toBeGreaterThanOrEqual(2);
        const firstMcp = (
          sessionNewRequests[0]?.received as { params?: { mcpServers?: Array<{ type?: string }> } } | undefined
        )?.params?.mcpServers;
        expect(firstMcp?.[0]?.type).toBe("http");
        const secondMcp = (
          sessionNewRequests[1]?.received as {
            params?: { mcpServers?: Array<{ type?: string; command?: string; args?: string[]; env?: unknown[] }> };
          }
        )?.params?.mcpServers;
        expect(secondMcp?.[0]?.type).toBe("stdio");
        expect(secondMcp?.[0]?.command).toBe(process.execPath);
        expect(secondMcp?.[0]?.args?.some((arg) => arg.includes("mcp-http-bridge.ts"))).toBe(true);
        expect(JSON.stringify(secondMcp?.[0]?.env)).toContain("Bearer secret-session-token");
        await host.request("session.stop", { sessionId: "sess-mcp" });
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
    },
    60_000,
  );
});
