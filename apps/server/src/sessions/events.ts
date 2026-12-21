export const SESSION_EVENT_MAX_CHARS = 20_000;
export const SESSION_EVENT_MAX_COUNT = 2_000;

const SENSITIVE_KEY_RE = /authorization|token|secret|password|api[-_]?key|cookie/i;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const GH_TOKEN_RE = /(gh[pousr]_|github_pat_)[A-Za-z0-9_*.-]+/gi;

export function sanitizeSessionPayload(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return value.replace(BEARER_RE, "$1[redacted]").replace(GH_TOKEN_RE, "[redacted]");
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSessionPayload(item, seen));
  }

  const record = value as Record<string, unknown>;
  const pairName = typeof record.name === "string" ? record.name : null;
  if (pairName && SENSITIVE_KEY_RE.test(pairName)) {
    return "[redacted]";
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    sanitized[key] = sanitizeSessionPayload(child, seen);
  }
  return sanitized;
}

export function formatSessionEventPayload(
  eventType: string,
  payload: unknown,
  maxChars = SESSION_EVENT_MAX_CHARS,
): { type: string; payloadJson: string } {
  const sanitized = sanitizeSessionPayload(payload);
  let json: string;
  try {
    json = JSON.stringify(sanitized) ?? "null";
  } catch {
    json = JSON.stringify({ type: "unserializable" });
  }

  if (json.length <= maxChars) {
    return { type: eventType, payloadJson: json };
  }

  const metadata = {
    truncated: true,
    originalType: eventType,
    originalLength: json.length,
    preview: "",
  };
  const overhead = JSON.stringify(metadata).length;
  // Preview is embedded as a JSON string, so reserve roughly twice its raw length for escaping.
  const previewBudget = Math.max(0, Math.floor((maxChars - overhead) / 2) - 16);
  let payloadJson = JSON.stringify({ ...metadata, preview: json.slice(0, previewBudget) });
  if (payloadJson.length > maxChars) {
    payloadJson = JSON.stringify({
      truncated: true,
      originalType: eventType,
      originalLength: json.length,
      preview: "",
    });
  }
  return { type: "truncated", payloadJson };
}
