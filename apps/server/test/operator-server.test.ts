import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseItemDto,
  parseItemList,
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

async function waitForFileGone(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (existsSync(path) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  expect(existsSync(path)).toBe(false);
}

async function apiItem(info: ServerFile, id: string) {
  const response = await fetch(`${info.url}/api/items/${id}`, {
    headers: { authorization: `Bearer ${info.token}` },
  });
  expect(response.status).toBe(200);
  return parseItemDto(await response.json());
}

describe("CLI operator controls over HTTP and server restart recovery", () => {
  test(
    "item retry/cancel/cleanup via CLI/API, exit codes, and no item evidence command",
    async () => {
      const base = makeTempBase("crispy-cli-ops-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/ops-proj.git", "main");
      const fakeGh = writeFakeGh(base);
      const prStateFile = join(base, "pr-state.json");
      writeFileSync(
        prStateFile,
        JSON.stringify({
          nextNumber: 5,
          prs: [
            {
              number: 4,
              url: "https://github.com/acme/ops-proj/pull/4",
              state: "OPEN",
              head: "crispy/ops",
              base: "main",
              title: "crispy: Operate me",
              body: "",
              headRefOid: "a".repeat(40),
            },
          ],
        }),
      );
      const port = await getFreePort();
      const proc = spawnServe(home, port, { CRISPY_GH_BIN: fakeGh, FAKE_GH_PR_STATE_FILE: prStateFile });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        const project = await runCli(home, ["project", "add", "--local", repo, "--slug", "ops-proj", "--json"]);
        expect(project.exitCode).toBe(0);

        const added = await runCli(home, [
          "item",
          "add",
          "--project",
          "ops-proj",
          "--title",
          "Operate me",
          "--body",
          "Details",
          "--type",
          "docs",
          "--json",
        ]);
        expect(added.exitCode).toBe(0);
        const item = parseItemDto(JSON.parse(added.stdout));

        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          db.prepare(
            `UPDATE Item SET stage = 'blocked', reason = 'Needs retry', reasonCode = 'pr_publish_failed',
            resumeAction = 'review', nudges = 2, revisionRounds = 1, mergeFailures = 1,
            autoSyncCount = 2,
            attempts = 0, finishedAt = CURRENT_TIMESTAMP, prNumber = 4,
             prUrl = 'https://github.com/acme/ops-proj/pull/4', prHeadSha = ?
             WHERE id = ?`,
          ).run("a".repeat(40), item.id);
        } finally {
          db.close();
        }

        const retriedResult = await runCli(home, ["item", "retry", item.id, "--json"]);
        expect(retriedResult.exitCode).toBe(0);
        const retried = parseItemDto(JSON.parse(retriedResult.stdout));
        expect(retried.stage).toBe("reviewing");
        expect(retried.reason).toBeNull();
        expect(retried.reasonCode).toBeNull();
        expect(retried.resumeAction).toBeNull();
        expect(retried.finishedAt).toBeNull();
        expect(retried.nudges).toBe(0);
        expect(retried.revisionRounds).toBe(0);
        expect(retried.mergeFailures).toBe(0);
        expect(retried.autoSyncCount).toBe(0);
        expect(retried.attempts).toBe(1);
        expect(retried.prNumber).toBe(4);
        expect(retried.prUrl).toBe("https://github.com/acme/ops-proj/pull/4");
        expect(retried.prHeadSha).toBe("a".repeat(40));

        const humanRetry = await runCli(home, ["item", "retry", item.id]);
        expect(humanRetry.exitCode).toBe(5);
        expect(humanRetry.stderr).toContain("item_not_retryable");

        const cleanupActive = await runCli(home, ["item", "cleanup", item.id]);
        expect(cleanupActive.exitCode).toBe(5);
        expect(cleanupActive.stderr).toContain("item_active");

        const cancelledResult = await runCli(home, ["item", "cancel", item.id, "--json"]);
        expect(cancelledResult.exitCode).toBe(0);
        const cancelled = parseItemDto(JSON.parse(cancelledResult.stdout));
        expect(cancelled.stage).toBe("cancelled");
        expect(cancelled.reasonCode).toBe("cancelled_by_user");
        expect(cancelled.finishedAt).not.toBeNull();
        expect(cancelled.prNumber).toBe(4);

        const cancelTerminal = await runCli(home, ["item", "cancel", item.id]);
        expect(cancelTerminal.exitCode).toBe(5);
        expect(cancelTerminal.stderr).toContain("item_not_cancellable");

        const retryCancelled = await runCli(home, ["item", "retry", item.id]);
        expect(retryCancelled.exitCode).toBe(5);
        expect(retryCancelled.stderr).toContain("item_not_retryable");

        const cleanupResult = await runCli(home, ["item", "cleanup", item.id, "--json"]);
        expect(cleanupResult.exitCode).toBe(0);
        const cleaned = parseItemDto(JSON.parse(cleanupResult.stdout));
        expect(cleaned.stage).toBe("cancelled");
        expect(cleaned.prNumber).toBe(4);

        const listed = await runCli(home, ["item", "list", "--project", "ops-proj", "--json"]);
        expect(listed.exitCode).toBe(0);
        expect(parseItemList(JSON.parse(listed.stdout)).map((entry) => entry.id)).toContain(item.id);

        const shown = await runCli(home, ["item", "show", item.id, "--json"]);
        expect(shown.exitCode).toBe(0);
        expect(parseItemDto(JSON.parse(shown.stdout)).stage).toBe("cancelled");

        const unknown = await runCli(home, ["item", "cleanup", "missing-id"]);
        expect(unknown.exitCode).toBe(4);
        expect(unknown.stderr).toContain("item_not_found");

        const evidence = await runCli(home, ["item", "evidence", item.id]);
        expect(evidence.exitCode).not.toBe(0);
        expect(evidence.stdout).not.toContain("Usage: crispy item evidence");

        const repositoryBranch = Bun.spawnSync(["git", "-C", repo, "branch", "--show-current"], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(repositoryBranch.stdout.toString().trim()).toBe("main");

        const health = await fetch(`${info.url}/health`);
        expect(health.status).toBe(200);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );

  test(
    "server restart recovery fails stale sessions, blocks building, keeps reviewing/ready, and resumes review changes once",
    async () => {
      const base = makeTempBase("crispy-restart-recovery-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/restart-proj.git", "main");
      const fakeGh = writeFakeGh(base);
      const port = await getFreePort();
      const proc = spawnServe(home, port, { CRISPY_GH_BIN: fakeGh });
      let restarted: ReturnType<typeof spawnServe> | null = null;
      try {
        const oldInfo = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        expect((await runCli(home, ["project", "add", "--local", repo, "--slug", "restart-proj", "--json"])).exitCode).toBe(0);
        expect(
          (
            await runCli(home, [
              "project",
              "set",
              "restart-proj",
              "issueIntakeEnabled=false",
              "prReviewIntakeEnabled=false",
              "--json",
            ])
          ).exitCode,
        ).toBe(0);
        const addItem = async (title: string) => {
          const result = await runCli(home, [
            "item",
            "add",
            "--project",
            "restart-proj",
            "--title",
            title,
            "--body",
            "Details",
            "--type",
            "docs",
            "--json",
          ]);
          expect(result.exitCode).toBe(0);
          return parseItemDto(JSON.parse(result.stdout));
        };
        const building = await addItem("Building item");
        const reviewing = await addItem("Reviewing item");
        const ready = await addItem("Ready item");
        const builderWorktree = join(home, "worktrees", "restart-proj", building.id, "builder");
        mkdirSync(builderWorktree, { recursive: true });
        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          const projectRow = db.query("SELECT id FROM Project WHERE slug = ?").get("restart-proj") as { id: string };
          const headSha = "a".repeat(40);
          db.prepare(
            `UPDATE Item SET stage = 'building', branchName = ?, baseBranch = 'main' WHERE id = ?`,
          ).run(`crispy/${building.id}`, building.id);
          db.prepare(
            `UPDATE Item SET stage = 'reviewing', headSha = ?, prHeadSha = ?, branchName = ?, baseBranch = 'main',
             revisionRounds = 1, reviewJson = ? WHERE id = ?`,
          ).run(
            headSha,
            headSha,
            `crispy/${reviewing.id}`,
            JSON.stringify({
              verdict: "request_changes",
              headSha,
              summary: "Needs work",
              findings: ["Fix bug"],
              securityConcerns: [],
              provider: "omp",
              sessionId: "old",
              at: new Date().toISOString(),
            }),
            reviewing.id,
          );
          db.prepare("UPDATE Item SET stage = 'ready' WHERE id = ?").run(ready.id);
          db.prepare(
            `INSERT INTO Session (id, projectId, itemId, role, provider, status, worktreePath)
             VALUES (?, ?, ?, 'builder', 'antigravity', 'busy', ?)`,
          ).run(`sess-builder-${building.id}`, projectRow.id, building.id, builderWorktree);
          db.prepare(
            `INSERT INTO Session (id, projectId, itemId, role, provider, status, worktreePath)
             VALUES (?, ?, ?, 'reviewer', 'omp', 'busy', ?)`,
          ).run(
            `sess-reviewer-${reviewing.id}`,
            projectRow.id,
            reviewing.id,
            join(home, "worktrees", "restart-proj", reviewing.id, "review-1"),
          );
        } finally {
          db.close();
        }

        proc.kill();
        await proc.exited;
        await waitForFileGone(join(home, "server.json"));
        expect(existsSync(builderWorktree)).toBe(true);

        const newPort = await getFreePort();
        restarted = spawnServe(home, newPort, { CRISPY_GH_BIN: fakeGh });
        const info = await waitForServerFile(join(home, "server.json"), restarted, `http://127.0.0.1:${newPort}`);

        const dbAfter = new Database(join(home, "crispy.db"));
        try {
          dbAfter.run("PRAGMA busy_timeout = 5000");
          const sessions = dbAfter
            .query("SELECT id, status, lastError, endedAt FROM Session ORDER BY id")
            .all() as Array<{ id: string; status: string; lastError: string | null; endedAt: string | null }>;
          expect(sessions).toHaveLength(2);
          for (const session of sessions) {
            expect(session.status).toBe("failed");
            expect(session.lastError).toBe("server restarted");
            expect(session.endedAt).not.toBeNull();
          }
          const buildingRow = dbAfter
            .query("SELECT stage, reasonCode, resumeAction, finishedAt FROM Item WHERE id = ?")
            .get(building.id) as { stage: string; reasonCode: string | null; resumeAction: string | null; finishedAt: string | null };
          expect(buildingRow).toMatchObject({
            stage: "blocked",
            reasonCode: "session_interrupted",
            resumeAction: "build",
          });
          expect(buildingRow.finishedAt).not.toBeNull();
        } finally {
          dbAfter.close();
        }
        expect(existsSync(builderWorktree)).toBe(true);

        const tickResponse = await fetch(`${info.url}/api/tick`, {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
          body: "{}",
        });
        expect(tickResponse.status).toBe(200);
        const changesAfterTick = await apiItem(info, reviewing.id);
        expect(changesAfterTick.stage).toBe("building");
        expect(changesAfterTick.revisionRounds).toBe(2);
        expect(changesAfterTick.builderFeedback).toContain("Fix bug");
        const readyAfter = await apiItem(info, ready.id);
        expect(readyAfter.stage).toBe("ready");

        const secondTick = await fetch(`${info.url}/api/tick`, {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
          body: "{}",
        });
        expect(secondTick.status).toBe(200);
        const changesAfterSecondTick = await apiItem(info, reviewing.id);
        expect(changesAfterSecondTick.revisionRounds).toBe(2);

        const events = await prismaEvents(home, reviewing.id);
        expect(events.some((event) => event.type === "recovery")).toBe(true);
        expect(events.filter((event) => event.type === "returned_to_builder")).toHaveLength(1);
        expect(oldInfo.token).not.toBe(info.token);
      } finally {
        await shutdownServer(proc).catch(() => { });
        if (restarted) await shutdownServer(restarted).catch(() => { });
        await cleanupPath(base);
      }
    },
    120_000,
  );

  test(
    "item retry/revise feedback works via CLI, files, stdin, and HTTP validation",
    async () => {
      const base = makeTempBase("crispy-operator-feedback-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/feedback-proj.git", "main");
      const fakeGh = writeFakeGh(base);
      const port = await getFreePort();
      const proc = spawnServe(home, port, { CRISPY_GH_BIN: fakeGh });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        expect(
          (await runCli(home, ["project", "add", "--local", repo, "--slug", "feedback-proj", "--json"])).exitCode,
        ).toBe(0);
        expect(
          (
            await runCli(home, [
              "project",
              "set",
              "feedback-proj",
              "issueIntakeEnabled=false",
              "prReviewIntakeEnabled=false",
              "--json",
            ])
          ).exitCode,
        ).toBe(0);

        const blockedBuilderId = randomUUID();
        const rejectedId = randomUUID();
        const retryReviewId = randomUUID();
        const reviseBuilderId = randomUUID();
        const reviseReviewId = randomUUID();
        const readyId = randomUUID();
        const blockedId = randomUUID();
        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          const projectRow = db.query("SELECT id FROM Project WHERE slug = ?").get("feedback-proj") as {
            id: string;
          };
          const insert = db.prepare(
            `INSERT INTO Item (
               id, projectId, title, body, type, stage, updatedAt, specText, reproductionJson,
               builderFeedback, reviewJson, prReviewPostedHeadSha, checksJson, revisionRounds,
               mergeFailures, attempts, nudges, resumeAction, reasonCode, reason, note
             ) VALUES (?, ?, ?, '', ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const finish = db.prepare("UPDATE Item SET finishedAt = CURRENT_TIMESTAMP WHERE id = ?");
          const observe = db.prepare("UPDATE Item SET prHeadObservedAt = CURRENT_TIMESTAMP WHERE id = ?");
          insert.run(
            blockedBuilderId, projectRow.id, "Blocked builder", "bug", "blocked",
            null, null, "old feedback", null, null, "[]", 2, 1, 0, 2,
            "review", "builder_blocked", "Needs input", "old note",
          );
          finish.run(blockedBuilderId);
          insert.run(
            rejectedId, projectRow.id, "Rejected item", "bug", "rejected",
            null, null, null, null, null, "[]", 0, 0, 1, 0,
            null, "not_reproduced", "Not reproducible", null,
          );
          finish.run(rejectedId);
          insert.run(
            retryReviewId, projectRow.id, "Blocked review", "review", "blocked",
            null, null, null, JSON.stringify({ verdict: "pass" }), "a".repeat(40),
            JSON.stringify([{ name: "ci", state: "pass" }]), 1, 1, 0, 1,
            "merge", "merge_conflict", "Conflict", "old note",
          );
          finish.run(retryReviewId);
          observe.run(retryReviewId);
          insert.run(
            reviseBuilderId, projectRow.id, "Ready builder", "feature", "ready",
            "Existing spec", null, null, null, null, "[]", 2, 1, 0, 1,
            "merge", "stale", "Stale", "stale note",
          );
          finish.run(reviseBuilderId);
          insert.run(
            reviseReviewId, projectRow.id, "Ready review", "review", "ready",
            null, null, null, JSON.stringify({ verdict: "pass" }), "b".repeat(40),
            JSON.stringify([{ name: "ci", state: "pass" }]), 1, 1, 1, 1,
            null, null, null, null,
          );
          observe.run(reviseReviewId);
          insert.run(
            readyId, projectRow.id, "Ready idle", "docs", "ready",
            null, null, null, null, null, "[]", 0, 0, 0, 0,
            null, null, null, null,
          );
          insert.run(
            blockedId, projectRow.id, "Blocked idle", "docs", "blocked",
            null, null, null, null, null, "[]", 0, 0, 0, 0,
            "build", "builder_blocked", "Blocked", null,
          );
          finish.run(blockedId);
          db.prepare(
            "UPDATE Item SET autoSyncCount = 2 WHERE id IN (?, ?, ?, ?)",
          ).run(blockedBuilderId, retryReviewId, reviseBuilderId, reviseReviewId);
        } finally {
          db.close();
        }

        const post = async (id: string, action: string, body?: string) => {
          const response = await fetch(`${info.url}/api/items/${id}/${action}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${info.token}`,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body } : {}),
          });
          const parsed = (await response.json()) as { error?: { code?: string } };
          return { status: response.status, code: parsed.error?.code };
        };

        expect(await post(blockedBuilderId, "retry", JSON.stringify({ feedback: "   " }))).toEqual({
          status: 400,
          code: "validation_error",
        });
        expect(
          await post(blockedBuilderId, "retry", JSON.stringify({ feedback: "x".repeat(20_001) })),
        ).toEqual({ status: 400, code: "validation_error" });
        expect(await post(rejectedId, "retry", "{}")).toEqual({
          status: 400,
          code: "validation_error",
        });
        expect(await post(readyId, "retry", "{}")).toEqual({
          status: 409,
          code: "item_not_retryable",
        });
        expect(await post(reviseBuilderId, "revise")).toEqual({
          status: 400,
          code: "validation_error",
        });
        expect(await post(reviseBuilderId, "revise", "{}")).toEqual({
          status: 400,
          code: "validation_error",
        });
        expect(
          await post(blockedId, "revise", JSON.stringify({ feedback: "needs rework" })),
        ).toEqual({ status: 409, code: "item_not_revisable" });

        const retryBlocked = await runCli(home, [
          "item", "retry", blockedBuilderId, "--feedback", "  Try the new path  ", "--json",
        ]);
        expect(retryBlocked.exitCode).toBe(0);
        const retriedBlocked = parseItemDto(JSON.parse(retryBlocked.stdout));
        expect(retriedBlocked.stage).toBe("backlog");
        expect(retriedBlocked.builderFeedback).toBe("Try the new path");
        expect(retriedBlocked.reason).toBeNull();
        expect(retriedBlocked.reasonCode).toBeNull();
        expect(retriedBlocked.resumeAction).toBeNull();
        expect(retriedBlocked.finishedAt).toBeNull();
        expect(retriedBlocked.note).toBeNull();
        expect(retriedBlocked.nudges).toBe(0);
        expect(retriedBlocked.revisionRounds).toBe(0);
        expect(retriedBlocked.mergeFailures).toBe(0);
        expect(retriedBlocked.autoSyncCount).toBe(0);
        expect(retriedBlocked.attempts).toBe(1);
        expect((await prismaEvents(home, blockedBuilderId)).map((event) => event.type)).toContain("retry");

        const noFeedback = await runCli(home, ["item", "retry", rejectedId]);
        expect(noFeedback.exitCode).toBe(2);
        expect(noFeedback.stderr).toContain("validation_error");

        const feedbackFile = join(base, "feedback.txt");
        writeFileSync(feedbackFile, "  Reproduce with empty config  \n");
        const retryRejected = await runCli(home, [
          "item", "retry", rejectedId, "--feedback-file", feedbackFile, "--json",
        ]);
        expect(retryRejected.exitCode).toBe(0);
        const retriedRejected = parseItemDto(JSON.parse(retryRejected.stdout));
        expect(retriedRejected.stage).toBe("backlog");
        expect(retriedRejected.builderFeedback).toBe("Reproduce with empty config");
        expect(retriedRejected.reason).toBeNull();
        expect(retriedRejected.reasonCode).toBeNull();
        expect(retriedRejected.finishedAt).toBeNull();
        expect(retriedRejected.attempts).toBe(2);

        const retryReview = await runCli(
          home,
          ["item", "retry", retryReviewId, "--feedback-file", "-", "--json"],
          { input: "Focus on the retry path\n" },
        );
        expect(retryReview.exitCode).toBe(0);
        const retriedReview = parseItemDto(JSON.parse(retryReview.stdout));
        expect(retriedReview.stage).toBe("reviewing");
        expect(retriedReview.builderFeedback).toBe("Focus on the retry path");
        expect(retriedReview.reviewJson).toBeNull();
        expect(retriedReview.prReviewPostedHeadSha).toBeNull();
        expect(retriedReview.checksJson).toBe("[]");
        expect(retriedReview.prHeadObservedAt).not.toBeNull();
        expect(retriedReview.revisionRounds).toBe(0);
        expect(retriedReview.mergeFailures).toBe(0);
        expect(retriedReview.autoSyncCount).toBe(0);
        expect(retriedReview.nudges).toBe(0);
        expect(retriedReview.attempts).toBe(1);

        const reviseBuilder = await runCli(home, [
          "item", "revise", reviseBuilderId, "--feedback", "Add regression tests", "--json",
        ]);
        expect(reviseBuilder.exitCode).toBe(0);
        const revisedBuilder = parseItemDto(JSON.parse(reviseBuilder.stdout));
        expect(revisedBuilder.stage).toBe("building");
        expect(revisedBuilder.builderFeedback).toBe("Add regression tests");
        expect(revisedBuilder.reason).toBeNull();
        expect(revisedBuilder.reasonCode).toBeNull();
        expect(revisedBuilder.resumeAction).toBeNull();
        expect(revisedBuilder.finishedAt).toBeNull();
        expect(revisedBuilder.note).toBeNull();
        expect(revisedBuilder.revisionRounds).toBe(0);
        expect(revisedBuilder.mergeFailures).toBe(0);
        expect(revisedBuilder.autoSyncCount).toBe(0);
        expect(revisedBuilder.nudges).toBe(0);
        expect(revisedBuilder.attempts).toBe(1);
        expect((await prismaEvents(home, reviseBuilderId)).map((event) => event.type)).toContain(
          "operator_revision",
        );

        const reviseFile = join(base, "revise.txt");
        writeFileSync(reviseFile, "Check the error path\n");
        const reviseReview = await runCli(home, [
          "item", "revise", reviseReviewId, "--feedback-file", reviseFile, "--json",
        ]);
        expect(reviseReview.exitCode).toBe(0);
        const revisedReview = parseItemDto(JSON.parse(reviseReview.stdout));
        expect(revisedReview.stage).toBe("reviewing");
        expect(revisedReview.builderFeedback).toBe("Check the error path");
        expect(revisedReview.reviewJson).toBeNull();
        expect(revisedReview.prReviewPostedHeadSha).toBeNull();
        expect(revisedReview.checksJson).toBe("[]");
        expect(revisedReview.prHeadObservedAt).not.toBeNull();
        expect(revisedReview.revisionRounds).toBe(0);
        expect(revisedReview.mergeFailures).toBe(0);
        expect(revisedReview.autoSyncCount).toBe(0);
        expect(revisedReview.nudges).toBe(0);
        expect(revisedReview.attempts).toBe(2);

        const retryReady = await runCli(home, ["item", "retry", readyId]);
        expect(retryReady.exitCode).toBe(5);
        expect(retryReady.stderr).toContain("item_not_retryable");

        const reviseBlocked = await runCli(home, [
          "item", "revise", blockedId, "--feedback", "nope",
        ]);
        expect(reviseBlocked.exitCode).toBe(5);
        expect(reviseBlocked.stderr).toContain("item_not_revisable");

        const mutuallyExclusive = await runCli(home, [
          "item", "retry", blockedBuilderId, "--feedback", "a", "--feedback-file", feedbackFile,
        ]);
        expect(mutuallyExclusive.exitCode).toBe(2);
        expect(mutuallyExclusive.stderr).toContain("Use either --feedback or --feedback-file");

        const missingFeedback = await runCli(home, ["item", "revise", reviseBuilderId]);
        expect(missingFeedback.exitCode).toBe(2);
        expect(missingFeedback.stderr).toContain("Either --feedback or --feedback-file is required");
      } finally {
        await shutdownServer(proc).catch(() => { });
        await cleanupPath(base);
      }
    },
    120_000,
  );
});

async function prismaEvents(home: string, itemId: string): Promise<Array<{ type: string }>> {
  const db = new Database(join(home, "crispy.db"));
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return db.query("SELECT type FROM ItemEvent WHERE itemId = ? ORDER BY seq ASC").all(itemId) as Array<{
      type: string;
    }>;
  } finally {
    db.close();
  }
}

describe("runner process crash recovery", () => {
  test(
    "runner exit marks active sessions failed, blocks building items, and keeps ready items",
    async () => {
      const base = makeTempBase("crispy-runner-crash-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/crash-proj.git", "main");
      const marker = join(base, "crash.marker");
      const fakeRunner = join(base, "crash-runner.ts");
      writeFileSync(
        fakeRunner,
        `#!/usr/bin/env bun
import { existsSync, rmSync } from "node:fs";
const marker = process.env.FAKE_RUNNER_CRASH_MARKER;
setInterval(() => {
  if (marker && existsSync(marker)) {
    rmSync(marker, { force: true });
    process.exit(9);
  }
}, 50);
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
      if (message.method === "providers.list") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { providers: [] } }) + "\\n");
      } else if (message.method === "shutdown") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }) + "\\n");
        process.exit(0);
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
      );
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_RUNNER_ENTRY: fakeRunner,
        FAKE_RUNNER_CRASH_MARKER: marker,
      });
      try {
        const info = await waitForServerFile(join(home, "server.json"), proc, `http://127.0.0.1:${port}`);
        const db = new Database(join(home, "crispy.db"));
        const projectId = randomUUID();
        const buildingId = randomUUID();
        const readyId = randomUUID();
        const sessionId = randomUUID();
        try {
          db.run("PRAGMA busy_timeout = 5000");
          db.prepare(
            `INSERT INTO Project (id, slug, name, kind, repoPath, remoteUrl, githubOwner, githubRepo, defaultBranch, updatedAt)
             VALUES (?, 'crash-proj', 'Crash', 'local', ?, 'https://github.com/acme/crash-proj.git', 'acme', 'crash-proj', 'main', CURRENT_TIMESTAMP)`,
          ).run(projectId, repo);
          const insertItem = db.prepare(
            `INSERT INTO Item (id, projectId, title, body, type, stage, updatedAt)
             VALUES (?, ?, ?, '', 'docs', ?, CURRENT_TIMESTAMP)`,
          );
          insertItem.run(buildingId, projectId, "Building", "building");
          insertItem.run(readyId, projectId, "Ready", "ready");
          db.prepare(
            `INSERT INTO Session (id, projectId, itemId, role, provider, status)
             VALUES (?, ?, ?, 'builder', 'antigravity', 'busy')`,
          ).run(sessionId, projectId, buildingId);
        } finally {
          db.close();
        }

        writeFileSync(marker, "crash");
        const deadline = Date.now() + 8000;
        let blocked = false;
        while (Date.now() < deadline) {
          const response = await fetch(`${info.url}/api/items/${buildingId}`, {
            headers: { authorization: `Bearer ${info.token}` },
          });
          if (response.status === 200) {
            const item = parseItemDto(await response.json());
            if (item.stage === "blocked") {
              blocked = true;
              break;
            }
          }
          await Bun.sleep(100);
        }
        expect(blocked).toBe(true);
        const blockedItem = await apiItem(info, buildingId);
        expect(blockedItem.reasonCode).toBe("session_interrupted");
        expect(blockedItem.resumeAction).toBe("build");
        const readyItem = await apiItem(info, readyId);
        expect(readyItem.stage).toBe("ready");

        const dbAfter = new Database(join(home, "crispy.db"));
        try {
          dbAfter.run("PRAGMA busy_timeout = 5000");
          const session = dbAfter
            .query("SELECT status, lastError, endedAt FROM Session WHERE id = ?")
            .get(sessionId) as { status: string; lastError: string | null; endedAt: string | null };
          expect(session.status).toBe("failed");
          expect(session.lastError).toContain("runner exited (9)");
          expect(session.endedAt).not.toBeNull();
        } finally {
          dbAfter.close();
        }
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );
});

describe("offline audit guards", () => {
  test("no item evidence command is exposed", async () => {
    const base = makeTempBase("crispy-audit-");
    try {
      const proc = Bun.spawn([process.execPath, "apps/cli/src/index.ts", "item", "evidence"], {
        cwd: process.cwd(),
        env: { ...process.env, CRISPY_HOME: join(base, "home") },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).not.toBe(0);
      expect(stdout + stderr).not.toContain("Usage: crispy item evidence");
      expect(stdout + stderr).toContain("evidence");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
