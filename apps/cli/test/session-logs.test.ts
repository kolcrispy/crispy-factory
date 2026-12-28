import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSessionEvents, type SessionDto, type SessionEventDto } from "@crispy-factory/contracts";

const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = resolve(dirname(cliEntry), "../../..");

async function runWithHome(home: string, args: string[]) {
  const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CRISPY_HOME: home,
      CRISPY_RELEASE_BASE_URL: "off",
      CRISPY_SKIP_AUTOSTART: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function makeSession(
  id: string,
  role: string,
  provider: string,
  status: string,
  startedAt = "2026-12-22T00:00:00.000Z",
): SessionDto {
  return {
    id,
    role,
    provider,
    status,
    headSha: null,
    startedAt,
    lastEventAt: startedAt,
    endedAt: status === "closed" || status === "failed" ? startedAt : null,
    lastError: status === "failed" ? "failed" : null,
  };
}

function makeSessionEvent(
  sessionId: string,
  seq: number,
  type: string,
  payload: unknown,
): SessionEventDto {
  return {
    id: `${sessionId}-event-${seq}`,
    sessionId,
    seq,
    type,
    payloadJson: JSON.stringify(payload),
    payload,
    createdAt: `2026-12-22T00:00:0${seq}.000Z`,
  };
}

function makeFakeItem(id: string, stage: string, sessions: SessionDto[]) {
  const now = "2026-12-22T00:00:00.000Z";
  return {
    id,
    projectId: "proj-1",
    projectSlug: "demo",
    title: "Test item",
    body: "Body",
    type: "feature",
    stage,
    source: "cli",
    issueNumber: null,
    issueUrl: null,
    issueAuthor: null,
    issueTriggerLabels: [],
    issueLabelCleanupStatus: null,
    prAuthor: null,
    prTriggerLabels: [],
    prLabelCleanupStatus: null,
    prReviewPostedHeadSha: null,
    classificationJson: null,
    settingsJson: "{}",
    branchName: null,
    headSha: null,
    prNumber: null,
    prUrl: null,
    prHeadSha: null,
    prHeadObservedAt: null,
    baseBranch: "main",
    specText: null,
    acceptanceJson: "[]",
    reproductionJson: null,
    builderSummary: null,
    builderFeedback: null,
    reviewJson: null,
    checksJson: "[]",
    revisionRounds: 0,
    mergeFailures: 0,
    autoSyncCount: 0,
    attempts: 0,
    nudges: 0,
    resumeAction: null,
    reasonCode: null,
    reason: null,
    note: null,
    mergeSha: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    mergedAt: null,
    finishedAt: null,
    settings: {},
    classification: null,
    acceptance: [],
    reproduction: null,
    review: null,
    checks: [],
    sessions: sessions.map((session) => ({
      id: session.id,
      role: session.role,
      provider: session.provider,
      status: session.status,
    })),
  };
}

function writeServerFile(home: string, port: number): void {
  writeFileSync(
    join(home, "server.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "t".repeat(64) }),
  );
}

describe("session logs CLI", () => {
  test(
    "item logs --session supports human, verbose, raw, json, explicit session, follow, and item show ids",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-session-logs-"));
      const builder = makeSession("sess-build", "builder", "antigravity", "closed");
      const reviewer = makeSession("sess-review", "reviewer", "omp", "failed");
      const sessions = [builder, reviewer];
      const eventsBySession = new Map<string, SessionEventDto[]>([
        [
          builder.id,
          [
            makeSessionEvent(builder.id, 1, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "hello from builder" },
            }),
            makeSessionEvent(builder.id, 2, "agent_thought_chunk", {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "secret thought builder" },
            }),
            makeSessionEvent(builder.id, 3, "tool_call", {
              sessionUpdate: "tool_call",
              toolCallId: "tool-1",
              title: "Run tests",
              status: "completed",
            }),
            makeSessionEvent(builder.id, 4, "permission_request", {
              type: "permission_request",
              sessionUpdate: "permission_request",
              request: { toolCall: { title: "Run" } },
              outcome: "selected",
              selectedOptionId: "allow-1",
            }),
            makeSessionEvent(builder.id, 5, "session_config", {
              provider: "antigravity",
              model: { requested: "m1", applied: "m1" },
              thinking: { requested: "high", applied: "high" },
              warnings: ["careful"],
            }),
            makeSessionEvent(builder.id, 6, "session_state", { status: "closed" }),
            makeSessionEvent(builder.id, 7, "session_turn_end", { stopReason: "end_turn" }),
          ],
        ],
        [
          reviewer.id,
          [
            makeSessionEvent(reviewer.id, 1, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "hello from reviewer" },
            }),
            makeSessionEvent(reviewer.id, 2, "agent_thought_chunk", {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "secret thought reviewer" },
            }),
            makeSessionEvent(reviewer.id, 3, "session_turn_end", {
              stopReason: "error",
              error: "failed review",
            }),
          ],
        ],
      ]);
      const item = makeFakeItem("item-1", "ready", sessions);
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/api/items/item-1/sessions") return Response.json(sessions);
          if (url.pathname === "/api/items/item-1") return Response.json(item);
          if (url.pathname === "/api/items/item-show") {
            return Response.json(makeFakeItem("item-show", "ready", sessions));
          }
          const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
          if (eventsMatch) {
            const sessionId = decodeURIComponent(eventsMatch[1]!);
            const after = Number(url.searchParams.get("after") ?? "0");
            const events = (eventsBySession.get(sessionId) ?? []).filter((event) => event.seq > after);
            return Response.json(events);
          }
          const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
          if (sessionMatch) {
            const sessionId = decodeURIComponent(sessionMatch[1]!);
            const found = sessions.find((session) => session.id === sessionId);
            if (!found) {
              return Response.json(
                { error: { code: "session_not_found", message: "missing" } },
                { status: 404 },
              );
            }
            return Response.json(found);
          }
          return new Response("not found", { status: 404 });
        },
      });
      writeServerFile(home, server.port!);
      try {
        const human = await runWithHome(home, ["item", "logs", "item-1", "--session"]);
        expect(human.exitCode).toBe(0);
        expect(human.stderr).toBe("");
        expect(human.stdout).toContain("sess-build");
        expect(human.stdout).toContain("builder/antigravity/closed");
        expect(human.stdout).toContain("sess-review");
        expect(human.stdout).toContain("reviewer/omp/failed");
        expect(human.stdout).toContain("hello from builder");
        expect(human.stdout).toContain("hello from reviewer");
        expect(human.stdout).toContain("Run tests");
        expect(human.stdout).toContain("allow-1");
        expect(human.stdout).toContain("provider=antigravity");
        expect(human.stdout).toContain("session_state: closed");
        expect(human.stdout).toContain("turn end: end_turn");
        expect(human.stdout).toContain("turn end: error (failed review)");
        expect(human.stdout).not.toContain("secret thought");

        const verbose = await runWithHome(home, [
          "item",
          "logs",
          "item-1",
          "--session",
          "--verbose",
        ]);
        expect(verbose.exitCode).toBe(0);
        expect(verbose.stdout).toContain("secret thought builder");
        expect(verbose.stdout).toContain("secret thought reviewer");

        const raw = await runWithHome(home, ["item", "logs", "item-1", "--session", "--raw"]);
        expect(raw.exitCode).toBe(0);
        expect(raw.stdout).toContain('"sessionUpdate":"agent_message_chunk"');
        expect(raw.stdout).toContain("hello from builder");

        const json = await runWithHome(home, ["item", "logs", "item-1", "--session", "--json"]);
        expect(json.exitCode).toBe(0);
        const jsonEvents = parseSessionEvents(JSON.parse(json.stdout));
        expect(jsonEvents).toHaveLength(10);
        expect(jsonEvents[0]?.sessionId).toBe("sess-build");
        expect(jsonEvents[jsonEvents.length - 1]?.sessionId).toBe("sess-review");

        const explicit = await runWithHome(home, [
          "item",
          "logs",
          "item-1",
          "--session",
          "sess-review",
          "--json",
        ]);
        expect(explicit.exitCode).toBe(0);
        const explicitEvents = parseSessionEvents(JSON.parse(explicit.stdout));
        expect(explicitEvents).toHaveLength(3);
        expect(explicitEvents.every((event) => event.sessionId === "sess-review")).toBe(true);

        const sessionLogs = await runWithHome(home, ["session", "logs", "sess-review", "--json"]);
        expect(sessionLogs.exitCode).toBe(0);
        expect(parseSessionEvents(JSON.parse(sessionLogs.stdout))).toHaveLength(3);

        const sessionLogsHuman = await runWithHome(home, ["session", "logs", "sess-review"]);
        expect(sessionLogsHuman.exitCode).toBe(0);
        expect(sessionLogsHuman.stdout).toContain("hello from reviewer");
        expect(sessionLogsHuman.stdout).not.toContain("secret thought");
        expect(sessionLogsHuman.stdout).not.toContain("hello from builder");

        const itemFollow = await runWithHome(home, [
          "item",
          "logs",
          "item-1",
          "--session",
          "--follow",
          "--json",
        ]);
        expect(itemFollow.exitCode).toBe(0);
        expect(parseSessionEvents(JSON.parse(itemFollow.stdout))).toHaveLength(10);

        const closedFollow = await runWithHome(home, [
          "session",
          "logs",
          "sess-build",
          "--follow",
          "--json",
        ]);
        expect(closedFollow.exitCode).toBe(0);
        expect(parseSessionEvents(JSON.parse(closedFollow.stdout))).toHaveLength(7);

        const failedFollow = await runWithHome(home, [
          "session",
          "logs",
          "sess-review",
          "--follow",
          "--json",
        ]);
        expect(failedFollow.exitCode).toBe(0);
        expect(parseSessionEvents(JSON.parse(failedFollow.stdout))).toHaveLength(3);

        const shown = await runWithHome(home, ["item", "show", "item-show"]);
        expect(shown.exitCode).toBe(0);
        expect(shown.stdout).toContain("sess-build (builder/antigravity/closed)");
        expect(shown.stdout).toContain("sess-review (reviewer/omp/failed)");
      } finally {
        await server.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test(
    "item logs --session --follow crosses builder -> reviewer -> revision with banners and drains until settled",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-session-follow-"));
      const builder = makeSession("sess-builder", "builder", "antigravity", "closed");
      const reviewer = makeSession("sess-reviewer", "reviewer", "omp", "closed");
      const revision = makeSession("sess-revision", "builder", "antigravity", "closed");
      const eventsBySession = new Map<string, SessionEventDto[]>([
        [
          builder.id,
          [
            makeSessionEvent(builder.id, 1, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "builder start" },
            }),
            makeSessionEvent(builder.id, 2, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "builder done" },
            }),
          ],
        ],
        [
          reviewer.id,
          [
            makeSessionEvent(reviewer.id, 1, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "reviewer start" },
            }),
            makeSessionEvent(reviewer.id, 2, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "reviewer done" },
            }),
          ],
        ],
        [
          revision.id,
          [
            makeSessionEvent(revision.id, 1, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "revision start" },
            }),
            makeSessionEvent(revision.id, 2, "agent_message_chunk", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "revision done" },
            }),
          ],
        ],
      ]);
      let itemGets = 0;
      let sessionsCalls = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === "/api/items/item-follow/sessions") {
            sessionsCalls += 1;
            const visible =
              itemGets === 0
                ? [builder]
                : itemGets === 1
                  ? [builder, reviewer]
                  : [builder, reviewer, revision];
            return Response.json(visible);
          }
          if (url.pathname === "/api/items/item-follow") {
            itemGets += 1;
            const stage = itemGets === 1 ? "building" : itemGets === 2 ? "reviewing" : "ready";
            return Response.json(makeFakeItem("item-follow", stage, []));
          }
          const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
          if (eventsMatch) {
            const sessionId = decodeURIComponent(eventsMatch[1]!);
            const after = Number(url.searchParams.get("after") ?? "0");
            const events = (eventsBySession.get(sessionId) ?? []).filter((event) => event.seq > after);
            return Response.json(events);
          }
          const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
          if (sessionMatch) {
            const sessionId = decodeURIComponent(sessionMatch[1]!);
            const found = [builder, reviewer, revision].find((session) => session.id === sessionId);
            return found
              ? Response.json(found)
              : Response.json({ error: { code: "session_not_found", message: "missing" } }, { status: 404 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      writeServerFile(home, server.port!);
      try {
        // Follow polls with a real one-second delay across spawned CLI processes; fake timers cannot span processes.
        const result = await runWithHome(home, [
          "item",
          "logs",
          "item-follow",
          "--session",
          "--follow",
        ]);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("builder start");
        expect(result.stdout).toContain("builder done");
        expect(result.stdout).toContain("reviewer start");
        expect(result.stdout).toContain("reviewer done");
        expect(result.stdout).toContain("revision start");
        expect(result.stdout).toContain("revision done");
        expect(result.stdout.split("builder start").length - 1).toBe(1);
        const builderBanner = result.stdout.indexOf("Session sess-builder");
        const reviewerBanner = result.stdout.indexOf("Session sess-reviewer");
        const revisionBanner = result.stdout.indexOf("Session sess-revision");
        expect(builderBanner).toBeGreaterThanOrEqual(0);
        expect(reviewerBanner).toBeGreaterThan(builderBanner);
        expect(revisionBanner).toBeGreaterThan(reviewerBanner);
        expect(result.stdout.indexOf("builder done")).toBeLessThan(reviewerBanner);
        expect(result.stdout.indexOf("reviewer done")).toBeLessThan(revisionBanner);
        expect(sessionsCalls).toBeGreaterThanOrEqual(4);
        expect(itemGets).toBeGreaterThanOrEqual(4);
      } finally {
        await server.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
