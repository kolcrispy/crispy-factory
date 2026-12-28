import {
  parseSettingsOverride,
  type IssueLabelCleanupStatus,
  type ItemDto,
  type ItemEventDto,
  type ItemSource,
  type ItemStage,
  type SettingsOverride,
} from "@crispy-factory/contracts";
import type { Item, ItemEvent, Prisma, PrismaClient, Project } from "@prisma/client";
import { AppError } from "../errors";

function isoDate(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function parseJsonValue(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function itemSettingsFromJson(settingsJson: string): SettingsOverride {
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsJson);
  } catch {
    throw new Error("Stored item settings are not valid JSON");
  }
  return parseSettingsOverride(parsed, "item");
}

type ItemWithProject = Item & {
  project: { slug: string };
  sessions?: Array<{ id: string; role: string; provider: string; status: string }>;
};

function serializeItemRow(item: ItemWithProject): ItemDto {
  const { project, issueTriggerLabelsJson, prTriggerLabelsJson, consumedPrReviewIdsJson: _consumedPrReviewIdsJson, ...rest } = item;
  return {
    ...rest,
    type: rest.type as ItemDto["type"],
    stage: rest.stage as ItemStage,
    source: rest.source as ItemDto["source"],
    issueTriggerLabels: issueTriggerLabelsJson
      ? parseJsonArray(issueTriggerLabelsJson).filter((label): label is string => typeof label === "string")
      : [],
    issueLabelCleanupStatus: rest.issueLabelCleanupStatus as IssueLabelCleanupStatus | null,
    prAuthor: rest.prAuthor ?? null,
    prTriggerLabels: prTriggerLabelsJson
      ? parseJsonArray(prTriggerLabelsJson).filter((label): label is string => typeof label === "string")
      : [],
    prLabelCleanupStatus: rest.prLabelCleanupStatus as IssueLabelCleanupStatus | null,
    prReviewPostedHeadSha: rest.prReviewPostedHeadSha ?? null,
    projectSlug: project.slug,
    settings: itemSettingsFromJson(item.settingsJson),
    classification: parseJsonValue(item.classificationJson),
    acceptance: parseJsonArray(item.acceptanceJson),
    reproduction: parseJsonValue(item.reproductionJson),
    review: parseJsonValue(item.reviewJson),
    checks: parseJsonArray(item.checksJson),
    sessions: (item.sessions ?? []).map((session) => ({
      id: session.id,
      role: session.role,
      provider: session.provider,
      status: session.status,
    })),
    prHeadObservedAt: isoDate(item.prHeadObservedAt),
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    startedAt: isoDate(item.startedAt),
    mergedAt: isoDate(item.mergedAt),
    finishedAt: isoDate(item.finishedAt),
  } as ItemDto;
}

export function serializeItem(item: ItemWithProject): ItemDto {
  return serializeItemRow(item);
}

export function serializeItemEvent(event: ItemEvent): ItemEventDto {
  return {
    id: event.id,
    itemId: event.itemId,
    seq: event.seq,
    type: event.type,
    message: event.message,
    payloadJson: event.payloadJson,
    payload: parseJsonValue(event.payloadJson),
    createdAt: event.createdAt.toISOString(),
  };
}

export async function appendItemEvent(
  tx: Prisma.TransactionClient,
  itemId: string,
  type: string,
  message: string,
  payload?: unknown,
): Promise<ItemEvent> {
  const last = await tx.itemEvent.findFirst({
    where: { itemId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return tx.itemEvent.create({
    data: {
      itemId,
      seq: (last?.seq ?? 0) + 1,
      type,
      message,
      payloadJson: payload === undefined ? null : JSON.stringify(payload),
      createdAt: new Date(),
    },
  });
}

export interface CreateItemIssueInput {
  number: number;
  url: string;
  author: string;
  triggerLabels: string[];
}

export interface CreateItemRecordInput {
  title: string;
  body: string;
  type?: "bug" | "feature" | "docs";
  settings?: SettingsOverride;
  source?: ItemSource;
  classificationBy?: "user" | "label";
  issue?: CreateItemIssueInput;
}

export interface CreatePrReviewItemRecordInput {
  title: string;
  body: string;
  source: ItemSource;
  settings?: SettingsOverride;
  pr: {
    number: number;
    url: string;
    author: string;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    triggerLabels: string[];
  };
}

export async function createPrReviewItemWithEvents(
  prisma: PrismaClient,
  project: Project,
  input: CreatePrReviewItemRecordInput,
): Promise<ItemDto> {
  const now = new Date();
  const triggerLabels = input.pr.triggerLabels;
  const prLabelCleanupStatus: IssueLabelCleanupStatus | null =
    triggerLabels.length > 0 ? "pending" : null;
  const classification = {
    type: "review" as const,
    by: input.source === "github_pr" ? ("label" as const) : ("user" as const),
    at: now.toISOString(),
  };

  const item = await prisma.$transaction(async (tx) => {
    const created = await tx.item.create({
      data: {
        projectId: project.id,
        title: input.title,
        body: input.body,
        type: "review",
        stage: "reviewing",
        source: input.source,
        prNumber: input.pr.number,
        prUrl: input.pr.url,
        prAuthor: input.pr.author || null,
        prTriggerLabelsJson: triggerLabels.length > 0 ? JSON.stringify(triggerLabels) : null,
        prLabelCleanupStatus,
        branchName: input.pr.headRefName || null,
        headSha: input.pr.headRefOid,
        prHeadSha: input.pr.headRefOid,
        prHeadObservedAt: now,
        baseBranch: input.pr.baseRefName || project.defaultBranch,
        classificationJson: JSON.stringify(classification),
        settingsJson: JSON.stringify(input.settings ?? {}),
        startedAt: now,
      },
    });
    await appendItemEvent(tx, created.id, "created", "Item created in reviewing", {
      stage: "reviewing",
      type: "review",
      source: input.source,
      prNumber: input.pr.number,
      prUrl: input.pr.url,
      prAuthor: input.pr.author,
      headSha: input.pr.headRefOid,
    });
    if (input.source === "github_pr") {
      await appendItemEvent(tx, created.id, "pr_intake", `Created from GitHub PR #${input.pr.number}`, {
        prNumber: input.pr.number,
        prUrl: input.pr.url,
        prAuthor: input.pr.author,
        headSha: input.pr.headRefOid,
        triggerLabels,
      });
    }
    return tx.item.findUniqueOrThrow({
      where: { id: created.id },
      include: { project: { select: { slug: true } }, sessions: true },
    });
  });

  return serializeItemRow(item);
}

export async function createItemWithEvents(
  prisma: PrismaClient,
  project: Project,
  input: CreateItemRecordInput,
): Promise<ItemDto> {
  const now = new Date();
  const stage: ItemStage = input.type ? "backlog" : "queued";
  const source = input.source ?? "cli";
  const classification = input.type
    ? { type: input.type, by: input.classificationBy ?? "user", at: now.toISOString() }
    : null;
  const triggerLabels = input.issue?.triggerLabels ?? [];
  const issueLabelCleanupStatus: IssueLabelCleanupStatus | null =
    triggerLabels.length > 0 ? "pending" : null;

  const item = await prisma.$transaction(async (tx) => {
    const created = await tx.item.create({
      data: {
        projectId: project.id,
        title: input.title,
        body: input.body,
        type: input.type ?? null,
        stage,
        source,
        issueNumber: input.issue?.number ?? null,
        issueUrl: input.issue?.url ?? null,
        issueAuthor: input.issue?.author || null,
        issueTriggerLabelsJson: triggerLabels.length > 0 ? JSON.stringify(triggerLabels) : null,
        issueLabelCleanupStatus,
        classificationJson: classification ? JSON.stringify(classification) : null,
        settingsJson: JSON.stringify(input.settings ?? {}),
      },
    });
    await appendItemEvent(tx, created.id, "created", `Item created in ${stage}`, {
      stage,
      type: input.type ?? null,
      source,
      ...(input.issue
        ? {
          issueNumber: input.issue.number,
          issueUrl: input.issue.url,
          issueAuthor: input.issue.author,
        }
        : {}),
    });
    if (input.issue && source === "github_issue") {
      await appendItemEvent(tx, created.id, "issue_intake", `Created from GitHub issue #${input.issue.number}`, {
        issueNumber: input.issue.number,
        issueUrl: input.issue.url,
        issueAuthor: input.issue.author,
        triggerLabels: input.issue.triggerLabels,
      });
    }
    if (classification) {
      await appendItemEvent(
        tx,
        created.id,
        "classified",
        `Classified as ${classification.type} (${classification.by})`,
        classification,
      );
    }
    return created;
  });

  return requireItemDto(prisma, item.id);
}

export async function requireItemDto(prisma: PrismaClient, id: string): Promise<ItemDto> {
  const item = await prisma.item.findUnique({
    where: { id },
    include: {
      project: { select: { slug: true } },
      sessions: {
        select: { id: true, role: true, provider: true, status: true },
        orderBy: { startedAt: "desc" },
        take: 5,
      },
    },
  });
  if (!item) {
    throw new AppError("item_not_found", 404, `Item not found: ${id}`);
  }
  return serializeItem(item);
}

export interface ListItemsFilter {
  projectId?: string;
  stage?: ItemStage;
  limit: number;
}

export async function listItemDtos(prisma: PrismaClient, filter: ListItemsFilter): Promise<ItemDto[]> {
  const items = await prisma.item.findMany({
    where: {
      ...(filter.projectId ? { projectId: filter.projectId } : { project: { archivedAt: null } }),
      ...(filter.stage ? { stage: filter.stage } : {}),
    },
    include: {
      project: { select: { slug: true } },
      sessions: {
        select: { id: true, role: true, provider: true, status: true },
        orderBy: { startedAt: "desc" },
        take: 2,
      },
    },
    orderBy: { createdAt: "desc" },
    take: filter.limit,
  });
  return items.map(serializeItem);
}

export async function listItemEventDtos(
  prisma: PrismaClient,
  itemId: string,
  afterSeq: number,
): Promise<ItemEventDto[]> {
  const item = await prisma.item.findUnique({ where: { id: itemId }, select: { id: true } });
  if (!item) {
    throw new AppError("item_not_found", 404, `Item not found: ${itemId}`);
  }
  const events = await prisma.itemEvent.findMany({
    where: { itemId, seq: { gt: afterSeq } },
    orderBy: { seq: "asc" },
  });
  return events.map(serializeItemEvent);
}
