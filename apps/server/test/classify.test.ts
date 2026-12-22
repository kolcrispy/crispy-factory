import { describe, expect, test } from "bun:test";
import { classifyHeuristic } from "../src/factory/classify";

describe("classifyHeuristic", () => {
  test("title about documentation wins over bug wording in the body", () => {
    expect(classifyHeuristic("Fix README typo", "The button crashes")).toEqual({
      type: "docs",
      rationale: "The title is about documentation.",
    });
  });

  test("bug wording in title or body classifies as bug", () => {
    expect(classifyHeuristic("Fix crash on startup", "").type).toBe("bug");
    expect(classifyHeuristic("Startup problem", "The app fails with an exception").type).toBe("bug");
    expect(classifyHeuristic("Button", "it does not work").type).toBe("bug");
    expect(classifyHeuristic("Checkout", "unexpected regression").type).toBe("bug");
  });

  test("documentation wording in body classifies as docs", () => {
    expect(classifyHeuristic("Improve onboarding", "Update the tutorial and guide").type).toBe("docs");
    expect(classifyHeuristic("Changelog", "Add missing entries").type).toBe("docs");
  });

  test("title about refactoring or chore classifies as feature despite bug/docs words in body", () => {
    expect(classifyHeuristic("Refactor error handling", "Avoid unexpected failure and update README")).toEqual({
      type: "feature",
      rationale: "The title is about refactoring or maintenance.",
    });
    expect(classifyHeuristic("chore(ci): fail build on lint errors", "").type).toBe("feature");
    expect(classifyHeuristic("Refactoring auth module", "").type).toBe("feature");
    expect(classifyHeuristic("chore: update README", "").type).toBe("docs");
    expect(classifyHeuristic("Fix crash on startup", "broke after refactor").type).toBe("bug");
  });

  test("everything else classifies as feature", () => {
    expect(classifyHeuristic("Add dark mode", "New theme option for the settings page")).toEqual({
      type: "feature",
      rationale: "The request asks for new or changed behavior.",
    });
  });
});
