import { Command } from "commander";
import { parseTickResponse } from "@crispy-factory/contracts";
import { apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

export function createTickCommand(): Command {
  return addHelpText(
    new Command("tick")
      .description("Run one factory tick now (classifies queued items)")
      .option("--project <slug>", "Only process the given project")
      .option("--json", "Print the tick result as JSON")
      .action(async (options: { project?: string; json?: boolean }) => {
        const body = options.project ? { project: options.project } : {};
        const result = parseTickResponse(await apiRequest<unknown>("POST", "/api/tick", body));
        if (options.json) {
          printJson(result);
          return;
        }
        process.stdout.write(result.lastAt ? `Tick completed at ${result.lastAt}\n` : "Tick completed\n");
      }),
    {
      examples: ["crispy tick", "crispy tick --project my-repo", "crispy tick --json"],
    },
  );
}
