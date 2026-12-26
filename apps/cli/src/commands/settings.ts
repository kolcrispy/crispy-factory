import { Command } from "commander";
import {
  FACTORY_SETTING_KEYS,
  SettingsValidationError,
  parseFactorySettings,
  parseSettingArg,
  type FactorySettings,
} from "@crispy-factory/contracts";
import { CliError, ExitCode, apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

function printSettings(settings: FactorySettings): void {
  const lines = FACTORY_SETTING_KEYS.map((key) => `${key} = ${JSON.stringify(settings[key])}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function createSettingsCommand(): Command {
  const settings = addHelpText(
    new Command("settings").description("Read and update global factory settings"),
    {
      examples: [
        "crispy settings get",
        "crispy settings get --json",
        "crispy settings set maxConcurrentSessions=2 requireCi=true",
        "crispy settings set issueIntakeEnabled=true issueLabel=factory issuePollIntervalSeconds=60",
        "crispy settings set prReviewIntakeEnabled=true prReviewLabel=factory:review prPollIntervalSeconds=60",
        "crispy settings set trustedAuthors='[\"alice\",\"bob\"]'",
        "crispy settings unset autoMerge",
        "crispy help settings get",
      ],
    },
  );

  settings.action(() => {
    settings.outputHelp();
    throw new CliError("", ExitCode.Usage);
  });

  settings.addCommand(
    addHelpText(
      new Command("get")
        .description("Show resolved global settings (defaults plus global overrides)")
        .option("--json", "Print JSON to stdout")
        .action(async (options: { json?: boolean }) => {
          const resolved = parseFactorySettings(await apiRequest<unknown>("GET", "/api/settings"));
          if (options.json) {
            printJson(resolved);
            return;
          }
          printSettings(resolved);
        }),
      {
        examples: ["crispy settings get", "crispy settings get --json"],
      },
    ),
  );

  settings.addCommand(
    addHelpText(
      new Command("set")
        .description("Set one or more global settings")
        .argument("<assignments...>", "Settings in key=value form")
        .option("--json", "Print resolved settings as JSON")
        .action(async (assignments: string[], options: { json?: boolean }) => {
          const set: Record<string, unknown> = {};
          try {
            for (const raw of assignments) {
              const { key, value } = parseSettingArg(raw);
              set[key] = value;
            }
          } catch (error) {
            if (error instanceof SettingsValidationError) {
              throw new CliError(error.message, ExitCode.Usage);
            }
            throw error;
          }
          const resolved = parseFactorySettings(await apiRequest<unknown>("PATCH", "/api/settings", { set }));
          if (options.json) {
            printJson(resolved);
            return;
          }
          printSettings(resolved);
        }),
      {
        examples: [
          "crispy settings set maxConcurrentSessions=2 requireCi=true",
          "crispy settings set protectedPaths='[\".github/workflows/**\"]'",
          "crispy settings set issueLabel=factory issuePollIntervalSeconds=60",
          "crispy settings set trustedAuthors='[\"alice\",\"bob\"]'",
          "crispy settings set builderProvider=omp --json",
        ],
      },
    ),
  );

  settings.addCommand(
    addHelpText(
      new Command("unset")
        .description("Remove one or more global setting overrides")
        .argument("<keys...>", "Setting keys to unset")
        .option("--json", "Print resolved settings as JSON")
        .action(async (keys: string[], options: { json?: boolean }) => {
          const resolved = parseFactorySettings(await apiRequest<unknown>("PATCH", "/api/settings", { unset: keys }));
          if (options.json) {
            printJson(resolved);
            return;
          }
          printSettings(resolved);
        }),
      {
        examples: [
          "crispy settings unset autoMerge",
          "crispy settings unset issueLabel",
          "crispy settings unset autoMerge requireCi --json",
        ],
      },
    ),
  );

  return settings;
}
