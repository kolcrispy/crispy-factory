import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const repoRoot = resolve(dirname(cliEntry), "../../..");

async function runCli(args: string[], timeoutMs = 20_000) {
  const home = mkdtempSync(join(tmpdir(), "crispy-cli-"));
  try {
    const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
      cwd: repoRoot,
      env: { ...process.env, CRISPY_HOME: home, CRISPY_RELEASE_BASE_URL: "off", CRISPY_SKIP_AUTOSTART: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Integration test watchdog for a spawned CLI process.
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Process already exited.
      }
    }, timeoutMs);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { stdout, stderr, exitCode };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("offline help", () => {
  const helpCases: Array<{ args: string[]; usage: string }> = [
    { args: ["--help"], usage: "Usage: crispy" },
    { args: ["help"], usage: "Usage: crispy" },
    { args: ["version", "--help"], usage: "Usage: crispy version" },
    { args: ["help", "version"], usage: "Usage: crispy version" },
    { args: ["start", "--help"], usage: "Usage: crispy start" },
    { args: ["help", "start"], usage: "Usage: crispy start" },
    { args: ["stop", "--help"], usage: "Usage: crispy stop" },
    { args: ["help", "stop"], usage: "Usage: crispy stop" },
    { args: ["autostart", "--help"], usage: "Usage: crispy autostart" },
    { args: ["help", "autostart"], usage: "Usage: crispy autostart" },
    { args: ["autostart", "enable", "--help"], usage: "Usage: crispy autostart enable" },
    { args: ["help", "autostart", "enable"], usage: "Usage: crispy autostart enable" },
    { args: ["autostart", "disable", "--help"], usage: "Usage: crispy autostart disable" },
    { args: ["help", "autostart", "disable"], usage: "Usage: crispy autostart disable" },
    { args: ["autostart", "status", "--help"], usage: "Usage: crispy autostart status" },
    { args: ["help", "autostart", "status"], usage: "Usage: crispy autostart status" },
    { args: ["serve", "--help"], usage: "Usage: crispy serve" },
    { args: ["help", "serve"], usage: "Usage: crispy serve" },
    { args: ["status", "--help"], usage: "Usage: crispy status" },
    { args: ["help", "status"], usage: "Usage: crispy status" },
    { args: ["models", "--help"], usage: "Usage: crispy models" },
    { args: ["help", "models"], usage: "Usage: crispy models" },
    { args: ["doctor", "--help"], usage: "Usage: crispy doctor" },
    { args: ["help", "doctor"], usage: "Usage: crispy doctor" },
    { args: ["settings", "--help"], usage: "Usage: crispy settings" },
    { args: ["help", "settings"], usage: "Usage: crispy settings" },
    { args: ["settings", "get", "--help"], usage: "Usage: crispy settings get" },
    { args: ["help", "settings", "get"], usage: "Usage: crispy settings get" },
    { args: ["settings", "set", "--help"], usage: "Usage: crispy settings set" },
    { args: ["help", "settings", "set"], usage: "Usage: crispy settings set" },
    { args: ["settings", "unset", "--help"], usage: "Usage: crispy settings unset" },
    { args: ["help", "settings", "unset"], usage: "Usage: crispy settings unset" },
    { args: ["project", "--help"], usage: "Usage: crispy project" },
    { args: ["help", "project"], usage: "Usage: crispy project" },
    { args: ["project", "add", "--help"], usage: "Usage: crispy project add" },
    { args: ["help", "project", "add"], usage: "Usage: crispy project add" },
    { args: ["project", "list", "--help"], usage: "Usage: crispy project list" },
    { args: ["project", "show", "--help"], usage: "Usage: crispy project show" },
    { args: ["project", "set", "--help"], usage: "Usage: crispy project set" },
    { args: ["project", "unset", "--help"], usage: "Usage: crispy project unset" },
    { args: ["project", "remove", "--help"], usage: "Usage: crispy project remove" },
    { args: ["item", "--help"], usage: "Usage: crispy item" },
    { args: ["help", "item"], usage: "Usage: crispy item" },
    { args: ["item", "add", "--help"], usage: "Usage: crispy item add" },
    { args: ["help", "item", "add"], usage: "Usage: crispy item add" },
    { args: ["item", "list", "--help"], usage: "Usage: crispy item list" },
    { args: ["item", "show", "--help"], usage: "Usage: crispy item show" },
    { args: ["item", "logs", "--help"], usage: "Usage: crispy item logs" },
    { args: ["help", "item", "logs"], usage: "Usage: crispy item logs" },
    { args: ["session", "--help"], usage: "Usage: crispy session" },
    { args: ["help", "session"], usage: "Usage: crispy session" },
    { args: ["session", "logs", "--help"], usage: "Usage: crispy session logs" },
    { args: ["help", "session", "logs"], usage: "Usage: crispy session logs" },
    { args: ["item", "wait", "--help"], usage: "Usage: crispy item wait" },
    { args: ["help", "item", "wait"], usage: "Usage: crispy item wait" },
    { args: ["item", "retry", "--help"], usage: "Usage: crispy item retry" },
    { args: ["help", "item", "retry"], usage: "Usage: crispy item retry" },
    { args: ["item", "revise", "--help"], usage: "Usage: crispy item revise" },
    { args: ["help", "item", "revise"], usage: "Usage: crispy item revise" },
    { args: ["item", "cancel", "--help"], usage: "Usage: crispy item cancel" },
    { args: ["help", "item", "cancel"], usage: "Usage: crispy item cancel" },
    { args: ["item", "cleanup", "--help"], usage: "Usage: crispy item cleanup" },
    { args: ["help", "item", "cleanup"], usage: "Usage: crispy item cleanup" },
    { args: ["tick", "--help"], usage: "Usage: crispy tick" },
    { args: ["help", "tick"], usage: "Usage: crispy tick" },
    { args: ["update", "--help"], usage: "Usage: crispy update" },
    { args: ["help", "update"], usage: "Usage: crispy update" },
    { args: ["uninstall", "--help"], usage: "Usage: crispy uninstall" },
    { args: ["help", "uninstall"], usage: "Usage: crispy uninstall" },
    { args: ["help", "--help"], usage: "Usage: crispy help" },
  ];

  for (const helpCase of helpCases) {
    test(`crispy ${helpCase.args.join(" ")}`, async () => {
      const result = await runCli(helpCase.args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(helpCase.usage);
      expect(result.stdout).toContain("Examples:");
      expect(result.stdout).toContain("Exit codes:");
      expect(result.stderr).toBe("");
    });
  }

  test("root help lists every command and documents global exit codes", async () => {
    const result = await runCli(["--help"]);
    for (const command of ["version", "start", "stop", "autostart", "serve", "status", "models", "doctor", "settings", "project", "item", "session", "tick", "update", "uninstall", "help"]) {
      expect(result.stdout).toContain(command);
    }
    expect(result.stdout).toContain("server unreachable");
  });

  test("no arguments prints root help and exits 2", async () => {
    const result = await runCli([]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("Usage: crispy");
    expect(result.stdout).toContain("Commands:");
  });

  test("unknown help topic exits 2 and lists available commands", async () => {
    const result = await runCli(["help", "nope"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("nope");
    expect(result.stderr).toContain("settings");
    expect(result.stderr).toContain("serve");
  });

  test("unknown command exits 2", async () => {
    const result = await runCli(["nope"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("unknown command");
  });
});

describe("offline version", () => {
  test("--version, -v, version and version --json report package.json version and runtime", async () => {
    const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      name: string;
      version: string;
    };

    const jsonResult = await runCli(["version", "--json"]);
    expect(jsonResult.exitCode).toBe(0);
    const parsed = JSON.parse(jsonResult.stdout) as { name: string; version: string; runtime: string };
    expect(parsed).toEqual({
      name: rootPackage.name,
      version: rootPackage.version,
      runtime: `bun ${Bun.version}`,
    });

    for (const args of [["version"], ["--version"], ["-v"]]) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(rootPackage.name);
      expect(result.stdout).toContain(rootPackage.version);
      expect(result.stdout).toContain(`bun ${Bun.version}`);
      expect(result.stderr).toBe("");
    }
  });
});

describe("offline usage errors", () => {
  test("start and serve reject invalid ports with exit 2", async () => {
    for (const cmd of ["start", "serve"]) {
      for (const port of ["abc", "0", "70000"]) {
        const result = await runCli([cmd, "--port", port]);
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("Port must be an integer between 1 and 65535.");
      }
    }
  });

  test("autostart without a subcommand prints help and exits 2, enable rejects invalid ports", async () => {
    const parent = await runCli(["autostart"]);
    expect(parent.exitCode).toBe(2);
    expect(parent.stdout).toContain("Usage: crispy autostart");

    for (const port of ["abc", "0", "70000"]) {
      const result = await runCli(["autostart", "enable", "--port", port]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Port must be an integer between 1 and 65535.");
    }
  });

  test("stop is idempotent when no server is running", async () => {
    const text = await runCli(["stop"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout.trim()).toBe("Server is not running.");
    expect(text.stderr).toBe("");

    const json = await runCli(["stop", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, wasRunning: false, stopped: false, url: null });
  });

  test("settings without a subcommand prints help and exits 2", async () => {
    const result = await runCli(["settings"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("Usage: crispy settings");
  });

  test("project, item, and session parent commands print help and exit 2", async () => {
    for (const [args, usage] of [
      [["project"], "Usage: crispy project"],
      [["item"], "Usage: crispy item"],
      [["session"], "Usage: crispy session"],
    ] as const) {
      const result = await runCli([...args]);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toContain(usage);
    }
  });

  test("project add requires exactly one of --github or --local", async () => {
    const none = await runCli(["project", "add"]);
    expect(none.exitCode).toBe(2);
    expect(none.stderr).toContain("exactly one");

    const both = await runCli(["project", "add", "--github", "a/b", "--local", "/tmp/x"]);
    expect(both.exitCode).toBe(2);
    expect(both.stderr).toContain("exactly one");
  });

  test("item add requires --project and --title", async () => {
    const result = await runCli(["item", "add"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--project");
  });

  test("item wait rejects invalid --timeout before contacting the server", async () => {
    for (const value of ["0", "abc", "-5"]) {
      const result = await runCli(["item", "wait", "some-id", "--timeout", value]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Timeout must be a positive integer");
    }
  });

  test("models rejects unknown --provider before contacting the server", async () => {
    const result = await runCli(["models", "--provider", "bogus"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Unknown provider");
    expect(result.stdout).toBe("");
  });

  test("settings set rejects malformed assignments before contacting the server", async () => {
    const malformed = await runCli(["settings", "set", "autoMerge"]);
    expect(malformed.exitCode).toBe(2);
    expect(malformed.stderr).toContain("expected key=value");
    expect(malformed.stdout).toBe("");

    const badJson = await runCli(["settings", "set", "protectedPaths=[broken"]);
    expect(badJson.exitCode).toBe(2);
    expect(badJson.stderr).toContain("Invalid JSON value");
    expect(badJson.stdout).toBe("");
  });

  test("server-backed commands exit 3 with the exact message when no server is running", async () => {
    const cases = [
      ["status"],
      ["status", "--json"],
      ["models"],
      ["models", "--json"],
      ["models", "--provider", "antigravity"],
      ["settings", "get"],
      ["settings", "get", "--json"],
      ["settings", "set", "autoMerge=true"],
      ["settings", "unset", "autoMerge"],
      ["project", "list"],
      ["item", "list"],
      ["item", "wait", "some-id"],
      ["item", "retry", "some-id"],
      ["item", "retry", "some-id", "--feedback", "try again"],
      ["item", "revise", "some-id", "--feedback", "add tests"],
      ["item", "cancel", "some-id"],
      ["item", "cleanup", "some-id"],
      ["tick"],
    ];
    for (const args of cases) {
      const result = await runCli(args);
      expect(result.exitCode).toBe(3);
      expect(result.stderr.trim()).toBe("Server is not running. Start it with `crispy start`.");
      expect(result.stdout).toBe("");
    }
  });
});

describe("doctor", () => {
  test("doctor --json runs local checks without a server and emits valid JSON stdout", async () => {
    const result = await runCli(["doctor", "--json"], 30_000);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; detail: string; hint?: string }>;
    };
    const names = payload.checks.map((check) => check.name);
    expect(names).toEqual([
      "bun",
      "git",
      "git user.name",
      "git user.email",
      "gh auth",
      "provider antigravity",
      "provider omp",
      "db",
      "server",
      "runner",
      "autostart",
      "update",
    ]);
    expect(typeof payload.ok).toBe("boolean");
    const bunCheck = payload.checks.find((check) => check.name === "bun");
    expect(bunCheck?.ok).toBe(true);
    expect(bunCheck?.detail).toContain(`bun ${Bun.version}`);
    const serverCheck = payload.checks.find((check) => check.name === "server");
    expect(serverCheck?.ok).toBe(false);
    expect(serverCheck?.hint).toContain("crispy start");
    const agy = payload.checks.find((check) => check.name === "provider antigravity");
    expect(agy?.hint).toContain("agy");
    const omp = payload.checks.find((check) => check.name === "provider omp");
    expect(omp?.hint).toContain("/login");
  });

  test("doctor prints a human-readable report and exits 0", async () => {
    const result = await runCli(["doctor"], 30_000);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("[ok] bun:");
    expect(result.stdout).toContain("provider antigravity");
    expect(result.stdout).toContain("hint:");
    expect(result.stderr).toBe("");
  });
});

function makeFakeItem(id: string, stage: string) {
  const now = "2026-12-22T00:00:00.000Z";
  return {
    id,
    projectId: "proj-1",
    projectSlug: "demo",
    title: "Test item",
    body: "Body",
    type: "feature",
    stage,
    source: "cli",
    issueNumber: null,
    issueUrl: null,
    issueAuthor: null,
    issueTriggerLabels: [],
    issueLabelCleanupStatus: null,
    prAuthor: null,
    prTriggerLabels: [],
    prLabelCleanupStatus: null,
    prReviewPostedHeadSha: null,
    classificationJson: null,
    settingsJson: "{}",
    branchName: null,
    headSha: null,
    prNumber: null,
    prUrl: null,
    prHeadSha: null,
    prHeadObservedAt: null,
    baseBranch: "main",
    specText: null,
    acceptanceJson: "[]",
    reproductionJson: null,
    builderSummary: null,
    builderFeedback: null,
    reviewJson: null,
    checksJson: "[]",
    revisionRounds: 0,
    mergeFailures: 0,
    autoSyncCount: 0,
    attempts: 0,
    nudges: 0,
    resumeAction: null,
    reasonCode: stage === "blocked" ? "builder_blocked" : null,
    reason: stage === "blocked" ? "Need input" : null,
    note: null,
    mergeSha: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    mergedAt: null,
    finishedAt: null,
    settings: {},
    classification: null,
    acceptance: [],
    reproduction: null,
    review: null,
    checks: [],
    sessions: [],
  };
}

describe("item wait", () => {
  test("polls to ready (exit 0), reports blocked (exit 1), and enforces --timeout (exit 1)", async () => {
    const home = mkdtempSync(join(tmpdir(), "crispy-wait-"));
    let readyPolls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/items/item-ready") {
          readyPolls += 1;
          return Response.json(makeFakeItem("item-ready", readyPolls >= 2 ? "ready" : "building"));
        }
        if (path === "/api/items/item-blocked") {
          return Response.json(makeFakeItem("item-blocked", "blocked"));
        }
        if (path === "/api/items/item-slow") {
          return Response.json(makeFakeItem("item-slow", "building"));
        }
        return new Response("not found", { status: 404 });
      },
    });
    writeFileSync(join(home, "server.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, token: "t".repeat(64) }));

    const runWithHome = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
        cwd: repoRoot,
        env: { ...process.env, CRISPY_HOME: home, CRISPY_RELEASE_BASE_URL: "off", CRISPY_SKIP_AUTOSTART: "1" },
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
      return { stdout, stderr, exitCode };
    };

    try {
      const ready = await runWithHome(["item", "wait", "item-ready", "--json"]);
      expect(ready.exitCode).toBe(0);
      expect(JSON.parse(ready.stdout).stage).toBe("ready");
      expect(readyPolls).toBeGreaterThanOrEqual(2);

      const blocked = await runWithHome(["item", "wait", "item-blocked", "--json"]);
      expect(blocked.exitCode).toBe(1);
      expect(JSON.parse(blocked.stdout).stage).toBe("blocked");

      const timedOut = await runWithHome(["item", "wait", "item-slow", "--timeout", "1"]);
      expect(timedOut.exitCode).toBe(1);
      expect(timedOut.stderr).toContain("Timed out after 1s");
      expect(timedOut.stderr).toContain("building");
    } finally {
      await server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("item retry and revise CLI", () => {
  test("sends optional feedback, supports files and stdin, and validates flags before requests", async () => {
    const home = mkdtempSync(join(tmpdir(), "crispy-feedback-"));
    const requests: Array<{ path: string; body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const text = await req.text();
        requests.push({ path, body: text.length > 0 ? JSON.parse(text) : null });
        return Response.json(
          makeFakeItem("item-1", path.endsWith("/revise") ? "building" : "backlog"),
        );
      },
    });
    writeFileSync(
      join(home, "server.json"),
      JSON.stringify({ url: `http://127.0.0.1:${server.port}`, token: "t".repeat(64) }),
    );
    const feedbackFile = join(home, "feedback.txt");
    writeFileSync(feedbackFile, "from file\n");
    const run = async (args: string[], input?: string) => {
      const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
        cwd: repoRoot,
        env: { ...process.env, CRISPY_HOME: home, CRISPY_RELEASE_BASE_URL: "off", CRISPY_SKIP_AUTOSTART: "1" },
        stdin: input !== undefined ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      if (input !== undefined && proc.stdin) {
        proc.stdin.write(input);
        await proc.stdin.end();
      }
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    try {
      const noFeedback = await run(["item", "retry", "item-1", "--json"]);
      expect(noFeedback.exitCode).toBe(0);
      expect(requests.at(-1)).toEqual({ path: "/api/items/item-1/retry", body: null });

      const inline = await run(["item", "retry", "item-1", "--feedback", "try v2", "--json"]);
      expect(inline.exitCode).toBe(0);
      expect(requests.at(-1)).toEqual({ path: "/api/items/item-1/retry", body: { feedback: "try v2" } });

      const fileResult = await run(["item", "retry", "item-1", "--feedback-file", feedbackFile]);
      expect(fileResult.exitCode).toBe(0);
      expect(requests.at(-1)?.body).toEqual({ feedback: "from file\n" });

      const stdinResult = await run(["item", "retry", "item-1", "--feedback-file", "-"], "from stdin");
      expect(stdinResult.exitCode).toBe(0);
      expect(requests.at(-1)?.body).toEqual({ feedback: "from stdin" });

      const before = requests.length;
      for (const args of [
        ["item", "retry", "item-1", "--feedback", "a", "--feedback-file", feedbackFile],
        ["item", "revise", "item-1"],
        ["item", "revise", "item-1", "--feedback", "a", "--feedback-file", feedbackFile],
      ]) {
        const result = await run(args);
        expect(result.exitCode).toBe(2);
      }
      expect(requests).toHaveLength(before);

      const reviseInline = await run(["item", "revise", "item-1", "--feedback", "add tests", "--json"]);
      expect(reviseInline.exitCode).toBe(0);
      expect(requests.at(-1)).toEqual({
        path: "/api/items/item-1/revise",
        body: { feedback: "add tests" },
      });

      const reviseFile = await run(["item", "revise", "item-1", "--feedback-file", feedbackFile, "--json"]);
      expect(reviseFile.exitCode).toBe(0);
      expect(requests.at(-1)).toEqual({
        path: "/api/items/item-1/revise",
        body: { feedback: "from file\n" },
      });

      const reviseStdin = await run(["item", "revise", "item-1", "--feedback-file", "-"], "stdin feedback");
      expect(reviseStdin.exitCode).toBe(0);
      expect(reviseStdin.stdout).toContain("Revised item item-1");
      expect(requests.at(-1)).toEqual({
        path: "/api/items/item-1/revise",
        body: { feedback: "stdin feedback" },
      });
    } finally {
      await server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
