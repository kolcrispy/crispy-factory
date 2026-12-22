import {
  isTrustedIssueAuthor,
  resolveIssueTriggerLabels,
  TERMINAL_ITEM_STAGES,
  type FactorySettings,
} from "@crispy-factory/contracts";
import type { PrismaClient, Project } from "@prisma/client";
import { GhError, ghCurrentUser, ghIssueList, resetGhCurrentUserCache } from "../github/gh";
import { createIssueItemFromData } from "./issue-intake";

const NON_TERMINAL_ISSUE_STAGES = [
  "queued",
  "backlog",
  "building",
  "reviewing",
  "ready",
  "blocked",
];

export interface PollProjectIssuesOptions {
  refreshAuthUser?: boolean;
}

export async function pollProjectIssues(
  prisma: PrismaClient,
  project: Project,
  settings: FactorySettings,
  options: PollProjectIssuesOptions = {},
): Promise<void> {
  let issues;
  try {
    issues = await ghIssueList(`${project.githubOwner}/${project.githubRepo}`);
  } catch (error) {
    if (error instanceof GhError && error.code === "github_auth_required") {
      resetGhCurrentUserCache();
    }
    throw error;
  }

  const candidates = issues.filter(
    (issue) =>
      issue.state.trim().toUpperCase() === "OPEN" &&
      resolveIssueTriggerLabels(settings.issueLabel, issue.labels).matched,
  );
  if (candidates.length === 0) return;

  const needsAuthUser = candidates.some(
    (issue) => !isTrustedIssueAuthor(issue.author, settings.trustedAuthors, null),
  );
  const authenticatedUser = needsAuthUser
    ? await ghCurrentUser({ refresh: options.refreshAuthUser })
    : null;

  for (const issue of candidates) {
    if (!isTrustedIssueAuthor(issue.author, settings.trustedAuthors, authenticatedUser)) continue;

    const existing = await prisma.item.findFirst({
      where: {
        projectId: project.id,
        issueNumber: issue.number,
        OR: [
          { stage: { in: NON_TERMINAL_ISSUE_STAGES } },
          { stage: { in: [...TERMINAL_ITEM_STAGES] }, issueLabelCleanupStatus: "pending" },
        ],
      },
      select: { id: true },
    });
    if (existing) continue;

    await createIssueItemFromData(prisma, project, issue, {
      issueLabel: settings.issueLabel,
      source: "github_issue",
      classificationBy: "label",
    });
  }
}
