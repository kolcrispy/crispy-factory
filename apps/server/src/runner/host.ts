import { fileURLToPath } from "node:url";
import {
  parseJsonRpcNotification,
  parseJsonRpcResponse,
  parseProjectInspectResult,
  parseProvidersListResult,
  type JsonRpcNotification,
  type ProjectInspectResult,
  type ProviderInfo,
} from "@crispy-factory/contracts";

const DEFAULT_RUNNER_ENTRY = fileURLToPath(new URL("../../../runner/src/index.ts", import.meta.url));
const DEFAULT_BACKOFF_MS = [1000, 5000, 15000];

interface RunnerChild {
  exitCode: number | null;
  exited: Promise<number>;
  stdin: {
    write(data: string): number | Promise<number>;
    flush(): number | Promise<number>;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  kill(signal?: NodeJS.Signals | number): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: Timer;
}

export class RunnerUnavailableError extends Error {
  override name = "RunnerUnavailableError";
}

export class RunnerRpcError extends Error {
  override name = "RunnerRpcError";
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface RunnerHostOptions {
  entryPath?: string;
  backoffMs?: number[];
  env?: Record<string, string | undefined>;
  onNotification?: (notification: JsonRpcNotification) => void | Promise<void>;
  onExit?: (info: { code: number | null }) => void | Promise<void>;
  onReady?: () => void;
}

async function waitForExit(child: RunnerChild, timeoutMs: number): Promise<boolean> {
  const race = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => race.resolve(false), timeoutMs);
  void child.exited.then(() => race.resolve(true));
  const exited = await race.promise;
  clearTimeout(timer);
  return exited;
}

export class RunnerHost {
  private child: RunnerChild | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stopped = true;
  private statusOk = false;
  private providers: string[] = [];
  private providerDetails: ProviderInfo[] = [];
  // shortcut: crash streak resets only when the host is stopped, upgrade if a long-lived runner should get a fresh 1s delay after a later crash.
  private crashCount = 0;
  private restartTimer: Timer | null = null;
  private readonly entryPath: string | undefined;
  private readonly backoffMs: number[];
  private readonly extraEnv: Record<string, string | undefined>;
  private readonly onNotification: ((notification: JsonRpcNotification) => void | Promise<void>) | undefined;
  private readonly onExit: ((info: { code: number | null }) => void | Promise<void>) | undefined;
  private readonly onReady: (() => void) | undefined;

  constructor(options: RunnerHostOptions = {}) {
    this.entryPath = options.entryPath;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.extraEnv = options.env ?? {};
    this.onNotification = options.onNotification;
    this.onExit = options.onExit;
    this.onReady = options.onReady;
  }

  getStatus(): { ok: boolean; providers: string[] } {
    return { ok: this.statusOk, providers: [...this.providers] };
  }

  getProviderDetails(): ProviderInfo[] {
    return [...this.providerDetails];
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.spawnAndInit();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child) {
      this.setStatus(false, []);
      return;
    }

    try {
      await this.request("shutdown", {}, 2000);
    } catch {
      // Fall back to signals below.
    }
    this.setStatus(false, []);
    if (await waitForExit(child, 2000)) {
      this.child = null;
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
    if (await waitForExit(child, 2000)) {
      this.child = null;
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
    this.child = null;
  }

  async request<T>(method: string, params: unknown, timeoutMs = 10_000): Promise<T> {
    const child = this.child;
    if (!child || child.exitCode !== null) {
      throw new RunnerUnavailableError("Runner is not running");
    }
    const id = this.nextId;
    this.nextId += 1;
    const deferred = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      deferred.reject(new RunnerUnavailableError(`Runner request timed out: ${method}`));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (value) => deferred.resolve(value as T),
      reject: deferred.reject,
      timer,
    });

    try {
      const written = child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      if (written instanceof Promise) await written;
      await child.stdin.flush();
    } catch {
      clearTimeout(timer);
      this.pending.delete(id);
      throw new RunnerUnavailableError("Runner is not running");
    }

    return deferred.promise;
  }

  async inspectProject(path: string): Promise<ProjectInspectResult> {
    const result = await this.request("project.inspect", { path }, 10_000);
    return parseProjectInspectResult(result);
  }

  private async spawnAndInit(): Promise<void> {
    if (this.stopped) return;
    try {
      this.spawnChild();
    } catch (error) {
      console.error(`[runner] failed to spawn: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRestart();
      return;
    }
    try {
      await this.refreshProviders();
    } catch (error) {
      console.error(`[runner] providers.list failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private spawnChild(): void {
    const configuredEntry = process.env.CRISPY_RUNNER_ENTRY?.trim();
    const entry =
      this.entryPath ?? (configuredEntry && configuredEntry.length > 0 ? configuredEntry : DEFAULT_RUNNER_ENTRY);
    const child = Bun.spawn([process.execPath, entry], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...this.extraEnv },
      windowsHide: true,
    });
    this.child = child;
    this.setStatus(true, []);

    let messageQueue: Promise<void> = Promise.resolve();
    void this.readLines(child.stdout, (line) => {
      messageQueue = messageQueue
        .then(() => this.handleStdoutLine(line))
        .catch((error) => {
          console.error(`[runner] protocol message error: ${error instanceof Error ? error.message : String(error)}`);
        });
    });
    void this.readLines(child.stderr, (line) => {
      if (line.trim().length > 0) console.error(`[runner] ${line}`);
    });
    void child.exited.then(
      (code) => this.handleExit(child, code),
      () => this.handleExit(child, null),
    );
  }

  private async readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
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
          if (line.length > 0) onLine(line);
          newlineIndex = buffer.indexOf("\n");
        }
      }
      if (buffer.trim().length > 0) onLine(buffer.trim());
    } catch {
      // Stream closed.
    }
  }

  private async handleStdoutLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.error("[runner] ignored non-JSON stdout line");
      return;
    }

    try {
      const message = parseJsonRpcResponse(parsed);
      if (typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if ("error" in message && message.error) {
        pending.reject(new RunnerRpcError(message.error.code, message.error.message));
      } else {
        pending.resolve("result" in message ? message.result : undefined);
      }
      return;
    } catch {
      // Not a JSON-RPC response; try a notification.
    }

    let notification;
    try {
      notification = parseJsonRpcNotification(parsed);
    } catch {
      console.error("[runner] ignored invalid protocol message");
      return;
    }
    if (notification.method === "runner.log") {
      console.error(`[runner] ${JSON.stringify(notification.params ?? {})}`);
      return;
    }
    if (this.onNotification) {
      await this.onNotification(notification);
    }
  }

  private handleExit(child: RunnerChild, code: number | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectPending(new RunnerUnavailableError("Runner exited"));
    this.setStatus(false, []);
    if (this.stopped) return;
    console.error(`[runner] exited with code ${code ?? "unknown"}`);
    this.scheduleRestart();
    if (this.onExit) {
      void Promise.resolve(this.onExit({ code })).catch((error) => {
        console.error(`[runner] exit handler failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) return;
    this.crashCount += 1;
    const delay = this.backoffMs[Math.min(this.crashCount - 1, this.backoffMs.length - 1)] ?? 1000;
    console.error(`[runner] restarting in ${delay}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.spawnAndInit();
    }, delay);
  }

  private async refreshProviders(): Promise<void> {
    const result = parseProvidersListResult(await this.request("providers.list", {}, 5000));
    if (this.stopped) return;
    this.providerDetails = result.providers;
    this.setStatus(this.child !== null, result.providers.filter((provider) => provider.installed).map((provider) => provider.id));
    this.onReady?.();
  }

  private setStatus(ok: boolean, providers: string[]): void {
    this.statusOk = ok;
    this.providers = providers;
    if (!ok) this.providerDetails = [];
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}
