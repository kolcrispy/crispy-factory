#!/usr/bin/env bun
import {
  SettingsValidationError,
  parseProjectInspectParams,
  parseProvidersListParams,
  parseRunnerIncoming,
  type JsonRpcId,
  type ProjectInspectResult,
} from "@crispy-factory/contracts";
import { PROVIDERS, PROVIDER_IDS } from "@crispy-factory/providers";

const stdoutWriter = Bun.stdout.writer();

async function send(message: unknown): Promise<void> {
  stdoutWriter.write(`${JSON.stringify(message)}\n`);
  await stdoutWriter.flush();
}

async function sendResult(id: JsonRpcId, result: unknown): Promise<void> {
  await send({ jsonrpc: "2.0", id, result });
}

async function sendError(id: JsonRpcId | null, code: number, message: string): Promise<void> {
  await send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function runGit(path: string, gitArgs: string[]): Promise<{ ok: boolean; stdout: string }> {
  try {
    const proc = Bun.spawn(["git", "-C", path, ...gitArgs], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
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
        const definition = PROVIDERS[providerId];
        return {
          id: providerId,
          command: definition.executable,
          installed: Bun.which(definition.executable) !== null,
        };
      });
      await sendResult(id, { providers });
      return true;
    }

    if (method === "project.inspect") {
      const input = parseProjectInspectParams(params);
      await sendResult(id, await inspectProject(input.path));
      return true;
    }

    if (method === "shutdown") {
      await sendResult(id, { ok: true });
      return false;
    }

    await sendError(id, -32601, `Method not found: ${method}`);
    return true;
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      await sendError(id, -32602, error.message);
      return true;
    }
    await sendError(id, -32603, error instanceof Error ? error.message : String(error));
    return true;
  }
}

async function main(): Promise<void> {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      process.exit(0);
    });
  }
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => {
      process.exit(0);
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
}

main()
  .then(async () => {
    try {
      await stdoutWriter.flush();
    } catch {
      // stdout already closed.
    }
    process.exit(0);
  })
  .catch((error) => {
    console.error(`[runner] Fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
