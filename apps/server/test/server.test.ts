import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_FACTORY_SETTINGS,
  parseErrorResponse,
  parseFactorySettings,
  parseProvidersModelsResult,
  parseServerFile,
  parseStatusResponse,
  type FactorySettings,
  type ServerFile,
} from "@crispy-factory/contracts";

const cliEntry = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const repoRoot = resolve(dirname(cliEntry), "../../..");

interface ServerProcess {
  exitCode: number | null;
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  stdin: {
    write(data: string): number | Promise<number>;
    flush(): number | Promise<number>;
  };
  kill(): void;
}

function spawnServe(
  home: string,
  port: number,
  options: { env?: Record<string, string | undefined>; detached?: boolean } = {},
): ServerProcess {
  return Bun.spawn([process.execPath, cliEntry, "serve", "--port", String(port)], {
    cwd: repoRoot,
    env: { ...process.env, CRISPY_HOME: home, ...options.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(options.detached ? { detached: true } : {}),
  });
}

async function getFreePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = server.port;
  await server.stop(true);
  if (port === undefined) throw new Error("Failed to allocate a free port");
  return port;
}

async function waitForServerFile(
  path: string,
  proc: ServerProcess,
  expectedUrl: string,
  timeoutMs = 30_000,
): Promise<ServerFile> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const info = parseServerFile(JSON.parse(readFileSync(path, "utf8")));
        if (info.url === expectedUrl) return info;
      } catch {
        // File is still being written.
      }
    }
    if (proc.exitCode !== null) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`Server exited early (${proc.exitCode}): ${stderr}`);
    }
    // Integration test polls a child process; deterministic timers cannot observe a separate OS process.
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for server.json");
}

async function shutdownServer(proc: ServerProcess, timeoutMs = 10_000): Promise<number> {
  if (proc.exitCode !== null) return proc.exitCode;
  try {
    proc.stdin.write("shutdown\n");
    await proc.stdin.flush();
  } catch {
    // Stdin may already be closed.
  }
  const timeout = Promise.withResolvers<number>();
  // Integration test races a child process exit against a real watchdog delay.
  const timer = setTimeout(() => timeout.resolve(-1), timeoutMs);
  const exitCode = await Promise.race([proc.exited, timeout.promise]);
  clearTimeout(timer);
  if (exitCode === -1) {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }
  return exitCode;
}

async function runCliProcess(home: string, args: string[]) {
  const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
    cwd: repoRoot,
    env: { ...process.env, CRISPY_HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function cleanupHome(home: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch {
      // Windows can hold SQLite handles briefly after the child exits.
      await Bun.sleep(100);
    }
  }
}

function writeModelsFakeAcp(directory: string): string {
  const path = join(directory, "models-fake-acp.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_ACP_LOG;
const record = (value) => { if (log) appendFileSync(log, JSON.stringify(value) + "\\n"); };
const writer = Bun.stdout.writer();
const send = async (message) => { writer.write(JSON.stringify(message) + "\\n"); await writer.flush(); };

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
        record({ sessionNew: message.params?.cwd ?? "" });
        await send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            sessionId: "acp-models",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                ],
              },
              {
                id: "thought_level",
                name: "Thinking",
                category: "thought_level",
                type: "select",
                currentValue: "high",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "XHigh" },
                ],
              },
            ],
          },
        });
      } else if (message.method === "shutdown") {
        await send({ jsonrpc: "2.0", id: message.id, result: { ok: true } });
      }
    }
    index = buffer.indexOf("\\n");
  }
}
`,
  );
  return path;
}

function fieldValues(rows: unknown[], field: string): string[] {
  return rows.flatMap((row) => {
    if (typeof row !== "object" || row === null) return [];
    const entry = Object.entries(row).find(([key]) => key === field);
    return typeof entry?.[1] === "string" ? [entry[1]] : [];
  });
}

describe("crispy serve", () => {
  test(
    "starts, serves health/status/settings, migrates SQLite, and shuts down cleanly",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-server-"));
      const port = await getFreePort();
      const proc = spawnServe(home, port);
      try {
        const serverFile = join(home, "server.json");
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);

        expect(info.url).toBe(`http://127.0.0.1:${port}`);
        expect(Buffer.from(info.token, "hex").length).toBeGreaterThanOrEqual(32);
        expect(info.token).toMatch(/^[0-9a-f]{64}$/);
        if (process.platform !== "win32") {
          expect(statSync(serverFile).mode & 0o777).toBe(0o600);
        }
        for (const dir of ["projects", "worktrees", "logs"]) {
          expect(existsSync(join(home, dir))).toBe(true);
        }
        expect(existsSync(join(home, "crispy.db"))).toBe(true);

        const health = await fetch(`${info.url}/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ ok: true });

        const noAuth = await fetch(`${info.url}/api/status`);
        expect(noAuth.status).toBe(401);
        const noAuthBody = parseErrorResponse(await noAuth.json());
        expect(noAuthBody.error.code).toBe("unauthorized");

        const wrongAuth = await fetch(`${info.url}/api/status`, {
          headers: { authorization: `Bearer ${"0".repeat(64)}` },
        });
        expect(wrongAuth.status).toBe(401);

        const authHeaders = { authorization: `Bearer ${info.token}` };
        const statusResponse = await fetch(`${info.url}/api/status`, { headers: authHeaders });
        expect(statusResponse.status).toBe(200);
        const status = parseStatusResponse(await statusResponse.json());
        expect(status.server.url).toBe(info.url);
        expect(status.projects).toEqual([]);
        expect(status.runner.ok).toBe(true);
        expect(Array.isArray(status.runner.providers)).toBe(true);

        const settingsResponse = await fetch(`${info.url}/api/settings`, { headers: authHeaders });
        expect(settingsResponse.status).toBe(200);
        expect(parseFactorySettings(await settingsResponse.json())).toEqual(DEFAULT_FACTORY_SETTINGS);

        const patchResponse = await fetch(`${info.url}/api/settings`, {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            set: { maxConcurrentSessions: 4, protectedPaths: ["**/secrets/**"], requireCi: false },
          }),
        });
        expect(patchResponse.status).toBe(200);
        const patched: FactorySettings = parseFactorySettings(await patchResponse.json());
        expect(patched.maxConcurrentSessions).toBe(4);
        expect(patched.protectedPaths).toEqual(["**/secrets/**"]);
        expect(patched.requireCi).toBe(false);

        const unsetResponse = await fetch(`${info.url}/api/settings`, {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ unset: ["requireCi"] }),
        });
        expect(unsetResponse.status).toBe(200);
        const unsetBody: FactorySettings = parseFactorySettings(await unsetResponse.json());
        expect(unsetBody.requireCi).toBe(true);

        for (const [body, expectedMessage] of [
          [{ set: { testCommand: "echo hi" } }, "testCommand"],
          [{ set: { evidenceCommand: "echo hi" } }, "evidenceCommand"],
          [{ unset: ["testCommand"] }, "testCommand"],
          [{ set: { maxConcurrentSessions: 0 } }, "maxConcurrentSessions"],
          [{ delete: ["autoMerge"] }, "delete"],
        ] as const) {
          const response = await fetch(`${info.url}/api/settings`, {
            method: "PATCH",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(response.status).toBe(400);
          const errorBody = parseErrorResponse(await response.json());
          expect(errorBody.error.code).toBe("validation_error");
          expect(errorBody.error.message).toContain(expectedMessage);
        }

        const cliStatus = await runCliProcess(home, ["status", "--json"]);
        expect(cliStatus.exitCode).toBe(0);
        expect(cliStatus.stderr).toBe("");
        const cliStatusJson = parseStatusResponse(JSON.parse(cliStatus.stdout));
        expect(cliStatusJson.server.url).toBe(info.url);

        const humanStatus = await runCliProcess(home, ["status"]);
        expect(humanStatus.exitCode).toBe(0);
        expect(humanStatus.stdout).toContain(`Server: ${info.url}`);

        const cliSet = await runCliProcess(home, [
          "settings",
          "set",
          "maxRevisionRounds=7",
          "builderProvider=omp",
          'protectedPaths=["a/**"]',
          "--json",
        ]);
        expect(cliSet.exitCode).toBe(0);
        const cliSetJson = parseFactorySettings(JSON.parse(cliSet.stdout));
        expect(cliSetJson.maxRevisionRounds).toBe(7);
        expect(cliSetJson.builderProvider).toBe("omp");
        expect(cliSetJson.protectedPaths).toEqual(["a/**"]);

        const cliGet = await runCliProcess(home, ["settings", "get", "--json"]);
        expect(cliGet.exitCode).toBe(0);
        const cliGetJson = parseFactorySettings(JSON.parse(cliGet.stdout));
        expect(cliGetJson.maxRevisionRounds).toBe(7);
        expect(cliGetJson.builderProvider).toBe("omp");

        const cliUnknown = await runCliProcess(home, ["settings", "set", "testCommand=echo hi"]);
        expect(cliUnknown.exitCode).toBe(2);
        expect(cliUnknown.stdout).toBe("");
        expect(cliUnknown.stderr).toContain("testCommand");

        const cliUnset = await runCliProcess(home, ["settings", "unset", "maxRevisionRounds", "--json"]);
        expect(cliUnset.exitCode).toBe(0);
        const cliUnsetJson = parseFactorySettings(JSON.parse(cliUnset.stdout));
        expect(cliUnsetJson.maxRevisionRounds).toBe(3);

        const db = new Database(join(home, "crispy.db"));
        try {
          db.run("PRAGMA busy_timeout = 5000");
          expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });

          const tableNames = fieldValues(
            db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
            "name",
          );
          for (const table of ["Project", "Item", "Session", "SessionEvent", "ItemEvent", "Setting"]) {
            expect(tableNames).toContain(table);
          }

          const indexNames = fieldValues(
            db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all(),
            "name",
          );
          for (const index of [
            "Item_projectId_stage_idx",
            "Session_itemId_role_idx",
            "Session_projectId_status_idx",
            "Project_slug_active_key",
          ]) {
            expect(indexNames).toContain(index);
          }

          expect(fieldValues(db.query("PRAGMA table_info('Project')").all(), "name")).toContain("archivedAt");

          const itemColumns = fieldValues(db.query("PRAGMA table_info('Item')").all(), "name");
          expect(itemColumns).toContain("prHeadSha");
          expect(itemColumns).toContain("prHeadObservedAt");

          const insertProject = db.prepare(
            `INSERT INTO Project (id, slug, name, kind, repoPath, remoteUrl, githubOwner, githubRepo, defaultBranch, updatedAt, archivedAt)
             VALUES (?, ?, ?, 'local', '/tmp/repo', 'git@github.com:owner/repo.git', 'owner', 'repo', 'main', CURRENT_TIMESTAMP, ?)`,
          );
          insertProject.run("p1", "reuse-me", "Old", "2026-01-01T00:00:00.000Z");
          insertProject.run("p2", "reuse-me", "New", null);
          expect(() => insertProject.run("p3", "reuse-me", "Dup", null)).toThrow();

          const insertItem = db.prepare(
            "INSERT INTO Item (id, projectId, title, body, stage, updatedAt) VALUES (?, ?, ?, '', ?, CURRENT_TIMESTAMP)",
          );
          insertItem.run("i1", "p2", "Build", "building");
          insertItem.run("i2", "p2", "Review", "reviewing");
          insertItem.run("i3", "p2", "Queued", "queued");
          insertItem.run("i4", "p2", "Blocked", "blocked");
          insertItem.run("i5", "p2", "Backlog", "backlog");
          insertItem.run("i6", "p1", "Archived project item", "queued");

          const statusWithDataResponse = await fetch(`${info.url}/api/status`, { headers: authHeaders });
          expect(statusWithDataResponse.status).toBe(200);
          const statusWithData = parseStatusResponse(await statusWithDataResponse.json());
          expect(statusWithData.projects).toEqual([
            { slug: "reuse-me", activeItems: 2, queued: 1, blocked: 1 },
          ]);
        } finally {
          db.close();
        }

        const exitCode = await shutdownServer(proc);
        expect(exitCode).toBe(0);
        expect(existsSync(serverFile)).toBe(false);

        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(stdout).toBe("");
        expect(stderr).not.toContain(info.token);
        expect(stderr).toContain(info.url);
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    90_000,
  );

  test(
    "removes server.json when the launcher is terminated abruptly",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-killed-"));
      const port = await getFreePort();
      const proc = spawnServe(home, port);
      try {
        const serverFile = join(home, "server.json");
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);

        proc.kill();
        await proc.exited;

        const deadline = Date.now() + 8000;
        while (existsSync(serverFile) && Date.now() < deadline) {
          // Polling the filesystem because the detached server shuts down asynchronously.
          await Bun.sleep(50);
        }
        expect(existsSync(serverFile)).toBe(false);
        await expect(fetch(`${info.url}/health`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    30_000,
  );

  test(
    "overwrites a stale server.json and refuses to start a second server over a healthy one",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-stale-"));
      const serverFile = join(home, "server.json");
      const stale = { url: "http://127.0.0.1:1", token: "a".repeat(64) };
      writeFileSync(serverFile, JSON.stringify(stale));

      const port = await getFreePort();
      const proc = spawnServe(home, port);
      try {
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);
        expect(info.url).toBe(`http://127.0.0.1:${port}`);
        expect(info.token).not.toBe(stale.token);

        const second = spawnServe(home, port);
        const secondExit = await second.exited;
        const secondStderr = await new Response(second.stderr).text();
        expect(secondExit).toBe(1);
        expect(secondStderr).toContain("already running");

        expect((await fetch(`${info.url}/health`)).status).toBe(200);
        expect(parseServerFile(JSON.parse(readFileSync(serverFile, "utf8")))).toEqual(info);
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    60_000,
  );

  test.if(process.platform === "win32")(
    "does not allocate visible console windows for gh or cmd.exe children on Windows",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-win-console-"));
      const probeScript = join(home, "probe.ts");
      const fakeGhScript = join(home, "fake-gh.ts");
      const probeOut = join(home, "probe-out.json");

      const probeSource = `
import { dlopen, FFIType } from "bun:ffi";
const k32 = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });
const u32 = dlopen("user32.dll", { IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.bool } });
const hwnd = k32.symbols.GetConsoleWindow();
const visible = hwnd ? u32.symbols.IsWindowVisible(hwnd) : false;
console.log(JSON.stringify({ hwnd: Number(hwnd), visible }));
`;
      writeFileSync(probeScript, probeSource);
      writeFileSync(
        fakeGhScript,
        `
import { writeFileSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";

const k32 = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });
const u32 = dlopen("user32.dll", { IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.bool } });
const hwnd = k32.symbols.GetConsoleWindow();
const direct = { hwnd: Number(hwnd), visible: hwnd ? u32.symbols.IsWindowVisible(hwnd) : false };

const grandchild = Bun.spawn(["cmd.exe", "/c", process.execPath, ${JSON.stringify(probeScript)}], {
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
});
const grandchildText = (await new Response(grandchild.stdout).text()).trim();
await grandchild.exited;
const cmdGrandchild = JSON.parse(grandchildText);

writeFileSync(process.env.PROBE_OUT!, JSON.stringify({ direct, cmdGrandchild }));
process.exit(1);
`,
      );

      const port = await getFreePort();
      const proc = spawnServe(home, port, {
        detached: true,
        env: { CRISPY_GH_BIN: fakeGhScript, PROBE_OUT: probeOut },
      });
      try {
        const serverFile = join(home, "server.json");
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);

        const response = await fetch(`${info.url}/api/projects`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${info.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ kind: "github", repo: "owner/repo" }),
        });
        expect(response.ok).toBe(false);
        expect(existsSync(probeOut)).toBe(true);

        const result = JSON.parse(readFileSync(probeOut, "utf8")) as {
          direct: { hwnd: number; visible: boolean };
          cmdGrandchild: { hwnd: number; visible: boolean };
        };
        expect(result.direct).toEqual({ hwnd: 0, visible: false });
        expect(result.cmdGrandchild).toEqual({ hwnd: 0, visible: false });
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    60_000,
  );

  test(
    "GET /api/models and crispy models probe providers freshly and report per-provider results",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-models-"));
      const port = await getFreePort();
      const fakeAcp = writeModelsFakeAcp(home);
      const acpLog = join(home, "acp.log");
      const proc = spawnServe(home, port, {
        env: {
          CRISPY_ANTIGRAVITY_BIN: fakeAcp,
          CRISPY_OMP_BIN: join(home, "missing-omp"),
          FAKE_ACP_LOG: acpLog,
        },
      });
      try {
        const serverFile = join(home, "server.json");
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);
        const authHeaders = { authorization: `Bearer ${info.token}` };
        const sessionNewCount = () =>
          existsSync(acpLog)
            ? readFileSync(acpLog, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { sessionNew?: string })
              .filter((entry) => entry.sessionNew !== undefined).length
            : 0;

        const modelsResponse = await fetch(`${info.url}/api/models`, { headers: authHeaders });
        expect(modelsResponse.status).toBe(200);
        const models = parseProvidersModelsResult(await modelsResponse.json());
        expect(models.providers.map((provider) => provider.id)).toEqual(["antigravity", "omp"]);
        const antigravity = models.providers.find((provider) => provider.id === "antigravity");
        expect(antigravity?.installed).toBe(true);
        expect(antigravity?.models).toEqual([
          { value: "gemini-4-neon", name: "Gemini 4 Neon", current: true },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon", current: false },
        ]);
        expect(antigravity?.thinkingLevels).toEqual({
          options: ["low", "medium", "high", "xhigh"],
          current: "high",
        });
        expect(antigravity?.error).toBeUndefined();
        const omp = models.providers.find((provider) => provider.id === "omp");
        expect(omp?.installed).toBe(false);
        expect(omp?.models).toEqual([]);
        expect(omp?.error).toContain("not installed");
        expect(sessionNewCount()).toBe(1);

        const second = await fetch(`${info.url}/api/models`, { headers: authHeaders });
        expect(second.status).toBe(200);
        parseProvidersModelsResult(await second.json());
        expect(sessionNewCount()).toBe(2);

        const onlyAntigravity = await fetch(`${info.url}/api/models?provider=antigravity`, {
          headers: authHeaders,
        });
        expect(onlyAntigravity.status).toBe(200);
        const onlyAntigravityBody = parseProvidersModelsResult(await onlyAntigravity.json());
        expect(onlyAntigravityBody.providers.map((provider) => provider.id)).toEqual(["antigravity"]);
        expect(sessionNewCount()).toBe(3);

        const onlyOmp = await fetch(`${info.url}/api/models?provider=omp`, { headers: authHeaders });
        expect(onlyOmp.status).toBe(200);
        const onlyOmpBody = parseProvidersModelsResult(await onlyOmp.json());
        expect(onlyOmpBody.providers.map((provider) => provider.id)).toEqual(["omp"]);
        expect(onlyOmpBody.providers[0]?.installed).toBe(false);
        expect(sessionNewCount()).toBe(3);

        const invalidProvider = await fetch(`${info.url}/api/models?provider=bogus`, {
          headers: authHeaders,
        });
        expect(invalidProvider.status).toBe(400);
        const invalidBody = parseErrorResponse(await invalidProvider.json());
        expect(invalidBody.error.code).toBe("validation_error");
        expect(invalidBody.error.message).toContain("provider");

        const wrongMethod = await fetch(`${info.url}/api/models`, {
          method: "POST",
          headers: authHeaders,
        });
        expect(wrongMethod.status).toBe(405);

        const cliJson = await runCliProcess(home, ["models", "--json"]);
        expect(cliJson.exitCode).toBe(0);
        expect(cliJson.stderr).toBe("");
        const cliModels = parseProvidersModelsResult(JSON.parse(cliJson.stdout));
        expect(cliModels.providers.map((provider) => provider.id)).toEqual(["antigravity", "omp"]);
        expect(sessionNewCount()).toBe(4);

        const cliHuman = await runCliProcess(home, ["models"]);
        expect(cliHuman.exitCode).toBe(0);
        expect(cliHuman.stderr).toBe("");
        expect(cliHuman.stdout).toContain("antigravity");
        expect(cliHuman.stdout).toContain("gemini-4-neon");
        expect(cliHuman.stdout).toContain("Gemini 4 Neon");
        expect(cliHuman.stdout).toContain("thinking: high (low, medium, high, xhigh)");
        expect(cliHuman.stdout).toContain("omp (not installed)");
        expect(sessionNewCount()).toBe(5);

        const cliOnlyOmp = await runCliProcess(home, ["models", "--provider", "omp", "--json"]);
        expect(cliOnlyOmp.exitCode).toBe(0);
        const cliOnlyOmpBody = parseProvidersModelsResult(JSON.parse(cliOnlyOmp.stdout));
        expect(cliOnlyOmpBody.providers.map((provider) => provider.id)).toEqual(["omp"]);
        expect(sessionNewCount()).toBe(5);

        const cliInvalid = await runCliProcess(home, ["models", "--provider", "bogus"]);
        expect(cliInvalid.exitCode).toBe(2);
        expect(cliInvalid.stderr).toContain("Unknown provider");
        expect(sessionNewCount()).toBe(5);
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    60_000,
  );

  test(
    "POST /api/shutdown requires auth and stops the server cleanly",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-api-shutdown-"));
      const port = await getFreePort();
      const proc = spawnServe(home, port);
      try {
        const serverFile = join(home, "server.json");
        const info = await waitForServerFile(serverFile, proc, `http://127.0.0.1:${port}`);

        const unauth = await fetch(`${info.url}/api/shutdown`, { method: "POST" });
        expect(unauth.status).toBe(401);
        expect((await fetch(`${info.url}/health`)).status).toBe(200);

        const ok = await fetch(`${info.url}/api/shutdown`, {
          method: "POST",
          headers: { authorization: `Bearer ${info.token}` },
        });
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ ok: true });

        expect(await proc.exited).toBe(0);
        expect(existsSync(serverFile)).toBe(false);
      } finally {
        await shutdownServer(proc);
        await cleanupHome(home);
      }
    },
    60_000,
  );
});

describe("crispy start and stop", () => {
  test(
    "starts in background, writes logs, is idempotent, rejects port conflict, and stops cleanly",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "crispy-start-stop-"));
      const port = await getFreePort();
      const otherPort = await getFreePort();
      const serverFile = join(home, "server.json");
      const logFile = join(home, "logs", "server.log");
      try {
        const started = await runCliProcess(home, ["start", "--port", String(port), "--json"]);
        expect(started.exitCode).toBe(0);
        const startJson = JSON.parse(started.stdout) as {
          ok: boolean;
          alreadyRunning: boolean;
          url: string;
          logFile: string;
        };
        expect(startJson.ok).toBe(true);
        expect(startJson.alreadyRunning).toBe(false);
        expect(startJson.url).toBe(`http://127.0.0.1:${port}`);
        expect(startJson.logFile).toBe(logFile);

        // Daemon must remain alive after `crispy start` exits.
        expect((await fetch(`${startJson.url}/health`)).status).toBe(200);
        const info = parseServerFile(JSON.parse(readFileSync(serverFile, "utf8")));
        expect(existsSync(logFile)).toBe(true);
        const logText = readFileSync(logFile, "utf8");
        expect(logText).toContain(startJson.url);
        expect(logText).not.toContain(info.token);

        const again = await runCliProcess(home, ["start", "--json"]);
        expect(again.exitCode).toBe(0);
        expect(JSON.parse(again.stdout).alreadyRunning).toBe(true);

        const conflict = await runCliProcess(home, ["start", "--port", String(otherPort)]);
        expect(conflict.exitCode).toBe(5);
        expect(conflict.stderr).toContain("already running");

        const stopped = await runCliProcess(home, ["stop", "--json"]);
        expect(stopped.exitCode).toBe(0);
        expect(JSON.parse(stopped.stdout)).toEqual({
          ok: true,
          wasRunning: true,
          stopped: true,
          url: startJson.url,
        });
        expect(existsSync(serverFile)).toBe(false);
        await expect(fetch(`${startJson.url}/health`, { signal: AbortSignal.timeout(500) })).rejects.toThrow();

        const stopAgain = await runCliProcess(home, ["stop", "--json"]);
        expect(stopAgain.exitCode).toBe(0);
        expect(JSON.parse(stopAgain.stdout)).toEqual({
          ok: true,
          wasRunning: false,
          stopped: false,
          url: null,
        });
      } finally {
        await runCliProcess(home, ["stop"]);
        await cleanupHome(home);
      }
    },
    60_000,
  );
});
