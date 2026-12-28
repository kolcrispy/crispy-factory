import * as v from "valibot";
import { parseContract } from "./parse";
import { ThinkingLevelSchema } from "./settings";

export const JsonRpcIdSchema = v.union([v.string(), v.number()]);
export type JsonRpcId = v.InferOutput<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = v.object({
  jsonrpc: v.literal("2.0"),
  id: JsonRpcIdSchema,
  method: v.string(),
  params: v.optional(v.unknown()),
});

export const JsonRpcNotificationSchema = v.object({
  jsonrpc: v.literal("2.0"),
  method: v.string(),
  params: v.optional(v.unknown()),
});

export type JsonRpcRequest = v.InferOutput<typeof JsonRpcRequestSchema>;
export type JsonRpcNotification = v.InferOutput<typeof JsonRpcNotificationSchema>;

export const JsonRpcErrorSchema = v.object({
  code: v.number(),
  message: v.string(),
  data: v.optional(v.unknown()),
});

export const JsonRpcResponseSchema = v.union([
  v.object({
    jsonrpc: v.literal("2.0"),
    id: JsonRpcIdSchema,
    result: v.unknown(),
  }),
  v.object({
    jsonrpc: v.literal("2.0"),
    id: JsonRpcIdSchema,
    error: JsonRpcErrorSchema,
  }),
]);

export type JsonRpcResponse = v.InferOutput<typeof JsonRpcResponseSchema>;

export const AgentProviderSchema = v.picklist(["antigravity", "omp"]);
export type AgentProvider = v.InferOutput<typeof AgentProviderSchema>;

export const ModelChoiceSchema = v.object({
  value: v.string(),
  name: v.string(),
  current: v.boolean(),
});
export type ModelChoice = v.InferOutput<typeof ModelChoiceSchema>;

export const ThinkingLevelsSchema = v.object({
  options: v.array(v.string()),
  current: v.nullable(v.string()),
});
export type ThinkingLevels = v.InferOutput<typeof ThinkingLevelsSchema>;

export const ProviderModelsSchema = v.object({
  id: AgentProviderSchema,
  installed: v.boolean(),
  models: v.array(ModelChoiceSchema),
  thinkingLevels: ThinkingLevelsSchema,
  error: v.optional(v.string()),
});
export type ProviderModels = v.InferOutput<typeof ProviderModelsSchema>;

export const ProvidersModelsParamsSchema = v.strictObject({
  provider: v.optional(AgentProviderSchema),
});
export type ProvidersModelsParams = v.InferOutput<typeof ProvidersModelsParamsSchema>;

export const ProvidersModelsResultSchema = v.object({
  providers: v.array(ProviderModelsSchema),
});
export type ProvidersModelsResult = v.InferOutput<typeof ProvidersModelsResultSchema>;

export const ProvidersListParamsSchema = v.strictObject({});

export const ProviderInfoSchema = v.object({
  id: v.string(),
  command: v.string(),
  installed: v.boolean(),
});

export type ProviderInfo = v.InferOutput<typeof ProviderInfoSchema>;

export const ProvidersListResultSchema = v.object({
  providers: v.array(ProviderInfoSchema),
});

export type ProvidersListResult = v.InferOutput<typeof ProvidersListResultSchema>;

export const ProjectInspectParamsSchema = v.strictObject({
  path: v.pipe(v.string(), v.minLength(1)),
});

export type ProjectInspectParams = v.InferOutput<typeof ProjectInspectParamsSchema>;

export const ProjectInspectResultSchema = v.object({
  isGit: v.boolean(),
  remoteUrl: v.nullable(v.string()),
  defaultBranch: v.optional(v.string()),
});

export type ProjectInspectResult = v.InferOutput<typeof ProjectInspectResultSchema>;

export const WorktreeEnsureParamsSchema = v.object({
  repoPath: v.pipe(v.string(), v.minLength(1)),
  worktreePath: v.pipe(v.string(), v.minLength(1)),
  mode: v.picklist(["new", "existing", "detached"]),
  branch: v.optional(v.string()),
  baseRef: v.optional(v.string()),
  commit: v.optional(v.string()),
  fetch: v.optional(v.boolean()),
});

export type WorktreeEnsureParams = v.InferOutput<typeof WorktreeEnsureParamsSchema>;

export const WorktreeEnsureResultSchema = v.object({
  worktreePath: v.string(),
  branch: v.string(),
  headSha: v.string(),
});

export type WorktreeEnsureResult = v.InferOutput<typeof WorktreeEnsureResultSchema>;

export const WorktreeRemoveParamsSchema = v.object({
  repoPath: v.pipe(v.string(), v.minLength(1)),
  worktreePath: v.pipe(v.string(), v.minLength(1)),
  force: v.optional(v.boolean()),
  prune: v.optional(v.boolean()),
});

export type WorktreeRemoveParams = v.InferOutput<typeof WorktreeRemoveParamsSchema>;

export const WorktreeRemoveResultSchema = v.object({
  removed: v.boolean(),
});

export type WorktreeRemoveResult = v.InferOutput<typeof WorktreeRemoveResultSchema>;

export const GitSnapshotParamsSchema = v.object({
  worktreePath: v.pipe(v.string(), v.minLength(1)),
  baseBranch: v.pipe(v.string(), v.minLength(1)),
  commitMessage: v.pipe(v.string(), v.minLength(1)),
});

export type GitSnapshotParams = v.InferOutput<typeof GitSnapshotParamsSchema>;

export const GitSnapshotResultSchema = v.object({
  headSha: v.string(),
  committed: v.boolean(),
  baseSha: v.string(),
  changedFiles: v.number(),
});

export type GitSnapshotResult = v.InferOutput<typeof GitSnapshotResultSchema>;

export const GitPushParamsSchema = v.object({
  worktreePath: v.pipe(v.string(), v.minLength(1)),
  branch: v.pipe(v.string(), v.minLength(1)),
  headSha: v.pipe(v.string(), v.minLength(1)),
});

export type GitPushParams = v.InferOutput<typeof GitPushParamsSchema>;

export const GitPushResultSchema = v.object({
  pushed: v.boolean(),
  headSha: v.string(),
});

export type GitPushResult = v.InferOutput<typeof GitPushResultSchema>;

export const GitFetchParamsSchema = v.object({
  repoPath: v.pipe(v.string(), v.minLength(1)),
  remote: v.optional(v.string()),
  ref: v.optional(v.string()),
});

export type GitFetchParams = v.InferOutput<typeof GitFetchParamsSchema>;

export const GitFetchResultSchema = v.object({
  ok: v.boolean(),
});

export type GitFetchResult = v.InferOutput<typeof GitFetchResultSchema>;

export const GitMergeBaseParamsSchema = v.object({
  repoPath: v.pipe(v.string(), v.minLength(1)),
  worktreePath: v.pipe(v.string(), v.minLength(1)),
  branch: v.pipe(v.string(), v.minLength(1)),
  baseBranch: v.pipe(v.string(), v.minLength(1)),
});

export type GitMergeBaseParams = v.InferOutput<typeof GitMergeBaseParamsSchema>;

export const GitMergeBaseResultSchema = v.object({
  status: v.picklist(["up_to_date", "merged", "conflict"]),
  headSha: v.string(),
  conflictedFiles: v.array(v.string()),
});

export type GitMergeBaseResult = v.InferOutput<typeof GitMergeBaseResultSchema>;

export const SessionConfigValueSchema = v.object({
  requested: v.string(),
  applied: v.nullable(v.string()),
});
export type SessionConfigValue = v.InferOutput<typeof SessionConfigValueSchema>;

export const SessionAppliedConfigSchema = v.object({
  model: v.optional(SessionConfigValueSchema),
  thinking: v.optional(SessionConfigValueSchema),
  warnings: v.array(v.string()),
});
export type SessionAppliedConfig = v.InferOutput<typeof SessionAppliedConfigSchema>;

export const SessionStartParamsSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1)),
  provider: AgentProviderSchema,
  cwd: v.pipe(v.string(), v.minLength(1)),
  mcpServers: v.optional(v.array(v.unknown())),
  model: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
  thinking: v.optional(ThinkingLevelSchema),
});

export type SessionStartParams = v.InferOutput<typeof SessionStartParamsSchema>;

export const SessionStartResultSchema = v.object({
  acpSessionId: v.string(),
  appliedConfig: v.optional(SessionAppliedConfigSchema),
});

export type SessionStartResult = v.InferOutput<typeof SessionStartResultSchema>;

export const SessionPromptParamsSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1)),
  text: v.string(),
});

export type SessionPromptParams = v.InferOutput<typeof SessionPromptParamsSchema>;

export const SessionPromptResultSchema = v.object({
  accepted: v.boolean(),
});

export type SessionPromptResult = v.InferOutput<typeof SessionPromptResultSchema>;

export const SessionIdParamsSchema = v.strictObject({
  sessionId: v.pipe(v.string(), v.minLength(1)),
});

export type SessionIdParams = v.InferOutput<typeof SessionIdParamsSchema>;

export const SessionOkResultSchema = v.object({
  ok: v.boolean(),
});

export type SessionOkResult = v.InferOutput<typeof SessionOkResultSchema>;

export const SessionStatusSchema = v.picklist(["starting", "busy", "idle", "failed", "closed"]);
export type SessionStatus = v.InferOutput<typeof SessionStatusSchema>;

export const SessionUpdateNotificationParamsSchema = v.object({
  sessionId: v.string(),
  update: v.unknown(),
});

export type SessionUpdateNotificationParams = v.InferOutput<typeof SessionUpdateNotificationParamsSchema>;

export const SessionStateNotificationParamsSchema = v.object({
  sessionId: v.string(),
  status: SessionStatusSchema,
});

export type SessionStateNotificationParams = v.InferOutput<typeof SessionStateNotificationParamsSchema>;

export const SessionTurnEndNotificationParamsSchema = v.object({
  sessionId: v.string(),
  stopReason: v.string(),
  error: v.optional(v.string()),
});

export type SessionTurnEndNotificationParams = v.InferOutput<typeof SessionTurnEndNotificationParamsSchema>;

const RunnerIncomingSchema = v.union([JsonRpcRequestSchema, JsonRpcNotificationSchema]);

export function parseRunnerIncoming(input: unknown): JsonRpcRequest | JsonRpcNotification {
  return parseContract(RunnerIncomingSchema, input, "JSON-RPC message");
}

export function parseJsonRpcResponse(input: unknown): JsonRpcResponse {
  return parseContract(JsonRpcResponseSchema, input, "JSON-RPC response");
}

export function parseProvidersListParams(input: unknown): Record<string, never> {
  return parseContract(ProvidersListParamsSchema, input ?? {}, "providers.list params");
}

export function parseProvidersListResult(input: unknown): ProvidersListResult {
  return parseContract(ProvidersListResultSchema, input, "providers.list result");
}

export function parseProvidersModelsParams(input: unknown): ProvidersModelsParams {
  return parseContract(ProvidersModelsParamsSchema, input ?? {}, "providers.models params");
}

export function parseProvidersModelsResult(input: unknown): ProvidersModelsResult {
  return parseContract(ProvidersModelsResultSchema, input, "providers.models result");
}

export function parseProjectInspectParams(input: unknown): ProjectInspectParams {
  return parseContract(ProjectInspectParamsSchema, input, "project.inspect params");
}

export function parseProjectInspectResult(input: unknown): ProjectInspectResult {
  return parseContract(ProjectInspectResultSchema, input, "project.inspect result");
}

export function parseJsonRpcNotification(input: unknown): JsonRpcNotification {
  return parseContract(JsonRpcNotificationSchema, input, "JSON-RPC notification");
}

export function parseWorktreeEnsureParams(input: unknown): WorktreeEnsureParams {
  return parseContract(WorktreeEnsureParamsSchema, input, "worktree.ensure params");
}

export function parseWorktreeEnsureResult(input: unknown): WorktreeEnsureResult {
  return parseContract(WorktreeEnsureResultSchema, input, "worktree.ensure result");
}

export function parseWorktreeRemoveParams(input: unknown): WorktreeRemoveParams {
  return parseContract(WorktreeRemoveParamsSchema, input, "worktree.remove params");
}

export function parseWorktreeRemoveResult(input: unknown): WorktreeRemoveResult {
  return parseContract(WorktreeRemoveResultSchema, input, "worktree.remove result");
}

export function parseGitSnapshotParams(input: unknown): GitSnapshotParams {
  return parseContract(GitSnapshotParamsSchema, input, "git.snapshot params");
}

export function parseGitSnapshotResult(input: unknown): GitSnapshotResult {
  return parseContract(GitSnapshotResultSchema, input, "git.snapshot result");
}

export function parseGitPushParams(input: unknown): GitPushParams {
  return parseContract(GitPushParamsSchema, input, "git.push params");
}

export function parseGitPushResult(input: unknown): GitPushResult {
  return parseContract(GitPushResultSchema, input, "git.push result");
}

export function parseGitFetchParams(input: unknown): GitFetchParams {
  return parseContract(GitFetchParamsSchema, input, "git.fetch params");
}

export function parseGitFetchResult(input: unknown): GitFetchResult {
  return parseContract(GitFetchResultSchema, input, "git.fetch result");
}

export function parseGitMergeBaseParams(input: unknown): GitMergeBaseParams {
  return parseContract(GitMergeBaseParamsSchema, input, "git.mergeBase params");
}

export function parseGitMergeBaseResult(input: unknown): GitMergeBaseResult {
  return parseContract(GitMergeBaseResultSchema, input, "git.mergeBase result");
}

export function parseSessionStartParams(input: unknown): SessionStartParams {
  return parseContract(SessionStartParamsSchema, input, "session.start params");
}

export function parseSessionStartResult(input: unknown): SessionStartResult {
  return parseContract(SessionStartResultSchema, input, "session.start result");
}

export function parseSessionPromptParams(input: unknown): SessionPromptParams {
  return parseContract(SessionPromptParamsSchema, input, "session.prompt params");
}

export function parseSessionPromptResult(input: unknown): SessionPromptResult {
  return parseContract(SessionPromptResultSchema, input, "session.prompt result");
}

export function parseSessionIdParams(input: unknown): SessionIdParams {
  return parseContract(SessionIdParamsSchema, input, "session params");
}

export function parseSessionOkResult(input: unknown): SessionOkResult {
  return parseContract(SessionOkResultSchema, input, "session result");
}

export function parseSessionUpdateNotificationParams(input: unknown): SessionUpdateNotificationParams {
  return parseContract(SessionUpdateNotificationParamsSchema, input, "session.update params");
}

export function parseSessionStateNotificationParams(input: unknown): SessionStateNotificationParams {
  return parseContract(SessionStateNotificationParamsSchema, input, "session.state params");
}

export function parseSessionTurnEndNotificationParams(input: unknown): SessionTurnEndNotificationParams {
  return parseContract(SessionTurnEndNotificationParamsSchema, input, "session.turnEnd params");
}
