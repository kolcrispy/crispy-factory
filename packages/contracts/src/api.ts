import * as v from "valibot";
import {
  IssueLabelCleanupStatusSchema,
  ItemSourceSchema,
  ItemStageSchema,
  ItemTypeSchema,
} from "./item";
import { parseContract } from "./parse";
import { SettingsValidationError } from "./settings";

export const ServerFileSchema = v.object({
  url: v.pipe(v.string(), v.url()),
  token: v.pipe(v.string(), v.minLength(32)),
});

export type ServerFile = v.InferOutput<typeof ServerFileSchema>;

export function parseServerFile(input: unknown): ServerFile {
  const result = v.safeParse(ServerFileSchema, input);
  if (!result.success) {
    const message = result.issues.map((issue) => issue.message).join("; ");
    throw new SettingsValidationError(`Invalid server.json: ${message}`);
  }
  return result.output;
}

export const StatusResponseSchema = v.object({
  server: v.object({ url: v.string() }),
  tick: v.object({
    lastAt: v.nullable(v.string()),
    lastError: v.nullable(v.string()),
  }),
  runner: v.object({
    ok: v.boolean(),
    providers: v.array(v.string()),
  }),
  projects: v.array(
    v.object({
      slug: v.string(),
      activeItems: v.number(),
      queued: v.number(),
      blocked: v.number(),
    }),
  ),
});

export type StatusResponse = v.InferOutput<typeof StatusResponseSchema>;

export const ErrorResponseSchema = v.object({
  error: v.object({
    code: v.string(),
    message: v.string(),
  }),
});

export type ErrorResponse = v.InferOutput<typeof ErrorResponseSchema>;

export function parseErrorResponse(input: unknown): ErrorResponse {
  const result = v.safeParse(ErrorResponseSchema, input);
  if (!result.success) {
    const message = result.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Invalid error response: ${message}`);
  }
  return result.output;
}

export function parseStatusResponse(input: unknown): StatusResponse {
  const result = v.safeParse(StatusResponseSchema, input);
  if (!result.success) {
    const message = result.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Invalid status response: ${message}`);
  }
  return result.output;
}

const nullableString = v.nullable(v.string());
const nullableNumber = v.nullable(v.number());
const jsonRecord = v.record(v.string(), v.unknown());

const ItemSessionDtoSchema = v.object({
  id: v.string(),
  role: v.string(),
  provider: v.string(),
  status: v.string(),
});

export const SessionDtoSchema = v.object({
  id: v.string(),
  role: v.string(),
  provider: v.string(),
  status: v.string(),
  headSha: nullableString,
  startedAt: v.string(),
  lastEventAt: nullableString,
  endedAt: nullableString,
  lastError: nullableString,
});

export type SessionDto = v.InferOutput<typeof SessionDtoSchema>;

export function parseSessionDto(input: unknown): SessionDto {
  return parseContract(SessionDtoSchema, input, "session");
}

export function parseSessionList(input: unknown): SessionDto[] {
  const result = v.safeParse(v.array(SessionDtoSchema), input);
  if (!result.success) throw new SettingsValidationError("Invalid session list response");
  return result.output;
}

export const ProjectDtoSchema = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
  kind: v.picklist(["github", "local"]),
  repoPath: v.string(),
  remoteUrl: v.string(),
  githubOwner: v.string(),
  githubRepo: v.string(),
  defaultBranch: v.string(),
  settingsJson: v.string(),
  settings: jsonRecord,
  archivedAt: nullableString,
  createdAt: v.string(),
  updatedAt: v.string(),
});

export type ProjectDto = v.InferOutput<typeof ProjectDtoSchema>;

export function parseProjectDto(input: unknown): ProjectDto {
  return parseContract(ProjectDtoSchema, input, "project");
}

export const ItemDtoSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  projectSlug: v.string(),
  title: v.string(),
  body: v.string(),
  type: v.nullable(ItemTypeSchema),
  stage: ItemStageSchema,
  source: ItemSourceSchema,
  issueNumber: nullableNumber,
  issueUrl: nullableString,
  issueAuthor: nullableString,
  issueTriggerLabels: v.array(v.string()),
  issueLabelCleanupStatus: v.nullable(IssueLabelCleanupStatusSchema),
  prAuthor: v.optional(nullableString, null),
  prTriggerLabels: v.optional(v.array(v.string()), []),
  prLabelCleanupStatus: v.optional(v.nullable(IssueLabelCleanupStatusSchema), null),
  prReviewPostedHeadSha: v.optional(nullableString, null),
  classificationJson: nullableString,
  settingsJson: v.string(),
  branchName: nullableString,
  headSha: nullableString,
  prNumber: nullableNumber,
  prUrl: nullableString,
  prHeadSha: nullableString,
  prHeadObservedAt: nullableString,
  baseBranch: nullableString,
  specText: nullableString,
  acceptanceJson: v.string(),
  reproductionJson: nullableString,
  builderSummary: nullableString,
  builderFeedback: nullableString,
  reviewJson: nullableString,
  checksJson: v.string(),
  revisionRounds: v.number(),
  mergeFailures: v.number(),
  autoSyncCount: v.number(),
  attempts: v.number(),
  nudges: v.number(),
  resumeAction: nullableString,
  reasonCode: nullableString,
  reason: nullableString,
  note: nullableString,
  mergeSha: nullableString,
  createdAt: v.string(),
  updatedAt: v.string(),
  startedAt: nullableString,
  mergedAt: nullableString,
  finishedAt: nullableString,
  settings: jsonRecord,
  classification: v.unknown(),
  acceptance: v.array(v.unknown()),
  reproduction: v.unknown(),
  review: v.unknown(),
  checks: v.array(v.unknown()),
  sessions: v.optional(v.array(ItemSessionDtoSchema), []),
});

export type ItemDto = v.InferOutput<typeof ItemDtoSchema>;

export function parseItemDto(input: unknown): ItemDto {
  return parseContract(ItemDtoSchema, input, "item");
}

export function parseItemList(input: unknown): ItemDto[] {
  const result = v.safeParse(v.array(ItemDtoSchema), input);
  if (!result.success) throw new SettingsValidationError("Invalid item list response");
  return result.output;
}

export function parseProjectList(input: unknown): ProjectDto[] {
  const result = v.safeParse(v.array(ProjectDtoSchema), input);
  if (!result.success) throw new SettingsValidationError("Invalid project list response");
  return result.output;
}

export const ItemEventDtoSchema = v.object({
  id: v.string(),
  itemId: v.string(),
  seq: v.number(),
  type: v.string(),
  message: v.string(),
  payloadJson: nullableString,
  payload: v.unknown(),
  createdAt: v.string(),
});

export type ItemEventDto = v.InferOutput<typeof ItemEventDtoSchema>;

export function parseItemEvents(input: unknown): ItemEventDto[] {
  const result = v.safeParse(v.array(ItemEventDtoSchema), input);
  if (!result.success) throw new SettingsValidationError("Invalid item events response");
  return result.output;
}

export const SessionEventDtoSchema = v.object({
  id: v.string(),
  sessionId: v.string(),
  seq: v.number(),
  type: v.string(),
  payloadJson: v.string(),
  payload: v.unknown(),
  createdAt: v.string(),
});

export type SessionEventDto = v.InferOutput<typeof SessionEventDtoSchema>;

export function parseSessionEvents(input: unknown): SessionEventDto[] {
  const result = v.safeParse(v.array(SessionEventDtoSchema), input);
  if (!result.success) throw new SettingsValidationError("Invalid session events response");
  return result.output;
}

export const TickResponseSchema = v.object({
  lastAt: nullableString,
  lastError: nullableString,
});

export type TickResponse = v.InferOutput<typeof TickResponseSchema>;

export function parseTickResponse(input: unknown): TickResponse {
  return parseContract(TickResponseSchema, input, "tick response");
}
