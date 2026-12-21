import * as v from "valibot";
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
