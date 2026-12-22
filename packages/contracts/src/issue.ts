import * as v from "valibot";
import { parseContract } from "./parse";
import {
  SettingsValidationError,
  type SettingsOverride,
} from "./settings";
import {
  parseItemSettingsValue,
  WorkTypeSchema,
  type WorkType,
} from "./item";

const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]+$/;

export interface ParsedIssueReference {
  number: number;
  owner?: string;
  repo?: string;
  url?: string;
}

export function parseIssueReference(input: string | number): ParsedIssueReference {
  const raw = typeof input === "number" ? String(input) : input.trim();
  if (/^[1-9]\d*$/.test(raw)) {
    const number = Number(raw);
    if (!Number.isSafeInteger(number)) {
      throw new SettingsValidationError("issue: number is too large");
    }
    return { number };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SettingsValidationError(
      "issue: expected a positive issue number or GitHub issue URL (https://github.com/<owner>/<repo>/issues/<number>)",
    );
  }
  const host = url.hostname.toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:") || (host !== "github.com" && host !== "www.github.com")) {
    throw new SettingsValidationError("issue: URL must point to github.com");
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 4 || segments[2] !== "issues") {
    throw new SettingsValidationError(
      "issue: expected GitHub issue URL (https://github.com/<owner>/<repo>/issues/<number>)",
    );
  }
  const [owner, repo, , rawNumber] = segments as [string, string, string, string];
  if (!GITHUB_NAME_RE.test(owner) || !GITHUB_NAME_RE.test(repo)) {
    throw new SettingsValidationError("issue: invalid GitHub repository in URL");
  }
  if (!/^[1-9]\d*$/.test(rawNumber)) {
    throw new SettingsValidationError("issue: issue number must be a positive integer");
  }
  const number = Number(rawNumber);
  if (!Number.isSafeInteger(number)) {
    throw new SettingsValidationError("issue: number is too large");
  }
  return {
    number,
    owner,
    repo,
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
  };
}

const IssueLabelSchema = v.union([
  v.object({ name: v.pipe(v.string(), v.minLength(1)) }),
  v.pipe(v.string(), v.minLength(1)),
]);

const GithubIssueAuthorSchema = v.union([
  v.object({ login: v.pipe(v.string(), v.minLength(1)) }),
  v.pipe(v.string(), v.minLength(1)),
]);

const GithubIssueSchema = v.object({
  number: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.string(),
  body: v.optional(v.nullable(v.string()), ""),
  state: v.string(),
  url: v.pipe(v.string(), v.minLength(1)),
  author: v.optional(v.nullable(GithubIssueAuthorSchema), null),
  labels: v.optional(v.array(IssueLabelSchema), []),
});

export interface GithubIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  author: string;
  labels: string[];
}

export function parseGithubIssueList(input: unknown): GithubIssue[] {
  const parsed = parseContract(v.array(GithubIssueSchema), input, "gh issue list");
  return parsed.map((entry) => parseGithubIssue(entry));
}

export function parseGithubIssue(input: unknown): GithubIssue {
  const parsed = parseContract(GithubIssueSchema, input, "gh issue view");
  const author =
    parsed.author === null
      ? ""
      : typeof parsed.author === "string"
        ? parsed.author
        : parsed.author.login;
  const labels = (parsed.labels ?? []).map((label) =>
    typeof label === "string" ? label : label.name,
  );
  return {
    number: parsed.number,
    title: parsed.title,
    body: parsed.body ?? "",
    state: parsed.state,
    url: parsed.url,
    author,
    labels,
  };
}

export interface IssueLabelResolution {
  matched: boolean;
  triggerLabels: string[];
  conflict: boolean;
  type?: WorkType;
}

export function resolveIssueTriggerLabels(
  issueLabel: string,
  issueLabels: readonly string[],
): IssueLabelResolution {
  const base = issueLabel.trim().toLowerCase();
  if (base.length === 0) {
    return { matched: false, triggerLabels: [], conflict: false };
  }

  const triggerLabels: string[] = [];
  const seen = new Set<string>();
  const specificTypes = new Set<WorkType>();

  for (const raw of issueLabels) {
    const label = raw.trim();
    if (label.length === 0) continue;
    const lower = label.toLowerCase();
    let specific: WorkType | undefined;
    if (lower === base) {
      specific = undefined;
    } else if (lower.startsWith(`${base}:`)) {
      const suffix = lower.slice(base.length + 1);
      if (suffix === "bug" || suffix === "feature" || suffix === "docs") specific = suffix;
      else continue;
    } else {
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    triggerLabels.push(label);
    if (specific) specificTypes.add(specific);
  }

  if (triggerLabels.length === 0) {
    return { matched: false, triggerLabels: [], conflict: false };
  }
  const conflict = specificTypes.size > 1;
  const type = specificTypes.size === 1 ? [...specificTypes][0] : undefined;
  return {
    matched: true,
    triggerLabels,
    conflict,
    ...(type ? { type } : {}),
  };
}

const CreateIssueItemInputSchema = v.strictObject({
  issue: v.union([v.string(), v.pipe(v.number(), v.integer(), v.minValue(1))]),
  project: v.optional(v.string()),
  type: v.optional(WorkTypeSchema),
  settings: v.optional(v.unknown()),
});

export interface ParsedCreateIssueItemInput {
  issue: string;
  project?: string;
  type?: WorkType;
  settings?: SettingsOverride;
}

export function parseCreateIssueItemInput(input: unknown): ParsedCreateIssueItemInput {
  const parsed = parseContract(CreateIssueItemInputSchema, input, "issue item");
  const issue = typeof parsed.issue === "number" ? String(parsed.issue) : parsed.issue.trim();
  parseIssueReference(issue);

  let project: string | undefined;
  if (parsed.project !== undefined) {
    project = parsed.project.trim();
    if (project.length === 0) {
      throw new SettingsValidationError("project: must not be empty");
    }
  }
  const settings = parseItemSettingsValue(parsed.settings);

  return {
    issue,
    ...(project ? { project } : {}),
    ...(parsed.type ? { type: parsed.type } : {}),
    ...(settings ? { settings } : {}),
  };
}

export interface IssueReferenceInfo {
  issueNumber?: number | null;
  issueUrl?: string | null;
  issueAuthor?: string | null;
}

export function formatIssueReference(info: IssueReferenceInfo): string | null {
  const hasNumber = typeof info.issueNumber === "number";
  if (!hasNumber && !info.issueUrl) return null;
  const parts: string[] = [];
  if (hasNumber) parts.push(`#${info.issueNumber}`);
  if (info.issueAuthor) parts.push(`by @${info.issueAuthor}`);
  if (info.issueUrl) parts.push(info.issueUrl);
  return parts.join(" ");
}

export function normalizeGithubUsername(value: string): string {
  const trimmed = value.trim();
  return (trimmed.startsWith("@") ? trimmed.slice(1) : trimmed).toLowerCase();
}

export function isTrustedIssueAuthor(
  author: string,
  trustedAuthors: readonly string[],
  authenticatedUser?: string | null,
): boolean {
  const normalized = normalizeGithubUsername(author);
  if (normalized.length === 0) return false;
  if (
    trustedAuthors.some((candidate) => normalizeGithubUsername(candidate) === normalized)
  ) {
    return true;
  }
  return authenticatedUser
    ? normalizeGithubUsername(authenticatedUser) === normalized
    : false;
}
