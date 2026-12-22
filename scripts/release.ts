import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const PACKAGE_PATHS = [
  "package.json",
  "apps/cli/package.json",
  "apps/runner/package.json",
  "apps/server/package.json",
  "packages/contracts/package.json",
  "packages/providers/package.json",
] as const;

const SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

function run(argv: string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(argv, {
    cwd: process.cwd(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const args = process.argv.slice(2);
let rawVersion: string | undefined;
let push = false;
let skipTests = false;
let dryRun = false;

for (const arg of args) {
  if (arg === "--push") push = true;
  else if (arg === "--skip-tests") skipTests = true;
  else if (arg === "--dry-run") dryRun = true;
  else if (arg.startsWith("-")) fail(`Unknown flag: ${arg}`, 2);
  else if (!rawVersion) rawVersion = arg;
  else fail(`Unexpected argument: ${arg}`, 2);
}

if (!rawVersion) {
  fail("Usage: bun run release <x.y.z> [--push] [--skip-tests] [--dry-run]", 2);
}

const match = SEMVER_RE.exec(rawVersion.trim());
if (!match) {
  fail(`Invalid semver version: ${rawVersion} (expected X.Y.Z or vX.Y.Z)`, 2);
}
const version = match[1]!;
const tag = `v${version}`;

if (dryRun) {
  console.log(`Would release ${tag}`);
  console.log("Would update:");
  for (const relPath of PACKAGE_PATHS) console.log(`  - ${relPath}`);
  console.log(skipTests ? "Would skip typecheck/tests" : "Would run bun run typecheck and bun test");
  console.log(`Would commit "release: ${tag}" and create annotated tag ${tag}`);
  if (push) console.log(`Would push HEAD and ${tag} to origin`);
  process.exit(0);
}

const status = run(["git", "status", "--porcelain"]);
if (status.exitCode !== 0) fail(`git status failed: ${status.stderr.trim()}`);
if (status.stdout.trim().length > 0) {
  fail("Working tree is not clean. Commit or stash changes before releasing.");
}

const existingTag = run(["git", "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]);
if (existingTag.exitCode === 0) {
  fail(`Tag ${tag} already exists.`);
}

for (const relPath of PACKAGE_PATHS) {
  const fullPath = resolve(process.cwd(), relPath);
  const pkg = JSON.parse(readFileSync(fullPath, "utf8")) as Record<string, unknown>;
  pkg.version = version;
  writeFileSync(fullPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
}

const lockRes = run([process.execPath, "install", "--lockfile-only"]);
if (lockRes.exitCode !== 0) {
  fail(`bun install --lockfile-only failed (exit ${lockRes.exitCode}):\n${(lockRes.stderr || lockRes.stdout).trim()}`);
}

if (!skipTests) {
  for (const cmd of [
    [process.execPath, "install", "--frozen-lockfile"],
    [process.execPath, "run", "typecheck"],
    [process.execPath, "test"],
  ]) {
    const res = run(cmd);
    if (res.exitCode !== 0) {
      fail(`${cmd.join(" ")} failed (exit ${res.exitCode}):\n${(res.stderr || res.stdout).trim()}`);
    }
  }
}

const addRes = run(["git", "add", ...PACKAGE_PATHS, "bun.lock"]);
if (addRes.exitCode !== 0) fail(`git add failed: ${(addRes.stderr || addRes.stdout).trim()}`);

const stagedDiff = run(["git", "diff", "--cached", "--quiet"]);
if (stagedDiff.exitCode !== 0) {
  const commitRes = run(["git", "commit", "-m", `release: ${tag}`]);
  if (commitRes.exitCode !== 0) fail(`git commit failed: ${(commitRes.stderr || commitRes.stdout).trim()}`);
}

const tagRes = run(["git", "tag", "-a", tag, "-m", tag]);
if (tagRes.exitCode !== 0) fail(`git tag failed: ${(tagRes.stderr || tagRes.stdout).trim()}`);

if (push) {
  for (const cmd of [
    ["git", "push", "origin", "HEAD"],
    ["git", "push", "origin", tag],
  ]) {
    const res = run(cmd);
    if (res.exitCode !== 0) fail(`${cmd.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  console.log(`Released and pushed ${tag}`);
} else {
  console.log(`Prepared release ${tag}. Push with:`);
  console.log(`  git push origin HEAD && git push origin ${tag}`);
}
