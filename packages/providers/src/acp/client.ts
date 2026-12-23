import {
  AcpError,
  normalizeAcpUpdate,
  type AcpClientInfo,
  type AcpClientOptions,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPromptResult,
} from "./types";

export { AcpError, normalizeAcpUpdate } from "./types";
export type {
  AcpClientInfo,
  AcpClientOptions,
  AcpConfigOption,
  AcpConfigOptionChoice,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpNewSessionParams,
  AcpNewSessionResult,
  AcpPermissionOption,
  AcpPromptResult,
} from "./types";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: Timer | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function normalizeConfigOptions(value: unknown): AcpConfigOption[] {
  if (!Array.isArray(value)) return [];
  const result: AcpConfigOption[] = [];
  for (const raw of value) {
    const record = asRecord(raw);
    if (!record || typeof record.id !== "string" || record.id.length === 0) continue;
    const choices: AcpConfigOptionChoice[] = [];
    const rawChoices = Array.isArray(record.options) ? record.options : [];
    for (const rawChoice of rawChoices) {
      const choice = asRecord(rawChoice);
      if (!choice || typeof choice.value !== "string" || choice.value.length === 0) continue;
      choices.push({
        value: choice.value,
        name: typeof choice.name === "string" && choice.name.length > 0 ? choice.name : choice.value,
        ...(typeof choice.description === "string" ? { description: choice.description } : {}),
      });
    }
    result.push({
      id: record.id,
      name: typeof record.name === "string" && record.name.length > 0 ? record.name : record.id,
      ...(typeof record.description === "string" ? { description: record.description } : {}),
      ...(typeof record.category === "string" ? { category: record.category } : {}),
      ...(typeof record.type === "string" ? { type: record.type } : {}),
      ...(typeof record.currentValue === "string" || typeof record.currentValue === "boolean"
        ? { currentValue: record.currentValue }
        : {}),
      options: choices,
    });
  }
  return result;
}

export class AcpClient {
  private readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly options: AcpClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private exitCodeValue: number | null = null;
  readonly exited: Promise<number>;

  constructor(options: AcpClientOptions) {
    this.options = options;
    try {
      this.child = Bun.spawn([options.command, ...(options.args ?? [])], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
    } catch (error) {
      throw new AcpError(
        `Failed to start ACP process ${options.command}: ${error instanceof Error ? error.message : String(error)}`,
        "provider_unavailable",
      );
    }

    this.exited = this.child.exited;
    void this.readStdout();
    void this.readStderr();
    void this.child.exited.then(
      (code) => this.handleExit(code),
      () => this.handleExit(null),
    );
  }

  get isRunning(): boolean {
    return !this.closed && this.exitCodeValue === null && this.child.exitCode === null;
  }

  async initialize(
    clientInfo: AcpClientInfo = { name: "crispy-factory", version: "0.0.0" },
  ): Promise<AcpInitializeResult> {
    // Intentionally advertise no fs/terminal capabilities; agents use their native tools in cwd.
    const params: AcpInitializeParams = {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo,
    };
    const result = await this.request("initialize", params, 60_000);
    return asRecord(result) ?? {};
  }

  async newSession(params: { cwd: string; mcpServers?: unknown[] }): Promise<AcpNewSessionResult> {
    const result = await this.request(
      "session/new",
      { cwd: params.cwd, mcpServers: params.mcpServers ?? [] },
      60_000,
    );
    const record = asRecord(result);
    if (!record || typeof record.sessionId !== "string" || record.sessionId.length === 0) {
      throw new AcpError("ACP session/new did not return a sessionId", "protocol_error");
    }
    return { sessionId: record.sessionId, configOptions: normalizeConfigOptions(record.configOptions) };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpConfigOption[] | null> {
    const result = await this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      60_000,
    );
    const record = asRecord(result);
    if (!record || !Array.isArray(record.configOptions)) return null;
    return normalizeConfigOptions(record.configOptions);
  }

  prompt(sessionId: string, text: string): Promise<AcpPromptResult> {
    return this.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text }],
      },
      0,
    ).then((result) => asRecord(result) ?? {});
  }

  cancel(sessionId: string): void {
    if (!this.isRunning) return;
    this.sendMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }

  terminate(signal: NodeJS.Signals | number = "SIGTERM"): void {
    try {
      this.child.kill(signal);
    } catch {
      // Process already exited.
    }
  }

  async close(): Promise<void> {
    if (this.exitCodeValue !== null) return;
    this.closed = true;
    this.rejectPending(new AcpError("ACP session closed", "closed"));
    if (process.platform === "win32" && typeof this.child.pid === "number") {
      // Kill descendant processes (e.g. omp worker daemon) before closing stdin so Windows releases worktree cwd locks.
      try {
        const killer = Bun.spawn(["taskkill", "/PID", String(this.child.pid), "/T", "/F"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        });
        await killer.exited;
        if (await this.waitForExit(2000)) return;
      } catch {
        // Fall through to stdin close and direct signal termination.
      }
    }
    try {
      this.child.stdin.end();
    } catch {
      // Stdin already closed.
    }
    this.terminate("SIGTERM");
    if (await this.waitForExit(2000)) return;
    this.terminate("SIGKILL");
    await this.waitForExit(2000);
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exitCodeValue !== null) return true;
    const race = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => race.resolve(false), timeoutMs);
    void this.child.exited.then(
      () => race.resolve(true),
      () => race.resolve(true),
    );
    const exited = await race.promise;
    clearTimeout(timer);
    return exited;
  }

  private sendMessage(message: unknown): void {
    try {
      const written = this.child.stdin.write(`${JSON.stringify(message)}\n`);
      if (written instanceof Promise) void written.catch(() => { });
      void Promise.resolve(this.child.stdin.flush()).catch(() => { });
    } catch (error) {
      throw new AcpError(
        `Failed to write to ACP process: ${error instanceof Error ? error.message : String(error)}`,
        "write_failed",
      );
    }
  }

  private request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    if (this.closed || this.exitCodeValue !== null) {
      return Promise.reject(new AcpError("ACP process is not running", "closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const deferred = Promise.withResolvers<T>();
    let timer: Timer | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        deferred.reject(new AcpError(`ACP request timed out: ${method}`, "timeout"));
      }, timeoutMs);
    }
    this.pending.set(id, {
      resolve: (value) => deferred.resolve(value as T),
      reject: deferred.reject,
      timer,
    });
    try {
      this.sendMessage({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      return Promise.reject(error);
    }
    return deferred.promise;
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private handleExit(code: number | null): void {
    this.exitCodeValue = code;
    this.rejectPending(new AcpError(`ACP process exited (${code ?? "unknown"})`, "process_exited"));
    this.options.onExit?.({ code });
  }

  private async readStdout(): Promise<void> {
    const reader = this.child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) this.handleLine(line);
          newlineIndex = buffer.indexOf("\n");
        }
      }
      if (buffer.trim().length > 0) this.handleLine(buffer.trim());
    } catch {
      // Stream closed.
    }
  }

  private async readStderr(): Promise<void> {
    const reader = this.child.stderr.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (line.length > 0) this.emitStderr(line);
          newlineIndex = buffer.indexOf("\n");
        }
      }
      if (buffer.trim().length > 0) this.emitStderr(buffer.trim());
    } catch {
      // Stream closed.
    }
  }

  private emitStderr(line: string): void {
    if (this.options.onStderr) this.options.onStderr(line);
    else console.error(line);
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitStderr(`Ignoring non-JSON ACP stdout line`);
      return;
    }
    const message = asRecord(parsed);
    if (!message) return;

    if (typeof message.method === "string") {
      const id = message.id;
      if (typeof id === "number" || typeof id === "string") {
        void this.handleAgentRequest(id, message.method, message.params);
      } else {
        this.handleAgentNotification(message.method, message.params);
      }
      return;
    }

    const id = message.id;
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);

    if ("error" in message && message.error !== undefined) {
      const errorRecord = asRecord(message.error);
      const errorMessage =
        errorRecord && typeof errorRecord.message === "string" ? errorRecord.message : "ACP request failed";
      const errorCode =
        errorRecord && typeof errorRecord.code === "number"
          ? errorRecord.code
          : errorRecord && typeof errorRecord.code === "string"
            ? errorRecord.code
            : undefined;
      pending.reject(new AcpError(errorMessage, errorCode));
      return;
    }
    pending.resolve("result" in message ? message.result : undefined);
  }

  private handleAgentNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      const record = asRecord(params);
      const update = record ? record.update : params;
      this.options.onUpdate?.(normalizeAcpUpdate(update));
    }
  }

  private async handleAgentRequest(id: number | string, method: string, params: unknown): Promise<void> {
    if (method === "session/request_permission") {
      const record = asRecord(params) ?? {};
      const rawOptions = Array.isArray(record.options) ? record.options : [];
      let selectedOptionId: string | null = null;
      let selectedOptionKind: string | null = null;
      for (const rawOption of rawOptions) {
        const option = asRecord(rawOption);
        if (!option) continue;
        if (option.kind === "allow_once" || option.kind === "allow_always") {
          const optionId =
            typeof option.optionId === "string"
              ? option.optionId
              : typeof option.id === "string"
                ? option.id
                : null;
          if (optionId) {
            selectedOptionId = optionId;
            selectedOptionKind = option.kind;
            break;
          }
        }
      }

      const result =
        selectedOptionId !== null
          ? { outcome: { outcome: "selected", optionId: selectedOptionId } }
          : { outcome: { outcome: "cancelled" } };
      try {
        this.sendMessage({ jsonrpc: "2.0", id, result });
      } catch {
        // Process already gone.
      }
      this.options.onUpdate?.({
        type: "permission_request",
        sessionUpdate: "permission_request",
        request: params ?? {},
        outcome: selectedOptionId !== null ? "selected" : "cancelled",
        selectedOptionId,
        selectedOptionKind,
      });
      return;
    }

    try {
      this.sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not supported: ${method}` },
      });
    } catch {
      // Process already gone.
    }
  }
}
