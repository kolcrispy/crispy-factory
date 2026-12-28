import {
  SettingsValidationError,
  parseFinishArgs,
  parseGitSnapshotResult,
  parseReportReproductionArgs,
  parseSubmitAnalysisArgs,
  parseSubmitReviewArgs,
} from "@crispy-factory/contracts";
import type { Item, PrismaClient, Project, Session } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir } from "../config";
import { appendItemEvent } from "../db/items";
import {
  clearEvidenceManifest,
  saveEvidenceManifest,
  validateSubmittedEvidence,
} from "../factory/evidence";
import { closeReviewerSession } from "../factory/reviewer-session";
import { buildSnapshotCommitMessage } from "../github/pr";
import {
  ANALYSIS_IMPLEMENT_NEXT,
  ANALYSIS_REJECTED_NEXT,
  REPRODUCTION_RECORDED_NEXT,
  REPRODUCTION_REJECTED_NEXT,
} from "../prompts/builder";
import type { McpSessionContext, McpTokenRegistry, SessionRole } from "./tokens";

export interface McpRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export interface McpTicker {
  scheduleTick(delayMs?: number): void;
  runExclusive<T>(work: () => Promise<T>): Promise<T>;
  returnToBuilder?(itemId: string): Promise<void>;
}

export interface McpServerContext {
  prisma: PrismaClient;
  runner: McpRunner;
  ticker: McpTicker;
  tokens: McpTokenRegistry;
  home: string;
  version: string;
}

class ToolError extends Error {
  override name = "ToolError";
}

class ProtocolError extends Error {
  override name = "ProtocolError";
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const STRING_OR_OMIT = { type: "string" };
const STRING_ARRAY_500 = { type: "array", maxItems: 20, items: { type: "string", maxLength: 500 } };
const STRING_ARRAY_2000 = { type: "array", maxItems: 20, items: { type: "string", maxLength: 2000 } };

const TOOL_DEFINITIONS: Record<string, McpToolDefinition> = {
  crispy_report_reproduction: {
    name: "crispy_report_reproduction",
    description: "Report whether the bug was reproduced, with a short summary and optional probe details.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["reproduced", "summary"],
      properties: {
        reproduced: { type: "boolean" },
        summary: { type: "string", minLength: 1, maxLength: 4000 },
        steps: { ...STRING_OR_OMIT, maxLength: 12000 },
        testPath: { ...STRING_OR_OMIT, maxLength: 1000 },
        evidence: { ...STRING_OR_OMIT, maxLength: 20000 },
      },
    },
  },
  crispy_submit_analysis: {
    name: "crispy_submit_analysis",
    description: "Submit the feature analysis decision, with spec and acceptance criteria when implementing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["decision", "summary"],
      properties: {
        decision: { type: "string", enum: ["implement", "already_done", "needs_info", "out_of_scope"] },
        summary: { type: "string", minLength: 1, maxLength: 4000 },
        spec: { ...STRING_OR_OMIT, maxLength: 20000 },
        acceptanceCriteria: STRING_ARRAY_500,
      },
    },
  },
  crispy_finish: {
    name: "crispy_finish",
    description:
      "Finish the builder turn. done snapshots the worktree for review; blocked stops with a reason. Optional evidence on done: verification notes and images saved in the Evidence dir.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["outcome", "summary"],
      properties: {
        outcome: { type: "string", enum: ["done", "blocked"] },
        summary: { type: "string", minLength: 1, maxLength: 4000 },
        reason: { ...STRING_OR_OMIT, maxLength: 2000 },
        evidence: {
          type: "object",
          additionalProperties: false,
          properties: {
            notes: { type: "string", maxLength: 10000 },
            images: {
              type: "array",
              maxItems: 5,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["path", "caption"],
                properties: {
                  path: { type: "string", minLength: 1, maxLength: 1000 },
                  caption: { type: "string", maxLength: 300 },
                },
              },
            },
          },
        },
      },
    },
  },
  crispy_submit_review: {
    name: "crispy_submit_review",
    description: "Submit the independent review verdict for the current reviewed head commit.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["verdict", "headSha"],
      properties: {
        verdict: { type: "string", enum: ["pass", "request_changes"] },
        headSha: { type: "string", pattern: "^[0-9a-fA-F]{40,64}$" },
        summary: { type: "string", maxLength: 20000 },
        findings: STRING_ARRAY_2000,
        securityConcerns: STRING_ARRAY_2000,
      },
    },
  },
};

const TOOL_NAMES_BY_ROLE: Record<SessionRole, string[]> = {
  builder: ["crispy_report_reproduction", "crispy_submit_analysis", "crispy_finish"],
  reviewer: ["crispy_submit_review"],
};

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function sanitizeToolMessage(message: string, home: string): string {
  let text = message.replaceAll(home, "$CRISPY_HOME");
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]");
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

export class McpServer {
  constructor(private readonly ctx: McpServerContext) { }

  async handleHttpRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return jsonResponse(405, { error: { code: "method_not_allowed", message: "Method not allowed" } });
    }

    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return jsonResponse(
        401,
        { error: { code: "unauthorized", message: "Unauthorized" } },
        { "www-authenticate": "Bearer" },
      );
    }
    const token = authorization.slice("Bearer ".length).trim();
    const session = this.ctx.tokens.resolve(token);
    if (!session) {
      return jsonResponse(
        401,
        { error: { code: "unauthorized", message: "Unauthorized" } },
        { "www-authenticate": "Bearer" },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }

    if (Array.isArray(body)) {
      const responses: unknown[] = [];
      for (const message of body) {
        const response = await this.handleMessage(session, message);
        if (response) responses.push(response);
      }
      return responses.length > 0 ? jsonResponse(200, responses) : new Response(null, { status: 202 });
    }

    const response = await this.handleMessage(session, body);
    if (!response) return new Response(null, { status: 202 });
    return jsonResponse(200, response);
  }

  async handleMessage(session: McpSessionContext, message: unknown): Promise<Record<string, unknown> | null> {
    const record = asRecord(message);
    const id =
      record && (typeof record.id === "string" || typeof record.id === "number" || record.id === null)
        ? (record.id as string | number | null)
        : null;
    if (!record || record.jsonrpc !== "2.0" || typeof record.method !== "string") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const isNotification = !("id" in record);
    const method = record.method;
    const params = record.params;
    try {
      if (method === "initialize") {
        const paramsRecord = asRecord(params);
        const requestedVersion =
          paramsRecord && typeof paramsRecord.protocolVersion === "string"
            ? paramsRecord.protocolVersion
            : "2025-03-26";
        if (isNotification) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "crispy-factory", version: this.ctx.version },
          },
        };
      }
      if (method === "notifications/initialized" || isNotification) {
        return null;
      }
      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (method === "tools/list") {
        const tools = TOOL_NAMES_BY_ROLE[session.role].map((name) => TOOL_DEFINITIONS[name]);
        return { jsonrpc: "2.0", id, result: { tools } };
      }
      if (method === "tools/call") {
        const paramsRecord = asRecord(params);
        if (!paramsRecord || typeof paramsRecord.name !== "string") {
          throw new ProtocolError(-32602, "tools/call requires a tool name");
        }
        const result = await this.callTool(session, paramsRecord.name, paramsRecord.arguments);
        return { jsonrpc: "2.0", id, result };
      }
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (error) {
      if (error instanceof ProtocolError) {
        return { jsonrpc: "2.0", id, error: { code: error.code, message: error.message } };
      }
      console.error(`MCP error: ${error instanceof Error ? error.message : String(error)}`);
      return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
    }
  }

  private async callTool(
    session: McpSessionContext,
    name: string,
    rawArguments: unknown,
  ): Promise<Record<string, unknown>> {
    if (!TOOL_NAMES_BY_ROLE[session.role].includes(name)) {
      return toolError(`Tool is not available for this session: ${name}`);
    }
    const args = rawArguments ?? {};
    try {
      let result: Record<string, unknown>;
      if (name === "crispy_report_reproduction") result = await this.reportReproduction(session, args);
      else if (name === "crispy_submit_analysis") result = await this.submitAnalysis(session, args);
      else if (name === "crispy_finish") result = await this.finish(session, args);
      else result = await this.submitReview(session, args);

      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      };
    } catch (error) {
      if (error instanceof ToolError || error instanceof SettingsValidationError) {
        return toolError(sanitizeToolMessage(error.message, this.ctx.home));
      }
      console.error(`MCP tool ${name} error: ${error instanceof Error ? error.message : String(error)}`);
      return toolError("Internal tool error");
    }
  }

  private async loadSessionItem(
    session: McpSessionContext,
    role: SessionRole,
  ): Promise<{ item: Item & { project: Project }; sessionId: string; sessionRow: Session }> {
    if (session.role !== role) {
      throw new ToolError(`Tool requires a ${role} session`);
    }
    if (!session.itemId) {
      throw new ToolError("Session is not bound to an item");
    }
    const sessionRow = await this.ctx.prisma.session.findUnique({ where: { id: session.sessionId } });
    if (
      !sessionRow ||
      sessionRow.itemId !== session.itemId ||
      sessionRow.projectId !== session.projectId
    ) {
      throw new ToolError("Session is not bound to this item");
    }
    if (sessionRow.status === "closed" || sessionRow.status === "failed") {
      throw new ToolError("Session is no longer active");
    }
    const item = await this.ctx.prisma.item.findUnique({
      where: { id: session.itemId },
      include: { project: true },
    });
    if (!item || item.projectId !== session.projectId) {
      throw new ToolError("Item not found for this session");
    }
    return { item, sessionId: sessionRow.id, sessionRow };
  }

  private async reportReproduction(
    session: McpSessionContext,
    rawArgs: unknown,
  ): Promise<Record<string, unknown>> {
    const args = parseReportReproductionArgs(rawArgs);
    return this.ctx.ticker.runExclusive(async () => {
      const { item, sessionId } = await this.loadSessionItem(session, "builder");
      if (item.stage !== "building") throw new ToolError("Item is not in building stage");
      if (item.type !== "bug") throw new ToolError("crispy_report_reproduction is only valid for bug items");
      if (item.reproductionJson) {
        return { recorded: false, next: `Already recorded. ${REPRODUCTION_RECORDED_NEXT}` };
      }

      if (args.reproduced) {
        const reproduction = {
          summary: args.summary,
          ...(args.steps !== undefined ? { steps: args.steps } : {}),
          ...(args.testPath !== undefined ? { testPath: args.testPath } : {}),
          ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
          at: new Date().toISOString(),
        };
        await this.ctx.prisma.$transaction(async (tx) => {
          await tx.item.update({
            where: { id: item.id },
            data: { reproductionJson: JSON.stringify(reproduction) },
          });
          await appendItemEvent(tx, item.id, "reproduction_reported", "Reproduction reported", {
            reproduced: true,
            summary: args.summary,
            sessionId,
          });
        });
        return { recorded: true, next: REPRODUCTION_RECORDED_NEXT };
      }

      const now = new Date();
      await this.ctx.prisma.$transaction(async (tx) => {
        await tx.item.update({
          where: { id: item.id },
          data: {
            stage: "rejected",
            reasonCode: "not_reproduced",
            reason: args.summary,
            finishedAt: now,
            note: null,
          },
        });
        await appendItemEvent(tx, item.id, "rejected", "Rejected: not reproducible", {
          reasonCode: "not_reproduced",
          sessionId,
        });
      });
      this.ctx.ticker.scheduleTick();
      return { recorded: true, next: REPRODUCTION_REJECTED_NEXT };
    });
  }

  private async submitAnalysis(
    session: McpSessionContext,
    rawArgs: unknown,
  ): Promise<Record<string, unknown>> {
    const args = parseSubmitAnalysisArgs(rawArgs);
    return this.ctx.ticker.runExclusive(async () => {
      const { item, sessionId } = await this.loadSessionItem(session, "builder");
      if (item.stage !== "building") throw new ToolError("Item is not in building stage");
      if (item.type !== "feature") throw new ToolError("crispy_submit_analysis is only valid for feature items");
      if (item.specText) throw new ToolError("Feature analysis has already been recorded");

      if (args.decision === "implement") {
        await this.ctx.prisma.$transaction(async (tx) => {
          await tx.item.update({
            where: { id: item.id },
            data: {
              specText: args.spec,
              acceptanceJson: JSON.stringify(args.acceptanceCriteria),
            },
          });
          await appendItemEvent(tx, item.id, "analysis_submitted", "Feature analysis submitted", {
            decision: args.decision,
            acceptanceCriteriaCount: args.acceptanceCriteria.length,
            sessionId,
          });
        });
        return { recorded: true, next: ANALYSIS_IMPLEMENT_NEXT };
      }

      const reasonCode = args.decision;
      const now = new Date();
      await this.ctx.prisma.$transaction(async (tx) => {
        await tx.item.update({
          where: { id: item.id },
          data: {
            stage: "rejected",
            reasonCode,
            reason: args.summary,
            finishedAt: now,
            note: null,
          },
        });
        await appendItemEvent(tx, item.id, "rejected", `Rejected: ${args.decision}`, {
          reasonCode,
          sessionId,
        });
      });
      this.ctx.ticker.scheduleTick();
      return { recorded: true, next: ANALYSIS_REJECTED_NEXT };
    });
  }

  private async finish(session: McpSessionContext, rawArgs: unknown): Promise<Record<string, unknown>> {
    const args = parseFinishArgs(rawArgs);
    if (args.outcome === "blocked") {
      return this.ctx.ticker.runExclusive(async () => {
        const { item, sessionId } = await this.loadSessionItem(session, "builder");
        if (item.stage !== "building") throw new ToolError("Item is not in building stage");
        const now = new Date();
        await this.ctx.prisma.$transaction(async (tx) => {
          await tx.item.update({
            where: { id: item.id },
            data: {
              stage: "blocked",
              reasonCode: "builder_blocked",
              reason: args.reason ?? "",
              resumeAction: "build",
              nudges: 0,
              finishedAt: now,
              note: null,
            },
          });
          await appendItemEvent(tx, item.id, "builder_blocked", "Builder blocked", {
            summary: args.summary,
            sessionId,
          });
        });
        this.ctx.ticker.scheduleTick();
        return { recorded: true };
      });
    }

    return this.ctx.ticker.runExclusive(async () => {
      const { item, sessionId } = await this.loadSessionItem(session, "builder");
      if (item.stage !== "building") throw new ToolError("Item is not in building stage");
      if (item.type === "bug" && !item.reproductionJson) {
        throw new ToolError("Reproduction must be reported with crispy_report_reproduction before finishing");
      }
      if (item.type === "feature" && !item.specText) {
        throw new ToolError("Feature analysis must be submitted with crispy_submit_analysis before finishing");
      }

      const { project } = item;
      const evidenceDir = itemEvidenceDir(this.ctx.home, project.slug, item.id);
      const evidence = validateSubmittedEvidence(evidenceDir, args.evidence);
      const worktreePath = builderWorktreePath(this.ctx.home, project.slug, item.id);
      const baseBranch = item.baseBranch ?? project.defaultBranch;
      let snapshot;
      try {
        const rawResult = await this.ctx.runner.request<unknown>(
          "git.snapshot",
          {
            worktreePath,
            baseBranch,
            commitMessage: buildSnapshotCommitMessage(item),
          },
          120_000,
        );
        snapshot = parseGitSnapshotResult(rawResult);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const sanitized = sanitizeToolMessage(message, this.ctx.home);
        if (sanitized.includes("unresolved_conflicts")) {
          throw new ToolError(sanitized);
        }
        throw new ToolError(`snapshot_failed: ${sanitized}`);
      }
      if (snapshot.changedFiles === 0) {
        throw new ToolError("no_changes: No changes against the base branch");
      }

      try {
        if (evidence.notes || evidence.images.length > 0) {
          saveEvidenceManifest(evidenceDir, {
            headSha: snapshot.headSha,
            ...(evidence.notes ? { notes: evidence.notes } : {}),
            images: evidence.images,
          });
        } else {
          clearEvidenceManifest(evidenceDir);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolError(`evidence_failed: ${sanitizeToolMessage(message, this.ctx.home)}`);
      }

      await this.ctx.prisma.$transaction(async (tx) => {
        await tx.item.update({
          where: { id: item.id },
          data: {
            stage: "reviewing",
            builderSummary: args.summary,
            headSha: snapshot.headSha,
            builderFeedback: null,
            reviewJson: null,
            checksJson: "[]",
            nudges: 0,
            mergeFailures: 0,
            reason: null,
            reasonCode: null,
            resumeAction: null,
            note: null,
            baseBranch,
          },
        });
        await appendItemEvent(
          tx,
          item.id,
          "builder_finished",
          `Builder finished: ${snapshot.headSha} (${snapshot.changedFiles} files changed)`,
          {
            headSha: snapshot.headSha,
            changedFiles: snapshot.changedFiles,
            summary: args.summary,
            evidenceNotes: evidence.notes ? 1 : 0,
            evidenceImages: evidence.images.length,
            sessionId,
          },
        );
      });
      this.ctx.ticker.scheduleTick();
      return { recorded: true, headSha: snapshot.headSha, stage: "reviewing" };
    });
  }

  private async submitReview(
    session: McpSessionContext,
    rawArgs: unknown,
  ): Promise<Record<string, unknown>> {
    const args = parseSubmitReviewArgs(rawArgs);
    return this.ctx.ticker.runExclusive(async () => {
      const { item, sessionId, sessionRow } = await this.loadSessionItem(session, "reviewer");
      if (item.stage !== "reviewing") throw new ToolError("Item is not in reviewing stage");
      if (!item.headSha) throw new ToolError("Item has no head commit to review");
      if (args.headSha !== item.headSha) {
        await closeReviewerSession({
          prisma: this.ctx.prisma,
          runner: this.ctx.runner,
          session: sessionRow,
          repoPath: item.project.repoPath,
          mode: "stop",
          revoke: () => this.ctx.tokens.revokeSession(sessionRow.id),
        });
        await this.ctx.prisma.$transaction(async (tx) => {
          await appendItemEvent(tx, item.id, "review_stale", "Reviewer submitted a stale headSha", {
            headSha: args.headSha,
            currentHeadSha: item.headSha,
            sessionId,
          });
        });
        this.ctx.ticker.scheduleTick();
        throw new ToolError("stale_review: headSha does not match the current item head");
      }
      const at = new Date().toISOString();
      const review = {
        verdict: args.verdict,
        headSha: args.headSha,
        summary: args.summary,
        findings: args.findings,
        securityConcerns: args.securityConcerns,
        provider: session.provider,
        sessionId: session.sessionId,
        at,
        reviewedAt: at,
      };
      await this.ctx.prisma.$transaction(async (tx) => {
        await tx.item.update({
          where: { id: item.id },
          data: {
            reviewJson: JSON.stringify(review),
            ...(item.type === "review" ? { builderFeedback: null } : {}),
          },
        });
        await appendItemEvent(tx, item.id, "review_submitted", `Review verdict: ${args.verdict}`, {
          verdict: args.verdict,
          headSha: args.headSha,
          sessionId,
        });
      });
      await closeReviewerSession({
        prisma: this.ctx.prisma,
        runner: this.ctx.runner,
        session: sessionRow,
        repoPath: item.project.repoPath,
        mode: "stop",
        revoke: () => this.ctx.tokens.revokeSession(sessionRow.id),
      });
      if (args.verdict === "request_changes" && item.type !== "review") {
        await this.ctx.ticker.returnToBuilder?.(item.id);
      }
      this.ctx.ticker.scheduleTick();
      return {
        recorded: true,
        message: args.verdict === "pass" ? "Review recorded." : "Changes requested.",
      };
    });
  }
}

function toolError(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { error: message },
    isError: true,
  };
}
