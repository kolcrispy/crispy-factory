import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, normalizeAcpUpdate } from "../src/acp/client";
import { resolveAntigravityRuntime } from "../src/antigravity";
import { resolveOmpRuntime } from "../src/omp";

function writeFakeAcp(directory: string): string {
  const path = join(directory, "fake-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_ACP_LOG;
const record = (value) => { if (log) appendFileSync(log, JSON.stringify(value) + "\\n"); };
const writer = Bun.stdout.writer();
const send = async (message) => { writer.write(JSON.stringify(message) + "\\n"); await writer.flush(); };
process.stderr.write("fake acp started\\n");
let pendingPrompt = null;
let permSeq = 1;

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let index = buffer.indexOf("\\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      const message = JSON.parse(line);
      record({ received: message });
      if (message.method === "initialize") {
        await send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (message.method === "session/new") {
        await send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-session-1" } });
      } else if (message.method === "session/prompt") {
        const text = message.params?.prompt?.[0]?.text ?? "";
        await send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } },
        });
        pendingPrompt = { id: message.id, sessionId: message.params.sessionId, text, permId: 1000 + permSeq++ };
        await send({
          jsonrpc: "2.0",
          id: pendingPrompt.permId,
          method: "session/request_permission",
          params: {
            sessionId: message.params.sessionId,
            toolCall: { toolCallId: "tool-1", title: "Run command" },
            options: [
              { optionId: "reject-1", name: "Reject", kind: "reject_once" },
              { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
              { optionId: "allow-2", name: "Allow always", kind: "allow_always" },
            ],
          },
        });
      } else if (message.method === "session/cancel") {
        record({ cancelled: message.params.sessionId });
        if (pendingPrompt) {
          await send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } });
          pendingPrompt = null;
        }
      } else if (message.id !== undefined && message.method === undefined) {
        if (pendingPrompt && message.id === pendingPrompt.permId) {
          await send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: pendingPrompt.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tool-1", status: "completed" } },
          });
          if (pendingPrompt.text !== "cancel-me") {
            await send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
            pendingPrompt = null;
          }
        }
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

function readLog(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("AcpClient", () => {
  test("runs initialize, session/new, prompt, session updates, permission auto-allow, cancel, and close", async () => {
    const directory = mkdtempSync(join(tmpdir(), "crispy-acp-"));
    const fakeAcp = writeFakeAcp(directory);
    const logPath = join(directory, "acp.log");
    const updates: unknown[] = [];
    const stderrLines: string[] = [];
    const client = new AcpClient({
      command: process.execPath,
      args: [fakeAcp],
      env: { FAKE_ACP_LOG: logPath },
      onUpdate: (update) => updates.push(update),
      onStderr: (line) => stderrLines.push(line),
    });

    try {
      const init = await client.initialize({ name: "crispy-factory", version: "9.9.9" });
      expect(init.protocolVersion).toBe(1);

      const mcpServers = [
        {
          type: "http",
          name: "crispy",
          url: "http://127.0.0.1:4317/mcp",
          headers: [{ name: "Authorization", value: "Bearer test-token" }],
        },
      ];
      const session = await client.newSession({ cwd: directory, mcpServers });
      expect(session.sessionId).toBe("acp-session-1");

      const result = await client.prompt("acp-session-1", "hello");
      expect(result.stopReason).toBe("end_turn");

      const updateRecords = updates as Array<Record<string, unknown>>;
      const updateTypes = updateRecords.map((update) => update.type);
      expect(updateTypes).toContain("agent_message_chunk");
      expect(updateTypes).toContain("permission_request");
      expect(updateTypes).toContain("tool_call");
      const permissionUpdate = updateRecords.find((update) => update.type === "permission_request");
      expect(permissionUpdate?.selectedOptionId).toBe("allow-1");
      expect(permissionUpdate?.selectedOptionKind).toBe("allow_once");
      expect(permissionUpdate?.outcome).toBe("selected");

      const logAfterPrompt = readLog(logPath);
      const initialize = logAfterPrompt.find((entry) => {
        const received = entry.received as Record<string, unknown> | undefined;
        return received?.method === "initialize";
      });
      const initParams = (initialize?.received as { params?: Record<string, unknown> } | undefined)?.params;
      expect(initParams?.clientCapabilities).toEqual({});
      expect(initParams?.clientInfo).toEqual({ name: "crispy-factory", version: "9.9.9" });
      expect(JSON.stringify(initParams?.clientCapabilities)).not.toContain("fs");
      expect(JSON.stringify(initParams?.clientCapabilities)).not.toContain("terminal");

      const newSession = logAfterPrompt.find((entry) => {
        const received = entry.received as Record<string, unknown> | undefined;
        return received?.method === "session/new";
      });
      const newSessionParams = (newSession?.received as { params?: Record<string, unknown> } | undefined)?.params;
      expect(newSessionParams?.cwd).toBe(directory);
      expect(newSessionParams?.mcpServers).toEqual(mcpServers);

      const permissionResponse = logAfterPrompt.find((entry) => {
        const received = entry.received as Record<string, unknown> | undefined;
        const result = received?.result as { outcome?: unknown } | undefined;
        return received?.method === undefined && result?.outcome !== undefined;
      });
      const permissionResult = (
        permissionResponse?.received as { result?: { outcome?: { outcome?: string; optionId?: string } } } | undefined
      )?.result;
      expect(permissionResult?.outcome).toEqual({ outcome: "selected", optionId: "allow-1" });

      const cancelPrompt = client.prompt("acp-session-1", "cancel-me");
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const log = readLog(logPath);
        const permissionResponses = log.filter((entry) => {
          const received = entry.received as Record<string, unknown> | undefined;
          const result = received?.result as { outcome?: unknown } | undefined;
          return received?.method === undefined && result?.outcome !== undefined;
        });
        if (permissionResponses.length >= 2) break;
        // Polling subprocess protocol log; real time is needed across processes.
        await Bun.sleep(20);
      }
      client.cancel("acp-session-1");
      expect((await cancelPrompt).stopReason).toBe("cancelled");
      const logAfterCancel = readLog(logPath);
      const cancelNotification = logAfterCancel.find((entry) => {
        const received = entry.received as Record<string, unknown> | undefined;
        return received?.method === "session/cancel";
      });
      expect((cancelNotification?.received as { params?: { sessionId?: string } } | undefined)?.params?.sessionId).toBe(
        "acp-session-1",
      );

      await client.close();
      expect(client.isRunning).toBe(false);
      expect(stderrLines.join("\n")).toContain("fake acp started");
    } finally {
      await client.close().catch(() => { });
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);

  test("close terminates descendant processes holding the session cwd", async () => {
    const directory = mkdtempSync(join(tmpdir(), "crispy-acp-tree-"));
    const workDir = join(directory, "work");
    const pidFile = join(directory, "child.pid");
    const parentScript = join(directory, "spawn-child.ts");
    writeFileSync(
      parentScript,
      `import { mkdirSync, writeFileSync } from "node:fs";
const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
  cwd: process.env.WORK_DIR,
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
  windowsHide: true,
});
writeFileSync(process.env.PID_FILE!, String(child.pid));
setInterval(() => {}, 1000);
`,
    );
    const { mkdirSync, existsSync } = await import("node:fs");
    mkdirSync(workDir, { recursive: true });
    const client = new AcpClient({
      command: process.execPath,
      args: [parentScript],
      cwd: workDir,
      env: { WORK_DIR: workDir, PID_FILE: pidFile },
    });
    let childPid: number | null = null;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !existsSync(pidFile)) {
        await Bun.sleep(25);
      }
      expect(existsSync(pidFile)).toBe(true);
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(childPid).toBeGreaterThan(0);

      await client.close();
      expect(client.isRunning).toBe(false);

      if (process.platform === "win32") {
        let alive = true;
        const stopDeadline = Date.now() + 3000;
        while (Date.now() < stopDeadline) {
          try {
            process.kill(childPid, 0);
            await Bun.sleep(50);
          } catch {
            alive = false;
            break;
          }
        }
        expect(alive).toBe(false);
        rmSync(workDir, { recursive: true, force: true });
        expect(existsSync(workDir)).toBe(false);
      }
    } finally {
      await client.close().catch(() => { });
      if (childPid) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);
});

describe("provider adapters", () => {
  test("resolve PATH commands and env overrides", () => {
    const directory = mkdtempSync(join(tmpdir(), "crispy-provider-"));
    try {
      const fake = writeFakeAcp(directory);
      const antigravity = resolveAntigravityRuntime({ CRISPY_ANTIGRAVITY_BIN: fake });
      expect(antigravity.installed).toBe(true);
      expect(antigravity.command).toBe(process.execPath);
      expect(antigravity.args).toEqual([fake, "acp"]);

      const omp = resolveOmpRuntime({ CRISPY_OMP_BIN: join(directory, "missing-omp") });
      expect(omp.installed).toBe(false);
      expect(omp.args).toEqual(["acp"]);

      const defaults = resolveAntigravityRuntime({});
      expect(defaults.command).toBe("agy");
      expect(defaults.args).toEqual(["acp"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("normalizeAcpUpdate exposes type alongside sessionUpdate", () => {
    const normalized = normalizeAcpUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" },
    });
    expect(normalized.type).toBe("agent_message_chunk");
    expect(normalized.sessionUpdate).toBe("agent_message_chunk");
    expect(normalized.content).toEqual({ type: "text", text: "hi" });
  });
});
