import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  parseItemDto,
  parseItemEvents,
  parseItemList,
  parseProjectDto,
  parseProjectList,
  parseTickResponse,
  type ItemDto,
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
  type ServerProcess,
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

async function waitForItem(
  info: ServerFile,
  id: string,
  predicate: (item: ItemDto) => boolean,
  timeoutMs = 5000,
): Promise<ItemDto> {
  const deadline = Date.now() + timeoutMs;
  let lastItem: ItemDto | null = null;
  while (Date.now() < deadline) {
    lastItem = parseItemDto(await apiGet(info, `/api/items/${id}`));
    if (predicate(lastItem)) return lastItem;
    // Polling the server process from the integration test; real time is required across processes.
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for item ${id}; last state: ${JSON.stringify(lastItem)}`);
}

describe("projects and items integration", () => {
  test(
    "project add/list/show/set/unset/remove for local and fake GitHub repos",
    async () => {
      const base = makeTempBase("crispy-projects-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const localRepo = join(base, "local-repo");
      initGitRepo(localRepo, "https://github.com/acme/local-repo.git", "main");
      const gitlabRepo = join(base, "gitlab-repo");
      initGitRepo(gitlabRepo, "https://gitlab.com/acme/gitlab-repo.git", "main");
      const plainDir = join(base, "plain");
      mkdirSync(plainDir, { recursive: true });
      const fakeGh = writeFakeGh(base);
      const ghFailFile = join(base, "gh-fail-mode.txt");
      const port = await getFreePort();
      const proc: ServerProcess = spawnServe(home, port, {
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_FAIL_MODE_FILE: ghFailFile,
      });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);

        const addedLocal = await runCli(home, [
          "project",
          "add",
          "--local",
          localRepo,
          "--slug",
          "local-proj",
          "--name",
          "Local Proj",
          "--json",
        ]);
        expect(addedLocal.exitCode).toBe(0);
        const localProject = parseProjectDto(JSON.parse(addedLocal.stdout));
        expect(localProject.slug).toBe("local-proj");
        expect(localProject.name).toBe("Local Proj");
        expect(localProject.kind).toBe("local");
        expect(localProject.repoPath).toBe(resolve(localRepo));
        expect(localProject.remoteUrl).toBe("https://github.com/acme/local-repo.git");
        expect(localProject.githubOwner).toBe("acme");
        expect(localProject.githubRepo).toBe("local-repo");
        expect(localProject.defaultBranch).toBe("main");
        expect(localProject.settings).toEqual({});
        expect(localProject.archivedAt).toBeNull();

        const listed = await runCli(home, ["project", "list", "--json"]);
        expect(listed.exitCode).toBe(0);
        expect(parseProjectList(JSON.parse(listed.stdout)).map((project) => project.slug)).toEqual(["local-proj"]);

        const shown = await runCli(home, ["project", "show", "local-proj", "--json"]);
        expect(shown.exitCode).toBe(0);
        expect(parseProjectDto(JSON.parse(shown.stdout)).slug).toBe("local-proj");

        const humanShow = await runCli(home, ["project", "show", "local-proj"]);
        expect(humanShow.exitCode).toBe(0);
        expect(humanShow.stdout).toContain("Slug: local-proj");
        expect(humanShow.stdout).toContain("Kind: local");

        const setResult = await runCli(home, [
          "project",
          "set",
          "local-proj",
          "autoMerge=true",
          'protectedPaths=["a/**"]',
          "--json",
        ]);
        expect(setResult.exitCode).toBe(0);
        const withSettings = parseProjectDto(JSON.parse(setResult.stdout));
        expect(withSettings.settings).toEqual({ autoMerge: true, protectedPaths: ["a/**"] });

        const invalidSetting = await runCli(home, ["project", "set", "local-proj", "testCommand=echo hi"]);
        expect(invalidSetting.exitCode).toBe(2);
        expect(invalidSetting.stderr).toContain("testCommand");

        const unsetResult = await runCli(home, ["project", "unset", "local-proj", "autoMerge", "--json"]);
        expect(unsetResult.exitCode).toBe(0);
        expect(parseProjectDto(JSON.parse(unsetResult.stdout)).settings).toEqual({ protectedPaths: ["a/**"] });

        const duplicate = await runCli(home, ["project", "add", "--local", localRepo, "--slug", "local-proj"]);
        expect(duplicate.exitCode).toBe(5);
        expect(duplicate.stderr).toContain("already in use");

        const nonGithub = await runCli(home, ["project", "add", "--local", gitlabRepo, "--slug", "gitlab-proj"]);
        expect(nonGithub.exitCode).toBe(2);
        expect(nonGithub.stderr).toContain("no_github_remote");

        const notGit = await runCli(home, ["project", "add", "--local", plainDir, "--slug", "plain-proj"]);
        expect(notGit.exitCode).toBe(2);
        expect(notGit.stderr).toContain("no_github_remote");

        const githubAdded = await runCli(home, [
          "project",
          "add",
          "--github",
          "acme/remote-repo",
          "--slug",
          "gh-proj",
          "--json",
        ]);
        expect(githubAdded.exitCode).toBe(0);
        const ghProject = parseProjectDto(JSON.parse(githubAdded.stdout));
        expect(ghProject.kind).toBe("github");
        expect(ghProject.repoPath).toBe(join(home, "projects", "gh-proj"));
        expect(ghProject.remoteUrl).toBe("https://github.com/acme/remote-repo");
        expect(ghProject.githubOwner).toBe("acme");
        expect(ghProject.githubRepo).toBe("remote-repo");
        expect(ghProject.defaultBranch).toBe("main");
        expect(existsSync(ghProject.repoPath)).toBe(true);

        writeFileSync(ghFailFile, "auth");
        const authFailed = await runCli(home, ["project", "add", "--github", "acme/auth-fail", "--slug", "auth-fail"]);
        expect(authFailed.exitCode).toBe(1);
        expect(authFailed.stderr).toContain("github_auth_required");

        writeFileSync(ghFailFile, "view-auth");
        const viewAuthFailed = await runCli(home, [
          "project",
          "add",
          "--github",
          "acme/view-fail",
          "--slug",
          "view-fail",
        ]);
        expect(viewAuthFailed.exitCode).toBe(1);
        expect(viewAuthFailed.stderr).toContain("github_auth_required");
        rmSync(ghFailFile, { force: true });

        const removed = await runCli(home, ["project", "remove", "local-proj"]);
        expect(removed.exitCode).toBe(0);
        expect(removed.stdout).toContain("Archived project local-proj");

        const showRemoved = await runCli(home, ["project", "show", "local-proj"]);
        expect(showRemoved.exitCode).toBe(4);

        const readded = await runCli(home, ["project", "add", "--local", localRepo, "--slug", "local-proj", "--json"]);
        expect(readded.exitCode).toBe(0);
        expect(parseProjectDto(JSON.parse(readded.stdout)).archivedAt).toBeNull();

        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          const rows = db.query("SELECT archivedAt FROM Project WHERE slug = ?").all("local-proj") as Array<{
            archivedAt: string | null;
          }>;
          expect(rows.filter((row) => row.archivedAt === null)).toHaveLength(1);
          expect(rows.filter((row) => row.archivedAt !== null)).toHaveLength(1);
        } finally {
          db.close();
        }

        const removeUnknown = await runCli(home, ["project", "remove", "no-such-project"]);
        expect(removeUnknown.exitCode).toBe(4);

        const status = parseItemList(await apiGet(info, "/api/items"));
        expect(status).toEqual([]);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );

  test(
    "item add/list/show/logs, heuristic classification, tick, and project removal guard",
    async () => {
      const base = makeTempBase("crispy-items-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const localRepo = join(base, "repo");
      initGitRepo(localRepo, "https://github.com/acme/items-repo.git", "main");
      const fakeGh = writeFakeGh(base);
      const port = await getFreePort();
      const proc = spawnServe(home, port, { CRISPY_GH_BIN: fakeGh });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);

        const projectAdded = await runCli(home, [
          "project",
          "add",
          "--local",
          localRepo,
          "--slug",
          "items-proj",
          "--json",
        ]);
        expect(projectAdded.exitCode).toBe(0);

        const addBug = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "Fix crash on startup",
          "--body",
          "The app crashes with an error",
          "--json",
        ]);
        expect(addBug.exitCode).toBe(0);
        const queued = parseItemDto(JSON.parse(addBug.stdout));
        expect(queued.stage).toBe("queued");
        expect(queued.type).toBeNull();
        expect(queued.classification).toBeNull();
        expect(queued.projectSlug).toBe("items-proj");
        expect(queued.settings).toEqual({});

        const initialEvents = parseItemEvents(await apiGet(info, `/api/items/${queued.id}/events`));
        expect(initialEvents[0]?.type).toBe("created");
        expect(initialEvents.map((event) => event.seq)).toEqual(initialEvents.map((_, index) => index + 1));

        const classifiedBug = await waitForItem(info, queued.id, (item) => item.stage === "backlog");
        expect(classifiedBug.type).toBe("bug");
        const bugClassification = classifiedBug.classification as {
          type: string;
          by: string;
          rationale: string;
          confidence: string;
          at: string;
        };
        expect(bugClassification.type).toBe("bug");
        expect(bugClassification.by).toBe("heuristic");
        expect(bugClassification.confidence).toBe("low");
        expect(bugClassification.rationale.length).toBeGreaterThan(0);

        const bugEvents = parseItemEvents(await apiGet(info, `/api/items/${queued.id}/events`));
        expect(bugEvents.map((event) => event.type)).toEqual(["created", "classified"]);
        expect(bugEvents.map((event) => event.seq)).toEqual([1, 2]);
        const eventsAfterOne = parseItemEvents(await apiGet(info, `/api/items/${queued.id}/events?after=1`));
        expect(eventsAfterOne.map((event) => event.type)).toEqual(["classified"]);

        const addDocs = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "Update README typo",
          "--body",
          "Fix spelling in the guide",
          "--json",
        ]);
        expect(addDocs.exitCode).toBe(0);
        const docsQueued = parseItemDto(JSON.parse(addDocs.stdout));

        const tickResult = await runCli(home, ["tick", "--project", "items-proj", "--json"]);
        expect(tickResult.exitCode).toBe(0);
        const parsedTick = parseTickResponse(JSON.parse(tickResult.stdout));
        expect(parsedTick.lastAt).toBeTruthy();
        expect(parsedTick.lastError).toBeNull();

        const classifiedDocs = await waitForItem(info, docsQueued.id, (item) => item.stage === "backlog");
        expect(classifiedDocs.type).toBe("docs");
        const docsClassification = classifiedDocs.classification as Record<string, unknown>;
        expect(docsClassification.by).toBe("heuristic");

        const addFeature = await runCli(
          home,
          [
            "item",
            "add",
            "--project",
            "items-proj",
            "--title",
            "Add dark mode",
            "--body-file",
            "-",
            "--type",
            "feature",
            "--json",
          ],
          { input: "Please add a dark theme" },
        );
        expect(addFeature.exitCode).toBe(0);
        const feature = parseItemDto(JSON.parse(addFeature.stdout));
        expect(feature.stage).toBe("backlog");
        expect(feature.type).toBe("feature");
        expect(feature.body).toBe("Please add a dark theme");
        const featureClassification = feature.classification as Record<string, unknown>;
        expect(featureClassification.type).toBe("feature");
        expect(featureClassification.by).toBe("user");
        expect(typeof featureClassification.at).toBe("string");
        const featureEvents = parseItemEvents(await apiGet(info, `/api/items/${feature.id}/events`));
        expect(featureEvents.map((event) => event.type)).toEqual(["created", "classified"]);

        const humanAdd = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "Small typed task",
          "--type",
          "feature",
          "--set",
          "autoMerge=false",
          "--set",
          "maxRevisionRounds=1",
        ]);
        expect(humanAdd.exitCode).toBe(0);
        expect(humanAdd.stdout).toContain("Stage: backlog");
        expect(humanAdd.stdout).toContain("Project: items-proj");
        expect(humanAdd.stdout).toContain("Type: feature");
        const humanId = humanAdd.stdout.match(/^ID: (.+)$/m)?.[1];
        expect(humanId).toBeTruthy();
        const humanItem = parseItemDto(await apiGet(info, `/api/items/${humanId}`));
        expect(humanItem.settings).toEqual({ autoMerge: false, maxRevisionRounds: 1 });

        const titleTooLong = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "a".repeat(201),
        ]);
        expect(titleTooLong.exitCode).toBe(2);
        expect(titleTooLong.stderr).toContain("title");

        const bodyTooLong = await runCli(
          home,
          ["item", "add", "--project", "items-proj", "--title", "ok", "--body-file", "-"],
          { input: "x".repeat(60_001) },
        );
        expect(bodyTooLong.exitCode).toBe(2);
        expect(bodyTooLong.stderr).toContain("body");

        const badType = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "ok",
          "--type",
          "chore",
        ]);
        expect(badType.exitCode).toBe(2);

        const protectedPath = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "ok",
          "--set",
          'protectedPaths=["a/**"]',
        ]);
        expect(protectedPath.exitCode).toBe(2);
        expect(protectedPath.stderr).toContain("protectedPaths");

        const legacyKey = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "ok",
          "--set",
          "testCommand=echo hi",
        ]);
        expect(legacyKey.exitCode).toBe(2);
        expect(legacyKey.stderr).toContain("testCommand");

        const bothBodies = await runCli(home, [
          "item",
          "add",
          "--project",
          "items-proj",
          "--title",
          "ok",
          "--body",
          "one",
          "--body-file",
          localRepo,
        ]);
        expect(bothBodies.exitCode).toBe(2);
        expect(bothBodies.stderr).toContain("--body");

        const missingProject = await runCli(home, [
          "item",
          "add",
          "--project",
          "missing-project",
          "--title",
          "ok",
        ]);
        expect(missingProject.exitCode).toBe(4);

        const listBacklog = await runCli(home, [
          "item",
          "list",
          "--project",
          "items-proj",
          "--stage",
          "backlog",
          "--json",
        ]);
        expect(listBacklog.exitCode).toBe(0);
        const backlogItems = parseItemList(JSON.parse(listBacklog.stdout));
        expect(backlogItems.length).toBeGreaterThanOrEqual(4);
        expect(backlogItems.every((item) => item.stage === "backlog" && item.projectSlug === "items-proj")).toBe(true);

        const listAll = await runCli(home, ["item", "list", "--json"]);
        expect(listAll.exitCode).toBe(0);
        expect(parseItemList(JSON.parse(listAll.stdout)).length).toBeGreaterThanOrEqual(4);

        const listHuman = await runCli(home, ["item", "list", "--project", "items-proj"]);
        expect(listHuman.exitCode).toBe(0);
        expect(listHuman.stdout).toContain(queued.id);

        const listBadStage = await runCli(home, ["item", "list", "--stage", "bogus"]);
        expect(listBadStage.exitCode).toBe(2);

        const showHuman = await runCli(home, ["item", "show", queued.id]);
        expect(showHuman.exitCode).toBe(0);
        expect(showHuman.stdout).toContain(`ID: ${queued.id}`);
        expect(showHuman.stdout).toContain("Stage: backlog");
        expect(showHuman.stdout).toContain("Project: items-proj");
        expect(showHuman.stdout).toContain("Type: bug");

        const showMissing = await runCli(home, ["item", "show", "does-not-exist"]);
        expect(showMissing.exitCode).toBe(4);

        const logsHuman = await runCli(home, ["item", "logs", queued.id, "--verbose"]);
        expect(logsHuman.exitCode).toBe(0);
        expect(logsHuman.stdout).toContain("[created]");
        expect(logsHuman.stdout).toContain("[classified]");
        expect(logsHuman.stdout).toContain('"by":"heuristic"');

        const logsJson = await runCli(home, ["item", "logs", queued.id, "--json"]);
        expect(logsJson.exitCode).toBe(0);
        expect(parseItemEvents(JSON.parse(logsJson.stdout)).map((event) => event.seq)).toEqual([1, 2]);

        const logsMissing = await runCli(home, ["item", "logs", "does-not-exist"]);
        expect(logsMissing.exitCode).toBe(4);

        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          db.prepare("UPDATE Item SET stage = 'cancelled' WHERE id = ?").run(queued.id);
        } finally {
          db.close();
        }
        const logsFollow = await runCli(home, ["item", "logs", queued.id, "--follow", "--json"]);
        expect(logsFollow.exitCode).toBe(0);
        expect(parseItemEvents(JSON.parse(logsFollow.stdout)).map((event) => event.seq)).toEqual([1, 2]);

        const tickHuman = await runCli(home, ["tick"]);
        expect(tickHuman.exitCode).toBe(0);
        expect(tickHuman.stdout).toContain("Tick completed");

        const tickUnknownProject = await runCli(home, ["tick", "--project", "missing-project"]);
        expect(tickUnknownProject.exitCode).toBe(4);

        const removeWithActive = await runCli(home, ["project", "remove", "items-proj"]);
        expect(removeWithActive.exitCode).toBe(5);
        expect(removeWithActive.stderr).toContain("active item");

        const statusResult = await runCli(home, ["status", "--json"]);
        expect(statusResult.exitCode).toBe(0);
        const statusJson = JSON.parse(statusResult.stdout) as {
          runner: { ok: boolean; providers: string[] };
          tick: { lastAt: string | null; lastError: string | null };
          projects: Array<{ slug: string; activeItems: number; queued: number; blocked: number }>;
        };
        expect(statusJson.runner.ok).toBe(true);
        expect(Array.isArray(statusJson.runner.providers)).toBe(true);
        expect(statusJson.tick.lastAt).toBeTruthy();
        expect(statusJson.tick.lastError).toBeNull();
        const projectStatus = statusJson.projects.find((project) => project.slug === "items-proj");
        expect(projectStatus?.activeItems).toBe(0);
        expect(projectStatus?.blocked).toBe(0);
        expect(projectStatus?.queued).toBe(0);

        const doctorResult = await runCli(home, ["doctor", "--json"], { env: { CRISPY_HOME: home } });
        expect(doctorResult.exitCode).toBe(0);
        const doctorJson = JSON.parse(doctorResult.stdout) as {
          checks: Array<{ name: string; ok: boolean; detail: string }>;
        };
        const serverCheck = doctorJson.checks.find((check) => check.name === "server");
        expect(serverCheck?.ok).toBe(true);
        const runnerCheck = doctorJson.checks.find((check) => check.name === "runner");
        expect(runnerCheck?.ok).toBe(true);
        expect(runnerCheck?.detail).toContain("providers:");

        const [tickA, tickB] = await Promise.all([
          fetch(`${info.url}/api/tick`, { method: "POST", headers: authHeaders(info), body: "{}" }),
          fetch(`${info.url}/api/tick`, { method: "POST", headers: authHeaders(info), body: "{}" }),
        ]);
        expect(tickA.status).toBe(200);
        expect(tickB.status).toBe(200);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    120_000,
  );
});
