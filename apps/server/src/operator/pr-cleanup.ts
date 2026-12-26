import { isTerminalItemStage, TERMINAL_ITEM_STAGES } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { appendItemEvent } from "../db/items";
import { GhError, ghPrRemoveLabel } from "../github/gh";

function parseTriggerLabels(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((label): label is string => typeof label === "string" && label.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export async function cleanupPendingPrLabels(prisma: PrismaClient): Promise<void> {
  const items = await prisma.item.findMany({
    where: {
      stage: { in: [...TERMINAL_ITEM_STAGES] },
      prNumber: { not: null },
      prLabelCleanupStatus: "pending",
    },
    include: {
      project: { select: { slug: true, githubOwner: true, githubRepo: true } },
    },
    orderBy: { finishedAt: "asc" },
  });

  for (const item of items) {
    if (item.prNumber === null) continue;
    const labels = parseTriggerLabels(item.prTriggerLabelsJson);

    if (labels.length > 0) {
      const repo = `${item.project.githubOwner}/${item.project.githubRepo}`;
      try {
        for (const label of labels) {
          await ghPrRemoveLabel(repo, item.prNumber, label);
        }
      } catch (error) {
        const code = error instanceof GhError ? error.code : "internal_error";
        console.error(
          `[tick] PR label cleanup failed for ${item.project.slug}#${item.prNumber}: ${code}`,
        );
        continue;
      }
    }

    await prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({
        where: { id: item.id },
        select: { stage: true, prLabelCleanupStatus: true },
      });
      if (
        !current ||
        !isTerminalItemStage(current.stage) ||
        current.prLabelCleanupStatus !== "pending"
      ) {
        return;
      }
      await tx.item.update({
        where: { id: item.id },
        data: { prLabelCleanupStatus: "cleaned" },
      });
      if (labels.length > 0) {
        await appendItemEvent(
          tx,
          item.id,
          "pr_labels_cleaned",
          `Removed trigger labels from GitHub PR #${item.prNumber}`,
          { prNumber: item.prNumber, labels },
        );
      }
    });
  }
}
