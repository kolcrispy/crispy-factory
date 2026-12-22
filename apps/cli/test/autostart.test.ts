import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { disableAutostart, enableAutostart, getAutostartStatus } from "../src/autostart";

interface CallRecord {
  argv: string[];
  env?: Record<string, string | undefined>;
}

function makeFakeRunner(handler?: (argv: string[], env?: Record<string, string | undefined>) => { exitCode: number; stdout: string; stderr: string }) {
  const calls: CallRecord[] = [];
  const runCommand = async (argv: string[], env?: Record<string, string | undefined>) => {
    calls.push({ argv, env });
    return handler ? handler(argv, env) : { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, runCommand };
}

describe("autostart", () => {
  test("skips all OS edits when CRISPY_SKIP_AUTOSTART=1", async () => {
    const base = mkdtempSync(join(tmpdir(), "crispy-autostart-skip-"));
    try {
      const fake = makeFakeRunner();
      const opts = {
        platform: "win32" as const,
        homeDir: base,
        installDir: join(base, "install"),
        env: { CRISPY_SKIP_AUTOSTART: "1" },
        runCommand: fake.runCommand,
      };
      expect((await enableAutostart(opts)).skipped).toBe(true);
      expect((await getAutostartStatus(opts)).skipped).toBe(true);
      expect((await disableAutostart(opts)).skipped).toBe(true);
      expect(fake.calls).toEqual([]);
      expect(existsSync(join(base, "install"))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("win32 writes hidden VBS launcher and manages HKCU Run entry", async () => {
    const base = mkdtempSync(join(tmpdir(), "crispy-autostart-win-"));
    try {
      const installDir = join(base, "install");
      const customHome = join(base, "custom-home");
      let regValue = "";
      const fake = makeFakeRunner((argv, env) => {
        const cmd = argv.join(" ");
        if (cmd.includes("Set-ItemProperty")) regValue = env?.CRISPY_AUTOSTART_CMD ?? "";
        if (cmd.includes("Get-ItemProperty")) return { exitCode: 0, stdout: regValue, stderr: "" };
        if (cmd.includes("Remove-ItemProperty")) regValue = "";
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      const opts = {
        platform: "win32" as const,
        homeDir: base,
        installDir,
        port: 4321,
        bunPath: "C:\\Tools\\bun.exe",
        cliEntry: "C:\\Fallback\\index.ts",
        env: { CRISPY_HOME: customHome },
        runCommand: fake.runCommand,
      };

      const enabled = await enableAutostart(opts);
      expect(enabled.enabled).toBe(true);
      expect(existsSync(enabled.target)).toBe(true);
      expect(regValue).toBe(`wscript.exe //B "${enabled.target}"`);

      const vbs = readFileSync(enabled.target, "utf8");
      expect(vbs).toContain("\\current");
      expect(vbs).toContain("\\versions\\");
      expect(vbs).toContain("C:\\Fallback\\index.ts");
      expect(vbs).toContain(`sh.Environment("Process")("CRISPY_HOME") = "${customHome}"`);
      expect(vbs).toContain("start --port 4321");
      expect(vbs).toContain("sh.Run cmd, 0, False");

      expect((await getAutostartStatus(opts)).enabled).toBe(true);

      const disabled = await disableAutostart(opts);
      expect(disabled.enabled).toBe(false);
      expect(existsSync(enabled.target)).toBe(false);
      expect(regValue).toBe("");
      expect((await getAutostartStatus(opts)).enabled).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("darwin writes LaunchAgent plist with AbandonProcessGroup and PATH snapshot", async () => {
    const base = mkdtempSync(join(tmpdir(), "crispy-autostart-mac-"));
    try {
      const installDir = join(base, "install & dir");
      mkdirSync(join(installDir, "bin"), { recursive: true });
      writeFileSync(join(installDir, "bin", "crispy"), "#!/bin/sh\n");
      const fake = makeFakeRunner();
      const opts = {
        platform: "darwin" as const,
        homeDir: base,
        installDir,
        bunPath: "/opt/homebrew/bin/bun",
        env: { PATH: "/usr/bin:/bin" },
        runCommand: fake.runCommand,
      };

      const enabled = await enableAutostart(opts);
      expect(enabled.enabled).toBe(true);
      const plist = readFileSync(enabled.target, "utf8");
      expect(plist).toContain("com.crispy-factory.daemon");
      expect(plist).toContain("install &amp; dir");
      expect(plist).toContain("<string>start</string>");
      expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
      expect(plist).toContain("<key>KeepAlive</key>\n  <false/>");
      expect(plist).toContain("<key>AbandonProcessGroup</key>\n  <true/>");
      expect(plist).toContain("/opt/homebrew/bin:/usr/bin:/bin");

      expect((await getAutostartStatus(opts)).enabled).toBe(true);

      const disabled = await disableAutostart(opts);
      expect(disabled.enabled).toBe(false);
      expect(existsSync(enabled.target)).toBe(false);
      expect(fake.calls[0]?.argv[0]).toBe("launchctl");
      expect(fake.calls[0]?.argv[1]).toBe("bootout");
      expect((await getAutostartStatus(opts)).enabled).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("linux writes systemd user unit, calls systemctl, and reports status", async () => {
    const base = mkdtempSync(join(tmpdir(), "crispy-autostart-linux-"));
    try {
      const installDir = join(base, "install");
      const xdgConfig = join(base, "xdg");
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "current"), "v0.2.0");
      let isEnabled = false;
      const fake = makeFakeRunner((argv) => {
        if (argv[2] === "enable") isEnabled = true;
        if (argv[2] === "disable") isEnabled = false;
        if (argv[2] === "is-enabled") return { exitCode: isEnabled ? 0 : 1, stdout: isEnabled ? "enabled\n" : "disabled\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      const opts = {
        platform: "linux" as const,
        homeDir: base,
        installDir,
        bunPath: "/home/user/.bun/bin/bun",
        env: { XDG_CONFIG_HOME: xdgConfig, PATH: "/usr/bin" },
        runCommand: fake.runCommand,
      };

      const enabled = await enableAutostart(opts);
      expect(enabled.enabled).toBe(true);
      const unit = readFileSync(enabled.target, "utf8");
      expect(unit).toContain("Type=oneshot");
      expect(unit).toContain("RemainAfterExit=yes");
      expect(unit).toContain("KillMode=process");
      expect(unit).toContain("/home/user/.bun/bin:/usr/bin");
      expect(unit).toContain("start");
      expect(unit).toContain("stop");
      expect(fake.calls.map((c) => c.argv)).toEqual([
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "crispy-factory.service"],
      ]);
      expect((await getAutostartStatus(opts)).enabled).toBe(true);

      // Also verify wants symlink detection without relying on systemctl.
      const wantsDir = join(dirname(enabled.target), "default.target.wants");
      mkdirSync(wantsDir, { recursive: true });
      const wantsLink = join(wantsDir, "crispy-factory.service");
      try {
        symlinkSync(enabled.target, wantsLink);
      } catch {
        writeFileSync(wantsLink, "");
      }
      isEnabled = false;
      expect((await getAutostartStatus(opts)).enabled).toBe(true);

      const disabled = await disableAutostart(opts);
      expect(disabled.enabled).toBe(false);
      expect(existsSync(enabled.target)).toBe(false);
      expect(existsSync(wantsLink)).toBe(false);
      expect((await getAutostartStatus(opts)).enabled).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
