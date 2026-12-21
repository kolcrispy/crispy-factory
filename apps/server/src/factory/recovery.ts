import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { appendItemEvent } from "../db/items";

export interface RecoveryRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export interface RecoveryOptions {
  home?: string;
  runner?: RecoveryRunner;
  onSessionFailed?: (sessionId: string) => void;
}

async function recoverStaleState(
  prisma: PrismaClient,
  options: RecoveryOptions,
  lastError: string,
): Promise<void> {
  const now = new Date();
  const activeSessions = await prisma.session.findMany({
    where: { status: { in: ["starting", "busy", "idle"] } },
    select: { id: true, itemId: true },
  });
  if (activeSessions.length > 0) {
    await prisma.session.updateMany({
      where: { id: { in: activeSessions.map((session) => session.id) } },
      data: { status: "failed", endedAt: now, lastError: lastError.slice(0, 500) },
    });
    for (const session of activeSessions) options.onSessionFailed?.(session.id);
  }

  const buildingItems = await prisma.item.findMany({
    where: { stage: "building" },
    select: { id: true },
  });
  for (const item of buildingItems) {
    await prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || current.stage !== "building") return;
      const reason = `Building interrupted: ${lastError}`.slice(0, 2000);
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "blocked",
          reasonCode: "session_interrupted",
          reason,
          resumeAction: "build",
          nudges: 0,
          finishedAt: now,
          note: null,
        },
      });
      await appendItemEvent(tx, item.id, "blocked", "Blocked: session_interrupted", {
        reasonCode: "session_interrupted",
        reason,
        resumeAction: "build",
      });
    });
  }

  const reviewingItems = await prisma.item.findMany({
    where: { stage: "reviewing" },
    select: { id: true },
  });
  const affectedItems = [
    ...new Set([
      ...activeSessions
        .map((session) => session.itemId)
        .filter((itemId): itemId is string => typeof itemId === "string"),
      ...reviewingItems.map((item) => item.id),
    ]),
  ];
  for (const itemId of affectedItems) {
    await prisma.$transaction(async (tx) => {
      const item = await tx.item.findUnique({ where: { id: itemId }, select: { id: true } });
      if (!item) return;
      await appendItemEvent(tx, itemId, "recovery", `Recovered after ${lastError}`, {
        reason: lastError.slice(0, 200),
      });
    });
  }
}

async function cleanupReviewerWorktrees(
  prisma: PrismaClient,
  home: string,
  runner: RecoveryRunner,
): Promise<void> {
  const projects = await prisma.project.findMany({
    select: { id: true, slug: true, repoPath: true },
  });
  for (const project of projects) {
    const items = await prisma.item.findMany({
      where: { projectId: project.id },
      select: { id: true },
    });
    for (const item of items) {
      const paths: string[] = [];
      const sessions = await prisma.session.findMany({
        where: { itemId: item.id, role: "reviewer", worktreePath: { not: null } },
        select: { worktreePath: true },
      });
      for (const session of sessions) {
        if (session.worktreePath && !paths.includes(session.worktreePath)) paths.push(session.worktreePath);
      }
      const itemDir = join(home, "worktrees", project.slug, item.id);
      if (existsSync(itemDir)) {
        try {
          for (const entry of readdirSync(itemDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith("review-")) continue;
            const path = join(itemDir, entry.name);
            if (!paths.includes(path)) paths.push(path);
          }
        } catch {
          // Best-effort scan; recorded session worktrees are still removed below.
        }
      }
      for (let index = 0; index < paths.length; index += 1) {
        const isLast = index === paths.length - 1;
        try {
          await runner.request(
            "worktree.remove",
            {
              repoPath: project.repoPath,
              worktreePath: paths[index]!,
              force: true,
              ...(isLast ? {} : { prune: false }),
            },
            30_000,
          );
        } catch {
          // Cleanup must not prevent startup recovery.
        }
      }
    }
  }
}

export async function recoverOnStartup(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): Promise<void> {
  await recoverStaleState(prisma, options, "server restarted");
  if (options.home && options.runner) {
    await cleanupReviewerWorktrees(prisma, options.home, options.runner);
  }
}

export async function recoverAfterRunnerExit(
  prisma: PrismaClient,
  code: number | null,
  options: RecoveryOptions = {},
): Promise<void> {
  await recoverStaleState(prisma, options, `runner exited (${code ?? "unknown"})`);
}
