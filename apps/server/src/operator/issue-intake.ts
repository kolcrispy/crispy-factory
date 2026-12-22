import {
  resolveIssueTriggerLabels,
  type GithubIssue,
  type ItemSource,
  type ParsedIssueReference,
  type SettingsOverride,
  type WorkType,
} from "@crispy-factory/contracts";
import type { PrismaClient, Project } from "@prisma/client";
import { createItemWithEvents } from "../db/items";
import { listActiveProjects, requireActiveProjectBySlug } from "../db/projects";
import { getGlobalSettings } from "../db/settings";
import { AppError } from "../errors";
import { resolveProjectSettings } from "../factory/settings";
import { ghIssueView } from "../github/gh";

const NON_TERMINAL_ISSUE_STAGES = [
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

async function resolveIssueProject(
  prisma: PrismaClient,
  reference: ParsedIssueReference,
  projectSlug: string | undefined,
): Promise<Project> {
  if (projectSlug) {
    const project = await requireActiveProjectBySlug(prisma, projectSlug);
    if (reference.owner && reference.repo && !sameRepo(project, reference.owner, reference.repo)) {
      throw new AppError(
        "issue_repo_mismatch",
        400,
        `Issue repository ${reference.owner}/${reference.repo} does not match project ${project.slug} (${project.githubOwner}/${project.githubRepo})`,
      );
    }
    return project;
  }

  if (!reference.owner || !reference.repo) {
    throw new AppError(
      "validation_error",
      400,
      "Project is required for a numeric --issue reference; pass --project or use a full GitHub issue URL",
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

export interface CreateIssueItemFromDataOptions {
  issueLabel: string;
  type?: WorkType;
  settings?: SettingsOverride;
  source: ItemSource;
  classificationBy?: "user" | "label";
}

export async function createIssueItemFromData(
  prisma: PrismaClient,
  project: Project,
  issue: GithubIssue,
  options: CreateIssueItemFromDataOptions,
) {
  const title = truncateSafe(issue.title.trim(), 200);
  if (title.length === 0) {
    throw new AppError("validation_error", 400, `GitHub issue #${issue.number} has an empty title`);
  }
  const labelResolution = resolveIssueTriggerLabels(options.issueLabel, issue.labels);
  const type = options.type ?? labelResolution.type;
  return createItemWithEvents(prisma, project, {
    title,
    body: truncateSafe(issue.body, 60_000),
    ...(type ? { type } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    source: options.source,
    classificationBy: options.classificationBy ?? (options.type ? "user" : "label"),
    issue: {
      number: issue.number,
      url: issue.url,
      author: issue.author,
      triggerLabels: labelResolution.triggerLabels,
    },
  });
}

function truncateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let result = value.slice(0, max);
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1);
  return result;
}

export interface CreateIssueItemInput {
  reference: ParsedIssueReference;
  projectSlug?: string;
  type?: WorkType;
  settings?: SettingsOverride;
  source?: ItemSource;
}

export async function createIssueItem(prisma: PrismaClient, input: CreateIssueItemInput) {
  const project = await resolveIssueProject(prisma, input.reference, input.projectSlug);

  const existing = await prisma.item.findFirst({
    where: {
      projectId: project.id,
      issueNumber: input.reference.number,
      stage: { in: NON_TERMINAL_ISSUE_STAGES },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, stage: true },
  });
  if (existing) {
    throw new AppError(
      "issue_already_tracked",
      409,
      `GitHub issue #${input.reference.number} already has a non-terminal item (${existing.id}, stage ${existing.stage}) in project ${project.slug}`,
    );
  }

  const issue = await ghIssueView(
    `${project.githubOwner}/${project.githubRepo}`,
    input.reference.number,
  );
  if (issue.state.trim().toUpperCase() === "CLOSED") {
    throw new AppError(
      "issue_closed",
      400,
      `GitHub issue #${issue.number} is CLOSED and cannot be added`,
    );
  }

  const globalSettings = await getGlobalSettings(prisma);
  const projectSettings = resolveProjectSettings(globalSettings, project);
  return createIssueItemFromData(prisma, project, issue, {
    issueLabel: projectSettings.issueLabel,
    ...(input.type ? { type: input.type } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
    source: input.source ?? "cli",
    classificationBy: input.type ? "user" : "label",
  });
}
