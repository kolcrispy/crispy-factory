import * as v from "valibot";
import { parseItemSettingsValue } from "./item";
import { parseContract } from "./parse";
import { SettingsValidationError, type SettingsOverride } from "./settings";

const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]+$/;

const GithubLabelSchema = v.union([
  v.object({ name: v.pipe(v.string(), v.minLength(1)) }),
  v.pipe(v.string(), v.minLength(1)),
]);

const GithubAuthorSchema = v.union([
  v.object({ login: v.pipe(v.string(), v.minLength(1)) }),
  v.pipe(v.string(), v.minLength(1)),
]);

function normalizeAuthor(
  author: string | { login: string } | null | undefined,
): string {
  if (!author) return "";
  return typeof author === "string" ? author : author.login;
}

function normalizeLabels(labels: readonly (string | { name: string })[] | undefined): string[] {
  return (labels ?? []).map((label) => (typeof label === "string" ? label : label.name));
}

export const OpenPullRequestSchema = v.object({
  number: v.pipe(v.number(), v.integer()),
  url: v.pipe(v.string(), v.minLength(1)),
  state: v.string(),
  headRefOid: v.optional(v.string(), ""),
});

export type OpenPullRequest = v.InferOutput<typeof OpenPullRequestSchema>;

export const OpenPullRequestListSchema = v.array(OpenPullRequestSchema);

export function parseOpenPullRequestList(input: unknown): OpenPullRequest[] {
  return parseContract(OpenPullRequestListSchema, input, "gh pr list");
}

export const CreatePullRequestResultSchema = v.object({
  number: v.pipe(v.number(), v.integer()),
  url: v.string(),
});

export type CreatePullRequestResult = v.InferOutput<typeof CreatePullRequestResultSchema>;

export function parseCreatePullRequestResult(input: unknown): CreatePullRequestResult {
  return parseContract(CreatePullRequestResultSchema, input, "gh pr create");
}

export const MergeCommitSchema = v.object({
  oid: v.string(),
});

const PullRequestReviewSchema = v.object({
  id: v.optional(v.union([v.string(), v.number()]), ""),
  author: v.optional(v.nullable(GithubAuthorSchema), null),
  state: v.optional(v.string(), ""),
  body: v.optional(v.nullable(v.string()), ""),
  submittedAt: v.optional(v.nullable(v.string()), null),
  commit: v.optional(v.nullable(v.object({ oid: v.optional(v.string(), "") })), null),
});

export interface PullRequestReview {
  id: string;
  author: string;
  state: string;
  body: string;
  submittedAt: string | null;
  commit: string;
}

export const PullRequestViewSchema = v.object({
  number: v.pipe(v.number(), v.integer()),
  url: v.optional(v.string(), ""),
  state: v.string(),
  headRefName: v.optional(v.string(), ""),
  headRefOid: v.optional(v.string(), ""),
  baseRefName: v.optional(v.string(), ""),
  mergeable: v.optional(v.nullable(v.string()), null),
  mergeStateStatus: v.optional(v.nullable(v.string()), null),
  statusCheckRollup: v.optional(v.nullable(v.array(v.unknown())), []),
  files: v.optional(v.nullable(v.array(v.unknown())), []),
  body: v.optional(v.string(), ""),
  title: v.optional(v.string(), ""),
  mergedAt: v.optional(v.nullable(v.string()), null),
  mergeCommit: v.optional(v.nullable(MergeCommitSchema), null),
  author: v.optional(v.nullable(GithubAuthorSchema), null),
  labels: v.optional(v.array(GithubLabelSchema), []),
  isDraft: v.optional(v.boolean(), false),
  isCrossRepository: v.optional(v.boolean(), false),
  reviewDecision: v.optional(v.nullable(v.string()), null),
  reviews: v.optional(v.array(PullRequestReviewSchema), []),
});

export type PullRequestView = Omit<
  v.InferOutput<typeof PullRequestViewSchema>,
  "author" | "labels" | "reviews"
> & {
  author: string;
  labels: string[];
  reviews: PullRequestReview[];
};

export function parsePullRequestView(input: unknown): PullRequestView {
  const parsed = parseContract(PullRequestViewSchema, input, "gh pr view");
  return {
    ...parsed,
    author: normalizeAuthor(parsed.author),
    labels: normalizeLabels(parsed.labels),
    reviews: parsed.reviews.map((review) => ({
      id: typeof review.id === "number" ? String(review.id) : review.id.trim(),
      author: normalizeAuthor(review.author),
      state: review.state,
      body: review.body ?? "",
      submittedAt: review.submittedAt ?? null,
      commit: review.commit?.oid ?? "",
    })),
  };
}

export const GithubPullRequestSchema = v.object({
  number: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.string(),
  body: v.optional(v.nullable(v.string()), ""),
  state: v.string(),
  url: v.pipe(v.string(), v.minLength(1)),
  author: v.optional(v.nullable(GithubAuthorSchema), null),
  labels: v.optional(v.array(GithubLabelSchema), []),
  isDraft: v.optional(v.boolean(), false),
  isCrossRepository: v.optional(v.boolean(), false),
  headRefName: v.optional(v.string(), ""),
  headRefOid: v.optional(v.string(), ""),
  baseRefName: v.optional(v.string(), ""),
});

export interface GithubPullRequest {
  number: number;
  title: string;
  body: string;
  state: string;
  url: string;
  author: string;
  labels: string[];
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
}

export function parseGithubPullRequestList(input: unknown): GithubPullRequest[] {
  const parsed = parseContract(v.array(GithubPullRequestSchema), input, "gh pr list");
  return parsed.map((entry) => ({
    number: entry.number,
    title: entry.title,
    body: entry.body ?? "",
    state: entry.state,
    url: entry.url,
    author: normalizeAuthor(entry.author),
    labels: normalizeLabels(entry.labels),
    isDraft: entry.isDraft,
    isCrossRepository: entry.isCrossRepository,
    headRefName: entry.headRefName,
    headRefOid: entry.headRefOid,
    baseRefName: entry.baseRefName,
  }));
}

export interface ParsedPullRequestReference {
  number: number;
  owner?: string;
  repo?: string;
  url?: string;
}

export function parsePullRequestReference(input: string | number): ParsedPullRequestReference {
  const raw = typeof input === "number" ? String(input) : input.trim();
  if (/^[1-9]\d*$/.test(raw)) {
    const number = Number(raw);
    if (!Number.isSafeInteger(number)) {
      throw new SettingsValidationError("pr: number is too large");
    }
    return { number };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SettingsValidationError(
      "pr: expected a positive PR number or GitHub PR URL (https://github.com/<owner>/<repo>/pull/<number>)",
    );
  }
  const host = url.hostname.toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:") || (host !== "github.com" && host !== "www.github.com")) {
    throw new SettingsValidationError("pr: URL must point to github.com");
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 4 || segments[2] !== "pull") {
    throw new SettingsValidationError(
      "pr: expected GitHub PR URL (https://github.com/<owner>/<repo>/pull/<number>)",
    );
  }
  const [owner, repo, , rawNumber] = segments as [string, string, string, string];
  if (!GITHUB_NAME_RE.test(owner) || !GITHUB_NAME_RE.test(repo)) {
    throw new SettingsValidationError("pr: invalid GitHub repository in URL");
  }
  if (!/^[1-9]\d*$/.test(rawNumber)) {
    throw new SettingsValidationError("pr: PR number must be a positive integer");
  }
  const number = Number(rawNumber);
  if (!Number.isSafeInteger(number)) {
    throw new SettingsValidationError("pr: number is too large");
  }
  return {
    number,
    owner,
    repo,
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
  };
}

export interface PrReviewLabelResolution {
  matched: boolean;
  triggerLabels: string[];
}

export function resolvePrReviewTriggerLabels(
  prReviewLabel: string,
  prLabels: readonly string[],
): PrReviewLabelResolution {
  const target = prReviewLabel.trim().toLowerCase();
  if (target.length === 0) return { matched: false, triggerLabels: [] };
  const triggerLabels: string[] = [];
  for (const raw of prLabels) {
    const label = raw.trim();
    if (label.length === 0 || label.toLowerCase() !== target) continue;
    triggerLabels.push(label);
    break;
  }
  return { matched: triggerLabels.length > 0, triggerLabels };
}

const CreatePrReviewItemInputSchema = v.strictObject({
  pr: v.union([v.string(), v.pipe(v.number(), v.integer(), v.minValue(1))]),
  project: v.optional(v.string()),
  allowFork: v.optional(v.boolean()),
  settings: v.optional(v.unknown()),
});

export interface ParsedCreatePrReviewItemInput {
  pr: string;
  project?: string;
  allowFork?: boolean;
  settings?: SettingsOverride;
}

export function parseCreatePrReviewItemInput(input: unknown): ParsedCreatePrReviewItemInput {
  const parsed = parseContract(CreatePrReviewItemInputSchema, input, "pr review item");
  const pr = typeof parsed.pr === "number" ? String(parsed.pr) : parsed.pr.trim();
  parsePullRequestReference(pr);

  let project: string | undefined;
  if (parsed.project !== undefined) {
    project = parsed.project.trim();
    if (project.length === 0) {
      throw new SettingsValidationError("project: must not be empty");
    }
  }
  const settings = parseItemSettingsValue(parsed.settings);

  return {
    pr,
    ...(project ? { project } : {}),
    ...(parsed.allowFork !== undefined ? { allowFork: parsed.allowFork } : {}),
    ...(settings ? { settings } : {}),
  };
}
