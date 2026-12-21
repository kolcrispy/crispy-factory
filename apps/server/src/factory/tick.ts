import {
  parseWorktreeEnsureResult,
  type FactorySettings,
  type ItemStage,
} from "@crispy-factory/contracts";
import type { Item, PrismaClient, Project, Session } from "@prisma/client";
import { builderWorktreePath } from "../config";
import { appendItemEvent } from "../db/items";
import { getGlobalSettings } from "../db/settings";
import { BUILDER_NUDGE_PROMPT, buildBuilderPrompt, resolveBuilderStep } from "../prompts/builder";
import type { SessionService } from "../sessions/service";
import { classifyHeuristic } from "./classify";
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
    await this.executeExclusive(options.project);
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
    await this.executeExclusive(undefined);
  }

  private executeExclusive(projectSlug?: string): Promise<void> {
    const run = this.mutex.runExclusive(async () => {
      this.tickRunning = true;
      try {
        await this.execute(projectSlug);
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

  private async execute(projectSlug?: string): Promise<void> {
    const projects = await this.prisma.project.findMany({
      where: { archivedAt: null, ...(projectSlug ? { slug: projectSlug } : {}) },
      select: { id: true, slug: true, repoPath: true, defaultBranch: true, settingsJson: true, githubOwner: true, githubRepo: true, name: true, kind: true, remoteUrl: true, createdAt: true, updatedAt: true, archivedAt: true },
      orderBy: { slug: "asc" },
    });
    const globalSettings = await getGlobalSettings(this.prisma);

    for (const project of projects) {
      await this.processQueued(project);
      if (this.sessionService && this.runner && this.home) {
        const projectSettings = resolveProjectSettings(globalSettings, project);
        await this.processBuilding(project, globalSettings);
        await this.processBacklog(project, globalSettings, projectSettings);
      }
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
        await this.blockItem(item, "session_interrupted", "Builder session failed", "build");
        sessionService.revokeSessionToken(latestSession.id);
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
          note: null,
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
    const step = resolveBuilderStep(item);
    const prompt = buildBuilderPrompt({
      item,
      project,
      worktreePath,
      branchName,
      baseBranch,
      settings,
      feedback: item.builderFeedback,
      step,
    });
    try {
      await this.sessionService!.prompt(session.id, prompt);
      await this.prisma.item.update({ where: { id: item.id }, data: { note: null } }).catch(() => { });
    } catch (error) {
      await this.blockItem(item, "provider_unavailable", this.sanitize(error), "build");
    }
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
      ended: (lastEnd?.seq ?? 0) > lastStart.seq,
      startedAt: lastStart.createdAt,
    };
  }

  private async setNote(itemId: string, note: string): Promise<void> {
    const current = await this.prisma.item.findUnique({
      where: { id: itemId },
      select: { note: true },
    });
    if (!current || current.note === note) return;
    await this.prisma.item.update({ where: { id: itemId }, data: { note } });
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
