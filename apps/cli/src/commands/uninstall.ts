import { Command } from "commander";
import { printJson } from "../client";
import { addHelpText } from "../help";
import { uninstallCrispy } from "../install";

export function createUninstallCommand(): Command {
  return addHelpText(
    new Command("uninstall")
      .description("Remove installed Crispy Factory versions and CLI shims")
      .option("--purge", "Also delete user data (database, cloned projects, worktrees, logs)")
      .option("--json", "Print result as JSON")
      .action(async (options: { purge?: boolean; json?: boolean }) => {
        const result = await uninstallCrispy({ purge: Boolean(options.purge) });
        if (options.json) {
          printJson(result);
          return;
        }
        process.stdout.write(`Removed Crispy Factory binaries from ${result.installDir}\n`);
        if (result.daemonStopped) {
          process.stdout.write("Stopped the running daemon.\n");
        } else if (result.manualStopRequired) {
          process.stderr.write("Warning: running daemon does not support auto-stop. Stop it manually.\n");
        }
        if (result.autostartRemoved) {
          process.stdout.write("Removed login auto-start entry.\n");
        }
        process.stdout.write(
          result.purged
            ? `Purged user data at ${result.home}\n`
            : `Preserved user data at ${result.home} (pass --purge to remove it).\n`,
        );
      }),
    {
      examples: ["crispy uninstall", "crispy uninstall --purge", "crispy uninstall --json"],
      exitCodes: ["0  success", "1  uninstall error", "2  validation or usage error"],
    },
  );
}
