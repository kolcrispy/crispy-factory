import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import { CliError, ExitCode } from "../client";
import { addHelpText } from "../help";

export const SERVER_ENTRY = fileURLToPath(new URL("../../../server/src/index.ts", import.meta.url));

export function parsePortOption(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError("Port must be an integer between 1 and 65535.");
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new InvalidArgumentError("Port must be an integer between 1 and 65535.");
  }
  return port;
}

export function createServeCommand(): Command {
  return addHelpText(
    new Command("serve")
      .description("Run the local Crispy Factory daemon in the foreground on 127.0.0.1")
      .option("--port <port>", "Port to listen on (default: 4317)", parsePortOption, 4317)
      .action(async (options: { port: number }) => {
        const child = Bun.spawn([process.execPath, SERVER_ENTRY, "--port", String(options.port)], {
          stdin: "pipe",
          stdout: "inherit",
          stderr: "inherit",
          env: { ...process.env, CRISPY_MANAGED_SERVER: "1" },
          // Keep detached:true so the server survives abrupt launcher termination to unlink server.json;
          // child spawns (runner, gh, git, prisma, ACP) set windowsHide:true to suppress console popups.
          detached: true,
        });

        // Forward stdin so a parent process can request shutdown cross-platform (e.g. tests or wrappers).
        const stdinReader = Bun.stdin.stream().getReader();
        void (async () => {
          try {
            while (true) {
              const { value, done } = await stdinReader.read();
              if (done) break;
              if (value) {
                child.stdin.write(value);
                await child.stdin.flush();
              }
            }
          } catch {
            // Stdin unavailable or closed; signals still trigger shutdown.
          }
        })();

        let shutdownRequested = false;
        const requestShutdown = (): void => {
          if (shutdownRequested) return;
          shutdownRequested = true;
          try {
            child.stdin.write("shutdown\n");
            void child.stdin.flush();
          } catch {
            // Child may already be shutting down because it received the signal directly.
          }
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              // Child already exited.
            }
          }, 5000);
          timer.unref?.();
        };

        process.on("SIGINT", requestShutdown);
        process.on("SIGTERM", requestShutdown);
        if (process.platform === "win32") process.on("SIGBREAK", requestShutdown);

        const exitCode = await child.exited;
        await stdinReader.cancel().catch(() => { });

        process.off("SIGINT", requestShutdown);
        process.off("SIGTERM", requestShutdown);
        if (process.platform === "win32") process.off("SIGBREAK", requestShutdown);

        if (exitCode !== 0) {
          throw new CliError("", exitCode === 2 ? ExitCode.Usage : ExitCode.Error);
        }
      }),
    {
      examples: ["crispy serve", "crispy serve --port 4317"],
      exitCodes: ["0  server stopped cleanly", "1  general error", "2  validation or usage error"],
    },
  );
}
