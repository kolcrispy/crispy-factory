import { formatIssueReference, type FactorySettings, type IssueReferenceInfo } from "@crispy-factory/contracts";
import type { Item, Project } from "@prisma/client";

function parseAcceptance(item: Pick<Item, "acceptanceJson">): string[] {
  try {
    const parsed: unknown = JSON.parse(item.acceptanceJson);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export const REVIEWER_NUDGE_PROMPT =
  "You ended your turn without calling `crispy_submit_review`. Continue the current review and submit exactly one verdict with `crispy_submit_review`.";

export interface ReviewerEvidenceImage {
  path: string;
  caption: string;
}

export interface ReviewerEvidence {
  notes?: string;
  images: ReviewerEvidenceImage[];
}

export interface BuildReviewerPromptInput {
  item: Pick<Item, "id" | "title" | "body" | "type" | "specText" | "acceptanceJson"> &
  IssueReferenceInfo;
  project: Pick<Project, "githubOwner" | "githubRepo">;
  worktreePath: string;
  baseBranch: string;
  headSha: string;
  evidence?: ReviewerEvidence | null;
  settings?: Pick<FactorySettings, "reviewerSkills">;
}

export function buildReviewerPrompt(input: BuildReviewerPromptInput): string {
  const { item, project, worktreePath, baseBranch, headSha, evidence, settings } = input;
  const reviewerSkills = settings?.reviewerSkills ?? [];
  const skillsRule =
    reviewerSkills.length > 0
      ? `\n- Before starting, load and follow these agent skills (read their SKILL.md if present in the repo or user skills): ${reviewerSkills.join(", ")}.`
      : "";
  const criteria = parseAcceptance(item);
  const specText = item.specText?.trim() ?? "";
  const specParts: string[] = [];
  if (specText.length > 0) specParts.push(specText);
  if (criteria.length > 0) {
    specParts.push(`Acceptance criteria:\n${criteria.map((criterion) => `- ${criterion}`).join("\n")}`);
  }
  const specSection =
    specParts.length > 0
      ? `\n<spec>\n${specParts.join("\n\n")}\n</spec>\n<acceptance>\n${criteria.length > 0 ? criteria.map((criterion) => `- ${criterion}`).join("\n") : "(none)"}\n</acceptance>\n`
      : "";
  const issueReference = formatIssueReference(item);
  const issueContext = issueReference ? `GitHub issue: ${issueReference}\n` : "";
  const evidenceNotes = evidence?.notes?.trim() ?? "";
  const evidenceImages = evidence?.images.filter((image) => image.path.trim().length > 0) ?? [];
  const evidenceSection =
    evidenceNotes.length > 0 || evidenceImages.length > 0
      ? [
        "",
        "<evidence>",
        "Builder-submitted evidence for this commit (optional; inspect before verdict):",
        ...(evidenceNotes.length > 0 ? [`Notes:\n${evidenceNotes}`] : []),
        ...(evidenceImages.length > 0
          ? [
            "Images:",
            ...evidenceImages.map((image) => {
              const caption = image.caption.replace(/\s+/g, " ").trim();
              return `- ${image.path}${caption.length > 0 ? ` - ${caption}` : ""}`;
            }),
          ]
          : []),
        "</evidence>",
        "",
      ].join("\n")
      : "";

  return `You are an independent reviewer for Crispy Factory.

Review commit ${headSha} against base ${baseBranch}.
This review happens before any pull request is published or updated.
Repository: ${project.githubOwner}/${project.githubRepo}
${issueContext}Base: ${baseBranch}
Worktree: ${worktreePath}
${evidenceSection}
<request>
Title: ${item.title}
${item.body}
</request>
${specSection}
Rules:
- Do not modify files, do not commit, do not push, do not create a PR.
- Inspect the commit diff and the relevant code. You may run tests if useful.
- Submit exactly one verdict with crispy_submit_review using headSha "${headSha}".
- Use verdict "pass" only when the change is correct, meets the request and acceptance criteria, and has adequate tests.
- Otherwise use "request_changes" with concrete findings or a clear summary describing what must be fixed.${skillsRule}`;
}
