import { isTerminalItemStage, TERMINAL_ITEM_STAGES } from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { appendItemEvent } from "../db/items";
import { GhError, ghIssueRemoveLabel } from "../github/gh";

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

export async function cleanupPendingIssueLabels(prisma: PrismaClient): Promise<void> {
  const items = await prisma.item.findMany({
    where: {
      stage: { in: [...TERMINAL_ITEM_STAGES] },
      issueNumber: { not: null },
      issueLabelCleanupStatus: "pending",
    },
    include: {
      project: { select: { slug: true, githubOwner: true, githubRepo: true } },
    },
    orderBy: { finishedAt: "asc" },
  });

  for (const item of items) {
    if (item.issueNumber === null) continue;
    const labels = parseTriggerLabels(item.issueTriggerLabelsJson);

    if (labels.length > 0) {
      const repo = `${item.project.githubOwner}/${item.project.githubRepo}`;
      try {
        for (const label of labels) {
          await ghIssueRemoveLabel(repo, item.issueNumber, label);
        }
      } catch (error) {
        const code = error instanceof GhError ? error.code : "internal_error";
        console.error(
          `[tick] issue label cleanup failed for ${item.project.slug}#${item.issueNumber}: ${code}`,
        );
        continue;
      }
    }

    await prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({
        where: { id: item.id },
        select: { stage: true, issueLabelCleanupStatus: true },
      });
      if (
        !current ||
        !isTerminalItemStage(current.stage) ||
        current.issueLabelCleanupStatus !== "pending"
      ) {
        return;
      }
      await tx.item.update({
        where: { id: item.id },
        data: { issueLabelCleanupStatus: "cleaned" },
      });
      if (labels.length > 0) {
        await appendItemEvent(
          tx,
          item.id,
          "issue_labels_cleaned",
          `Removed trigger labels from GitHub issue #${item.issueNumber}`,
          { issueNumber: item.issueNumber, labels },
        );
      }
    });
  }
}
