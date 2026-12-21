import type { Server } from "bun";
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createFetchHandler } from "./api/routes";
import { DEFAULT_HOST, DEFAULT_PORT, readAppVersion, resolvePaths } from "./config";
import { createPrismaClient, configureSqlite } from "./db/client";
import { runMigrations } from "./db/migrate";
import { recoverAfterRunnerExit, recoverOnStartup } from "./factory/recovery";
import { TickEngine } from "./factory/tick";
import { McpServer } from "./mcp/server";
import { McpTokenRegistry } from "./mcp/tokens";
import { RunnerHost } from "./runner/host";
import { SessionService } from "./sessions/service";
import {
  isServerHealthy,
  readServerFile,
  removeServerFileIfOwned,
  writeServerFile,
} from "./server-info";

function parsePort(value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error("Port must be an integer between 1 and 65535.");
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new Error("Port must be an integer between 1 and 65535.");
  }
  return port;
}

function parseServeArgs(args: string[]): { port: number } {
  let port = DEFAULT_PORT;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--port") {
      port = parsePort(args[index + 1]);
      index += 1;
    } else if (arg.startsWith("--port=")) {
      port = parsePort(arg.slice("--port=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { port };
}

async function main(): Promise<void> {
  let port: number;
  try {
    ({ port } = parseServeArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  const paths = resolvePaths();
  for (const dir of [paths.home, join(paths.home, "projects"), join(paths.home, "worktrees"), join(paths.home, "logs")]) {
    mkdirSync(dir, { recursive: true });
  }

  const existing = readServerFile(paths.serverFile);
  if (existing) {
    if (await isServerHealthy(existing.url)) {
      console.error(`Server is already running at ${existing.url}`);
      process.exit(1);
    }
    // Stale or unreadable server.json; remove it before startup so clients never see it as live.
    try {
      unlinkSync(paths.serverFile);
    } catch {
      // Already removed.
    }
  }

  await runMigrations(paths.dbPath);

  const prisma = createPrismaClient(paths.dbPath);
  await configureSqlite(prisma);

  const url = `http://${DEFAULT_HOST}:${port}`;
  const token = randomBytes(32).toString("hex");

  let sessionService: SessionService | null = null;
  let ticker: TickEngine | null = null;
  let bootstrapped = false;
  const mcpTokens = new McpTokenRegistry();
  const runner = new RunnerHost({
    onNotification: (notification) => {
      if (!sessionService) return;
      return sessionService.handleNotification(notification);
    },
    onExit: (info) => {
      if (!bootstrapped || !ticker) return;
      void ticker
        .runExclusive(async () => {
          await recoverAfterRunnerExit(prisma, info.code, {
            onSessionFailed: (sessionId) => sessionService?.revokeSessionToken(sessionId),
          });
        })
        .then(() => ticker?.scheduleTick())
        .catch((error) => {
          console.error(`[recovery] runner exit recovery failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    },
    onReady: () => {
      if (bootstrapped) ticker?.scheduleTick();
    },
  });
  sessionService = new SessionService({
    prisma,
    runner,
    mcpTokens,
    mcpUrl: `http://${DEFAULT_HOST}:${port}/mcp`,
    onTurnEnd: () => {
      ticker?.scheduleTick();
    },
  });
  ticker = new TickEngine(prisma, {
    home: paths.home,
    sessionService,
    runner,
  });
  const mcp = new McpServer({
    prisma,
    runner,
    ticker,
    tokens: mcpTokens,
    home: paths.home,
    version: readAppVersion(),
  });
  await runner.start();
  await recoverOnStartup(prisma, {
    home: paths.home,
    runner,
    onSessionFailed: (sessionId) => mcpTokens.revokeSession(sessionId),
  });
  bootstrapped = true;
  ticker.start();

  let server: Server<undefined>;
  try {
    server = Bun.serve({
      hostname: DEFAULT_HOST,
      port,
      fetch: createFetchHandler({
        prisma,
        url,
        token,
        home: paths.home,
        runner,
        ticker,
        mcp,
        mcpTokens,
        onShutdown: () => {
          void shutdown();
        },
      }),
    });
  } catch (error) {
    await ticker.stop().catch(() => { });
    await runner.stop().catch(() => { });
    await prisma.$disconnect().catch(() => { });
    console.error(`Failed to listen on ${DEFAULT_HOST}:${port}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const info = { url, token };
  writeServerFile(paths.serverFile, info);
  console.error(`Crispy server listening on ${url}`);

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.stop(true);
    } catch {
      // Server already stopped.
    }
    try {
      await ticker.stop();
    } catch {
      // Ticker already stopped.
    }
    try {
      await runner.stop();
    } catch {
      // Runner already stopped.
    }
    try {
      await prisma.$disconnect();
    } catch {
      // Database already closed.
    }
    removeServerFileIfOwned(paths.serverFile, info);
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => {
      void shutdown();
    });
  }

  // The CLI launcher sends a shutdown line on stdin so shutdown works on Windows too.
  void (async () => {
    try {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of Bun.stdin.stream()) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.includes("shutdown")) {
          await shutdown();
          return;
        }
      }
      // When launched by the CLI, stdin closing means the parent process died.
      if (process.env.CRISPY_MANAGED_SERVER === "1") await shutdown();
    } catch {
      // No stdin available; signal handlers remain active.
    }
  })();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
