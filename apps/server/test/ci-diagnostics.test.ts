import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CI_DIAGNOSTICS_MAX_CHARS,
  collectCiDiagnostics,
  formatCiDiagnostics,
} from "../src/factory/ci-diagnostics";
import { cleanupPath, makeTempBase, writeFakeGh } from "./test-helpers";

const SHA = "a".repeat(40);
const REPO = "acme/diag";
const HOME = "C:\\Users\\crispy\\home";

let base: string;
let ghLog: string;
let ghFailFile: string;
let ciFile: string;
const originalEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  if (!(key in originalEnv)) originalEnv[key] = process.env[key];
  process.env[key] = value;
}

function writeFixture(fixture: {
  runs?: Array<Record<string, unknown>>;
  checkRuns?: Array<Record<string, unknown>>;
  annotations?: Record<string, Array<Record<string, unknown>>>;
}): void {
  writeFileSync(ciFile, JSON.stringify(fixture));
}

function setFailMode(mode: string | null): void {
  if (!mode) {
    rmSync(ghFailFile, { force: true });
    return;
  }
  writeFileSync(ghFailFile, mode);
}

function ghCalls(): string[][] {
  if (!existsSync(ghLog)) return [];
  return readFileSync(ghLog, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

describe("ci diagnostics", () => {
  beforeAll(() => {
    base = makeTempBase("crispy-ci-diag-");
    const fakeGh = writeFakeGh(base);
    ghLog = join(base, "gh.log");
    ghFailFile = join(base, "gh-fail-mode.txt");
    ciFile = join(base, "ci-fixture.json");
    setEnv("CRISPY_GH_BIN", fakeGh);
    setEnv("FAKE_GH_LOG", ghLog);
    setEnv("FAKE_GH_FAIL_MODE_FILE", ghFailFile);
    setEnv("FAKE_GH_CI_FILE", ciFile);
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupPath(base);
  });

  beforeEach(() => {
    for (const path of [ghLog, ghFailFile, ciFile]) rmSync(path, { force: true });
  });

  test("collects Actions failed logs from rollup run URLs and sanitizes secrets and paths", async () => {
    writeFixture({
      runs: [
        {
          databaseId: 111,
          name: "CI",
          conclusion: "FAILURE",
          status: "completed",
          url: "https://github.com/acme/diag/actions/runs/111",
          headSha: SHA,
          failedLog: [
            "unit test failed",
            `at ${join(base, "src", "fail.test.ts")}`,
            "password=hunter2",
            "Authorization: Bearer abc.def.ghi",
            "10.0.0.5",
            "ghp_abcdefghijklmnop",
            "-----BEGIN RSA PRIVATE KEY-----",
            "MIIEsecret",
            "-----END RSA PRIVATE KEY-----",
            "C:\\Users\\alice\\project\\app.ts",
          ].join("\n"),
        },
      ],
    });
    const rollup = [
      {
        name: "unit",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/acme/diag/actions/runs/111/job/222",
      },
    ];
    const entries = await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: base });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.label).toBe("unit");
    const text = entries[0]!.text;
    expect(text).toContain("unit test failed");
    expect(text).toContain("$CRISPY_HOME");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc.def.ghi");
    expect(text).not.toContain("10.0.0.5");
    expect(text).not.toContain("ghp_abcdefghijklmnop");
    expect(text).not.toContain("MIIEsecret");
    expect(text).not.toContain("C:\\Users\\alice");
    expect(text).toContain("[redacted-secret]");
    expect(text).toContain("[internal-ip]");
    expect(text).toContain("[local path]");
    const calls = ghCalls();
    expect(calls).toContainEqual(["run", "view", "111", "--repo", REPO, "--log-failed"]);
    expect(calls.some((args) => args[0] === "run" && args[1] === "list")).toBe(false);
  });

  test("falls back to gh run list when failing checks lack run URLs", async () => {
    writeFixture({
      runs: [
        {
          databaseId: 222,
          name: "unit",
          conclusion: "FAILURE",
          status: "completed",
          url: "https://github.com/acme/diag/actions/runs/222",
          headSha: SHA,
          failedLog: "boom failed",
        },
        {
          databaseId: 223,
          name: "passing",
          conclusion: "SUCCESS",
          status: "completed",
          url: "https://github.com/acme/diag/actions/runs/223",
          headSha: SHA,
          failedLog: "must not be fetched",
        },
      ],
    });
    const rollup = [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }];
    const entries = await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.label).toBe("unit");
    expect(entries[0]!.text).toContain("boom failed");
    expect(entries[0]!.text).not.toContain("must not be fetched");
    const calls = ghCalls();
    expect(calls).toContainEqual([
      "run",
      "list",
      "--repo",
      REPO,
      "--commit",
      SHA,
      "--limit",
      "20",
      "--json",
      "databaseId,name,conclusion,status,url",
    ]);
    expect(calls).toContainEqual(["run", "view", "222", "--repo", REPO, "--log-failed"]);
    expect(calls).not.toContainEqual(["run", "view", "223", "--repo", REPO, "--log-failed"]);
  });

  test("collects non-Actions Check Run output and annotations", async () => {
    writeFixture({
      checkRuns: [
        {
          id: 501,
          name: "external-lint",
          status: "COMPLETED",
          conclusion: "FAILURE",
          details_url: "https://ci.example.com/build/99",
          output: {
            title: "Lint failed",
            summary: "2 problems found",
            text: "src/a.ts:3 missing semicolon token=supersecret123",
          },
        },
      ],
      annotations: {
        "501": [
          {
            path: "src/a.ts",
            start_line: 3,
            end_line: 3,
            annotation_level: "failure",
            title: "semicolon",
            message: "Add a semicolon",
            raw_details: "raw detail",
          },
        ],
      },
    });
    const rollup = [
      {
        name: "external-lint",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://ci.example.com/build/99",
      },
    ];
    const entries = await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.label).toBe("external-lint");
    const text = entries[0]!.text;
    expect(text).toContain("Lint failed");
    expect(text).toContain("2 problems found");
    expect(text).toContain("src/a.ts:3");
    expect(text).toContain("Add a semicolon");
    expect(text).toContain("raw detail");
    expect(text).not.toContain("supersecret123");
    expect(text).toContain("token=[redacted]");
    const calls = ghCalls();
    expect(calls).toContainEqual(["api", `repos/${REPO}/commits/${SHA}/check-runs`]);
    expect(calls).toContainEqual(["api", `repos/${REPO}/check-runs/501/annotations`]);
  });

  test("falls back to Check Runs when Actions logs are unavailable", async () => {
    writeFixture({
      runs: [
        {
          databaseId: 333,
          name: "CI",
          conclusion: "FAILURE",
          status: "completed",
          headSha: SHA,
          failedLog: "should not be shown",
          expiredLog: true,
        },
      ],
      checkRuns: [
        {
          id: 777,
          name: "unit",
          status: "COMPLETED",
          conclusion: "FAILURE",
          output: {
            title: "Unit check failed",
            summary: "assertion",
            text: "expected 1 to be 2",
          },
        },
      ],
      annotations: {
        "777": [{ path: "src/a.ts", start_line: 1, annotation_level: "failure", message: "boom" }],
      },
    });
    const rollup = [
      {
        name: "unit",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/acme/diag/actions/runs/333/job/1",
      },
    ];
    const entries = await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.label).toBe("unit");
    expect(entries[0]!.text).toContain("expected 1 to be 2");
    expect(entries[0]!.text).toContain("boom");
    expect(entries[0]!.text).not.toContain("should not be shown");
  });

  test("annotation failures keep Check Run output and gh failures fall back to empty diagnostics", async () => {
    writeFixture({
      checkRuns: [
        {
          id: 601,
          name: "lint",
          status: "COMPLETED",
          conclusion: "FAILURE",
          output: { title: "Lint output still available", summary: "", text: "" },
        },
      ],
    });
    const rollup = [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }];
    setFailMode("ci-annotations-fail");
    const entries = await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME });
    expect(entries.map((entry) => entry.text)).toEqual(["Lint output still available"]);

    setFailMode("ci-fail");
    expect(await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME })).toEqual([]);

    setFailMode("ci-invalid-json");
    expect(await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup, home: HOME })).toEqual([]);

    setFailMode(null);
    expect(await collectCiDiagnostics({ repo: REPO, headSha: SHA, rollup: [], home: HOME })).toEqual([]);
  });

  test("splits the 12KB budget fairly and preserves the tail of each job", () => {
    const formatted = formatCiDiagnostics(
      [
        { label: "job-a", text: `${"a".repeat(30_000)}TAIL_A` },
        { label: "job-b", text: `${"b".repeat(30_000)}TAIL_B` },
      ],
      CI_DIAGNOSTICS_MAX_CHARS,
    );
    expect(formatted.length).toBeLessThanOrEqual(CI_DIAGNOSTICS_MAX_CHARS);
    expect(formatted).toContain("### job-a");
    expect(formatted).toContain("### job-b");
    expect(formatted).toContain("TAIL_A");
    expect(formatted).toContain("TAIL_B");
    expect(formatted.indexOf("TAIL_A")).toBeLessThan(formatted.indexOf("### job-b"));

    const noisy = formatCiDiagnostics(
      [
        { label: "noisy", text: `${"x".repeat(50_000)}NOISY_TAIL` },
        { label: "quiet", text: "SHORT_FAILURE" },
      ],
      CI_DIAGNOSTICS_MAX_CHARS,
    );
    expect(noisy.length).toBeLessThanOrEqual(CI_DIAGNOSTICS_MAX_CHARS);
    expect(noisy).toContain("SHORT_FAILURE");
    expect(noisy).toContain("NOISY_TAIL");
    expect(noisy).toContain("...[truncated]");
    expect(formatCiDiagnostics([], CI_DIAGNOSTICS_MAX_CHARS)).toBe("");
  });
});
