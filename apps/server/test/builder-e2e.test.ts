import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerFile } from "@crispy-factory/contracts";
import { parseItemDto } from "@crispy-factory/contracts";
import {
  cleanupPath,
  getFreePort,
  initGitRepo,
  makeTempBase,
  runCli,
  shutdownServer,
  spawnServe,
  waitForServerFile,
} from "./test-helpers";

function runGit(args: string[], cwd?: string): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function writeE2eFakeAcp(directory: string): string {
  const path = join(directory, "fake-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";

const logPath = process.env.FAKE_ACP_LOG;
const record = (value) => { if (logPath) appendFileSync(logPath, JSON.stringify(value) + "\\n"); };
const writer = Bun.stdout.writer();
const send = async (message) => { writer.write(JSON.stringify(message) + "\\n"); await writer.flush(); };

let mcpServer = null;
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
      if (message.method === "initialize") {
        await send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (message.method === "session/new") {
        mcpServer = (message.params.mcpServers ?? []).find((server) => server.name === "crispy-factory") ?? null;
        await send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-e2e" } });
      } else if (message.method === "session/prompt") {
        record({ prompt: message.params.prompt?.[0]?.text ?? "" });
        writeFileSync("changed-by-builder.txt", "created by fake builder\\n");
        if (mcpServer) {
          const headers = { "content-type": "application/json" };
          for (const header of mcpServer.headers ?? []) headers[header.name.toLowerCase()] = header.value;
          const response = await fetch(mcpServer.url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "crispy_finish", arguments: { outcome: "done", summary: "Updated docs" } },
            }),
          });
          record({ finishResponse: await response.json() });
        }
        await send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      } else if (message.method === "shutdown") {
        await send({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
        continue;
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

describe("builder end-to-end with real runner and fake ACP", () => {
  test(
    "docs item goes backlog -> building -> MCP finish -> reviewing with real git snapshot and no push",
    async () => {
      const base = makeTempBase("crispy-builder-e2e-");
      const home = join(base, "home");
      mkdirSync(home, { recursive: true });
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/e2e-docs.git", "main");
      const bare = join(base, "remote.git");
      runGit(["init", "--bare", bare]);
      const fakeAcp = writeE2eFakeAcp(base);
      const acpLog = join(base, "acp.log");
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_ANTIGRAVITY_BIN: fakeAcp,
        FAKE_ACP_LOG: acpLog,
      });
      try {
        const info: ServerFile = await waitForServerFile(
          join(home, "server.json"),
          proc,
          `http://127.0.0.1:${port}`,
        );

        const projectAdded = await runCli(home, [
          "project",
          "add",
          "--local",
          repo,
          "--slug",
          "e2e-docs",
          "--json",
        ]);
        expect(projectAdded.exitCode).toBe(0);

        runGit(["remote", "set-url", "origin", bare], repo);
        runGit(["push", "-u", "origin", "main"], repo);

        const itemAdded = await runCli(home, [
          "item",
          "add",
          "--project",
          "e2e-docs",
          "--title",
          "Update README",
          "--body",
          "Document the thing",
          "--type",
          "docs",
          "--json",
        ]);
        expect(itemAdded.exitCode).toBe(0);
        const item = parseItemDto(JSON.parse(itemAdded.stdout));

        const authHeaders = { authorization: `Bearer ${info.token}` };
        let current = item;
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const response = await fetch(`${info.url}/api/items/${item.id}`, { headers: authHeaders });
          expect(response.status).toBe(200);
          current = parseItemDto(await response.json());
          if (current.stage === "reviewing" || current.stage === "blocked") break;
          // Polling the spawned server and builder ACP subprocess; real time is required across processes.
          await Bun.sleep(100);
        }

        expect(current.stage).toBe("reviewing");
        expect(current.builderSummary).toBe("Updated docs");
        expect(current.headSha).toMatch(/^[0-9a-f]{40}$/);
        expect(current.reproductionJson).toBeNull();
        expect(current.branchName).toBe(`crispy/${item.id}`);

        expect(existsSync(acpLog)).toBe(true);
        const logLines = readFileSync(acpLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const promptEntry = logLines.find((entry) => typeof entry.prompt === "string");
        expect(String(promptEntry?.prompt)).toContain("<request>");
        expect(String(promptEntry?.prompt)).toContain("Make the documentation change");
        const finishEntry = logLines.find((entry) => entry.finishResponse !== undefined);
        const finishResponse = finishEntry?.finishResponse as
          | { result?: { isError?: boolean; structuredContent?: { recorded?: boolean; stage?: string; headSha?: string } } }
          | undefined;
        expect(finishResponse?.result?.isError).toBe(false);
        expect(finishResponse?.result?.structuredContent).toMatchObject({
          recorded: true,
          stage: "reviewing",
          headSha: current.headSha,
        });

        const commitStat = runGit(["-C", repo, "show", "--stat", "--pretty=format:%s", current.headSha!]);
        expect(commitStat).toContain(`crispy: Update README`);
        expect(commitStat).toContain("changed-by-builder.txt");
        const remoteBranch = Bun.spawnSync(
          ["git", "--git-dir", bare, "rev-parse", "--verify", `refs/heads/crispy/${item.id}`],
          { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        );
        expect(remoteBranch.exitCode).not.toBe(0);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );
});
