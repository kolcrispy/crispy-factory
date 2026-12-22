import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseFactorySettings,
  parseItemDto,
  type ServerFile,
} from "@crispy-factory/contracts";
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
  return { authorization: `Bearer ${info.token}`, "content-type": "application/json" };
}

describe("GitHub issue intake settings and CLI/API", () => {
  test(
    "settings, label mapping, truncation, overrides, dedupe, and project resolution work offline",
    async () => {
      const base = makeTempBase("crispy-issue-intake-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/Acme/Issue-Repo.git", "main");
      const fakeGh = writeFakeGh(base);
      const issuesFile = join(base, "issues.json");
      writeFileSync(
        issuesFile,
        JSON.stringify([
          {
            number: 1,
            repo: "Acme/Issue-Repo",
            title: "Fix crash on startup",
            body: "Crash details",
            state: "OPEN",
            author: "outsider",
            labels: ["Triage:Bug"],
          },
          {
            number: 2,
            repo: "Acme/Issue-Repo",
            title: "Read issue",
            body: "Read details",
            state: "OPEN",
            author: "alice",
            labels: [],
          },
          {
            number: 3,
            repo: "Acme/Issue-Repo",
            title: "Conflicting labels",
            body: "Please add a feature",
            state: "OPEN",
            author: "alice",
            labels: ["triage:feature", "Triage:Bug", "Triage"],
          },
          {
            number: 4,
            repo: "Acme/Issue-Repo",
            title: "Base label only",
            body: "Some body",
            state: "OPEN",
            author: "alice",
            labels: ["triage"],
          },
          {
            number: 5,
            repo: "Acme/Issue-Repo",
            title: "Closed issue",
            body: "Closed",
            state: "CLOSED",
            author: "alice",
            labels: [],
          },
          {
            number: 6,
            repo: "Acme/Issue-Repo",
            title: "T".repeat(250),
            body: "b".repeat(60_050),
            state: "OPEN",
            author: "alice",
            labels: ["Triage:Docs"],
          },
          {
            number: 9,
            repo: "Acme/Issue-Repo",
            title: "Override type",
            body: "Body",
            state: "OPEN",
            author: "outsider",
            labels: ["Triage:Bug"],
          },
          {
            number: 10,
            repo: "Acme/Issue-Repo",
            title: "API item",
            body: "API body",
            state: "OPEN",
            author: "api-user",
            labels: [],
          },
          {
            number: 11,
            repo: "Acme/Issue-Repo",
            title: "Human output item",
            body: "Human body",
            state: "OPEN",
            author: "human-user",
            labels: ["Triage:Feature"],
          },
          {
            number: 12,
            repo: "Acme/Issue-Repo",
            title: "Scoped API item",
            body: "Scoped body",
            state: "OPEN",
            author: "api-user",
            labels: [],
          },
        ]),
      );

      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_ISSUES_FILE: issuesFile,
      });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);

        const projectAdded = await runCli(home, [
          "project",
          "add",
          "--local",
          repo,
          "--slug",
          "issues-proj",
          "--json",
        ]);
        expect(projectAdded.exitCode).toBe(0);

        const defaultsResult = await runCli(home, ["settings", "get", "--json"]);
        expect(defaultsResult.exitCode).toBe(0);
        const defaults = parseFactorySettings(JSON.parse(defaultsResult.stdout));
        expect(defaults.issueIntakeEnabled).toBe(true);
        expect(defaults.issuePollIntervalSeconds).toBe(60);
        expect(defaults.issueLabel).toBe("factory");
        expect(defaults.trustedAuthors).toEqual([]);

        const globalSet = await runCli(home, [
          "settings",
          "set",
          "issueLabel=Factory",
          "issuePollIntervalSeconds=45",
          "issueIntakeEnabled=false",
          'trustedAuthors=["@Alice","bob"]',
          "--json",
        ]);
        expect(globalSet.exitCode).toBe(0);
        const globalSettings = parseFactorySettings(JSON.parse(globalSet.stdout));
        expect(globalSettings.issueLabel).toBe("Factory");
        expect(globalSettings.issuePollIntervalSeconds).toBe(45);
        expect(globalSettings.issueIntakeEnabled).toBe(false);
        expect(globalSettings.trustedAuthors).toEqual(["@Alice", "bob"]);

        for (const args of [
          ["settings", "set", "issuePollIntervalSeconds=0"],
          ["settings", "set", "issueLabel=   "],
          ["settings", "set", 'trustedAuthors=[""]'],
        ]) {
          const invalid = await runCli(home, args);
          expect(invalid.exitCode).toBe(2);
        }

        const globalUnset = await runCli(home, ["settings", "unset", "issueLabel", "--json"]);
        expect(globalUnset.exitCode).toBe(0);
        expect(parseFactorySettings(JSON.parse(globalUnset.stdout)).issueLabel).toBe("factory");

        const projectSet = await runCli(home, [
          "project",
          "set",
          "issues-proj",
          "issueLabel=Triage",
          'trustedAuthors=["@Alice"]',
          "--json",
        ]);
        expect(projectSet.exitCode).toBe(0);
        expect(JSON.parse(projectSet.stdout).settings).toEqual({
          issueLabel: "Triage",
          trustedAuthors: ["@Alice"],
        });
        const projectShow = await runCli(home, ["project", "show", "issues-proj"]);
        expect(projectShow.exitCode).toBe(0);
        expect(projectShow.stdout).toContain('issueLabel = "Triage"');
        const invalidProjectSet = await runCli(home, ["project", "set", "issues-proj", "issueLabel=   "]);
        expect(invalidProjectSet.exitCode).toBe(2);
        const projectUnset = await runCli(home, ["project", "unset", "issues-proj", "trustedAuthors", "--json"]);
        expect(projectUnset.exitCode).toBe(0);
        expect(JSON.parse(projectUnset.stdout).settings).toEqual({ issueLabel: "Triage" });

        const itemLevelRejected = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--title",
          "ok",
          "--set",
          "issueLabel=foo",
        ]);
        expect(itemLevelRejected.exitCode).toBe(2);
        expect(itemLevelRejected.stderr).toContain("issueLabel");

        const mutualExclusion = await runCli(home, [
          "item",
          "add",
          "--issue",
          "1",
          "--title",
          "conflict",
        ]);
        expect(mutualExclusion.exitCode).toBe(2);
        expect(mutualExclusion.stderr).toContain("--issue");

        const numberWithoutProject = await runCli(home, ["item", "add", "--issue", "2"]);
        expect(numberWithoutProject.exitCode).toBe(2);
        expect(numberWithoutProject.stderr).toContain("--project");

        const mismatch = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "https://github.com/other/repo/issues/1",
        ]);
        expect(mismatch.exitCode).toBe(2);
        expect(mismatch.stderr).toContain("does not match");

        const noMatch = await runCli(home, [
          "item",
          "add",
          "--issue",
          "https://github.com/nobody/nope/issues/1",
        ]);
        expect(noMatch.exitCode).toBe(4);
        expect(noMatch.stderr).toContain("No active project matches");

        const addedBug = await runCli(home, [
          "item",
          "add",
          "--issue",
          "https://github.com/acme/issue-repo/issues/1",
          "--json",
        ]);
        expect(addedBug.exitCode).toBe(0);
        const bugItem = parseItemDto(JSON.parse(addedBug.stdout));
        expect(bugItem.stage).toBe("backlog");
        expect(bugItem.type).toBe("bug");
        expect(bugItem.source).toBe("cli");
        expect(bugItem.issueNumber).toBe(1);
        expect(bugItem.issueUrl).toBe("https://github.com/Acme/Issue-Repo/issues/1");
        expect(bugItem.issueAuthor).toBe("outsider");
        expect(bugItem.issueTriggerLabels).toEqual(["Triage:Bug"]);
        expect(bugItem.issueLabelCleanupStatus).toBe("pending");

        const addedNoLabels = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "2",
          "--json",
        ]);
        expect(addedNoLabels.exitCode).toBe(0);
        const noLabelItem = parseItemDto(JSON.parse(addedNoLabels.stdout));
        expect(noLabelItem.stage).toBe("queued");
        expect(noLabelItem.type).toBeNull();
        expect(noLabelItem.issueTriggerLabels).toEqual([]);
        expect(noLabelItem.issueLabelCleanupStatus).toBeNull();

        const duplicate = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "2",
        ]);
        expect(duplicate.exitCode).toBe(5);
        expect(duplicate.stderr).toContain("issue_already_tracked");

        const cancelled = await runCli(home, ["item", "cancel", noLabelItem.id]);
        expect(cancelled.exitCode).toBe(0);
        const readded = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "2",
          "--json",
        ]);
        expect(readded.exitCode).toBe(0);
        expect(parseItemDto(JSON.parse(readded.stdout)).id).not.toBe(noLabelItem.id);

        const addedConflict = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "3",
          "--json",
        ]);
        expect(addedConflict.exitCode).toBe(0);
        const conflictItem = parseItemDto(JSON.parse(addedConflict.stdout));
        expect(conflictItem.stage).toBe("queued");
        expect(conflictItem.type).toBeNull();
        expect(conflictItem.issueLabelCleanupStatus).toBe("pending");

        const addedBase = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "4",
          "--json",
        ]);
        expect(addedBase.exitCode).toBe(0);
        const baseItem = parseItemDto(JSON.parse(addedBase.stdout));
        expect(baseItem.stage).toBe("queued");
        expect(baseItem.type).toBeNull();
        expect(baseItem.issueTriggerLabels).toEqual(["triage"]);

        const closed = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "5",
        ]);
        expect(closed.exitCode).toBe(2);
        expect(closed.stderr).toContain("CLOSED");

        const truncated = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "6",
          "--json",
        ]);
        expect(truncated.exitCode).toBe(0);
        const truncatedItem = parseItemDto(JSON.parse(truncated.stdout));
        expect(truncatedItem.title.length).toBe(200);
        expect(truncatedItem.body.length).toBe(60_000);
        expect(truncatedItem.type).toBe("docs");
        expect(truncatedItem.stage).toBe("backlog");

        const overridden = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "9",
          "--type",
          "docs",
          "--set",
          "autoMerge=false",
          "--set",
          "maxRevisionRounds=1",
          "--json",
        ]);
        expect(overridden.exitCode).toBe(0);
        const overriddenItem = parseItemDto(JSON.parse(overridden.stdout));
        expect(overriddenItem.type).toBe("docs");
        expect(overriddenItem.stage).toBe("backlog");
        expect(overriddenItem.settings).toEqual({ autoMerge: false, maxRevisionRounds: 1 });

        const humanAdd = await runCli(home, [
          "item",
          "add",
          "--project",
          "issues-proj",
          "--issue",
          "11",
        ]);
        expect(humanAdd.exitCode).toBe(0);
        expect(humanAdd.stdout).toContain(
          "Issue: #11 by @human-user https://github.com/Acme/Issue-Repo/issues/11",
        );
        expect(humanAdd.stdout).toContain("Stage: backlog");
        const humanId = humanAdd.stdout.match(/^ID: (.+)$/m)?.[1];
        expect(humanId).toBeTruthy();
        const humanShow = await runCli(home, ["item", "show", humanId!]);
        expect(humanShow.exitCode).toBe(0);
        expect(humanShow.stdout).toContain(
          "Issue: #11 by @human-user https://github.com/Acme/Issue-Repo/issues/11",
        );

        const apiCreated = await fetch(`${info.url}/api/items`, {
          method: "POST",
          headers: authHeaders(info),
          body: JSON.stringify({ issue: "10", project: "issues-proj" }),
        });
        expect(apiCreated.status).toBe(201);
        const apiItem = parseItemDto(await apiCreated.json());
        expect(apiItem.issueNumber).toBe(10);
        expect(apiItem.issueAuthor).toBe("api-user");

        const apiDuplicate = await fetch(`${info.url}/api/items`, {
          method: "POST",
          headers: authHeaders(info),
          body: JSON.stringify({ issue: "10", project: "issues-proj" }),
        });
        expect(apiDuplicate.status).toBe(409);
        const apiDuplicateBody = (await apiDuplicate.json()) as { error: { code: string } };
        expect(apiDuplicateBody.error.code).toBe("issue_already_tracked");

        const apiClosed = await fetch(`${info.url}/api/items`, {
          method: "POST",
          headers: authHeaders(info),
          body: JSON.stringify({ issue: "https://github.com/Acme/Issue-Repo/issues/5" }),
        });
        expect(apiClosed.status).toBe(400);
        const apiClosedBody = (await apiClosed.json()) as { error: { code: string } };
        expect(apiClosedBody.error.code).toBe("issue_closed");

        const apiScoped = await fetch(`${info.url}/api/projects/issues-proj/items`, {
          method: "POST",
          headers: authHeaders(info),
          body: JSON.stringify({ issue: "12" }),
        });
        expect(apiScoped.status).toBe(201);
        expect(parseItemDto(await apiScoped.json()).issueNumber).toBe(12);

        const copyRepo = join(base, "repo-copy");
        initGitRepo(copyRepo, "https://github.com/Acme/Issue-Repo.git", "main");
        const copyAdded = await runCli(home, [
          "project",
          "add",
          "--local",
          copyRepo,
          "--slug",
          "issues-copy",
          "--json",
        ]);
        expect(copyAdded.exitCode).toBe(0);
        const ambiguous = await runCli(home, [
          "item",
          "add",
          "--issue",
          "https://github.com/Acme/Issue-Repo/issues/4",
        ]);
        expect(ambiguous.exitCode).toBe(5);
        expect(ambiguous.stderr).toContain("Multiple active projects match");
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    120_000,
  );
});
