import { fileURLToPath } from "node:url";
import {
  parseSessionIdParams,
  parseSessionPromptParams,
  parseSessionStartParams,
  type ProviderModels,
  type SessionAppliedConfig,
  type SessionPromptResult,
  type SessionStartResult,
  type SessionStatus,
} from "@crispy-factory/contracts";
import {
  AcpError,
  PROVIDERS,
  createAcpClientForProvider,
  resolveProviderRuntimeById,
  type AcpClient,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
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

const THINKING_RANK: Record<string, number> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function findModelOption(configOptions: AcpConfigOption[]): AcpConfigOption | undefined {
  return (
    configOptions.find((option) => option.category === "model") ??
    configOptions.find((option) => option.id === "model")
  );
}

function findThinkingOption(configOptions: AcpConfigOption[]): AcpConfigOption | undefined {
  return (
    configOptions.find((option) => option.category === "thought_level") ??
    configOptions.find((option) => option.id === "thought_level" || option.id === "thinking")
  );
}

function requestedConfigValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "default") return undefined;
  return trimmed;
}

function toProviderError(error: unknown, provider: ProviderId): AcpError {
  const definition = PROVIDERS[provider];
  const message = error instanceof Error ? error.message : String(error);
  const authMentioned = /login|log in|auth|credential|token|api key|unauthori[sz]ed|not logged/i.test(message);
  const hint = authMentioned ? ` ${definition.loginHint}` : "";
  return new AcpError(
    `${definition.label}: ${message}${hint}`,
    error instanceof AcpError ? error.code : "provider_unavailable",
  );
}

function formatModelList(options: AcpConfigOptionChoice[], limit = 5): string {
  if (options.length === 0) return "";
  const shown = options.slice(0, limit).map((option) => option.value).join(", ");
  const remaining = options.length - limit;
  return remaining > 0 ? `${shown}, ... (+${remaining} more; run \`crispy models\`)` : shown;
}

async function applySessionConfig(
  acp: AcpClient,
  sessionId: string,
  initialOptions: AcpConfigOption[],
  model: string | undefined,
  thinking: string | undefined,
): Promise<SessionAppliedConfig | undefined> {
  const appliedConfig: SessionAppliedConfig = { warnings: [] };
  let configOptions = initialOptions;

  if (model !== undefined) {
    const modelOption = findModelOption(configOptions);
    if (!modelOption) {
      throw new AcpError(
        `Provider does not expose a model setting; cannot select model "${model}"`,
        "model_unavailable",
      );
    }
    const lower = model.toLowerCase();
    let matched = modelOption.options.find((option) => option.value.toLowerCase() === lower);
    if (!matched) {
      const byName = modelOption.options.filter((option) => option.name.toLowerCase() === lower);
      if (byName.length > 1) {
        throw new AcpError(
          `Model "${model}" is ambiguous; matching values: ${formatModelList(byName)}`,
          "model_ambiguous",
        );
      }
      if (byName.length === 1) matched = byName[0];
    }
    if (!matched) {
      const available = formatModelList(modelOption.options);
      throw new AcpError(
        `Model "${model}" is not available${available ? `; available: ${available}` : ""}`,
        "model_unavailable",
      );
    }
    const updated = await acp.setConfigOption(sessionId, modelOption.id, matched.value);
    if (updated) configOptions = updated;
    appliedConfig.model = { requested: model, applied: matched.value };
  }

  if (thinking !== undefined) {
    const lower = thinking.toLowerCase();
    const thinkingOption = findThinkingOption(configOptions);
    if (!thinkingOption) {
      appliedConfig.thinking = { requested: thinking, applied: null };
      appliedConfig.warnings.push(
        `Thinking level "${thinking}" was skipped because the provider exposes no thinking setting`,
      );
    } else {
      const current =
        typeof thinkingOption.currentValue === "string" ? thinkingOption.currentValue : null;
      let target = thinkingOption.options.find((option) => option.value.toLowerCase() === lower);
      let warning: string | undefined;
      if (!target) {
        if (lower === "auto") {
          warning = `Thinking level "auto" is not supported; keeping current level${current ? ` "${current}"` : ""}`;
        } else {
          const requestedRank = THINKING_RANK[lower];
          const ranked = thinkingOption.options
            .map((option) => ({ option, rank: THINKING_RANK[option.value.toLowerCase()] }))
            .filter(
              (entry): entry is { option: AcpConfigOptionChoice; rank: number } =>
                entry.rank !== undefined,
            );
          if (requestedRank !== undefined && ranked.length > 0) {
            ranked.sort(
              (a, b) =>
                Math.abs(a.rank - requestedRank) - Math.abs(b.rank - requestedRank) ||
                a.rank - b.rank,
            );
            target = ranked[0]!.option;
            warning = `Thinking level "${thinking}" is not available; using "${target.value}" instead`;
          } else {
            warning = `Thinking level "${thinking}" is not available; keeping current level${current ? ` "${current}"` : ""}`;
          }
        }
      }
      if (target) {
        try {
          await acp.setConfigOption(sessionId, thinkingOption.id, target.value);
          appliedConfig.thinking = { requested: thinking, applied: target.value };
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          warning = warning
            ? `${warning}; failed to apply "${target.value}": ${detail}`
            : `Could not set thinking level "${thinking}": ${detail}`;
          appliedConfig.thinking = { requested: thinking, applied: current };
        }
      } else {
        appliedConfig.thinking = { requested: thinking, applied: current };
      }
      if (warning) appliedConfig.warnings.push(warning);
    }
  }

  return appliedConfig.model || appliedConfig.thinking ? appliedConfig : undefined;
}

export async function probeProviderModels(provider: ProviderId, version: string): Promise<ProviderModels> {
  const runtime = resolveProviderRuntimeById(provider, process.env);
  if (!runtime.installed) {
    const definition = PROVIDERS[provider];
    return {
      id: provider,
      installed: false,
      models: [],
      thinkingLevels: { options: [], current: null },
      error: `${definition.executable} is not installed. ${definition.loginHint}`,
    };
  }
  const cwd = process.cwd();
  let acp: AcpClient | null = null;
  try {
    acp = createAcpClientForProvider(provider, {
      cwd,
      onStderr: (line) => console.error(`[acp probe ${provider}] ${line}`),
    });
    await acp.initialize({ name: "crispy-factory", version });
    const session = await acp.newSession({ cwd, mcpServers: [] });
    const modelOption = findModelOption(session.configOptions);
    const thinkingOption = findThinkingOption(session.configOptions);
    return {
      id: provider,
      installed: true,
      models: modelOption
        ? modelOption.options.map((choice) => ({
          value: choice.value,
          name: choice.name,
          current: choice.value === modelOption.currentValue,
        }))
        : [],
      thinkingLevels: {
        options: thinkingOption ? thinkingOption.options.map((choice) => choice.value) : [],
        current:
          thinkingOption && typeof thinkingOption.currentValue === "string"
            ? thinkingOption.currentValue
            : null,
      },
    };
  } catch (error) {
    return {
      id: provider,
      installed: true,
      models: [],
      thinkingLevels: { options: [], current: null },
      error: toProviderError(error, provider).message,
    };
  } finally {
    await acp?.close().catch(() => { });
  }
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
      throw toProviderError(error, params.provider);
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
      const appliedConfig = await applySessionConfig(
        acp,
        newSession.sessionId,
        newSession.configOptions,
        requestedConfigValue(params.model),
        requestedConfigValue(params.thinking),
      );
      this.sessions.set(params.sessionId, handle);
      await this.setState(handle, "idle");
      return { acpSessionId: newSession.sessionId, ...(appliedConfig ? { appliedConfig } : {}) };
    } catch (error) {
      await acp.close().catch(() => { });
      await this.setState(handle, "failed");
      throw toProviderError(error, params.provider);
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

}
