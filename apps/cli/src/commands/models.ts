import { Command } from "commander";
import { parseProvidersModelsResult, type ProvidersModelsResult } from "@crispy-factory/contracts";
import { CliError, ExitCode, apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

function printModels(result: ProvidersModelsResult): void {
  const lines: string[] = [];
  for (const provider of result.providers) {
    lines.push(`${provider.id}${provider.installed ? "" : " (not installed)"}`);
    if (provider.error) lines.push(`  error: ${provider.error}`);
    if (provider.models.length === 0) {
      lines.push("  models: (none)");
    } else {
      lines.push("  models:");
      for (const model of provider.models) {
        const label = model.name === model.value ? model.value : `${model.value} (${model.name})`;
        lines.push(`    ${model.current ? "*" : "-"} ${label}${model.current ? " [current]" : ""}`);
      }
    }
    const levels = provider.thinkingLevels;
    if (levels.options.length === 0) {
      lines.push("  thinking: (none)");
    } else {
      lines.push(`  thinking: ${levels.current ?? "(none)"} (${levels.options.join(", ")})`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function createModelsCommand(): Command {
  return addHelpText(
    new Command("models")
      .description("List models and thinking levels exposed by installed providers")
      .option("--provider <provider>", "Probe only this provider (antigravity or omp)")
      .option("--json", "Print JSON to stdout")
      .action(async (options: { provider?: string; json?: boolean }) => {
        const provider = options.provider?.trim();
        if (provider !== undefined && provider !== "antigravity" && provider !== "omp") {
          throw new CliError(
            `Unknown provider: ${provider}. Expected antigravity or omp.`,
            ExitCode.Usage,
          );
        }
        const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
        const result = parseProvidersModelsResult(
          await apiRequest<unknown>("GET", `/api/models${query}`),
        );
        if (options.json) {
          printJson(result);
          return;
        }
        printModels(result);
      }),
    {
      examples: [
        "crispy models",
        "crispy models --provider antigravity",
        "crispy models --provider omp --json",
      ],
    },
  );
}
