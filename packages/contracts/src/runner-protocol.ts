import * as v from "valibot";
import { parseContract } from "./parse";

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

export function parseProjectInspectParams(input: unknown): ProjectInspectParams {
  return parseContract(ProjectInspectParamsSchema, input, "project.inspect params");
}

export function parseProjectInspectResult(input: unknown): ProjectInspectResult {
  return parseContract(ProjectInspectResultSchema, input, "project.inspect result");
}
