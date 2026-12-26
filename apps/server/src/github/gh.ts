import { existsSync } from "node:fs";
import {
  parseCreatePullRequestResult,
  parseGithubIssue,
  parseGithubIssueList,
  parseGithubPullRequestList,
  parseGithubRepoMetadata,
  parseOpenPullRequestList,
  parsePullRequestView,
  type CreatePullRequestResult,
  type GithubIssue,
  type GithubPullRequest,
  type GithubRepoMetadata,
  type OpenPullRequest,
  type PullRequestView,
} from "@crispy-factory/contracts";
import { sanitizePrText } from "./pr";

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
    : /not found|http 404|could not resolve to a repository|could not resolve to a pullrequest|could not resolve to an issue|pull request not found|issue not found|repository not found|no such repository/i.test(text)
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

function spawnGh(argv: string[], args: string[], options: { cwd?: string } = {}) {
  try {
    return Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
      ...(options.cwd ? { cwd: options.cwd } : {}),
      windowsHide: true,
    });
  } catch (error) {
    throw new GhError(
      "github_cli_unavailable",
      `Failed to run gh: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

async function runGhRaw(
  args: string[],
  options: { cwd?: string } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const argv = resolveGhArgv(args);
  const proc = spawnGh(argv, args, options);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function runGh(
  args: string[],
  options: { cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await runGhRaw(args, options);
  if (result.exitCode !== 0) {
    throw classifyGhFailure(args, result.exitCode, `${result.stderr}\n${result.stdout}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

const GH_USER_CACHE_TTL_MS = 60_000;
interface GhUserCacheEntry {
  key: string;
  login: string;
  at: number;
}
let ghUserCache: GhUserCacheEntry | null = null;
let ghUserLookup: Promise<string | null> | null = null;

export function resetGhCurrentUserCache(): void {
  ghUserCache = null;
  ghUserLookup = null;
}

function parseLoginOutput(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && "login" in parsed) {
        const login = parsed.login;
        if (typeof login === "string" && /^[A-Za-z0-9-]+$/.test(login.trim())) return login.trim();
      }
    } catch {
      return null;
    }
    return null;
  }
  const line = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(line) ? line : null;
}

async function fetchGhCurrentUser(): Promise<string | null> {
  try {
    const { stdout, stderr } = await runGh(["auth", "status"]);
    const text = `${stdout}\n${stderr}`;
    const match =
      /account\s+([A-Za-z0-9-]+)/i.exec(text) ?? /\bas\s+([A-Za-z0-9-]+)/i.exec(text);
    if (match?.[1]) return match[1];
  } catch {
    // Fall through to `gh api user`; auth status output differs across gh versions.
  }
  try {
    const { stdout } = await runGh(["api", "user", "--jq", ".login"]);
    return parseLoginOutput(stdout);
  } catch {
    return null;
  }
}

export async function ghCurrentUser(options: { refresh?: boolean } = {}): Promise<string | null> {
  const key = process.env.CRISPY_GH_BIN?.trim() ?? "";
  if (
    !options.refresh &&
    ghUserCache &&
    ghUserCache.key === key &&
    Date.now() - ghUserCache.at < GH_USER_CACHE_TTL_MS
  ) {
    return ghUserCache.login;
  }
  if (ghUserLookup) return ghUserLookup;
  const lookup = fetchGhCurrentUser()
    .then((login) => {
      ghUserCache = login ? { key, login, at: Date.now() } : null;
      return login;
    })
    .finally(() => {
      if (ghUserLookup === lookup) ghUserLookup = null;
    });
  ghUserLookup = lookup;
  return lookup;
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

function parseGhJson(args: string[], stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new GhError("github_cli_failed", `gh ${args.join(" ")} returned invalid JSON`, args, "");
  }
}

const ISSUE_FIELDS = "number,title,body,state,url,author,labels";

export async function ghIssueView(repo: string, number: number): Promise<GithubIssue> {
  const args = ["issue", "view", String(number), "--repo", repo, "--json", ISSUE_FIELDS];
  const { stdout } = await runGh(args);
  try {
    return parseGithubIssue(parseGhJson(args, stdout));
  } catch (error) {
    if (error instanceof GhError) throw error;
    throw new GhError(
      "github_cli_failed",
      `gh issue view returned unexpected output: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

const MISSING_LABEL_RE =
  /label\b[^\n]*(?:not found|does not exist|no such label|could not resolve)|(?:not found|does not exist|no such label|could not resolve)[^\n]*\blabel\b/i;

export async function ghIssueRemoveLabel(repo: string, number: number, label: string): Promise<void> {
  const args = ["issue", "edit", String(number), "--repo", repo, "--remove-label", label];
  try {
    await runGh(args);
  } catch (error) {
    if (error instanceof GhError && MISSING_LABEL_RE.test(error.stderr)) {
      return;
    }
    throw error;
  }
}

export async function ghIssueList(repo: string): Promise<GithubIssue[]> {
  const args = [
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    ISSUE_FIELDS,
  ];
  const { stdout } = await runGh(args);
  try {
    return parseGithubIssueList(parseGhJson(args, stdout));
  } catch (error) {
    if (error instanceof GhError) throw error;
    throw new GhError(
      "github_cli_failed",
      `gh issue list returned unexpected output: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

export async function ghPrListOpen(repo: string, head: string): Promise<OpenPullRequest[]> {
  const args = [
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    head,
    "--state",
    "open",
    "--json",
    "number,url,state,headRefOid",
  ];
  const { stdout } = await runGh(args);
  try {
    return parseOpenPullRequestList(parseGhJson(args, stdout));
  } catch (error) {
    if (error instanceof GhError) throw error;
    throw new GhError(
      "github_cli_failed",
      `gh pr list returned unexpected output: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

export interface GhPrAttachOptions {
  attachments?: string[];
  cwd?: string;
}

export interface GhPrCreateResult extends CreatePullRequestResult {
  attachmentWarning?: string;
}

export interface GhPrEditResult {
  attachmentWarning?: string;
}

function attachmentWarning(stderr: string, stdout: string): string {
  const source = stderr.trim().length > 0 ? stderr : stdout;
  const safe = sanitizePrText(source, "").replace(/\s+/g, " ").trim();
  if (safe.length === 0) return "PR evidence attachments failed to upload";
  const clipped = safe.length > 300 ? `${safe.slice(0, 300)}...` : safe;
  return `PR evidence attachments failed to upload: ${clipped}`;
}

function parsePrCreateOutput(stdout: string): CreatePullRequestResult | null {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed) as unknown;
      if (typeof json === "object" && json !== null && !Array.isArray(json)) {
        const candidate = json as { number?: unknown; url?: unknown };
        if (typeof candidate.number === "number" && typeof candidate.url === "string") {
          return parseCreatePullRequestResult(candidate);
        }
      }
    } catch {
      // Fall through to URL parsing.
    }
  }
  const match = /https?:\/\/\S+\/pull\/(\d+)/.exec(trimmed);
  if (!match) return null;
  try {
    return parseCreatePullRequestResult({ number: Number(match[1]), url: match[0] });
  } catch {
    return null;
  }
}

export async function ghPrCreate(
  repo: string,
  base: string,
  head: string,
  title: string,
  bodyFile: string,
  options: GhPrAttachOptions = {},
): Promise<GhPrCreateResult> {
  const args = [
    "pr",
    "create",
    "--repo",
    repo,
    "--base",
    base,
    "--head",
    head,
    "--title",
    title,
    "--body-file",
    bodyFile,
    ...(options.attachments ?? []).flatMap((file) => ["--attach", file]),
  ];
  const result = await runGhRaw(args, options.cwd ? { cwd: options.cwd } : {});
  const parsed = parsePrCreateOutput(result.stdout);
  if (result.exitCode !== 0) {
    if ((options.attachments?.length ?? 0) > 0 && parsed) {
      return { ...parsed, attachmentWarning: attachmentWarning(result.stderr, result.stdout) };
    }
    throw classifyGhFailure(args, result.exitCode, `${result.stderr}\n${result.stdout}`);
  }
  if (!parsed) {
    throw new GhError(
      "github_cli_failed",
      result.stdout.trim().startsWith("{")
        ? "gh pr create returned unexpected output"
        : "gh pr create did not return a pull request URL",
      args,
      "",
    );
  }
  return parsed;
}

export async function ghPrEdit(
  repo: string,
  number: number,
  bodyFile: string,
  options: GhPrAttachOptions = {},
): Promise<GhPrEditResult> {
  const args = [
    "pr",
    "edit",
    String(number),
    "--repo",
    repo,
    "--body-file",
    bodyFile,
    ...(options.attachments ?? []).flatMap((file) => ["--attach", file]),
  ];
  const result = await runGhRaw(args, options.cwd ? { cwd: options.cwd } : {});
  if (result.exitCode === 0) return {};
  if ((options.attachments?.length ?? 0) > 0) {
    const match = /https?:\/\/\S+\/pull\/\d+/.exec(result.stdout);
    if (match) {
      return { attachmentWarning: attachmentWarning(result.stderr, result.stdout) };
    }
  }
  throw classifyGhFailure(args, result.exitCode, `${result.stderr}\n${result.stdout}`);
}

const PR_VIEW_FIELDS =
  "number,url,state,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,files,body,title,mergedAt,mergeCommit,author,labels,isDraft,isCrossRepository";

const PR_LIST_FIELDS =
  "number,title,body,state,url,author,labels,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName";

export async function ghPrList(repo: string): Promise<GithubPullRequest[]> {
  const args = [
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    PR_LIST_FIELDS,
  ];
  const { stdout } = await runGh(args);
  try {
    return parseGithubPullRequestList(parseGhJson(args, stdout));
  } catch (error) {
    if (error instanceof GhError) throw error;
    throw new GhError(
      "github_cli_failed",
      `gh pr list returned unexpected output: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

export async function ghPrRemoveLabel(repo: string, number: number, label: string): Promise<void> {
  const args = ["pr", "edit", String(number), "--repo", repo, "--remove-label", label];
  try {
    await runGh(args);
  } catch (error) {
    if (error instanceof GhError && MISSING_LABEL_RE.test(error.stderr)) {
      return;
    }
    throw error;
  }
}

export type PrReviewAction = "approve" | "request_changes" | "comment";

const SELF_PR_REVIEW_RE =
  /can\s*not\s+(?:approve|request\s+changes\s+on)\s+your\s+own\s+pull\s+request|review\s+cannot\s+be\s+created\s+by\s+the\s+author/i;

export function isSelfPrReviewError(error: unknown): boolean {
  return error instanceof GhError && SELF_PR_REVIEW_RE.test(error.stderr);
}

export async function ghPrReview(
  repo: string,
  number: number,
  action: PrReviewAction,
  bodyFile: string,
): Promise<void> {
  const flag =
    action === "approve"
      ? "--approve"
      : action === "request_changes"
        ? "--request-changes"
        : "--comment";
  await runGh(["pr", "review", String(number), "--repo", repo, flag, "--body-file", bodyFile]);
}

export async function ghPrView(repo: string, number: number): Promise<PullRequestView> {
  const args = ["pr", "view", String(number), "--repo", repo, "--json", PR_VIEW_FIELDS];
  const { stdout } = await runGh(args);
  try {
    return parsePullRequestView(parseGhJson(args, stdout));
  } catch (error) {
    if (error instanceof GhError) throw error;
    throw new GhError(
      "github_cli_failed",
      `gh pr view returned unexpected output: ${error instanceof Error ? error.message : String(error)}`,
      args,
      "",
    );
  }
}

export async function ghPrMerge(repo: string, number: number, headSha: string): Promise<void> {
  await runGh([
    "pr",
    "merge",
    String(number),
    "--repo",
    repo,
    "--squash",
    "--match-head-commit",
    headSha,
  ]);
}
