import { describe, expect, test } from "bun:test";
import {
  formatIssueReference,
  isTrustedIssueAuthor,
  normalizeGithubUsername,
  parseCreateIssueItemInput,
  parseGithubIssue,
  parseGithubIssueList,
  parseIssueReference,
  resolveIssueTriggerLabels,
} from "../src/index";

describe("issue references", () => {
  test("parses positive issue numbers and full GitHub issue URLs", () => {
    expect(parseIssueReference("42")).toEqual({ number: 42 });
    expect(parseIssueReference(42)).toEqual({ number: 42 });
    expect(parseIssueReference("https://github.com/Acme/Repo/issues/42")).toEqual({
      number: 42,
      owner: "Acme",
      repo: "Repo",
      url: "https://github.com/Acme/Repo/issues/42",
    });
    expect(
      parseIssueReference("https://github.com/Acme/Repo/issues/42/?utm_source=x#issuecomment-1"),
    ).toEqual({
      number: 42,
      owner: "Acme",
      repo: "Repo",
      url: "https://github.com/Acme/Repo/issues/42",
    });
  });

  test("rejects non-positive numbers, non-issue URLs, and other hosts", () => {
    for (const invalid of [
      "0",
      "-1",
      "1.5",
      "abc",
      "",
      "https://github.com/Acme/Repo/pull/42",
      "https://github.com/Acme/Repo/issues/0",
      "https://github.com/Acme/Repo/issues/abc",
      "https://github.com/Acme/issues/42",
      "https://gitlab.com/Acme/Repo/issues/42",
      "ftp://github.com/Acme/Repo/issues/42",
    ]) {
      expect(() => parseIssueReference(invalid)).toThrow();
    }
  });

  test("parses gh issue view JSON and normalizes author and labels", () => {
    const issue = parseGithubIssue({
      number: 7,
      title: "  Fix crash  ",
      body: "Details",
      state: "OPEN",
      url: "https://github.com/Acme/Repo/issues/7",
      author: { login: "octocat" },
      labels: [{ name: "factory:bug" }, "triage"],
    });
    expect(issue).toEqual({
      number: 7,
      title: "  Fix crash  ",
      body: "Details",
      state: "OPEN",
      url: "https://github.com/Acme/Repo/issues/7",
      author: "octocat",
      labels: ["factory:bug", "triage"],
    });
    expect(
      parseGithubIssue({
        number: 8,
        title: "No body",
        state: "CLOSED",
        url: "https://github.com/Acme/Repo/issues/8",
        author: null,
      }),
    ).toMatchObject({ body: "", author: "", labels: [] });
    expect(() => parseGithubIssue({ number: 0 })).toThrow();
  });

  test("parses gh issue list arrays", () => {
    const list = parseGithubIssueList([
      {
        number: 1,
        title: "One",
        body: "",
        state: "OPEN",
        url: "https://github.com/Acme/Repo/issues/1",
        author: { login: "alice" },
        labels: [{ name: "factory" }],
      },
      {
        number: 2,
        title: "Two",
        state: "OPEN",
        url: "https://github.com/Acme/Repo/issues/2",
        author: "bob",
        labels: [],
      },
    ]);
    expect(list.map((issue) => [issue.number, issue.author, issue.labels])).toEqual([
      [1, "alice", ["factory"]],
      [2, "bob", []],
    ]);
    expect(() => parseGithubIssueList({})).toThrow();
  });

  test("trusted author matching is case-insensitive, normalizes @, and includes the authenticated user", () => {
    expect(isTrustedIssueAuthor("Alice", ["@alice"], null)).toBe(true);
    expect(isTrustedIssueAuthor("@BOB", ["bob"], null)).toBe(true);
    expect(isTrustedIssueAuthor("octocat", [], "OctoCat")).toBe(true);
    expect(isTrustedIssueAuthor("mallory", ["alice"], "octocat")).toBe(false);
    expect(isTrustedIssueAuthor("", ["alice"], "alice")).toBe(false);
  });
});

describe("issue trigger label resolution", () => {
  test("resolves base, specific, combination, case-insensitive, and conflict labels", () => {
    expect(resolveIssueTriggerLabels("factory", [])).toEqual({
      matched: false,
      triggerLabels: [],
      conflict: false,
    });
    expect(resolveIssueTriggerLabels("factory", ["unrelated"])).toEqual({
      matched: false,
      triggerLabels: [],
      conflict: false,
    });
    expect(resolveIssueTriggerLabels("factory", ["Factory"])).toEqual({
      matched: true,
      triggerLabels: ["Factory"],
      conflict: false,
    });
    expect(resolveIssueTriggerLabels("factory", ["FACTORY:BUG"])).toEqual({
      matched: true,
      triggerLabels: ["FACTORY:BUG"],
      conflict: false,
      type: "bug",
    });
    expect(resolveIssueTriggerLabels("factory", ["factory", "factory:feature"])).toEqual({
      matched: true,
      triggerLabels: ["factory", "factory:feature"],
      conflict: false,
      type: "feature",
    });
    expect(resolveIssueTriggerLabels("factory", ["factory:docs", "FACTORY:DOCS"])).toEqual({
      matched: true,
      triggerLabels: ["factory:docs"],
      conflict: false,
      type: "docs",
    });
    expect(resolveIssueTriggerLabels("factory", ["factory:bug", "factory:feature", "factory"])).toEqual({
      matched: true,
      triggerLabels: ["factory:bug", "factory:feature", "factory"],
      conflict: true,
    });
    expect(resolveIssueTriggerLabels("factory", ["factory:chore"])).toEqual({
      matched: false,
      triggerLabels: [],
      conflict: false,
    });
  });

  test("trims the configured label and username normalization handles @ and case", () => {
    expect(resolveIssueTriggerLabels("  Triage  ", ["triage:bug"])).toMatchObject({
      matched: true,
      type: "bug",
    });
    expect(normalizeGithubUsername("  @Alice ")).toBe("alice");
    expect(normalizeGithubUsername("Bob")).toBe("bob");
  });
});

describe("issue item input", () => {
  test("accepts issue input and rejects conflicting title/body fields", () => {
    expect(
      parseCreateIssueItemInput({
        issue: "https://github.com/Acme/Repo/issues/12",
        project: " demo ",
        type: "bug",
        settings: { autoMerge: false },
      }),
    ).toEqual({
      issue: "https://github.com/Acme/Repo/issues/12",
      project: "demo",
      type: "bug",
      settings: { autoMerge: false },
    });
    expect(parseCreateIssueItemInput({ issue: 12 })).toEqual({ issue: "12" });
    expect(() => parseCreateIssueItemInput({ issue: "12", title: "x" })).toThrow();
    expect(() => parseCreateIssueItemInput({ issue: "12", body: "x" })).toThrow();
    expect(() => parseCreateIssueItemInput({ issue: "nope" })).toThrow("issue");
    expect(() => parseCreateIssueItemInput({ issue: "12", settings: { issueLabel: "x" } })).toThrow("issueLabel");
  });

  test("formats issue references for CLI and prompts", () => {
    expect(formatIssueReference({ issueNumber: null, issueUrl: null, issueAuthor: null })).toBeNull();
    expect(
      formatIssueReference({
        issueNumber: 5,
        issueUrl: "https://github.com/Acme/Repo/issues/5",
        issueAuthor: "octocat",
      }),
    ).toBe("#5 by @octocat https://github.com/Acme/Repo/issues/5");
  });
});
