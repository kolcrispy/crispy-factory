import { existsSync } from "node:fs";
import {
  parseGithubRepoMetadata,
  type GithubRepoMetadata,
} from "@crispy-factory/contracts";

export type GhErrorCode =
  | "github_cli_unavailable"
  | "github_auth_required"
  | "github_not_found"
  | "github_network_error"
  | "github_cli_failed";

export class GhError extends Error {
  override name = "GhError";
  readonly code: GhErrorCode;
  readonly args: string[];
  readonly stderr: string;

  constructor(code: GhErrorCode, message: string, args: string[], stderr: string) {
    super(message);
    this.code = code;
    this.args = args;
    this.stderr = stderr;
  }
}

function classifyGhFailure(args: string[], exitCode: number, output: string): GhError {
  const text = output.replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_*.-]+/gi, "[redacted]").trim();
  const code: GhErrorCode = /not logged in|gh auth login|authentication|unauthorized|http 401|http 403|bad credentials|requires authentication|invalid token|authentication failed|could not read username|terminal prompts disabled/i.test(
    text,
  )
    ? "github_auth_required"
    : /not found|http 404|could not resolve to a repository|repository not found|no such repository/i.test(text)
      ? "github_not_found"
      : /rate limit|timeout|timed out|dial tcp|no such host|connection refused|network is unreachable|econn|tls handshake|temporary failure|try again/i.test(
        text,
      )
        ? "github_network_error"
        : "github_cli_failed";
  const safeOutput = text.length > 500 ? `${text.slice(0, 500)}...` : text;
  return new GhError(
    code,
    `gh ${args.join(" ")} failed (exit ${exitCode})${safeOutput ? `: ${safeOutput}` : ""}`,
    args,
    safeOutput,
  );
}

function resolveGhArgv(args: string[]): string[] {
  const configured = process.env.CRISPY_GH_BIN?.trim();
  if (!configured) {
    if (!Bun.which("gh")) {
      throw new GhError("github_cli_unavailable", "gh CLI is not installed or not on PATH", args, "");
    }
    return ["gh", ...args];
  }
  // Test seam: allow a JS/TS script as the fake gh executable cross-platform.
  if (/\.(?:[cm]?[jt]s)$/i.test(configured)) {
    return [process.execPath, configured, ...args];
  }
  if (!existsSync(configured) && !Bun.which(configured)) {
    throw new GhError("github_cli_unavailable", `gh executable not found: ${configured}`, args, "");
  }
  return [configured, ...args];
}

function spawnGh(argv: string[], args: string[]) {
  try {
    return Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    throw new GhError(
      "github_cli_unavailable",
      `Failed to run gh: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

async function runGh(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const argv = resolveGhArgv(args);
  const proc = spawnGh(argv, args);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw classifyGhFailure(args, exitCode, `${stderr}\n${stdout}`);
  }
  return { stdout, stderr };
}

export async function ghAuthStatus(): Promise<void> {
  await runGh(["auth", "status"]);
}

export async function ghViewRepo(repo: string): Promise<GithubRepoMetadata> {
  const { stdout } = await runGh(["repo", "view", repo, "--json", "nameWithOwner,defaultBranchRef,url"]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new GhError("github_cli_failed", `gh repo view ${repo} returned invalid JSON`, ["repo", "view", repo], "");
  }
  try {
    return parseGithubRepoMetadata(parsed);
  } catch (error) {
    throw new GhError(
      "github_cli_failed",
      `gh repo view ${repo} returned unexpected metadata: ${error instanceof Error ? error.message : String(error)}`,
      ["repo", "view", repo],
      "",
    );
  }
}

export async function ghCloneRepo(repo: string, destination: string): Promise<void> {
  await runGh(["repo", "clone", repo, destination]);
}
