import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, ExitCode } from "./client";

const DEFAULT_CLI_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const WIN_RUN_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WIN_RUN_NAME = "CrispyFactory";
const MAC_LABEL = "com.crispy-factory.daemon";
const LINUX_UNIT_NAME = "crispy-factory.service";

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  installDir?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  port?: number;
  bunPath?: string;
  cliEntry?: string;
  runCommand?: (
    argv: string[],
    env?: Record<string, string | undefined>,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface AutostartStatus {
  enabled: boolean;
  platform: NodeJS.Platform;
  target: string;
  detail: string;
  skipped?: boolean;
}

interface ResolvedContext {
  platform: NodeJS.Platform;
  homeDir: string;
  installDir: string;
  env: Record<string, string | undefined>;
  port: number | undefined;
  bunPath: string;
  cliEntry: string;
  customCrispyHome: string | null;
  effectiveCrispyHome: string;
  runCommand: NonNullable<AutostartOptions["runCommand"]>;
  target: string;
}

async function defaultRunCommand(
  argv: string[],
  env?: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, {
    env: env ? { ...process.env, ...env } : process.env,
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
  return { exitCode, stdout, stderr };
}

function resolveTarget(platform: NodeJS.Platform, installDir: string, homeDir: string, env: Record<string, string | undefined>): string {
  if (platform === "win32") return join(installDir, "bin", "crispy-autostart.vbs");
  if (platform === "darwin") return join(homeDir, "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
  if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME?.trim() ? resolve(env.XDG_CONFIG_HOME.trim()) : join(homeDir, ".config");
    return join(configHome, "systemd", "user", LINUX_UNIT_NAME);
  }
  return platform;
}

function resolveContext(options: AutostartOptions = {}): ResolvedContext {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const configuredInstallDir = options.installDir ?? env.CRISPY_INSTALL_DIR?.trim();
  const installDir = configuredInstallDir ? resolve(configuredInstallDir) : join(homeDir, ".crispy-factory");
  const defaultCrispyHome = join(homeDir, ".crispy-factory");
  const configuredHome = env.CRISPY_HOME?.trim();
  const resolvedHome = configuredHome ? resolve(configuredHome) : null;
  const customCrispyHome = resolvedHome && resolvedHome !== resolve(defaultCrispyHome) ? resolvedHome : null;
  return {
    platform,
    homeDir,
    installDir,
    env,
    port: options.port,
    bunPath: options.bunPath ?? process.execPath,
    cliEntry: options.cliEntry ?? DEFAULT_CLI_ENTRY,
    customCrispyHome,
    effectiveCrispyHome: customCrispyHome ?? defaultCrispyHome,
    runCommand: options.runCommand ?? defaultRunCommand,
    target: resolveTarget(platform, installDir, homeDir, env),
  };
}

function skippedStatus(ctx: ResolvedContext): AutostartStatus {
  return {
    enabled: false,
    platform: ctx.platform,
    target: ctx.target,
    detail: "skipped (CRISPY_SKIP_AUTOSTART=1)",
    skipped: true,
  };
}

function assertSupportedPlatform(platform: NodeJS.Platform): void {
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") {
    throw new CliError(`Auto-start is not supported on platform: ${platform}`, ExitCode.Error);
  }
}

function escapeVbs(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new CliError("Auto-start path cannot contain newline characters.", ExitCode.Error);
  }
  return value.replace(/"/g, '""');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function quoteSystemd(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function buildPathSnapshot(env: Record<string, string | undefined>, bunPath: string): string {
  const bunDir = bunPath.includes("/") && !bunPath.includes("\\") ? posix.dirname(bunPath) : dirname(bunPath);
  const parts = (env.PATH ?? "").split(":").filter(Boolean);
  if (!parts.includes(bunDir)) parts.unshift(bunDir);
  return parts.join(":");
}

function buildPosixBaseArgs(ctx: ResolvedContext): string[] {
  const shimPath = join(ctx.installDir, "bin", "crispy");
  if (existsSync(shimPath) || existsSync(join(ctx.installDir, "current"))) {
    return [shimPath];
  }
  return [ctx.bunPath, ctx.cliEntry];
}

function renderWindowsVbs(ctx: ResolvedContext): string {
  const portArgs = ctx.port !== undefined ? ` --port ${ctx.port}` : "";
  const lines = [
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    `installDir = "${escapeVbs(ctx.installDir)}"`,
    `fallbackEntry = "${escapeVbs(ctx.cliEntry)}"`,
    'currentFile = installDir & "\\current"',
    "entry = fallbackEntry",
    "If fso.FileExists(currentFile) Then",
    "  Set ts = fso.OpenTextFile(currentFile, 1)",
    '  tag = Trim(Replace(Replace(ts.ReadAll, vbCr, ""), vbLf, ""))',
    "  ts.Close",
    '  candidate = installDir & "\\versions\\" & tag & "\\apps\\cli\\src\\index.ts"',
    '  If tag <> "" And fso.FileExists(candidate) Then entry = candidate',
    "End If",
  ];
  if (ctx.customCrispyHome) {
    lines.push(`sh.Environment("Process")("CRISPY_HOME") = "${escapeVbs(ctx.customCrispyHome)}"`);
  }
  lines.push(
    "If fso.FileExists(entry) Then",
    `  cmd = """${escapeVbs(ctx.bunPath)}"" """ & entry & """ start${portArgs}"`,
    "  sh.Run cmd, 0, False",
    "End If",
    "",
  );
  return lines.join("\r\n");
}

function renderMacPlist(ctx: ResolvedContext): string {
  const args = [...buildPosixBaseArgs(ctx), "start", ...(ctx.port !== undefined ? ["--port", String(ctx.port)] : [])];
  const envEntries = [`    <key>PATH</key>`, `    <string>${escapeXml(buildPathSnapshot(ctx.env, ctx.bunPath))}</string>`];
  if (ctx.customCrispyHome) {
    envEntries.push(`    <key>CRISPY_HOME</key>`, `    <string>${escapeXml(ctx.customCrispyHome)}</string>`);
  }
  const logFile = join(ctx.effectiveCrispyHome, "logs", "server.log");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${MAC_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...envEntries,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "  <key>AbandonProcessGroup</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logFile)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function renderSystemdUnit(ctx: ResolvedContext): string {
  const base = buildPosixBaseArgs(ctx).map(quoteSystemd).join(" ");
  const portArgs = ctx.port !== undefined ? ` --port ${ctx.port}` : "";
  const envLines = [`Environment=${quoteSystemd(`PATH=${buildPathSnapshot(ctx.env, ctx.bunPath)}`)}`];
  if (ctx.customCrispyHome) {
    envLines.push(`Environment=${quoteSystemd(`CRISPY_HOME=${ctx.customCrispyHome}`)}`);
  }
  return [
    "[Unit]",
    "Description=Crispy Factory Daemon",
    "After=network.target",
    "",
    "[Service]",
    "Type=oneshot",
    "RemainAfterExit=yes",
    "KillMode=process",
    ...envLines,
    `ExecStart=${base} start${portArgs}`,
    `ExecStop=${base} stop`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export async function enableAutostart(options: AutostartOptions = {}): Promise<AutostartStatus> {
  const ctx = resolveContext(options);
  if (ctx.env.CRISPY_SKIP_AUTOSTART === "1") return skippedStatus(ctx);
  assertSupportedPlatform(ctx.platform);

  if (ctx.platform === "win32") {
    mkdirSync(dirname(ctx.target), { recursive: true });
    writeFileSync(ctx.target, renderWindowsVbs(ctx), "utf8");
    const runValue = `wscript.exe //B "${ctx.target}"`;
    const result = await ctx.runCommand(
      [
        "powershell",
        "-NoProfile",
        "-Command",
        `New-Item -Path '${WIN_RUN_KEY}' -Force | Out-Null; Set-ItemProperty -Path '${WIN_RUN_KEY}' -Name '${WIN_RUN_NAME}' -Value $env:CRISPY_AUTOSTART_CMD`,
      ],
      { CRISPY_AUTOSTART_CMD: runValue },
    );
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 300);
      throw new CliError(`Failed to register Windows login auto-start${detail ? `: ${detail}` : ""}`);
    }
    return {
      enabled: true,
      platform: ctx.platform,
      target: ctx.target,
      detail: `${WIN_RUN_KEY}\\${WIN_RUN_NAME} -> ${runValue}`,
    };
  }

  if (ctx.platform === "darwin") {
    mkdirSync(dirname(ctx.target), { recursive: true });
    mkdirSync(join(ctx.effectiveCrispyHome, "logs"), { recursive: true });
    writeFileSync(ctx.target, renderMacPlist(ctx), "utf8");
    return {
      enabled: true,
      platform: ctx.platform,
      target: ctx.target,
      detail: ctx.target,
    };
  }

  const unitDir = dirname(ctx.target);
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(ctx.target, renderSystemdUnit(ctx), "utf8");
  await ctx.runCommand(["systemctl", "--user", "daemon-reload"]);
  const enabled = await ctx.runCommand(["systemctl", "--user", "enable", LINUX_UNIT_NAME]);
  if (enabled.exitCode !== 0) {
    const detail = (enabled.stderr || enabled.stdout).trim().slice(0, 300);
    throw new CliError(
      `Wrote unit file ${ctx.target}, but \`systemctl --user enable ${LINUX_UNIT_NAME}\` failed${detail ? `: ${detail}` : ""}.`,
    );
  }
  return {
    enabled: true,
    platform: ctx.platform,
    target: ctx.target,
    detail: LINUX_UNIT_NAME,
  };
}

export async function disableAutostart(options: AutostartOptions = {}): Promise<AutostartStatus> {
  const ctx = resolveContext(options);
  if (ctx.env.CRISPY_SKIP_AUTOSTART === "1") return skippedStatus(ctx);
  assertSupportedPlatform(ctx.platform);

  if (ctx.platform === "win32") {
    await ctx.runCommand([
      "powershell",
      "-NoProfile",
      "-Command",
      `Remove-ItemProperty -Path '${WIN_RUN_KEY}' -Name '${WIN_RUN_NAME}' -ErrorAction SilentlyContinue`,
    ]);
    rmSync(ctx.target, { force: true });
    return { enabled: false, platform: ctx.platform, target: ctx.target, detail: "disabled" };
  }

  if (ctx.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const bootout = await ctx.runCommand(["launchctl", "bootout", `gui/${uid}`, ctx.target]);
    if (bootout.exitCode !== 0) {
      await ctx.runCommand(["launchctl", "unload", ctx.target]);
    }
    rmSync(ctx.target, { force: true });
    return { enabled: false, platform: ctx.platform, target: ctx.target, detail: "disabled" };
  }

  await ctx.runCommand(["systemctl", "--user", "disable", LINUX_UNIT_NAME]);
  rmSync(join(dirname(ctx.target), "default.target.wants", LINUX_UNIT_NAME), { force: true });
  rmSync(ctx.target, { force: true });
  await ctx.runCommand(["systemctl", "--user", "daemon-reload"]);
  return { enabled: false, platform: ctx.platform, target: ctx.target, detail: "disabled" };
}

export async function getAutostartStatus(options: AutostartOptions = {}): Promise<AutostartStatus> {
  const ctx = resolveContext(options);
  if (ctx.env.CRISPY_SKIP_AUTOSTART === "1") return skippedStatus(ctx);
  assertSupportedPlatform(ctx.platform);

  if (ctx.platform === "win32") {
    const result = await ctx.runCommand([
      "powershell",
      "-NoProfile",
      "-Command",
      `$p = Get-ItemProperty -Path '${WIN_RUN_KEY}' -Name '${WIN_RUN_NAME}' -ErrorAction SilentlyContinue; if ($p -and $p.'${WIN_RUN_NAME}') { Write-Output $p.'${WIN_RUN_NAME}' }`,
    ]);
    const value = result.stdout.trim();
    const enabled = result.exitCode === 0 && value.length > 0;
    return {
      enabled,
      platform: ctx.platform,
      target: ctx.target,
      detail: enabled ? value : "disabled",
    };
  }

  if (ctx.platform === "darwin") {
    const enabled = existsSync(ctx.target);
    return {
      enabled,
      platform: ctx.platform,
      target: ctx.target,
      detail: enabled ? ctx.target : "disabled",
    };
  }

  if (!existsSync(ctx.target)) {
    return { enabled: false, platform: ctx.platform, target: ctx.target, detail: "disabled" };
  }
  const wantsSymlink = join(dirname(ctx.target), "default.target.wants", LINUX_UNIT_NAME);
  if (existsSync(wantsSymlink)) {
    return { enabled: true, platform: ctx.platform, target: ctx.target, detail: LINUX_UNIT_NAME };
  }
  const check = await ctx.runCommand(["systemctl", "--user", "is-enabled", LINUX_UNIT_NAME]);
  const enabled = check.exitCode === 0;
  return {
    enabled,
    platform: ctx.platform,
    target: ctx.target,
    detail: enabled ? LINUX_UNIT_NAME : "disabled",
  };
}
