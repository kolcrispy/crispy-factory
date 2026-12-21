#!/usr/bin/env bun
// Minimal stdio-to-HTTP MCP bridge used when a provider rejects HTTP MCP server configs.

const url = process.argv[2];
if (!url) {
  console.error("Usage: mcp-http-bridge.ts <url>");
  process.exit(2);
}
const bridgeUrl: string = url;
const authorization = process.env.CRISPY_MCP_AUTHORIZATION;
let sessionId: string | null = null;

function writeLine(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function forward(message: { id?: unknown }): Promise<void> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (authorization) headers.authorization = authorization;
  if (sessionId) headers["mcp-session-id"] = sessionId;

  try {
    const response = await fetch(bridgeUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    });
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession) sessionId = returnedSession;
    const contentType = response.headers.get("content-type") ?? "";
    const body = await response.text();
    if (body.trim().length === 0) return;

    const payloads: string[] = [];
    if (contentType.includes("text/event-stream")) {
      for (const line of body.split(/\r?\n/)) {
        if (line.startsWith("data:")) payloads.push(line.slice(5).trim());
      }
    } else {
      payloads.push(body.trim());
    }
    for (const payload of payloads) {
      if (!payload) continue;
      try {
        writeLine(JSON.parse(payload));
      } catch {
        // Ignore non-JSON SSE frames.
      }
    }
  } catch (error) {
    if (message.id !== undefined) {
      writeLine({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

const decoder = new TextDecoder();
const reader = Bun.stdin.stream().getReader();
let buffer = "";
const queue: Array<Promise<void>> = [];

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let newlineIndex = buffer.indexOf("\n");
  while (newlineIndex >= 0) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (line.length > 0) {
      try {
        const message = JSON.parse(line) as { id?: unknown };
        queue.push(forward(message));
      } catch {
        // Ignore invalid JSON lines.
      }
    }
    newlineIndex = buffer.indexOf("\n");
  }
}

await Promise.all(queue);
