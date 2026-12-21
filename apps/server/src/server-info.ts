import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { parseServerFile, type ServerFile } from "@crispy-factory/contracts";

export async function isServerHealthy(url: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function readServerFile(path: string): ServerFile | null {
  try {
    return parseServerFile(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

export function writeServerFile(path: string, info: ServerFile): void {
  writeFileSync(path, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best effort on platforms without POSIX permissions.
  }
}

export function removeServerFileIfOwned(path: string, own: ServerFile): void {
  const current = readServerFile(path);
  if (!current || current.url !== own.url || current.token !== own.token) return;
  try {
    unlinkSync(path);
  } catch {
    // Already removed or inaccessible.
  }
}
