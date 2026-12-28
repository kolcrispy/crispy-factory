import type { SessionDto, SessionEventDto } from "@crispy-factory/contracts";
import type { PrismaClient, Session, SessionEvent } from "@prisma/client";
import { AppError } from "../errors";

function parseJsonValue(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function serializeSession(session: Session): SessionDto {
  return {
    id: session.id,
    role: session.role,
    provider: session.provider,
    status: session.status,
    headSha: session.headSha,
    startedAt: session.startedAt.toISOString(),
    lastEventAt: session.lastEventAt ? session.lastEventAt.toISOString() : null,
    endedAt: session.endedAt ? session.endedAt.toISOString() : null,
    lastError: session.lastError,
  };
}

export function serializeSessionEvent(event: SessionEvent): SessionEventDto {
  return {
    id: event.id,
    sessionId: event.sessionId,
    seq: event.seq,
    type: event.type,
    payloadJson: event.payloadJson,
    payload: parseJsonValue(event.payloadJson),
    createdAt: event.createdAt.toISOString(),
  };
}

export async function listItemSessionDtos(
  prisma: PrismaClient,
  itemId: string,
): Promise<SessionDto[]> {
  const item = await prisma.item.findUnique({ where: { id: itemId }, select: { id: true } });
  if (!item) {
    throw new AppError("item_not_found", 404, `Item not found: ${itemId}`);
  }
  const sessions = await prisma.session.findMany({
    where: { itemId },
    orderBy: [{ startedAt: "asc" }, { id: "asc" }],
  });
  return sessions.map(serializeSession);
}

export async function requireSessionDto(prisma: PrismaClient, id: string): Promise<SessionDto> {
  const session = await prisma.session.findUnique({ where: { id } });
  if (!session) {
    throw new AppError("session_not_found", 404, `Session not found: ${id}`);
  }
  return serializeSession(session);
}

export async function listSessionEventDtos(
  prisma: PrismaClient,
  sessionId: string,
  afterSeq: number,
): Promise<SessionEventDto[]> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { id: true },
  });
  if (!session) {
    throw new AppError("session_not_found", 404, `Session not found: ${sessionId}`);
  }
  const events = await prisma.sessionEvent.findMany({
    where: { sessionId, seq: { gt: afterSeq } },
    orderBy: { seq: "asc" },
  });
  return events.map(serializeSessionEvent);
}
