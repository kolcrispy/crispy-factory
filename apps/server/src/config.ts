import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4317;

export interface ServerPaths {
  home: string;
  dbPath: string;
  serverFile: string;
}

export function resolvePaths(env: Record<string, string | undefined> = process.env): ServerPaths {
  const configured = env.CRISPY_HOME?.trim();
  const home = configured ? resolve(configured) : join(homedir(), ".crispy-factory");
  return {
    home,
    dbPath: join(home, "crispy.db"),
    serverFile: join(home, "server.json"),
  };
}

export function builderWorktreePath(home: string, projectSlug: string, itemId: string): string {
  return join(home, "worktrees", projectSlug, itemId, "builder");
}

export function reviewerWorktreePath(home: string, projectSlug: string, itemId: string, n: number): string {
  return join(home, "worktrees", projectSlug, itemId, `review-${n}`);
}

export function itemEvidenceDir(home: string, projectSlug: string, itemId: string): string {
  return join(home, "evidence", projectSlug, itemId);
}

export function readAppVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function databaseUrl(dbPath: string): string {
  const normalized = dbPath.replace(/\\/g, "/");
  return `file:${normalized}?connection_limit=1`;
}
