import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  parseItemDto,
  parseItemList,
  parseTickResponse,
  type ItemDto,
  type ServerFile,
} from "@crispy-factory/contracts";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { TickEngine } from "../src/factory/tick";
import { resetGhCurrentUserCache } from "../src/github/gh";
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

function authHeaders(info: ServerFile): Record<string, string> {
  return { authorization: `Bearer ${info.token}` };
}

async function apiGet(info: ServerFile, path: string): Promise<unknown> {
  const response = await fetch(new URL(path, info.url), { headers: authHeaders(info) });
  if (!response.ok) {
    throw new Error(`GET ${path} failed with ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

async function waitForCount(
  count: () => Promise<number>,
  expected: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await count()) >= expected) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${expected} items; got ${await count()}`);
}

interface FakeIssueFixture {
  number: number;
  repo: string;
  title: string;
  body: string;
  state: string;
  author: string;
  labels: string[];
}

describe("GitHub issue polling", () => {
  test(
    "polls enabled projects with trusted-author gate, label mapping, dedupe, forced tick, and non-fatal gh errors",
    async () => {
      const base = makeTempBase("crispy-issue-polling-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const pollRepo = join(base, "poll-repo");
      initGitRepo(pollRepo, "https://github.com/acme/poll-repo.git", "main");
      const globalRepo = join(base, "global-repo");
      initGitRepo(globalRepo, "https://github.com/acme/global-repo.git", "main");
      const fakeGh = writeFakeGh(base);
      const issuesFile = join(base, "issues.json");
      const failFile = join(base, "fail-mode.txt");
      const initialIssues: FakeIssueFixture[] = [
        {
          number: 101,
          repo: "acme/poll-repo",
          title: "Fix crash",
          body: "Body 101",
          state: "OPEN",
          author: "trusted-bot",
          labels: ["Triage:Bug"],
        },
        {
          number: 102,
          repo: "acme/poll-repo",
          title: "Add feature",
          body: "Body 102",
          state: "OPEN",
          author: "alice",
          labels: ["triage:feature"],
        },
        {
          number: 103,
          repo: "acme/poll-repo",
          title: "Untrusted author",
          body: "Body 103",
          state: "OPEN",
          author: "mallory",
          labels: ["Triage:bug"],
        },
        {
          number: 104,
          repo: "acme/poll-repo",
          title: "Base label only",
          body: "Body 104",
          state: "OPEN",
          author: "trusted-bot",
          labels: ["triage"],
        },
        {
          number: 105,
          repo: "acme/poll-repo",
          title: "Conflicting specific labels",
          body: "Body 105",
          state: "OPEN",
          author: "trusted-bot",
          labels: ["Triage:bug", "triage:docs", "Triage"],
        },
        {
          number: 106,
          repo: "acme/poll-repo",
          title: "No trigger label",
          body: "Body 106",
          state: "OPEN",
          author: "trusted-bot",
          labels: ["other"],
        },
        {
          number: 107,
          repo: "acme/poll-repo",
          title: "Closed issue",
          body: "Body 107",
          state: "CLOSED",
          author: "trusted-bot",
          labels: ["Triage:bug"],
        },
        {
          number: 108,
          repo: "acme/poll-repo",
          title: "T".repeat(250),
          body: "b".repeat(60_050),
          state: "OPEN",
          author: "trusted-bot",
          labels: ["Triage:Docs"],
        },
        {
          number: 109,
          repo: "acme/poll-repo",
          title: "Global trusted overridden by project",
          body: "Body 109",
          state: "OPEN",
          author: "global-user",
          labels: ["Triage:bug"],
        },
        {
          number: 201,
          repo: "acme/global-repo",
          title: "Global trusted author",
          body: "Body 201",
          state: "OPEN",
          author: "global-user",
          labels: ["factory:bug"],
        },
        {
          number: 202,
          repo: "acme/global-repo",
          title: "Global untrusted author",
          body: "Body 202",
          state: "OPEN",
          author: "alice",
          labels: ["factory:bug"],
        },
      ];
      writeFileSync(issuesFile, JSON.stringify(initialIssues));
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_ISSUES_FILE: issuesFile,
        FAKE_GH_FAIL_MODE_FILE: failFile,
        FAKE_GH_LOGIN: "trusted-bot",
      });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        expect(
          (await runCli(home, ["project", "add", "--local", pollRepo, "--slug", "poll-proj", "--json"])).exitCode,
        ).toBe(0);
        expect(
          (await runCli(home, ["project", "add", "--local", globalRepo, "--slug", "global-proj", "--json"]))
            .exitCode,
        ).toBe(0);

        expect(
          (await runCli(home, ["settings", "set", 'trustedAuthors=["global-user"]', "--json"])).exitCode,
        ).toBe(0);
        expect(
          (
            await runCli(home, [
              "project",
              "set",
              "poll-proj",
              "issueLabel=Triage",
              'trustedAuthors=["@Alice"]',
              "issuePollIntervalSeconds=60",
              "--json",
            ])
          ).exitCode,
        ).toBe(0);

        const forcedAll = await runCli(home, ["tick", "--json"]);
        expect(forcedAll.exitCode).toBe(0);
        expect(parseTickResponse(JSON.parse(forcedAll.stdout)).lastError).toBeNull();

        const pollItems = parseItemList(
          await apiGet(info, "/api/items?project=poll-proj&limit=100"),
        );
        expect(pollItems.map((item) => item.issueNumber).sort((a, b) => Number(a) - Number(b))).toEqual([
          101, 102, 104, 105, 108,
        ]);
        const byNumber = new Map<number, ItemDto>(
          pollItems.map((item) => [item.issueNumber!, item]),
        );

        const item101 = byNumber.get(101)!;
        expect(item101.stage).toBe("backlog");
        expect(item101.type).toBe("bug");
        expect(item101.source).toBe("github_issue");
        expect(item101.issueUrl).toBe("https://github.com/acme/poll-repo/issues/101");
        expect(item101.issueAuthor).toBe("trusted-bot");
        expect(item101.issueTriggerLabels).toEqual(["Triage:Bug"]);
        expect(item101.issueLabelCleanupStatus).toBe("pending");

        const item102 = byNumber.get(102)!;
        expect(item102.stage).toBe("backlog");
        expect(item102.type).toBe("feature");
        expect(item102.issueAuthor).toBe("alice");

        const item104 = byNumber.get(104)!;
        expect(item104.stage).toBe("queued");
        expect(item104.type).toBeNull();
        expect(item104.issueTriggerLabels).toEqual(["triage"]);

        const item105 = byNumber.get(105)!;
        expect(item105.stage).toBe("queued");
        expect(item105.type).toBeNull();
        expect(item105.issueLabelCleanupStatus).toBe("pending");

        const item108 = byNumber.get(108)!;
        expect(item108.stage).toBe("backlog");
        expect(item108.type).toBe("docs");
        expect(item108.title.length).toBe(200);
        expect(item108.body.length).toBe(60_000);

        const events = (await apiGet(info, `/api/items/${item101.id}/events`)) as Array<{
          type: string;
          payloadJson: string | null;
        }>;
        expect(events.map((event) => event.type)).toContain("issue_intake");
        expect(events.some((event) => event.type === "issue_intake" && event.payloadJson?.includes("101"))).toBe(
          true,
        );

        const globalItems = parseItemList(
          await apiGet(info, "/api/items?project=global-proj&limit=100"),
        );
        expect(globalItems.map((item) => item.issueNumber)).toEqual([201]);
        expect(globalItems[0]!.type).toBe("bug");
        expect(globalItems[0]!.issueTriggerLabels).toEqual(["factory:bug"]);

        const reprocessed = await runCli(home, ["tick", "--project", "poll-proj", "--json"]);
        expect(reprocessed.exitCode).toBe(0);
        expect(
          parseItemList(await apiGet(info, "/api/items?project=poll-proj&limit=100")).length,
        ).toBe(5);

        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          db.prepare("UPDATE Item SET stage = 'rejected' WHERE id = ?").run(item101.id);
        } finally {
          db.close();
        }
        writeFileSync(failFile, "issue-edit-network");
        expect(
          (await runCli(home, ["tick", "--project", "poll-proj", "--json"])).exitCode,
        ).toBe(0);
        expect(
          parseItemList(await apiGet(info, "/api/items?project=poll-proj&limit=100")).length,
        ).toBe(5);
        expect(parseItemDto(await apiGet(info, `/api/items/${item101.id}`)).issueLabelCleanupStatus).toBe(
          "pending",
        );

        rmSync(failFile, { force: true });
        expect(
          (await runCli(home, ["tick", "--project", "poll-proj", "--json"])).exitCode,
        ).toBe(0);
        expect(
          parseItemList(await apiGet(info, "/api/items?project=poll-proj&limit=100")).length,
        ).toBe(5);
        expect(parseItemDto(await apiGet(info, `/api/items/${item101.id}`)).issueLabelCleanupStatus).toBe(
          "cleaned",
        );
        const issuesAfterCleanup = JSON.parse(readFileSync(issuesFile, "utf8")) as FakeIssueFixture[];
        expect(issuesAfterCleanup.find((issue) => issue.number === 101)!.labels).toEqual([]);
        writeFileSync(
          issuesFile,
          JSON.stringify(
            issuesAfterCleanup.map((issue) =>
              issue.number === 101 ? { ...issue, labels: ["Triage:Bug"] } : issue,
            ),
          ),
        );
        expect(
          (await runCli(home, ["tick", "--project", "poll-proj", "--json"])).exitCode,
        ).toBe(0);
        const afterCleanup = parseItemList(
          await apiGet(info, "/api/items?project=poll-proj&limit=100"),
        );
        expect(afterCleanup.length).toBe(6);
        expect(afterCleanup.filter((item) => item.issueNumber === 101)).toHaveLength(2);

        const updatedIssues: FakeIssueFixture[] = [
          ...initialIssues,
          {
            number: 110,
            repo: "acme/poll-repo",
            title: "Forced poll new issue",
            body: "Body 110",
            state: "OPEN",
            author: "trusted-bot",
            labels: ["Triage:Bug"],
          },
        ];
        writeFileSync(issuesFile, JSON.stringify(updatedIssues));
        const forcedProject = await runCli(home, ["tick", "--project", "poll-proj", "--json"]);
        expect(forcedProject.exitCode).toBe(0);
        expect(
          parseItemList(await apiGet(info, "/api/items?project=poll-proj&limit=100")).some(
            (item) => item.issueNumber === 110,
          ),
        ).toBe(true);

        writeFileSync(
          issuesFile,
          JSON.stringify([
            ...updatedIssues,
            {
              number: 111,
              repo: "acme/poll-repo",
              title: "After errors",
              body: "Body 111",
              state: "OPEN",
              author: "trusted-bot",
              labels: ["Triage:Bug"],
            },
          ]),
        );
        for (const mode of [
          "issue-list-auth",
          "issue-list-network",
          "issue-list-invalid",
          "issue-list-notfound",
        ]) {
          writeFileSync(failFile, mode);
          const result = await runCli(home, ["tick", "--project", "poll-proj", "--json"]);
          expect(result.exitCode).toBe(0);
          expect(parseTickResponse(JSON.parse(result.stdout)).lastError).toBeNull();
          expect(result.stderr).not.toContain(base);
          expect(result.stderr).not.toContain("ghp_");
        }
        rmSync(failFile, { force: true });
        expect(
          (await runCli(home, ["tick", "--project", "poll-proj", "--json"])).exitCode,
        ).toBe(0);
        expect(
          parseItemList(await apiGet(info, "/api/items?project=poll-proj&limit=100")).some(
            (item) => item.issueNumber === 111,
          ),
        ).toBe(true);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    120_000,
  );

  test(
    "scheduled polling respects issuePollIntervalSeconds while manual ticks force and recover",
    async () => {
      const base = makeTempBase("crispy-issue-interval-");
      const fakeGh = writeFakeGh(base);
      const issuesFile = join(base, "issues.json");
      const issues: FakeIssueFixture[] = [
        {
          number: 301,
          repo: "acme/interval-repo",
          title: "First scheduled",
          body: "Body 301",
          state: "OPEN",
          author: "interval-bot",
          labels: ["factory:bug"],
        },
      ];
      writeFileSync(issuesFile, JSON.stringify(issues));

      const originalEnv: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries({
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_ISSUES_FILE: issuesFile,
        FAKE_GH_LOGIN: "interval-bot",
      })) {
        originalEnv[key] = process.env[key];
        process.env[key] = value;
      }
      resetGhCurrentUserCache();

      const dbPath = join(base, "crispy.db");
      await runMigrations(dbPath);
      const prisma = createPrismaClient(dbPath);
      await configureSqlite(prisma);
      const clock = { now: 1_000_000 };
      const ticker = new TickEngine(prisma, { intervalMs: 40, now: () => clock.now });
      const countItems = () =>
        prisma.item.count({
          where: { project: { slug: "interval-proj" } },
        });

      try {
        await prisma.project.create({
          data: {
            slug: "interval-proj",
            name: "interval-proj",
            kind: "local",
            repoPath: join(base, "repo"),
            remoteUrl: "https://github.com/acme/interval-repo.git",
            githubOwner: "acme",
            githubRepo: "interval-repo",
            defaultBranch: "main",
            settingsJson: JSON.stringify({ issuePollIntervalSeconds: 60 }),
          },
        });

        ticker.start();
        await waitForCount(countItems, 1);

        writeFileSync(
          issuesFile,
          JSON.stringify([
            ...issues,
            {
              number: 302,
              repo: "acme/interval-repo",
              title: "Waits for interval",
              body: "Body 302",
              state: "OPEN",
              author: "interval-bot",
              labels: ["factory:feature"],
            },
          ]),
        );
        await Bun.sleep(180);
        expect(await countItems()).toBe(1);

        clock.now += 60_000;
        await waitForCount(countItems, 2);

        writeFileSync(
          issuesFile,
          JSON.stringify([
            ...issues,
            {
              number: 302,
              repo: "acme/interval-repo",
              title: "Waits for interval",
              body: "Body 302",
              state: "OPEN",
              author: "interval-bot",
              labels: ["factory:feature"],
            },
            {
              number: 303,
              repo: "acme/interval-repo",
              title: "Forced immediately",
              body: "Body 303",
              state: "OPEN",
              author: "interval-bot",
              labels: ["factory:docs"],
            },
          ]),
        );
        await ticker.runTickNow();
        expect(await countItems()).toBe(3);

        process.env.FAKE_GH_LOGIN = "changed-bot";
        writeFileSync(
          issuesFile,
          JSON.stringify([
            {
              number: 304,
              repo: "acme/interval-repo",
              title: "Refresh auth user",
              body: "Body 304",
              state: "OPEN",
              author: "changed-bot",
              labels: ["factory:bug"],
            },
          ]),
        );
        await ticker.runTickNow();
        expect(await countItems()).toBe(4);

        process.env.CRISPY_GH_BIN = join(base, "missing-gh");
        writeFileSync(
          issuesFile,
          JSON.stringify([
            {
              number: 305,
              repo: "acme/interval-repo",
              title: "Unavailable gh",
              body: "Body 305",
              state: "OPEN",
              author: "changed-bot",
              labels: ["factory:bug"],
            },
          ]),
        );
        const status = await ticker.runTickNow();
        expect(status.lastError).toBeNull();
        expect(await countItems()).toBe(4);
      } finally {
        await ticker.stop();
        await prisma.$disconnect();
        for (const [key, value] of Object.entries(originalEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        resetGhCurrentUserCache();
        await cleanupPath(base);
      }
    },
    60_000,
  );
});
