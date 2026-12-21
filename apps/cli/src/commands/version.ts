import { Command } from "commander";
import { printJson } from "../client";
import { addHelpText } from "../help";
import type { VersionInfo } from "../version";

export function createVersionCommand(version: VersionInfo): Command {
  return addHelpText(
    new Command("version")
      .description("Show CLI version information")
      .option("--json", "Print version information as JSON")
      .action((options: { json?: boolean }) => {
        if (options.json) {
          printJson(version);
          return;
        }
        process.stdout.write(`${version.name} ${version.version} (${version.runtime})\n`);
      }),
    {
      examples: ["crispy version", "crispy version --json"],
      exitCodes: ["0  success", "1  unexpected error", "2  validation or usage error"],
    },
  );
}
