import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseProvidersListResult } from "@crispy-factory/contracts";
import { RunnerHost } from "../src/runner/host";
import { cleanupPath, initGitRepo, makeTempBase } from "./test-helpers";

function writeFakeCrashingRunner(directory: string): string {
  const path = join(directory, "fake-runner.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const log = process.env.FAKE_RUNNER_LOG;
const count = log && existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).length : 0;
if (log) appendFileSync(log, Date.now() + " " + process.pid + "\\n");
if (count < 3) process.exit(1);

const writer = Bun.stdout.writer();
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
      if (message.method === "providers.list") {
        writer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              providers: [
                { id: "omp", command: "omp", installed: true },
                { id: "antigravity", command: "agy", installed: false },
              ],
            },
          }) + "\\n",
        );
        await writer.flush();
      } else if (message.method === "shutdown") {
        writer.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }) + "\\n");
        await writer.flush();
        process.exit(0);
      } else {
        writer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          }) + "\\n",
        );
        await writer.flush();
      }
    }
    index = buffer.indexOf("\\n");
  }
}
process.exit(0);
`,
  );
  return path;
}

describe("runner host", () => {
  test(
    "spawns the real runner, runs providers.list and project.inspect, and stops via shutdown RPC",
    async () => {
      const base = makeTempBase("crispy-runner-real-");
      const repo = join(base, "repo");
      initGitRepo(repo, "https://github.com/acme/demo.git", "main");
      const plain = join(base, "plain");
      mkdirSync(plain, { recursive: true });

      const host = new RunnerHost();
      try {
        await host.start();
        expect(host.getStatus().ok).toBe(true);
        const details = host.getProviderDetails();
        expect(details.map((provider) => provider.id)).toEqual(["antigravity", "omp"]);
        expect(details.map((provider) => provider.command)).toEqual(["agy", "omp"]);

        const listed = parseProvidersListResult(await host.request("providers.list", {}));
        expect(listed.providers).toHaveLength(2);

        const inspected = await host.inspectProject(repo);
        expect(inspected.isGit).toBe(true);
        expect(inspected.remoteUrl).toBe("https://github.com/acme/demo.git");
        expect(inspected.defaultBranch).toBe("main");

        const plainInspect = await host.inspectProject(plain);
        expect(plainInspect.isGit).toBe(false);
        expect(plainInspect.remoteUrl).toBeNull();
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
      expect(host.getStatus()).toEqual({ ok: false, providers: [] });
    },
    30_000,
  );

  test(
    "restarts a crashing runner with the configured backoff sequence and reports providers",
    async () => {
      const base = makeTempBase("crispy-runner-crash-");
      const fakeRunner = writeFakeCrashingRunner(base);
      const spawnLog = join(base, "spawns.log");
      const host = new RunnerHost({
        entryPath: fakeRunner,
        backoffMs: [80, 160, 320],
        env: { FAKE_RUNNER_LOG: spawnLog },
      });
      try {
        await host.start();
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const status = host.getStatus();
          if (status.ok && status.providers.includes("omp")) break;
          // Polling a crash/restart loop with real backoff delays; fake timers cannot drive child process exits.
          await Bun.sleep(25);
        }

        expect(host.getStatus()).toEqual({ ok: true, providers: ["omp"] });
        const details = host.getProviderDetails();
        expect(details.find((provider) => provider.id === "antigravity")?.installed).toBe(false);

        const lines = readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean);
        expect(lines).toHaveLength(4);
        const times = lines.map((line) => Number(line.split(" ")[0]));
        expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(70);
        expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(150);
        expect(times[3]! - times[2]!).toBeGreaterThanOrEqual(300);
      } finally {
        await host.stop();
        await cleanupPath(base);
      }
      expect(host.getStatus()).toEqual({ ok: false, providers: [] });
    },
    20_000,
  );
});
