import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  JsonRpcNotification,
  ProviderInfo,
  SessionAppliedConfig,
} from "@crispy-factory/contracts";
import { configureSqlite, createPrismaClient } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { SESSION_EVENT_MAX_CHARS, SESSION_EVENT_MAX_COUNT } from "../src/sessions/events";
import { selectProvider } from "../src/sessions/provider-selection";
import { SessionService, type SessionRunner } from "../src/sessions/service";
import { cleanupPath, makeTempBase } from "./test-helpers";

class FakeSessionRunner implements SessionRunner {
  providerDetails: ProviderInfo[];
  calls: Array<{ method: string; params: unknown }> = [];
  failProviders = new Set<string>();
  failMessages = new Map<string, string>();
  appliedConfig?: SessionAppliedConfig;

  constructor(details: ProviderInfo[]) {
    this.providerDetails = details;
  }

  getProviderDetails(): ProviderInfo[] {
    return this.providerDetails;
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (method === "session.start") {
      const startParams = params as { sessionId: string; provider: string };
      if (this.failProviders.has(startParams.provider)) {
        throw new Error(
          this.failMessages.get(startParams.provider) ?? `${startParams.provider} failed to start`,
        );
      }
      return {
        acpSessionId: `acp-${startParams.provider}`,
        ...(this.appliedConfig ? { appliedConfig: this.appliedConfig } : {}),
      } as T;
    }
    if (method === "session.prompt") return { accepted: true } as T;
    if (method === "session.cancel" || method === "session.stop") return { ok: true } as T;
    throw new Error(`Unexpected runner method: ${method}`);
  }
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("Expected promise to reject");
}

const bothInstalled: ProviderInfo[] = [
  { id: "antigravity", command: "agy", installed: true },
  { id: "omp", command: "omp", installed: true },
];

describe("provider selection", () => {
  test("builder auto picks least-busy installed with antigravity tie-break", () => {
    expect(
      selectProvider({
        role: "builder",
        preference: "auto",
        installed: ["antigravity", "omp"],
        busyCounts: { antigravity: 2, omp: 1 },
      }).provider,
    ).toBe("omp");
    expect(
      selectProvider({
        role: "builder",
        preference: "auto",
        installed: ["antigravity", "omp"],
        busyCounts: { antigravity: 1, omp: 1 },
      }).provider,
    ).toBe("antigravity");
    expect(
      selectProvider({
        role: "builder",
        preference: "auto",
        installed: ["omp", "antigravity"],
        busyCounts: {},
      }).provider,
    ).toBe("antigravity");
    expect(selectProvider({ role: "builder", preference: "auto", installed: ["omp"] }).provider).toBe("omp");
  });

  test("explicit unavailable provider falls back with a note, or waits when none installed", () => {
    const fallback = selectProvider({
      role: "builder",
      preference: "omp",
      installed: ["antigravity"],
    });
    expect(fallback.provider).toBe("antigravity");
    expect(fallback.fallback).toBe(true);
    expect(fallback.note).toContain("omp");
    expect(fallback.note).toContain("antigravity");

    const waiting = selectProvider({ role: "builder", preference: "auto", installed: [] });
    expect(waiting.provider).toBeNull();
    expect(waiting.waiting).toBe(true);
    expect(waiting.note).toBe("waiting for provider");

    const explicitWaiting = selectProvider({ role: "reviewer", preference: "antigravity", installed: [] });
    expect(explicitWaiting.provider).toBeNull();
    expect(explicitWaiting.waiting).toBe(true);
  });

  test("reviewer auto prefers a different provider from the builder when installed", () => {
    expect(
      selectProvider({
        role: "reviewer",
        preference: "auto",
        installed: ["antigravity", "omp"],
        busyCounts: { antigravity: 0, omp: 10 },
        builderProvider: "antigravity",
      }).provider,
    ).toBe("omp");
    expect(
      selectProvider({
        role: "reviewer",
        preference: "auto",
        installed: ["antigravity", "omp"],
        busyCounts: { antigravity: 5, omp: 1 },
        builderProvider: "omp",
      }).provider,
    ).toBe("antigravity");
    expect(
      selectProvider({
        role: "reviewer",
        preference: "auto",
        installed: ["antigravity"],
        builderProvider: "antigravity",
      }).provider,
    ).toBe("antigravity");
  });
});

describe("SessionService", () => {
  test(
    "starts sessions with provider selection/fallback, persists notifications safely, and enforces event limits",
    async () => {
      const base = makeTempBase("crispy-sessions-");
      const dbPath = join(base, "crispy.db");
      await runMigrations(dbPath);
      const prisma = createPrismaClient(dbPath);
      await configureSqlite(prisma);
      try {
        const project = await prisma.project.create({
          data: {
            slug: "session-proj",
            name: "Session Project",
            kind: "local",
            repoPath: base,
            remoteUrl: "https://github.com/acme/session-proj.git",
            githubOwner: "acme",
            githubRepo: "session-proj",
            defaultBranch: "main",
          },
        });
        const cwd = join(base, "worktree");
        mkdirSync(cwd, { recursive: true });

        const runner = new FakeSessionRunner(bothInstalled);
        const service = new SessionService({ prisma, runner });

        const first = await service.startSession({
          projectId: project.id,
          role: "builder",
          cwd,
        });
        expect(first.provider).toBe("antigravity");
        expect(first.acpSessionId).toBe("acp-antigravity");
        expect(first.session.status).toBe("idle");
        expect(first.session.acpSessionId).toBe("acp-antigravity");
        const firstStartCall = runner.calls.find((call) => call.method === "session.start");
        expect(firstStartCall?.params).toMatchObject({
          sessionId: first.session.id,
          provider: "antigravity",
          cwd,
          mcpServers: [],
        });

        await prisma.session.update({ where: { id: first.session.id }, data: { status: "busy" } });
        const second = await service.startSession({ projectId: project.id, role: "builder", cwd });
        expect(second.provider).toBe("omp");

        expect(await service.prompt(first.session.id, "do the work")).toEqual({ accepted: true });
        expect(await service.cancel(first.session.id)).toEqual({ ok: true });
        expect(await service.stop(first.session.id)).toEqual({ ok: true });
        const stopped = await prisma.session.findUniqueOrThrow({ where: { id: first.session.id } });
        expect(stopped.status).toBe("closed");
        expect(stopped.endedAt).not.toBeNull();

        const project2 = await prisma.project.create({
          data: {
            slug: "retry-proj",
            name: "Retry Project",
            kind: "local",
            repoPath: base,
            remoteUrl: "https://github.com/acme/retry-proj.git",
            githubOwner: "acme",
            githubRepo: "retry-proj",
            defaultBranch: "main",
          },
        });
        const retryRunner = new FakeSessionRunner(bothInstalled);
        retryRunner.failProviders.add("antigravity");
        retryRunner.failMessages.set("antigravity", 'Model "missing" is not available');
        retryRunner.appliedConfig = {
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
          thinking: { requested: "high", applied: "medium" },
          warnings: ['Thinking level "high" is not available; using "medium" instead'],
        };
        const retryService = new SessionService({ prisma, runner: retryRunner });
        const retried = await retryService.startSession({
          projectId: project2.id,
          role: "builder",
          cwd,
          model: "gemini-4-neon",
          thinking: "high",
        });
        expect(retried.provider).toBe("omp");
        expect(retried.session.provider).toBe("omp");
        expect(retried.acpSessionId).toBe("acp-omp");
        expect(retried.note).toContain("antigravity");
        expect(retried.note).toContain("falling back to omp");
        expect(retried.note).toContain('using "medium"');
        const retryCalls = retryRunner.calls.filter((call) => call.method === "session.start");
        expect(retryCalls).toHaveLength(2);
        expect(retryCalls.map((call) => (call.params as { provider: string }).provider)).toEqual([
          "antigravity",
          "omp",
        ]);
        expect(new Set(retryCalls.map((call) => (call.params as { sessionId: string }).sessionId)).size).toBe(1);
        for (const call of retryCalls) {
          expect(call.params).toMatchObject({ model: "gemini-4-neon", thinking: "high" });
        }
        const retryConfigEvents = await prisma.sessionEvent.findMany({
          where: { sessionId: retried.session.id, type: "session_config" },
        });
        expect(retryConfigEvents).toHaveLength(1);
        expect(JSON.parse(retryConfigEvents[0]!.payloadJson)).toMatchObject({
          provider: "omp",
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
          thinking: { requested: "high", applied: "medium" },
          warnings: [
            expect.stringContaining("falling back to omp"),
            expect.stringContaining('using "medium"'),
          ],
        });

        const modelFailRunner = new FakeSessionRunner(bothInstalled);
        modelFailRunner.failProviders.add("antigravity");
        modelFailRunner.failMessages.set("antigravity", 'Model "nope" is not available');
        const modelFailService = new SessionService({ prisma, runner: modelFailRunner });
        const modelFailError = await captureError(
          modelFailService.startSession({
            projectId: project2.id,
            role: "builder",
            providerPreference: "antigravity",
            cwd,
            model: "nope",
          }),
        );
        expect(modelFailError.message).toContain('Model "nope" is not available');
        const failedModelSession = await prisma.session.findFirstOrThrow({
          where: { projectId: project2.id, status: "failed" },
          orderBy: { startedAt: "desc" },
        });
        expect(failedModelSession.lastError).toContain('Model "nope" is not available');

        const item = await prisma.item.create({
          data: { projectId: project2.id, title: "Fallback item", body: "" },
        });
        const fallbackRunner = new FakeSessionRunner([
          { id: "antigravity", command: "agy", installed: false },
          { id: "omp", command: "omp", installed: true },
        ]);
        fallbackRunner.appliedConfig = {
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
          thinking: { requested: "auto", applied: "off" },
          warnings: ['Thinking level "auto" is not supported; keeping current level "off"'],
        };
        const fallbackService = new SessionService({ prisma, runner: fallbackRunner });
        const fallback = await fallbackService.startSession({
          projectId: project2.id,
          itemId: item.id,
          role: "builder",
          providerPreference: "antigravity",
          cwd,
          model: "gemini-4-neon",
          thinking: "auto",
        });
        expect(fallback.provider).toBe("omp");
        expect(fallback.note).toContain("antigravity");
        expect(fallback.note).toContain("omp");
        expect(fallback.note).toContain("Thinking level");
        const updatedItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(updatedItem.note).toBe(fallback.note ?? null);
        const fallbackStartCall = fallbackRunner.calls.find((call) => call.method === "session.start");
        expect(fallbackStartCall?.params).toMatchObject({
          model: "gemini-4-neon",
          thinking: "auto",
        });
        const fallbackConfigEvent = await prisma.sessionEvent.findFirstOrThrow({
          where: { sessionId: fallback.session.id, type: "session_config" },
        });
        expect(JSON.parse(fallbackConfigEvent.payloadJson)).toMatchObject({
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
          thinking: { requested: "auto", applied: "off" },
          warnings: ['Thinking level "auto" is not supported; keeping current level "off"'],
        });

        const noneRunner = new FakeSessionRunner([
          { id: "antigravity", command: "agy", installed: false },
          { id: "omp", command: "omp", installed: false },
        ]);
        const noneService = new SessionService({ prisma, runner: noneRunner });
        const noProviderError = await captureError(
          noneService.startSession({ projectId: project2.id, itemId: item.id, role: "builder", cwd }),
        );
        expect(noProviderError.message).toContain("waiting for provider");
        const waitingItem = await prisma.item.findUniqueOrThrow({ where: { id: item.id } });
        expect(waitingItem.note).toBe("waiting for provider");

        const eventSession = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "antigravity", status: "busy" },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.update",
          params: {
            sessionId: eventSession.id,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
          },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.update",
          params: {
            sessionId: eventSession.id,
            update: {
              sessionUpdate: "tool_call_update",
              toolCall: {
                rawInput: {
                  headers: [{ name: "Authorization", value: "Bearer super-secret-token" }],
                  token: "ghp_shouldnotappear",
                  note: "keep Bearer abc.def visible? no",
                },
              },
            },
          },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.update",
          params: {
            sessionId: eventSession.id,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(30_000) } },
          },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: eventSession.id, status: "busy" },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.turnEnd",
          params: { sessionId: eventSession.id, stopReason: "error", error: "turn failed" },
        });
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: eventSession.id, status: "closed" },
        });

        const events = await prisma.sessionEvent.findMany({
          where: { sessionId: eventSession.id },
          orderBy: { seq: "asc" },
        });
        expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
        expect(events[0]?.type).toBe("agent_message_chunk");
        expect(JSON.parse(events[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "hello" },
        });
        expect(events[1]?.type).toBe("tool_call_update");
        expect(events[1]?.payloadJson).not.toContain("super-secret-token");
        expect(events[1]?.payloadJson).not.toContain("ghp_shouldnotappear");
        expect(events[1]?.payloadJson).not.toContain("abc.def");
        expect(events[1]?.payloadJson.toLowerCase()).not.toContain("authorization");
        expect(events[1]?.payloadJson).toContain("[redacted]");
        expect(events[2]?.type).toBe("truncated");
        expect(events[2]!.payloadJson.length).toBeLessThanOrEqual(SESSION_EVENT_MAX_CHARS);
        const truncatedPayload = JSON.parse(events[2]!.payloadJson) as {
          truncated?: boolean;
          originalType?: string;
        };
        expect(truncatedPayload.truncated).toBe(true);
        expect(truncatedPayload.originalType).toBe("agent_message_chunk");
        expect(events.map((event) => event.type)).toContain("session_state");
        expect(events.map((event) => event.type)).toContain("session_turn_end");

        const finalEventSession = await prisma.session.findUniqueOrThrow({ where: { id: eventSession.id } });
        expect(finalEventSession.status).toBe("closed");
        expect(finalEventSession.endedAt).not.toBeNull();
        expect(finalEventSession.lastError).toBe("turn failed");
        expect(finalEventSession.lastEventAt).not.toBeNull();

        const cappedSession = await prisma.session.create({
          data: { projectId: project.id, role: "reviewer", provider: "omp", status: "busy" },
        });
        const cappedService = new SessionService({ prisma, runner, maxEventsPerSession: 3 });
        const updateNotification = (index: number): JsonRpcNotification => ({
          jsonrpc: "2.0",
          method: "session.update",
          params: {
            sessionId: cappedSession.id,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-1",
              status: `event-${index}`,
            },
          },
        });
        for (let index = 0; index < 6; index += 1) {
          await cappedService.handleNotification(updateNotification(index));
        }
        const cappedEvents = await prisma.sessionEvent.findMany({
          where: { sessionId: cappedSession.id },
          orderBy: { seq: "asc" },
        });
        expect(cappedEvents.map((event) => event.seq)).toEqual([1, 2, 3]);
        expect(cappedEvents[2]?.type).toBe("truncated");
        const capPayload = JSON.parse(cappedEvents[2]!.payloadJson) as { reason?: string; limit?: number };
        expect(capPayload.reason).toBe("max_events");
        expect(capPayload.limit).toBe(3);
        expect(SESSION_EVENT_MAX_COUNT).toBe(2000);
        expect(SESSION_EVENT_MAX_CHARS).toBe(20_000);
      } finally {
        await prisma.$disconnect();
        await cleanupPath(base);
      }
    },
    60_000,
  );
});

describe("SessionService chunk coalescing", () => {
  async function setup(options: { maxEventChars?: number; maxEventsPerSession?: number } = {}) {
    const base = makeTempBase("crispy-coalesce-");
    const dbPath = join(base, "crispy.db");
    await runMigrations(dbPath);
    const prisma = createPrismaClient(dbPath);
    await configureSqlite(prisma);
    const project = await prisma.project.create({
      data: {
        slug: "coalesce-proj",
        name: "Coalesce Project",
        kind: "local",
        repoPath: base,
        remoteUrl: "https://github.com/acme/coalesce-proj.git",
        githubOwner: "acme",
        githubRepo: "coalesce-proj",
        defaultBranch: "main",
      },
    });
    const runner = new FakeSessionRunner(bothInstalled);
    const service = new SessionService({
      prisma,
      runner,
      ...(options.maxEventChars !== undefined ? { maxEventChars: options.maxEventChars } : {}),
      ...(options.maxEventsPerSession !== undefined
        ? { maxEventsPerSession: options.maxEventsPerSession }
        : {}),
    });
    return { base, prisma, project, service };
  }

  test(
    "coalesces consecutive same-type text chunks and flushes on type change, turnEnd, and session state",
    async () => {
      const { base, prisma, project, service } = await setup();
      try {
        const session = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "antigravity", status: "busy" },
        });
        const update = (payload: unknown): JsonRpcNotification => ({
          jsonrpc: "2.0",
          method: "session.update",
          params: { sessionId: session.id, update: payload },
        });
        await service.handleNotification(
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hel" } }),
        );
        await service.handleNotification(
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo " } }),
        );
        await service.handleNotification(
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Bearer super-secret-token" },
          }),
        );
        await service.handleNotification(
          update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" }),
        );
        await service.handleNotification(
          update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } }),
        );
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.turnEnd",
          params: { sessionId: session.id, stopReason: "end_turn" },
        });
        await service.handleNotification(
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before state" } }),
        );
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: session.id, status: "closed" },
        });

        const events = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(events.map((event) => event.type)).toEqual([
          "agent_message_chunk",
          "tool_call_update",
          "agent_thought_chunk",
          "session_turn_end",
          "agent_message_chunk",
          "session_state",
        ]);
        expect(JSON.parse(events[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "hello Bearer [redacted]" },
        });
        expect(events[0]!.payloadJson).not.toContain("super-secret-token");
        expect(JSON.parse(events[2]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "thinking" },
        });
        expect(JSON.parse(events[4]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "before state" },
        });
        expect(JSON.parse(events[5]!.payloadJson)).toEqual({ status: "closed" });
      } finally {
        await prisma.$disconnect();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "flushes on debounce, stop/cancel, and size limits while keeping existing events immutable",
    async () => {
      const { base, prisma, project, service } = await setup();
      try {
        const session = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "antigravity", status: "busy" },
        });
        const update = (sessionId: string, payload: unknown): JsonRpcNotification => ({
          jsonrpc: "2.0",
          method: "session.update",
          params: { sessionId, update: payload },
        });
        await service.handleNotification(
          update(session.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "debounced" },
          }),
        );
        // Debounce is a real 250ms timer around async Prisma writes; fake timers cannot drive DB I/O.
        const deadline = Date.now() + 2000;
        let events = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        while (events.length === 0 && Date.now() < deadline) {
          await Bun.sleep(50);
          events = await prisma.sessionEvent.findMany({
            where: { sessionId: session.id },
            orderBy: { seq: "asc" },
          });
        }
        expect(events).toHaveLength(1);
        expect(JSON.parse(events[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "debounced" },
        });
        const firstId = events[0]!.id;
        const firstPayload = events[0]!.payloadJson;

        await service.handleNotification(
          update(session.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "second" },
          }),
        );
        await service.handleNotification({
          jsonrpc: "2.0",
          method: "session.state",
          params: { sessionId: session.id, status: "idle" },
        });
        events = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        expect(events[0]!.id).toBe(firstId);
        expect(events[0]!.payloadJson).toBe(firstPayload);
        expect(events.map((event) => event.type)).toEqual([
          "agent_message_chunk",
          "agent_message_chunk",
          "session_state",
        ]);
        expect(JSON.parse(events[1]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "second" },
        });

        const stopSession = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "omp", status: "busy" },
        });
        await service.handleNotification(
          update(stopSession.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "before stop" },
          }),
        );
        await service.stop(stopSession.id);
        const stopEvents = await prisma.sessionEvent.findMany({
          where: { sessionId: stopSession.id },
          orderBy: { seq: "asc" },
        });
        expect(stopEvents).toHaveLength(1);
        expect(JSON.parse(stopEvents[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "before stop" },
        });

        const cancelSession = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "omp", status: "busy" },
        });
        await service.handleNotification(
          update(cancelSession.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "before cancel" },
          }),
        );
        await service.cancel(cancelSession.id);
        const cancelEvents = await prisma.sessionEvent.findMany({
          where: { sessionId: cancelSession.id },
          orderBy: { seq: "asc" },
        });
        expect(cancelEvents).toHaveLength(1);
        expect(JSON.parse(cancelEvents[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "before cancel" },
        });
      } finally {
        await prisma.$disconnect();
        await cleanupPath(base);
      }
    },
    60_000,
  );

  test(
    "splits merged payloads at maxEventChars and keeps oversized single chunks truncated",
    async () => {
      const { base, prisma, project, service } = await setup({ maxEventChars: 300 });
      try {
        const session = await prisma.session.create({
          data: { projectId: project.id, role: "builder", provider: "antigravity", status: "busy" },
        });
        const update = (payload: unknown): JsonRpcNotification => ({
          jsonrpc: "2.0",
          method: "session.update",
          params: { sessionId: session.id, update: payload },
        });
        await service.handleNotification(
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "a".repeat(150) },
          }),
        );
        await service.handleNotification(
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "b".repeat(150) },
          }),
        );
        await service.handleNotification(
          update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" }),
        );
        let events = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        expect(events.map((event) => event.type)).toEqual([
          "agent_message_chunk",
          "agent_message_chunk",
          "tool_call_update",
        ]);
        expect(JSON.parse(events[0]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "a".repeat(150) },
        });
        expect(JSON.parse(events[1]!.payloadJson)).toMatchObject({
          content: { type: "text", text: "b".repeat(150) },
        });
        expect(events[0]!.payloadJson.length).toBeLessThanOrEqual(300);
        expect(events[1]!.payloadJson.length).toBeLessThanOrEqual(300);

        await service.handleNotification(
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "x".repeat(1000) },
          }),
        );
        events = await prisma.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: { seq: "asc" },
        });
        const oversized = events[events.length - 1]!;
        expect(oversized.type).toBe("truncated");
        expect(oversized.payloadJson.length).toBeLessThanOrEqual(300);
        expect(JSON.parse(oversized.payloadJson)).toMatchObject({
          truncated: true,
          originalType: "agent_message_chunk",
        });
      } finally {
        await prisma.$disconnect();
        await cleanupPath(base);
      }
    },
    60_000,
  );
});
