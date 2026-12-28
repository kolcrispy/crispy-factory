import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FACTORY_SETTINGS,
  parseCreateItemInput,
  parseCreateProjectInput,
  parseFinishArgs,
  parseGithubRemote,
  parseGithubRepoMetadata,
  parseJsonRpcResponse,
  parseProjectInspectResult,
  parseProvidersListResult,
  parseRetryItemInput,
  parseReviseItemInput,
  parseProvidersModelsParams,
  parseProvidersModelsResult,
  parseRunnerIncoming,
  parseSessionStartResult,
  parseSubmitReviewArgs,
  slugify,
} from "../src/index";

describe("project contracts", () => {
  test("slugify and default slug rules", () => {
    expect(slugify("My Repo")).toBe("my-repo");
    expect(slugify("  Weird__Name!! ")).toBe("weird-name");
    expect(slugify("---")).toBe("");
  });

  test("parseCreateProjectInput accepts github and local input", () => {
    expect(parseCreateProjectInput({ kind: "github", repo: "acme/app", slug: "my-app", name: "My App" })).toEqual({
      kind: "github",
      repo: "acme/app",
      owner: "acme",
      repoName: "app",
      slug: "my-app",
      name: "My App",
    });
    expect(parseCreateProjectInput({ kind: "local", path: "/tmp/repo" })).toEqual({
      kind: "local",
      path: "/tmp/repo",
    });
  });

  test("parseCreateProjectInput rejects invalid input", () => {
    expect(() => parseCreateProjectInput({ kind: "github", repo: "not-a-repo" })).toThrow();
    expect(() => parseCreateProjectInput({ kind: "github", repo: "acme/app", slug: "Bad Slug" })).toThrow("slug");
    expect(() => parseCreateProjectInput({ kind: "github", repo: "acme/app", slug: "../evil" })).toThrow("slug");
    expect(() => parseCreateProjectInput({ kind: "local", path: "  " })).toThrow("path");
    expect(() => parseCreateProjectInput({ kind: "local", path: "/tmp/x", extra: true })).toThrow();
    expect(() => parseCreateProjectInput({ kind: "other" })).toThrow();
  });

  test("parseGithubRemote accepts GitHub HTTPS and SSH remotes only", () => {
    expect(parseGithubRemote("https://github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGithubRemote("https://github.com/acme/app")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGithubRemote("git@github.com:acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGithubRemote("ssh://git@github.com/acme/app.git")).toEqual({ owner: "acme", repo: "app" });
    expect(parseGithubRemote("https://gitlab.com/acme/app.git")).toBeNull();
    expect(parseGithubRemote("git@gitlab.com:acme/app.git")).toBeNull();
    expect(parseGithubRemote("not a url")).toBeNull();
    expect(parseGithubRemote("")).toBeNull();
  });

  test("parseGithubRepoMetadata validates gh repo view output", () => {
    expect(
      parseGithubRepoMetadata({
        nameWithOwner: "acme/app",
        defaultBranchRef: { name: "main" },
        url: "https://github.com/acme/app",
      }),
    ).toEqual({
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
      url: "https://github.com/acme/app",
    });
    expect(() => parseGithubRepoMetadata({ nameWithOwner: "bad", defaultBranchRef: { name: "main" }, url: "x" })).toThrow();
    expect(() => parseGithubRepoMetadata({})).toThrow();
  });
});

describe("item contracts", () => {
  test("parseCreateItemInput trims title and applies body/type/settings", () => {
    expect(
      parseCreateItemInput({
        title: "  Fix bug  ",
        body: "details",
        type: "bug",
        settings: { autoMerge: false },
      }),
    ).toEqual({
      title: "Fix bug",
      body: "details",
      type: "bug",
      settings: { autoMerge: false },
    });
    expect(parseCreateItemInput({ title: "Feature" })).toEqual({ title: "Feature", body: "" });
  });

  test("parseCreateItemInput enforces title/body limits and type enum", () => {
    expect(() => parseCreateItemInput({ title: "   " })).toThrow("title");
    expect(() => parseCreateItemInput({ title: "a".repeat(201) })).toThrow("title");
    expect(() => parseCreateItemInput({ title: "a".repeat(200) })).not.toThrow();
    expect(() => parseCreateItemInput({ title: "ok", body: "x".repeat(60_001) })).toThrow("body");
    expect(() => parseCreateItemInput({ title: "ok", body: "x".repeat(60_000) })).not.toThrow();
    expect(() => parseCreateItemInput({ title: "ok", type: "chore" })).toThrow();
  });

  test("parseRetryItemInput accepts optional trimmed feedback with 20000 char limit", () => {
    expect(parseRetryItemInput({})).toEqual({});
    expect(parseRetryItemInput({ feedback: "  try again  " })).toEqual({ feedback: "try again" });
    expect(() => parseRetryItemInput({ feedback: "   " })).toThrow("feedback");
    expect(() => parseRetryItemInput({ feedback: "x".repeat(20_001) })).toThrow("feedback");
    expect(parseRetryItemInput({ feedback: "x".repeat(20_000) })).toEqual({ feedback: "x".repeat(20_000) });
    expect(() => parseRetryItemInput({ unknown: true })).toThrow();
    expect(() => parseRetryItemInput(null)).toThrow();
  });

  test("parseReviseItemInput requires trimmed feedback with 20000 char limit", () => {
    expect(parseReviseItemInput({ feedback: "  add tests  " })).toEqual({ feedback: "add tests" });
    expect(() => parseReviseItemInput({})).toThrow();
    expect(() => parseReviseItemInput({ feedback: "   " })).toThrow("feedback");
    expect(() => parseReviseItemInput({ feedback: "x".repeat(20_001) })).toThrow("feedback");
    expect(parseReviseItemInput({ feedback: "x".repeat(20_000) })).toEqual({ feedback: "x".repeat(20_000) });
    expect(() => parseReviseItemInput({ feedback: "ok", unknown: true })).toThrow();
  });

  test("parseCreateItemInput restricts settings to item-overridable keys", () => {
    expect(() => parseCreateItemInput({ title: "ok", settings: { protectedPaths: ["a/**"] } })).toThrow("protectedPaths");
    expect(() => parseCreateItemInput({ title: "ok", settings: { maxConcurrentSessions: 5 } })).toThrow(
      "maxConcurrentSessions",
    );
    expect(() => parseCreateItemInput({ title: "ok", settings: { testCommand: "echo hi" } })).toThrow(
      "Unknown setting key: testCommand",
    );
    expect(() => parseCreateItemInput({ title: "ok", settings: { evidenceCommand: "x" } })).toThrow(
      "Unknown setting key: evidenceCommand",
    );
    expect(() => parseCreateItemInput({ title: "ok", settings: "bad" })).toThrow("settings");
    expect(() => parseCreateItemInput({ title: "ok", unknown: true })).toThrow();
    expect(
      parseCreateItemInput({
        title: "ok",
        settings: { builderModel: "gemini-4-neon", reviewerThinking: "high" },
      }),
    ).toMatchObject({
      settings: { builderModel: "gemini-4-neon", reviewerThinking: "high" },
    });
    expect(() =>
      parseCreateItemInput({ title: "ok", settings: { builderThinking: "turbo" } }),
    ).toThrow("builderThinking");
  });
});

describe("runner protocol contracts", () => {
  test("parses JSON-RPC requests, notifications, and responses", () => {
    expect(parseRunnerIncoming({ jsonrpc: "2.0", id: 1, method: "providers.list", params: {} })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "providers.list",
      params: {},
    });
    expect(parseRunnerIncoming({ jsonrpc: "2.0", method: "runner.log", params: { message: "hi" } })).toEqual({
      jsonrpc: "2.0",
      method: "runner.log",
      params: { message: "hi" },
    });
    expect(parseJsonRpcResponse({ jsonrpc: "2.0", id: 1, result: { ok: true } })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    });
    expect(parseJsonRpcResponse({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "nope" } })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "nope" },
    });
    expect(() => parseRunnerIncoming({ jsonrpc: "1.0", id: 1, method: "x" })).toThrow();
  });

  test("parses runner results", () => {
    expect(
      parseProvidersListResult({
        providers: [{ id: "antigravity", command: "agy", installed: true }],
      }),
    ).toEqual({ providers: [{ id: "antigravity", command: "agy", installed: true }] });
    expect(parseProjectInspectResult({ isGit: true, remoteUrl: null })).toEqual({
      isGit: true,
      remoteUrl: null,
    });
    expect(() => parseProjectInspectResult({ isGit: "yes" })).toThrow();
  });

  test("default settings remain intact", () => {
    expect(DEFAULT_FACTORY_SETTINGS.autoMerge).toBe(false);
  });

  test("parses session applied config and provider model discovery contracts", () => {
    expect(
      parseSessionStartResult({
        acpSessionId: "acp-1",
        appliedConfig: {
          model: { requested: "gemini-4-neon", applied: "gemini-4-neon" },
          thinking: { requested: "high", applied: "high" },
          warnings: [],
        },
      }),
    ).toMatchObject({ appliedConfig: { model: { applied: "gemini-4-neon" } } });
    expect(parseProvidersModelsParams({ provider: "omp" })).toEqual({ provider: "omp" });
    expect(parseProvidersModelsParams({})).toEqual({});
    expect(() => parseProvidersModelsParams({ provider: "claude" })).toThrow("provider");
    expect(
      parseProvidersModelsResult({
        providers: [
          {
            id: "antigravity",
            installed: true,
            models: [{ value: "gemini-4-neon", name: "Gemini 4 Neon", current: true }],
            thinkingLevels: { options: ["low", "medium", "high"], current: "medium" },
          },
          {
            id: "omp",
            installed: false,
            models: [],
            thinkingLevels: { options: [], current: null },
            error: "omp is not installed",
          },
        ],
      }),
    ).toMatchObject({ providers: [{ id: "antigravity", installed: true }, { id: "omp", installed: false }] });
  });
});

describe("finish tool contracts", () => {
  test("accepts optional evidence and rejects invalid or blocked combinations", () => {
    expect(parseFinishArgs({ outcome: "done", summary: "Done" }).evidence).toBeUndefined();
    expect(
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: {
          notes: "Ran bun test: 12 passed",
          images: [{ path: "shots/shot-1.webp", caption: "Dark mode" }],
        },
      }).evidence,
    ).toEqual({
      notes: "Ran bun test: 12 passed",
      images: [{ path: "shots/shot-1.webp", caption: "Dark mode" }],
    });
    expect(
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: {
          notes: "x".repeat(10000),
          images: Array.from({ length: 5 }, (_, index) => ({
            path: `shot-${index}.png`,
            caption: `shot ${index}`,
          })),
        },
      }).evidence?.images,
    ).toHaveLength(5);
    expect(() =>
      parseFinishArgs({ outcome: "done", summary: "Done", evidence: { notes: "x".repeat(10001) } }),
    ).toThrow();
    expect(() =>
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: {
          images: Array.from({ length: 6 }, (_, index) => ({
            path: `shot-${index}.png`,
            caption: "x",
          })),
        },
      }),
    ).toThrow("at most 5");
    expect(() =>
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: { images: [{ path: "x".repeat(1001), caption: "c" }] },
      }),
    ).toThrow();
    expect(() =>
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: { images: [{ path: "shot.png", caption: "c".repeat(301) }] },
      }),
    ).toThrow();
    expect(() =>
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: { images: [{ path: "   ", caption: "c" }] },
      }),
    ).toThrow();
    expect(() =>
      parseFinishArgs({
        outcome: "done",
        summary: "Done",
        evidence: { images: [{ path: "shot.png", caption: "c", extra: true }] },
      }),
    ).toThrow();
    expect(() =>
      parseFinishArgs({
        outcome: "blocked",
        summary: "Stuck",
        reason: "No access",
        evidence: { notes: "n" },
      }),
    ).toThrow("evidence");
    expect(() =>
      parseFinishArgs({
        outcome: "blocked",
        summary: "Stuck",
        reason: "No access",
        evidence: {},
      }),
    ).toThrow("evidence");
  });
});

describe("review tool contracts", () => {
  const headSha = "a".repeat(40);

  test("accepts pass and request_changes and rejects invalid verdicts/combinations", () => {
    expect(parseSubmitReviewArgs({ verdict: "pass", headSha, summary: "Looks good" })).toMatchObject({
      verdict: "pass",
      headSha,
      summary: "Looks good",
      findings: [],
      securityConcerns: [],
    });
    expect(
      parseSubmitReviewArgs({
        verdict: "request_changes",
        headSha,
        findings: ["Fix null check"],
      }),
    ).toMatchObject({ verdict: "request_changes", summary: "", findings: ["Fix null check"] });
    expect(() => parseSubmitReviewArgs({ verdict: "reject", headSha, summary: "no" })).toThrow();
    expect(() =>
      parseSubmitReviewArgs({
        verdict: "pass",
        headSha,
        summary: "ok",
        securityConcerns: ["secret leak"],
      }),
    ).toThrow("securityConcerns");
    expect(() =>
      parseSubmitReviewArgs({ verdict: "request_changes", headSha, summary: "  ", findings: [] }),
    ).toThrow("findings or a summary");
  });
});
