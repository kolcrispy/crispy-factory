import { Command } from "commander";
import { disableAutostart, enableAutostart, getAutostartStatus } from "../autostart";
import { CliError, ExitCode, printJson } from "../client";
import { addHelpText } from "../help";
import { parsePortOption } from "./serve";

export function createAutostartCommand(): Command {
  const autostart = new Command("autostart").description("Manage login auto-start for the Crispy Factory daemon");

  autostart.addCommand(
    addHelpText(
      new Command("enable")
        .description("Enable starting Crispy Factory automatically on login")
        .option("--port <port>", "Port to pass to `crispy start`", parsePortOption)
        .option("--json", "Print result as JSON")
        .action(async (options: { port?: number; json?: boolean }) => {
          const status = await enableAutostart({ port: options.port });
          if (options.json) {
            printJson(status);
            return;
          }
          process.stdout.write(
            status.skipped
              ? `Auto-start ${status.detail}.\n`
              : `Enabled login auto-start (${status.platform}): ${status.detail}\n`,
          );
        }),
      {
        examples: ["crispy autostart enable", "crispy autostart enable --port 4317", "crispy autostart enable --json"],
        exitCodes: ["0  success", "1  general error", "2  validation or usage error"],
      },
    ),
  );

  autostart.addCommand(
    addHelpText(
      new Command("disable")
        .description("Disable starting Crispy Factory automatically on login")
        .option("--json", "Print result as JSON")
        .action(async (options: { json?: boolean }) => {
          const status = await disableAutostart();
          if (options.json) {
            printJson(status);
            return;
          }
          process.stdout.write(
            status.skipped ? `Auto-start ${status.detail}.\n` : `Disabled login auto-start (${status.platform}).\n`,
          );
        }),
      {
        examples: ["crispy autostart disable", "crispy autostart disable --json"],
        exitCodes: ["0  success", "1  general error", "2  validation or usage error"],
      },
    ),
  );

  autostart.addCommand(
    addHelpText(
      new Command("status")
        .description("Show login auto-start status")
        .option("--json", "Print result as JSON")
        .action(async (options: { json?: boolean }) => {
          const status = await getAutostartStatus();
          if (options.json) {
            printJson(status);
            return;
          }
          process.stdout.write(
            status.enabled
              ? `Auto-start enabled (${status.platform}): ${status.detail}\n`
              : `Auto-start disabled (${status.platform}): ${status.detail}\n`,
          );
        }),
      {
        examples: ["crispy autostart status", "crispy autostart status --json"],
        exitCodes: ["0  success", "1  general error", "2  validation or usage error"],
      },
    ),
  );

  autostart.action(() => {
    autostart.outputHelp();
    throw new CliError("", ExitCode.Usage);
  });

  return addHelpText(autostart, {
    examples: ["crispy autostart status", "crispy autostart enable", "crispy autostart disable"],
    exitCodes: ["0  success", "1  general error", "2  validation or usage error"],
  });
}
