import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isTerminalItemStage, type ItemStage } from "@crispy-factory/contracts";
import type { Item, PrismaClient, Project, Session } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir } from "../config";
import { appendItemEvent } from "../db/items";
import { AppError } from "../errors";
import { removeEvidenceDir } from "../factory/evidence";

export interface OperatorRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export interface OperatorTokenRegistry {
  revokeSession(sessionId: string): void;
}

export interface OperatorContext {
  prisma: PrismaClient;
  runner: OperatorRunner;
  home: string;
  tokens?: OperatorTokenRegistry;
}

type ItemWithProject = Item & { project: Project };

async function loadItemForOperator(prisma: PrismaClient, itemId: string): Promise<ItemWithProject> {
  const item = await prisma.item.findUnique({ where: { id: itemId }, include: { project: true } });
  if (!item) throw new AppError("item_not_found", 404, `Item not found: ${itemId}`);
  return item;
}

async function collectReviewerWorktreePaths(
  prisma: PrismaClient,
  home: string,
  projectSlug: string,
  itemId: string,
): Promise<string[]> {
  const paths: string[] = [];
  const sessions = await prisma.session.findMany({
    where: { itemId, role: "reviewer", worktreePath: { not: null } },
    select: { worktreePath: true },
  });
  for (const session of sessions) {
    if (session.worktreePath && !paths.includes(session.worktreePath)) paths.push(session.worktreePath);
  }
  const itemDir = join(home, "worktrees", projectSlug, itemId);
  if (existsSync(itemDir)) {
    try {
      for (const entry of readdirSync(itemDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("review-")) continue;
        const path = join(itemDir, entry.name);
        if (!paths.includes(path)) paths.push(path);
      }
    } catch {
      // Best-effort scan; recorded session worktrees are still included.
    }
  }
  return paths;
}

async function removeWorktrees(
  ctx: OperatorContext,
  repoPath: string,
  paths: string[],
  swallowErrors = false,
): Promise<void> {
  for (let index = 0; index < paths.length; index += 1) {
    const isLast = index === paths.length - 1;
    try {
      await ctx.runner.request(
        "worktree.remove",
        {
          repoPath,
          worktreePath: paths[index]!,
          force: true,
          ...(isLast ? {} : { prune: false }),
        },
        30_000,
      );
    } catch (error) {
      if (!swallowErrors) throw error;
      console.error("[operator] worktree removal failed");
    }
  }
}

export async function retryItem(
  ctx: OperatorContext,
  itemId: string,
  options: { feedback?: string } = {},
): Promise<void> {
  const item = await loadItemForOperator(ctx.prisma, itemId);
  if (item.stage !== "blocked" && item.stage !== "rejected") {
    throw new AppError("item_not_retryable", 409, `Item is not retryable in stage ${item.stage}`);
  }
  const feedback = options.feedback?.trim();
  const hasFeedback = Boolean(feedback);
  if (item.stage === "rejected" && !hasFeedback) {
    throw new AppError("validation_error", 400, "Feedback is required to retry a rejected item");
  }
  const isPrReview = item.type === "review";
  const resumeAction = isPrReview
    ? hasFeedback
      ? "review"
      : item.resumeAction === "merge"
        ? "merge"
        : "review"
    : hasFeedback
      ? "build"
      : item.resumeAction === "review" || item.resumeAction === "merge"
        ? item.resumeAction
        : "build";
  const nextStage = resumeAction === "review" ? "reviewing" : resumeAction === "merge" ? "ready" : "backlog";
  const clearMissingPr =
    !isPrReview && !hasFeedback && item.reasonCode === "pr_not_found" && resumeAction === "review";
  const resetPrReview = isPrReview && nextStage === "reviewing";
  await ctx.prisma.$transaction(async (tx) => {
    const current = await tx.item.findUnique({ where: { id: itemId }, select: { stage: true } });
    if (!current || (current.stage !== "blocked" && current.stage !== "rejected")) {
      throw new AppError("item_not_retryable", 409, "Item is not retryable");
    }
    await tx.item.update({
      where: { id: itemId },
      data: {
        stage: nextStage,
        reason: null,
        reasonCode: null,
        resumeAction: null,
        finishedAt: null,
        nudges: 0,
        revisionRounds: 0,
        mergeFailures: 0,
        autoSyncCount: 0,
        attempts: { increment: 1 },
        note: null,
        ...(hasFeedback ? { builderFeedback: feedback } : {}),
        ...(resetPrReview
          ? {
            reviewJson: null,
            prReviewPostedHeadSha: null,
            checksJson: "[]",
            prHeadObservedAt: new Date(),
          }
          : {}),
        ...(clearMissingPr
          ? { prNumber: null, prUrl: null, prHeadSha: null, prHeadObservedAt: null }
          : {}),
      },
    });
    await appendItemEvent(tx, itemId, "retry", `Retried item to ${nextStage}`, {
      resumeAction,
      fromStage: item.stage,
      toStage: nextStage,
      attempts: item.attempts + 1,
    });
  });
}

export async function reviseItem(
  ctx: OperatorContext,
  itemId: string,
  feedback: string,
): Promise<void> {
  const item = await loadItemForOperator(ctx.prisma, itemId);
  if (item.stage !== "ready") {
    throw new AppError("item_not_revisable", 409, `Item is not revisable in stage ${item.stage}`);
  }
  const isPrReview = item.type === "review";
  const nextStage = isPrReview ? "reviewing" : "building";
  await ctx.prisma.$transaction(async (tx) => {
    const current = await tx.item.findUnique({ where: { id: itemId }, select: { stage: true } });
    if (!current || current.stage !== "ready") {
      throw new AppError("item_not_revisable", 409, "Item is not ready");
    }
    await tx.item.update({
      where: { id: itemId },
      data: {
        stage: nextStage,
        builderFeedback: feedback,
        revisionRounds: 0,
        mergeFailures: 0,
        autoSyncCount: 0,
        nudges: 0,
        reason: null,
        reasonCode: null,
        resumeAction: null,
        finishedAt: null,
        note: null,
        attempts: { increment: 1 },
        ...(isPrReview
          ? {
            reviewJson: null,
            prReviewPostedHeadSha: null,
            checksJson: "[]",
            prHeadObservedAt: new Date(),
          }
          : {}),
      },
    });
    await appendItemEvent(tx, itemId, "operator_revision", "Operator requested revision", {
      fromStage: "ready",
      toStage: nextStage,
      attempts: item.attempts + 1,
    });
  });
}

export async function cancelItem(ctx: OperatorContext, itemId: string): Promise<void> {
  const item = await loadItemForOperator(ctx.prisma, itemId);
  if (isTerminalItemStage(item.stage)) {
    throw new AppError("item_not_cancellable", 409, `Item is already terminal: ${item.stage}`);
  }
  const now = new Date();
  const activeSessions = await ctx.prisma.session.findMany({
    where: { itemId, status: { in: ["starting", "busy", "idle"] } },
  });
  for (const session of activeSessions) {
    try {
      await ctx.runner.request("session.stop", { sessionId: session.id }, 30_000);
    } catch {
      // Session may already be gone; still close the database row and revoke the token.
    }
    ctx.tokens?.revokeSession(session.id);
    await ctx.prisma.session.updateMany({
      where: { id: session.id, status: { not: "closed" } },
      data: { status: "closed", endedAt: now, lastError: "cancelled_by_user" },
    });
  }
  const reviewerPaths = await collectReviewerWorktreePaths(
    ctx.prisma,
    ctx.home,
    item.project.slug,
    item.id,
  );
  await removeWorktrees(ctx, item.project.repoPath, reviewerPaths, true);
  await ctx.prisma.$transaction(async (tx) => {
    const current = await tx.item.findUnique({ where: { id: itemId }, select: { stage: true } });
    if (!current) throw new AppError("item_not_found", 404, `Item not found: ${itemId}`);
    if (isTerminalItemStage(current.stage)) {
      throw new AppError("item_not_cancellable", 409, `Item is already terminal: ${current.stage}`);
    }
    await tx.item.update({
      where: { id: itemId },
      data: {
        stage: "cancelled",
        reasonCode: "cancelled_by_user",
        reason: "Cancelled by user",
        finishedAt: now,
        note: null,
        resumeAction: null,
        nudges: 0,
      },
    });
    await appendItemEvent(tx, itemId, "cancelled", "Cancelled by user", {
      reasonCode: "cancelled_by_user",
      fromStage: item.stage as ItemStage,
    });
  });
}

export async function cleanupItem(ctx: OperatorContext, itemId: string): Promise<void> {
  const item = await loadItemForOperator(ctx.prisma, itemId);
  const cleanable =
    item.stage === "blocked" ||
    isTerminalItemStage(item.stage);
  if (!cleanable) {
    throw new AppError("item_active", 409, `Item is active in stage ${item.stage} and cannot be cleaned up`);
  }
  const builderPath = builderWorktreePath(ctx.home, item.project.slug, item.id);
  const reviewerPaths = await collectReviewerWorktreePaths(
    ctx.prisma,
    ctx.home,
    item.project.slug,
    item.id,
  );
  const paths = [builderPath, ...reviewerPaths.filter((path) => path !== builderPath)];
  await removeWorktrees(ctx, item.project.repoPath, paths, false);
  try {
    removeEvidenceDir(itemEvidenceDir(ctx.home, item.project.slug, item.id));
  } catch {
    // Best effort; evidence cleanup must not block worktree cleanup.
  }
  await ctx.prisma.$transaction(async (tx) => {
    await appendItemEvent(tx, item.id, "cleanup", "Cleaned item worktrees", {
      worktrees: paths.length,
    });
  });
}
