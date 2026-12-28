#!/usr/bin/env bun
import { readFileSync, writeSync } from "node:fs";
import {
  SettingsValidationError,
  parseGitFetchParams,
  parseGitMergeBaseParams,
  parseGitPushParams,
  parseGitSnapshotParams,
  parseProjectInspectParams,
  parseProvidersListParams,
  parseProvidersModelsParams,
  parseRunnerIncoming,
  parseWorktreeEnsureParams,
  parseWorktreeRemoveParams,
  type JsonRpcId,
  type ProjectInspectResult,
} from "@crispy-factory/contracts";
import { AcpError, PROVIDER_IDS, resolveProviderRuntimeById } from "@crispy-factory/providers";
import {
  GitError,
  ensureWorktree,
  fetchGit,
  mergeBaseGit,
  pushGit,
  removeWorktree,
  snapshotGit,
} from "./git";
import { SessionHost, probeProviderModels } from "./session-host";


function packageVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function send(message: unknown): Promise<void> {
  // Synchronous fd write avoids Bun's Windows stdout pipe buffering delaying lines until the next write.
  writeSync(1, `${JSON.stringify(message)}\n`);
}

async function sendResult(id: JsonRpcId, result: unknown): Promise<void> {
  await send({ jsonrpc: "2.0", id, result });
}

async function sendError(id: JsonRpcId | null, code: number, message: string): Promise<void> {
  await send({ jsonrpc: "2.0", id, error: { code, message } });
}

const version = packageVersion();
const sessionHost = new SessionHost({
  version,
  notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
});

async function runGit(path: string, gitArgs: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const proc = Bun.spawn(["git", "-C", path, ...gitArgs], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { ok: exitCode === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

async function inspectProject(path: string): Promise<ProjectInspectResult> {
  const inside = await runGit(path, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { isGit: false, remoteUrl: null };
  }

  const remote = await runGit(path, ["remote", "get-url", "origin"]);
  const remoteUrl = remote.ok ? remote.stdout.trim() || null : null;

  let defaultBranch: string | undefined;
  const originHead = await runGit(path, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead.ok) {
    const value = originHead.stdout.trim();
    if (value) defaultBranch = value.startsWith("origin/") ? value.slice("origin/".length) : value;
  }
  if (!defaultBranch) {
    const head = await runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (head.ok && head.stdout.trim()) defaultBranch = head.stdout.trim();
  }

  return {
    isGit: true,
    remoteUrl,
    ...(defaultBranch ? { defaultBranch } : {}),
  };
}

async function handleMessage(raw: string): Promise<boolean> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    console.error("[runner] Ignoring invalid JSON line");
    return true;
  }

  let message;
  try {
    message = parseRunnerIncoming(parsedJson);
  } catch (error) {
    const id =
      typeof parsedJson === "object" &&
        parsedJson !== null &&
        "id" in parsedJson &&
        (typeof parsedJson.id === "string" || typeof parsedJson.id === "number")
        ? parsedJson.id
        : null;
    await sendError(id, -32600, error instanceof Error ? error.message : "Invalid request");
    return true;
  }

  if (!("id" in message) || message.id === undefined) {
    return true;
  }

  const { id, method, params } = message;
  try {
    if (method === "providers.list") {
      parseProvidersListParams(params ?? {});
      const providers = PROVIDER_IDS.map((providerId) => {
        const runtime = resolveProviderRuntimeById(providerId, process.env);
        return {
          id: providerId,
          command: runtime.command,
          installed: runtime.installed,
        };
      });
      await sendResult(id, { providers });
      return true;
    }

    if (method === "providers.models") {
      const input = parseProvidersModelsParams(params ?? {});
      const providerIds = input.provider ? [input.provider] : [...PROVIDER_IDS];
      const providers = await Promise.all(
        providerIds.map((providerId) => probeProviderModels(providerId, version)),
      );
      await sendResult(id, { providers });
      return true;
    }

    if (method === "project.inspect") {
      const input = parseProjectInspectParams(params);
      await sendResult(id, await inspectProject(input.path));
      return true;
    }

    if (method === "worktree.ensure") {
      await sendResult(id, await ensureWorktree(parseWorktreeEnsureParams(params)));
      return true;
    }

    if (method === "worktree.remove") {
      await sendResult(id, await removeWorktree(parseWorktreeRemoveParams(params)));
      return true;
    }

    if (method === "git.fetch") {
      await sendResult(id, await fetchGit(parseGitFetchParams(params)));
      return true;
    }

    if (method === "git.snapshot") {
      await sendResult(id, await snapshotGit(parseGitSnapshotParams(params)));
      return true;
    }

    if (method === "git.mergeBase") {
      await sendResult(id, await mergeBaseGit(parseGitMergeBaseParams(params)));
      return true;
    }

    if (method === "git.push") {
      await sendResult(id, await pushGit(parseGitPushParams(params)));
      return true;
    }

    if (method === "session.start") {
      await sendResult(id, await sessionHost.start(params));
      return true;
    }

    if (method === "session.prompt") {
      await sendResult(id, await sessionHost.prompt(params));
      return true;
    }

    if (method === "session.cancel") {
      await sendResult(id, await sessionHost.cancel(params));
      return true;
    }

    if (method === "session.stop") {
      await sendResult(id, await sessionHost.stop(params));
      return true;
    }

    if (method === "shutdown") {
      await sendResult(id, { ok: true });
      await sessionHost.stopAll();
      return false;
    }

    await sendError(id, -32601, `Method not found: ${method}`);
    return true;
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      await sendError(id, -32602, error.message);
      return true;
    }
    if (error instanceof AcpError || error instanceof GitError) {
      await sendError(id, -32000, error.message);
      return true;
    }
    await sendError(id, -32603, error instanceof Error ? error.message : String(error));
    return true;
  }
}

function delay(ms: number): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  const timer = setTimeout(() => deferred.resolve(), ms);
  void deferred.promise.finally(() => clearTimeout(timer));
  return deferred.promise;
}

let exiting = false;

async function exitRunner(code: number): Promise<void> {
  if (exiting) return;
  exiting = true;
  try {
    await Promise.race([sessionHost.stopAll(), delay(1500)]);
  } catch {
    // Best effort.
  }
  process.exit(code);
}

async function main(): Promise<void> {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void exitRunner(0);
    });
  }
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => {
      void exitRunner(0);
    });
  }

  const decoder = new TextDecoder();
  const reader = Bun.stdin.stream().getReader();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        const keepRunning = await handleMessage(line);
        if (!keepRunning) return;
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }
  await sessionHost.stopAll().catch(() => { });
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error(`[runner] Fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
