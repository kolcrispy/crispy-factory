import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseServerFile, type ServerFile } from "@crispy-factory/contracts";

export const CLI_ENTRY = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
export const REPO_ROOT = resolve(dirname(CLI_ENTRY), "../../..");

export interface ServerProcess {
  exitCode: number | null;
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  stdin: {
    write(data: string): number | Promise<number>;
    flush(): number | Promise<number>;
  };
  kill(): void;
}

export function spawnServe(
  home: string,
  port: number,
  extraEnv: Record<string, string | undefined> = {},
): ServerProcess {
  return Bun.spawn([process.execPath, CLI_ENTRY, "serve", "--port", String(port)], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CRISPY_HOME: home,
      CRISPY_ANTIGRAVITY_BIN: join(home, "missing-agy"),
      CRISPY_OMP_BIN: join(home, "missing-omp"),
      ...extraEnv,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

export async function getFreePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = server.port;
  await server.stop(true);
  if (port === undefined) throw new Error("Failed to allocate a free port");
  return port;
}

export async function waitForServerFile(
  path: string,
  proc: ServerProcess,
  expectedUrl: string,
  timeoutMs = 30_000,
): Promise<ServerFile> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const info = parseServerFile(JSON.parse(readFileSync(path, "utf8")));
        if (info.url === expectedUrl) return info;
      } catch {
        // File is still being written.
      }
    }
    if (proc.exitCode !== null) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`Server exited early (${proc.exitCode}): ${stderr}`);
    }
    // Integration tests poll a child process; deterministic timers cannot observe a separate OS process.
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for server.json");
}

export async function shutdownServer(proc: ServerProcess, timeoutMs = 10_000): Promise<number> {
  if (proc.exitCode !== null) return proc.exitCode;
  try {
    proc.stdin.write("shutdown\n");
    await proc.stdin.flush();
  } catch {
    // Stdin may already be closed.
  }
  const timeout = Promise.withResolvers<number>();
  // Integration test races a child process exit against a real watchdog delay.
  const timer = setTimeout(() => timeout.resolve(-1), timeoutMs);
  const exitCode = await Promise.race([proc.exited, timeout.promise]);
  clearTimeout(timer);
  if (exitCode === -1) {
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }
  return exitCode;
}

export async function cleanupPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch {
      // Windows can hold SQLite or git handles briefly after child processes exit.
      await Bun.sleep(100);
    }
  }
}

export async function runCli(
  home: string,
  args: string[],
  options: { env?: Record<string, string | undefined>; input?: string } = {},
) {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, CRISPY_HOME: home, ...options.env },
    stdin: options.input !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (options.input !== undefined && proc.stdin) {
    proc.stdin.write(options.input);
    await proc.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

export function writeFakeGh(directory: string): string {
  const path = join(directory, "fake-gh.ts");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n");
const failFile = process.env.FAKE_GH_FAIL_MODE_FILE;
const failMode = failFile && existsSync(failFile) ? readFileSync(failFile, "utf8").trim() : "";

const fakeLogin = process.env.FAKE_GH_LOGIN?.trim() || "fake-user";

if (args[0] === "auth" && args[1] === "status") {
  if (failMode === "auth") {
    process.stderr.write("You are not logged into any GitHub hosts. To log in, run: gh auth login\\n");
    process.exit(1);
  }
  process.stdout.write("Logged in to github.com account " + fakeLogin + " (keyring)\\n");
  process.exit(0);
}

if (args[0] === "api" && args[1] === "user") {
  if (failMode === "api-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ login: fakeLogin }) + "\\n");
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "view") {
  if (failMode === "view-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  const repo = args[2];
  if (!repo || !repo.includes("/")) {
    process.stderr.write("not found\\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      nameWithOwner: repo,
      defaultBranchRef: { name: process.env.FAKE_GH_DEFAULT_BRANCH ?? "main" },
      url: "https://github.com/" + repo,
    }),
  );
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "clone") {
  const dest = args[3];
  if (!dest) {
    process.stderr.write("missing destination\\n");
    process.exit(1);
  }
  if (existsSync(dest)) {
  process.stderr.write("destination already exists\\n");
  process.exit(1);
}
mkdirSync(dest, { recursive: true });
writeFileSync(join(dest, ".clone-marker"), args[2] ?? "");
process.exit(0);
}

function flag(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? "" : "";
}
function statePath() {
  return process.env.FAKE_GH_PR_STATE_FILE ?? "";
}
function readState() {
  const file = statePath();
  if (!file || !existsSync(file)) return { nextNumber: 1, prs: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return { nextNumber: parsed.nextNumber ?? 1, prs: Array.isArray(parsed.prs) ? parsed.prs : [] };
  } catch {
    return { nextNumber: 1, prs: [] };
  }
}
function writeState(state) {
  const file = statePath();
  if (file) writeFileSync(file, JSON.stringify(state, null, 2));
}
function flagValues(args, name) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) values.push(args[i + 1]);
  }
  return values;
}
function attachmentsAvailable(args) {
  for (const attachment of flagValues(args, "--attach")) {
    if (!existsSync(resolve(process.cwd(), attachment))) return false;
  }
  return true;
}
function readBodyFile(args) {
  const bodyFile = flag(args, "--body-file");
  if (!bodyFile || !existsSync(bodyFile)) return "";
  return readFileSync(bodyFile, "utf8");
}
function recordBody(args) {
  if (!process.env.FAKE_GH_BODY_LOG) return;
  appendFileSync(
    process.env.FAKE_GH_BODY_LOG,
    JSON.stringify({ args, body: readBodyFile(args), cwd: process.cwd() }) + "\\n",
  );
}
function failPrAuth() {
  process.stderr.write("To get started with GitHub CLI, please run: gh auth login\\n");
  process.exit(1);
}
function ciFixture() {
  const file = process.env.FAKE_GH_CI_FILE ?? "";
  if (!file || !existsSync(file)) return { runs: [], checkRuns: [], annotations: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return {
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
      checkRuns: Array.isArray(parsed.checkRuns) ? parsed.checkRuns : [],
      annotations: parsed.annotations && typeof parsed.annotations === "object" ? parsed.annotations : {},
    };
  } catch {
    return { runs: [], checkRuns: [], annotations: {} };
  }
}
function ciFail(kind) {
  if (failMode === "ci-fail" || failMode === "ci-" + kind + "-fail") {
    process.stderr.write("HTTP 403: Resource not accessible by integration\\n");
    process.exit(1);
  }
  if (failMode === "ci-invalid-json") {
    process.stdout.write("not-json\\n");
    process.exit(0);
  }
}
if (args[0] === "run" && args[1] === "list") {
  ciFail("run-list");
  const commit = flag(args, "--commit");
  const runs = ciFixture()
    .runs.filter((run) => !commit || !run.headSha || String(run.headSha) === commit)
    .map((run) => ({
      databaseId: run.databaseId,
      name: run.name ?? "",
      conclusion: run.conclusion ?? null,
      status: run.status ?? "",
      url: run.url ?? "",
    }));
  process.stdout.write(JSON.stringify(runs) + "\\n");
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  ciFail("run-view");
  const runId = Number(args[2]);
  const run = ciFixture().runs.find((entry) => Number(entry.databaseId) === runId);
  if (!run || run.expiredLog) {
    process.stderr.write("HTTP 404: log not found\\n");
    process.exit(1);
  }
  process.stdout.write(String(run.failedLog ?? "") + "\\n");
  process.exit(0);
}
const apiPath = args[0] === "api" ? args[1] ?? "" : "";
const apiParts = apiPath.split("/");
if (
  args[0] === "api" &&
  apiParts.length === 6 &&
  apiParts[0] === "repos" &&
  apiParts[3] === "commits" &&
  apiParts[5] === "check-runs"
) {
  ciFail("check-runs");
  const checkRuns = ciFixture().checkRuns.map((run) => ({
    id: run.id,
    name: run.name ?? "",
    status: run.status ?? "COMPLETED",
    conclusion: run.conclusion ?? null,
    details_url: run.details_url ?? run.detailsUrl ?? null,
    output: {
      title: run.output?.title ?? "",
      summary: run.output?.summary ?? "",
      text: run.output?.text ?? "",
    },
  }));
  process.stdout.write(JSON.stringify({ total_count: checkRuns.length, check_runs: checkRuns }) + "\\n");
  process.exit(0);
}
if (
  args[0] === "api" &&
  apiParts.length === 6 &&
  apiParts[0] === "repos" &&
  apiParts[3] === "check-runs" &&
  apiParts[5] === "annotations"
) {
  ciFail("annotations");
  const annotations = ciFixture().annotations[apiParts[4]];
  process.stdout.write(JSON.stringify(Array.isArray(annotations) ? annotations : []) + "\\n");
  process.exit(0);
}
if (
  args[0] === "api" &&
  apiParts.length === 6 &&
  apiParts[0] === "repos" &&
  apiParts[3] === "pulls" &&
  (apiParts[5] === "reviews" || apiParts[5] === "comments")
) {
  const kind = apiParts[5];
  if (
    (kind === "reviews" && failMode === "pr-reviews-api-fail") ||
    (kind === "comments" && failMode === "pr-comments-api-fail")
  ) {
    process.stderr.write("HTTP 500: Internal Server Error\\n");
    process.exit(1);
  }
  const number = Number(apiParts[4]);
  const pr = readState().prs.find((entry) => entry.number === number);
  if (!pr) {
    process.stderr.write("HTTP 404: Not Found\\n");
    process.exit(1);
  }
  const payload = kind === "reviews" ? pr.restReviews : pr.reviewComments;
  process.stdout.write(JSON.stringify(Array.isArray(payload) ? payload : []) + "\\n");
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "list") {
  if (failMode === "issue-auth" || failMode === "issue-list-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  if (failMode === "issue-list-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  if (failMode === "issue-list-invalid") {
    process.stdout.write("not-json\\n");
    process.exit(0);
  }
  if (failMode === "issue-list-notfound") {
    process.stderr.write("GraphQL: Could not resolve to a Repository\\n");
    process.exit(1);
  }
  const repo = flag(args, "--repo");
  const wantedState = flag(args, "--state");
  const issuesFile = process.env.FAKE_GH_ISSUES_FILE ?? "";
  let issues = [];
  if (issuesFile && existsSync(issuesFile)) {
    try {
      const parsed = JSON.parse(readFileSync(issuesFile, "utf8"));
      issues = Array.isArray(parsed) ? parsed : Array.isArray(parsed.issues) ? parsed.issues : [];
    } catch {
      issues = [];
    }
  }
  const filtered = issues.filter((issue) => {
    if (repo && issue.repo && String(issue.repo).toLowerCase() !== repo.toLowerCase()) return false;
    if (wantedState === "open" && String(issue.state ?? "OPEN").toUpperCase() !== "OPEN") return false;
    return true;
  });
  process.stdout.write(
    JSON.stringify(
      filtered.map((issue) => {
        const author = issue.author;
        const authorOut =
          typeof author === "string"
            ? { login: author }
            : author && typeof author === "object" && typeof author.login === "string"
              ? { login: author.login }
              : null;
        const labels = (Array.isArray(issue.labels) ? issue.labels : []).map((label) =>
          typeof label === "string" ? { name: label } : label,
        );
        return {
          number: issue.number,
          title: issue.title ?? "",
          body: issue.body ?? "",
          state: String(issue.state ?? "OPEN").toUpperCase(),
          url: issue.url ?? "https://github.com/" + (issue.repo ?? repo) + "/issues/" + issue.number,
          author: authorOut,
          labels,
        };
      }),
    ),
  );
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "edit") {
  if (failMode === "issue-edit-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  if (failMode === "issue-edit-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const repo = flag(args, "--repo");
  const removeLabel = flag(args, "--remove-label");
  const issuesFile = process.env.FAKE_GH_ISSUES_FILE ?? "";
  let issues = [];
  if (issuesFile && existsSync(issuesFile)) {
    try {
      const parsed = JSON.parse(readFileSync(issuesFile, "utf8"));
      issues = Array.isArray(parsed) ? parsed : Array.isArray(parsed.issues) ? parsed.issues : [];
    } catch {
      issues = [];
    }
  }
  const index = issues.findIndex(
    (entry) =>
      Number(entry.number) === number &&
      (!repo || !entry.repo || String(entry.repo).toLowerCase() === repo.toLowerCase()),
  );
  if (index < 0) {
    process.stderr.write("GraphQL: Could not resolve to an Issue with the number of " + number + ".\\n");
    process.exit(1);
  }
  const issue = issues[index];
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  const labelName = (label) => (typeof label === "string" ? label : label?.name ?? "");
  const labelIndex = labels.findIndex(
    (label) => labelName(label).toLowerCase() === removeLabel.toLowerCase(),
  );
  if (removeLabel && labelIndex < 0) {
    process.stderr.write("label '" + removeLabel + "' not found\\n");
    process.exit(1);
  }
  if (labelIndex >= 0) labels.splice(labelIndex, 1);
  issue.labels = labels;
  issues[index] = issue;
  if (issuesFile) writeFileSync(issuesFile, JSON.stringify(issues, null, 2));
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "view") {
  if (failMode === "issue-auth" || failMode === "issue-view-auth") {
    process.stderr.write("HTTP 401: Bad credentials\\n");
    process.exit(1);
  }
  if (failMode === "issue-view-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const repo = flag(args, "--repo");
  const issuesFile = process.env.FAKE_GH_ISSUES_FILE ?? "";
  let issues = [];
  if (issuesFile && existsSync(issuesFile)) {
    try {
      const parsed = JSON.parse(readFileSync(issuesFile, "utf8"));
      issues = Array.isArray(parsed) ? parsed : Array.isArray(parsed.issues) ? parsed.issues : [];
    } catch {
      issues = [];
    }
  }
  const issue = issues.find(
    (entry) =>
      Number(entry.number) === number &&
      (!repo || !entry.repo || String(entry.repo).toLowerCase() === repo.toLowerCase()),
  );
  if (!issue) {
    process.stderr.write("GraphQL: Could not resolve to an Issue with the number of " + number + ".\\n");
    process.exit(1);
  }
  const author = issue.author;
  const authorOut =
    typeof author === "string"
      ? { login: author }
      : author && typeof author === "object" && typeof author.login === "string"
        ? { login: author.login }
        : null;
  const labels = (Array.isArray(issue.labels) ? issue.labels : []).map((label) =>
    typeof label === "string" ? { name: label } : label,
  );
  process.stdout.write(
    JSON.stringify({
      number: issue.number,
      title: issue.title ?? "",
      body: issue.body ?? "",
      state: issue.state ?? "OPEN",
      url: issue.url ?? "https://github.com/" + (issue.repo ?? repo) + "/issues/" + issue.number,
      author: authorOut,
      labels,
    }),
  );
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  if (failMode === "pr-auth" || failMode === "pr-list-auth") failPrAuth();
  if (failMode === "pr-list-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  const head = flag(args, "--head");
  const wantedState = flag(args, "--state");
  const state = readState();
  const prs = state.prs.filter((pr) => {
    if (head && pr.head !== head) return false;
    if (wantedState === "open" && String(pr.state).toUpperCase() !== "OPEN") return false;
    return true;
  });
  process.stdout.write(
    JSON.stringify(
      prs.map((pr) => {
        const author = pr.author;
        const authorOut =
          typeof author === "string"
            ? { login: author }
            : author && typeof author === "object" && typeof author.login === "string"
              ? { login: author.login }
              : null;
        const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((label) =>
          typeof label === "string" ? { name: label } : label,
        );
        return {
          number: pr.number,
          title: pr.title ?? "",
          body: pr.body ?? "",
          state: pr.state,
          url: pr.url,
          author: authorOut,
          labels,
          isDraft: Boolean(pr.isDraft),
          isCrossRepository: Boolean(pr.isCrossRepository),
          headRefName: pr.head ?? "",
          headRefOid: pr.headRefOid ?? "",
          baseRefName: pr.base ?? "",
        };
      }),
    ),
  );
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "create") {
  if (failMode === "pr-auth") failPrAuth();
  if (failMode === "pr-create") {
    process.stderr.write("pull request create failed\\n");
    process.exit(1);
  }
  const attachments = flagValues(args, "--attach");
  if (!attachmentsAvailable(args)) {
    process.stderr.write("attachment file not found\\n");
    process.exit(1);
  }
  if (failMode === "pr-attach-fail" && attachments.length > 0) {
    process.stderr.write("failed to upload attachment: " + resolve(process.cwd(), attachments[0]) + "\\n");
    process.exit(1);
  }
  const repo = flag(args, "--repo");
  const head = flag(args, "--head");
  const base = flag(args, "--base");
  const title = flag(args, "--title");
  const body = readBodyFile(args);
  recordBody(args);
  if (failMode === "pr-create-once-fail") {
    const state = readState();
    const number = state.nextNumber++;
    state.prs.push({
      number,
      url: "https://github.com/" + repo + "/pull/" + number,
      state: "OPEN",
      head,
      base,
      title,
      body,
      headRefOid: "0".repeat(40),
    });
    writeState(state);
    process.stderr.write("network error after pull request create\\n");
    process.exit(1);
  }
  const state = readState();
  const number = state.nextNumber++;
  const url = "https://github.com/" + repo + "/pull/" + number;
  state.prs.push({
    number,
    url,
    state: "OPEN",
    head,
    base,
    title,
    body,
    headRefOid: "0".repeat(40),
  });
  writeState(state);
  process.stdout.write(url + "\\n");
  if (failMode === "pr-attach-partial" && attachments.length > 0) {
    process.stderr.write(
      "failed to upload attachment: " + resolve(process.cwd(), attachments[attachments.length - 1]) + "\\n",
    );
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "edit") {
  if (failMode === "pr-auth" || failMode === "pr-edit-auth") failPrAuth();
  if (failMode === "pr-edit-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  if (failMode === "pr-edit") {
    process.stderr.write("pull request edit failed\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const attachments = flagValues(args, "--attach");
  if (!attachmentsAvailable(args)) {
    process.stderr.write("attachment file not found\\n");
    process.exit(1);
  }
  if (failMode === "pr-attach-fail" && attachments.length > 0) {
    process.stderr.write("failed to upload attachment: " + resolve(process.cwd(), attachments[0]) + "\\n");
    process.exit(1);
  }
  const state = readState();
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) {
    process.stderr.write("pull request not found\\n");
    process.exit(1);
  }
  const removeLabel = flag(args, "--remove-label");
  if (removeLabel) {
    const labels = Array.isArray(pr.labels) ? pr.labels : [];
    const labelName = (label) => (typeof label === "string" ? label : label?.name ?? "");
    const labelIndex = labels.findIndex(
      (label) => labelName(label).toLowerCase() === removeLabel.toLowerCase(),
    );
    if (labelIndex < 0) {
      process.stderr.write("label '" + removeLabel + "' not found\\n");
      process.exit(1);
    }
    labels.splice(labelIndex, 1);
    pr.labels = labels;
  }
  const hasBodyFile = Boolean(flag(args, "--body-file"));
  if (hasBodyFile) {
    pr.body = readBodyFile(args);
    recordBody(args);
  }
  const nextTitle = flag(args, "--title");
  if (nextTitle) pr.title = nextTitle;
  writeState(state);
  if (failMode === "pr-attach-partial" && attachments.length > 0) {
    const repo = flag(args, "--repo");
    process.stdout.write("https://github.com/" + repo + "/pull/" + number + "\\n");
    process.stderr.write(
      "failed to upload attachment: " + resolve(process.cwd(), attachments[attachments.length - 1]) + "\\n",
    );
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "review") {
  if (failMode === "pr-auth" || failMode === "pr-review-auth") failPrAuth();
  if (failMode === "pr-review-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  if (failMode === "pr-review-failed") {
    process.stderr.write("review submission failed\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const state = readState();
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) {
    process.stderr.write("GraphQL: Could not resolve to a PullRequest\\n");
    process.exit(1);
  }
  const action = args.includes("--approve")
    ? "approve"
    : args.includes("--request-changes")
      ? "request_changes"
      : "comment";
  const authorName =
    typeof pr.author === "string"
      ? pr.author
      : pr.author && typeof pr.author === "object" && typeof pr.author.login === "string"
        ? pr.author.login
        : "";
  const currentLogin = process.env.FAKE_GH_LOGIN ?? "";
  if (
    action !== "comment" &&
    (failMode === "pr-review-self" ||
      (currentLogin && authorName && currentLogin.toLowerCase() === authorName.toLowerCase()))
  ) {
    process.stderr.write("Can not " + (action === "approve" ? "approve" : "request changes on") + " your own pull request\\n");
    process.exit(1);
  }
  const body = readBodyFile(args);
  recordBody(args);
  const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
  reviews.push({ action, body, headRefOid: pr.headRefOid ?? "" });
  pr.reviews = reviews;
  writeState(state);
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  if (failMode === "pr-auth" || failMode === "pr-view-auth") failPrAuth();
  if (failMode === "pr-view-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  if (failMode === "pr-view-notfound") {
    process.stderr.write("GraphQL: Could not resolve to a PullRequest\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const state = readState();
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) {
    process.stderr.write("GraphQL: Could not resolve to a PullRequest\\n");
    process.exit(1);
  }
  const author = pr.author;
  const authorOut =
    typeof author === "string"
      ? { login: author }
      : author && typeof author === "object" && typeof author.login === "string"
        ? { login: author.login }
        : null;
  const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((label) =>
    typeof label === "string" ? { name: label } : label,
  );
  process.stdout.write(
    JSON.stringify({
      number: pr.number,
      url: pr.url,
      state: pr.state,
      headRefName: pr.head ?? "",
      headRefOid: pr.headRefOid ?? "",
      baseRefName: pr.base ?? "",
      mergeable: pr.mergeable ?? "MERGEABLE",
      mergeStateStatus: pr.mergeStateStatus ?? "CLEAN",
      statusCheckRollup: pr.statusCheckRollup ?? [],
      files: pr.files ?? [],
      body: pr.body ?? "",
      title: pr.title ?? "",
      mergedAt: pr.mergedAt ?? null,
      mergeCommit: pr.mergeCommit ?? null,
      author: authorOut,
      labels,
      isDraft: Boolean(pr.isDraft),
      isCrossRepository: Boolean(pr.isCrossRepository),
      reviewDecision: pr.reviewDecision ?? null,
      reviews: Array.isArray(pr.reviews) ? pr.reviews : [],
    }),
  );
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "merge") {
  if (failMode === "merge-auth") failPrAuth();
  if (failMode === "merge-network") {
    process.stderr.write("dial tcp: i/o timeout\\n");
    process.exit(1);
  }
  if (failMode === "merge-transient") {
    process.stderr.write("Pull request is not mergeable\\n");
    process.exit(1);
  }
  if (failMode === "merge-rejected") {
    process.stderr.write("Branch protection rule rejected merge\\n");
    process.exit(1);
  }
  if (failMode === "merge-out-of-date") {
    process.stderr.write("GraphQL: Base branch was modified. Review and try the merge again.\\n");
    process.exit(1);
  }
  const number = Number(args[2]);
  const state = readState();
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) {
    process.stderr.write("GraphQL: Could not resolve to a PullRequest\\n");
    process.exit(1);
  }
  pr.state = "MERGED";
  pr.mergedAt = new Date().toISOString();
  pr.mergeCommit = { oid: "f".repeat(40) };
  writeState(state);
  process.exit(0);
}

process.stderr.write("unexpected gh args: " + args.join(" ") + "\\n");
process.exit(1);
`,
  );
  return path;
}

export function initGitRepo(path: string, remoteUrl: string | null, branch = "main"): void {
  mkdirSync(path, { recursive: true });
  const git = (args: string[], cwd = path) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    }
  };
  git(["init", "-b", branch, path], dirname(path));
  git(["config", "user.name", "Crispy Test"]);
  git(["config", "user.email", "crispy@example.com"]);
  writeFileSync(join(path, "README.md"), "# fixture\n");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  if (remoteUrl) git(["remote", "add", "origin", remoteUrl]);
}

export function makeTempBase(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
