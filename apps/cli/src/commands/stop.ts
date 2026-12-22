import { Command } from "commander";
import { CliError, ExitCode, crispyPaths, printJson } from "../client";
import { addHelpText } from "../help";
import { stopRunningDaemon } from "../install";

export function createStopCommand(): Command {
  return addHelpText(
    new Command("stop")
      .description("Stop the running Crispy Factory daemon")
      .option("--json", "Print result as JSON")
      .action(async (options: { json?: boolean }) => {
        const result = await stopRunningDaemon(crispyPaths().serverFile);
        if (result.manualStopRequired) {
          throw new CliError(
            "Running daemon does not support graceful shutdown (`POST /api/shutdown`). Stop it manually.",
            ExitCode.Error,
          );
        }
        if (options.json) {
          printJson({ ok: true, wasRunning: result.wasRunning, stopped: result.stopped, url: result.url });
          return;
        }
        process.stdout.write(
          result.stopped ? `Stopped Crispy server (${result.url}).\n` : "Server is not running.\n",
        );
      }),
    {
      examples: ["crispy stop", "crispy stop --json"],
      exitCodes: ["0  server stopped or already stopped", "1  general error", "2  validation or usage error"],
    },
  );
}
