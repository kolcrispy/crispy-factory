import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  parseErrorResponse,
  parseSessionDto,
  parseSessionEvents,
  parseSessionList,
  type ServerFile,
} from "@crispy-factory/contracts";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import {
  cleanupPath,
  getFreePort,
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

describe("session logs API and CLI integration", () => {
  test(
    "lists item sessions chronologically, serves session metadata/events with validation and 404s, and streams logs via CLI",
    async () => {
      const base = makeTempBase("crispy-session-api-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const dbPath = join(home, "crispy.db");
      await runMigrations(dbPath);
      const prisma = createPrismaClient(dbPath);
      await configureSqlite(prisma);
      let itemId: string;
      let builderId: string;
      let reviewerId: string;
      try {
        const project = await prisma.project.create({
          data: {
            slug: "session-api",
            name: "Session API",
            kind: "local",
            repoPath: base,
            remoteUrl: "https://github.com/acme/session-api.git",
            githubOwner: "acme",
            githubRepo: "session-api",
            defaultBranch: "main",
          },
        });
        const item = await prisma.item.create({
          data: { projectId: project.id, title: "Live logs", body: "", stage: "ready" },
        });
        itemId = item.id;

        const reviewer = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: item.id,
            role: "reviewer",
            provider: "omp",
            status: "failed",
            headSha: null,
            startedAt: new Date("2026-12-20T10:05:00.000Z"),
            lastEventAt: new Date("2026-12-20T10:05:30.000Z"),
            endedAt: new Date("2026-12-20T10:05:30.000Z"),
            lastError: "reviewer failed",
          },
        });
        const builder = await prisma.session.create({
          data: {
            projectId: project.id,
            itemId: item.id,
            role: "builder",
            provider: "antigravity",
            status: "closed",
            headSha: "a".repeat(40),
            startedAt: new Date("2026-12-20T10:00:00.000Z"),
            lastEventAt: new Date("2026-12-20T10:02:00.000Z"),
            endedAt: new Date("2026-12-20T10:02:00.000Z"),
            lastError: "builder finished",
          },
        });
        builderId = builder.id;
        reviewerId = reviewer.id;

        await prisma.sessionEvent.createMany({
          data: [
            {
              sessionId: builder.id,
              seq: 1,
              type: "agent_message_chunk",
              payloadJson: JSON.stringify({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "builder message" },
              }),
              createdAt: new Date("2026-12-20T10:00:10.000Z"),
            },
            {
              sessionId: builder.id,
              seq: 2,
              type: "session_turn_end",
              payloadJson: JSON.stringify({ stopReason: "end_turn" }),
              createdAt: new Date("2026-12-20T10:02:00.000Z"),
            },
            {
              sessionId: reviewer.id,
              seq: 1,
              type: "agent_message_chunk",
              payloadJson: JSON.stringify({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "reviewer message" },
              }),
              createdAt: new Date("2026-12-20T10:05:10.000Z"),
            },
            {
              sessionId: reviewer.id,
              seq: 2,
              type: "session_state",
              payloadJson: JSON.stringify({ status: "failed" }),
              createdAt: new Date("2026-12-20T10:05:30.000Z"),
            },
          ],
        });
      } finally {
        await prisma.$disconnect();
      }

      const fakeGh = writeFakeGh(base);
      const port = await getFreePort();
      const proc = spawnServe(home, port, { CRISPY_GH_BIN: fakeGh });
      const cliEnv = { CRISPY_RELEASE_BASE_URL: "off", CRISPY_SKIP_AUTOSTART: "1" };
      try {
        const info = await waitForServerFile(
          join(home, "server.json"),
          proc,
          `http://127.0.0.1:${port}`,
        );
        const get = (path: string, authorized = true) =>
          fetch(new URL(path, info.url), {
            headers: authorized ? authHeaders(info) : {},
          });

        const unauthorized = await get(`/api/sessions/${builderId}`, false);
        expect(unauthorized.status).toBe(401);

        const sessionsResponse = await get(`/api/items/${itemId}/sessions`);
        expect(sessionsResponse.status).toBe(200);
        const sessions = parseSessionList(await sessionsResponse.json());
        expect(sessions.map((session) => session.id)).toEqual([builderId, reviewerId]);
        expect(sessions[0]!).toEqual({
          id: builderId,
          role: "builder",
          provider: "antigravity",
          status: "closed",
          headSha: "a".repeat(40),
          startedAt: "2026-12-20T10:00:00.000Z",
          lastEventAt: "2026-12-20T10:02:00.000Z",
          endedAt: "2026-12-20T10:02:00.000Z",
          lastError: "builder finished",
        });
        expect(sessions[1]).toMatchObject({
          id: reviewerId,
          headSha: null,
          lastError: "reviewer failed",
          startedAt: "2026-12-20T10:05:00.000Z",
        });

        const sessionsMissing = await get("/api/items/does-not-exist/sessions");
        expect(sessionsMissing.status).toBe(404);
        expect(parseErrorResponse(await sessionsMissing.json()).error.code).toBe("item_not_found");

        const sessionResponse = await get(`/api/sessions/${builderId}`);
        expect(sessionResponse.status).toBe(200);
        expect(parseSessionDto(await sessionResponse.json())).toEqual(sessions[0]!);

        const sessionMissing = await get("/api/sessions/does-not-exist");
        expect(sessionMissing.status).toBe(404);
        expect(parseErrorResponse(await sessionMissing.json()).error.code).toBe("session_not_found");

        const eventsResponse = await get(`/api/sessions/${builderId}/events`);
        expect(eventsResponse.status).toBe(200);
        const events = parseSessionEvents(await eventsResponse.json());
        expect(events.map((event) => event.seq)).toEqual([1, 2]);
        expect(events[0]).toMatchObject({
          sessionId: builderId,
          type: "agent_message_chunk",
          payload: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "builder message" },
          },
        });
        expect(events[0]!.payloadJson).toBe(
          JSON.stringify({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "builder message" },
          }),
        );
        expect(events[1]).toMatchObject({
          type: "session_turn_end",
          payload: { stopReason: "end_turn" },
        });

        const afterOneResponse = await get(`/api/sessions/${builderId}/events?after=1`);
        expect(afterOneResponse.status).toBe(200);
        expect(parseSessionEvents(await afterOneResponse.json()).map((event) => event.seq)).toEqual([
          2,
        ]);
        const afterTwoResponse = await get(`/api/sessions/${builderId}/events?after=2`);
        expect(parseSessionEvents(await afterTwoResponse.json())).toEqual([]);
        for (const invalid of ["-1", "abc", "1.5"]) {
          const response = await get(`/api/sessions/${builderId}/events?after=${invalid}`);
          expect(response.status).toBe(400);
        }
        const eventsMissing = await get("/api/sessions/does-not-exist/events");
        expect(eventsMissing.status).toBe(404);

        const shown = await runCli(home, ["item", "show", itemId], { env: cliEnv });
        expect(shown.exitCode).toBe(0);
        expect(shown.stdout).toContain(`${builderId} (builder/antigravity/closed)`);
        expect(shown.stdout).toContain(`${reviewerId} (reviewer/omp/failed)`);

        const itemFollow = await runCli(
          home,
          ["item", "logs", itemId, "--session", "--follow", "--json"],
          { env: cliEnv },
        );
        expect(itemFollow.exitCode).toBe(0);
        const itemLogEvents = parseSessionEvents(JSON.parse(itemFollow.stdout));
        expect(itemLogEvents.map((event) => `${event.sessionId}:${event.seq}`)).toEqual([
          `${builderId}:1`,
          `${builderId}:2`,
          `${reviewerId}:1`,
          `${reviewerId}:2`,
        ]);

        const builderFollow = await runCli(
          home,
          ["session", "logs", builderId, "--follow", "--json"],
          { env: cliEnv },
        );
        expect(builderFollow.exitCode).toBe(0);
        expect(parseSessionEvents(JSON.parse(builderFollow.stdout)).map((event) => event.seq)).toEqual([
          1, 2,
        ]);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    60_000,
  );
});
