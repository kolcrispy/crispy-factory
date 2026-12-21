import { Command } from "commander";
import { parseStatusResponse, type StatusResponse } from "@crispy-factory/contracts";
import { apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

export function createStatusCommand(): Command {
  return addHelpText(
    new Command("status")
      .description("Show server, runner, and project summary")
      .option("--json", "Print JSON to stdout")
      .action(async (options: { json?: boolean }) => {
        const raw = await apiRequest<unknown>("GET", "/api/status");
        const status: StatusResponse = parseStatusResponse(raw);
        if (options.json) {
          printJson(status);
          return;
        }
        const lines = [
          `Server: ${status.server.url}`,
          `Runner: ${status.runner.ok ? "ok" : "down"}${status.runner.providers.length > 0 ? ` (${status.runner.providers.join(", ")})` : ""}`,
          `Tick: ${status.tick.lastAt ?? "never"}${status.tick.lastError ? ` (last error: ${status.tick.lastError})` : ""}`,
          `Projects: ${status.projects.length}`,
          ...status.projects.map(
            (project) =>
              `  ${project.slug}: active=${project.activeItems} queued=${project.queued} blocked=${project.blocked}`,
          ),
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
      }),
    {
      examples: ["crispy status", "crispy status --json"],
    },
  );
}
