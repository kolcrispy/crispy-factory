import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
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

  const merge = await runGit(["-C", worktreePath, "merge", "--no-edit", `origin/${baseBranch}`]);
  if (merge.exitCode === 0) {
    const headSha = await requireGit(["-C", worktreePath, "rev-parse", "HEAD"], "git.mergeBase");
    return {
      status: headSha === beforeHead ? "up_to_date" : "merged",
      headSha,
      conflictedFiles: [],
    };
  }

  const unmerged = await runGit(["-C", worktreePath, "diff", "--name-only", "--diff-filter=U"]);
  const conflictedFiles = unmerged.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (conflictedFiles.length > 0) {
    await requireGit(["-C", worktreePath, "merge", "--abort"], "git.mergeBase");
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
  await requireGit(["-C", worktreePath, "add", "-A"], "git.snapshot");

  const status = await requireGit(["-C", worktreePath, "status", "--porcelain"], "git.snapshot");
  let committed = false;
  if (status.length > 0) {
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
