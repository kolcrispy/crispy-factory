import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import { Command } from "commander";
import { getAutostartStatus } from "../autostart";
import { crispyPaths, fetchHealth, fetchStatusFromServer, printJson, readServerInfo } from "../client";
import { addHelpText } from "../help";
import { compareSemver, fetchLatestTag, resolveReleaseBaseUrl } from "../install";
import { readVersionInfo } from "../version";

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runCommand(command: string[], timeoutMs = 5000): Promise<CommandResult | null> {
  if (!Bun.which(command[0]!)) return null;
  try {
    const proc = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Process already exited.
      }
    }, timeoutMs);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { exitCode, stdout, stderr };
  } catch {
    return null;
  }
}

function checkDbAccess(home: string, dbPath: string): DoctorCheck {
  try {
    if (!existsSync(home)) {
      let ancestor = dirname(home);
      while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) {
        ancestor = dirname(ancestor);
      }
      accessSync(ancestor, constants.W_OK);
      return { name: "db", ok: true, detail: `${dbPath} (not initialized; crispy start will create it)` };
    }
    accessSync(home, constants.R_OK | constants.W_OK);
    if (existsSync(dbPath)) {
      accessSync(dbPath, constants.R_OK | constants.W_OK);
      return { name: "db", ok: true, detail: `${dbPath} (accessible)` };
    }
    return { name: "db", ok: true, detail: `${dbPath} (not initialized; crispy start will create it)` };
  } catch (error) {
    return {
      name: "db",
      ok: false,
      detail: `cannot access ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      hint: `Ensure ${home} is writable or set CRISPY_HOME.`,
    };
  }
}

async function collectChecks(): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  checks.push({ name: "bun", ok: true, detail: `bun ${Bun.version}` });

  const git = await runCommand(["git", "--version"]);
  if (git && git.exitCode === 0) {
    checks.push({ name: "git", ok: true, detail: git.stdout.trim() || "git found" });
  } else {
    checks.push({ name: "git", ok: false, detail: "git not found or failed to run", hint: "Install Git and ensure it is on PATH." });
  }

  const gitName = await runCommand(["git", "config", "--get", "user.name"]);
  const nameValue = gitName?.stdout.trim() ?? "";
  if (nameValue) {
    checks.push({ name: "git user.name", ok: true, detail: nameValue });
  } else {
    checks.push({
      name: "git user.name",
      ok: false,
      detail: "not configured",
      hint: 'Run `git config --global user.name "Your Name"`.',
    });
  }

  const gitEmail = await runCommand(["git", "config", "--get", "user.email"]);
  const emailValue = gitEmail?.stdout.trim() ?? "";
  if (emailValue) {
    checks.push({ name: "git user.email", ok: true, detail: emailValue });
  } else {
    checks.push({
      name: "git user.email",
      ok: false,
      detail: "not configured",
      hint: "Run `git config --global user.email \"you@example.com\"`.",
    });
  }

  const ghPath = Bun.which("gh");
  if (!ghPath) {
    checks.push({
      name: "gh auth",
      ok: false,
      detail: "gh not found on PATH",
      hint: "Install GitHub CLI and run `gh auth login`.",
    });
  } else {
    const auth = await runCommand(["gh", "auth", "status"]);
    if (auth && auth.exitCode === 0) {
      checks.push({ name: "gh auth", ok: true, detail: `authenticated (${ghPath})` });
    } else {
      checks.push({ name: "gh auth", ok: false, detail: "not logged in", hint: "Run `gh auth login`." });
    }
  }

  const providers = [
    {
      name: "antigravity",
      executable: "agy",
      envVar: "CRISPY_ANTIGRAVITY_BIN",
      hint: "Install the Antigravity CLI (`agy`) and complete its login flow via the agy CLI.",
    },
    {
      name: "omp",
      executable: "omp",
      envVar: "CRISPY_OMP_BIN",
      hint: "Install OMP (`omp`), run `omp`, then `/login` to authenticate.",
    },
  ];
  for (const provider of providers) {
    const override = process.env[provider.envVar]?.trim();
    const effective = override || provider.executable;
    const resolved = override
      ? /\.[cm]?[jt]s$/i.test(effective)
        ? existsSync(effective)
          ? effective
          : null
        : Bun.which(effective) ?? (existsSync(effective) ? effective : null)
      : Bun.which(provider.executable);
    if (resolved) {
      checks.push({
        name: `provider ${provider.name}`,
        ok: true,
        detail: `${effective} found at ${resolved}`,
        hint: provider.hint,
      });
    } else {
      checks.push({
        name: `provider ${provider.name}`,
        ok: false,
        detail: `${effective} not found on PATH`,
        hint: provider.hint,
      });
    }
  }

  const paths = crispyPaths();
  checks.push(checkDbAccess(paths.home, paths.dbPath));

  const info = readServerInfo(paths.serverFile);
  if (!info) {
    checks.push({ name: "server", ok: false, detail: "Server is not running", hint: "Start it with `crispy start`." });
    checks.push({ name: "runner", ok: false, detail: "Server is not running", hint: "Start it with `crispy start`." });
  } else if (await fetchHealth(info.url)) {
    const status = await fetchStatusFromServer(info);
    checks.push({ name: "server", ok: true, detail: `connected to ${info.url} (logs: ${paths.logFile})` });
    if (status) {
      const providers = status.runner.providers;
      checks.push({
        name: "runner",
        ok: status.runner.ok,
        detail: status.runner.ok
          ? `ok (providers: ${providers.length > 0 ? providers.join(", ") : "none"})`
          : "runner is not connected",
        hint: `Runner restarts automatically with backoff; check ${paths.logFile} if it stays down.`,
      });
    } else {
      checks.push({
        name: "runner",
        ok: false,
        detail: "status unavailable",
        hint: "Run `crispy stop` then `crispy start` if the token mismatch persists.",
      });
    }
  } else {
    checks.push({
      name: "server",
      ok: false,
      detail: `${info.url} is unreachable`,
      hint: "Run `crispy start` to start the server.",
    });
    checks.push({
      name: "runner",
      ok: false,
      detail: "server is unreachable",
      hint: "Run `crispy start` to start the server and runner.",
    });
  }

  try {
    const autostart = await getAutostartStatus();
    checks.push({
      name: "autostart",
      ok: true,
      detail: autostart.enabled ? `enabled (${autostart.detail})` : autostart.skipped ? autostart.detail : "disabled",
      hint: autostart.enabled ? undefined : "Run `crispy autostart enable` to start automatically on login.",
    });
  } catch (error) {
    checks.push({
      name: "autostart",
      ok: true,
      detail: `unavailable (${error instanceof Error ? error.message : String(error)})`,
    });
  }

  const currentVersion = `v${readVersionInfo().version.replace(/^v/, "")}`;
  const releaseBaseUrl = resolveReleaseBaseUrl();
  if (!releaseBaseUrl) {
    checks.push({ name: "update", ok: true, detail: `${currentVersion} (check disabled)` });
  } else {
    try {
      const latest = await fetchLatestTag(releaseBaseUrl, 1500);
      if (compareSemver(latest, currentVersion) > 0) {
        checks.push({
          name: "update",
          ok: true,
          detail: `${currentVersion} (update available: ${latest})`,
          hint: "Run `crispy update` to upgrade.",
        });
      } else {
        checks.push({ name: "update", ok: true, detail: `${currentVersion} (up to date)` });
      }
    } catch {
      checks.push({
        name: "update",
        ok: true,
        detail: `${currentVersion} (check skipped: offline or no releases)`,
      });
    }
  }

  return checks;
}

export function createDoctorCommand(): Command {
  return addHelpText(
    new Command("doctor")
      .description("Check local tools, provider executables, DB access, and server connectivity")
      .option("--json", "Print diagnostics as JSON")
      .action(async (options: { json?: boolean }) => {
        const checks = await collectChecks();
        const localRequired = checks.filter(
          (check) =>
            check.name !== "server" &&
            check.name !== "runner" &&
            check.name !== "autostart" &&
            check.name !== "update" &&
            !check.name.startsWith("provider "),
        );
        const providerAvailable = checks.some((check) => check.name.startsWith("provider ") && check.ok);
        const ok = localRequired.every((check) => check.ok) && providerAvailable;

        if (options.json) {
          printJson({ ok, checks });
          return;
        }

        const lines: string[] = [];
        for (const check of checks) {
          lines.push(`[${check.ok ? "ok" : "!!"}] ${check.name}: ${check.detail}`);
          if (check.hint) lines.push(`     hint: ${check.hint}`);
        }
        process.stdout.write(`${lines.join("\n")}\n`);
      }),
    {
      examples: ["crispy doctor", "crispy doctor --json"],
      exitCodes: ["0  diagnostics completed", "1  unexpected error", "2  validation or usage error"],
    },
  );
}
