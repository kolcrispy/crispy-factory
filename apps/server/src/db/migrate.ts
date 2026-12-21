import { resolve } from "node:path";
import { databaseUrl } from "../config";

export async function runMigrations(dbPath: string): Promise<void> {
  const serverRoot = resolve(import.meta.dir, "../..");
  const schemaPath = resolve(serverRoot, "prisma/schema.prisma");
  const prismaCli = resolvePrismaCli(serverRoot);

  const proc = Bun.spawn([process.execPath, prismaCli, "migrate", "deploy", "--schema", schemaPath], {
    cwd: serverRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl(dbPath) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    const detail = (stderr || stdout).trim();
    throw new Error(`Failed to apply database migrations (exit ${exitCode})${detail ? `: ${detail}` : ""}`);
  }
}

function resolvePrismaCli(serverRoot: string): string {
  try {
    return Bun.resolveSync("prisma/build/index.js", serverRoot);
  } catch {
    throw new Error("Prisma CLI not found. Run `bun install` from the repository root.");
  }
}
