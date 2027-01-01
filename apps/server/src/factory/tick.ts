import { existsSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseGitMergeBaseResult,
  parseGitPushResult,
  parseWorktreeEnsureResult,
  type FactorySettings,
  type GitMergeBaseResult,
  type ItemStage,
  type PullRequestView,
} from "@crispy-factory/contracts";
import type { Item, PrismaClient, Project, Session } from "@prisma/client";
import { builderWorktreePath, itemEvidenceDir, reviewerWorktreePath } from "../config";
import { appendItemEvent } from "../db/items";
import { getGlobalSettings } from "../db/settings";
import {
  GhError,
  ghCurrentUser,
  ghPrCreate,
  ghPrEdit,
  ghPrListOpen,
  ghPrMerge,
  ghPrReview,
  ghPrReviewComments,
  ghPrReviews,
  ghPrView,
  isSelfPrReviewError,
  type GhPrRestReview,
  type GhPrReviewComment,
  type PrReviewAction,
} from "../github/gh";
import {
  buildPullRequestBody,
  buildPullRequestReviewBody,
  buildPullRequestTitle,
  checkPublishGuard,
  sanitizePrText,
} from "../github/pr";
import { cleanupPendingIssueLabels } from "../operator/issue-cleanup";
import { pollProjectIssues } from "../operator/issue-polling";
import { cleanupPendingPrLabels } from "../operator/pr-cleanup";
import { pollProjectPrReviews } from "../operator/pr-polling";
import { BUILDER_NUDGE_PROMPT, buildBuilderPrompt, resolveBuilderStep } from "../prompts/builder";
import { REVIEWER_NUDGE_PROMPT, buildReviewerPrompt } from "../prompts/reviewer";
import type { SessionService } from "../sessions/service";
import { classifyHeuristic } from "./classify";
import { loadEvidenceManifest, removeEvidenceDir, resolveEvidenceImages } from "./evidence";
import {
  allMergeChecksPass,
  buildFailedCheckFeedback,
  buildPendingMergeChecks,
  buildUnavailableMergeChecks,
  evaluateMergeChecks,
  parseStoredChecks,
  type MergeCheck,
} from "./checks";
import {
  CI_DIAGNOSTICS_MAX_CHARS,
  collectCiDiagnostics,
  formatCiDiagnostics,
  type CiDiagnosticEntry,
} from "./ci-diagnostics";
import { buildHumanPrFeedback, findPendingHumanReviews, parseConsumedPrReviewIds } from "./pr-human-feedback";
import { parseReviewJson, reviewToFeedback, type ReviewRecord } from "./review";
import { closeReviewerSession } from "./reviewer-session";
import { resolveItemSettings, resolveProjectSettings } from "./settings";

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    const release = Promise.withResolvers<void>();
    this.tail = previous.then(() => release.promise);
    await previous;
    try {
      return await work();
    } finally {
      release.resolve();
    }
  }
}

export interface TickStatus {
  lastAt: string | null;
  lastError: string | null;
}

export interface TickRunOptions {
  project?: string;
}

export interface TickRunner {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
}

export interface TickEngineOptions {
  intervalMs?: number;
  home?: string;
  sessionService?: SessionService;
  runner?: TickRunner;
  now?: () => number;
}

interface TurnState {
  hasTurn: boolean;
  ended: boolean;
  startedAt: Date;
}

interface PublishedPullRequest {
  prNumber: number;
  prUrl: string;
  updated: boolean;
  attachmentWarning?: string;
}

const HUMAN_REVIEW_HOLD_NOTE =
  "Waiting for human PR approval on GitHub (reviewDecision: CHANGES_REQUESTED)";

const MAX_AUTO_SYNC = 3;

type AutoSyncOutcome =
  | { status: "merged" | "blocked" | "skipped" | "up_to_date" }
  | { status: "conflict"; conflictedFiles: string[] };

function isOutOfDateMergeError(message: string): boolean {
  return /base branch was modified|not up[- ]to[- ]date|branch is behind|out of date|must be up[- ]to[- ]date/i.test(
    message,
  );
}

function autoSyncConflictFeedback(baseBranch: string, conflictedFiles: string[]): string {
  const files = conflictedFiles.length > 0 ? `: ${conflictedFiles.join(", ")}` : "";
  return (
    `Automatic merge with origin/${baseBranch} failed with merge conflicts${files}. ` +
    `The worktree already has origin/${baseBranch} merged with MERGE_HEAD active. ` +
    `Resolve all conflict markers (<<<<<<<, =======, >>>>>>>), run relevant tests, ` +
    `and call crispy_finish(done) without running git commit, git push, or git merge --abort.`
  ).slice(0, 2000);
}

export interface ReturnToBuilderOptions {
  source?: "checks" | "human_pr_review";
  consumedReviewIds?: string[];
}

export class TickEngine {
  private readonly mutex = new AsyncMutex();
  private readonly intervalMs: number;
  private readonly home: string | undefined;
  private readonly sessionService: SessionService | undefined;
  private readonly runner: TickRunner | undefined;
  private readonly now: () => number;
  private interval: Timer | null = null;
  private scheduleTimer: Timer | null = null;
  private tickRunning = false;
  private tickAgain = false;
  private activeTick: Promise<void> | null = null;
  private readonly publishLocks = new Map<string, Promise<void>>();
  private readonly cleanedItems = new Set<string>();
  private readonly cleanupAttempts = new Map<string, number>();
  private readonly readyEvaluatedThisTick = new Set<string>();
  private readonly humanReviewHoldThisTick = new Set<string>();
  private readonly ciDiagnosticsCache = new Map<string, CiDiagnosticEntry[]>();
  private readonly recordedCiDiagnostics = new Set<string>();
  private readonly lastIssuePollAt = new Map<string, number>();
  private readonly lastPrPollAt = new Map<string, number>();
  private stopped = false;
  private currentStatus: TickStatus = { lastAt: null, lastError: null };

  constructor(
    private readonly prisma: PrismaClient,
    options: TickEngineOptions | number = {},
  ) {
    const resolved = typeof options === "number" ? { intervalMs: options } : options;
    this.intervalMs = resolved.intervalMs ?? 5000;
    this.home = resolved.home;
    this.sessionService = resolved.sessionService;
    this.runner = resolved.runner;
    this.now = resolved.now ?? (() => Date.now());
  }

  getStatus(): TickStatus {
    return { ...this.currentStatus };
  }

  runExclusive<T>(work: () => Promise<T>): Promise<T> {
    return this.mutex.runExclusive(work);
  }

  start(): void {
    this.stopped = false;
    if (this.interval) return;
    this.interval = setInterval(() => {
      void this.runScheduledSafe();
    }, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    if (this.activeTick) {
      await this.activeTick.catch(() => { });
    }
  }

  scheduleTick(delayMs = 0): void {
    if (this.stopped || this.scheduleTimer) return;
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      void this.runScheduledSafe();
    }, delayMs);
  }

  async runTickNow(options: TickRunOptions = {}): Promise<TickStatus> {
    await this.executeExclusive(options.project, true);
    return this.getStatus();
  }

  private async runScheduledSafe(): Promise<void> {
    try {
      await this.runScheduled();
    } catch (error) {
      console.error(`[tick] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async runScheduled(): Promise<void> {
    if (this.tickRunning) {
      this.tickAgain = true;
      return;
    }
    await this.executeExclusive(undefined, false);
  }

  private executeExclusive(projectSlug?: string, forceIssuePoll = false): Promise<void> {
    const run = this.mutex.runExclusive(async () => {
      this.tickRunning = true;
      try {
        await this.execute(projectSlug, forceIssuePoll);
        this.currentStatus = { lastAt: new Date(this.now()).toISOString(), lastError: null };
      } catch (error) {
        this.currentStatus = {
          ...this.currentStatus,
          lastError: error instanceof Error ? error.message : String(error),
        };
        throw error;
      } finally {
        this.tickRunning = false;
        if (this.tickAgain) {
          this.tickAgain = false;
          this.scheduleTick(0);
        }
      }
    });
    this.activeTick = run;
    void run
      .finally(() => {
        if (this.activeTick === run) this.activeTick = null;
      })
      .catch(() => { });
    return run;
  }

  private async execute(projectSlug?: string, forceIssuePoll = false): Promise<void> {
    const projects = await this.prisma.project.findMany({
      where: { archivedAt: null, ...(projectSlug ? { slug: projectSlug } : {}) },
      select: { id: true, slug: true, repoPath: true, defaultBranch: true, settingsJson: true, githubOwner: true, githubRepo: true, name: true, kind: true, remoteUrl: true, createdAt: true, updatedAt: true, archivedAt: true },
      orderBy: { slug: "asc" },
    });
    const globalSettings = await getGlobalSettings(this.prisma);
    this.readyEvaluatedThisTick.clear();
    this.humanReviewHoldThisTick.clear();

    for (const project of projects) {
      const projectSettings = resolveProjectSettings(globalSettings, project);
      await this.processQueued(project);
      if (this.sessionService && this.runner && this.home) {
        await this.processBuilding(project, globalSettings);
        await this.processReviewing(project, globalSettings);
        await this.processReady(project, globalSettings);
        await this.processBlockedWithPr(project, globalSettings);
        await this.processBacklog(project, globalSettings, projectSettings);
      }
      await this.maybePollIssues(project, projectSettings, forceIssuePoll);
      await this.maybePollPrReviews(project, projectSettings, forceIssuePoll);
    }
    await cleanupPendingIssueLabels(this.prisma);
    await cleanupPendingPrLabels(this.prisma);
    if (this.sessionService) await this.closeTerminalSessions();
    if (this.runner && this.home) await this.cleanupMergedItems();
  }

  private async maybePollPrReviews(
    project: Project,
    settings: FactorySettings,
    force: boolean,
  ): Promise<void> {
    if (!settings.prReviewIntakeEnabled) return;
    const now = this.now();
    const last = this.lastPrPollAt.get(project.id);
    const intervalMs = settings.prPollIntervalSeconds * 1000;
    if (!force && last !== undefined && now >= last && now - last < intervalMs) return;
    this.lastPrPollAt.set(project.id, now);
    try {
      await pollProjectPrReviews(this.prisma, project, settings, { refreshAuthUser: force });
    } catch (error) {
      const code = error instanceof GhError ? error.code : "internal_error";
      console.error(`[tick] PR review polling failed for ${project.slug}: ${code}`);
    }
  }

  private async maybePollIssues(
    project: Project,
    settings: FactorySettings,
    force: boolean,
  ): Promise<void> {
    if (!settings.issueIntakeEnabled) return;
    const now = this.now();
    const last = this.lastIssuePollAt.get(project.id);
    const intervalMs = settings.issuePollIntervalSeconds * 1000;
    if (!force && last !== undefined && now >= last && now - last < intervalMs) return;
    this.lastIssuePollAt.set(project.id, now);
    try {
      await pollProjectIssues(this.prisma, project, settings, { refreshAuthUser: force });
    } catch (error) {
      const code = error instanceof GhError ? error.code : "internal_error";
      console.error(`[tick] issue polling failed for ${project.slug}: ${code}`);
    }
  }

  private async processQueued(project: Project): Promise<void> {
    const queued = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "queued" },
      orderBy: { createdAt: "asc" },
    });
    for (const item of queued) {
      const classification = classifyHeuristic(item.title, item.body);
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
        if (!current || current.stage !== "queued") return;
        const at = new Date(this.now());
        const payload = {
          type: classification.type,
          by: "heuristic",
          rationale: classification.rationale,
          confidence: "low",
          at: at.toISOString(),
        };
        await tx.item.update({
          where: { id: item.id },
          data: {
            type: classification.type,
            stage: "backlog",
            classificationJson: JSON.stringify(payload),
            updatedAt: at,
          },
        });
        await appendItemEvent(
          tx,
          item.id,
          "classified",
          `Classified as ${classification.type} (heuristic)`,
          { ...payload, from: "queued", to: "backlog" },
        );
      });
    }
  }

  private async processBuilding(project: Project, globalSettings: FactorySettings): Promise<void> {
    const sessionService = this.sessionService!;
    const items = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "building" },
      orderBy: { createdAt: "asc" },
    });
    const projectSettings = resolveProjectSettings(globalSettings, project);

    for (const item of items) {
      const settings = resolveItemSettings(globalSettings, project, item);
      const latestSession = await this.prisma.session.findFirst({
        where: { itemId: item.id, role: "builder" },
        orderBy: { startedAt: "desc" },
      });

      if (!latestSession || latestSession.status === "closed") {
        const activeSessions = await this.prisma.session.count({
          where: { projectId: project.id, status: { in: ["starting", "busy"] } },
        });
        if (activeSessions >= projectSettings.maxConcurrentSessions) {
          await this.setNote(item.id, "Waiting for provider slot");
          continue;
        }
        await this.startBuilderSession(project, item, settings, "resume");
        continue;
      }

      if (latestSession.status === "failed") {
        sessionService.revokeSessionToken(latestSession.id);
        if (item.builderFeedback) {
          const activeSessions = await this.activeSessionCount(project.id);
          if (activeSessions >= projectSettings.maxConcurrentSessions) {
            await this.setNote(item.id, "Waiting for provider slot");
            continue;
          }
          await this.startBuilderSession(project, item, settings, "resume");
          continue;
        }
        await this.blockItem(item, "session_interrupted", "Builder session failed", "build");
        continue;
      }

      if (latestSession.status === "starting") continue;

      if (latestSession.status === "busy") {
        if (await this.hasTimedOut(latestSession, settings)) {
          try {
            await sessionService.cancel(latestSession.id);
          } catch (error) {
            console.error(`[tick] failed to cancel timed out session: ${this.sanitize(error)}`);
          }
          await this.prisma.session.updateMany({
            where: { id: latestSession.id, status: { notIn: ["closed", "failed"] } },
            data: { status: "closed", endedAt: new Date(this.now()), lastError: "session_timeout" },
          });
          sessionService.revokeSessionToken(latestSession.id);
          const timeoutReason = `Builder session timed out after ${settings.sessionTimeoutMinutes} minute(s)`;
          await this.blockItem(item, "session_timeout", timeoutReason, "build", ["building"], timeoutReason);
        }
        continue;
      }

      // idle builder session: either never prompted yet, or a turn ended without crispy_finish
      const activeSessions = await this.prisma.session.count({
        where: { projectId: project.id, status: { in: ["starting", "busy"] } },
      });
      if (activeSessions >= projectSettings.maxConcurrentSessions) {
        await this.setNote(item.id, "Waiting for provider slot");
        continue;
      }
      const turnState = await this.latestTurnState(latestSession);
      if (!turnState.hasTurn) {
        await this.promptExistingBuilderSession(latestSession, item, project, settings);
        continue;
      }
      if (!turnState.ended) continue;

      if (item.builderFeedback && (await this.hasPendingRevisionPrompt(item.id))) {
        await this.promptExistingBuilderSession(latestSession, item, project, settings);
        continue;
      }

      if (item.nudges < 1) {
        try {
          await sessionService.prompt(latestSession.id, BUILDER_NUDGE_PROMPT);
        } catch (error) {
          await this.blockItem(item, "provider_unavailable", this.sanitize(error), "build");
          continue;
        }
        await this.prisma.$transaction(async (tx) => {
          const current = await tx.item.findUnique({
            where: { id: item.id },
            select: { stage: true, nudges: true },
          });
          if (!current || current.stage !== "building") return;
          await tx.item.update({
            where: { id: item.id },
            data: { nudges: current.nudges + 1, note: null },
          });
          await appendItemEvent(tx, item.id, "builder_nudge", "Builder nudged to call crispy_finish", {
            sessionId: latestSession.id,
          });
        });
      } else {
        await this.blockItem(
          item,
          "builder_no_result",
          "Builder ended its turn without calling crispy_finish",
          "build",
        );
      }
    }
  }

  private async processBacklog(
    project: Project,
    globalSettings: FactorySettings,
    projectSettings: FactorySettings,
  ): Promise<void> {
    const items = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "backlog" },
      orderBy: { createdAt: "asc" },
    });
    let activeItems = await this.prisma.item.count({
      where: { projectId: project.id, stage: { in: ["building", "reviewing"] } },
    });
    let activeSessions = await this.prisma.session.count({
      where: { projectId: project.id, status: { in: ["starting", "busy"] } },
    });

    for (const item of items) {
      const settings = resolveItemSettings(globalSettings, project, item);
      if (activeItems >= projectSettings.maxActiveItems) {
        await this.setNote(item.id, "Waiting for active item slot");
        continue;
      }
      if (activeSessions >= projectSettings.maxConcurrentSessions) {
        await this.setNote(item.id, "Waiting for provider slot");
        continue;
      }
      const started = await this.startBuilderSession(project, item, settings, "new");
      if (started) {
        activeItems += 1;
        activeSessions += 1;
      }
    }
  }

  private async startBuilderSession(
    project: Project,
    item: Item,
    settings: FactorySettings,
    mode: "new" | "resume",
  ): Promise<boolean> {
    const sessionService = this.sessionService!;
    const runner = this.runner!;
    const home = this.home!;
    if (!sessionService.hasAnyProvider()) {
      await this.setNote(item.id, "waiting for provider");
      return false;
    }

    const branchName = item.branchName ?? `crispy/${item.id}`;
    const baseBranch = project.defaultBranch;
    const worktreePath = builderWorktreePath(home, project.slug, item.id);
    const evidenceDir = itemEvidenceDir(home, project.slug, item.id);

    try {
      const raw = await runner.request<unknown>(
        "worktree.ensure",
        {
          repoPath: project.repoPath,
          worktreePath,
          mode: "new",
          branch: branchName,
          baseRef: `origin/${baseBranch}`,
          fetch: true,
        },
        120_000,
      );
      parseWorktreeEnsureResult(raw);
      mkdirSync(evidenceDir, { recursive: true });
    } catch (error) {
      await this.blockItem(
        item,
        "internal_error",
        `Could not prepare builder worktree: ${this.sanitize(error)}`,
        "build",
        ["backlog", "building"],
      );
      return false;
    }

    let started;
    try {
      started = await sessionService.startSession({
        projectId: project.id,
        itemId: item.id,
        role: "builder",
        providerPreference: settings.builderProvider,
        model: settings.builderModel,
        thinking: settings.builderThinking,
        cwd: worktreePath,
        worktreePath,
        branchName,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "waiting for provider") {
        await this.setNote(item.id, "waiting for provider");
        return false;
      }
      await this.blockItem(
        item,
        "provider_unavailable",
        this.sanitize(error),
        "build",
        ["backlog", "building"],
      );
      return false;
    }

    const now = new Date(this.now());
    const step = resolveBuilderStep(item);
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || (current.stage !== "backlog" && current.stage !== "building")) return;
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "building",
          branchName,
          baseBranch,
          startedAt: item.startedAt ?? now,
          nudges: 0,
          note: started.note ?? null,
          ...(mode === "new"
            ? { reason: null, reasonCode: null, resumeAction: null, finishedAt: null }
            : {}),
        },
      });
      await appendItemEvent(tx, item.id, "builder_started", `Builder started (${started.provider})`, {
        sessionId: started.session.id,
        provider: started.provider,
        step,
      });
    });

    const prompt = buildBuilderPrompt({
      item,
      project,
      worktreePath,
      evidenceDir,
      branchName,
      baseBranch,
      settings,
      feedback: item.builderFeedback,
      step,
    });
    try {
      await sessionService.prompt(started.session.id, prompt);
    } catch (error) {
      await this.blockItem(
        item,
        "provider_unavailable",
        this.sanitize(error),
        "build",
        ["backlog", "building"],
      );
      return false;
    }
    return true;
  }

  private async promptExistingBuilderSession(
    session: Session,
    item: Item,
    project: Project,
    settings: FactorySettings,
  ): Promise<void> {
    const home = this.home!;
    const branchName = item.branchName ?? `crispy/${item.id}`;
    const baseBranch = item.baseBranch ?? project.defaultBranch;
    const worktreePath = builderWorktreePath(home, project.slug, item.id);
    const evidenceDir = itemEvidenceDir(home, project.slug, item.id);
    const step = resolveBuilderStep(item);
    const prompt = buildBuilderPrompt({
      item,
      project,
      worktreePath,
      evidenceDir,
      branchName,
      baseBranch,
      settings,
      feedback: item.builderFeedback,
      step,
    });
    try {
      await this.sessionService!.prompt(session.id, prompt);
      await this.prisma.$transaction(async (tx) => {
        await tx.item.update({ where: { id: item.id }, data: { note: null } });
        if (step === "revision") {
          await appendItemEvent(tx, item.id, "builder_revision_started", "Revision prompt sent to builder", {
            sessionId: session.id,
            revisionRound: item.revisionRounds,
          });
        }
      });
    } catch (error) {
      await this.blockItem(item, "provider_unavailable", this.sanitize(error), "build");
    }
  }

  private async hasPendingRevisionPrompt(itemId: string): Promise<boolean> {
    const last = await this.prisma.itemEvent.findFirst({
      where: {
        itemId,
        type: { in: ["returned_to_builder", "operator_revision", "builder_revision_started", "builder_started"] },
      },
      orderBy: { seq: "desc" },
      select: { type: true },
    });
    return !last || last.type === "returned_to_builder" || last.type === "operator_revision";
  }

  private async latestReviewerSession(itemId: string): Promise<Session | null> {
    return this.prisma.session.findFirst({
      where: { itemId, role: "reviewer" },
      orderBy: { startedAt: "desc" },
    });
  }

  private async processReviewing(project: Project, globalSettings: FactorySettings): Promise<void> {
    const sessionService = this.sessionService!;
    const runner = this.runner!;
    const items = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "reviewing" },
      orderBy: { createdAt: "asc" },
    });
    const projectSettings = resolveProjectSettings(globalSettings, project);

    for (const item of items) {
      const settings = resolveItemSettings(globalSettings, project, item);
      if (item.type === "review") {
        await this.processPrReviewItem(project, item, settings, projectSettings);
        continue;
      }
      const storedReview = parseReviewJson(item.reviewJson);
      const currentReview = storedReview && item.headSha && storedReview.headSha === item.headSha ? storedReview : null;

      if (currentReview?.verdict === "request_changes") {
        const latestReviewer = await this.latestReviewerSession(item.id);
        if (latestReviewer) {
          if (latestReviewer.status === "failed") {
            await closeReviewerSession({
              prisma: this.prisma,
              runner,
              session: latestReviewer,
              repoPath: project.repoPath,
              mode: "none",
              updateStatus: false,
              revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
            });
          } else if (latestReviewer.status !== "closed") {
            await closeReviewerSession({
              prisma: this.prisma,
              runner,
              session: latestReviewer,
              repoPath: project.repoPath,
              mode: "stop",
              revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
            });
          }
        }
        await this.returnToBuilder(item.id);
        continue;
      }

      const latestBuilder = await this.prisma.session.findFirst({
        where: { itemId: item.id, role: "builder" },
        orderBy: { startedAt: "desc" },
      });
      const builderBusy = latestBuilder?.status === "busy" || latestBuilder?.status === "starting";

      if (settings.requireReviewer && !currentReview) {
        if (!item.headSha || builderBusy) continue;
        const latestReviewer = await this.latestReviewerSession(item.id);
        if (await this.monitorReviewerSession(project, item, settings, projectSettings, latestReviewer)) {
          continue;
        }
        const activeSessions = await this.activeSessionCount(project.id);
        if (activeSessions >= projectSettings.maxConcurrentSessions) {
          await this.setNote(item.id, "Waiting for provider slot");
          continue;
        }
        await this.startReviewerSession(project, item, settings, latestBuilder);
        continue;
      }

      if (!item.headSha || builderBusy) continue;

      const latestReviewer = await this.latestReviewerSession(item.id);
      if (latestReviewer && latestReviewer.headSha === item.headSha) {
        if (latestReviewer.status === "failed") {
          await closeReviewerSession({
            prisma: this.prisma,
            runner,
            session: latestReviewer,
            repoPath: project.repoPath,
            mode: "none",
            updateStatus: false,
            revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
          });
        } else if (latestReviewer.status !== "closed") {
          await closeReviewerSession({
            prisma: this.prisma,
            runner,
            session: latestReviewer,
            repoPath: project.repoPath,
            mode: "stop",
            revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
          });
        }
      }

      const needsPublish = item.prNumber === null || item.prHeadSha !== item.headSha;
      if (needsPublish) {
        await this.publishApprovedHead(project, item, settings);
        continue;
      }
      if (item.prNumber !== null && item.prHeadSha === item.headSha) {
        await this.evaluateAndAdvancePublishedItem(project, item, settings, "reviewing");
      }
    }
  }

  private async monitorReviewerSession(
    project: Project,
    item: Item,
    settings: FactorySettings,
    projectSettings: FactorySettings,
    latestReviewer: Session | null,
  ): Promise<boolean> {
    const sessionService = this.sessionService!;
    const runner = this.runner!;
    if (latestReviewer && latestReviewer.headSha === item.headSha) {
      if (latestReviewer.status === "starting") return true;
      if (latestReviewer.status === "busy") {
        if (await this.hasTimedOut(latestReviewer, settings)) {
          const timeoutReason = `Reviewer session timed out after ${settings.sessionTimeoutMinutes} minute(s)`;
          await closeReviewerSession({
            prisma: this.prisma,
            runner,
            session: latestReviewer,
            repoPath: project.repoPath,
            mode: "cancel",
            lastError: "session_timeout",
            revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
          });
          await this.blockItem(item, "session_timeout", timeoutReason, "review", ["reviewing"], timeoutReason);
        }
        return true;
      }
      if (latestReviewer.status === "failed") {
        await closeReviewerSession({
          prisma: this.prisma,
          runner,
          session: latestReviewer,
          repoPath: project.repoPath,
          mode: "none",
          updateStatus: false,
          revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
        });
        if (!(await this.wasReviewerFailureSuperseded(item.id, latestReviewer))) {
          await this.blockItem(item, "reviewer_failed", "Reviewer session failed", "review", ["reviewing"]);
          return true;
        }
      }
      if (latestReviewer.status === "closed") {
        await closeReviewerSession({
          prisma: this.prisma,
          runner,
          session: latestReviewer,
          repoPath: project.repoPath,
          mode: "none",
          updateStatus: false,
          revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
        });
      } else if (latestReviewer.status === "idle") {
        const turnState = await this.latestTurnState(latestReviewer);
        if (!turnState.hasTurn) {
          const activeSessions = await this.activeSessionCount(project.id);
          if (activeSessions >= projectSettings.maxConcurrentSessions) {
            await this.setNote(item.id, "Waiting for provider slot");
            return true;
          }
          await this.promptReviewerSession(latestReviewer, item, project, settings);
          return true;
        }
        if (!turnState.ended) return true;
        if (item.nudges < 1) {
          const activeSessions = await this.activeSessionCount(project.id);
          if (activeSessions >= projectSettings.maxConcurrentSessions) {
            await this.setNote(item.id, "Waiting for provider slot");
            return true;
          }
          try {
            await sessionService.prompt(latestReviewer.id, REVIEWER_NUDGE_PROMPT);
          } catch (error) {
            await closeReviewerSession({
              prisma: this.prisma,
              runner,
              session: latestReviewer,
              repoPath: project.repoPath,
              mode: "stop",
              revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
            });
            await this.blockItem(item, "provider_unavailable", this.sanitize(error), "review", ["reviewing"]);
            return true;
          }
          await this.prisma.$transaction(async (tx) => {
            const current = await tx.item.findUnique({
              where: { id: item.id },
              select: { stage: true, nudges: true },
            });
            if (!current || current.stage !== "reviewing") return;
            await tx.item.update({
              where: { id: item.id },
              data: { nudges: current.nudges + 1, note: null },
            });
            await appendItemEvent(tx, item.id, "reviewer_nudge", "Reviewer nudged to call crispy_submit_review", {
              sessionId: latestReviewer.id,
            });
          });
          return true;
        }
        const reason = "Reviewer ended its turn without calling crispy_submit_review";
        await closeReviewerSession({
          prisma: this.prisma,
          runner,
          session: latestReviewer,
          repoPath: project.repoPath,
          mode: "stop",
          lastError: "reviewer_no_verdict",
          revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
        });
        await this.blockItem(item, "reviewer_no_verdict", reason, "review", ["reviewing"], reason);
        return true;
      }
    } else if (latestReviewer) {
      if (latestReviewer.status === "failed") {
        await closeReviewerSession({
          prisma: this.prisma,
          runner,
          session: latestReviewer,
          repoPath: project.repoPath,
          mode: "none",
          updateStatus: false,
          revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
        });
      } else if (latestReviewer.status !== "closed") {
        await closeReviewerSession({
          prisma: this.prisma,
          runner,
          session: latestReviewer,
          repoPath: project.repoPath,
          mode: "stop",
          revoke: () => sessionService.revokeSessionToken(latestReviewer.id),
        });
      }
    }
    return false;
  }

  private async closeItemReviewerSessions(project: Project, itemId: string): Promise<void> {
    const sessions = await this.prisma.session.findMany({
      where: { itemId, role: "reviewer", status: { not: "closed" } },
    });
    for (const session of sessions) {
      await closeReviewerSession({
        prisma: this.prisma,
        runner: this.runner!,
        session,
        repoPath: project.repoPath,
        mode: session.status === "failed" ? "none" : "stop",
        updateStatus: session.status !== "failed",
        revoke: () => this.sessionService!.revokeSessionToken(session.id),
      });
    }
  }

  private async handleExternalPrHeadChange(
    project: Project,
    item: Item,
    view: PullRequestView,
    settings: FactorySettings,
    now: Date,
  ): Promise<boolean> {
    const nextHeadSha = view.headRefOid;
    if (!nextHeadSha || nextHeadSha === item.headSha) return false;
    if (this.sessionService && this.runner) {
      await this.closeItemReviewerSessions(project, item.id);
    }
    if (item.stage === "blocked" && item.reasonCode === "max_revision_rounds") {
      await this.prisma.item.update({
        where: { id: item.id },
        data: { headSha: nextHeadSha, prHeadSha: nextHeadSha },
      });
      return false;
    }
    const storedReview = parseReviewJson(item.reviewJson);
    const hadCompletedReview =
      Boolean(item.headSha) &&
      (storedReview?.headSha === item.headSha || item.prReviewPostedHeadSha === item.headSha);
    const baseBranch = view.baseRefName || item.baseBranch || project.defaultBranch;
    const title = view.title.trim().slice(0, 200) || item.title;
    const body = view.body ? view.body.slice(0, 60_000) : item.body;
    const prAuthor = view.author || item.prAuthor;

    if (hadCompletedReview && item.revisionRounds >= settings.maxRevisionRounds) {
      const reason = `PR review revision limit reached after ${item.revisionRounds} round(s)`;
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
        if (!current || !["reviewing", "ready", "blocked"].includes(current.stage)) return;
        await tx.item.update({
          where: { id: item.id },
          data: {
            stage: "blocked",
            headSha: nextHeadSha,
            prHeadSha: nextHeadSha,
            prHeadObservedAt: now,
            baseBranch,
            title,
            body,
            prAuthor,
            reviewJson: null,
            prReviewPostedHeadSha: null,
            checksJson: "[]",
            ...(item.type === "review" ? { builderFeedback: null } : {}),
            reasonCode: "max_revision_rounds",
            reason,
            resumeAction: "review",
            nudges: 0,
            finishedAt: now,
            note: null,
          },
        });
        await appendItemEvent(tx, item.id, "blocked", "Blocked: max_revision_rounds", {
          reasonCode: "max_revision_rounds",
          reason,
          resumeAction: "review",
          revisionRounds: item.revisionRounds,
          headSha: nextHeadSha,
        });
      });
      return false;
    }

    const revisionRounds = hadCompletedReview ? item.revisionRounds + 1 : item.revisionRounds;
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || !["reviewing", "ready", "blocked"].includes(current.stage)) return;
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "reviewing",
          revisionRounds,
          headSha: nextHeadSha,
          prHeadSha: nextHeadSha,
          prHeadObservedAt: now,
          baseBranch,
          title,
          body,
          prAuthor,
          reviewJson: null,
          prReviewPostedHeadSha: null,
          checksJson: "[]",
          ...(item.type === "review" ? { builderFeedback: null } : {}),
          mergeFailures: 0,
          nudges: 0,
          reason: null,
          reasonCode: null,
          resumeAction: null,
          finishedAt: null,
          note: "PR head updated; re-evaluating",
        },
      });
      await appendItemEvent(tx, item.id, "pr_head_updated", `PR head updated to ${nextHeadSha}`, {
        previousHeadSha: item.headSha,
        headSha: nextHeadSha,
        revisionRounds,
      });
    });
    this.scheduleTick();
    return true;
  }

  private async postPrReviewToGithub(
    project: Project,
    item: Item,
    review: ReviewRecord,
    prAuthor: string,
  ): Promise<boolean> {
    if (!item.prNumber || !item.headSha) return false;
    const home = this.home!;
    const headSha = item.headSha;
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    const bodyFile = join(home, `pr-review-${item.id}.md`);
    const desiredAction: PrReviewAction = review.verdict === "pass" ? "approve" : "request_changes";
    let action: PrReviewAction = desiredAction;
    let fallbackComment = false;
    try {
      writeFileSync(bodyFile, buildPullRequestReviewBody({ review, headSha, home }), {
        encoding: "utf8",
        mode: 0o600,
      });
      const author = prAuthor.trim();
      const currentUser = author.length > 0 ? await ghCurrentUser().catch(() => null) : null;
      if (currentUser && author.length > 0 && currentUser.toLowerCase() === author.toLowerCase()) {
        action = "comment";
        fallbackComment = true;
        await ghPrReview(repo, item.prNumber, action, bodyFile);
      } else {
        try {
          await ghPrReview(repo, item.prNumber, desiredAction, bodyFile);
        } catch (error) {
          if (!isSelfPrReviewError(error)) throw error;
          action = "comment";
          fallbackComment = true;
          await ghPrReview(repo, item.prNumber, action, bodyFile);
        }
      }
    } catch (error) {
      const message = this.sanitize(error);
      if (this.isAuthError(error, message)) {
        await this.blockItem(item, "github_auth_required", message, "review", ["reviewing"]);
        return false;
      }
      if (error instanceof GhError && error.code === "github_not_found") {
        await this.blockItem(item, "pr_not_found", "Pull request not found", "review", ["reviewing"]);
        return false;
      }
      if (error instanceof GhError && error.code === "github_network_error") {
        await this.setNote(item.id, `GitHub temporarily unavailable: ${message}`);
        return false;
      }
      await this.blockItem(item, "pr_review_post_failed", message, "review", ["reviewing"]);
      return false;
    } finally {
      try {
        unlinkSync(bodyFile);
      } catch {
        // Temp review body already removed.
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({
        where: { id: item.id },
        select: { stage: true, headSha: true },
      });
      if (!current || current.stage !== "reviewing" || current.headSha !== headSha) return;
      await tx.item.update({
        where: { id: item.id },
        data: { prReviewPostedHeadSha: headSha, note: null },
      });
      await appendItemEvent(
        tx,
        item.id,
        "pr_review_posted",
        `Posted ${action} review on PR #${item.prNumber}`,
        { prNumber: item.prNumber, headSha, verdict: review.verdict, action, fallbackComment },
      );
    });
    return true;
  }

  private async processPrReviewItem(
    project: Project,
    item: Item,
    settings: FactorySettings,
    projectSettings: FactorySettings,
  ): Promise<void> {
    if (!item.prNumber) return;
    const now = new Date(this.now());
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    const storedReview = parseReviewJson(item.reviewJson);
    const currentReview =
      storedReview && item.headSha && storedReview.headSha === item.headSha ? storedReview : null;

    let view: PullRequestView;
    try {
      view = await ghPrView(repo, item.prNumber);
    } catch (error) {
      const message = this.sanitize(error);
      if (error instanceof GhError) {
        if (error.code === "github_auth_required") {
          await this.blockItem(item, "github_auth_required", message, "review", ["reviewing"]);
          return;
        }
        if (error.code === "github_not_found") {
          await this.saveChecks(
            item,
            buildUnavailableMergeChecks("Pull request not found", now),
            item.prHeadObservedAt,
          );
          await this.blockItem(item, "pr_not_found", "Pull request not found", "review", ["reviewing"]);
          return;
        }
      }
      await this.setNote(item.id, `GitHub temporarily unavailable: ${message}`);
      if (!currentReview) {
        const latestReviewer = await this.latestReviewerSession(item.id);
        if (
          latestReviewer &&
          latestReviewer.headSha === item.headSha &&
          (latestReviewer.status === "busy" ||
            latestReviewer.status === "idle" ||
            latestReviewer.status === "failed")
        ) {
          await this.monitorReviewerSession(project, item, settings, projectSettings, latestReviewer);
        }
      }
      return;
    }

    const prState = view.state.toUpperCase();
    if (prState === "MERGED") {
      await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is MERGED", now), item.prHeadObservedAt);
      await this.settleMerged(item, this.parseDate(view.mergedAt) ?? now, view.mergeCommit?.oid ?? null, "external");
      return;
    }
    if (prState === "CLOSED") {
      await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is CLOSED", now), item.prHeadObservedAt);
      await this.settleCancelled(item, "Pull request was closed without merging", now);
      return;
    }
    if (prState !== "OPEN") {
      await this.setNote(item.id, `Pull request state is ${prState || "unknown"}`);
      return;
    }

    if (view.headRefOid && view.headRefOid !== item.headSha) {
      await this.handleExternalPrHeadChange(project, item, view, settings, now);
      return;
    }

    const headSha = item.headSha;
    if (!headSha) return;
    const observedAt = item.prHeadObservedAt ?? now;

    if (!currentReview) {
      const latestReviewer = await this.latestReviewerSession(item.id);
      if (latestReviewer && latestReviewer.headSha === headSha) {
        if (await this.monitorReviewerSession(project, item, settings, projectSettings, latestReviewer)) {
          return;
        }
      }

      const preCheck = evaluateMergeChecks({
        prState,
        files: view.files,
        protectedPaths: settings.protectedPaths,
        requireReviewer: true,
        review: null,
        prHeadSha: headSha,
        statusCheckRollup: view.statusCheckRollup,
        requireCi: settings.requireCi,
        ciGraceMinutes: settings.ciGraceMinutes,
        prHeadObservedAt: observedAt,
        mergeable: view.mergeable,
        now,
      });
      await this.saveChecks(item, preCheck.checks, observedAt);
      const mergeableCheck = preCheck.checks.find((check) => check.name === "mergeable");
      const ciCheck = preCheck.checks.find((check) => check.name === "ci");
      if (mergeableCheck?.state === "fail") {
        await this.blockItem(item, "merge_conflict", mergeableCheck.detail, "review", ["reviewing"]);
        return;
      }
      if (ciCheck?.state === "fail") {
        const reasonCode = preCheck.ciReasonCode ?? "ci_failed";
        const reason =
          reasonCode === "ci_failed"
            ? await this.buildCiFailedReason(item, repo, headSha, view.statusCheckRollup, ciCheck.detail)
            : ciCheck.detail;
        await this.blockItem(item, reasonCode, reason, "review", ["reviewing"]);
        return;
      }
      if (ciCheck?.state === "pending") {
        await this.setNote(item.id, "Waiting for CI checks before review");
        return;
      }
      if (mergeableCheck?.state === "pending") {
        await this.setNote(item.id, "Waiting for PR mergeability before review");
        return;
      }

      const activeSessions = await this.activeSessionCount(project.id);
      if (activeSessions >= projectSettings.maxConcurrentSessions) {
        await this.setNote(item.id, "Waiting for provider slot");
        return;
      }
      await this.startReviewerSession(project, item, settings, null);
      return;
    }

    await this.closeItemReviewerSessions(project, item.id);
    if (item.prReviewPostedHeadSha !== headSha) {
      const posted = await this.postPrReviewToGithub(
        project,
        item,
        currentReview,
        view.author || item.prAuthor || "",
      );
      if (!posted) return;
    }

    if (currentReview.verdict === "request_changes") {
      await this.blockItem(
        item,
        "review_changes_requested",
        reviewToFeedback(currentReview, 2000),
        "review",
        ["reviewing"],
      );
      return;
    }

    const result = evaluateMergeChecks({
      prState,
      files: view.files,
      protectedPaths: settings.protectedPaths,
      requireReviewer: true,
      review: currentReview,
      prHeadSha: headSha,
      statusCheckRollup: view.statusCheckRollup,
      requireCi: settings.requireCi,
      ciGraceMinutes: settings.ciGraceMinutes,
      prHeadObservedAt: observedAt,
      mergeable: view.mergeable,
      now,
    });
    await this.saveChecks(item, result.checks, observedAt);
    if (view.isDraft) {
      await this.blockItem(
        item,
        "pr_draft",
        "Pull request is still a draft and cannot be merged",
        "review",
        ["reviewing"],
      );
      return;
    }
    const protectedCheck = result.checks.find((check) => check.name === "protected_paths");
    if (protectedCheck?.state === "fail") {
      await this.blockItem(item, "protected_paths", protectedCheck.detail, "review", ["reviewing"]);
      return;
    }
    const ciCheck = result.checks.find((check) => check.name === "ci");
    if (ciCheck?.state === "fail") {
      const reasonCode = result.ciReasonCode ?? "ci_failed";
      const reason =
        reasonCode === "ci_failed"
          ? await this.buildCiFailedReason(item, repo, headSha, view.statusCheckRollup, ciCheck.detail)
          : ciCheck.detail;
      await this.blockItem(item, reasonCode, reason, "review", ["reviewing"]);
      return;
    }
    const mergeableCheck = result.checks.find((check) => check.name === "mergeable");
    if (mergeableCheck?.state === "fail") {
      await this.blockItem(item, "merge_conflict", mergeableCheck.detail, "review", ["reviewing"]);
      return;
    }
    if (allMergeChecksPass(result.checks)) {
      await this.transitionToReady(item.id, result.checks, now);
    }
  }

  private async processHumanPrFeedback(
    project: Project,
    item: Item,
    view: PullRequestView,
    settings: FactorySettings,
  ): Promise<boolean> {
    if (!item.prNumber) return false;
    const consumedIds = parseConsumedPrReviewIds(item.consumedPrReviewIdsJson);
    const pending = findPendingHumanReviews(view.reviews, consumedIds, settings.trustedAuthors);
    if (pending.length === 0) return false;
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    let restReviews: GhPrRestReview[] = [];
    let comments: GhPrReviewComment[] = [];
    try {
      restReviews = await ghPrReviews(repo, item.prNumber);
    } catch {
      // Best-effort; review bodies still drive feedback.
    }
    try {
      comments = await ghPrReviewComments(repo, item.prNumber);
    } catch {
      // Best-effort; review bodies still drive feedback.
    }
    const feedback = buildHumanPrFeedback(pending, restReviews, comments, this.home ?? "");
    await this.returnToBuilder(item.id, feedback, {
      source: "human_pr_review",
      consumedReviewIds: pending.map((review) => review.id.trim()),
    });
    return true;
  }

  private async evaluateAndAdvancePublishedItem(
    project: Project,
    item: Item,
    settings: FactorySettings,
    stage: "reviewing" | "ready",
  ): Promise<boolean> {
    if (!item.prNumber || !item.prHeadSha || !item.headSha) return false;
    const now = new Date(this.now());
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    let view: PullRequestView;
    try {
      view = await ghPrView(repo, item.prNumber);
    } catch (error) {
      const message = this.sanitize(error);
      if (error instanceof GhError) {
        if (error.code === "github_auth_required") {
          await this.blockItem(
            item,
            "github_auth_required",
            message,
            stage === "ready" ? "merge" : "review",
            [stage],
          );
          return false;
        }
        if (error.code === "github_not_found") {
          await this.saveChecks(
            item,
            buildUnavailableMergeChecks("Pull request not found", now),
            item.prHeadObservedAt,
          );
          await this.blockItem(item, "pr_not_found", "Pull request not found", "review", [stage]);
          return false;
        }
      }
      await this.setNote(item.id, `GitHub temporarily unavailable: ${message}`);
      return false;
    }

    const prState = view.state.toUpperCase();
    if (prState === "MERGED") {
      await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is MERGED", now), item.prHeadObservedAt);
      const mergedAt = this.parseDate(view.mergedAt) ?? now;
      await this.settleMerged(item, mergedAt, view.mergeCommit?.oid ?? null, "external");
      return false;
    }
    if (prState === "CLOSED") {
      await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is CLOSED", now), item.prHeadObservedAt);
      await this.settleCancelled(item, "Pull request was closed without merging", now);
      return false;
    }
    if (prState !== "OPEN") {
      await this.setNote(item.id, `Pull request state is ${prState || "unknown"}`);
      return false;
    }

    const isPrReview = item.type === "review";
    if (!isPrReview && settings.prHumanFeedbackEnabled) {
      if (await this.processHumanPrFeedback(project, item, view, settings)) return false;
    }
    const humanReviewHold =
      !isPrReview &&
      settings.prHumanFeedbackEnabled &&
      view.reviewDecision?.trim().toUpperCase() === "CHANGES_REQUESTED";

    if (view.headRefOid !== item.prHeadSha) {
      if (isPrReview) {
        await this.handleExternalPrHeadChange(project, item, view, settings, now);
        return false;
      }
      await this.saveChecks(
        item,
        buildPendingMergeChecks(`Waiting for PR head ${item.prHeadSha} to match GitHub`, now),
        item.prHeadObservedAt,
      );
      if (stage === "ready") {
        await this.transitionReadyToReviewing(item.id, "PR head changed on GitHub");
      }
      return false;
    }

    const requireReviewer = isPrReview ? true : settings.requireReviewer;
    const observedAt = item.prHeadObservedAt ?? now;
    const review = parseReviewJson(item.reviewJson);
    const result = evaluateMergeChecks({
      prState,
      files: view.files,
      protectedPaths: settings.protectedPaths,
      requireReviewer,
      review,
      prHeadSha: item.prHeadSha,
      statusCheckRollup: view.statusCheckRollup,
      requireCi: settings.requireCi,
      ciGraceMinutes: settings.ciGraceMinutes,
      prHeadObservedAt: observedAt,
      mergeable: view.mergeable,
      now,
    });
    await this.saveChecks(item, result.checks, observedAt);

    if (isPrReview && view.isDraft) {
      await this.blockItem(
        item,
        "pr_draft",
        "Pull request is still a draft and cannot be merged",
        "review",
        [stage],
      );
      return false;
    }

    if (stage === "ready") {
      const reviewStale =
        requireReviewer && !(review?.verdict === "pass" && review.headSha === item.prHeadSha);
      if (reviewStale) {
        await this.transitionReadyToReviewing(item.id, "Review approval is stale for the PR head");
        return false;
      }
    }

    const protectedCheck = result.checks.find((check) => check.name === "protected_paths");
    if (protectedCheck?.state === "fail") {
      await this.blockItem(
        item,
        "protected_paths",
        protectedCheck.detail,
        isPrReview ? "review" : "build",
        [stage],
      );
      return false;
    }
    if (result.ciReasonCode === "ci_not_reported") {
      const ciCheck = result.checks.find((check) => check.name === "ci");
      await this.blockItem(
        item,
        "ci_not_reported",
        ciCheck?.detail ?? "CI checks were not reported within the grace period",
        "review",
        [stage],
      );
      return false;
    }
    const failedRevisionChecks = result.checks.filter(
      (check) => check.state === "fail" && (check.name === "ci" || check.name === "mergeable"),
    );
    if (failedRevisionChecks.length > 0) {
      if (isPrReview) {
        const failed = failedRevisionChecks[0]!;
        const reasonCode = failed.name === "ci" ? "ci_failed" : "merge_conflict";
        const reason =
          reasonCode === "ci_failed"
            ? await this.buildCiFailedReason(
              item,
              repo,
              item.headSha,
              view.statusCheckRollup,
              failed.detail,
            )
            : failed.detail;
        await this.blockItem(item, reasonCode, reason, "review", [stage]);
        return false;
      }
      let conflictFeedback: string | null = null;
      if ((view.mergeable ?? "").toUpperCase() === "CONFLICTING") {
        const sync = await this.tryAutoSyncBase(project, item, stage);
        if (sync.status === "merged" || sync.status === "blocked") return false;
        if (sync.status === "conflict") {
          const baseBranch = item.baseBranch ?? project.defaultBranch;
          conflictFeedback = autoSyncConflictFeedback(baseBranch, sync.conflictedFiles);
        }
      }
      const feedback = await this.buildCiFailureFeedback(
        item,
        repo,
        item.headSha,
        view.statusCheckRollup,
        result.checks,
      );
      await this.returnToBuilder(
        item.id,
        conflictFeedback
          ? `${conflictFeedback}\n\n${feedback}`.slice(0, CI_DIAGNOSTICS_MAX_CHARS)
          : feedback,
      );
      return false;
    }
    if (
      !isPrReview &&
      settings.autoSyncBehind &&
      (view.mergeStateStatus ?? "").toUpperCase() === "BEHIND"
    ) {
      const sync = await this.tryAutoSyncBase(project, item, stage);
      if (sync.status === "merged" || sync.status === "blocked") return false;
      if (sync.status === "conflict") {
        const baseBranch = item.baseBranch ?? project.defaultBranch;
        await this.returnToBuilder(
          item.id,
          autoSyncConflictFeedback(baseBranch, sync.conflictedFiles),
        );
        return false;
      }
    }
    if (allMergeChecksPass(result.checks)) {
      if (item.stage !== "ready") {
        await this.transitionToReady(item.id, result.checks, now);
        if (humanReviewHold) {
          this.humanReviewHoldThisTick.add(item.id);
          await this.setNote(item.id, HUMAN_REVIEW_HOLD_NOTE);
        }
        return false;
      }
      if (humanReviewHold) {
        this.humanReviewHoldThisTick.add(item.id);
        await this.setNote(item.id, HUMAN_REVIEW_HOLD_NOTE);
        return false;
      }
      return true;
    }
    return true;
  }

  private async saveChecks(
    item: Item,
    checks: MergeCheck[],
    prHeadObservedAt: Date | null,
  ): Promise<void> {
    const serialized = JSON.stringify(checks);
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({
        where: { id: item.id },
        select: { checksJson: true, prHeadObservedAt: true },
      });
      if (!current) return;
      const previous = parseStoredChecks(current.checksJson);
      const changed =
        !previous ||
        previous.length !== checks.length ||
        checks.some((check, index) => {
          const prior = previous[index];
          return (
            !prior ||
            prior.name !== check.name ||
            prior.state !== check.state ||
            prior.detail !== check.detail
          );
        });
      await tx.item.update({
        where: { id: item.id },
        data: {
          checksJson: serialized,
          note: null,
          ...(current.prHeadObservedAt === null && prHeadObservedAt !== null ? { prHeadObservedAt } : {}),
        },
      });
      if (changed) {
        const summary = checks
          .map((check) => `${check.name}=${check.state}`)
          .join(", ")
          .slice(0, 500);
        await appendItemEvent(tx, item.id, "checks_evaluated", `Checks evaluated: ${summary}`, {
          checks: checks.map((check) => ({
            name: check.name,
            state: check.state,
            detail: check.detail.slice(0, 200),
          })),
        });
      }
    });
  }

  private async transitionToReady(itemId: string, checks: MergeCheck[], now: Date): Promise<void> {
    const transitioned = await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: itemId }, select: { stage: true } });
      if (!current || current.stage !== "reviewing") return false;
      await tx.item.update({
        where: { id: itemId },
        data: {
          stage: "ready",
          note: null,
          mergeFailures: 0,
          finishedAt: null,
          reason: null,
          reasonCode: null,
          resumeAction: null,
        },
      });
      await appendItemEvent(tx, itemId, "ready", "All merge checks passed", {
        checks: checks.map((check) => ({ name: check.name, state: check.state })),
        at: now.toISOString(),
      });
      return true;
    });
    if (transitioned) this.readyEvaluatedThisTick.add(itemId);
  }

  private async transitionReadyToReviewing(itemId: string, reason: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: itemId }, select: { stage: true } });
      if (!current || current.stage !== "ready") return;
      await tx.item.update({
        where: { id: itemId },
        data: {
          stage: "reviewing",
          note: reason.slice(0, 500),
          mergeFailures: 0,
        },
      });
      await appendItemEvent(tx, itemId, "returned_to_reviewing", `Returned to reviewing: ${reason}`, {
        reason,
      });
    });
  }

  private async processReady(project: Project, globalSettings: FactorySettings): Promise<void> {
    const items = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "ready" },
      orderBy: { createdAt: "asc" },
    });
    for (const snapshot of items) {
      const settings = resolveItemSettings(globalSettings, project, snapshot);
      if (!snapshot.prNumber || !snapshot.prHeadSha || !snapshot.headSha) continue;
      if (snapshot.prHeadSha !== snapshot.headSha) {
        await this.transitionReadyToReviewing(snapshot.id, "PR head is behind the item head");
        continue;
      }
      if (!this.readyEvaluatedThisTick.has(snapshot.id)) {
        const fresh = await this.evaluateAndAdvancePublishedItem(project, snapshot, settings, "ready");
        if (!fresh) continue;
      }
      const current = await this.prisma.item.findUnique({ where: { id: snapshot.id } });
      if (!current || current.stage !== "ready") continue;
      const checks = parseStoredChecks(current.checksJson);
      if (!checks || !allMergeChecksPass(checks)) continue;
      if (!settings.autoMerge) continue;
      if (this.humanReviewHoldThisTick.has(snapshot.id)) continue;
      await this.autoMergeReadyItem(project, current);
    }
  }

  private async autoMergeReadyItem(project: Project, item: Item): Promise<void> {
    if (!item.prNumber || !item.prHeadSha) return;
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    const now = new Date(this.now());
    try {
      await ghPrMerge(repo, item.prNumber, item.prHeadSha);
    } catch (error) {
      const message = this.sanitize(error);
      if (error instanceof GhError && error.code === "github_auth_required") {
        await this.blockItem(item, "github_auth_required", message, "merge", ["ready"]);
        return;
      }
      if (error instanceof GhError && error.code === "github_not_found") {
        await this.blockItem(item, "pr_not_found", "Pull request not found", "review", ["ready"]);
        return;
      }
      if (item.type !== "review" && isOutOfDateMergeError(message)) {
        const sync = await this.tryAutoSyncBase(project, item, "ready");
        if (sync.status === "merged" || sync.status === "blocked") return;
        if (sync.status === "conflict") {
          const baseBranch = item.baseBranch ?? project.defaultBranch;
          await this.returnToBuilder(
            item.id,
            autoSyncConflictFeedback(baseBranch, sync.conflictedFiles),
          );
          return;
        }
      }
      if (this.isTransientMergeError(error, message)) {
        await this.setNote(item.id, `Merge postponed: ${message}`);
        return;
      }
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.item.findUnique({ where: { id: item.id } });
        if (!current || current.stage !== "ready") return;
        const mergeFailures = current.mergeFailures + 1;
        if (mergeFailures >= 3) {
          const reason = `Auto-merge failed after ${mergeFailures} attempts: ${message}`.slice(0, 2000);
          await tx.item.update({
            where: { id: item.id },
            data: {
              stage: "blocked",
              reasonCode: "merge_failed",
              reason,
              resumeAction: "merge",
              mergeFailures,
              nudges: 0,
              finishedAt: now,
              note: null,
            },
          });
          await appendItemEvent(tx, item.id, "blocked", "Blocked: merge_failed", {
            reasonCode: "merge_failed",
            reason,
            resumeAction: "merge",
            mergeFailures,
          });
          return;
        }
        await tx.item.update({
          where: { id: item.id },
          data: { mergeFailures, note: `Merge rejected: ${message}`.slice(0, 500) },
        });
        await appendItemEvent(tx, item.id, "merge_rejected", `Auto-merge rejected (attempt ${mergeFailures})`, {
          mergeFailures,
          reason: message.slice(0, 500),
        });
      });
      return;
    }
    let mergeSha: string | null = null;
    let mergedAt = now;
    try {
      const view = await ghPrView(repo, item.prNumber);
      if (view.mergeCommit?.oid) mergeSha = view.mergeCommit.oid;
      const parsed = this.parseDate(view.mergedAt);
      if (parsed) mergedAt = parsed;
    } catch {
      // Merge succeeded; missing post-merge metadata must not undo the merge.
    }
    await this.settleMerged(item, mergedAt, mergeSha, "auto");
  }

  private async tryAutoSyncBase(
    project: Project,
    item: Item,
    stage: "reviewing" | "ready",
  ): Promise<AutoSyncOutcome> {
    if (item.type === "review") return { status: "skipped" };
    if (!this.runner || !this.home) return { status: "skipped" };
    const current = await this.prisma.item.findUnique({
      where: { id: item.id },
      select: { stage: true, autoSyncCount: true },
    });
    if (!current || current.stage !== stage) return { status: "skipped" };
    const branch = item.branchName ?? `crispy/${item.id}`;
    const baseBranch = item.baseBranch ?? project.defaultBranch;
    if (current.autoSyncCount >= MAX_AUTO_SYNC) {
      await this.blockItem(
        item,
        "auto_sync_limit_reached",
        `Auto-sync limit reached after ${current.autoSyncCount} clean sync(s) with origin/${baseBranch}`,
        "review",
        [stage],
      );
      return { status: "blocked" };
    }
    const worktreePath = builderWorktreePath(this.home, project.slug, item.id);
    let result: GitMergeBaseResult;
    try {
      const raw = await this.runner.request<unknown>(
        "git.mergeBase",
        { repoPath: project.repoPath, worktreePath, branch, baseBranch },
        120_000,
      );
      result = parseGitMergeBaseResult(raw);
    } catch (error) {
      await this.setNote(item.id, `Auto-sync failed: ${this.sanitize(error)}`);
      return { status: "skipped" };
    }
    if (result.status === "up_to_date") return { status: "up_to_date" };
    if (result.status === "conflict") {
      return { status: "conflict", conflictedFiles: result.conflictedFiles };
    }
    let applied = false;
    await this.prisma.$transaction(async (tx) => {
      const fresh = await tx.item.findUnique({ where: { id: item.id } });
      if (!fresh || fresh.stage !== stage || fresh.headSha !== item.headSha) return;
      const autoSyncCount = fresh.autoSyncCount + 1;
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "reviewing",
          headSha: result.headSha,
          autoSyncCount,
          reviewJson: null,
          checksJson: "[]",
          mergeFailures: 0,
          nudges: 0,
          reason: null,
          reasonCode: null,
          resumeAction: null,
          finishedAt: null,
          note: null,
        },
      });
      await appendItemEvent(
        tx,
        item.id,
        "auto_sync_merged",
        `Auto-synced branch with origin/${baseBranch} (${autoSyncCount}/${MAX_AUTO_SYNC})`,
        {
          baseBranch,
          previousHeadSha: fresh.headSha,
          headSha: result.headSha,
          autoSyncCount,
        },
      );
      applied = true;
    });
    return { status: applied ? "merged" : "skipped" };
  }

  private async processBlockedWithPr(project: Project, globalSettings: FactorySettings): Promise<void> {
    const items = await this.prisma.item.findMany({
      where: { projectId: project.id, stage: "blocked", prNumber: { not: null } },
      orderBy: { createdAt: "asc" },
    });
    for (const item of items) {
      if (!item.prNumber) continue;
      const repo = `${project.githubOwner}/${project.githubRepo}`;
      const now = new Date(this.now());
      let view: PullRequestView;
      try {
        view = await ghPrView(repo, item.prNumber);
      } catch (error) {
        if (error instanceof GhError && error.code === "github_not_found") {
          if (item.reasonCode !== "pr_not_found") {
            await this.blockItem(item, "pr_not_found", "Pull request not found", "review", ["blocked"]);
          }
        } else if (error instanceof GhError && error.code === "github_network_error") {
          await this.setNote(item.id, `GitHub temporarily unavailable: ${this.sanitize(error)}`);
        }
        continue;
      }
      const state = view.state.toUpperCase();
      if (state === "MERGED") {
        await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is MERGED", now), item.prHeadObservedAt);
        const mergedAt = this.parseDate(view.mergedAt) ?? now;
        await this.settleMerged(item, mergedAt, view.mergeCommit?.oid ?? null, "external");
      } else if (state === "CLOSED") {
        await this.saveChecks(item, buildUnavailableMergeChecks("Pull request is CLOSED", now), item.prHeadObservedAt);
        await this.settleCancelled(item, "Pull request was closed without merging", now);
      } else if (state === "OPEN" && item.type === "review") {
        if (view.headRefOid && view.headRefOid !== item.headSha) {
          const settings = resolveItemSettings(globalSettings, project, item);
          await this.handleExternalPrHeadChange(project, item, view, settings, now);
        } else if (item.reasonCode === "pr_draft" && !view.isDraft) {
          await this.prisma.$transaction(async (tx) => {
            const current = await tx.item.findUnique({
              where: { id: item.id },
              select: { stage: true, reasonCode: true },
            });
            if (!current || current.stage !== "blocked" || current.reasonCode !== "pr_draft") return;
            await tx.item.update({
              where: { id: item.id },
              data: {
                stage: "reviewing",
                reason: null,
                reasonCode: null,
                resumeAction: null,
                finishedAt: null,
                note: null,
              },
            });
            await appendItemEvent(
              tx,
              item.id,
              "pr_ready_for_review",
              "PR draft status cleared; resuming merge gate",
              { prNumber: item.prNumber, headSha: item.headSha },
            );
          });
          this.scheduleTick();
        }
      }
    }
  }

  private async settleMerged(
    item: Item,
    mergedAt: Date,
    mergeSha: string | null,
    source: "auto" | "external",
  ): Promise<void> {
    const now = new Date(this.now());
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || ["merged", "cancelled", "rejected"].includes(current.stage)) return;
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "merged",
          ...(mergeSha ? { mergeSha } : {}),
          mergedAt,
          finishedAt: now,
          note: null,
          reason: null,
          reasonCode: null,
          resumeAction: null,
          nudges: 0,
          mergeFailures: 0,
        },
      });
      await appendItemEvent(tx, item.id, "merged", source === "auto" ? "PR merged with squash" : "PR merged", {
        prNumber: item.prNumber,
        prUrl: item.prUrl,
        headSha: item.headSha,
        mergeSha,
        mergedAt: mergedAt.toISOString(),
        source,
      });
    });
  }

  private async settleCancelled(item: Item, reason: string, now: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || ["merged", "cancelled", "rejected"].includes(current.stage)) return;
      const safeReason = reason.slice(0, 2000);
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "cancelled",
          reasonCode: "pr_closed_externally",
          reason: safeReason,
          finishedAt: now,
          note: null,
          resumeAction: null,
          nudges: 0,
        },
      });
      await appendItemEvent(tx, item.id, "cancelled", "Cancelled: pr_closed_externally", {
        reasonCode: "pr_closed_externally",
        reason: safeReason,
        prNumber: item.prNumber,
      });
    });
  }

  private async closeTerminalSessions(): Promise<void> {
    const sessions = await this.prisma.session.findMany({
      where: {
        OR: [
          {
            status: { in: ["starting", "busy", "idle"] },
            item: { stage: { in: ["merged", "cancelled"] } },
          },
          { status: "idle", item: { stage: "rejected" } },
        ],
      },
      select: { id: true },
    });
    for (const session of sessions) {
      try {
        await this.sessionService!.stop(session.id);
      } catch {
        this.sessionService!.revokeSessionToken(session.id);
        await this.prisma.session.updateMany({
          where: { id: session.id, status: { notIn: ["closed", "failed"] } },
          data: { status: "closed", endedAt: new Date(this.now()) },
        });
      }
    }
  }

  private async cleanupMergedItems(): Promise<void> {
    const items = await this.prisma.item.findMany({
      where: { stage: "merged" },
      include: { project: true },
      orderBy: { mergedAt: "asc" },
    });
    for (const item of items) {
      if (this.cleanedItems.has(item.id)) continue;
      const builderPath = builderWorktreePath(this.home!, item.project.slug, item.id);
      const evidenceDir = itemEvidenceDir(this.home!, item.project.slug, item.id);
      const paths = [builderPath];
      const reviewerSessions = await this.prisma.session.findMany({
        where: { itemId: item.id, role: "reviewer" },
        select: { worktreePath: true },
      });
      for (const session of reviewerSessions) {
        if (session.worktreePath && !paths.includes(session.worktreePath)) paths.push(session.worktreePath);
      }
      const itemWorktreeDir = join(this.home!, "worktrees", item.project.slug, item.id);
      if (existsSync(itemWorktreeDir)) {
        try {
          for (const entry of readdirSync(itemWorktreeDir, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith("review-")) continue;
            const reviewPath = join(itemWorktreeDir, entry.name);
            if (!paths.includes(reviewPath)) paths.push(reviewPath);
          }
        } catch {
          // Best-effort directory scan; recorded session worktrees are still removed above.
        }
      }
      let failures = 0;
      for (let index = 0; index < paths.length; index += 1) {
        const isLast = index === paths.length - 1;
        try {
          await this.runner!.request(
            "worktree.remove",
            {
              repoPath: item.project.repoPath,
              worktreePath: paths[index]!,
              force: true,
              ...(isLast ? {} : { prune: false }),
            },
            30_000,
          );
        } catch (error) {
          failures += 1;
          console.error(`[tick] cleanup failed for ${item.id}: ${this.sanitize(error)}`);
        }
      }
      if (failures === 0) {
        this.cleanedItems.add(item.id);
        this.cleanupAttempts.delete(item.id);
        try {
          rmdirSync(itemWorktreeDir);
        } catch {
          // Non-empty or already removed.
        }
        try {
          removeEvidenceDir(evidenceDir);
        } catch {
          // Best effort; evidence dir may be locked on Windows.
        }
        await this.prisma.$transaction(async (tx) => {
          const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
          if (!current || current.stage !== "merged") return;
          await appendItemEvent(tx, item.id, "cleanup", "Cleaned merged item worktrees", {
            worktrees: paths.length,
          });
        });
        continue;
      }
      const attempts = (this.cleanupAttempts.get(item.id) ?? 0) + 1;
      if (attempts >= 3) {
        this.cleanedItems.add(item.id);
        this.cleanupAttempts.delete(item.id);
        try {
          removeEvidenceDir(evidenceDir);
        } catch {
          // Best effort; evidence dir may be locked on Windows.
        }
        await this.prisma.$transaction(async (tx) => {
          const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
          if (!current || current.stage !== "merged") return;
          await appendItemEvent(tx, item.id, "cleanup_failed", "Failed to clean merged item worktrees", {
            worktrees: paths.length,
            failures,
            attempts,
          });
        });
      } else {
        this.cleanupAttempts.set(item.id, attempts);
      }
    }
  }

  private parseDate(value: string | null): Date | null {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private isTransientMergeError(error: unknown, safeMessage: string): boolean {
    if (error instanceof GhError && error.code === "github_network_error") return true;
    if (error instanceof GhError && error.code === "github_auth_required") return false;
    if (
      /branch protection|protected branch|policy prohibits|prohibits the merge|repository rule|not allowed to merge|forbidden/i.test(
        safeMessage,
      )
    ) {
      return false;
    }
    return /not mergeable|base branch was modified|head branch was modified|mergeability|still in progress|try again|temporarily|please retry/i.test(
      safeMessage,
    );
  }

  private async wasReviewerFailureSuperseded(itemId: string, session: Session): Promise<boolean> {
    if (!session.endedAt) return false;
    const marker = await this.prisma.itemEvent.findFirst({
      where: { itemId, type: { in: ["retry", "recovery"] } },
      orderBy: { seq: "desc" },
      select: { createdAt: true },
    });
    return marker !== null && marker.createdAt.getTime() >= session.endedAt.getTime();
  }

  private async activeSessionCount(projectId: string): Promise<number> {
    return this.prisma.session.count({
      where: { projectId, status: { in: ["starting", "busy"] } },
    });
  }

  private async startReviewerSession(
    project: Project,
    item: Item,
    settings: FactorySettings,
    latestBuilder: Session | null,
  ): Promise<void> {
    const sessionService = this.sessionService!;
    const runner = this.runner!;
    const home = this.home!;
    if (!item.headSha) return;
    if (!sessionService.hasAnyProvider()) {
      await this.setNote(item.id, "waiting for provider");
      return;
    }
    const reviewerCount = await this.prisma.session.count({
      where: { itemId: item.id, role: "reviewer" },
    });
    const reviewRound = reviewerCount + 1;
    const worktreePath = reviewerWorktreePath(home, project.slug, item.id, reviewRound);
    try {
      if (item.type === "review" && item.prNumber) {
        await runner.request("git.fetch", { repoPath: project.repoPath }, 120_000);
        await runner
          .request("git.fetch", { repoPath: project.repoPath, ref: `pull/${item.prNumber}/head` }, 120_000)
          .catch(() => { });
      }
      const raw = await runner.request<unknown>(
        "worktree.ensure",
        { repoPath: project.repoPath, worktreePath, mode: "detached", commit: item.headSha },
        120_000,
      );
      const ensured = parseWorktreeEnsureResult(raw);
      if (ensured.headSha !== item.headSha) {
        throw new Error(`Reviewer worktree is at ${ensured.headSha} instead of ${item.headSha}`);
      }
    } catch (error) {
      await runner
        .request("worktree.remove", { repoPath: project.repoPath, worktreePath, force: true }, 30_000)
        .catch(() => { });
      await this.blockItem(
        item,
        "reviewer_failed",
        `Could not prepare reviewer worktree: ${this.sanitize(error)}`,
        "review",
        ["reviewing"],
      );
      return;
    }

    const builderProvider =
      latestBuilder && (latestBuilder.provider === "antigravity" || latestBuilder.provider === "omp")
        ? latestBuilder.provider
        : null;
    let started;
    try {
      started = await sessionService.startSession({
        projectId: project.id,
        itemId: item.id,
        role: "reviewer",
        providerPreference: settings.reviewerProvider,
        builderProvider,
        model: settings.reviewerModel,
        thinking: settings.reviewerThinking,
        cwd: worktreePath,
        worktreePath,
        branchName: null,
        headSha: item.headSha,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await runner
        .request("worktree.remove", { repoPath: project.repoPath, worktreePath, force: true }, 30_000)
        .catch(() => { });
      if (message === "waiting for provider") {
        await this.setNote(item.id, "waiting for provider");
        return;
      }
      await this.blockItem(
        item,
        "provider_unavailable",
        this.sanitize(error),
        "review",
        ["reviewing"],
      );
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || current.stage !== "reviewing") return;
      await tx.item.update({ where: { id: item.id }, data: { nudges: 0, note: started.note ?? null } });
      await appendItemEvent(tx, item.id, "review_started", `Reviewer started (${started.provider})`, {
        sessionId: started.session.id,
        provider: started.provider,
        headSha: item.headSha,
        reviewRound,
      });
    });
    await this.promptReviewerSession(
      started.session,
      item,
      project,
      settings,
      started.note ?? null,
    );
  }

  private async promptReviewerSession(
    session: Session,
    item: Item,
    project: Project,
    settings: FactorySettings,
    note: string | null = null,
  ): Promise<void> {
    const home = this.home!;
    const baseBranch = item.baseBranch ?? project.defaultBranch;
    const headSha = item.headSha ?? "";
    const worktreePath = session.worktreePath ?? builderWorktreePath(home, project.slug, item.id);
    const evidenceDir = itemEvidenceDir(home, project.slug, item.id);
    const manifest = loadEvidenceManifest(evidenceDir, headSha);
    const evidenceImages = manifest ? resolveEvidenceImages(evidenceDir, manifest.images) : [];
    const evidence =
      manifest && (manifest.notes || evidenceImages.length > 0)
        ? {
          ...(manifest.notes ? { notes: manifest.notes } : {}),
          images: evidenceImages.map((image) => ({
            path: image.absolutePath,
            caption: image.caption,
          })),
        }
        : undefined;
    const prompt = buildReviewerPrompt({
      item,
      project,
      worktreePath,
      baseBranch,
      headSha,
      evidence,
      settings,
    });
    try {
      await this.sessionService!.prompt(session.id, prompt);
      await this.prisma.item.update({ where: { id: item.id }, data: { note } }).catch(() => { });
    } catch (error) {
      await closeReviewerSession({
        prisma: this.prisma,
        runner: this.runner!,
        session,
        repoPath: project.repoPath,
        mode: "stop",
        revoke: () => this.sessionService!.revokeSessionToken(session.id),
      });
      await this.blockItem(item, "provider_unavailable", this.sanitize(error), "review", ["reviewing"]);
    }
  }

  async returnToBuilder(
    itemId: string,
    checkFeedback?: string,
    options: ReturnToBuilderOptions = {},
  ): Promise<void> {
    const checkMode = typeof checkFeedback === "string";
    const source = checkMode ? (options.source ?? "checks") : "reviewer";
    const reviewIds = (options.consumedReviewIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    const globalSettings = await getGlobalSettings(this.prisma);
    const result = await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({
        where: { id: itemId },
        include: { project: true },
      });
      if (!current || current.type === "review") return null;
      let feedback = "";
      if (checkMode) {
        if (current.stage !== "reviewing" && current.stage !== "ready") return null;
        feedback = checkFeedback.trim();
      } else {
        if (current.stage !== "reviewing") return null;
        const review = parseReviewJson(current.reviewJson);
        if (!review || review.verdict !== "request_changes" || review.headSha !== current.headSha) return null;
        feedback = reviewToFeedback(review);
      }
      const currentSettings = resolveItemSettings(globalSettings, current.project, current);
      const now = new Date(this.now());
      const nextConsumedPrReviewIdsJson =
        reviewIds.length > 0
          ? JSON.stringify([
            ...new Set([...parseConsumedPrReviewIds(current.consumedPrReviewIdsJson), ...reviewIds]),
          ])
          : current.consumedPrReviewIdsJson;
      if (source === "human_pr_review" && reviewIds.length > 0) {
        await appendItemEvent(
          tx,
          itemId,
          "pr_human_feedback",
          `Human PR review requested changes (${reviewIds.length} review(s))`,
          {
            prNumber: current.prNumber,
            reviewIds,
            revisionRounds: current.revisionRounds,
          },
        );
      }
      if (current.revisionRounds >= currentSettings.maxRevisionRounds) {
        const reason = `Revision budget exhausted after ${current.revisionRounds} round(s)`;
        await tx.item.update({
          where: { id: itemId },
          data: {
            stage: "blocked",
            reasonCode: "revision_budget_exhausted",
            reason,
            resumeAction: "build",
            builderFeedback: feedback,
            nudges: 0,
            finishedAt: now,
            note: null,
            ...(reviewIds.length > 0 ? { consumedPrReviewIdsJson: nextConsumedPrReviewIdsJson } : {}),
          },
        });
        await appendItemEvent(tx, itemId, "blocked", "Blocked: revision_budget_exhausted", {
          reasonCode: "revision_budget_exhausted",
          reason,
          resumeAction: "build",
          revisionRounds: current.revisionRounds,
          ...(reviewIds.length > 0 ? { reviewIds } : {}),
        });
        return { kind: "blocked" as const };
      }
      const revisionRounds = current.revisionRounds + 1;
      const revisionNote =
        source === "human_pr_review"
          ? "Revision requested by human PR review"
          : source === "checks"
            ? "Revision requested by failed checks"
            : "Revision requested by reviewer";
      const updated = await tx.item.update({
        where: { id: itemId },
        data: {
          stage: "building",
          revisionRounds,
          builderFeedback: feedback,
          nudges: 0,
          mergeFailures: 0,
          note: revisionNote,
          reason: null,
          reasonCode: null,
          resumeAction: null,
          finishedAt: null,
          ...(reviewIds.length > 0 ? { consumedPrReviewIdsJson: nextConsumedPrReviewIdsJson } : {}),
          ...(checkMode ? {} : { checksJson: "[]" }),
        },
      });
      await appendItemEvent(
        tx,
        itemId,
        "returned_to_builder",
        source === "human_pr_review"
          ? `Human PR review requested changes; revision round ${revisionRounds}`
          : checkMode
            ? `Failed checks requested changes; revision round ${revisionRounds}`
            : `Reviewer requested changes; revision round ${revisionRounds}`,
        {
          headSha: current.headSha,
          revisionRounds,
          ...(source === "human_pr_review"
            ? { source, reviewIds }
            : checkMode
              ? { source: "checks" }
              : { verdict: "request_changes" }),
        },
      );
      return { kind: "updated" as const, project: current.project, item: updated };
    });
    if (!result || result.kind !== "updated") return;
    const settings = resolveItemSettings(globalSettings, result.project, result.item);
    await this.sendRevisionPrompt(result.project, result.item, settings);
  }

  private async sendRevisionPrompt(project: Project, item: Item, settings: FactorySettings): Promise<void> {
    if (!this.sessionService || !this.runner || !this.home) return;
    const latestBuilder = await this.prisma.session.findFirst({
      where: { itemId: item.id, role: "builder" },
      orderBy: { startedAt: "desc" },
    });
    const activeSessions = await this.activeSessionCount(project.id);
    if (latestBuilder && latestBuilder.status === "idle") {
      if (activeSessions >= settings.maxConcurrentSessions) {
        await this.setNote(item.id, "Waiting for provider slot");
        return;
      }
      await this.promptExistingBuilderSession(latestBuilder, item, project, settings);
      return;
    }
    if (!latestBuilder || latestBuilder.status === "closed" || latestBuilder.status === "failed") {
      if (latestBuilder) this.sessionService.revokeSessionToken(latestBuilder.id);
      if (activeSessions >= settings.maxConcurrentSessions) {
        await this.setNote(item.id, "Waiting for provider slot");
        return;
      }
      await this.startBuilderSession(project, item, settings, "resume");
    }
  }

  private async publishApprovedHead(
    project: Project,
    item: Item,
    settings: FactorySettings,
  ): Promise<void> {
    if (this.publishLocks.has(item.id)) return;
    const task = this.publishApprovedHeadUnlocked(project, item, settings).finally(() => {
      this.publishLocks.delete(item.id);
    });
    this.publishLocks.set(item.id, task);
    await task;
  }

  private async publishApprovedHeadUnlocked(
    project: Project,
    item: Item,
    settings: FactorySettings,
  ): Promise<void> {
    const review = parseReviewJson(item.reviewJson);
    const guard = checkPublishGuard(item, settings, review);
    if (!guard.allowed || !item.headSha) return;
    const runner = this.runner!;
    const home = this.home!;
    const headSha = item.headSha;
    const branch = item.branchName ?? `crispy/${item.id}`;
    const baseBranch = item.baseBranch ?? project.defaultBranch;
    const repo = `${project.githubOwner}/${project.githubRepo}`;
    const worktreePath = builderWorktreePath(home, project.slug, item.id);
    const evidenceDir = itemEvidenceDir(home, project.slug, item.id);
    const manifest = loadEvidenceManifest(evidenceDir, headSha);
    const resolvedImages = manifest ? resolveEvidenceImages(evidenceDir, manifest.images) : [];
    const evidence =
      manifest && (manifest.notes || resolvedImages.length > 0)
        ? {
          ...(manifest.notes ? { notes: manifest.notes } : {}),
          images: resolvedImages.map((image) => ({
            file: image.file,
            caption: image.caption,
          })),
        }
        : undefined;
    const hasImages = resolvedImages.length > 0;
    const bodyFile = hasImages
      ? join(evidenceDir, `pr-body-${item.id}.md`)
      : join(home, `pr-body-${item.id}.md`);
    await this.prisma.$transaction(async (tx) => {
      await appendItemEvent(tx, item.id, "publish_started", `Publishing approved head ${headSha}`, {
        headSha,
        baseBranch,
      });
    });
    try {
      const rawPush = await runner.request<unknown>(
        "git.push",
        { worktreePath, branch, headSha },
        120_000,
      );
      parseGitPushResult(rawPush);
      const openPrs = await ghPrListOpen(repo, branch);
      const existing = openPrs[0] ?? null;
      const attachments = resolvedImages.map((image) => `./${image.file}`);
      const writeBody = (includeImages: boolean): void => {
        writeFileSync(
          bodyFile,
          buildPullRequestBody({ item, review, home, evidence, includeImages }),
          { encoding: "utf8", mode: 0o600 },
        );
      };
      const publishOnce = async (includeAttachments: boolean): Promise<PublishedPullRequest> => {
        const options =
          includeAttachments && hasImages ? { attachments, cwd: evidenceDir } : undefined;
        if (existing) {
          const result = await ghPrEdit(repo, existing.number, bodyFile, options);
          return {
            prNumber: existing.number,
            prUrl: existing.url,
            updated: true,
            attachmentWarning: result.attachmentWarning,
          };
        }
        const created = await ghPrCreate(
          repo,
          baseBranch,
          branch,
          buildPullRequestTitle(item),
          bodyFile,
          options,
        );
        return {
          prNumber: created.number,
          prUrl: created.url,
          updated: false,
          attachmentWarning: created.attachmentWarning,
        };
      };
      writeBody(true);
      let published: PublishedPullRequest;
      let warning: string | undefined;
      try {
        published = await publishOnce(true);
        warning = published.attachmentWarning;
      } catch (error) {
        const message = this.sanitize(error);
        if (!hasImages || this.isAuthError(error, message)) throw error;
        warning = this.evidenceWarning(message);
        writeBody(false);
        published = await publishOnce(false);
        warning = published.attachmentWarning ?? warning;
      }
      const { prNumber, prUrl, updated } = published;
      const observedAt = new Date(this.now());
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.item.findUnique({
          where: { id: item.id },
          select: { stage: true, headSha: true },
        });
        if (!current || current.stage !== "reviewing" || current.headSha !== headSha) return;
        await tx.item.update({
          where: { id: item.id },
          data: {
            prNumber,
            prUrl,
            baseBranch,
            prHeadSha: headSha,
            prHeadObservedAt: observedAt,
            mergeFailures: 0,
            note: warning ? warning.slice(0, 500) : null,
          },
        });
        await appendItemEvent(
          tx,
          item.id,
          updated ? "pr_updated" : "pr_created",
          `${updated ? "Updated" : "Created"} PR #${prNumber}`,
          { prNumber, prUrl, headSha, baseBranch, updated },
        );
        if (warning) {
          await appendItemEvent(
            tx,
            item.id,
            "pr_evidence_warning",
            "PR evidence attachments failed; PR published with warning",
            { headSha, prNumber, warning: warning.slice(0, 500) },
          );
        }
      });
    } catch (error) {
      const message = this.sanitize(error);
      const reasonCode = this.isAuthError(error, message) ? "github_auth_required" : "pr_publish_failed";
      await this.prisma.$transaction(async (tx) => {
        await appendItemEvent(tx, item.id, "publish_failed", `Publish failed: ${reasonCode}`, {
          reasonCode,
          headSha,
          error: message,
        });
      });
      await this.blockItem(item, reasonCode, message, "review", ["reviewing"]);
    } finally {
      try {
        unlinkSync(bodyFile);
      } catch {
        // Temp body already removed.
      }
    }
  }

  private evidenceWarning(message: string): string {
    const safe = sanitizePrText(message, this.home ?? "").replace(/\s+/g, " ").trim();
    const clipped = safe.length > 300 ? `${safe.slice(0, 300)}...` : safe;
    return clipped.length > 0
      ? `PR evidence attachments failed to upload: ${clipped}`
      : "PR evidence attachments failed to upload";
  }

  private isAuthError(error: unknown, safeMessage: string): boolean {
    if (error instanceof GhError && error.code === "github_auth_required") return true;
    return /not logged in|gh auth login|authentication failed|bad credentials|unauthorized|http 401|http 403/i.test(
      safeMessage,
    );
  }

  private async hasTimedOut(session: Session, settings: FactorySettings): Promise<boolean> {
    const turnStart = await this.prisma.sessionEvent.findFirst({
      where: { sessionId: session.id, type: "turn_started" },
      orderBy: { seq: "desc" },
      select: { createdAt: true },
    });
    const startedAt = turnStart?.createdAt ?? session.startedAt;
    return this.now() - startedAt.getTime() >= settings.sessionTimeoutMinutes * 60_000;
  }

  private async latestTurnState(session: Session): Promise<TurnState> {
    const lastStart = await this.prisma.sessionEvent.findFirst({
      where: { sessionId: session.id, type: "turn_started" },
      orderBy: { seq: "desc" },
      select: { seq: true, createdAt: true },
    });
    if (!lastStart) {
      return { hasTurn: false, ended: false, startedAt: session.startedAt };
    }
    const lastEnd = await this.prisma.sessionEvent.findFirst({
      where: { sessionId: session.id, type: "session_turn_end" },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    return {
      hasTurn: true,
      // session_turn_end can be dropped once SessionEvent hits its row cap; status idle still means ended.
      ended: session.status === "idle" || (lastEnd?.seq ?? 0) > lastStart.seq,
      startedAt: lastStart.createdAt,
    };
  }

  private async setNote(itemId: string, note: string): Promise<void> {
    const safeNote = note.slice(0, 500);
    const current = await this.prisma.item.findUnique({
      where: { id: itemId },
      select: { note: true },
    });
    if (!current || current.note === safeNote) return;
    await this.prisma.item.update({ where: { id: itemId }, data: { note: safeNote } });
  }

  private async ciDiagnosticsFor(
    itemId: string,
    repo: string,
    headSha: string,
    rollup: unknown,
  ): Promise<CiDiagnosticEntry[]> {
    const key = `${itemId}:${headSha}`;
    const cached = this.ciDiagnosticsCache.get(key);
    if (cached) return cached;
    let entries: CiDiagnosticEntry[] = [];
    try {
      entries = await collectCiDiagnostics({ repo, headSha, rollup, home: this.home ?? "" });
    } catch {
      entries = [];
    }
    this.ciDiagnosticsCache.set(key, entries);
    return entries;
  }

  private async recordCiDiagnosticsEvent(
    itemId: string,
    headSha: string,
    entries: readonly CiDiagnosticEntry[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const key = `${itemId}:${headSha}`;
    if (this.recordedCiDiagnostics.has(key)) return;
    const diagnostics = formatCiDiagnostics(entries, CI_DIAGNOSTICS_MAX_CHARS);
    if (!diagnostics) return;
    const summary = entries
      .map((entry) => {
        const compact = entry.text.replace(/\s+/g, " ").trim();
        const snippet = compact.length > 160 ? `...${compact.slice(-160)}` : compact;
        return `${entry.label}: ${snippet}`;
      })
      .join(" | ");
    try {
      await this.prisma.$transaction(async (tx) => {
        await appendItemEvent(
          tx,
          itemId,
          "ci_diagnostics",
          `CI diagnostics: ${summary}`.slice(0, 1000),
          {
            headSha,
            checks: entries.map((entry) => entry.label),
            diagnostics,
          },
        );
      });
      this.recordedCiDiagnostics.add(key);
    } catch {
      // Best-effort diagnostics must never block the tick loop.
    }
  }

  private async buildCiFailureFeedback(
    item: Item,
    repo: string,
    headSha: string,
    rollup: unknown,
    checks: readonly MergeCheck[],
  ): Promise<string> {
    const base = buildFailedCheckFeedback(checks);
    if (!checks.some((check) => check.name === "ci" && check.state === "fail")) return base;
    const separator = "\n\n";
    if (base.length + separator.length >= CI_DIAGNOSTICS_MAX_CHARS) return base;
    const entries = await this.ciDiagnosticsFor(item.id, repo, headSha, rollup);
    if (entries.length === 0) return base;
    const diagnostics = formatCiDiagnostics(
      entries,
      CI_DIAGNOSTICS_MAX_CHARS - base.length - separator.length,
    );
    if (!diagnostics) return base;
    await this.recordCiDiagnosticsEvent(item.id, headSha, entries);
    return `${base}${separator}${diagnostics}`.slice(0, CI_DIAGNOSTICS_MAX_CHARS);
  }

  private async buildCiFailedReason(
    item: Item,
    repo: string,
    headSha: string,
    rollup: unknown,
    detail: string,
  ): Promise<string> {
    const base = detail.slice(0, 2000);
    const separator = "\n\n";
    if (base.length + separator.length >= 2000) return base;
    const entries = await this.ciDiagnosticsFor(item.id, repo, headSha, rollup);
    if (entries.length === 0) return base;
    const diagnostics = formatCiDiagnostics(entries, 2000 - base.length - separator.length);
    if (!diagnostics) return base;
    await this.recordCiDiagnosticsEvent(item.id, headSha, entries);
    return `${base}${separator}${diagnostics}`.slice(0, 2000);
  }

  private async blockItem(
    item: Item,
    reasonCode: string,
    reason: string,
    resumeAction: "build" | "review" | "merge",
    allowedStages: ItemStage[] = ["building"],
    note: string | null = null,
  ): Promise<void> {
    const now = new Date(this.now());
    const safeReason = reason.slice(0, 2000);
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
      if (!current || !allowedStages.includes(current.stage as ItemStage)) return;
      await tx.item.update({
        where: { id: item.id },
        data: {
          stage: "blocked",
          reasonCode,
          reason: safeReason,
          resumeAction,
          nudges: 0,
          finishedAt: now,
          note: note === null ? null : note.slice(0, 500),
        },
      });
      await appendItemEvent(tx, item.id, "blocked", `Blocked: ${reasonCode}`, {
        reasonCode,
        reason: safeReason,
        resumeAction,
      });
    });
  }

  private sanitize(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const home = this.home ?? "";
    const safe = home.length > 0 ? message.replaceAll(home, "$CRISPY_HOME") : message;
    return safe.length > 500 ? `${safe.slice(0, 500)}...` : safe;
  }
}
