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

export function databaseUrl(dbPath: string): string {
  const normalized = dbPath.replace(/\\/g, "/");
  return `file:${normalized}?connection_limit=1`;
}
