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
