import { fileURLToPath } from "node:url";
import {
  parseSessionIdParams,
  parseSessionPromptParams,
  parseSessionStartParams,
  type SessionPromptResult,
  type SessionStartResult,
  type SessionStatus,
} from "@crispy-factory/contracts";
import {
  AcpError,
  PROVIDERS,
  createAcpClientForProvider,
  type AcpClient,
  type AcpNewSessionResult,
  type ProviderId,
} from "@crispy-factory/providers";

const BRIDGE_SCRIPT = fileURLToPath(new URL("./mcp-http-bridge.ts", import.meta.url));

interface TurnState {
  promise: Promise<void>;
}

interface SessionHandle {
  sessionId: string;
  provider: ProviderId;
  cwd: string;
  acp: AcpClient;
  acpSessionId: string | null;
  status: SessionStatus;
  stopping: boolean;
  currentTurn: TurnState | null;
}

export interface SessionHostOptions {
  version: string;
  notify: (method: string, params: unknown) => Promise<void> | void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function delay(ms: number): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  const timer = setTimeout(() => deferred.resolve(), ms);
  void deferred.promise.finally(() => clearTimeout(timer));
  return deferred.promise;
}

function convertHttpMcpServers(mcpServers: unknown[]): unknown[] {
  return mcpServers.map((entry) => {
    const record = asRecord(entry);
    if (!record || (record.type !== "http" && record.type !== "sse")) return entry;
    const url = typeof record.url === "string" ? record.url : "";
    const headers = Array.isArray(record.headers) ? record.headers : [];
    const env: Array<{ name: string; value: string }> = [];
    for (const header of headers) {
      const headerRecord = asRecord(header);
      if (!headerRecord) continue;
      const name = typeof headerRecord.name === "string" ? headerRecord.name : "";
      const value = typeof headerRecord.value === "string" ? headerRecord.value : "";
      if (name.toLowerCase() === "authorization" && value) {
        env.push({ name: "CRISPY_MCP_AUTHORIZATION", value });
      }
    }
    return {
      name: typeof record.name === "string" ? record.name : "crispy",
      type: "stdio",
      command: process.execPath,
      args: [BRIDGE_SCRIPT, url],
      env,
    };
  });
}

function mentionsMcpRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /mcp|http|sse|unsupported|not supported|reject/i.test(message);
}

export class SessionHost {
  private readonly sessions = new Map<string, SessionHandle>();

  constructor(private readonly options: SessionHostOptions) { }

  async start(rawParams: unknown): Promise<SessionStartResult> {
    const params = parseSessionStartParams(rawParams);
    if (this.sessions.has(params.sessionId)) {
      throw new AcpError(`Session already exists: ${params.sessionId}`, "session_exists");
    }

    await this.options.notify("session.state", { sessionId: params.sessionId, status: "starting" });

    let handle: SessionHandle | null = null;
    let acp: AcpClient;
    try {
      acp = createAcpClientForProvider(params.provider, {
        cwd: params.cwd,
        onUpdate: (update) => {
          void this.options.notify("session.update", { sessionId: params.sessionId, update });
        },
        onStderr: (line) => {
          console.error(`[acp ${params.provider}:${params.sessionId}] ${line}`);
        },
        onExit: ({ code }) => {
          if (handle) void this.handleProcessExit(handle, code);
        },
      });
    } catch (error) {
      await this.options.notify("session.state", { sessionId: params.sessionId, status: "failed" });
      throw this.providerError(error, params.provider);
    }

    handle = {
      sessionId: params.sessionId,
      provider: params.provider,
      cwd: params.cwd,
      acp,
      acpSessionId: null,
      status: "starting",
      stopping: false,
      currentTurn: null,
    };

    try {
      await acp.initialize({ name: "crispy-factory", version: this.options.version });
      const mcpServers = params.mcpServers ?? [];
      let newSession: AcpNewSessionResult;
      try {
        newSession = await acp.newSession({ cwd: params.cwd, mcpServers });
      } catch (error) {
        const hasHttpMcp = mcpServers.some((server) => {
          const record = asRecord(server);
          return record?.type === "http" || record?.type === "sse";
        });
        if (!hasHttpMcp || !mentionsMcpRejection(error)) throw error;
        newSession = await acp.newSession({
          cwd: params.cwd,
          mcpServers: convertHttpMcpServers(mcpServers),
        });
      }

      handle.acpSessionId = newSession.sessionId;
      this.sessions.set(params.sessionId, handle);
      await this.setState(handle, "idle");
      return { acpSessionId: newSession.sessionId };
    } catch (error) {
      await acp.close().catch(() => { });
      await this.setState(handle, "failed");
      throw this.providerError(error, params.provider);
    }
  }

  async prompt(rawParams: unknown): Promise<SessionPromptResult> {
    const params = parseSessionPromptParams(rawParams);
    const handle = this.sessions.get(params.sessionId);
    if (!handle) throw new AcpError(`Unknown session: ${params.sessionId}`, "session_not_found");
    if (!handle.acpSessionId) throw new AcpError("Session is not initialized", "session_not_ready");
    if (handle.status === "closed" || handle.status === "failed") {
      throw new AcpError(`Session is ${handle.status}`, "session_closed");
    }

    await this.setState(handle, "busy");
    const acpSessionId = handle.acpSessionId;
    const turn = {
      promise: handle.acp.prompt(acpSessionId, params.text).then(
        async (result) => {
          await this.finishTurn(handle, result.stopReason ?? "end_turn");
        },
        async (error) => {
          const message = error instanceof Error ? error.message : String(error);
          await this.finishTurn(
            handle,
            handle.stopping ? "cancelled" : "error",
            handle.stopping ? undefined : message,
          );
        },
      ),
    };
    handle.currentTurn = turn;
    void turn.promise
      .finally(() => {
        if (handle.currentTurn === turn) handle.currentTurn = null;
      })
      .catch(() => { });
    return { accepted: true };
  }

  async cancel(rawParams: unknown): Promise<{ ok: boolean }> {
    const params = parseSessionIdParams(rawParams);
    const handle = this.sessions.get(params.sessionId);
    if (!handle) throw new AcpError(`Unknown session: ${params.sessionId}`, "session_not_found");

    if (handle.acpSessionId && handle.acp.isRunning) {
      handle.acp.cancel(handle.acpSessionId);
    }
    const turn = handle.currentTurn;
    if (!turn) return { ok: true };

    const settled = await Promise.race([
      turn.promise.then(
        () => true,
        () => true,
      ),
      delay(2000).then(() => false),
    ]);
    if (!settled) {
      handle.acp.terminate("SIGTERM");
      const exited = await Promise.race([
        handle.acp.exited.then(
          () => true,
          () => true,
        ),
        delay(2000).then(() => false),
      ]);
      if (!exited) handle.acp.terminate("SIGKILL");
    }
    return { ok: true };
  }

  async stop(rawParams: unknown): Promise<{ ok: boolean }> {
    const params = parseSessionIdParams(rawParams);
    const handle = this.sessions.get(params.sessionId);
    if (!handle) return { ok: true };
    handle.stopping = true;
    this.sessions.delete(params.sessionId);
    await handle.acp.close().catch(() => { });
    await this.setState(handle, "closed");
    return { ok: true };
  }

  async stopAll(): Promise<void> {
    const handles = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      handles.map(async (handle) => {
        handle.stopping = true;
        await handle.acp.close().catch(() => { });
      }),
    );
  }

  private async setState(handle: SessionHandle, status: SessionStatus): Promise<void> {
    if (handle.status === status) return;
    handle.status = status;
    await this.options.notify("session.state", { sessionId: handle.sessionId, status });
  }

  private async finishTurn(handle: SessionHandle, stopReason: string, error?: string): Promise<void> {
    if (!handle.stopping) {
      const nextStatus: SessionStatus = error && !handle.acp.isRunning ? "failed" : "idle";
      await this.setState(handle, nextStatus);
    }
    await this.options.notify("session.turnEnd", {
      sessionId: handle.sessionId,
      stopReason,
      ...(error ? { error } : {}),
    });
  }

  private async handleProcessExit(handle: SessionHandle, code: number | null): Promise<void> {
    if (handle.stopping) return;
    if (!this.sessions.has(handle.sessionId)) return;
    if (handle.status === "failed" || handle.status === "closed") return;
    await this.setState(handle, "failed");
    console.error(`[acp ${handle.provider}:${handle.sessionId}] process exited (${code ?? "unknown"})`);
  }

  private providerError(error: unknown, provider: ProviderId): AcpError {
    const definition = PROVIDERS[provider];
    const message = error instanceof Error ? error.message : String(error);
    const authMentioned = /login|log in|auth|credential|token|api key|unauthori[sz]ed|not logged/i.test(message);
    const hint = authMentioned ? ` ${definition.loginHint}` : "";
    return new AcpError(
      `${definition.label}: ${message}${hint}`,
      error instanceof AcpError ? error.code : "provider_unavailable",
    );
  }
}
