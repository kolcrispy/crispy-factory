import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseItemDto,
  parseItemEvents,
  parseItemList,
  type ItemDto,
  type ServerFile,
} from "@crispy-factory/contracts";
import { ghIssueRemoveLabel } from "../src/github/gh";
import {
  cleanupPath,
  getFreePort,
  initGitRepo,
  makeTempBase,
  runCli,
  shutdownServer,
  spawnServe,
  waitForServerFile,
  writeFakeGh,
} from "./test-helpers";

function runGit(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function writeSyncFakeAcp(directory: string): string {
  const path = join(directory, "fake-sync-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const record = (value) => { if (logPath) appendFileSync(logPath, JSON.stringify(value) + "\\n"); };
const writer = Bun.stdout.writer();
const send = async (message) => { writer.write(JSON.stringify(message) + "\\n"); await writer.flush(); };

let mcpServer = null;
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
      if (message.method === "initialize") {
        await send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (message.method === "session/new") {
        mcpServer = (message.params.mcpServers ?? []).find((server) => server.name === "crispy-factory") ?? null;
        await send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-sync" } });
      } else if (message.method === "session/prompt") {
        const promptText = message.params.prompt?.[0]?.text ?? "";
        record({ prompt: promptText });
        const headers = { "content-type": "application/json" };
        if (mcpServer) {
          for (const header of mcpServer.headers ?? []) headers[header.name.toLowerCase()] = header.value;
        }
        if (mcpServer) {
          if (promptText.includes("You are an independent reviewer for Crispy Factory.")) {
            const match = /[0-9a-f]{40}/.exec(promptText);
            const headSha = match ? match[0] : "";
            await fetch(mcpServer.url, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: "crispy_submit_review",
                  arguments: { verdict: "pass", headSha, summary: "Looks good to ship" },
                },
              }),
            });
          } else if (promptText.includes("crispy_report_reproduction")) {
            await fetch(mcpServer.url, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: "crispy_report_reproduction",
                  arguments: { reproduced: false, summary: "Cannot reproduce" },
                },
              }),
            });
          } else {
            writeFileSync("changed-by-builder.txt", "created by fake builder\\n");
            await fetch(mcpServer.url, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "crispy_finish", arguments: { outcome: "done", summary: "Updated docs" } },
              }),
            });
          }
        }
        await send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      } else if (message.method === "shutdown") {
        await send({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
        continue;
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

interface IssueFixture {
  number: number;
  repo: string;
  title: string;
  body: string;
  state: string;
  author: string;
  labels: string[];
}

function readIssues(path: string): IssueFixture[] {
  return JSON.parse(readFileSync(path, "utf8")) as IssueFixture[];
}

function writeIssues(path: string, issues: IssueFixture[]): void {
  writeFileSync(path, JSON.stringify(issues, null, 2));
}

function authHeaders(info: ServerFile): Record<string, string> {
  return { authorization: `Bearer ${info.token}`, "content-type": "application/json" };
}

async function apiGet(info: ServerFile, path: string): Promise<unknown> {
  const response = await fetch(new URL(path, info.url), {
    headers: { authorization: `Bearer ${info.token}` },
  });
  if (!response.ok) throw new Error(`GET ${path} failed: ${response.status}`);
  return response.json();
}

async function tickProject(info: ServerFile, slug: string): Promise<void> {
  const response = await fetch(`${info.url}/api/tick`, {
    method: "POST",
    headers: authHeaders(info),
    body: JSON.stringify({ project: slug }),
  });
  expect(response.status).toBe(200);
}

async function listProjectItems(info: ServerFile, slug: string): Promise<ItemDto[]> {
  return parseItemList(await apiGet(info, `/api/items?project=${slug}&limit=100`));
}

async function waitForItems(
  info: ServerFile,
  slug: string,
  predicate: (items: ItemDto[]) => boolean,
  timeoutMs = 60_000,
): Promise<ItemDto[]> {
  const deadline = Date.now() + timeoutMs;
  let last: ItemDto[] = [];
  while (Date.now() < deadline) {
    await tickProject(info, slug);
    last = await listProjectItems(info, slug);
    if (predicate(last)) return last;
    // Real server + ACP subprocesses across processes require polling with real time.
    await Bun.sleep(120);
  }
  throw new Error(`Timed out waiting for items; last: ${JSON.stringify(last)}`);
}

function itemByIssue(items: ItemDto[], issueNumber: number): ItemDto | undefined {
  return items.find((item) => item.issueNumber === issueNumber);
}

describe("GitHub issue PR sync and label cleanup", () => {
  test("ghIssueRemoveLabel removes labels idempotently and rejects unknown issues", async () => {
    const base = makeTempBase("crispy-gh-label-remove-");
    const fakeGh = writeFakeGh(base);
    const issuesFile = join(base, "issues.json");
    writeIssues(issuesFile, [
      {
        number: 7,
        repo: "acme/repo",
        title: "Title",
        body: "Body",
        state: "OPEN",
        author: "alice",
        labels: ["factory", "factory:bug"],
      },
    ]);
    const previousGh = process.env.CRISPY_GH_BIN;
    const previousIssues = process.env.FAKE_GH_ISSUES_FILE;
    process.env.CRISPY_GH_BIN = fakeGh;
    process.env.FAKE_GH_ISSUES_FILE = issuesFile;
    try {
      await ghIssueRemoveLabel("acme/repo", 7, "factory");
      expect(readIssues(issuesFile)[0]!.labels).toEqual(["factory:bug"]);
      await expect(ghIssueRemoveLabel("acme/repo", 7, "factory")).resolves.toBeUndefined();
      await expect(ghIssueRemoveLabel("acme/repo", 999, "factory")).rejects.toThrow();
    } finally {
      if (previousGh === undefined) delete process.env.CRISPY_GH_BIN;
      else process.env.CRISPY_GH_BIN = previousGh;
      if (previousIssues === undefined) delete process.env.FAKE_GH_ISSUES_FILE;
      else process.env.FAKE_GH_ISSUES_FILE = previousIssues;
      await cleanupPath(base);
    }
  });

  test(
    "polling -> builder/reviewer -> PR Closes # -> terminal label cleanup with retry -> re-trigger -> external changes",
    async () => {
      const base = makeTempBase("crispy-issue-sync-e2e-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/e2e-sync.git", "main");
      const bare = join(base, "remote.git");
      runGit(["init", "--bare", bare]);
      const fakeAcp = writeSyncFakeAcp(base);
      const acpLog = join(base, "acp.log");
      const fakeGh = writeFakeGh(base);
      const issuesFile = join(base, "issues.json");
      const failFile = join(base, "fail-mode.txt");
      const ghLog = join(base, "gh.log");
      const ghBodyLog = join(base, "gh-body.log");
      const ghState = join(base, "gh-state.json");
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_ANTIGRAVITY_BIN: fakeAcp,
        FAKE_ACP_LOG: acpLog,
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_ISSUES_FILE: issuesFile,
        FAKE_GH_FAIL_MODE_FILE: failFile,
        FAKE_GH_LOGIN: "sync-bot",
        FAKE_GH_LOG: ghLog,
        FAKE_GH_BODY_LOG: ghBodyLog,
        FAKE_GH_PR_STATE_FILE: ghState,
      });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        expect(
          (await runCli(home, ["project", "add", "--local", repo, "--slug", "e2e-sync", "--json"])).exitCode,
        ).toBe(0);
        runGit(["remote", "set-url", "origin", bare], repo);
        runGit(["push", "-u", "origin", "main"], repo);
        expect(
          (
            await runCli(home, [
              "project",
              "set",
              "e2e-sync",
              "autoMerge=true",
              "issuePollIntervalSeconds=60",
              'trustedAuthors=["sync-bot"]',
              "--json",
            ])
          ).exitCode,
        ).toBe(0);

        const initialIssues: IssueFixture[] = [
          {
            number: 601,
            repo: "acme/e2e-sync",
            title: "Update README",
            body: `Document setup at ${base}\\secret and token=ghp_syncsecret123`,
            state: "OPEN",
            author: "sync-bot",
            labels: ["factory", "factory:docs"],
          },
          {
            number: 602,
            repo: "acme/e2e-sync",
            title: "Crash on start",
            body: "Bug details",
            state: "OPEN",
            author: "sync-bot",
            labels: ["factory:bug"],
          },
        ];
        writeIssues(issuesFile, initialIssues);

        let items = await waitForItems(
          info,
          "e2e-sync",
          (current) =>
            current.some((item) => item.issueNumber === 601 && item.prNumber !== null) &&
            current.some(
              (item) =>
                item.issueNumber === 602 &&
                item.stage === "rejected" &&
                item.issueLabelCleanupStatus === "cleaned",
            ),
        );
        let item601 = itemByIssue(items, 601)!;
        const item602 = itemByIssue(items, 602)!;
        expect(item601.source).toBe("github_issue");
        expect(item601.stage === "reviewing" || item601.stage === "ready").toBe(true);
        expect(item601.issueUrl).toBe("https://github.com/acme/e2e-sync/issues/601");
        expect(item601.issueTriggerLabels).toEqual(["factory", "factory:docs"]);
        expect(item601.issueLabelCleanupStatus).toBe("pending");
        expect(item602.reasonCode).toBe("not_reproduced");

        const bodyEntries = readFileSync(ghBodyLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { body: string });
        expect(bodyEntries).toHaveLength(1);
        const prBody = bodyEntries[0]!.body;
        expect(prBody).toContain("Closes #601");
        expect(prBody).not.toContain("## Request");
        expect(prBody).not.toContain("Document setup");
        expect(prBody.trimEnd().endsWith("Closes #601")).toBe(true);
        expect(prBody).toContain("## Review");
        expect(prBody).not.toContain("ghp_syncsecret123");
        expect(prBody).not.toContain(base);
        expect(prBody).not.toContain("## Evidence");
        expect(prBody).not.toContain("## Test results");

        // Non-terminal item keeps its trigger labels attached on GitHub.
        expect(readIssues(issuesFile).find((issue) => issue.number === 601)!.labels).toEqual([
          "factory",
          "factory:docs",
        ]);
        expect(readIssues(issuesFile).find((issue) => issue.number === 602)!.labels).toEqual([]);
        const events602 = parseItemEvents(
          await apiGet(info, `/api/items/${item602.id}/events`),
        );
        expect(events602.map((event) => event.type)).toContain("rejected");
        expect(events602.map((event) => event.type)).toContain("issue_labels_cleaned");

        const prState = JSON.parse(readFileSync(ghState, "utf8")) as {
          prs: Array<Record<string, unknown>>;
        };
        const pr = prState.prs.find((entry) => entry.url === item601.prUrl)!;
        pr.headRefOid = item601.headSha;
        pr.statusCheckRollup = [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];
        pr.files = [{ path: "changed-by-builder.txt" }];
        pr.mergeable = "MERGEABLE";
        pr.mergeStateStatus = "CLEAN";
        writeFileSync(ghState, JSON.stringify(prState));

        writeFileSync(failFile, "issue-edit-network");
        items = await waitForItems(
          info,
          "e2e-sync",
          (current) => itemByIssue(current, 601)?.stage === "merged",
        );
        item601 = itemByIssue(items, 601)!;
        expect(item601.issueLabelCleanupStatus).toBe("pending");
        expect(readIssues(issuesFile).find((issue) => issue.number === 601)!.labels).toEqual([
          "factory",
          "factory:docs",
        ]);
        const eventsBeforeRetry = parseItemEvents(
          await apiGet(info, `/api/items/${item601.id}/events`),
        );
        expect(eventsBeforeRetry.map((event) => event.type)).not.toContain("issue_labels_cleaned");

        // Pending cleanup blocks polling from creating a duplicate while retry is pending.
        await tickProject(info, "e2e-sync");
        items = await listProjectItems(info, "e2e-sync");
        expect(items.filter((item) => item.issueNumber === 601)).toHaveLength(1);

        // Simulate partial removal already done on GitHub; retry treats absent labels as success.
        const partiallyCleaned = readIssues(issuesFile).map((issue) =>
          issue.number === 601 ? { ...issue, labels: ["factory:docs"] } : issue,
        );
        writeIssues(issuesFile, partiallyCleaned);
        rmSync(failFile, { force: true });
        items = await waitForItems(
          info,
          "e2e-sync",
          (current) => itemByIssue(current, 601)?.issueLabelCleanupStatus === "cleaned",
        );
        item601 = itemByIssue(items, 601)!;
        expect(readIssues(issuesFile).find((issue) => issue.number === 601)!.labels).toEqual([]);
        const eventsAfterCleanup = parseItemEvents(
          await apiGet(info, `/api/items/${item601.id}/events`),
        );
        expect(eventsAfterCleanup.map((event) => event.type)).toContain("issue_labels_cleaned");

        // Re-adding the trigger label on GitHub triggers a new run.
        writeIssues(
          issuesFile,
          readIssues(issuesFile).map((issue) =>
            issue.number === 601 ? { ...issue, labels: ["factory:docs"] } : issue,
          ),
        );
        items = await waitForItems(
          info,
          "e2e-sync",
          (current) => current.filter((item) => item.issueNumber === 601).length === 2,
        );
        const retriggered = items
          .filter((item) => item.issueNumber === 601 && item.id !== item601.id)
          .at(0)!;
        expect(retriggered.source).toBe("github_issue");
        expect(retriggered.issueLabelCleanupStatus).toBe("pending");
        expect(retriggered.issueTriggerLabels).toEqual(["factory:docs"]);

        // Cancelling the re-triggered run cleans its trigger label too.
        const cancelledResult = await runCli(home, ["item", "cancel", retriggered.id, "--json"]);
        expect(cancelledResult.exitCode).toBe(0);
        expect(parseItemDto(JSON.parse(cancelledResult.stdout)).stage).toBe("cancelled");
        items = await waitForItems(
          info,
          "e2e-sync",
          (current) =>
            current.find((item) => item.id === retriggered.id)?.issueLabelCleanupStatus === "cleaned",
        );
        expect(readIssues(issuesFile).find((issue) => issue.number === 601)!.labels).toEqual([]);
        const cancelledEvents = parseItemEvents(
          await apiGet(info, `/api/items/${retriggered.id}/events`),
        );
        expect(cancelledEvents.map((event) => event.type)).toContain("issue_labels_cleaned");

        // External issue close/unlabel must not cancel an already active item.
        writeIssues(issuesFile, [
          ...readIssues(issuesFile),
          {
            number: 603,
            repo: "acme/e2e-sync",
            title: "Active item",
            body: "Details",
            state: "OPEN",
            author: "sync-bot",
            labels: ["factory:docs"],
          },
        ]);
        items = await waitForItems(
          info,
          "e2e-sync",
          (current) => current.some((item) => item.issueNumber === 603),
        );
        const item603 = itemByIssue(items, 603)!;
        writeIssues(
          issuesFile,
          readIssues(issuesFile).map((issue) =>
            issue.number === 603 ? { ...issue, state: "CLOSED", labels: [] } : issue,
          ),
        );
        await tickProject(info, "e2e-sync");
        items = await listProjectItems(info, "e2e-sync");
        const afterExternalChange = items.find((item) => item.id === item603.id);
        expect(afterExternalChange).toBeDefined();
        expect(["cancelled", "rejected"]).not.toContain(afterExternalChange!.stage);
        expect(readIssues(issuesFile).find((issue) => issue.number === 603)!.labels).toEqual([]);

        // Manual item without trigger labels must not call gh issue edit on cleanup.
        const manual = await runCli(home, [
          "item",
          "add",
          "--project",
          "e2e-sync",
          "--title",
          "Manual item",
          "--type",
          "docs",
          "--json",
        ]);
        expect(manual.exitCode).toBe(0);
        const manualItem = parseItemDto(JSON.parse(manual.stdout));
        const logBefore = existsSync(ghLog)
          ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).length
          : 0;
        expect((await runCli(home, ["item", "cancel", manualItem.id, "--json"])).exitCode).toBe(0);
        await tickProject(info, "e2e-sync");
        const newLines = existsSync(ghLog)
          ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean).slice(logBefore)
          : [];
        const newCalls = newLines.map((line) => JSON.parse(line) as string[]);
        expect(newCalls.some((args) => args[0] === "issue" && args[1] === "edit")).toBe(false);

        const allCalls = readFileSync(ghLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
        expect(
          allCalls.some(
            (args) =>
              args[0] === "issue" &&
              (args[1] === "comment" || args[1] === "close" || args[1] === "create"),
          ),
        ).toBe(false);
        expect(allCalls.some((args) => args.includes("--add-label"))).toBe(false);
        for (const args of allCalls.filter((call) => call[0] === "issue" && call[1] === "edit")) {
          expect(args).toContain("--remove-label");
        }

        const acpEntries = existsSync(acpLog)
          ? readFileSync(acpLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { prompt?: string })
          : [];
        const builderPrompt = acpEntries.find(
          (entry) =>
            typeof entry.prompt === "string" &&
            entry.prompt.includes("<request>") &&
            !entry.prompt.includes("You are an independent reviewer"),
        );
        expect(String(builderPrompt?.prompt)).toContain("GitHub issue: #601");
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    180_000,
  );
});
