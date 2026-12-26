import {
  resolvePrReviewTriggerLabels,
  type ItemSource,
  type ParsedPullRequestReference,
  type SettingsOverride,
} from "@crispy-factory/contracts";
import type { PrismaClient, Project } from "@prisma/client";
import { createPrReviewItemWithEvents } from "../db/items";
import { listActiveProjects, requireActiveProjectBySlug } from "../db/projects";
import { getGlobalSettings } from "../db/settings";
import { AppError } from "../errors";
import { resolveProjectSettings } from "../factory/settings";
import { ghPrView } from "../github/gh";

const NON_TERMINAL_PR_STAGES = [
  "queued",
  "backlog",
  "building",
  "reviewing",
  "ready",
  "blocked",
];

function sameRepo(project: Project, owner: string, repo: string): boolean {
  return (
    project.githubOwner.toLowerCase() === owner.toLowerCase() &&
    project.githubRepo.toLowerCase() === repo.toLowerCase()
  );
}

async function resolvePrProject(
  prisma: PrismaClient,
  reference: ParsedPullRequestReference,
  projectSlug: string | undefined,
): Promise<Project> {
  if (projectSlug) {
    const project = await requireActiveProjectBySlug(prisma, projectSlug);
    if (reference.owner && reference.repo && !sameRepo(project, reference.owner, reference.repo)) {
      throw new AppError(
        "pr_repo_mismatch",
        400,
        `PR repository ${reference.owner}/${reference.repo} does not match project ${project.slug} (${project.githubOwner}/${project.githubRepo})`,
      );
    }
    return project;
  }

  if (!reference.owner || !reference.repo) {
    throw new AppError(
      "validation_error",
      400,
      "Project is required for a numeric --pr reference; pass --project or use a full GitHub PR URL",
    );
  }

  const matches = (await listActiveProjects(prisma)).filter((project) =>
    sameRepo(project, reference.owner!, reference.repo!),
  );
  if (matches.length === 0) {
    throw new AppError(
      "project_not_found",
      404,
      `No active project matches repository ${reference.owner}/${reference.repo}`,
    );
  }
  if (matches.length > 1) {
    throw new AppError(
      "project_ambiguous",
      409,
      `Multiple active projects match repository ${reference.owner}/${reference.repo}: ${matches
        .map((project) => project.slug)
        .join(", ")}; pass --project`,
    );
  }
  return matches[0]!;
}

function truncateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let result = value.slice(0, max);
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1);
  return result;
}

export interface PullRequestIntakeData {
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  labels: string[];
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
}

export interface CreatePrReviewItemFromDataOptions {
  prReviewLabel: string;
  source: ItemSource;
  settings?: SettingsOverride;
}

export async function createPrReviewItemFromData(
  prisma: PrismaClient,
  project: Project,
  pr: PullRequestIntakeData,
  options: CreatePrReviewItemFromDataOptions,
) {
  const headRefOid = pr.headRefOid.trim();
  if (headRefOid.length === 0) {
    throw new AppError("validation_error", 400, `GitHub PR #${pr.number} has no head commit SHA`);
  }
  const title = truncateSafe(pr.title.trim(), 200) || `PR #${pr.number}`;
  const labelResolution = resolvePrReviewTriggerLabels(options.prReviewLabel, pr.labels);
  return createPrReviewItemWithEvents(prisma, project, {
    title,
    body: truncateSafe(pr.body, 60_000),
    source: options.source,
    ...(options.settings ? { settings: options.settings } : {}),
    pr: {
      number: pr.number,
      url: pr.url || `https://github.com/${project.githubOwner}/${project.githubRepo}/pull/${pr.number}`,
      author: pr.author,
      headRefName: pr.headRefName,
      headRefOid,
      baseRefName: pr.baseRefName || project.defaultBranch,
      triggerLabels: labelResolution.triggerLabels,
    },
  });
}

export interface CreatePrReviewItemInput {
  reference: ParsedPullRequestReference;
  projectSlug?: string;
  allowFork?: boolean;
  settings?: SettingsOverride;
  source?: ItemSource;
}

export async function createPrReviewItem(prisma: PrismaClient, input: CreatePrReviewItemInput) {
  const project = await resolvePrProject(prisma, input.reference, input.projectSlug);

  const existing = await prisma.item.findFirst({
    where: {
      projectId: project.id,
      prNumber: input.reference.number,
      stage: { in: NON_TERMINAL_PR_STAGES },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, stage: true },
  });
  if (existing) {
    throw new AppError(
      "pr_already_tracked",
      409,
      `GitHub PR #${input.reference.number} already has a non-terminal item (${existing.id}, stage ${existing.stage}) in project ${project.slug}`,
    );
  }

  const pr = await ghPrView(`${project.githubOwner}/${project.githubRepo}`, input.reference.number);
  const state = pr.state.trim().toUpperCase();
  if (state === "MERGED") {
    throw new AppError("pr_merged", 400, `GitHub PR #${pr.number} is already MERGED`);
  }
  if (state !== "OPEN") {
    throw new AppError("pr_closed", 400, `GitHub PR #${pr.number} is ${state || "CLOSED"} and cannot be reviewed`);
  }
  if (pr.isCrossRepository && !input.allowFork) {
    throw new AppError(
      "pr_fork_not_allowed",
      400,
      `GitHub PR #${pr.number} is from a fork repository; pass --allow-fork to review it`,
    );
  }

  const globalSettings = await getGlobalSettings(prisma);
  const projectSettings = resolveProjectSettings(globalSettings, project);
  return createPrReviewItemFromData(prisma, project, pr, {
    prReviewLabel: projectSettings.prReviewLabel,
    source: input.source ?? "cli",
    ...(input.settings ? { settings: input.settings } : {}),
  });
}
