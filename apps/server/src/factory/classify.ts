import type { WorkType } from "@crispy-factory/contracts";

const DOCS_RE = /\b(docs?|documentation|readme|typo|spelling|grammar|changelog|guide|tutorial)\b/i;
const REFACTOR_CHORE_RE = /\b(refactor(ing|ed|s)?|chore)\b/i;
const BUG_RE =
  /\b(bug|broken|crash(es|ed)?|error|exception|fails?|failing|failure|regression|wrong|incorrect|unexpected|doesn't work|does not work|not working|stack trace|panic)\b/i;

export interface HeuristicClassification {
  type: WorkType;
  rationale: string;
}

export function classifyHeuristic(title: string, body: string): HeuristicClassification {
  const text = `${title}\n${body}`;
  if (DOCS_RE.test(title)) {
    return { type: "docs", rationale: "The title is about documentation." };
  }
  if (REFACTOR_CHORE_RE.test(title)) {
    return { type: "feature", rationale: "The title is about refactoring or maintenance." };
  }
  if (BUG_RE.test(text)) {
    return { type: "bug", rationale: "The request describes something broken." };
  }
  if (DOCS_RE.test(text)) {
    return { type: "docs", rationale: "The request is about documentation." };
  }
  return { type: "feature", rationale: "The request asks for new or changed behavior." };
}
