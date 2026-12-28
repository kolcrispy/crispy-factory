import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  SettingsValidationError,
  isItemStage,
  isValidSlug,
  parseCreateIssueItemInput,
  parseCreateItemInput,
  parseCreatePrReviewItemInput,
  parseCreateProjectInput,
  parseRetryItemInput,
  parseReviseItemInput,
  parseGithubRemote,
  parseIssueReference,
  parsePullRequestReference,
  parseProvidersModelsParams,
  parseProvidersModelsResult,
  slugify,
  type ItemStage,
  type StatusResponse,
} from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import {
  createItemWithEvents,
  listItemDtos,
  listItemEventDtos,
  requireItemDto,
} from "../db/items";
import {
  listItemSessionDtos,
  listSessionEventDtos,
  requireSessionDto,
} from "../db/sessions";
import {
  archiveProject,
  createProjectRecord,
  findActiveProjectBySlug,
  listActiveProjects,
  patchProjectSettings,
  requireActiveProjectBySlug,
  serializeProject,
} from "../db/projects";
import { getGlobalSettings, updateGlobalSettings } from "../db/settings";
import { AppError } from "../errors";
import type { TickEngine } from "../factory/tick";
import { GhError, ghAuthStatus, ghCloneRepo, ghViewRepo } from "../github/gh";
import type { McpServer } from "../mcp/server";
import type { McpTokenRegistry } from "../mcp/tokens";
import { createIssueItem } from "../operator/issue-intake";
import { createPrReviewItem } from "../operator/pr-intake";
import { cancelItem, cleanupItem, retryItem, reviseItem, type OperatorContext } from "../operator/items";
import { RunnerHost, RunnerRpcError, RunnerUnavailableError } from "../runner/host";

export interface ApiContext {
  prisma: PrismaClient;
  url: string;
  token: string;
  home: string;
  runner: RunnerHost;
  ticker: TickEngine;
  mcp: McpServer;
  mcpTokens?: McpTokenRegistry;
  onShutdown?: () => void | Promise<void>;
}

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function errorResponse(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return jsonResponse(status, { error: { code, message } }, headers);
}

function isAuthorized(request: Request, token: string): boolean {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJsonBody(request: Request, optional = false): Promise<unknown> {
  const text = await request.text();
  if (text.trim().length === 0) {
    if (optional) return {};
    throw new AppError("validation_error", 400, "Request body is required");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError("validation_error", 400, "Invalid JSON body");
  }
}

function parseStageQuery(value: string | null): ItemStage | undefined {
  if (value === null || value === "") return undefined;
  if (!isItemStage(value)) {
    throw new AppError("validation_error", 400, `Unknown item stage: ${value}`);
  }
  return value;
}

function parseLimitQuery(value: string | null): number {
  if (value === null || value === "") return 100;
  if (!/^\d+$/.test(value)) throw new AppError("validation_error", 400, "limit must be a positive integer");
  const limit = Number(value);
  if (limit < 1 || limit > 500) {
    throw new AppError("validation_error", 400, "limit must be between 1 and 500");
  }
  return limit;
}

async function createIssueItemResponse(
  ctx: ApiContext,
  body: unknown,
  projectSlug?: string,
): Promise<Response> {
  const input = parseCreateIssueItemInput(body);
  if (projectSlug !== undefined && input.project !== undefined && input.project !== projectSlug) {
    throw new AppError("validation_error", 400, "project in body does not match the project path");
  }
  const reference = parseIssueReference(input.issue);
  const item = await createIssueItem(ctx.prisma, {
    reference,
    projectSlug: projectSlug ?? input.project,
    ...(input.type ? { type: input.type } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
  });
  ctx.ticker.scheduleTick();
  return jsonResponse(201, item);
}

async function createPrReviewItemResponse(
  ctx: ApiContext,
  body: unknown,
  projectSlug?: string,
): Promise<Response> {
  const input = parseCreatePrReviewItemInput(body);
  if (projectSlug !== undefined && input.project !== undefined && input.project !== projectSlug) {
    throw new AppError("validation_error", 400, "project in body does not match the project path");
  }
  const reference = parsePullRequestReference(input.pr);
  const item = await createPrReviewItem(ctx.prisma, {
    reference,
    projectSlug: projectSlug ?? input.project,
    allowFork: input.allowFork === true,
    ...(input.settings ? { settings: input.settings } : {}),
  });
  ctx.ticker.scheduleTick();
  return jsonResponse(201, item);
}

function parseAfterQuery(value: string | null): number {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) throw new AppError("validation_error", 400, "after must be a non-negative integer");
  return Number(value);
}

async function buildStatus(ctx: ApiContext): Promise<StatusResponse> {
  const [projects, grouped] = await Promise.all([
    ctx.prisma.project.findMany({
      where: { archivedAt: null },
      select: { id: true, slug: true },
      orderBy: { slug: "asc" },
    }),
    ctx.prisma.item.groupBy({
      by: ["projectId", "stage"],
      _count: { _all: true },
    }),
  ]);

  const countsByProject = new Map<string, Map<string, number>>();
  for (const row of grouped) {
    let counts = countsByProject.get(row.projectId);
    if (!counts) {
      counts = new Map<string, number>();
      countsByProject.set(row.projectId, counts);
    }
    counts.set(row.stage, row._count._all);
  }

  return {
    server: { url: ctx.url },
    tick: ctx.ticker.getStatus(),
    runner: ctx.runner.getStatus(),
    projects: projects.map((project) => {
      const counts = countsByProject.get(project.id);
      return {
        slug: project.slug,
        activeItems: (counts?.get("building") ?? 0) + (counts?.get("reviewing") ?? 0),
        queued: counts?.get("queued") ?? 0,
        blocked: counts?.get("blocked") ?? 0,
      };
    }),
  };
}

async function createProject(ctx: ApiContext, body: unknown): Promise<Response> {
  const input = parseCreateProjectInput(body);

  if (input.kind === "github") {
    const slug = input.slug ?? slugify(input.repoName);
    if (!isValidSlug(slug)) {
      throw new AppError("validation_error", 400, "Unable to derive a valid project slug; pass slug explicitly");
    }
    if (await findActiveProjectBySlug(ctx.prisma, slug)) {
      throw new AppError("project_slug_exists", 409, `Project slug is already in use: ${slug}`);
    }
    const repoPath = join(ctx.home, "projects", slug);
    if (existsSync(repoPath)) {
      throw new AppError("project_path_exists", 409, `Project directory already exists: ${repoPath}`);
    }

    await ghAuthStatus();
    const metadata = await ghViewRepo(input.repo);
    mkdirSync(join(ctx.home, "projects"), { recursive: true });
    await ghCloneRepo(input.repo, repoPath);

    const project = await createProjectRecord(ctx.prisma, {
      slug,
      name: input.name ?? input.repoName,
      kind: "github",
      repoPath,
      remoteUrl: metadata.url,
      githubOwner: input.owner,
      githubRepo: input.repoName,
      defaultBranch: metadata.defaultBranchRef.name,
      settingsJson: "{}",
    });
    return jsonResponse(201, serializeProject(project));
  }

  const absolutePath = resolve(input.path);
  if (!existsSync(absolutePath) || !statSync(absolutePath).isDirectory()) {
    throw new AppError(
      "no_github_remote",
      400,
      `no_github_remote: path does not exist or is not a directory: ${absolutePath}`,
    );
  }
  const slug = input.slug ?? slugify(basename(absolutePath));
  if (!isValidSlug(slug)) {
    throw new AppError("validation_error", 400, "Unable to derive a valid project slug; pass slug explicitly");
  }
  if (await findActiveProjectBySlug(ctx.prisma, slug)) {
    throw new AppError("project_slug_exists", 409, `Project slug is already in use: ${slug}`);
  }

  const inspected = await ctx.runner.inspectProject(absolutePath);
  if (!inspected.isGit) {
    throw new AppError("no_github_remote", 400, `no_github_remote: ${absolutePath} is not a git repository`);
  }
  if (!inspected.remoteUrl) {
    throw new AppError("no_github_remote", 400, `no_github_remote: repository has no origin remote: ${absolutePath}`);
  }
  const remote = parseGithubRemote(inspected.remoteUrl);
  if (!remote) {
    throw new AppError(
      "no_github_remote",
      400,
      `no_github_remote: origin remote is not a GitHub repository: ${inspected.remoteUrl}`,
    );
  }

  const project = await createProjectRecord(ctx.prisma, {
    slug,
    name: input.name ?? (basename(absolutePath) || slug),
    kind: "local",
    repoPath: absolutePath,
    remoteUrl: inspected.remoteUrl,
    githubOwner: remote.owner,
    githubRepo: remote.repo,
    defaultBranch: inspected.defaultBranch?.trim() || "main",
    settingsJson: "{}",
  });
  return jsonResponse(201, serializeProject(project));
}

async function routeApi(ctx: ApiContext, request: Request, url: URL): Promise<Response> {
  const segments = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => decodeURIComponent(segment));

  if (segments[0] !== "api") {
    return errorResponse(404, "not_found", "Not found");
  }

  if (segments.length === 2 && segments[1] === "status") {
    if (request.method === "GET") return jsonResponse(200, await buildStatus(ctx));
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  if (segments.length === 2 && segments[1] === "models") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const rawProvider = url.searchParams.get("provider")?.trim();
    const input = parseProvidersModelsParams(rawProvider ? { provider: rawProvider } : {});
    const result = parseProvidersModelsResult(
      await ctx.runner.request("providers.models", input, 60_000),
    );
    return jsonResponse(200, result);
  }

  if (segments.length === 2 && segments[1] === "settings") {
    if (request.method === "GET") return jsonResponse(200, await getGlobalSettings(ctx.prisma));
    if (request.method === "PATCH") {
      return jsonResponse(200, await updateGlobalSettings(ctx.prisma, await readJsonBody(request)));
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  if (segments.length === 2 && segments[1] === "shutdown") {
    if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (ctx.onShutdown) {
      setTimeout(() => {
        void ctx.onShutdown?.();
      }, 20);
    }
    return jsonResponse(200, { ok: true });
  }

  if (segments.length === 2 && segments[1] === "tick") {
    if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const body = await readJsonBody(request, true);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new AppError("validation_error", 400, "tick body: expected an object");
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "project") throw new AppError("validation_error", 400, `Unknown tick field: ${key}`);
    }
    let projectSlug: string | undefined;
    if (record.project !== undefined) {
      if (typeof record.project !== "string" || record.project.trim().length === 0) {
        throw new AppError("validation_error", 400, "tick project must be a non-empty slug");
      }
      projectSlug = record.project.trim();
      await requireActiveProjectBySlug(ctx.prisma, projectSlug);
    }
    const status = await ctx.ticker.runTickNow(projectSlug ? { project: projectSlug } : {});
    return jsonResponse(200, status);
  }

  if (segments.length === 2 && segments[1] === "projects") {
    if (request.method === "GET") {
      const projects = await listActiveProjects(ctx.prisma);
      return jsonResponse(200, projects.map(serializeProject));
    }
    if (request.method === "POST") {
      return createProject(ctx, await readJsonBody(request));
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  if (segments.length === 3 && segments[1] === "projects") {
    const slug = segments[2]!;
    if (request.method === "GET") {
      const project = await requireActiveProjectBySlug(ctx.prisma, slug);
      return jsonResponse(200, serializeProject(project));
    }
    if (request.method === "DELETE") {
      const project = await archiveProject(ctx.prisma, slug);
      return jsonResponse(200, serializeProject(project));
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  if (segments.length === 4 && segments[1] === "projects" && segments[3] === "settings") {
    const slug = segments[2]!;
    if (request.method !== "PATCH") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const project = await patchProjectSettings(ctx.prisma, slug, await readJsonBody(request));
    return jsonResponse(200, serializeProject(project));
  }

  if (segments.length === 4 && segments[1] === "projects" && segments[3] === "items") {
    const slug = segments[2]!;
    if (request.method !== "GET" && request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const project = await requireActiveProjectBySlug(ctx.prisma, slug);
    if (request.method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const hasPr = Object.hasOwn(body, "pr");
        const hasIssue = Object.hasOwn(body, "issue");
        if (hasPr && hasIssue) {
          throw new AppError("validation_error", 400, "pr and issue cannot be combined");
        }
        if (hasPr) return createPrReviewItemResponse(ctx, body, project.slug);
        if (hasIssue) return createIssueItemResponse(ctx, body, project.slug);
      }
      const input = parseCreateItemInput(body);
      const item = await createItemWithEvents(ctx.prisma, project, input);
      ctx.ticker.scheduleTick();
      return jsonResponse(201, item);
    }
    const stage = parseStageQuery(url.searchParams.get("stage"));
    const limit = parseLimitQuery(url.searchParams.get("limit"));
    const items = await listItemDtos(ctx.prisma, {
      projectId: project.id,
      ...(stage ? { stage } : {}),
      limit,
    });
    return jsonResponse(200, items);
  }

  if (segments.length === 2 && segments[1] === "items") {
    if (request.method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body === "object" && body !== null && !Array.isArray(body)) {
        const hasPr = Object.hasOwn(body, "pr");
        const hasIssue = Object.hasOwn(body, "issue");
        if (hasPr && hasIssue) {
          throw new AppError("validation_error", 400, "pr and issue cannot be combined");
        }
        if (hasPr) return createPrReviewItemResponse(ctx, body);
      }
      return createIssueItemResponse(ctx, body);
    }
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const projectSlug = url.searchParams.get("project");
    const stage = parseStageQuery(url.searchParams.get("stage"));
    const limit = parseLimitQuery(url.searchParams.get("limit"));
    let projectId: string | undefined;
    if (projectSlug) {
      projectId = (await requireActiveProjectBySlug(ctx.prisma, projectSlug)).id;
    }
    const items = await listItemDtos(ctx.prisma, {
      ...(projectId ? { projectId } : {}),
      ...(stage ? { stage } : {}),
      limit,
    });
    return jsonResponse(200, items);
  }

  if (segments.length === 3 && segments[1] === "items") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    return jsonResponse(200, await requireItemDto(ctx.prisma, segments[2]!));
  }

  if (segments.length === 4 && segments[1] === "items" && segments[3] === "events") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const after = parseAfterQuery(url.searchParams.get("after"));
    return jsonResponse(200, await listItemEventDtos(ctx.prisma, segments[2]!, after));
  }

  if (segments.length === 4 && segments[1] === "items" && segments[3] === "sessions") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    return jsonResponse(200, await listItemSessionDtos(ctx.prisma, segments[2]!));
  }

  if (segments.length === 3 && segments[1] === "sessions") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    return jsonResponse(200, await requireSessionDto(ctx.prisma, segments[2]!));
  }

  if (segments.length === 4 && segments[1] === "sessions" && segments[3] === "events") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const after = parseAfterQuery(url.searchParams.get("after"));
    return jsonResponse(200, await listSessionEventDtos(ctx.prisma, segments[2]!, after));
  }

  if (
    segments.length === 4 &&
    segments[1] === "items" &&
    (segments[3] === "retry" ||
      segments[3] === "revise" ||
      segments[3] === "cancel" ||
      segments[3] === "cleanup")
  ) {
    if (request.method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const itemId = segments[2]!;
    const action = segments[3];
    const operatorContext: OperatorContext = {
      prisma: ctx.prisma,
      runner: ctx.runner,
      home: ctx.home,
      ...(ctx.mcpTokens ? { tokens: ctx.mcpTokens } : {}),
    };
    if (action === "retry") {
      const input = parseRetryItemInput(await readJsonBody(request, true));
      await ctx.ticker.runExclusive(async () => {
        await retryItem(operatorContext, itemId, input);
      });
    } else if (action === "revise") {
      const input = parseReviseItemInput(await readJsonBody(request, false));
      await ctx.ticker.runExclusive(async () => {
        await reviseItem(operatorContext, itemId, input.feedback);
      });
    } else {
      await ctx.ticker.runExclusive(async () => {
        if (action === "cancel") await cancelItem(operatorContext, itemId);
        else await cleanupItem(operatorContext, itemId);
      });
    }
    ctx.ticker.scheduleTick();
    return jsonResponse(200, await requireItemDto(ctx.prisma, itemId));
  }

  return errorResponse(404, "not_found", "Not found");
}

export function createFetchHandler(ctx: ApiContext): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return ctx.mcp.handleHttpRequest(request);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(200, { ok: true });
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (!isAuthorized(request, ctx.token)) {
        return errorResponse(401, "unauthorized", "Unauthorized", { "www-authenticate": "Bearer" });
      }

      try {
        return await routeApi(ctx, request, url);
      } catch (error) {
        if (error instanceof AppError) {
          return errorResponse(error.status, error.code, error.message);
        }
        if (error instanceof SettingsValidationError) {
          return errorResponse(400, "validation_error", error.message);
        }
        if (error instanceof GhError) {
          return errorResponse(502, error.code, error.message);
        }
        if (error instanceof RunnerUnavailableError || error instanceof RunnerRpcError) {
          return errorResponse(503, "runner_unavailable", error.message);
        }
        console.error(`API error: ${error instanceof Error ? error.message : String(error)}`);
        return errorResponse(500, "internal_error", "Internal server error");
      }
    }

    return errorResponse(404, "not_found", "Not found");
  };
}
