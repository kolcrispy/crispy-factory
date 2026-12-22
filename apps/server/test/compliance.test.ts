import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./test-helpers";

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8")) as Record<string, unknown>;
}

describe("repository compliance", () => {
  test("no zod dependency, no evidence artifacts, and array-based process spawning", () => {
    const manifests = [
      "package.json",
      "apps/cli/package.json",
      "apps/server/package.json",
      "apps/runner/package.json",
      "packages/contracts/package.json",
      "packages/providers/package.json",
    ];
    for (const manifest of manifests) {
      const parsed = readJson(manifest);
      for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        const deps = parsed[section] as Record<string, string> | undefined;
        expect(deps?.zod).toBeUndefined();
      }
    }
    const contracts = readJson("packages/contracts/package.json");
    expect(Object.keys((contracts.dependencies as Record<string, string>) ?? {})).toEqual(["valibot"]);

    const schema = readFileSync(join(REPO_ROOT, "apps/server/prisma/schema.prisma"), "utf8");
    expect(schema).not.toContain("evidenceJson");
    expect(existsSync(join(REPO_ROOT, "evidence"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "apps/server/evidence"))).toBe(false);

    const authorizationLogPattern = /console\.(?:log|error)\([^)]*Authorization/i;
    const sources = [
      "apps/server/src/index.ts",
      "apps/server/src/factory/tick.ts",
      "apps/server/src/factory/recovery.ts",
      "apps/server/src/operator/items.ts",
      "apps/server/src/sessions/service.ts",
      "apps/server/src/mcp/server.ts",
      "apps/runner/src/index.ts",
    ];
    for (const source of sources) {
      const text = readFileSync(join(REPO_ROOT, source), "utf8");
      expect(authorizationLogPattern.test(text)).toBe(false);
    }

    const spawnSources = [
      "apps/runner/src/git.ts",
      "apps/runner/src/index.ts",
      "apps/server/src/github/gh.ts",
      "apps/server/src/db/migrate.ts",
      "apps/server/src/runner/host.ts",
      "apps/cli/src/commands/serve.ts",
      "apps/cli/src/commands/start.ts",
      "apps/cli/src/commands/stop.ts",
      "apps/cli/src/autostart.ts",
    ];
    for (const source of spawnSources) {
      const text = readFileSync(join(REPO_ROOT, source), "utf8");
      expect(text).not.toContain("Bun.$");
      expect(text).not.toContain("shell:");
    }
  });

  test("README documents prerequisites, providers, and core CLI commands", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    for (const required of [
      "bun install",
      "git config",
      "user.name",
      "user.email",
      "gh auth login",
      "gh auth setup-git",
      "agy",
      "omp",
      "crispy start",
      "crispy stop",
      "crispy autostart",
      "crispy serve",
      "crispy project add",
      "crispy item add",
      "crispy settings set",
      "crispy item retry",
      "crispy item cancel",
      "crispy item cleanup",
      "CRISPY_HOME",
    ]) {
      expect(readme).toContain(required);
    }
  });
});
