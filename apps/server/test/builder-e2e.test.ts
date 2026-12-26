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
  writeFakeGh,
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
        const promptText = message.params.prompt?.[0]?.text ?? "";
        record({ prompt: promptText });
        const headers = { "content-type": "application/json" };
        if (mcpServer) {
          for (const header of mcpServer.headers ?? []) headers[header.name.toLowerCase()] = header.value;
        }
        if (promptText.includes("You are an independent reviewer for Crispy Factory.")) {
          const match = /[0-9a-f]{40}/.exec(promptText);
          const headSha = match ? match[0] : "";
          if (mcpServer) {
            await fetch(mcpServer.url, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: "crispy_submit_review",
                  arguments: { verdict: "pass", headSha, summary: "Looks good to ship" },
                },
              }),
            });
          }
        } else {
          writeFileSync("changed-by-builder.txt", "created by fake builder\\n");
          if (mcpServer) {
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
    "docs item goes backlog -> building -> MCP finish -> reviewer pass -> real push and fake gh PR publish",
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
      const fakeGh = writeFakeGh(base);
      const ghLog = join(base, "gh.log");
      const ghBodyLog = join(base, "gh-bodies.log");
      const ghState = join(base, "gh-state.json");
      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        CRISPY_ANTIGRAVITY_BIN: fakeAcp,
        FAKE_ACP_LOG: acpLog,
        CRISPY_GH_BIN: fakeGh,
        FAKE_GH_LOG: ghLog,
        FAKE_GH_BODY_LOG: ghBodyLog,
        FAKE_GH_PR_STATE_FILE: ghState,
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
          `Document the thing at ${base}\\secret token=ghp_e2esecret123`,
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
          if (
            current.stage === "blocked" ||
            (current.headSha !== null && current.prHeadSha === current.headSha)
          ) {
            break;
          }
          // Polling the spawned server and builder/reviewer ACP subprocesses; real time is required across processes.
          await Bun.sleep(100);
        }

        expect(current.stage).toBe("reviewing");
        expect(current.builderSummary).toBe("Updated docs");
        expect(current.headSha).toMatch(/^[0-9a-f]{40}$/);
        expect(current.reproductionJson).toBeNull();
        expect(current.branchName).toBe(`crispy/${item.id}`);
        expect(current.prNumber).toBe(1);
        expect(current.prUrl).toBe("https://github.com/acme/e2e-docs/pull/1");
        expect(current.prHeadSha).toBe(current.headSha);
        expect(current.prHeadObservedAt).not.toBeNull();
        const review = current.review as { verdict?: string; headSha?: string; summary?: string } | null;
        expect(review).toMatchObject({ verdict: "pass", headSha: current.headSha, summary: "Looks good to ship" });
        const bodyEntries = readFileSync(ghBodyLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { body: string });
        expect(bodyEntries).toHaveLength(1);
        const prBody = bodyEntries[0]!.body;
        expect(prBody).toContain("## Summary");
        expect(prBody).not.toContain("## Request");
        expect(prBody).not.toContain("Document the thing");
        expect(prBody).toContain("## Review");
        expect(prBody).toContain("- Verdict: `pass`");
        expect(prBody).not.toContain("## Evidence");
        expect(prBody).not.toContain("## Test results");
        expect(prBody).not.toContain("ghp_e2esecret123");
        expect(prBody).not.toContain(base);

        const state = JSON.parse(readFileSync(ghState, "utf8")) as {
          prs: Array<Record<string, unknown>>;
        };
        state.prs[0]!.headRefOid = current.headSha;
        state.prs[0]!.statusCheckRollup = [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];
        state.prs[0]!.files = [{ path: "changed-by-builder.txt" }];
        state.prs[0]!.mergeable = "MERGEABLE";
        writeFileSync(ghState, JSON.stringify(state));
        const tickResponse = await fetch(`${info.url}/api/tick`, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ project: "e2e-docs" }),
        });
        expect(tickResponse.status).toBe(200);
        const readyResponse = await fetch(`${info.url}/api/items/${item.id}`, { headers: authHeaders });
        expect(readyResponse.status).toBe(200);
        current = parseItemDto(await readyResponse.json());
        expect(current.stage).toBe("ready");
        expect(current.checks).toHaveLength(5);
        const checkNames = current.checks.map((entry) => (entry as { name?: string }).name);
        expect(checkNames).toEqual(["pr_open", "protected_paths", "review", "ci", "mergeable"]);
        expect(
          current.checks.every((entry) => {
            const stateValue = (entry as { state?: string }).state;
            return stateValue === "pass" || stateValue === "skipped";
          }),
        ).toBe(true);

        expect(existsSync(acpLog)).toBe(true);
        const logLines = readFileSync(acpLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const promptEntry = logLines.find((entry) => typeof entry.prompt === "string");
        expect(String(promptEntry?.prompt)).toContain("<request>");
        expect(String(promptEntry?.prompt)).toContain("Make the documentation change");
        const reviewerPromptEntry = logLines.find(
          (entry) =>
            typeof entry.prompt === "string" &&
            String(entry.prompt).includes("You are an independent reviewer for Crispy Factory."),
        );
        expect(String(reviewerPromptEntry?.prompt)).toContain(`Review commit ${current.headSha} against base main.`);
        expect(String(reviewerPromptEntry?.prompt)).toContain("Do not modify files, do not commit, do not push, do not create a PR.");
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
        expect(commitStat).toContain(`docs: Update README`);
        expect(commitStat).toContain("changed-by-builder.txt");
        const remoteHead = runGit(["--git-dir", bare, "rev-parse", `refs/heads/crispy/${item.id}`]);
        expect(remoteHead).toBe(current.headSha ?? "");
        const ghLogLines = readFileSync(ghLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(ghLogLines.some((args) => args[0] === "pr" && args[1] === "list")).toBe(true);
        expect(ghLogLines.some((args) => args[0] === "pr" && args[1] === "create")).toBe(true);
      } finally {
        await shutdownServer(proc);
        await cleanupPath(base);
      }
    },
    90_000,
  );
});
