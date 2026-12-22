import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  parseErrorResponse,
  parseServerFile,
  parseStatusResponse,
  type ServerFile,
  type StatusResponse,
} from "@crispy-factory/contracts";

export const ExitCode = {
  Success: 0,
  Error: 1,
  Usage: 2,
  ServerUnreachable: 3,
  NotFound: 4,
  Conflict: 5,
} as const;

export const SERVER_NOT_RUNNING_MESSAGE = "Server is not running. Start it with `crispy start`.";

export class CliError extends Error {
  override name = "CliError";
  readonly exitCode: number;

  constructor(message: string, exitCode: number = ExitCode.Error) {
    super(message);
    this.exitCode = exitCode;
  }
}

export interface CrispyPaths {
  home: string;
  dbPath: string;
  serverFile: string;
  logFile: string;
}

export function crispyPaths(): CrispyPaths {
  const configured = process.env.CRISPY_HOME?.trim();
  const home = configured ? resolve(configured) : join(homedir(), ".crispy-factory");
  return {
    home,
    dbPath: join(home, "crispy.db"),
    serverFile: join(home, "server.json"),
    logFile: join(home, "logs", "server.log"),
  };
}

export function readServerInfo(serverFile: string): ServerFile | null {
  try {
    return parseServerFile(JSON.parse(readFileSync(serverFile, "utf8")));
  } catch {
    return null;
  }
}

export async function fetchStatusFromServer(info: ServerFile): Promise<StatusResponse | null> {
  try {
    const response = await fetch(new URL("/api/status", info.url), {
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    return parseStatusResponse(await response.json());
  } catch {
    return null;
  }
}

export async function fetchHealth(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function apiRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const info = readServerInfo(crispyPaths().serverFile);
  if (!info) {
    throw new CliError(SERVER_NOT_RUNNING_MESSAGE, ExitCode.ServerUnreachable);
  }

  let response: Response;
  try {
    response = await fetch(new URL(path, info.url), {
      method,
      headers: {
        authorization: `Bearer ${info.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CliError(SERVER_NOT_RUNNING_MESSAGE, ExitCode.ServerUnreachable);
  }

  if (!response.ok) {
    let message = `Server request failed with status ${response.status}`;
    try {
      const parsed = parseErrorResponse(await response.json());
      message = parsed.error.message.startsWith(parsed.error.code)
        ? parsed.error.message
        : `${parsed.error.code}: ${parsed.error.message}`;
    } catch {
      // Non-JSON error body; keep the status message.
    }
    const exitCode =
      response.status === 404
        ? ExitCode.NotFound
        : response.status === 409
          ? ExitCode.Conflict
          : response.status === 400 || response.status === 422
            ? ExitCode.Usage
            : ExitCode.Error;
    throw new CliError(message, exitCode);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new CliError("Server returned invalid JSON", ExitCode.Error);
  }
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
