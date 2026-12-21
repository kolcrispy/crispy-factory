import type { PrismaClient, Session } from "@prisma/client";

export interface ReviewerSessionRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export interface CloseReviewerSessionOptions {
  prisma: PrismaClient;
  runner: ReviewerSessionRunner;
  session: Session;
  repoPath: string;
  mode?: "stop" | "cancel" | "none";
  updateStatus?: boolean;
  revoke?: () => void;
  removeWorktree?: boolean;
  lastError?: string;
}

export async function closeReviewerSession(options: CloseReviewerSessionOptions): Promise<void> {
  const { prisma, runner, session } = options;
  const mode = options.mode ?? "stop";
  if (mode === "stop") {
    await runner.request("session.stop", { sessionId: session.id }, 30_000).catch(() => { });
  } else if (mode === "cancel") {
    await runner.request("session.cancel", { sessionId: session.id }, 30_000).catch(() => { });
  }
  if (options.updateStatus !== false) {
    await prisma.session
      .updateMany({
        where: { id: session.id, status: { not: "closed" } },
        data: {
          status: "closed",
          endedAt: new Date(),
          ...(options.lastError ? { lastError: options.lastError.slice(0, 1000) } : {}),
        },
      })
      .catch(() => { });
  }
  options.revoke?.();
  if (options.removeWorktree !== false && session.worktreePath) {
    await runner
      .request(
        "worktree.remove",
        { repoPath: options.repoPath, worktreePath: session.worktreePath, force: true },
        30_000,
      )
      .catch(() => { });
  }
}
