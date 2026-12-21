import * as v from "valibot";
import { parseContract } from "./parse";
import { SettingsValidationError } from "./settings";

export const PROJECT_KINDS = ["github", "local"] as const;
export type ProjectKind = (typeof PROJECT_KINDS)[number];

export const PROJECT_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const GITHUB_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function isValidSlug(value: string): boolean {
  return PROJECT_SLUG_RE.test(value);
}

const optionalNameFields = {
  slug: v.optional(v.string()),
  name: v.optional(v.string()),
};

export const CreateProjectInputSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("github"),
    repo: v.string(),
    ...optionalNameFields,
  }),
  v.strictObject({
    kind: v.literal("local"),
    path: v.string(),
    ...optionalNameFields,
  }),
]);

export type ParsedCreateProjectInput =
  | {
    kind: "github";
    repo: string;
    owner: string;
    repoName: string;
    slug?: string;
    name?: string;
  }
  | {
    kind: "local";
    path: string;
    slug?: string;
    name?: string;
  };

function parseOptionalSlug(slug: string | undefined): string | undefined {
  if (slug === undefined) return undefined;
  const trimmed = slug.trim();
  if (!isValidSlug(trimmed)) {
    throw new SettingsValidationError(
      "slug: must be lowercase letters, digits, and hyphens (for example my-repo)",
    );
  }
  return trimmed;
}

function parseOptionalName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new SettingsValidationError("name: must not be empty");
  }
  return trimmed;
}

export function parseCreateProjectInput(input: unknown): ParsedCreateProjectInput {
  const parsed = parseContract(CreateProjectInputSchema, input, "project");
  const slug = parseOptionalSlug(parsed.slug);
  const name = parseOptionalName(parsed.name);

  if (parsed.kind === "github") {
    const repo = parsed.repo.trim();
    if (!GITHUB_REPO_RE.test(repo)) {
      throw new SettingsValidationError("repo: expected owner/repo");
    }
    const [owner, repoName] = repo.split("/") as [string, string];
    return { kind: "github", repo, owner, repoName, ...(slug ? { slug } : {}), ...(name ? { name } : {}) };
  }

  const path = parsed.path.trim();
  if (path.length === 0) {
    throw new SettingsValidationError("path: must not be empty");
  }
  return { kind: "local", path, ...(slug ? { slug } : {}), ...(name ? { name } : {}) };
}

export const GithubRepoMetadataSchema = v.object({
  nameWithOwner: v.string(),
  defaultBranchRef: v.object({
    name: v.string(),
  }),
  url: v.string(),
});

export type GithubRepoMetadata = v.InferOutput<typeof GithubRepoMetadataSchema>;

export function parseGithubRepoMetadata(input: unknown): GithubRepoMetadata {
  const metadata = parseContract(GithubRepoMetadataSchema, input, "gh repo view");
  if (!GITHUB_REPO_RE.test(metadata.nameWithOwner)) {
    throw new SettingsValidationError(`gh repo view: unexpected repository name ${metadata.nameWithOwner}`);
  }
  return metadata;
}

export interface GithubRemote {
  owner: string;
  repo: string;
}

export function parseGithubRemote(remoteUrl: string): GithubRemote | null {
  const trimmed = remoteUrl.trim();
  let match = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (!match) {
    match = /^(?:https?|ssh):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  }
  if (!match?.[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}
