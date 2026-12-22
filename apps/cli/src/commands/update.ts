import { Command } from "commander";
import { CliError, printJson } from "../client";
import { addHelpText } from "../help";
import { compareSemver, fetchLatestTag, installRelease, resolveReleaseBaseUrl } from "../install";
import { readVersionInfo } from "../version";

export function createUpdateCommand(): Command {
  return addHelpText(
    new Command("update")
      .description("Check for or install a released version of Crispy Factory")
      .argument("[version]", "Specific release version to install (e.g. v0.1.0)")
      .option("--check", "Only check whether a newer release is available")
      .option("--json", "Print result as JSON")
      .action(async (version: string | undefined, options: { check?: boolean; json?: boolean }) => {
        const current = `v${readVersionInfo().version.replace(/^v/, "")}`;

        if (options.check) {
          const baseUrl = resolveReleaseBaseUrl();
          if (!baseUrl) {
            throw new CliError("Update checks are disabled (CRISPY_RELEASE_BASE_URL=off).");
          }
          const latest = await fetchLatestTag(baseUrl);
          const updateAvailable = compareSemver(latest, current) > 0;
          if (options.json) {
            printJson({ current, latest, updateAvailable });
            return;
          }
          process.stdout.write(
            updateAvailable
              ? `Update available: ${current} -> ${latest}\nRun \`crispy update\` to install it.\n`
              : `Already up to date (${current}).\n`,
          );
          return;
        }

        const result = await installRelease({ target: version, currentVersion: current });
        if (options.json) {
          printJson(result);
          return;
        }
        if (result.upToDate) {
          process.stdout.write(`Already up to date (${result.version}).\n`);
          return;
        }
        const from = result.previousVersion ? `${result.previousVersion} -> ` : "";
        process.stdout.write(`Installed crispy-factory ${from}${result.version}\n`);
        if (result.daemonRestarted) {
          process.stdout.write(`Restarted the daemon on ${result.version}.\n`);
        } else if (result.daemonStopped) {
          if (result.daemonRestartError) {
            process.stderr.write(
              `Warning: stopped the previous daemon, but could not start ${result.version} automatically (${result.daemonRestartError}). Start it manually with \`crispy start\`.\n`,
            );
          } else {
            process.stdout.write("Stopped the running daemon. Start it again with `crispy start`.\n");
          }
        } else if (result.manualStopRequired) {
          process.stderr.write("Warning: running daemon does not support auto-stop. Restart it manually with `crispy start`.\n");
        }
      }),
    {
      examples: ["crispy update --check", "crispy update", "crispy update v0.1.0", "crispy update --check --json"],
      exitCodes: ["0  success", "1  download, checksum, or install error", "2  invalid version or usage error"],
    },
  );
}
