import { readFileSync } from "node:fs";

export interface VersionInfo {
  name: string;
  version: string;
  runtime: string;
}

export function readVersionInfo(): VersionInfo {
  const packageJsonUrl = new URL("../../../package.json", import.meta.url);
  const parsed = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as { name?: unknown; version?: unknown };
  if (typeof parsed.name !== "string" || typeof parsed.version !== "string") {
    throw new Error("Root package.json is missing name or version");
  }
  return {
    name: parsed.name,
    version: parsed.version,
    runtime: `bun ${Bun.version}`,
  };
}
