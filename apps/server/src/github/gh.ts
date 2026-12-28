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
  "number,url,state,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,files,body,title,mergedAt,mergeCommit,author,labels,isDraft,isCrossRepository,reviewDecision,reviews";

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

export interface GhPrRestReview {
  id: string;
  nodeId: string;
  author: string;
  state: string;
  body: string;
  submittedAt: string | null;
}

export async function ghPrReviews(repo: string, number: number): Promise<GhPrRestReview[]> {
  const args = ["api", `repos/${repo}/pulls/${number}/reviews`];
  const { stdout } = await runGh(args);
  const parsed = parseGhJson(args, stdout);
  if (!Array.isArray(parsed)) {
    throw new GhError("github_cli_failed", "gh api pull request reviews returned unexpected output", args, "");
  }
  const reviews: GhPrRestReview[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawId = record.id;
    const id = typeof rawId === "number" ? String(rawId) : typeof rawId === "string" ? rawId : "";
    const nodeId = typeof record.node_id === "string" ? record.node_id : "";
    if (!id && !nodeId) continue;
    const user =
      typeof record.user === "object" && record.user !== null && !Array.isArray(record.user)
        ? (record.user as Record<string, unknown>)
        : {};
    reviews.push({
      id,
      nodeId,
      author: typeof user.login === "string" ? user.login : "",
      state: typeof record.state === "string" ? record.state : "",
      body: typeof record.body === "string" ? record.body : "",
      submittedAt: typeof record.submitted_at === "string" ? record.submitted_at : null,
    });
  }
  return reviews;
}

export interface GhPrReviewComment {
  id: string;
  reviewId: string;
  path: string;
  line: number | null;
  body: string;
  author: string;
  submittedAt: string | null;
}

export async function ghPrReviewComments(repo: string, number: number): Promise<GhPrReviewComment[]> {
  const args = ["api", `repos/${repo}/pulls/${number}/comments`];
  const { stdout } = await runGh(args);
  const parsed = parseGhJson(args, stdout);
  if (!Array.isArray(parsed)) {
    throw new GhError("github_cli_failed", "gh api pull request comments returned unexpected output", args, "");
  }
  const comments: GhPrReviewComment[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawId = record.id;
    const rawReviewId = record.pull_request_review_id;
    const user =
      typeof record.user === "object" && record.user !== null && !Array.isArray(record.user)
        ? (record.user as Record<string, unknown>)
        : {};
    comments.push({
      id: typeof rawId === "number" ? String(rawId) : typeof rawId === "string" ? rawId : "",
      reviewId:
        typeof rawReviewId === "number"
          ? String(rawReviewId)
          : typeof rawReviewId === "string"
            ? rawReviewId
            : "",
      path: typeof record.path === "string" ? record.path : "",
      line:
        typeof record.line === "number"
          ? record.line
          : typeof record.original_line === "number"
            ? record.original_line
            : null,
      body: typeof record.body === "string" ? record.body : "",
      author: typeof user.login === "string" ? user.login : "",
      submittedAt: typeof record.created_at === "string" ? record.created_at : null,
    });
  }
  return comments;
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

export interface GhRunSummary {
  databaseId: number;
  name: string;
  conclusion: string | null;
  status: string;
  url: string;
}

export async function ghRunListForCommit(repo: string, headSha: string): Promise<GhRunSummary[]> {
  const args = [
    "run",
    "list",
    "--repo",
    repo,
    "--commit",
    headSha,
    "--limit",
    "20",
    "--json",
    "databaseId,name,conclusion,status,url",
  ];
  const { stdout } = await runGh(args);
  const parsed = parseGhJson(args, stdout);
  if (!Array.isArray(parsed)) {
    throw new GhError("github_cli_failed", "gh run list returned unexpected output", args, "");
  }
  const runs: GhRunSummary[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const databaseId =
      typeof record.databaseId === "number" ? record.databaseId : Number(record.databaseId);
    if (!Number.isFinite(databaseId)) continue;
    runs.push({
      databaseId,
      name: typeof record.name === "string" ? record.name : "",
      conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
      status: typeof record.status === "string" ? record.status : "",
      url: typeof record.url === "string" ? record.url : "",
    });
  }
  return runs;
}

export async function ghRunViewFailedLogs(repo: string, runId: number | string): Promise<string> {
  const { stdout } = await runGh(["run", "view", String(runId), "--repo", repo, "--log-failed"]);
  return stdout;
}

export interface GhCheckRunSummary {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  title: string;
  summary: string;
  text: string;
}

export async function ghCheckRunsForCommit(repo: string, headSha: string): Promise<GhCheckRunSummary[]> {
  const args = ["api", `repos/${repo}/commits/${headSha}/check-runs`];
  const { stdout } = await runGh(args);
  const parsed = parseGhJson(args, stdout);
  const rawList =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).check_runs
      : null;
  if (!Array.isArray(rawList)) {
    throw new GhError("github_cli_failed", "gh api check-runs returned unexpected output", args, "");
  }
  const runs: GhCheckRunSummary[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "number" ? record.id : Number(record.id);
    if (!Number.isFinite(id)) continue;
    const output =
      typeof record.output === "object" && record.output !== null && !Array.isArray(record.output)
        ? (record.output as Record<string, unknown>)
        : {};
    runs.push({
      id,
      name: typeof record.name === "string" ? record.name : "",
      status: typeof record.status === "string" ? record.status : "",
      conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
      detailsUrl: typeof record.details_url === "string" ? record.details_url : null,
      title: typeof output.title === "string" ? output.title : "",
      summary: typeof output.summary === "string" ? output.summary : "",
      text: typeof output.text === "string" ? output.text : "",
    });
  }
  return runs;
}

export interface GhCheckRunAnnotation {
  path: string;
  startLine: number | null;
  endLine: number | null;
  annotationLevel: string;
  title: string;
  message: string;
  rawDetails: string;
}

export async function ghCheckRunAnnotations(
  repo: string,
  checkRunId: number | string,
): Promise<GhCheckRunAnnotation[]> {
  const args = ["api", `repos/${repo}/check-runs/${checkRunId}/annotations`];
  const { stdout } = await runGh(args);
  const parsed = parseGhJson(args, stdout);
  if (!Array.isArray(parsed)) {
    throw new GhError(
      "github_cli_failed",
      "gh api check-run annotations returned unexpected output",
      args,
      "",
    );
  }
  const annotations: GhCheckRunAnnotation[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const startLine = typeof record.start_line === "number" ? record.start_line : null;
    const endLine = typeof record.end_line === "number" ? record.end_line : null;
    annotations.push({
      path: typeof record.path === "string" ? record.path : "",
      startLine,
      endLine,
      annotationLevel: typeof record.annotation_level === "string" ? record.annotation_level : "",
      title: typeof record.title === "string" ? record.title : "",
      message: typeof record.message === "string" ? record.message : "",
      rawDetails: typeof record.raw_details === "string" ? record.raw_details : "",
    });
  }
  return annotations;
}
