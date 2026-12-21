import { timingSafeEqual } from "node:crypto";
import {
  SettingsValidationError,
  type StatusResponse,
} from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";
import { getGlobalSettings, updateGlobalSettings } from "../db/settings";

export interface ApiContext {
  prisma: PrismaClient;
  url: string;
  token: string;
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
    tick: { lastAt: null, lastError: null },
    runner: { ok: false, providers: [] },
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

export function createFetchHandler(ctx: ApiContext): (request: Request) => Promise<Response> {
  return async (request) => {
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/health") {
      return jsonResponse(200, { ok: true });
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      if (!isAuthorized(request, ctx.token)) {
        return errorResponse(401, "unauthorized", "Unauthorized", { "www-authenticate": "Bearer" });
      }

      try {
        if (request.method === "GET" && pathname === "/api/status") {
          return jsonResponse(200, await buildStatus(ctx));
        }

        if (request.method === "GET" && pathname === "/api/settings") {
          return jsonResponse(200, await getGlobalSettings(ctx.prisma));
        }

        if (request.method === "PATCH" && pathname === "/api/settings") {
          let body: unknown;
          try {
            body = await request.json();
          } catch {
            return errorResponse(400, "validation_error", "Invalid JSON body");
          }
          try {
            return jsonResponse(200, await updateGlobalSettings(ctx.prisma, body));
          } catch (error) {
            if (error instanceof SettingsValidationError) {
              return errorResponse(400, "validation_error", error.message);
            }
            throw error;
          }
        }

        if (pathname === "/api/status" || pathname === "/api/settings") {
          return errorResponse(405, "method_not_allowed", "Method not allowed");
        }

        return errorResponse(404, "not_found", "Not found");
      } catch (error) {
        console.error(`API error: ${error instanceof Error ? error.message : String(error)}`);
        return errorResponse(500, "internal_error", "Internal server error");
      }
    }

    return errorResponse(404, "not_found", "Not found");
  };
}
