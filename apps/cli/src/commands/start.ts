import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { Command } from "commander";
import { CliError, ExitCode, crispyPaths, fetchHealth, printJson, readServerInfo } from "../client";
import { addHelpText } from "../help";
import { SERVER_ENTRY, parsePortOption } from "./serve";

function readLogTail(logFile: string, startOffset: number): string {
  try {
    const content = readFileSync(logFile).subarray(startOffset).toString("utf8").trim();
    return content.slice(0, 500);
  } catch {
    return "";
  }
}

export function createStartCommand(): Command {
  return addHelpText(
    new Command("start")
      .description("Start the local Crispy Factory daemon in the background on 127.0.0.1")
      .option("--port <port>", "Port to listen on (default: 4317)", parsePortOption)
      .option("--json", "Print result as JSON")
      .action(async (options: { port?: number; json?: boolean }) => {
        const port = options.port ?? 4317;
        const paths = crispyPaths();
        const existing = readServerInfo(paths.serverFile);

        if (existing && (await fetchHealth(existing.url))) {
          const parsedUrl = new URL(existing.url);
          const existingPort = Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80));
          if (options.port !== undefined && existingPort !== options.port) {
            throw new CliError(
              `Server is already running at ${existing.url}. Run \`crispy stop\` before starting on port ${options.port}.`,
              ExitCode.Conflict,
            );
          }
          if (options.json) {
            printJson({ ok: true, alreadyRunning: true, url: existing.url, logFile: paths.logFile });
            return;
          }
          process.stdout.write(`Server is already running at ${existing.url}\nLogs: ${paths.logFile}\n`);
          return;
        }

        if (existing) {
          try {
            unlinkSync(paths.serverFile);
          } catch {
            // Already removed.
          }
        }

        mkdirSync(dirname(paths.logFile), { recursive: true });
        const logStartOffset = existsSync(paths.logFile) ? statSync(paths.logFile).size : 0;
        const env = { ...process.env };
        delete env.CRISPY_MANAGED_SERVER;

        let child: ReturnType<typeof Bun.spawn>;
        const logFd = openSync(paths.logFile, "a");
        try {
          child = Bun.spawn([process.execPath, SERVER_ENTRY, "--port", String(port)], {
            stdin: "ignore",
            stdout: logFd,
            stderr: logFd,
            env,
            detached: true,
          });
        } finally {
          closeSync(logFd);
        }

        const expectedUrl = `http://127.0.0.1:${port}`;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const info = readServerInfo(paths.serverFile);
          if (info && info.url === expectedUrl && (await fetchHealth(info.url, 1000))) {
            child.unref();
            if (options.json) {
              printJson({ ok: true, alreadyRunning: false, url: info.url, pid: child.pid, logFile: paths.logFile });
              return;
            }
            process.stdout.write(`Crispy server started at ${info.url}\nLogs: ${paths.logFile}\n`);
            return;
          }
          if (child.exitCode !== null) {
            const detail = readLogTail(paths.logFile, logStartOffset);
            throw new CliError(
              `Server failed to start (exit ${child.exitCode})${detail ? `: ${detail}` : ""}. Check logs at ${paths.logFile}.`,
              child.exitCode === 2 ? ExitCode.Usage : ExitCode.Error,
            );
          }
          await Bun.sleep(100);
        }

        try {
          child.kill();
        } catch {
          // Process already exited.
        }
        throw new CliError(
          `Timed out waiting for server on ${expectedUrl}. Check logs at ${paths.logFile}.`,
          ExitCode.Error,
        );
      }),
    {
      examples: ["crispy start", "crispy start --port 4317", "crispy start --json"],
      exitCodes: [
        "0  server started or already running",
        "1  general error",
        "2  validation or usage error",
        "5  server already running on a different port",
      ],
    },
  );
}
