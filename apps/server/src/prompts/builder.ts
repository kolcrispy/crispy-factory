import { formatIssueReference, type FactorySettings, type IssueReferenceInfo } from "@crispy-factory/contracts";
import type { Item, Project } from "@prisma/client";

export type BuilderStep = "reproduce" | "fix" | "analyze" | "implement" | "docs" | "revision";

export const BUILDER_STEP_INSTRUCTIONS: Record<BuilderStep, string> = {
  reproduce:
    "Do not fix anything yet. Write and run a test/probe that fails for the reported reason. Report with `crispy_report_reproduction`. If not reproducible, report `reproduced=false` and end your turn.",
  fix: "Make the reproduction pass with the smallest correct change. Keep the regression test. Run tests, then call `crispy_finish(done)` with a short summary of the change. Do not commit or push.",
  analyze:
    "Do not implement yet. Check whether the feature already exists and whether it is reasonable. Write a short spec and acceptance criteria. Call `crispy_submit_analysis`.",
  implement:
    "Implement the spec and acceptance criteria. Add tests. Update docs if needed. Run tests, then call `crispy_finish(done)` with a short summary. Do not commit or push.",
  docs: "Make the documentation change, verify commands/paths/options exist, then call `crispy_finish(done)` with a short summary. Do not commit or push.",
  revision:
    "Address all feedback below. Do not revert unrelated work. If the feedback mentions changed files, inspect them in the worktree. Run tests, then call `crispy_finish(done)` again; the factory will snapshot the new commit and run a new reviewer. Evidence is bound to each snapshot: re-submit any still-relevant evidence with `crispy_finish(done)` for the new commit. Do not commit or push.",
};

export const REPRODUCTION_RECORDED_NEXT =
  "Reproduction recorded. Next: Create fix.\nMake the failing regression test pass with the smallest correct change. Keep the test.\nRun relevant tests. Then call crispy_finish(done) with a short summary of the change.\nDo not commit, push, or open a pull request; the factory snapshots and reviews before creating any PR.\nIf you cannot fix, call crispy_finish(blocked) with the reason.";

export const REPRODUCTION_REJECTED_NEXT =
  "Not reproducible was recorded. Stop here without changing files or calling crispy_finish.";

export const ANALYSIS_IMPLEMENT_NEXT =
  "Analysis recorded. Next: Implement.\nImplement the spec and acceptance criteria. Add tests. Run relevant tests. Then call crispy_finish(done) with a short summary of the change.\nDo not commit, push, or open a pull request; the factory snapshots and reviews before creating any PR.\nIf you cannot implement, call crispy_finish(blocked) with the reason.";

export const ANALYSIS_REJECTED_NEXT =
  "Decision recorded. Stop here without implementing changes or calling crispy_finish.";

export const BUILDER_NUDGE_PROMPT =
  "You ended your turn without calling `crispy_finish`. Continue the current step and finish with `crispy_finish` (done or blocked).";

export function resolveBuilderStep(
  item: Pick<Item, "type" | "reproductionJson" | "specText" | "builderFeedback">,
): BuilderStep {
  if (item.type === "bug" && !item.reproductionJson) return "reproduce";
  if (item.type === "feature" && !item.specText) return "analyze";
  if (item.builderFeedback && item.builderFeedback.trim().length > 0) return "revision";
  if (item.type === "bug") return "fix";
  if (item.type === "feature") return "implement";
  return "docs";
}

type BuilderPromptItem = Pick<
  Item,
  | "id"
  | "title"
  | "body"
  | "type"
  | "specText"
  | "acceptanceJson"
  | "builderFeedback"
  | "reproductionJson"
> &
  IssueReferenceInfo;

function parseAcceptanceCriteria(item: Pick<Item, "acceptanceJson">): string[] {
  try {
    const parsed: unknown = JSON.parse(item.acceptanceJson);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export interface BuildBuilderPromptInput {
  item: BuilderPromptItem;
  project: Pick<Project, "githubOwner" | "githubRepo">;
  worktreePath: string;
  evidenceDir: string;
  branchName: string;
  baseBranch: string;
  settings: FactorySettings;
  feedback?: string | null;
  step?: BuilderStep;
}

export function buildBuilderPrompt(input: BuildBuilderPromptInput): string {
  const { item, project, worktreePath, evidenceDir, branchName, baseBranch, settings } = input;
  const step = input.step ?? resolveBuilderStep(item);
  const feedback = input.feedback ?? item.builderFeedback ?? "";
  const criteria = parseAcceptanceCriteria(item);
  const specLines = [
    item.specText?.trim() ?? "",
    ...(criteria.length > 0 ? ["Acceptance criteria:", ...criteria.map((criterion) => `- ${criterion}`)] : []),
  ]
    .filter((line, index, lines) => line.length > 0 || (index === 0 && lines.length > 1))
    .join("\n");
  const protectedPaths = settings.protectedPaths.length > 0 ? settings.protectedPaths.join(", ") : "(none)";
  const skillsRule =
    settings.builderSkills.length > 0
      ? `\n- Before starting, load and follow these agent skills (read their SKILL.md if present in the repo or user skills): ${settings.builderSkills.join(", ")}.`
      : "";
  const revisionIntro =
    step === "revision" ? "This item needs another revision before it can be published.\n\n" : "";
  const issueReference = formatIssueReference(item);
  const issueContext = issueReference ? `GitHub issue: ${issueReference}\n` : "";

  return `You are a builder agent for Crispy Factory.

${revisionIntro}Item: ${item.id}
Repository: ${project.githubOwner}/${project.githubRepo}
${issueContext}Worktree: ${worktreePath}
Evidence dir: ${evidenceDir}
Branch: ${branchName}, based on origin/${baseBranch}
Pipeline: ${item.type ?? "unknown"}

<request>
Title: ${item.title}
${item.body}
</request>

<spec>
${specLines.trim().length > 0 ? specLines : "(none yet)"}
</spec>

<feedback>
${feedback.trim().length > 0 ? feedback : "(none)"}
</feedback>

Rules:
- Work only in this worktree.
- Do not ask the user. If cannot proceed, call crispy_finish with outcome "blocked" and a clear reason.
- Do not commit, push, open a pull request, or merge. The factory snapshots your workspace when you call crispy_finish(done), sends the commit to an independent reviewer before any PR exists, and publishes the PR itself only after the reviewer passes.
- Run the project's relevant tests yourself when available and mention what you ran in the summary. The factory does not run test commands; CI may test the PR after it is published.
- Do not modify protected paths: ${protectedPaths}.
- Do not commit secrets.
- Optional PR evidence: for UI or visual changes, save screenshots in the Evidence dir (prefer .webp; .png/.jpg/.jpeg/.gif accepted) and pass them as evidence.images in crispy_finish(done); for non-UI changes or fixes, pass a concise verification report in evidence.notes. Evidence is optional; omit it if not useful.
- Keep the change focused.${skillsRule}

Current step:
${BUILDER_STEP_INSTRUCTIONS[step]}`;
}
