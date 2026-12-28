import { Command } from "commander";
import {
  parseItemDto,
  parseSessionDto,
  parseSessionEvents,
  parseSessionList,
  type SessionDto,
  type SessionEventDto,
} from "@crispy-factory/contracts";
import { CliError, ExitCode, apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

const SETTLED_ITEM_STAGES: Record<string, true> = {
  ready: true,
  blocked: true,
  merged: true,
  rejected: true,
  cancelled: true,
};

export interface SessionLogsOptions {
  follow?: boolean;
  verbose?: boolean;
  raw?: boolean;
  json?: boolean;
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function formatPair(value: Record<string, unknown>): string {
  const requested = typeof value.requested === "string" ? value.requested : "-";
  const applied = typeof value.applied === "string" ? value.applied : "-";
  return `${requested} -> ${applied}`;
}

function formatToolEvent(payload: Record<string, unknown>): string {
  const nested = asObject(payload.toolCall);
  const tool = Object.keys(nested).length > 0 ? nested : payload;
  const title =
    typeof tool.title === "string"
      ? tool.title
      : typeof tool.name === "string"
        ? tool.name
        : typeof tool.toolCallId === "string"
          ? tool.toolCallId
          : typeof payload.toolCallId === "string"
            ? payload.toolCallId
            : "tool call";
  const status =
    typeof tool.status === "string"
      ? tool.status
      : typeof payload.status === "string"
        ? payload.status
        : undefined;
  const rawInput = tool.rawInput ?? payload.rawInput;
  const inputPart = rawInput === undefined ? "" : ` ${JSON.stringify(rawInput)}`;
  return `tool: ${title}${status ? ` [${status}]` : ""}${inputPart}`;
}

function formatPermissionEvent(payload: Record<string, unknown>): string {
  const request = asObject(payload.request);
  const toolCall = asObject(request.toolCall);
  const title =
    typeof toolCall.title === "string"
      ? toolCall.title
      : typeof toolCall.toolCallId === "string"
        ? toolCall.toolCallId
        : "request";
  const outcome = typeof payload.outcome === "string" ? payload.outcome : "requested";
  const optionId =
    typeof payload.selectedOptionId === "string" ? ` (${payload.selectedOptionId})` : "";
  return `permission: ${title} -> ${outcome}${optionId}`;
}

function formatConfigEvent(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof payload.provider === "string") parts.push(`provider=${payload.provider}`);
  const model = asObject(payload.model);
  if (Object.keys(model).length > 0) parts.push(`model=${formatPair(model)}`);
  const thinking = asObject(payload.thinking);
  if (Object.keys(thinking).length > 0) parts.push(`thinking=${formatPair(thinking)}`);
  const warnings = Array.isArray(payload.warnings)
    ? payload.warnings.filter((warning): warning is string => typeof warning === "string")
    : [];
  if (warnings.length > 0) parts.push(`warnings=${warnings.join("; ")}`);
  return `config: ${parts.length > 0 ? parts.join(" ") : JSON.stringify(payload)}`;
}

function formatSessionEvent(event: SessionEventDto, verbose: boolean): string | null {
  const base = `[${event.seq}] ${event.createdAt}`;
  const payload = asObject(event.payload);
  switch (event.type) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      if (event.type === "agent_thought_chunk" && !verbose) return null;
      const content = asObject(payload.content);
      const text =
        typeof content.text === "string"
          ? content.text
          : typeof payload.text === "string"
            ? payload.text
            : JSON.stringify(event.payload);
      return `${base} ${event.type === "agent_thought_chunk" ? "thought" : "agent"}: ${text}`;
    }
    case "tool_call":
    case "tool_call_update":
      return `${base} ${formatToolEvent(payload)}`;
    case "permission_request":
      return `${base} ${formatPermissionEvent(payload)}`;
    case "session_config":
      return `${base} ${formatConfigEvent(payload)}`;
    case "session_state": {
      const status = typeof payload.status === "string" ? payload.status : JSON.stringify(event.payload);
      return `${base} session_state: ${status}`;
    }
    case "session_turn_end": {
      const stopReason = typeof payload.stopReason === "string" ? payload.stopReason : "unknown";
      const error = typeof payload.error === "string" ? ` (${payload.error})` : "";
      return `${base} turn end: ${stopReason}${error}`;
    }
    case "turn_started":
      return `${base} turn_started`;
    case "truncated": {
      const reason = typeof payload.reason === "string" ? payload.reason : "truncated";
      const originalType =
        typeof payload.originalType === "string" ? ` (${payload.originalType})` : "";
      return `${base} truncated${originalType}: ${reason}`;
    }
    default:
      return `${base} ${event.type}: ${JSON.stringify(event.payload)}`;
  }
}

interface SessionLogWriter {
  banner: (session: SessionDto) => void;
  emit: (events: SessionEventDto[]) => void;
  finish: () => void;
}

function createSessionLogWriter(
  options: SessionLogsOptions,
  collected: SessionEventDto[],
): SessionLogWriter {
  if (options.json) {
    return {
      banner: () => { },
      emit: (events) => {
        collected.push(...events);
      },
      finish: () => {
        printJson(collected);
      },
    };
  }
  return {
    banner: (session) => {
      process.stdout.write(
        `\n--- Session ${session.id} (${session.role}/${session.provider}/${session.status}) ---\n`,
      );
    },
    emit: (events) => {
      for (const event of events) {
        if (options.raw) {
          process.stdout.write(
            `${event.seq}  ${event.createdAt}  [${event.type}] ${event.payloadJson}\n`,
          );
          continue;
        }
        const line = formatSessionEvent(event, Boolean(options.verbose));
        if (line !== null) process.stdout.write(`${line}\n`);
      }
    },
    finish: () => { },
  };
}

export async function runSessionLogs(
  sessionId: string,
  options: SessionLogsOptions,
): Promise<void> {
  const collected: SessionEventDto[] = [];
  const writer = createSessionLogWriter(options, collected);
  const encodedSessionId = encodeURIComponent(sessionId);
  let after = 0;
  while (true) {
    const events = parseSessionEvents(
      await apiRequest<unknown>(
        "GET",
        `/api/sessions/${encodedSessionId}/events?after=${after}`,
      ),
    );
    writer.emit(events);
    if (events.length > 0) after = events[events.length - 1]!.seq;
    if (!options.follow) break;
    const session = parseSessionDto(
      await apiRequest<unknown>("GET", `/api/sessions/${encodedSessionId}`),
    );
    const terminal = session.status === "closed" || session.status === "failed";
    if (terminal && events.length === 0) break;
    if (terminal) continue;
    await Bun.sleep(1000);
  }
  writer.finish();
}

export async function runItemSessionLogs(
  itemId: string,
  sessionId: string | undefined,
  options: SessionLogsOptions,
): Promise<void> {
  if (sessionId) {
    await runSessionLogs(sessionId, options);
    return;
  }
  const collected: SessionEventDto[] = [];
  const writer = createSessionLogWriter(options, collected);
  const encodedItemId = encodeURIComponent(itemId);
  const afterBySession = new Map<string, number>();
  const startedSessions = new Set<string>();
  while (true) {
    const sessions = parseSessionList(
      await apiRequest<unknown>("GET", `/api/items/${encodedItemId}/sessions`),
    );
    let gotEvent = false;
    for (const session of sessions) {
      if (!startedSessions.has(session.id)) {
        startedSessions.add(session.id);
        writer.banner(session);
      }
      const after = afterBySession.get(session.id) ?? 0;
      const events = parseSessionEvents(
        await apiRequest<unknown>(
          "GET",
          `/api/sessions/${encodeURIComponent(session.id)}/events?after=${after}`,
        ),
      );
      if (events.length > 0) {
        gotEvent = true;
        afterBySession.set(session.id, events[events.length - 1]!.seq);
        writer.emit(events);
      }
    }
    if (!options.follow) break;
    const item = parseItemDto(await apiRequest<unknown>("GET", `/api/items/${encodedItemId}`));
    if (SETTLED_ITEM_STAGES[item.stage]) {
      if (!gotEvent) break;
      continue;
    }
    await Bun.sleep(1000);
  }
  writer.finish();
}

export function createSessionCommand(): Command {
  const session = addHelpText(new Command("session").description("Inspect agent session logs"), {
    examples: [
      "crispy session logs <sessionId>",
      "crispy session logs <sessionId> --follow",
      "crispy session logs <sessionId> --raw",
      "crispy session logs <sessionId> --json",
      "crispy help session logs",
    ],
  });
  session.action(() => {
    session.outputHelp();
    throw new CliError("", ExitCode.Usage);
  });

  session.addCommand(
    addHelpText(
      new Command("logs")
        .description("Show the event timeline for an agent session")
        .argument("<sessionId>", "Session ID")
        .option("--follow", "Poll for new events until the session is closed or failed")
        .option("--verbose", "Include agent thought chunks")
        .option("--raw", "Print the full payload JSON for each event")
        .option("--json", "Print events as JSON")
        .action(async (sessionId: string, options: SessionLogsOptions) => {
          await runSessionLogs(sessionId, options);
        }),
      {
        examples: [
          "crispy session logs <sessionId>",
          "crispy session logs <sessionId> --verbose",
          "crispy session logs <sessionId> --raw",
          "crispy session logs <sessionId> --json",
          "crispy session logs <sessionId> --follow",
        ],
      },
    ),
  );

  return session;
}
