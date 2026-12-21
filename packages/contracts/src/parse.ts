import * as v from "valibot";
import { SettingsValidationError } from "./settings";

function describeIssues(issues: readonly v.BaseIssue<unknown>[]): string {
  return issues
    .map((issue) => {
      const path = issue.path
        ?.map((item) => String(item.key))
        .filter((key) => key.length > 0)
        .join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export function parseContract<TSchema extends v.GenericSchema>(
  schema: TSchema,
  value: unknown,
  context: string,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, value);
  if (result.success) return result.output;
  throw new SettingsValidationError(`${context}: ${describeIssues(result.issues)}`);
}
