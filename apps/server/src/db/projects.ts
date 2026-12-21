import {
  ACTIVE_PROJECT_ITEM_STAGES,
  applySettingsPatch,
  parseSettingsOverride,
  parseSettingsPatch,
  type ProjectDto,
  type SettingsOverride,
} from "@crispy-factory/contracts";
import type { Prisma, PrismaClient, Project } from "@prisma/client";
import { AppError } from "../errors";

export function projectSettingsFromJson(settingsJson: string): SettingsOverride {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsJson);
  } catch {
    throw new Error("Stored project settings are not valid JSON");
  }
  return parseSettingsOverride(parsed, "project");
}

export function serializeProject(project: Project): ProjectDto {
  return {
    id: project.id,
    slug: project.slug,
    name: project.name,
    kind: project.kind as ProjectDto["kind"],
    repoPath: project.repoPath,
    remoteUrl: project.remoteUrl,
    githubOwner: project.githubOwner,
    githubRepo: project.githubRepo,
    defaultBranch: project.defaultBranch,
    settingsJson: project.settingsJson,
    settings: projectSettingsFromJson(project.settingsJson),
    archivedAt: project.archivedAt ? project.archivedAt.toISOString() : null,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

export async function findActiveProjectBySlug(prisma: PrismaClient, slug: string): Promise<Project | null> {
  return prisma.project.findFirst({ where: { slug, archivedAt: null } });
}

export async function requireActiveProjectBySlug(prisma: PrismaClient, slug: string): Promise<Project> {
  const project = await findActiveProjectBySlug(prisma, slug);
  if (!project) throw new AppError("project_not_found", 404, `Project not found: ${slug}`);
  return project;
}

export async function listActiveProjects(prisma: PrismaClient): Promise<Project[]> {
  return prisma.project.findMany({ where: { archivedAt: null }, orderBy: { slug: "asc" } });
}

export async function createProjectRecord(
  prisma: PrismaClient,
  data: Prisma.ProjectUncheckedCreateInput,
): Promise<Project> {
  try {
    return await prisma.project.create({ data });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      throw new AppError("project_slug_exists", 409, `Project slug is already in use: ${String(data.slug)}`);
    }
    throw error;
  }
}

export async function patchProjectSettings(
  prisma: PrismaClient,
  slug: string,
  body: unknown,
): Promise<Project> {
  const project = await requireActiveProjectBySlug(prisma, slug);
  const patch = parseSettingsPatch(body, "project");
  const current = projectSettingsFromJson(project.settingsJson);
  const next = applySettingsPatch(current, patch);
  return prisma.project.update({
    where: { id: project.id },
    data: { settingsJson: JSON.stringify(next) },
  });
}

export async function archiveProject(prisma: PrismaClient, slug: string): Promise<Project> {
  const project = await requireActiveProjectBySlug(prisma, slug);
  const activeCount = await prisma.item.count({
    where: {
      projectId: project.id,
      stage: { in: [...ACTIVE_PROJECT_ITEM_STAGES] },
    },
  });
  if (activeCount > 0) {
    throw new AppError(
      "project_has_active_items",
      409,
      `Project ${slug} still has ${activeCount} active item(s); cancel or finish them first`,
    );
  }
  return prisma.project.update({
    where: { id: project.id },
    data: { archivedAt: new Date() },
  });
}
