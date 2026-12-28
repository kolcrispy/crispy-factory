import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  GitFetchParams,
  GitFetchResult,
  GitMergeBaseParams,
  GitMergeBaseResult,
  GitPushParams,
  GitPushResult,
  GitSnapshotParams,
  GitSnapshotResult,
  WorktreeEnsureParams,
  WorktreeEnsureResult,
  WorktreeRemoveParams,
  WorktreeRemoveResult,
} from "@crispy-factory/contracts";

export class GitError extends Error {
  override name = "GitError";
}

const CONFLICT_MARKER_RE = /^(?:<{7}(?: |\r?$)|={7}\r?$|>{7}(?: |\r?$))/m;

async function hasMergeHead(worktreePath: string): Promise<boolean> {
  const result = await runGit(["-C", worktreePath, "rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  return result.exitCode === 0;
}

async function unmergedFiles(worktreePath: string): Promise<string[]> {
  const output = await requireGit(
    ["-C", worktreePath, "diff", "--name-only", "--diff-filter=U"],
    "git diff",
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function leftoverMarkerFiles(output: string): string[] {
  const files: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.*?):\d+: leftover conflict marker/.exec(line);
    if (match?.[1]) files.push(match[1]);
  }
  return files;
}

interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function spawnGit(args: string[]) {
  const fullArgs = process.platform === "win32" ? ["-c", "core.longpaths=true", ...args] : args;
  try {
    return Bun.spawn(["git", ...fullArgs], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      windowsHide: true,
    });
  } catch (error) {
    throw new GitError(
      `Failed to run git: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runGit(args: string[]): Promise<GitCommandResult> {
  const proc = spawnGit(args);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function requireGit(args: string[], context: string): Promise<string> {
  const result = await runGit(args);
  if (result.exitCode !== 0) {
    const detail = `${result.stderr}\n${result.stdout}`.trim();
    const safeDetail = detail.length > 1000 ? `${detail.slice(0, 1000)}...` : detail;
    throw new GitError(`${context} failed (exit ${result.exitCode})${safeDetail ? `: ${safeDetail}` : ""}`);
  }
  return result.stdout.trim();
}

async function inspectExistingWorktree(
  worktreePath: string,
): Promise<WorktreeEnsureResult | null> {
  if (!existsSync(worktreePath)) return null;
  const inside = await runGit(["-C", worktreePath, "rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return null;
  const headSha = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "worktree.ensure");
  const branchResult = await runGit(["-C", worktreePath, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "";
  return {
    worktreePath,
    branch: currentBranch.length > 0 ? currentBranch : "HEAD",
    headSha,
  };
}

export async function fetchGit(params: GitFetchParams): Promise<GitFetchResult> {
  const remote = params.remote?.trim() || "origin";
  const args = ["-C", params.repoPath, "fetch", remote];
  if (params.ref) args.push(params.ref);
  await requireGit(args, "git.fetch");
  return { ok: true };
}

export async function ensureWorktree(params: WorktreeEnsureParams): Promise<WorktreeEnsureResult> {
  const { repoPath, worktreePath, mode, branch, baseRef, commit, fetch } = params;

  if (mode === "detached" && !commit) {
    throw new GitError("worktree.ensure detached mode requires commit");
  }
  if ((mode === "new" || mode === "existing") && !branch) {
    throw new GitError(`worktree.ensure ${mode} mode requires branch`);
  }

  const existing = await inspectExistingWorktree(worktreePath);
  if (existing) return existing;

  if (existsSync(worktreePath)) {
    throw new GitError(`Worktree path already exists and is not a git worktree: ${worktreePath}`);
  }

  if (fetch) {
    await fetchGit({ repoPath });
  }
  mkdirSync(dirname(worktreePath), { recursive: true });

  if (mode === "detached") {
    await requireGit(
      ["-C", repoPath, "worktree", "add", "--detach", worktreePath, commit!],
      "worktree.ensure",
    );
  } else if (mode === "existing") {
    await requireGit(["-C", repoPath, "worktree", "add", worktreePath, branch!], "worktree.ensure");
  } else {
    const branchRef = await runGit(["-C", repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (branchRef.exitCode === 0) {
      await requireGit(["-C", repoPath, "worktree", "add", worktreePath, branch!], "worktree.ensure");
    } else {
      const remoteBranchRef = await runGit([
        "-C",
        repoPath,
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/remotes/origin/${branch}`,
      ]);
      if (remoteBranchRef.exitCode === 0) {
        await requireGit(
          ["-C", repoPath, "worktree", "add", "-b", branch!, worktreePath, `origin/${branch}`],
          "worktree.ensure",
        );
      } else {
        const startPoint = baseRef?.trim() || "HEAD";
        await requireGit(
          ["-C", repoPath, "worktree", "add", "-b", branch!, worktreePath, startPoint],
          "worktree.ensure",
        );
      }
    }
  }

  const headSha = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "worktree.ensure");
  const branchResult = await runGit(["-C", worktreePath, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  const actualBranch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "";
  return {
    worktreePath,
    branch: actualBranch.length > 0 ? actualBranch : "HEAD",
    headSha,
  };
}

export async function mergeBaseGit(params: GitMergeBaseParams): Promise<GitMergeBaseResult> {
  const { repoPath, worktreePath, branch, baseBranch } = params;
  const existed = (await inspectExistingWorktree(worktreePath)) !== null;
  await ensureWorktree({
    repoPath,
    worktreePath,
    mode: "new",
    branch,
    baseRef: `origin/${baseBranch}`,
    fetch: true,
  });
  if (existed) {
    await requireGit(["-C", worktreePath, "fetch", "origin", baseBranch], "git.mergeBase");
  }

  const beforeHead = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "git.mergeBase");
  const ancestor = await runGit([
    "-C",
    worktreePath,
    "merge-base",
    "--is-ancestor",
    `origin/${baseBranch}`,
    "HEAD",
  ]);
  if (ancestor.exitCode === 0) {
    return { status: "up_to_date", headSha: beforeHead, conflictedFiles: [] };
  }

  if (await hasMergeHead(worktreePath)) {
    return { status: "conflict", headSha: beforeHead, conflictedFiles: await unmergedFiles(worktreePath) };
  }

  const merge = await runGit(["-C", worktreePath, "merge", "--no-edit", `origin/${baseBranch}`]);
  if (merge.exitCode === 0) {
    const headSha = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "git.mergeBase");
    return {
      status: headSha === beforeHead ? "up_to_date" : "merged",
      headSha,
      conflictedFiles: [],
    };
  }

  const conflictedFiles = await unmergedFiles(worktreePath);
  if (conflictedFiles.length > 0) {
    return { status: "conflict", headSha: beforeHead, conflictedFiles };
  }

  const detail = `${merge.stderr}\n${merge.stdout}`.trim();
  const safeDetail = detail.length > 1000 ? `${detail.slice(0, 1000)}...` : detail;
  throw new GitError(
    `git.mergeBase failed (exit ${merge.exitCode})${safeDetail ? `: ${safeDetail}` : ""}`,
  );
}

export async function removeWorktree(params: WorktreeRemoveParams): Promise<WorktreeRemoveResult> {
  const force = params.force ?? true;
  if (existsSync(params.worktreePath)) {
    const args = ["-C", params.repoPath, "worktree", "remove"];
    if (force) args.push("--force");
    args.push(params.worktreePath);
    try {
      await requireGit(args, "worktree.remove");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (force && /is not a working tree|filename too long/i.test(message)) {
        rmSync(params.worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } else {
        throw error;
      }
    }
  }
  if (params.prune !== false) {
    await requireGit(["-C", params.repoPath, "worktree", "prune"], "worktree.remove");
  }
  return { removed: true };
}

export async function snapshotGit(params: GitSnapshotParams): Promise<GitSnapshotResult> {
  const { worktreePath, baseBranch, commitMessage } = params;
  const inMerge = await hasMergeHead(worktreePath);

  // Builders cannot stage, so resolved files stay unmerged until git add; reject only leftover markers.
  const offending: string[] = [];
  const addOffending = (file: string) => {
    if (file.length > 0 && !offending.includes(file)) offending.push(file);
  };
  for (const file of await unmergedFiles(worktreePath)) {
    const fullPath = join(worktreePath, file);
    if (!existsSync(fullPath)) continue;
    try {
      if (CONFLICT_MARKER_RE.test(readFileSync(fullPath, "utf8"))) addOffending(file);
    } catch {
      // Unreadable entries are left to git add/commit diagnostics.
    }
  }
  for (const args of [["diff", "--check"], ["diff", "--cached", "--check"]]) {
    const check = await runGit(["-C", worktreePath, ...args]);
    for (const file of leftoverMarkerFiles(`${check.stdout}\n${check.stderr}`)) addOffending(file);
  }
  if (offending.length > 0) {
    throw new GitError(
      `unresolved_conflicts: Unresolved conflict markers remain in: ${offending.join(", ")}`,
    );
  }

  await requireGit(["-C", worktreePath, "add", "-A"], "git.snapshot");

  const status = await requireGit(["-C", worktreePath, "status", "--porcelain"], "git.snapshot");
  let committed = false;
  if (status.length > 0 || inMerge) {
    await requireGit(["-C", worktreePath, "commit", "-m", commitMessage], "git.snapshot");
    committed = true;
  }

  await requireGit(["-C", worktreePath, "fetch", "origin", baseBranch], "git.snapshot");
  const headSha = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "git.snapshot");
  const baseSha = await requireGit(["-C", worktreePath, "merge-base", "HEAD", "FETCH_HEAD"], "git.snapshot");
  const changedOutput = await requireGit(
    ["-C", worktreePath, "diff", "--name-only", baseSha, headSha],
    "git.snapshot",
  );
  const changedFiles = changedOutput.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  return { headSha, committed, baseSha, changedFiles };
}

export async function pushGit(params: GitPushParams): Promise<GitPushResult> {
  const { worktreePath, branch, headSha } = params;
  const currentHead = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "git.push");
  if (currentHead !== headSha) {
    throw new GitError(`git.push refused: HEAD ${currentHead} does not match expected headSha ${headSha}`);
  }
  await requireGit(["-C", worktreePath, "push", "origin", `HEAD:refs/heads/${branch}`], "git.push");
  return { pushed: true, headSha };
}
