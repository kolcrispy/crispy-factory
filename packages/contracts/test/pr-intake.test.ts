import { describe, expect, test } from "bun:test";
import {
  SettingsValidationError,
  parseCreatePrReviewItemInput,
  parseGithubPullRequestList,
  parsePullRequestReference,
  parsePullRequestView,
  resolvePrReviewTriggerLabels,
} from "@crispy-factory/contracts";

describe("PR review references and intake contracts", () => {
  test("parses positive PR numbers and full GitHub PR URLs", () => {
    expect(parsePullRequestReference(42)).toEqual({ number: 42 });
    expect(parsePullRequestReference(" 12 ")).toEqual({ number: 12 });
    expect(parsePullRequestReference("https://github.com/acme/demo/pull/42")).toEqual({
      number: 42,
      owner: "acme",
      repo: "demo",
      url: "https://github.com/acme/demo/pull/42",
    });
    expect(parsePullRequestReference("https://www.github.com/acme/demo.js/pull/7/")).toEqual({
      number: 7,
      owner: "acme",
      repo: "demo.js",
      url: "https://github.com/acme/demo.js/pull/7",
    });
  });

  test("rejects invalid PR numbers, issue URLs, and other hosts", () => {
    for (const bad of [
      0,
      -1,
      "0",
      "abc",
      "https://github.com/acme/demo/issues/42",
      "https://gitlab.com/acme/demo/pull/42",
      "https://github.com/acme/demo/pull/0",
      "https://github.com/acme/demo/pull/42/files",
    ]) {
      expect(() => parsePullRequestReference(bad)).toThrow(SettingsValidationError);
    }
  });

  test("resolves exact case-insensitive PR review trigger label", () => {
    expect(resolvePrReviewTriggerLabels("factory:review", ["bug", "Factory:Review"])).toEqual({
      matched: true,
      triggerLabels: ["Factory:Review"],
    });
    expect(resolvePrReviewTriggerLabels("factory:review", ["factory", "factory:review:extra"])).toEqual({
      matched: false,
      triggerLabels: [],
    });
    expect(resolvePrReviewTriggerLabels("   ", ["factory:review"])).toEqual({
      matched: false,
      triggerLabels: [],
    });
  });

  test("validates PR review item input and normalizes gh PR view/list payloads", () => {
    expect(
      parseCreatePrReviewItemInput({
        pr: "https://github.com/acme/demo/pull/9",
        allowFork: true,
        settings: { autoMerge: false },
      }),
    ).toEqual({
      pr: "https://github.com/acme/demo/pull/9",
      allowFork: true,
      settings: { autoMerge: false },
    });
    expect(() =>
      parseCreatePrReviewItemInput({ pr: "9", settings: { prReviewLabel: "x" } }),
    ).toThrow("prReviewLabel");
    expect(() => parseCreatePrReviewItemInput({ pr: "9", type: "bug" })).toThrow();

    const view = parsePullRequestView({
      number: 9,
      state: "OPEN",
      author: { login: "alice" },
      labels: [{ name: "factory:review" }, "extra"],
      isDraft: true,
      isCrossRepository: true,
    });
    expect(view.author).toBe("alice");
    expect(view.labels).toEqual(["factory:review", "extra"]);
    expect(view.isDraft).toBe(true);
    expect(view.isCrossRepository).toBe(true);
    expect(view.reviewDecision).toBeNull();
    expect(view.reviews).toEqual([]);

    const reviewed = parsePullRequestView({
      number: 9,
      state: "OPEN",
      reviewDecision: "CHANGES_REQUESTED",
      reviews: [
        {
          id: "PRR_1",
          author: { login: "alice" },
          state: "CHANGES_REQUESTED",
          body: "Please fix",
          submittedAt: "2026-12-28T10:00:00Z",
          commit: { oid: "a".repeat(40) },
        },
        { action: "request_changes", body: "Legacy fixture", headRefOid: "b".repeat(40) },
      ],
    });
    expect(reviewed.reviewDecision).toBe("CHANGES_REQUESTED");
    expect(reviewed.reviews).toEqual([
      {
        id: "PRR_1",
        author: "alice",
        state: "CHANGES_REQUESTED",
        body: "Please fix",
        submittedAt: "2026-12-28T10:00:00Z",
        commit: "a".repeat(40),
      },
      {
        id: "",
        author: "",
        state: "",
        body: "Legacy fixture",
        submittedAt: null,
        commit: "",
      },
    ]);

    const list = parseGithubPullRequestList([
      {
        number: 10,
        title: "Add feature",
        state: "OPEN",
        url: "https://github.com/acme/demo/pull/10",
        author: "bob",
        labels: ["factory:review"],
        headRefName: "feat",
        headRefOid: "a".repeat(40),
        baseRefName: "main",
      },
    ]);
    expect(list[0]).toMatchObject({
      number: 10,
      author: "bob",
      labels: ["factory:review"],
      isDraft: false,
      isCrossRepository: false,
    });
  });
});
