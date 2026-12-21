import { resolve } from "node:path";
import { Command } from "commander";
import {
  SettingsValidationError,
  parseProjectDto,
  parseProjectList,
  parseSettingArg,
  type ProjectDto,
} from "@crispy-factory/contracts";
import { CliError, ExitCode, apiRequest, printJson } from "../client";
import { addHelpText } from "../help";

function settingsLines(settings: Record<string, unknown>): string[] {
  const entries = Object.entries(settings).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return ["  (none)"];
  return entries.map(([key, value]) => `  ${key} = ${JSON.stringify(value)}`);
}

function printProjectDetails(project: ProjectDto): void {
  const lines = [
    `Slug: ${project.slug}`,
    `Name: ${project.name}`,
    `Kind: ${project.kind}`,
    `Repository: ${project.githubOwner}/${project.githubRepo}`,
    `Repo path: ${project.repoPath}`,
    `Remote: ${project.remoteUrl}`,
    `Default branch: ${project.defaultBranch}`,
    `Settings:`,
    ...settingsLines(project.settings),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printProjectSettings(slug: string, settings: Record<string, unknown>): void {
  process.stdout.write(`Settings for ${slug}:\n${settingsLines(settings).join("\n")}\n`);
}

function parseAssignments(assignments: string[]): Record<string, unknown> {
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
  return set;
}

export function createProjectCommand(): Command {
  const project = addHelpText(new Command("project").description("Register and manage projects"), {
    examples: [
      "crispy project add --github owner/repo --slug my-repo",
      "crispy project add --local /path/to/repo",
      "crispy project list --json",
      "crispy project show my-repo",
      "crispy help project add",
    ],
  });
  project.action(() => {
    project.outputHelp();
    throw new CliError("", ExitCode.Usage);
  });

  project.addCommand(
    addHelpText(
      new Command("add")
        .description("Register a GitHub repository (clone) or local git repository (in place)")
        .option("--github <owner/repo>", "Clone and register a GitHub repository")
        .option("--local <path>", "Register an existing local git repository in place")
        .option("--slug <slug>", "Project slug (default derived from the repository name)")
        .option("--name <name>", "Human-readable project name")
        .option("--json", "Print the project as JSON")
        .action(
          async (options: {
            github?: string;
            local?: string;
            slug?: string;
            name?: string;
            json?: boolean;
          }) => {
            if (Boolean(options.github) === Boolean(options.local)) {
              throw new CliError("Provide exactly one of --github <owner/repo> or --local <path>.", ExitCode.Usage);
            }
            const extra = {
              ...(options.slug ? { slug: options.slug } : {}),
              ...(options.name ? { name: options.name } : {}),
            };
            const body = options.github
              ? { kind: "github", repo: options.github, ...extra }
              : { kind: "local", path: options.local ? resolve(options.local) : options.local, ...extra };
            const created = parseProjectDto(await apiRequest<unknown>("POST", "/api/projects", body));
            if (options.json) printJson(created);
            else printProjectDetails(created);
          },
        ),
      {
        examples: [
          "crispy project add --github owner/repo --slug my-repo",
          "crispy project add --local /path/to/repo --slug my-repo --name \"My Repo\"",
        ],
      },
    ),
  );

  project.addCommand(
    addHelpText(
      new Command("list")
        .description("List active projects")
        .option("--json", "Print projects as JSON")
        .action(async (options: { json?: boolean }) => {
          const projects = parseProjectList(await apiRequest<unknown>("GET", "/api/projects"));
          if (options.json) {
            printJson(projects);
            return;
          }
          if (projects.length === 0) {
            process.stdout.write("No projects.\n");
            return;
          }
          const lines = projects.map(
            (item) => `${item.slug}  ${item.kind}  ${item.name}  (${item.defaultBranch})`,
          );
          process.stdout.write(`${lines.join("\n")}\n`);
        }),
      { examples: ["crispy project list", "crispy project list --json"] },
    ),
  );

  project.addCommand(
    addHelpText(
      new Command("show")
        .description("Show project details and settings")
        .argument("<slug>", "Project slug")
        .option("--json", "Print the project as JSON")
        .action(async (slug: string, options: { json?: boolean }) => {
          const found = parseProjectDto(await apiRequest<unknown>("GET", `/api/projects/${encodeURIComponent(slug)}`));
          if (options.json) printJson(found);
          else printProjectDetails(found);
        }),
      { examples: ["crispy project show my-repo", "crispy project show my-repo --json"] },
    ),
  );

  project.addCommand(
    addHelpText(
      new Command("set")
        .description("Set one or more project setting overrides")
        .argument("<slug>", "Project slug")
        .argument("<assignments...>", "Settings in key=value form")
        .option("--json", "Print the updated project as JSON")
        .action(async (slug: string, assignments: string[], options: { json?: boolean }) => {
          const set = parseAssignments(assignments);
          const updated = parseProjectDto(
            await apiRequest<unknown>("PATCH", `/api/projects/${encodeURIComponent(slug)}/settings`, { set }),
          );
          if (options.json) printJson(updated);
          else printProjectSettings(updated.slug, updated.settings);
        }),
      {
        examples: [
          "crispy project set my-repo autoMerge=true requireReviewer=false",
          "crispy project set my-repo protectedPaths='[\".github/workflows/**\"]'",
        ],
      },
    ),
  );

  project.addCommand(
    addHelpText(
      new Command("unset")
        .description("Remove one or more project setting overrides")
        .argument("<slug>", "Project slug")
        .argument("<keys...>", "Setting keys to unset")
        .option("--json", "Print the updated project as JSON")
        .action(async (slug: string, keys: string[], options: { json?: boolean }) => {
          const updated = parseProjectDto(
            await apiRequest<unknown>("PATCH", `/api/projects/${encodeURIComponent(slug)}/settings`, { unset: keys }),
          );
          if (options.json) printJson(updated);
          else printProjectSettings(updated.slug, updated.settings);
        }),
      { examples: ["crispy project unset my-repo autoMerge", "crispy project unset my-repo requireCi --json"] },
    ),
  );

  project.addCommand(
    addHelpText(
      new Command("remove")
        .description("Unregister (soft-delete) a project without deleting its repository or items")
        .argument("<slug>", "Project slug")
        .option("--json", "Print the archived project as JSON")
        .action(async (slug: string, options: { json?: boolean }) => {
          const archived = parseProjectDto(
            await apiRequest<unknown>("DELETE", `/api/projects/${encodeURIComponent(slug)}`),
          );
          if (options.json) printJson(archived);
          else process.stdout.write(`Archived project ${archived.slug}.\n`);
        }),
      { examples: ["crispy project remove my-repo", "crispy project remove my-repo --json"] },
    ),
  );

  return project;
}
