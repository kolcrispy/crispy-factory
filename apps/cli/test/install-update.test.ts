import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = resolve(dirname(cliEntry), "../../..");
const installPs1 = join(repoRoot, "scripts", "install.ps1");
const installSh = join(repoRoot, "scripts", "install.sh");
const releaseScript = join(repoRoot, "scripts", "release.ts");

function buildReleaseTarball(root: string, tag: string): { archivePath: string; sha256: string } {
  const version = tag.replace(/^v/, "");
  const prefix = `crispy-factory-${tag}`;
  const stage = join(root, prefix);
  mkdirSync(join(stage, "apps", "cli", "src"), { recursive: true });
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify(
      {
        name: "crispy-factory",
        version,
        type: "module",
        scripts: { postinstall: "bun -e \"process.exit(0)\"" },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(stage, "apps", "cli", "src", "index.ts"),
    [
      `import { writeFileSync, mkdirSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `const args = process.argv.slice(2);`,
      `const home = process.env.CRISPY_HOME ?? "";`,
      `if (args[0] === "autostart") {`,
      `  mkdirSync(home, { recursive: true });`,
      `  writeFileSync(join(home, "called-autostart.json"), JSON.stringify({ version: ${JSON.stringify(version)}, args }));`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === "start") {`,
      `  mkdirSync(home, { recursive: true });`,
      `  writeFileSync(join(home, "called-start.json"), JSON.stringify({ version: ${JSON.stringify(version)}, args }));`,
      `  process.exit(0);`,
      `}`,
      `console.log(${JSON.stringify(`installed ${version} home=`)} + home);`,
      ``,
    ].join("\n"),
  );
  const archivePath = join(root, `${prefix}.tar.gz`);
  const tar = Bun.spawnSync(["tar", "-czf", archivePath, "-C", root, prefix], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  if (tar.exitCode !== 0) {
    throw new Error(`tar failed: ${tar.stderr.toString()}`);
  }
  const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(archivePath)).digest("hex");
  return { archivePath, sha256 };
}

async function runExec(argv: string[], env: Record<string, string | undefined>, cwd = repoRoot) {
  const proc = Bun.spawn(argv, {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("versioned install, update, rollback, and uninstall", () => {
  test("installs via script, upgrades with daemon auto-stop, prunes old versions, rolls back, rejects bad checksum, and uninstalls safely", async () => {
    const base = mkdtempSync(join(tmpdir(), "crispy-install-test-"));
    const artifactsDir = join(base, "artifacts");
    const installDir = join(base, "install");
    const homeDir = join(base, "home");
    const otherHome = join(base, "other-home");
    mkdirSync(artifactsDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(otherHome, { recursive: true });

    const currentTag = `v${(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string }).version}`;
    const releases = new Map<string, { archivePath: string; sums: string }>();
    for (const tag of ["v0.1.0", "v0.2.0", "v9.0.0", "v9.9.9"]) {
      const built = buildReleaseTarball(artifactsDir, tag);
      const hash = tag === "v9.9.9" ? "0".repeat(64) : built.sha256;
      releases.set(tag, {
        archivePath: built.archivePath,
        sums: `${hash}  crispy-factory-${tag}.tar.gz\n`,
      });
    }

    const latestTag = "v9.0.0";
    let server!: ReturnType<typeof Bun.serve>;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/releases/latest") {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${server.port}/releases/tag/${latestTag}` },
          });
        }
        const match = /^\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (match) {
          const release = releases.get(match[1]!);
          if (!release) return new Response("not found", { status: 404 });
          if (match[2] === `crispy-factory-${match[1]}.tar.gz`) {
            return new Response(readFileSync(release.archivePath));
          }
          if (match[2] === "SHA256SUMS.txt") {
            return new Response(release.sums);
          }
        }
        return new Response("not found", { status: 404 });
      },
    });

    const releaseBaseUrl = `http://127.0.0.1:${server.port}`;
    const env = {
      CRISPY_INSTALL_DIR: installDir,
      CRISPY_HOME: homeDir,
      CRISPY_RELEASE_BASE_URL: releaseBaseUrl,
      CRISPY_SKIP_PATH_EDIT: "1",
    };

    try {
      // 1. Run real installer script for v0.1.0.
      const installCmd =
        process.platform === "win32"
          ? ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installPs1, "-Version", "v0.1.0"]
          : ["sh", installSh, "--version", "v0.1.0"];
      const installed = await runExec(installCmd, env);
      if (installed.exitCode !== 0) {
        throw new Error(`installer failed (${installed.exitCode}):\nSTDOUT: ${installed.stdout}\nSTDERR: ${installed.stderr}`);
      }
      expect(installed.exitCode).toBe(0);
      expect(readFileSync(join(installDir, "current"), "utf8").trim()).toBe("v0.1.0");
      expect(JSON.parse(readFileSync(join(homeDir, "called-autostart.json"), "utf8"))).toEqual({
        version: "0.1.0",
        args: ["autostart", "enable"],
      });
      expect(JSON.parse(readFileSync(join(homeDir, "called-start.json"), "utf8"))).toEqual({
        version: "0.1.0",
        args: ["start"],
      });
      rmSync(join(homeDir, "called-start.json"), { force: true });

      // Shim must follow installDir/current, never CRISPY_HOME.
      const shimCmd =
        process.platform === "win32"
          ? ["cmd.exe", "/c", join(installDir, "bin", "crispy.cmd")]
          : [join(installDir, "bin", "crispy")];
      const shimRun = await runExec(shimCmd, { ...env, CRISPY_HOME: otherHome });
      expect(shimRun.exitCode).toBe(0);
      expect(shimRun.stdout.trim()).toBe(`installed 0.1.0 home=${otherHome}`);

      // 2. Check for updates reports latest v9.0.0.
      const check = await runExec([process.execPath, cliEntry, "update", "--check", "--json"], env);
      expect(check.exitCode).toBe(0);
      expect(JSON.parse(check.stdout)).toEqual({
        current: currentTag,
        latest: "v9.0.0",
        updateAvailable: true,
      });

      // 3. Upgrade to v0.2.0 stops a running mock daemon via POST /api/shutdown.
      const token = "t".repeat(64);
      const serverFile = join(homeDir, "server.json");
      let shutdownCalled = false;
      let mockDaemon!: ReturnType<typeof Bun.serve>;
      mockDaemon = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/health") return Response.json({ ok: true });
          if (url.pathname === "/api/shutdown" && req.method === "POST") {
            if (req.headers.get("authorization") !== `Bearer ${token}`) {
              return new Response("unauth", { status: 401 });
            }
            shutdownCalled = true;
            setTimeout(() => {
              rmSync(serverFile, { force: true });
              void mockDaemon.stop(true);
            }, 20);
            return Response.json({ ok: true });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const mockDaemonPort = mockDaemon.port;
      writeFileSync(serverFile, JSON.stringify({ url: `http://127.0.0.1:${mockDaemonPort}`, token }));

      const toV2 = await runExec([process.execPath, cliEntry, "update", "v0.2.0", "--json"], env);
      expect(toV2.exitCode).toBe(0);
      const toV2Json = JSON.parse(toV2.stdout) as {
        version: string;
        previousVersion: string | null;
        daemonStopped: boolean;
        daemonRestarted: boolean;
      };
      expect(shutdownCalled).toBe(true);
      expect(toV2Json.daemonStopped).toBe(true);
      expect(toV2Json.daemonRestarted).toBe(true);
      expect(toV2Json.previousVersion).toBe("v0.1.0");
      expect(toV2Json.version).toBe("v0.2.0");
      expect(readFileSync(join(installDir, "current"), "utf8").trim()).toBe("v0.2.0");
      expect(JSON.parse(readFileSync(join(homeDir, "called-start.json"), "utf8"))).toEqual({
        version: "0.2.0",
        args: ["start", "--port", String(mockDaemonPort)],
      });
      rmSync(join(homeDir, "called-start.json"), { force: true });

      // 4. Upgrade to latest (v9.0.0) prunes v0.1.0, retaining v9.0.0 + previous v0.2.0.
      const toLatest = await runExec([process.execPath, cliEntry, "update", "--json"], env);
      expect(toLatest.exitCode).toBe(0);
      const toLatestJson = JSON.parse(toLatest.stdout) as {
        version: string;
        daemonStopped: boolean;
        daemonRestarted: boolean;
      };
      expect(toLatestJson.version).toBe("v9.0.0");
      expect(toLatestJson.daemonStopped).toBe(false);
      expect(toLatestJson.daemonRestarted).toBe(false);
      expect(existsSync(join(homeDir, "called-start.json"))).toBe(false);
      const versionsAfterV3 = readdirSync(join(installDir, "versions")).sort();
      expect(versionsAfterV3).toEqual(["v0.2.0", "v9.0.0"]);

      // 5. Roll back to v0.2.0.
      const rollback = await runExec([process.execPath, cliEntry, "update", "v0.2.0", "--json"], env);
      expect(rollback.exitCode).toBe(0);
      expect(readFileSync(join(installDir, "current"), "utf8").trim()).toBe("v0.2.0");

      // 6. Corrupted checksum leaves current version untouched and removes staging.
      const bad = await runExec([process.execPath, cliEntry, "update", "v9.9.9"], env);
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("SHA256 mismatch");
      expect(readFileSync(join(installDir, "current"), "utf8").trim()).toBe("v0.2.0");
      const stagingLeft = readdirSync(join(installDir, "versions")).filter((name) => name.startsWith(".staging-"));
      expect(stagingLeft).toEqual([]);

      // 7. Uninstall preserves user data in CRISPY_HOME.
      const dbMarker = join(homeDir, "crispy.db");
      writeFileSync(dbMarker, "user-db");
      const uninstalled = await runExec([process.execPath, cliEntry, "uninstall", "--json"], {
        ...env,
        CRISPY_SKIP_AUTOSTART: "1",
      });
      expect(uninstalled.exitCode).toBe(0);
      expect(existsSync(join(installDir, "bin"))).toBe(false);
      expect(existsSync(join(installDir, "versions"))).toBe(false);
      expect(existsSync(join(installDir, "current"))).toBe(false);
      expect(existsSync(dbMarker)).toBe(true);

      // 8. Uninstall --purge deletes CRISPY_HOME data too.
      const purged = await runExec([process.execPath, cliEntry, "uninstall", "--purge", "--json"], {
        ...env,
        CRISPY_SKIP_AUTOSTART: "1",
      });
      expect(purged.exitCode).toBe(0);
      expect(existsSync(homeDir)).toBe(false);
    } finally {
      await server.stop(true);
      rmSync(base, { recursive: true, force: true });
    }
  }, 90_000);

  test("release script validates semver and prints dry-run plan for all 6 packages", async () => {
    const bad = await runExec([process.execPath, releaseScript, "not-a-version"], {});
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toContain("Invalid semver");

    const dry = await runExec([process.execPath, releaseScript, "0.2.0", "--dry-run"], {});
    expect(dry.exitCode).toBe(0);
    for (const file of [
      "package.json",
      "apps/cli/package.json",
      "apps/runner/package.json",
      "apps/server/package.json",
      "packages/contracts/package.json",
      "packages/providers/package.json",
    ]) {
      expect(dry.stdout).toContain(file);
    }
    expect(dry.stdout).toContain("v0.2.0");
  });
});
