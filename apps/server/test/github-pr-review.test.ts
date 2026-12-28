import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseFactorySettings,
  parseItemDto,
  parseItemEvents,
  parseItemList,
  parseProjectDto,
  type ItemDto,
  type ServerFile,
} from "@crispy-factory/contracts";
import { createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { resolveProjectSettings } from "../src/factory/settings";
import { cleanupPendingPrLabels } from "../src/operator/pr-cleanup";
import { pollProjectPrReviews } from "../src/operator/pr-polling";
import { getGlobalSettings } from "../src/db/settings";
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
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function writePrReviewFakeAcp(directory: string): string {
  const path = join(directory, "fake-pr-review-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const verdictFile = process.env.FAKE_ACP_VERDICT_FILE;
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
        await send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-pr-review" } });
      } else if (message.method === "session/prompt") {
        const promptText = message.params.prompt?.[0]?.text ?? "";
        const shaMatch = /[0-9a-f]{40}/.exec(promptText);
        const headSha = shaMatch ? shaMatch[0] : "";
        let config = { verdict: "pass", summary: "LGTM", findings: [], securityConcerns: [] };
        if (verdictFile && existsSync(verdictFile)) {
          try {
            config = { ...config, ...JSON.parse(readFileSync(verdictFile, "utf8")) };
          } catch {}
        }
        record({ prompt: promptText, headSha, verdict: config.verdict });
        if (mcpServer) {
          const headers = { "content-type": "application/json" };
          for (const header of mcpServer.headers ?? []) headers[header.name.toLowerCase()] = header.value;
          await fetch(mcpServer.url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "crispy_submit_review",
                arguments: {
                  verdict: config.verdict,
                  headSha,
                  summary: config.summary,
                  findings: config.findings ?? [],
                  securityConcerns: config.securityConcerns ?? [],
                },
              },
            }),
          });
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

interface PrFixture {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  head: string;
  base: string;
  headRefOid: string;
  title: string;
  body: string;
  author: string;
  labels: string[];
  isDraft?: boolean;
  isCrossRepository?: boolean;
  mergeable?: string;
  statusCheckRollup?: Array<Record<string, unknown>>;
  files?: Array<{ path: string }>;
  mergedAt?: string | null;
  mergeCommit?: { oid: string } | null;
  reviews?: Array<{ action: string; body: string; headRefOid: string }>;
}

function readState(stateFile: string): { nextNumber: number; prs: PrFixture[] } {
  return JSON.parse(readFileSync(stateFile, "utf8")) as { nextNumber: number; prs: PrFixture[] };
}

function writeState(stateFile: string, prs: PrFixture[], nextNumber = 100): void {
  writeFileSync(stateFile, JSON.stringify({ nextNumber, prs }, null, 2));
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

async function apiGet(info: ServerFile, path: string): Promise<unknown> {
  const response = await fetch(`${info.url}${path}`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function tickProject(info: ServerFile, slug: string): Promise<void> {
  const response = await fetch(`${info.url}/api/tick`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${info.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ project: slug }),
  });
  expect(response.status).toBe(200);
}

async function waitForItem(
  info: ServerFile,
  itemId: string,
  predicate: (item: ItemDto) => boolean,
  timeoutMs = 20_000,
): Promise<ItemDto> {
  const deadline = Date.now() + timeoutMs;
  let last: ItemDto | null = null;
  while (Date.now() < deadline) {
    last = parseItemDto(await apiGet(info, `/api/items/${itemId}`));
    if (predicate(last)) return last;
    await Bun.sleep(100);
  }
  throw new Error(
    `Timed out waiting for item ${itemId}; last stage=${last?.stage} reasonCode=${last?.reasonCode} note=${last?.note}`,
  );
}

function commitOnTempClone(bare: string, workDir: string, filename: string, content: string, ref: string): string {
  mkdirSync(workDir, { recursive: true });
  runGit(["clone", bare, workDir]);
  runGit(["config", "user.name", "External Author"], workDir);
  runGit(["config", "user.email", "author@example.com"], workDir);
  writeFileSync(join(workDir, filename), content);
  runGit(["add", "-A"], workDir);
  runGit(["commit", "-m", `update ${filename}`], workDir);
  const sha = runGit(["rev-parse", "HEAD"], workDir);
  runGit(["push", "--force", "origin", `HEAD:${ref}`], workDir);
  return sha;
}

describe("GitHub PR review intake", () => {
  test("CLI settings, validation, URL auto-detect, duplicate, fork, draft, closed, and merged guards", async () => {
    const base = makeTempBase("crispy-pr-intake-cli-");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const repo = join(base, "repo");
    initGitRepo(repo, "https://github.com/acme/pr-cli.git", "main");
    const fakeGh = writeFakeGh(base);
    const ghState = join(base, "gh-state.json");
    const sha = "1".repeat(40);
    writeState(ghState, [
      {
        number: 11,
        url: "https://github.com/acme/pr-cli/pull/11",
        state: "OPEN",
        head: "feat-open",
        base: "main",
        headRefOid: sha,
        title: "Open PR",
        body: "Body 11",
        author: "alice",
        labels: ["factory:review"],
      },
      {
        number: 12,
        url: "https://github.com/acme/pr-cli/pull/12",
        state: "OPEN",
        head: "feat-fork",
        base: "main",
        headRefOid: "2".repeat(40),
        title: "Fork PR",
        body: "Body 12",
        author: "contributor",
        labels: [],
        isCrossRepository: true,
      },
      {
        number: 13,
        url: "https://github.com/acme/pr-cli/pull/13",
        state: "OPEN",
        head: "feat-draft",
        base: "main",
        headRefOid: "3".repeat(40),
        title: "Draft PR",
        body: "Body 13",
        author: "alice",
        labels: [],
        isDraft: true,
      },
      {
        number: 14,
        url: "https://github.com/acme/pr-cli/pull/14",
        state: "CLOSED",
        head: "feat-closed",
        base: "main",
        headRefOid: "4".repeat(40),
        title: "Closed PR",
        body: "",
        author: "alice",
        labels: [],
      },
      {
        number: 15,
        url: "https://github.com/acme/pr-cli/pull/15",
        state: "MERGED",
        head: "feat-merged",
        base: "main",
        headRefOid: "5".repeat(40),
        title: "Merged PR",
        body: "",
        author: "alice",
        labels: [],
      },
    ]);

    const port = await getFreePort();
    const proc = spawnServe(home, port, {
      CRISPY_GH_BIN: fakeGh,
      FAKE_GH_PR_STATE_FILE: ghState,
      FAKE_GH_LOGIN: "bot-user",
    });
    try {
      const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
      expect((await runCli(home, ["project", "add", "--local", repo, "--slug", "pr-cli", "--json"])).exitCode).toBe(0);
      expect(
        (
          await runCli(home, [
            "project",
            "set",
            "pr-cli",
            "issueIntakeEnabled=false",
            "prReviewIntakeEnabled=false",
            "--json",
          ])
        ).exitCode,
      ).toBe(0);

      const defaults = parseFactorySettings(JSON.parse((await runCli(home, ["settings", "get", "--json"])).stdout));
      expect(defaults.prReviewIntakeEnabled).toBe(true);
      expect(defaults.prPollIntervalSeconds).toBe(60);
      expect(defaults.prReviewLabel).toBe("factory:review");
      expect(defaults.prHumanFeedbackEnabled).toBe(true);

      const feedbackOff = await runCli(home, ["settings", "set", "prHumanFeedbackEnabled=false", "--json"]);
      expect(feedbackOff.exitCode).toBe(0);
      expect(parseFactorySettings(JSON.parse(feedbackOff.stdout)).prHumanFeedbackEnabled).toBe(false);
      const feedbackReset = await runCli(home, ["settings", "unset", "prHumanFeedbackEnabled", "--json"]);
      expect(feedbackReset.exitCode).toBe(0);
      expect(parseFactorySettings(JSON.parse(feedbackReset.stdout)).prHumanFeedbackEnabled).toBe(true);

      const projectFeedbackOff = await runCli(home, [
        "project",
        "set",
        "pr-cli",
        "prHumanFeedbackEnabled=false",
        "--json",
      ]);
      expect(projectFeedbackOff.exitCode).toBe(0);
      expect(parseProjectDto(JSON.parse(projectFeedbackOff.stdout)).settings.prHumanFeedbackEnabled).toBe(false);
      expect((await runCli(home, ["project", "unset", "pr-cli", "prHumanFeedbackEnabled", "--json"])).exitCode).toBe(0);

      for (const badArgs of [
        ["item", "add", "--pr", "11", "--issue", "1"],
        ["item", "add", "--pr", "11", "--title", "conflict"],
        ["item", "add", "--pr", "11", "--type", "bug"],
        ["item", "add", "--project", "pr-cli", "--title", "ok", "--allow-fork"],
        ["item", "add", "--pr", "not-a-pr"],
        ["item", "add", "--project", "pr-cli", "--pr", "11", "--set", "prReviewLabel=x"],
      ]) {
        expect((await runCli(home, badArgs)).exitCode).toBe(2);
      }

      // Full URL auto-detects project and creates review item directly in reviewing stage.
      const added = await runCli(home, [
        "item",
        "add",
        "--pr",
        "https://github.com/acme/pr-cli/pull/11",
        "--json",
      ]);
      expect(added.exitCode).toBe(0);
      const item11 = parseItemDto(JSON.parse(added.stdout));
      expect(item11.type).toBe("review");
      expect(item11.stage).toBe("reviewing");
      expect(item11.source).toBe("cli");
      expect(item11.prNumber).toBe(11);
      expect(item11.prAuthor).toBe("alice");
      expect(item11.prTriggerLabels).toEqual(["factory:review"]);
      expect(item11.prLabelCleanupStatus).toBe("pending");
      expect(item11.headSha).toBe(sha);

      // Duplicate active PR rejected.
      const duplicate = await runCli(home, ["item", "add", "--project", "pr-cli", "--pr", "11"]);
      expect(duplicate.exitCode).not.toBe(0);
      expect(duplicate.stderr).toContain("already");

      // Repo mismatch rejected.
      const mismatch = await runCli(home, [
        "item",
        "add",
        "--project",
        "pr-cli",
        "--pr",
        "https://github.com/other/repo/pull/11",
      ]);
      expect(mismatch.exitCode).not.toBe(0);

      // Fork rejected without --allow-fork, allowed with --allow-fork.
      const forkDenied = await runCli(home, ["item", "add", "--project", "pr-cli", "--pr", "12"]);
      expect(forkDenied.exitCode).not.toBe(0);
      expect(forkDenied.stderr).toContain("fork");

      const forkAllowed = await runCli(home, [
        "item",
        "add",
        "--project",
        "pr-cli",
        "--pr",
        "12",
        "--allow-fork",
        "--json",
      ]);
      expect(forkAllowed.exitCode).toBe(0);
      expect(parseItemDto(JSON.parse(forkAllowed.stdout)).prNumber).toBe(12);

      // Manual Draft PR is allowed.
      const draftAdded = await runCli(home, ["item", "add", "--project", "pr-cli", "--pr", "13", "--json"]);
      expect(draftAdded.exitCode).toBe(0);
      expect(parseItemDto(JSON.parse(draftAdded.stdout)).prNumber).toBe(13);

      // Closed and merged PRs rejected.
      expect((await runCli(home, ["item", "add", "--project", "pr-cli", "--pr", "14"])).exitCode).not.toBe(0);
      expect((await runCli(home, ["item", "add", "--project", "pr-cli", "--pr", "15"])).exitCode).not.toBe(0);

      // Duplicate check also rejects PRs tracked by builder items.
      const builderCreated = await runCli(home, [
        "item",
        "add",
        "--project",
        "pr-cli",
        "--title",
        "Builder PR",
        "--type",
        "docs",
        "--set",
        "prHumanFeedbackEnabled=false",
        "--json",
      ]);
      expect(builderCreated.exitCode).toBe(0);
      expect(parseItemDto(JSON.parse(builderCreated.stdout)).settings.prHumanFeedbackEnabled).toBe(false);
      const list = parseItemList(await apiGet(info, "/api/items?project=pr-cli"));
      expect(list.some((item) => item.prNumber === 11)).toBe(true);
    } finally {
      await shutdownServer(proc);
      await cleanupPath(base);
    }
  }, 60_000);

  test("polling filters trustedAuthors/draft/fork/label, deduplicates, and cleans labels with retry", async () => {
    const base = makeTempBase("crispy-pr-polling-");
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const dbPath = join(home, "crispy.db");
    await runMigrations(dbPath);
    const prisma = createPrismaClient(dbPath);
    const fakeGh = writeFakeGh(base);
    const ghState = join(base, "gh-state.json");
    const failFile = join(base, "fail-mode.txt");
    const prevGh = process.env.CRISPY_GH_BIN;
    const prevState = process.env.FAKE_GH_PR_STATE_FILE;
    const prevFail = process.env.FAKE_GH_FAIL_MODE_FILE;
    const prevLogin = process.env.FAKE_GH_LOGIN;
    process.env.CRISPY_GH_BIN = fakeGh;
    process.env.FAKE_GH_PR_STATE_FILE = ghState;
    process.env.FAKE_GH_FAIL_MODE_FILE = failFile;
    process.env.FAKE_GH_LOGIN = "bot-user";

    try {
      const project = await prisma.project.create({
        data: {
          slug: "poll-proj",
          name: "poll-proj",
          kind: "local",
          repoPath: join(base, "repo"),
          remoteUrl: "https://github.com/acme/poll-proj.git",
          githubOwner: "acme",
          githubRepo: "poll-proj",
          defaultBranch: "main",
          settingsJson: JSON.stringify({ trustedAuthors: ["@alice"] }),
        },
      });
      const settings = resolveProjectSettings(await getGlobalSettings(prisma), project);

      writeState(ghState, [
        {
          number: 21,
          url: "https://github.com/acme/poll-proj/pull/21",
          state: "OPEN",
          head: "feat-alice",
          base: "main",
          headRefOid: "a".repeat(40),
          title: "Trusted author PR",
          body: "Review me",
          author: "Alice",
          labels: ["Factory:Review"],
        },
        {
          number: 22,
          url: "https://github.com/acme/poll-proj/pull/22",
          state: "OPEN",
          head: "feat-self",
          base: "main",
          headRefOid: "b".repeat(40),
          title: "Auth user PR",
          body: "Self PR",
          author: "bot-user",
          labels: ["factory:review"],
        },
        {
          number: 23,
          url: "https://github.com/acme/poll-proj/pull/23",
          state: "OPEN",
          head: "feat-untrusted",
          base: "main",
          headRefOid: "c".repeat(40),
          title: "Untrusted PR",
          body: "Skip me",
          author: "stranger",
          labels: ["factory:review"],
        },
        {
          number: 24,
          url: "https://github.com/acme/poll-proj/pull/24",
          state: "OPEN",
          head: "feat-draft",
          base: "main",
          headRefOid: "d".repeat(40),
          title: "Draft PR",
          body: "Skip draft",
          author: "alice",
          labels: ["factory:review"],
          isDraft: true,
        },
        {
          number: 25,
          url: "https://github.com/acme/poll-proj/pull/25",
          state: "OPEN",
          head: "feat-fork",
          base: "main",
          headRefOid: "e".repeat(40),
          title: "Fork PR",
          body: "Skip fork",
          author: "alice",
          labels: ["factory:review"],
          isCrossRepository: true,
        },
        {
          number: 26,
          url: "https://github.com/acme/poll-proj/pull/26",
          state: "OPEN",
          head: "feat-other-label",
          base: "main",
          headRefOid: "f".repeat(40),
          title: "Wrong label",
          body: "Skip label",
          author: "alice",
          labels: ["factory"],
        },
      ]);

      await pollProjectPrReviews(prisma, project, settings, { refreshAuthUser: true });
      await pollProjectPrReviews(prisma, project, settings); // dedup

      const items = await prisma.item.findMany({ orderBy: { prNumber: "asc" } });
      expect(items.map((item) => item.prNumber)).toEqual([21, 22]);
      expect(items[0]!.source).toBe("github_pr");
      expect(items[0]!.prTriggerLabelsJson).toBe(JSON.stringify(["Factory:Review"]));
      expect(items[0]!.prLabelCleanupStatus).toBe("pending");

      // Mark PR #21 merged; label cleanup fails transiently then succeeds on retry.
      await prisma.item.update({
        where: { id: items[0]!.id },
        data: { stage: "merged", finishedAt: new Date() },
      });
      writeFileSync(failFile, "pr-edit-network");
      await cleanupPendingPrLabels(prisma);
      expect(
        (await prisma.item.findUniqueOrThrow({ where: { id: items[0]!.id } })).prLabelCleanupStatus,
      ).toBe("pending");
      // Polling must NOT re-create PR #21 while cleanup is still pending.
      await pollProjectPrReviews(prisma, project, settings);
      expect(await prisma.item.count({ where: { prNumber: 21 } })).toBe(1);

      writeFileSync(failFile, "");
      await cleanupPendingPrLabels(prisma);
      expect(
        (await prisma.item.findUniqueOrThrow({ where: { id: items[0]!.id } })).prLabelCleanupStatus,
      ).toBe("cleaned");
      expect(readState(ghState).prs.find((pr) => pr.number === 21)!.labels).toEqual([]);
      const events = await prisma.itemEvent.findMany({ where: { itemId: items[0]!.id } });
      expect(events.some((event) => event.type === "pr_labels_cleaned")).toBe(true);
    } finally {
      process.env.CRISPY_GH_BIN = prevGh;
      process.env.FAKE_GH_PR_STATE_FILE = prevState;
      process.env.FAKE_GH_FAIL_MODE_FILE = prevFail;
      process.env.FAKE_GH_LOGIN = prevLogin;
      await prisma.$disconnect();
      await cleanupPath(base);
    }
  }, 30_000);

  test(
    "end-to-end PR review: pre-review gates, fork pull ref fetch, request_changes -> auto re-review -> maxRevisionRounds -> retry -> self-PR comment -> draft gate -> auto-merge",
    async () => {
      const base = makeTempBase("crispy-pr-review-e2e-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/e2e-pr.git", "main");
      const bare = join(base, "remote.git");
      runGit(["init", "--bare", bare]);
      const fakeAcp = writePrReviewFakeAcp(base);
      const acpLog = join(base, "acp.log");
      const verdictFile = join(base, "verdict.json");
      const fakeGh = writeFakeGh(base);
      const ghLog = join(base, "gh.log");
      const ghBodyLog = join(base, "gh-body.log");
      const ghState = join(base, "gh-state.json");
      const ghCi = join(base, "gh-ci.json");

      const greenChecks = [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_ANTIGRAVITY_BIN: fakeAcp,
        FAKE_ACP_LOG: acpLog,
        FAKE_ACP_VERDICT_FILE: verdictFile,
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_LOGIN: "bot-user",
        FAKE_GH_LOG: ghLog,
        FAKE_GH_BODY_LOG: ghBodyLog,
        FAKE_GH_PR_STATE_FILE: ghState,
        FAKE_GH_CI_FILE: ghCi,
      });

      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        expect((await runCli(home, ["project", "add", "--local", repo, "--slug", "e2e-pr", "--json"])).exitCode).toBe(0);
        runGit(["remote", "set-url", "origin", bare], repo);
        runGit(["push", "-u", "origin", "main"], repo);

        // Push initial commits ONLY to refs/pull/101/head and refs/pull/102/head (simulating fork refs).
        const head1 = commitOnTempClone(bare, join(base, "fork-1"), "feature.txt", "v1\n", "refs/pull/101/head");
        const draftHead = commitOnTempClone(bare, join(base, "fork-draft"), "draft.txt", "draft\n", "refs/pull/102/head");

        writeState(ghState, [
          {
            number: 101,
            url: "https://github.com/acme/e2e-pr/pull/101",
            state: "OPEN",
            head: "feat-ext",
            base: "main",
            headRefOid: head1,
            title: "Add feature",
            body: "Adds feature.txt",
            author: "external-dev",
            labels: ["factory:review"],
            mergeable: "MERGEABLE",
            statusCheckRollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: null }],
            files: [{ path: "secret/config.ts" }],
          },
          {
            number: 102,
            url: "https://github.com/acme/e2e-pr/pull/102",
            state: "OPEN",
            head: "feat-draft",
            base: "main",
            headRefOid: draftHead,
            title: "Self draft PR",
            body: "Testing draft + self-PR fallback",
            author: "bot-user",
            labels: ["factory:review"],
            isDraft: true,
            mergeable: "MERGEABLE",
            statusCheckRollup: greenChecks,
            files: [{ path: "draft.txt" }],
          },
          {
            number: 103,
            url: "https://github.com/acme/e2e-pr/pull/103",
            state: "OPEN",
            head: "feat-conflict",
            base: "main",
            headRefOid: head1,
            title: "Conflicting PR",
            body: "Conflict",
            author: "external-dev",
            labels: [],
            mergeable: "CONFLICTING",
            statusCheckRollup: greenChecks,
            files: [{ path: "a.txt" }],
          },
          {
            number: 104,
            url: "https://github.com/acme/e2e-pr/pull/104",
            state: "OPEN",
            head: "feat-fail-ci",
            base: "main",
            headRefOid: head1,
            title: "Failing CI PR",
            body: "Fails CI",
            author: "external-dev",
            labels: [],
            mergeable: "MERGEABLE",
            statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
            files: [{ path: "a.txt" }],
          },
        ]);

        writeFileSync(
          ghCi,
          JSON.stringify({
            runs: [
              {
                databaseId: 1040,
                name: "ci",
                conclusion: "FAILURE",
                status: "completed",
                url: "https://github.com/acme/e2e-pr/actions/runs/1040",
                headSha: head1,
                failedLog: `FAIL e2e assertion boom\npassword=hunter2\nat ${join(base, "app.ts")}`,
              },
            ],
          }),
        );

        writeFileSync(
          verdictFile,
          JSON.stringify({
            verdict: "request_changes",
            summary: `Fix null check in ${base}\\app.ts token=ghp_prsecret123`,
            findings: ["Add test coverage"],
          }),
        );

        expect(
          (
            await runCli(home, [
              "project",
              "set",
              "e2e-pr",
              "issueIntakeEnabled=false",
              "prReviewIntakeEnabled=false",
              "requireReviewer=false",
              "maxRevisionRounds=1",
              'protectedPaths=["secret/**"]',
              "--json",
            ])
          ).exitCode,
        ).toBe(0);

        // 1. Pre-review gate: CONFLICTING and FAILURE CI block without invoking reviewer.
        const conflictRes = await runCli(home, ["item", "add", "--project", "e2e-pr", "--pr", "103", "--json"]);
        const conflictItem = parseItemDto(JSON.parse(conflictRes.stdout));
        const ciFailRes = await runCli(home, ["item", "add", "--project", "e2e-pr", "--pr", "104", "--json"]);
        const ciFailItem = parseItemDto(JSON.parse(ciFailRes.stdout));

        const conflictBlocked = await waitForItem(info, conflictItem.id, (it) => it.stage === "blocked");
        const ciBlocked = await waitForItem(info, ciFailItem.id, (it) => it.stage === "blocked");
        expect(conflictBlocked.reasonCode).toBe("merge_conflict");
        expect(ciBlocked.reasonCode).toBe("ci_failed");
        expect(ciBlocked.reason).toContain("FAIL e2e assertion boom");
        expect(ciBlocked.reason).not.toContain("hunter2");
        expect(ciBlocked.reason).not.toContain(join(base, "app.ts"));
        expect((ciBlocked.reason ?? "").length).toBeLessThanOrEqual(2000);
        const ciEvents = parseItemEvents(await apiGet(info, `/api/items/${ciFailItem.id}/events`));
        expect(ciEvents.some((event) => event.type === "ci_diagnostics")).toBe(true);
        expect(readJsonLines(acpLog)).toHaveLength(0);

        // 2. Pending CI waits without invoking reviewer.
        const pr101Res = await runCli(home, [
          "item",
          "add",
          "--project",
          "e2e-pr",
          "--pr",
          "101",
          "--set",
          "autoMerge=false",
          "--json",
        ]);
        const item101 = parseItemDto(JSON.parse(pr101Res.stdout));
        await tickProject(info, "e2e-pr");
        const waiting101 = parseItemDto(await apiGet(info, `/api/items/${item101.id}`));
        expect(waiting101.stage).toBe("reviewing");
        expect(waiting101.note).toContain("Waiting for CI");
        expect(readJsonLines(acpLog)).toHaveLength(0);

        // 3. Turn CI green -> reviewer runs EVEN with requireReviewer=false & protectedPaths touched.
        const st1 = readState(ghState);
        st1.prs.find((pr) => pr.number === 101)!.statusCheckRollup = greenChecks;
        writeState(ghState, st1.prs, st1.nextNumber);
        const rev1 = await waitForItem(
          info,
          item101.id,
          (it) => it.stage === "blocked" && it.reasonCode === "review_changes_requested",
        );
        expect(rev1.prReviewPostedHeadSha).toBe(head1);
        expect(rev1.sessions.some((s) => s.role === "builder")).toBe(false);
        const pr101Reviews1 = readState(ghState).prs.find((pr) => pr.number === 101)!.reviews ?? [];
        expect(pr101Reviews1).toHaveLength(1);
        expect(pr101Reviews1[0]!.action).toBe("request_changes");
        expect(pr101Reviews1[0]!.body).not.toContain("ghp_prsecret123");
        expect(pr101Reviews1[0]!.body).not.toContain(base);

        // Extra tick does NOT double-post or re-review.
        await tickProject(info, "e2e-pr");
        expect(readState(ghState).prs.find((pr) => pr.number === 101)!.reviews).toHaveLength(1);

        // 4. Push head2 -> auto re-review (round 1 of maxRevisionRounds=1), verdict pass -> protected_paths blocks after approve review posted.
        const head2 = commitOnTempClone(bare, join(base, "fork-2"), "feature.txt", "v2\n", "refs/pull/101/head");
        writeFileSync(verdictFile, JSON.stringify({ verdict: "pass", summary: "Looks good now" }));
        const st2 = readState(ghState);
        st2.prs.find((pr) => pr.number === 101)!.headRefOid = head2;
        writeState(ghState, st2.prs, st2.nextNumber);
        const rev2 = await waitForItem(
          info,
          item101.id,
          (it) => it.stage === "blocked" && it.reasonCode === "protected_paths",
        );
        expect(rev2.revisionRounds).toBe(1);
        expect(rev2.prReviewPostedHeadSha).toBe(head2);
        const pr101Reviews2 = readState(ghState).prs.find((pr) => pr.number === 101)!.reviews ?? [];
        expect(pr101Reviews2).toHaveLength(2);
        expect(pr101Reviews2[1]!.action).toBe("approve");

        // 5. Push head3 -> blocked by max_revision_rounds.
        const head3 = commitOnTempClone(bare, join(base, "fork-3"), "feature.txt", "v3\n", "refs/pull/101/head");
        const st3 = readState(ghState);
        st3.prs.find((pr) => pr.number === 101)!.headRefOid = head3;
        writeState(ghState, st3.prs, st3.nextNumber);
        const capped = await waitForItem(
          info,
          item101.id,
          (it) => it.stage === "blocked" && it.reasonCode === "max_revision_rounds",
        );
        expect(capped.headSha).toBe(head3);

        // Clear protected path and retry -> resets revisionRounds=0 and forces fresh re-review on same headSha -> ready (autoMerge=false).
        const st4 = readState(ghState);
        st4.prs.find((pr) => pr.number === 101)!.files = [{ path: "feature.txt" }];
        writeState(ghState, st4.prs, st4.nextNumber);
        expect((await runCli(home, ["item", "retry", item101.id, "--json"])).exitCode).toBe(0);
        const ready101 = await waitForItem(info, item101.id, (it) => it.stage === "ready");
        expect(ready101.revisionRounds).toBe(0);
        expect(ready101.prReviewPostedHeadSha).toBe(head3);
        expect(readState(ghState).prs.find((pr) => pr.number === 101)!.reviews).toHaveLength(3);

        // External merge settles merged and removes trigger label.
        const st5 = readState(ghState);
        const pr101 = st5.prs.find((pr) => pr.number === 101)!;
        pr101.state = "MERGED";
        pr101.mergedAt = new Date().toISOString();
        pr101.mergeCommit = { oid: "f".repeat(40) };
        writeState(ghState, st5.prs, st5.nextNumber);
        const merged101 = await waitForItem(
          info,
          item101.id,
          (it) => it.stage === "merged" && it.prLabelCleanupStatus === "cleaned",
        );
        expect(merged101.stage).toBe("merged");
        expect(readState(ghState).prs.find((pr) => pr.number === 101)!.labels).toEqual([]);

        // 6. Manual Draft self-PR with autoMerge=true: posts --comment, blocks on pr_draft, then auto-merges once undrafted.
        const pr102Res = await runCli(home, [
          "item",
          "add",
          "--project",
          "e2e-pr",
          "--pr",
          "102",
          "--set",
          "autoMerge=true",
          "--json",
        ]);
        const item102 = parseItemDto(JSON.parse(pr102Res.stdout));
        const draftBlocked = await waitForItem(
          info,
          item102.id,
          (it) => it.stage === "blocked" && it.reasonCode === "pr_draft",
        );
        expect(draftBlocked.prReviewPostedHeadSha).toBe(draftHead);
        const pr102Reviews = readState(ghState).prs.find((pr) => pr.number === 102)!.reviews ?? [];
        expect(pr102Reviews).toHaveLength(1);
        expect(pr102Reviews[0]!.action).toBe("comment");

        // Undraft PR #102 -> resumes merge gate WITHOUT re-posting review, merges, cleans label.
        const st6 = readState(ghState);
        st6.prs.find((pr) => pr.number === 102)!.isDraft = false;
        writeState(ghState, st6.prs, st6.nextNumber);
        const merged102 = await waitForItem(
          info,
          item102.id,
          (it) => it.stage === "merged" && it.prLabelCleanupStatus === "cleaned",
        );
        expect(merged102.stage).toBe("merged");
        expect(readState(ghState).prs.find((pr) => pr.number === 102)!.reviews).toHaveLength(1);
        expect(readState(ghState).prs.find((pr) => pr.number === 102)!.labels).toEqual([]);

        const events102 = parseItemEvents(await apiGet(info, `/api/items/${item102.id}/events`));
        expect(events102.some((event) => event.type === "pr_ready_for_review")).toBe(true);
        const ghCalls = readJsonLines<string[]>(ghLog);
        expect(ghCalls.some((args) => args[0] === "pr" && args[1] === "merge" && args[2] === "102")).toBe(true);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );
});
