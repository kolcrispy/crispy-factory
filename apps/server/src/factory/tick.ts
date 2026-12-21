import type { PrismaClient } from "@prisma/client";
import { appendItemEvent } from "../db/items";
import { classifyHeuristic } from "./classify";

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

export class TickEngine {
  private readonly mutex = new AsyncMutex();
  private interval: Timer | null = null;
  private scheduleTimer: Timer | null = null;
  private tickRunning = false;
  private tickAgain = false;
  private activeTick: Promise<void> | null = null;
  private stopped = false;
  private currentStatus: TickStatus = { lastAt: null, lastError: null };

  constructor(
    private readonly prisma: PrismaClient,
    private readonly intervalMs = 5000,
  ) { }

  getStatus(): TickStatus {
    return { ...this.currentStatus };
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
        this.currentStatus = { lastAt: new Date().toISOString(), lastError: null };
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
      select: { id: true },
    });

    for (const project of projects) {
      const queued = await this.prisma.item.findMany({
        where: { projectId: project.id, stage: "queued" },
        orderBy: { createdAt: "asc" },
      });
      for (const item of queued) {
        const classification = classifyHeuristic(item.title, item.body);
        await this.prisma.$transaction(async (tx) => {
          const current = await tx.item.findUnique({ where: { id: item.id }, select: { stage: true } });
          if (!current || current.stage !== "queued") return;
          const at = new Date();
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
  }
}
