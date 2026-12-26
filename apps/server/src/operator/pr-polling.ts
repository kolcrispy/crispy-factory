import {
  isTrustedIssueAuthor,
  resolvePrReviewTriggerLabels,
  TERMINAL_ITEM_STAGES,
  type FactorySettings,
} from "@crispy-factory/contracts";
import type { PrismaClient, Project } from "@prisma/client";
import { GhError, ghCurrentUser, ghPrList, resetGhCurrentUserCache } from "../github/gh";
import { createPrReviewItemFromData } from "./pr-intake";

const NON_TERMINAL_PR_STAGES = [
  "queued",
  "backlog",
  "building",
  "reviewing",
  "ready",
  "blocked",
];

export interface PollProjectPrReviewsOptions {
  refreshAuthUser?: boolean;
}

export async function pollProjectPrReviews(
  prisma: PrismaClient,
  project: Project,
  settings: FactorySettings,
  options: PollProjectPrReviewsOptions = {},
): Promise<void> {
  let prs;
  try {
    prs = await ghPrList(`${project.githubOwner}/${project.githubRepo}`);
  } catch (error) {
    if (error instanceof GhError && error.code === "github_auth_required") {
      resetGhCurrentUserCache();
    }
    throw error;
  }

  const candidates = prs.filter(
    (pr) =>
      pr.state.trim().toUpperCase() === "OPEN" &&
      !pr.isDraft &&
      !pr.isCrossRepository &&
      pr.headRefOid.trim().length > 0 &&
      resolvePrReviewTriggerLabels(settings.prReviewLabel, pr.labels).matched,
  );
  if (candidates.length === 0) return;

  const needsAuthUser = candidates.some(
    (pr) => !isTrustedIssueAuthor(pr.author, settings.trustedAuthors, null),
  );
  const authenticatedUser = needsAuthUser
    ? await ghCurrentUser({ refresh: options.refreshAuthUser })
    : null;

  for (const pr of candidates) {
    if (!isTrustedIssueAuthor(pr.author, settings.trustedAuthors, authenticatedUser)) continue;

    const existing = await prisma.item.findFirst({
      where: {
        projectId: project.id,
        prNumber: pr.number,
        OR: [
          { stage: { in: NON_TERMINAL_PR_STAGES } },
          { stage: { in: [...TERMINAL_ITEM_STAGES] }, prLabelCleanupStatus: "pending" },
        ],
      },
      select: { id: true },
    });
    if (existing) continue;

    await createPrReviewItemFromData(prisma, project, pr, {
      prReviewLabel: settings.prReviewLabel,
      source: "github_pr",
    });
  }
}
