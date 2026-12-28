import {
  parseSessionStartResult,
  parseSessionStateNotificationParams,
  parseSessionTurnEndNotificationParams,
  parseSessionUpdateNotificationParams,
  type AgentProvider,
  type JsonRpcNotification,
  type ProviderInfo,
  type SessionStartResult,
  type ThinkingLevel,
} from "@crispy-factory/contracts";
import type { PrismaClient, Session } from "@prisma/client";
import type { McpTokenRegistry } from "../mcp/tokens";
import {
  SESSION_EVENT_MAX_CHARS,
  SESSION_EVENT_MAX_COUNT,
  formatSessionEventPayload,
} from "./events";
import { selectProvider, type ProviderPreference } from "./provider-selection";

const CHUNK_COALESCE_DELAY_MS = 250;

interface PendingChunkBuffer {
  eventType: string;
  template: Record<string, unknown>;
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
}

function textChunkUpdate(
  eventType: string,
  update: unknown,
): { template: Record<string, unknown>; text: string } | null {
  if (eventType !== "agent_message_chunk" && eventType !== "agent_thought_chunk") return null;
  if (typeof update !== "object" || update === null || Array.isArray(update)) return null;
  const template = update as Record<string, unknown>;
  const content = template.content;
  if (typeof content !== "object" || content === null || Array.isArray(content)) return null;
  const contentRecord = content as Record<string, unknown>;
  if (contentRecord.type !== "text" || typeof contentRecord.text !== "string") return null;
  return { template, text: contentRecord.text };
}

function mergedChunkPayload(template: Record<string, unknown>, text: string): Record<string, unknown> {
  const content = template.content;
  const contentRecord =
    typeof content === "object" && content !== null && !Array.isArray(content)
      ? (content as Record<string, unknown>)
      : { type: "text" };
  return { ...template, content: { ...contentRecord, text } };
}

export interface SessionRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  getProviderDetails(): ProviderInfo[];
}

export interface SessionServiceOptions {
  prisma: PrismaClient;
  runner: SessionRunner;
  getInstalledProviders?: () => AgentProvider[];
  maxEventChars?: number;
  maxEventsPerSession?: number;
  onTurnEnd?: (sessionId: string) => void;
  mcpTokens?: McpTokenRegistry;
  mcpUrl?: string;
}

export interface StartSessionRequest {
  projectId: string;
  itemId?: string | null;
  role: "builder" | "reviewer";
  providerPreference?: ProviderPreference;
  builderProvider?: AgentProvider | null;
  model?: string;
  thinking?: ThinkingLevel;
  cwd: string;
  mcpServers?: unknown[];
  worktreePath?: string | null;
  branchName?: string | null;
  headSha?: string | null;
}

export interface StartSessionResult {
  session: Session;
  provider: AgentProvider;
  acpSessionId: string;
  note?: string;
}

export class SessionStartError extends Error {
  override name = "SessionStartError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class SessionService {
  private readonly prisma: PrismaClient;
  private readonly runner: SessionRunner;
  private readonly getInstalledProviders: (() => AgentProvider[]) | undefined;
  private readonly maxEventChars: number;
  private readonly maxEventsPerSession: number;
  private readonly onTurnEnd: ((sessionId: string) => void) | undefined;
  private readonly mcpTokens: McpTokenRegistry | undefined;
  private readonly mcpUrl: string | undefined;
  private readonly pendingChunks = new Map<string, PendingChunkBuffer>();
  private notificationQueue: Promise<void> = Promise.resolve();

  constructor(options: SessionServiceOptions) {
    this.prisma = options.prisma;
    this.runner = options.runner;
    this.getInstalledProviders = options.getInstalledProviders;
    this.maxEventChars = options.maxEventChars ?? SESSION_EVENT_MAX_CHARS;
    this.maxEventsPerSession = options.maxEventsPerSession ?? SESSION_EVENT_MAX_COUNT;
    this.onTurnEnd = options.onTurnEnd;
    this.mcpTokens = options.mcpTokens;
    this.mcpUrl = options.mcpUrl;
  }

  handleNotification(notification: JsonRpcNotification): Promise<void> {
    return this.enqueue(() => this.processNotification(notification));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.notificationQueue.then(task);
    this.notificationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async startSession(input: StartSessionRequest): Promise<StartSessionResult> {
    const preference = input.providerPreference ?? "auto";
    const installed = this.installedProviders();
    const busyCounts = await this.busySessionCounts(input.projectId);
    const selection = selectProvider({
      role: input.role,
      preference,
      installed,
      busyCounts,
      builderProvider: input.builderProvider,
    });

    if (!selection.provider) {
      const note = selection.note ?? "waiting for provider";
      if (input.itemId) {
        await this.setItemNote(input.itemId, note);
      }
      throw new SessionStartError("provider_unavailable", note);
    }

    if (selection.note && input.itemId) {
      await this.setItemNote(input.itemId, selection.note);
    }

    let session = await this.prisma.session.create({
      data: {
        projectId: input.projectId,
        itemId: input.itemId ?? null,
        role: input.role,
        provider: selection.provider,
        status: "starting",
        worktreePath: input.worktreePath ?? input.cwd,
        branchName: input.branchName ?? null,
        headSha: input.headSha ?? null,
      },
    });

    let provider = selection.provider;
    let started: SessionStartResult;
    let fallbackWarning: string | undefined;
    try {
      started = await this.startRunnerSession(session, provider, input);
    } catch (firstError) {
      const otherProvider =
        preference === "auto"
          ? installed.find((candidate) => candidate !== provider)
          : undefined;
      if (!otherProvider) {
        await this.markSessionFailed(session.id, errorMessage(firstError));
        throw new SessionStartError("provider_unavailable", errorMessage(firstError));
      }

      fallbackWarning = `Provider ${provider} failed to start (${errorMessage(firstError)}); falling back to ${otherProvider}`;
      provider = otherProvider;
      session = await this.prisma.session.update({
        where: { id: session.id },
        data: { provider },
      });
      try {
        started = await this.startRunnerSession(session, provider, input);
      } catch (secondError) {
        const message = `${errorMessage(firstError)}; fallback ${provider} failed: ${errorMessage(secondError)}`;
        await this.markSessionFailed(session.id, message);
        throw new SessionStartError("provider_unavailable", message);
      }
    }

    session = await this.prisma.session.update({
      where: { id: session.id },
      data: { acpSessionId: started.acpSessionId, status: "idle", endedAt: null, lastError: null },
    });
    const appliedConfig = started.appliedConfig;
    const warnings = [
      ...(fallbackWarning ? [fallbackWarning] : []),
      ...(appliedConfig?.warnings ?? []),
    ];
    const noteParts = [selection.note, ...warnings].filter(
      (value): value is string => value !== undefined && value.length > 0,
    );
    const note = noteParts.length > 0 ? noteParts.join("; ").slice(0, 500) : undefined;
    await this.appendEvent(session.id, "session_config", {
      provider,
      model: { requested: input.model ?? "default", applied: appliedConfig?.model?.applied ?? null },
      thinking: {
        requested: input.thinking ?? "default",
        applied: appliedConfig?.thinking?.applied ?? null,
      },
      warnings,
    });
    if (input.itemId && note) await this.setItemNote(input.itemId, note);
    return {
      session,
      provider,
      acpSessionId: started.acpSessionId,
      ...(note ? { note } : {}),
    };
  }

  async prompt(sessionId: string, text: string): Promise<{ accepted: boolean }> {
    await this.requireSession(sessionId);
    const result = await this.runner.request<{ accepted: boolean }>(
      "session.prompt",
      { sessionId, text },
      30_000,
    );
    await this.prisma.session.updateMany({
      where: { id: sessionId, status: { notIn: ["closed", "failed"] } },
      data: { status: "busy" },
    });
    await this.appendEvent(sessionId, "turn_started", { at: new Date().toISOString() });
    return result;
  }

  async cancel(sessionId: string): Promise<{ ok: boolean }> {
    await this.requireSession(sessionId);
    await this.enqueue(() => this.flushPendingChunk(sessionId));
    return this.runner.request("session.cancel", { sessionId }, 30_000);
  }

  hasAnyProvider(): boolean {
    return this.installedProviders().length > 0;
  }

  revokeSessionToken(sessionId: string): void {
    this.mcpTokens?.revokeSession(sessionId);
  }

  async stop(sessionId: string): Promise<{ ok: boolean }> {
    await this.requireSession(sessionId);
    await this.enqueue(() => this.flushPendingChunk(sessionId));
    const result = await this.runner.request<{ ok: boolean }>("session.stop", { sessionId }, 30_000);
    await this.prisma.session.updateMany({
      where: { id: sessionId, status: { not: "closed" } },
      data: { status: "closed", endedAt: new Date() },
    });
    await this.enqueue(() => this.flushPendingChunk(sessionId));
    this.mcpTokens?.revokeSession(sessionId);
    return result;
  }

  private installedProviders(): AgentProvider[] {
    if (this.getInstalledProviders) return this.getInstalledProviders();
    return this.runner
      .getProviderDetails()
      .filter((provider) => provider.installed)
      .map((provider) => provider.id)
      .filter((id): id is AgentProvider => id === "antigravity" || id === "omp");
  }

  private async busySessionCounts(projectId: string): Promise<Partial<Record<AgentProvider, number>>> {
    const rows = await this.prisma.session.groupBy({
      by: ["provider"],
      where: { projectId, status: { in: ["starting", "busy"] } },
      _count: { _all: true },
    });
    const counts: Partial<Record<AgentProvider, number>> = {};
    for (const row of rows) {
      if (row.provider === "antigravity" || row.provider === "omp") {
        counts[row.provider] = row._count._all;
      }
    }
    return counts;
  }

  private async startRunnerSession(
    session: Session,
    provider: AgentProvider,
    input: StartSessionRequest,
  ): Promise<SessionStartResult> {
    let mcpServers = input.mcpServers ?? [];
    if (this.mcpTokens && this.mcpUrl) {
      const context = this.mcpTokens.issue({
        sessionId: session.id,
        itemId: session.itemId,
        projectId: session.projectId,
        role: session.role === "reviewer" ? "reviewer" : "builder",
        provider,
      });
      mcpServers = [
        ...mcpServers,
        {
          name: "crispy-factory",
          type: "http",
          url: this.mcpUrl,
          headers: [{ name: "Authorization", value: `Bearer ${context.token}` }],
        },
      ];
    }
    const normalizedModel = input.model?.trim();
    const model = normalizedModel && normalizedModel !== "default" ? normalizedModel : undefined;
    const thinking = input.thinking && input.thinking !== "default" ? input.thinking : undefined;
    try {
      const result = await this.runner.request<unknown>(
        "session.start",
        {
          sessionId: session.id,
          provider,
          cwd: input.cwd,
          mcpServers,
          ...(model ? { model } : {}),
          ...(thinking ? { thinking } : {}),
        },
        120_000,
      );
      return parseSessionStartResult(result);
    } catch (error) {
      this.mcpTokens?.revokeSession(session.id);
      throw error;
    }
  }

  private async setItemNote(itemId: string, note: string): Promise<void> {
    await this.prisma.item.update({ where: { id: itemId }, data: { note } }).catch(() => { });
  }

  private async markSessionFailed(sessionId: string, lastError: string): Promise<void> {
    this.mcpTokens?.revokeSession(sessionId);
    await this.prisma.session
      .update({
        where: { id: sessionId },
        data: { status: "failed", lastError, endedAt: new Date() },
      })
      .catch(() => { });
  }

  private async requireSession(sessionId: string): Promise<Session> {
    const session = await this.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session) throw new SessionStartError("session_not_found", `Session not found: ${sessionId}`);
    return session;
  }

  private async processNotification(notification: JsonRpcNotification): Promise<void> {
    if (notification.method === "session.update") {
      const params = parseSessionUpdateNotificationParams(notification.params ?? {});
      const session = await this.prisma.session.findUnique({
        where: { id: params.sessionId },
        select: { id: true },
      });
      if (!session) return;
      const update = params.update;
      let eventType = "update";
      if (typeof update === "object" && update !== null && !Array.isArray(update)) {
        const record = update as Record<string, unknown>;
        if (typeof record.type === "string") eventType = record.type;
        else if (typeof record.sessionUpdate === "string") eventType = record.sessionUpdate;
      }
      const chunk = textChunkUpdate(eventType, update);
      if (chunk) {
        await this.bufferChunk(params.sessionId, eventType, chunk.template, chunk.text);
        return;
      }
      await this.flushPendingChunk(params.sessionId);
      await this.appendEvent(params.sessionId, eventType, update);
      return;
    }

    if (notification.method === "session.state") {
      const params = parseSessionStateNotificationParams(notification.params ?? {});
      const session = await this.prisma.session.findUnique({ where: { id: params.sessionId } });
      if (!session) return;
      await this.flushPendingChunk(params.sessionId);
      const terminal = params.status === "failed" || params.status === "closed";
      await this.prisma.session.update({
        where: { id: params.sessionId },
        data: {
          status: params.status,
          endedAt: terminal ? (session.endedAt ?? new Date()) : null,
        },
      });
      if (terminal) this.mcpTokens?.revokeSession(params.sessionId);
      await this.appendEvent(params.sessionId, "session_state", { status: params.status });
      return;
    }

    if (notification.method === "session.turnEnd") {
      const params = parseSessionTurnEndNotificationParams(notification.params ?? {});
      const session = await this.prisma.session.findUnique({ where: { id: params.sessionId } });
      if (!session) return;
      await this.flushPendingChunk(params.sessionId);
      await this.prisma.session.update({
        where: { id: params.sessionId },
        data: {
          ...(params.error ? { lastError: params.error } : {}),
          ...(session.status === "busy" ? { status: "idle" } : {}),
        },
      });
      await this.appendEvent(params.sessionId, "session_turn_end", {
        stopReason: params.stopReason,
        ...(params.error ? { error: params.error } : {}),
      });
      this.onTurnEnd?.(params.sessionId);
    }
  }

  private async bufferChunk(
    sessionId: string,
    eventType: string,
    template: Record<string, unknown>,
    text: string,
  ): Promise<void> {
    let pending = this.pendingChunks.get(sessionId);
    if (pending && pending.eventType !== eventType) {
      await this.flushPendingChunk(sessionId);
      pending = undefined;
    }
    if (pending) {
      const mergedText = pending.text + text;
      const candidate = mergedChunkPayload(pending.template, mergedText);
      const formatted = formatSessionEventPayload(eventType, candidate, this.maxEventChars);
      if (formatted.type !== "truncated") {
        pending.text = mergedText;
        this.scheduleChunkFlush(sessionId, pending);
        return;
      }
      await this.flushPendingChunk(sessionId);
    }
    const single = formatSessionEventPayload(eventType, template, this.maxEventChars);
    if (single.type === "truncated") {
      await this.appendEvent(sessionId, eventType, template);
      return;
    }
    const created: PendingChunkBuffer = {
      eventType,
      template,
      text,
      timer: null,
    };
    this.pendingChunks.set(sessionId, created);
    this.scheduleChunkFlush(sessionId, created);
  }

  private scheduleChunkFlush(sessionId: string, pending: PendingChunkBuffer): void {
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      void this.enqueue(() => this.flushPendingChunk(sessionId, pending)).catch(() => { });
    }, CHUNK_COALESCE_DELAY_MS);
  }

  private async flushPendingChunk(sessionId: string, expected?: PendingChunkBuffer): Promise<void> {
    const pending = this.pendingChunks.get(sessionId);
    if (!pending || (expected && pending !== expected)) return;
    this.pendingChunks.delete(sessionId);
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    await this.appendEvent(
      sessionId,
      pending.eventType,
      mergedChunkPayload(pending.template, pending.text),
    );
  }

  private async appendEvent(sessionId: string, eventType: string, payload: unknown): Promise<void> {
    const formatted = formatSessionEventPayload(eventType, payload, this.maxEventChars);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const session = await tx.session.findUnique({ where: { id: sessionId }, select: { id: true } });
      if (!session) return;
      const count = await tx.sessionEvent.count({ where: { sessionId } });
      if (count >= this.maxEventsPerSession) {
        const last = await tx.sessionEvent.findFirst({
          where: { sessionId },
          orderBy: { seq: "desc" },
        });
        if (last && !isMaxEventsMarker(last.type, last.payloadJson)) {
          await tx.sessionEvent.update({
            where: { id: last.id },
            data: {
              type: "truncated",
              payloadJson: JSON.stringify({
                truncated: true,
                reason: "max_events",
                limit: this.maxEventsPerSession,
                originalType: eventType,
              }),
            },
          });
        }
        await tx.session.update({ where: { id: sessionId }, data: { lastEventAt: now } });
        return;
      }

      const aggregate = await tx.sessionEvent.aggregate({
        where: { sessionId },
        _max: { seq: true },
      });
      const seq = (aggregate._max.seq ?? 0) + 1;
      await tx.sessionEvent.create({
        data: {
          sessionId,
          seq,
          type: formatted.type,
          payloadJson: formatted.payloadJson,
          createdAt: now,
        },
      });
      await tx.session.update({ where: { id: sessionId }, data: { lastEventAt: now } });
    });
  }
}

function isMaxEventsMarker(type: string, payloadJson: string): boolean {
  if (type !== "truncated") return false;
  try {
    const parsed = JSON.parse(payloadJson) as { reason?: unknown };
    return parsed.reason === "max_events";
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
