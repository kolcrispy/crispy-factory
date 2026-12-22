import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { disableAutostart } from "./autostart";
import { CliError, ExitCode, crispyPaths, fetchHealth, readServerInfo } from "./client";

export const DEFAULT_RELEASE_BASE_URL = "https://github.com/kolcrispy/crispy-factory";
const VERSION_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function resolveInstallDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.CRISPY_INSTALL_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".crispy-factory");
}

export function resolveReleaseBaseUrl(env: Record<string, string | undefined> = process.env): string | null {
  const configured = env.CRISPY_RELEASE_BASE_URL?.trim();
  if (configured?.toLowerCase() === "off") return null;
  return (configured || DEFAULT_RELEASE_BASE_URL).replace(/\/+$/, "");
}

export function normalizeVersionTag(input: string): string {
  const trimmed = input.trim();
  if (!VERSION_TAG_RE.test(trimmed)) {
    throw new CliError(`Invalid version tag: ${input} (expected X.Y.Z or vX.Y.Z)`, ExitCode.Usage);
  }
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const partsA = pa.split(".");
  const partsB = pb.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i += 1) {
    const ia = partsA[i];
    const ib = partsB[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const diff = Number(ia) - Number(ib);
      if (diff !== 0) return diff;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

export async function fetchLatestTag(baseUrl: string, timeoutMs = 10_000): Promise<string> {
  const response = await fetch(`${baseUrl}/releases/latest`, {
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const location = response.headers.get("location") ?? response.url ?? "";
  const match = /\/releases\/tag\/([^/?#]+)/.exec(location);
  if (match?.[1]) {
    return normalizeVersionTag(decodeURIComponent(match[1]));
  }
  if (response.ok && (response.headers.get("content-type") ?? "").includes("application/json")) {
    const payload = (await response.json()) as { tag_name?: unknown };
    if (typeof payload.tag_name === "string") return normalizeVersionTag(payload.tag_name);
  }
  throw new CliError(`Could not determine latest release from ${baseUrl}/releases/latest (status ${response.status})`);
}

export function readInstalledTag(installDir: string): string | null {
  const currentFile = join(installDir, "current");
  if (!existsSync(currentFile)) return null;
  const tag = readFileSync(currentFile, "utf8").trim();
  return tag.length > 0 ? tag : null;
}

export interface DaemonStopResult {
  wasRunning: boolean;
  stopped: boolean;
  manualStopRequired: boolean;
  url: string | null;
  port: number | null;
}

export async function stopRunningDaemon(serverFile: string): Promise<DaemonStopResult> {
  const info = readServerInfo(serverFile);
  if (!info || !(await fetchHealth(info.url))) {
    return { wasRunning: false, stopped: false, manualStopRequired: false, url: null, port: null };
  }
  const parsedUrl = new URL(info.url);
  const port = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80));

  let response: Response;
  try {
    response = await fetch(new URL("/api/shutdown", info.url), {
      method: "POST",
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new CliError("Failed to reach running daemon to stop it. Stop the running daemon manually and retry.");
  }

  if (response.status === 404) {
    return { wasRunning: true, stopped: false, manualStopRequired: true, url: info.url, port };
  }
  if (!response.ok) {
    throw new CliError(`Running daemon rejected shutdown (status ${response.status}). Stop it manually and retry.`);
  }

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!existsSync(serverFile) && !(await fetchHealth(info.url, 500))) {
      return { wasRunning: true, stopped: true, manualStopRequired: false, url: info.url, port };
    }
    await Bun.sleep(100);
  }
  throw new CliError("Daemon did not stop within 10 seconds. Stop it manually and retry.");
}

export function verifySha256(archivePath: string, sumsText: string, archiveName: string): string {
  let expected: string | null = null;
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(?:\.\/)?(.+)$/.exec(line);
    if (match && match[2]!.trim() === archiveName) {
      expected = match[1]!.toLowerCase();
      break;
    }
  }
  if (!expected) {
    throw new CliError(`Checksum entry for ${archiveName} not found in SHA256SUMS.txt`);
  }
  const actual = new Bun.CryptoHasher("sha256").update(readFileSync(archivePath)).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new CliError(`SHA256 mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

export function writeShims(installDir: string): string {
  const binDir = join(installDir, "bin");
  mkdirSync(binDir, { recursive: true });

  const posixShim = [
    "#!/usr/bin/env sh",
    "set -eu",
    'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'INSTALL_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)',
    'if [ ! -f "$INSTALL_DIR/current" ]; then',
    '  echo "crispy-factory is not installed: missing $INSTALL_DIR/current" >&2',
    "  exit 1",
    "fi",
    `TAG=$(tr -d '\\r\\n' < "$INSTALL_DIR/current")`,
    'exec bun "$INSTALL_DIR/versions/$TAG/apps/cli/src/index.ts" "$@"',
    "",
  ].join("\n");
  const posixPath = join(binDir, "crispy");
  writeFileSync(posixPath, posixShim, "utf8");
  try {
    chmodSync(posixPath, 0o755);
  } catch {
    // Best-effort on Windows.
  }

  const cmdShim = [
    "@echo off",
    "setlocal",
    'set "INSTALL_DIR=%~dp0.."',
    'if not exist "%INSTALL_DIR%\\current" (',
    '  echo crispy-factory is not installed: missing %INSTALL_DIR%\\current 1>&2',
    "  exit /b 1",
    ")",
    'set /p CRISPY_TAG=<"%INSTALL_DIR%\\current"',
    'bun "%INSTALL_DIR%\\versions\\%CRISPY_TAG%\\apps\\cli\\src\\index.ts" %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
  writeFileSync(join(binDir, "crispy.cmd"), cmdShim, "utf8");

  const psShim = [
    "$installDir = Split-Path -Parent $PSScriptRoot",
    '$currentFile = Join-Path $installDir "current"',
    "if (-not (Test-Path $currentFile)) {",
    '  [Console]::Error.WriteLine("crispy-factory is not installed: missing $currentFile")',
    "  exit 1",
    "}",
    "$tag = (Get-Content -Raw $currentFile).Trim()",
    '& bun (Join-Path $installDir "versions\\$tag\\apps\\cli\\src\\index.ts") @args',
    "exit $LASTEXITCODE",
    "",
  ].join("\n");
  writeFileSync(join(binDir, "crispy.ps1"), psShim, "utf8");

  return binDir;
}

async function runChecked(argv: string[], cwd: string, label: string): Promise<void> {
  const proc = Bun.spawn(argv, {
    cwd,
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
  if (exitCode !== 0) {
    const detail = (stderr || stdout).trim().slice(0, 500);
    throw new CliError(`${label} failed (exit ${exitCode})${detail ? `: ${detail}` : ""}`);
  }
}

export interface InstallResult {
  upToDate: boolean;
  previousVersion: string | null;
  version: string;
  installDir: string;
  binDir: string;
  daemonStopped: boolean;
  daemonRestarted: boolean;
  daemonRestartError: string | null;
  manualStopRequired: boolean;
  pruned: string[];
}

export async function installRelease(options: {
  target?: string;
  currentVersion: string;
}): Promise<InstallResult> {
  const baseUrl = resolveReleaseBaseUrl();
  if (!baseUrl) {
    throw new CliError("Updates are disabled (CRISPY_RELEASE_BASE_URL=off).");
  }

  const installDir = resolveInstallDir();
  const tag =
    !options.target || options.target === "latest"
      ? await fetchLatestTag(baseUrl)
      : normalizeVersionTag(options.target);
  const existingTag = readInstalledTag(installDir);
  const targetDir = join(installDir, "versions", tag);

  if (
    !options.target &&
    existingTag === tag &&
    existsSync(join(targetDir, "apps", "cli", "src", "index.ts"))
  ) {
    return {
      upToDate: true,
      previousVersion: existingTag,
      version: tag,
      installDir,
      binDir: join(installDir, "bin"),
      daemonStopped: false,
      daemonRestarted: false,
      daemonRestartError: null,
      manualStopRequired: false,
      pruned: [],
    };
  }

  const archiveName = `crispy-factory-${tag}.tar.gz`;
  const downloadBase = `${baseUrl}/releases/download/${tag}`;
  const versionsDir = join(installDir, "versions");
  mkdirSync(versionsDir, { recursive: true });
  const stagingName = `.staging-${tag}-${Date.now()}`;
  const stagingDir = join(versionsDir, stagingName);
  const extractDir = join(stagingDir, "extract");
  const archivePath = join(stagingDir, archiveName);
  mkdirSync(extractDir, { recursive: true });

  try {
    const [archiveRes, sumsRes] = await Promise.all([
      fetch(`${downloadBase}/${archiveName}`, { signal: AbortSignal.timeout(60_000) }),
      fetch(`${downloadBase}/SHA256SUMS.txt`, { signal: AbortSignal.timeout(15_000) }),
    ]);
    if (!archiveRes.ok) {
      throw new CliError(`Failed to download ${archiveName} (status ${archiveRes.status})`);
    }
    if (!sumsRes.ok) {
      throw new CliError(`Failed to download SHA256SUMS.txt (status ${sumsRes.status})`);
    }

    writeFileSync(archivePath, new Uint8Array(await archiveRes.arrayBuffer()));
    verifySha256(archivePath, await sumsRes.text(), archiveName);

    await runChecked(["tar", "-xzf", archivePath, "-C", extractDir, "--strip-components=1"], stagingDir, "tar extract");
    await runChecked([process.execPath, "install", "--frozen-lockfile"], extractDir, "bun install");
    await runChecked([process.execPath, "run", "postinstall"], extractDir, "bun run postinstall");

    const daemon = await stopRunningDaemon(crispyPaths().serverFile);

    let backupDir: string | null = null;
    if (existsSync(targetDir)) {
      backupDir = join(versionsDir, `.old-${tag}-${Date.now()}`);
      renameSync(targetDir, backupDir);
    }
    try {
      renameSync(extractDir, targetDir);
    } catch (error) {
      if (backupDir && existsSync(backupDir)) renameSync(backupDir, targetDir);
      throw error;
    }
    if (backupDir) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    const currentTmp = join(installDir, `current.tmp.${process.pid}`);
    writeFileSync(currentTmp, tag, "utf8");
    renameSync(currentTmp, join(installDir, "current"));

    const binDir = writeShims(installDir);

    const pruned: string[] = [];
    for (const entry of readdirSync(versionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === tag || entry.name === existingTag || entry.name === stagingName) continue;
      try {
        rmSync(join(versionsDir, entry.name), { recursive: true, force: true });
        pruned.push(entry.name);
      } catch {
        // Best-effort pruning; do not fail an already-switched update.
      }
    }

    let daemonRestarted = false;
    let daemonRestartError: string | null = null;
    if (daemon.stopped && process.env.CRISPY_SKIP_START !== "1") {
      try {
        const startEnv = { ...process.env };
        delete startEnv.CRISPY_MANAGED_SERVER;
        const startArgs = [
          process.execPath,
          join(targetDir, "apps", "cli", "src", "index.ts"),
          "start",
          ...(daemon.port ? ["--port", String(daemon.port)] : []),
        ];
        const proc = Bun.spawn(startArgs, {
          env: startEnv,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // Process already exited.
          }
        }, 35_000);
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        clearTimeout(timer);
        if (exitCode === 0) {
          daemonRestarted = true;
        } else {
          daemonRestartError = (stderr || stdout).trim().slice(0, 300) || `exit ${exitCode}`;
        }
      } catch (error) {
        daemonRestartError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      upToDate: false,
      previousVersion: existingTag,
      version: tag,
      installDir,
      binDir,
      daemonStopped: daemon.stopped,
      daemonRestarted,
      daemonRestartError,
      manualStopRequired: daemon.manualStopRequired,
      pruned,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export async function removeBinFromPath(binDir: string): Promise<boolean> {
  if (process.env.CRISPY_SKIP_PATH_EDIT === "1") return false;

  if (process.platform === "win32") {
    const script = [
      "$target = $env:CRISPY_BIN_DIR.TrimEnd('\\')",
      "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
      "if ([string]::IsNullOrEmpty($current)) { exit 0 }",
      "$parts = $current -split ';' | Where-Object { $_ -and $_.TrimEnd('\\') -ine $target }",
      "$next = $parts -join ';'",
      "if ($next -ne $current) { [Environment]::SetEnvironmentVariable('Path', $next, 'User'); Write-Output 'changed' }",
    ].join("; ");
    const proc = Bun.spawn(["powershell", "-NoProfile", "-Command", script], {
      env: { ...process.env, CRISPY_BIN_DIR: binDir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return exitCode === 0 && stdout.includes("changed");
  }

  let changed = false;
  for (const name of [".zshrc", ".bashrc", ".profile"]) {
    const rcPath = join(homedir(), name);
    if (!existsSync(rcPath)) continue;
    const original = readFileSync(rcPath, "utf8");
    const lines = original.split(/\r?\n/);
    const filtered = lines.filter((line) => !line.includes("# crispy-factory"));
    if (filtered.length !== lines.length) {
      writeFileSync(rcPath, filtered.join("\n"), "utf8");
      changed = true;
    }
  }
  return changed;
}

export interface UninstallResult {
  installDir: string;
  home: string;
  daemonStopped: boolean;
  manualStopRequired: boolean;
  autostartRemoved: boolean;
  purged: boolean;
  pathCleaned: boolean;
}

export async function uninstallCrispy(options: { purge?: boolean } = {}): Promise<UninstallResult> {
  const installDir = resolveInstallDir();
  const { home, serverFile } = crispyPaths();
  const daemon = await stopRunningDaemon(serverFile);

  let autostartRemoved = false;
  try {
    const res = await disableAutostart({ installDir });
    autostartRemoved = !res.skipped;
  } catch {
    // Best-effort cleanup so uninstall still completes on broken OS startup configs.
  }

  rmSync(join(installDir, "bin"), { recursive: true, force: true });
  rmSync(join(installDir, "versions"), { recursive: true, force: true });
  rmSync(join(installDir, "current"), { force: true });

  const pathCleaned = await removeBinFromPath(join(installDir, "bin"));

  if (options.purge) {
    rmSync(home, { recursive: true, force: true });
    if (resolve(installDir) !== resolve(home)) {
      rmSync(installDir, { recursive: true, force: true });
    }
  }

  return {
    installDir,
    home,
    daemonStopped: daemon.stopped,
    manualStopRequired: daemon.manualStopRequired,
    autostartRemoved,
    purged: Boolean(options.purge),
    pathCleaned,
  };
}
