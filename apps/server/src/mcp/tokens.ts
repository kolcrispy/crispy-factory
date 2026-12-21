import { randomBytes } from "node:crypto";
import type { AgentProvider } from "@crispy-factory/contracts";

export type SessionRole = "builder" | "reviewer";

export interface McpSessionContext {
  token: string;
  sessionId: string;
  itemId: string | null;
  projectId: string;
  role: SessionRole;
  provider: AgentProvider;
  issuedAt: number;
}

export class McpTokenRegistry {
  private readonly tokens = new Map<string, McpSessionContext>();
  private readonly tokenBySession = new Map<string, string>();

  issue(input: Omit<McpSessionContext, "token" | "issuedAt">): McpSessionContext {
    this.revokeSession(input.sessionId);
    const token = randomBytes(32).toString("hex");
    const context: McpSessionContext = { ...input, token, issuedAt: Date.now() };
    this.tokens.set(token, context);
    this.tokenBySession.set(input.sessionId, token);
    return context;
  }

  resolve(token: string): McpSessionContext | null {
    return this.tokens.get(token) ?? null;
  }

  revokeSession(sessionId: string): void {
    const token = this.tokenBySession.get(sessionId);
    if (!token) return;
    this.tokenBySession.delete(sessionId);
    this.tokens.delete(token);
  }

  revokeToken(token: string): void {
    const context = this.tokens.get(token);
    if (!context) return;
    this.tokens.delete(token);
    if (this.tokenBySession.get(context.sessionId) === token) {
      this.tokenBySession.delete(context.sessionId);
    }
  }

  get size(): number {
    return this.tokens.size;
  }
}
