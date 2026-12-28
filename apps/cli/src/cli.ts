import { Command, CommanderError } from "commander";
import { CliError, ExitCode } from "./client";
import { createAutostartCommand } from "./commands/autostart";
import { createDoctorCommand } from "./commands/doctor";
import { createItemCommand } from "./commands/item";
import { createModelsCommand } from "./commands/models";
import { createProjectCommand } from "./commands/project";
import { createServeCommand } from "./commands/serve";
import { createSessionCommand } from "./commands/session";
import { createSettingsCommand } from "./commands/settings";
import { createStartCommand } from "./commands/start";
import { createStatusCommand } from "./commands/status";
import { createStopCommand } from "./commands/stop";
import { createTickCommand } from "./commands/tick";
import { createUninstallCommand } from "./commands/uninstall";
import { createUpdateCommand } from "./commands/update";
import { createVersionCommand } from "./commands/version";
import { addHelpText } from "./help";
import { readVersionInfo, type VersionInfo } from "./version";

function applyExitOverride(command: Command): void {
  command.exitOverride();
  for (const subcommand of command.commands) {
    applyExitOverride(subcommand);
  }
}

function findHelpTarget(program: Command, names: string[]): Command | null {
  let current: Command = program;
  for (const name of names) {
    const next = current.commands.find((command) => command.name() === name || command.aliases().includes(name));
    if (!next) return null;
    current = next;
  }
  return current;
}

export function buildProgram(version: VersionInfo = readVersionInfo()): Command {
  const program = new Command();

  program
    .name("crispy")
    .description("Crispy Factory - local AI coding factory CLI")
    .version(`${version.name} ${version.version} (${version.runtime})`, "-v, --version", "Show version information")
    .addHelpCommand(false);

  program.addCommand(createVersionCommand(version));
  program.addCommand(createStartCommand());
  program.addCommand(createStopCommand());
  program.addCommand(createAutostartCommand());
  program.addCommand(createServeCommand());
  program.addCommand(createStatusCommand());
  program.addCommand(createModelsCommand());
  program.addCommand(createDoctorCommand());
  program.addCommand(createSettingsCommand());
  program.addCommand(createProjectCommand());
  program.addCommand(createItemCommand());
  program.addCommand(createSessionCommand());
  program.addCommand(createTickCommand());
  program.addCommand(createUpdateCommand());
  program.addCommand(createUninstallCommand());

  const helpCommand = addHelpText(
    new Command("help")
      .description("Display help for a command")
      .argument("[command...]", "Command to display help for")
      .action((parts: string[]) => {
        if (parts.length === 0) {
          program.outputHelp();
          return;
        }
        const target = findHelpTarget(program, parts);
        if (!target) {
          process.stderr.write(`error: unknown command '${parts.join(" ")}'\n\n`);
          process.stderr.write(program.helpInformation());
          throw new CliError("", ExitCode.Usage);
        }
        target.outputHelp();
      }),
    {
      examples: ["crispy help", "crispy help settings", "crispy help settings get", "crispy help start"],
    },
  );
  program.addCommand(helpCommand);

  addHelpText(program, {
    examples: [
      "crispy --help",
      "crispy version --json",
      "crispy start",
      "crispy stop",
      "crispy autostart status",
      "crispy serve",
      "crispy status --json",
      "crispy models --provider omp --json",
      "crispy doctor --json",
      "crispy settings get",
      "crispy settings set maxConcurrentSessions=2",
      "crispy settings set issueLabel=factory trustedAuthors='[\"alice\"]'",
      "crispy project add --local /path/to/repo",
      "crispy item add --project my-repo --title \"Fix crash on startup\"",
      "crispy item add --issue https://github.com/owner/my-repo/issues/42",
      "crispy item add --pr https://github.com/owner/my-repo/pull/42",
      "crispy item logs <id> --session --follow",
      "crispy session logs <sessionId> --follow",
      "crispy item retry <id>",
      "crispy item retry <id> --feedback \"Use the v2 API\"",
      "crispy item revise <id> --feedback \"Add regression tests\"",
      "crispy item cancel <id>",
      "crispy item cleanup <id>",
      "crispy tick --project my-repo",
      "crispy update --check",
      "crispy update",
      "crispy uninstall",
    ],
  });

  return program;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const program = buildProgram();
  applyExitOverride(program);

  if (argv.length === 0) {
    program.outputHelp();
    return ExitCode.Usage;
  }

  try {
    await program.parseAsync(argv, { from: "user" });
    return ExitCode.Success;
  } catch (error) {
    if (error instanceof CliError) {
      if (error.message) process.stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? ExitCode.Success : ExitCode.Usage;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return ExitCode.Error;
  }
}
