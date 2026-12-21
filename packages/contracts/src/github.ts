import * as v from "valibot";
import { parseContract } from "./parse";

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
});

export type PullRequestView = v.InferOutput<typeof PullRequestViewSchema>;

export function parsePullRequestView(input: unknown): PullRequestView {
  return parseContract(PullRequestViewSchema, input, "gh pr view");
}
