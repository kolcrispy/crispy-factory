import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseServerFile, type ServerFile } from "@crispy-factory/contracts";

export const CLI_ENTRY = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
export const REPO_ROOT = resolve(dirname(CLI_ENTRY), "../../..");

export interface ServerProcess {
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

export function spawnServe(
  home: string,
  port: number,
  extraEnv: Record<string, string | undefined> = {},
): ServerProcess {
  return Bun.spawn([process.execPath, CLI_ENTRY, "serve", "--port", String(port)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CRISPY_HOME: home,
      CRISPY_ANTIGRAVITY_BIN: join(home, "missing-agy"),
      CRISPY_OMP_BIN: join(home, "missing-omp"),
      ...extraEnv,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

export async function getFreePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = server.port;
  await server.stop(true);
  if (port === undefined) throw new Error("Failed to allocate a free port");
  return port;
}

export async function waitForServerFile(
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
    // Integration tests poll a child process; deterministic timers cannot observe a separate OS process.
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for server.json");
}

export async function shutdownServer(proc: ServerProcess, timeoutMs = 10_000): Promise<number> {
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

export async function cleanupPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch {
      // Windows can hold SQLite or git handles briefly after child processes exit.
      await Bun.sleep(100);
    }
  }
}

export async function runCli(
  home: string,
  args: string[],
  options: { env?: Record<string, string | undefined>; input?: string } = {},
) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, CRISPY_HOME: home, ...options.env },
    stdin: options.input !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (options.input !== undefined && proc.stdin) {
    proc.stdin.write(options.input);
    await proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

export function writeFakeGh(directory: string): string {
  const path = join(directory, "fake-gh.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n");
const failFile = process.env.FAKE_GH_FAIL_MODE_FILE;
const failMode = failFile && existsSync(failFile) ? readFileSync(failFile, "utf8").trim() : "";

if (args[0] === "auth" && args[1] === "status") {
  if (failMode === "auth") {
    process.stderr.write("You are not logged into any GitHub hosts. To log in, run: gh auth login\\n");
    process.exit(1);
  }
  process.stdout.write("Logged in to github.com\\n");
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "view") {
  if (failMode === "view-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  const repo = args[2];
  if (!repo || !repo.includes("/")) {
    process.stderr.write("not found\\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      nameWithOwner: repo,
      defaultBranchRef: { name: process.env.FAKE_GH_DEFAULT_BRANCH ?? "main" },
      url: "https://github.com/" + repo,
    }),
  );
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "clone") {
  const dest = args[3];
  if (!dest) {
    process.stderr.write("missing destination\\n");
    process.exit(1);
  }
  if (existsSync(dest)) {
    process.stderr.write("destination already exists\\n");
    process.exit(1);
  }
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, ".clone-marker"), args[2] ?? "");
  process.exit(0);
}

process.stderr.write("unexpected gh args: " + args.join(" ") + "\\n");
process.exit(1);
`,
  );
  return path;
}

export function initGitRepo(path: string, remoteUrl: string | null, branch = "main"): void {
  mkdirSync(path, { recursive: true });
  const git = (args: string[], cwd = path) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    }
  };
  git(["init", "-b", branch, path], dirname(path));
  git(["config", "user.name", "Crispy Test"]);
  git(["config", "user.email", "crispy@example.com"]);
  writeFileSync(join(path, "README.md"), "# fixture\n");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  if (remoteUrl) git(["remote", "add", "origin", remoteUrl]);
}

export function makeTempBase(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
