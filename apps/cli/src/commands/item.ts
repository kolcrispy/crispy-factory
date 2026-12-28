import { Command } from "commander";
import {
  SettingsValidationError,
  formatIssueReference,
  isTerminalItemStage,
  parseItemDto,
  parseItemEvents,
  parseItemList,
  parseIssueReference,
  parsePullRequestReference,
  parseSettingArg,
  type ItemDto,
  type ItemEventDto,
} from "@crispy-factory/contracts";
import { CliError, ExitCode, apiRequest, printJson } from "../client";
import { addHelpText } from "../help";
import { runItemSessionLogs } from "./session";

const SETTLED_ITEM_STAGES = new Set(["ready", "merged", "blocked", "rejected", "cancelled"]);

function parsePositiveSeconds(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new CliError("Timeout must be a positive integer in seconds.", ExitCode.Usage);
  }
  return Number(value);
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function readFeedbackOption(
  feedback: string | undefined,
  feedbackFile: string | undefined,
): Promise<string | undefined> {
  if (feedback !== undefined && feedbackFile !== undefined) {
    throw new CliError("Use either --feedback or --feedback-file, not both.", ExitCode.Usage);
  }
  if (feedbackFile === undefined) return feedback;
  try {
    return feedbackFile === "-" ? await Bun.stdin.text() : await Bun.file(feedbackFile).text();
  } catch (error) {
    throw new CliError(
      `Failed to read feedback file: ${error instanceof Error ? error.message : String(error)}`,
      ExitCode.Error,
    );
  }
}

function issueReferenceLine(item: ItemDto): string | null {
  const reference = formatIssueReference(item);
  return reference ? `Issue: ${reference}` : null;
}

function printItemAdded(item: ItemDto): void {
  const lines = [`ID: ${item.id}`, `Stage: ${item.stage}`, `Project: ${item.projectSlug}`];
  if (item.type) lines.push(`Type: ${item.type}`);
  const issueLine = issueReferenceLine(item);
  if (issueLine) lines.push(issueLine);
  if (item.prNumber !== null) {
    const author = item.prAuthor ? ` by @${item.prAuthor}` : "";
    lines.push(`PR: #${item.prNumber}${author}${item.prUrl ? ` ${item.prUrl}` : ""}`);
  }
  lines.push(`Title: ${item.title}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printItemList(items: ItemDto[]): void {
  if (items.length === 0) {
    process.stdout.write("No items.\n");
    return;
  }
  const lines = items.map(
    (item) => `${item.id}  ${item.stage}  ${item.type ?? "-"}  ${item.projectSlug}  ${item.title}`,
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printItemDetails(item: ItemDto): void {
  const issueLine = issueReferenceLine(item);
  const lines = [
    `ID: ${item.id}`,
    `Title: ${item.title}`,
    `Type: ${item.type ?? "-"}`,
    `Stage: ${item.stage}`,
    `Project: ${item.projectSlug}`,
    ...(issueLine ? [issueLine] : []),
    `Reason: ${item.reason ?? "-"}`,
    `Reason code: ${item.reasonCode ?? "-"}`,
    `Note: ${item.note ?? "-"}`,
    `Branch: ${item.branchName ?? "-"}`,
    `Head SHA: ${item.headSha ?? "-"}`,
    `PR head SHA: ${item.prHeadSha ?? "-"}`,
    `PR: ${item.prNumber !== null ? `#${item.prNumber}${item.prAuthor ? ` by @${item.prAuthor}` : ""} ${item.prUrl ?? ""}`.trim() : "-"}`,
    `Base branch: ${item.baseBranch ?? "-"}`,
    `Spec: ${item.specText ?? "-"}`,
    `Acceptance criteria: ${JSON.stringify(item.acceptance)}`,
    `Reproduction: ${item.reproduction ? JSON.stringify(item.reproduction) : "-"}`,
    `Review: ${item.review ? JSON.stringify(item.review) : "-"}`,
    `Checks: ${JSON.stringify(item.checks)}`,
    `Revision rounds: ${item.revisionRounds}`,
    `Attempts: ${item.attempts}`,
    `Resume action: ${item.resumeAction ?? "-"}`,
    `Sessions: ${item.sessions.length > 0
      ? item.sessions
        .map((session) => `${session.id} (${session.role}/${session.provider}/${session.status})`)
        .join(", ")
      : "-"
    }`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printEvents(events: ItemEventDto[], verbose: boolean): void {
  for (const event of events) {
    const base = `${event.seq}  ${event.createdAt}  [${event.type}] ${event.message}`;
    process.stdout.write(`${base}${verbose && event.payloadJson ? `  ${event.payloadJson}` : ""}\n`);
  }
}

export function createItemCommand(): Command {
  const item = addHelpText(new Command("item").description("Create and inspect work items"), {
    examples: [
      "crispy item add --project my-repo --title \"Fix crash on startup\" --body \"Steps...\"",
      "crispy item add --issue https://github.com/acme/my-repo/issues/42",
      "crispy item add --project my-repo --issue 42 --type bug",
      "crispy item add --pr https://github.com/acme/my-repo/pull/42",
      "crispy item add --project my-repo --pr 42 --allow-fork",
      "crispy item add --project my-repo --title \"Add dark mode\" --type feature",
      "crispy item list --project my-repo --stage backlog",
      "crispy item show <id>",
      "crispy item logs <id> --follow",
      "crispy item logs <id> --session",
      "crispy item logs <id> --session <sessionId> --follow",
      "crispy session logs <sessionId> --follow",
      "crispy item wait <id> --json",
      "crispy item retry <id>",
      "crispy item retry <id> --feedback \"Use the v2 API\"",
      "crispy item revise <id> --feedback \"Add regression tests\"",
      "crispy item cancel <id>",
      "crispy item cleanup <id>",
      "crispy help item add",
    ],
  });
  item.action(() => {
    item.outputHelp();
    throw new CliError("", ExitCode.Usage);
  });

  item.addCommand(
    addHelpText(
      new Command("add")
        .description("Create a new item in a project, from a GitHub issue, or from a GitHub PR for review")
        .option("--project <slug>", "Project slug (optional with a full GitHub issue/PR URL)")
        .option("--title <text>", "Item title (1-200 characters)")
        .option("--body <text>", "Item body (at most 60000 characters)")
        .option("--body-file <path>", "Read body from a file, or - for stdin")
        .option("--issue <number|url>", "Create the item from a GitHub issue number or URL")
        .option("--pr <number|url>", "Enqueue a GitHub pull request number or URL for review")
        .option("--allow-fork", "Allow reviewing a fork pull request when using --pr")
        .option("--type <type>", "Work type: bug, feature, or docs")
        .option("--set <key=value>", "Item setting override (repeatable)", collectOption, [])
        .option("--json", "Print the created item as JSON")
        .action(
          async (options: {
            project?: string;
            title?: string;
            body?: string;
            bodyFile?: string;
            issue?: string;
            pr?: string;
            allowFork?: boolean;
            type?: string;
            set: string[];
            json?: boolean;
          }) => {
            if (options.pr !== undefined && options.issue !== undefined) {
              throw new CliError("--pr cannot be combined with --issue.", ExitCode.Usage);
            }
            if (options.allowFork && options.pr === undefined) {
              throw new CliError("--allow-fork can only be used with --pr.", ExitCode.Usage);
            }
            if (options.pr !== undefined) {
              if (
                options.title !== undefined ||
                options.body !== undefined ||
                options.bodyFile !== undefined ||
                options.type !== undefined
              ) {
                throw new CliError(
                  "--pr cannot be combined with --title, --body, --body-file, or --type.",
                  ExitCode.Usage,
                );
              }
              try {
                parsePullRequestReference(options.pr);
              } catch (error) {
                if (error instanceof SettingsValidationError) {
                  throw new CliError(error.message, ExitCode.Usage);
                }
                throw error;
              }
            } else if (options.issue !== undefined) {
              if (
                options.title !== undefined ||
                options.body !== undefined ||
                options.bodyFile !== undefined
              ) {
                throw new CliError(
                  "--issue cannot be combined with --title, --body, or --body-file.",
                  ExitCode.Usage,
                );
              }
              try {
                parseIssueReference(options.issue);
              } catch (error) {
                if (error instanceof SettingsValidationError) {
                  throw new CliError(error.message, ExitCode.Usage);
                }
                throw error;
              }
            } else {
              if (options.project === undefined || options.title === undefined) {
                throw new CliError(
                  "Either --issue, --pr, or both --project and --title are required.",
                  ExitCode.Usage,
                );
              }
              if (options.body !== undefined && options.bodyFile !== undefined) {
                throw new CliError("Use either --body or --body-file, not both.", ExitCode.Usage);
              }
            }

            let body = options.body ?? "";
            if (options.bodyFile !== undefined) {
              try {
                body = options.bodyFile === "-" ? await Bun.stdin.text() : await Bun.file(options.bodyFile).text();
              } catch (error) {
                throw new CliError(
                  `Failed to read body file: ${error instanceof Error ? error.message : String(error)}`,
                  ExitCode.Error,
                );
              }
            }

            const settings: Record<string, unknown> = {};
            try {
              for (const raw of options.set) {
                const { key, value } = parseSettingArg(raw);
                settings[key] = value;
              }
            } catch (error) {
              if (error instanceof SettingsValidationError) {
                throw new CliError(error.message, ExitCode.Usage);
              }
              throw error;
            }

            if (options.pr !== undefined) {
              const requestBody = {
                pr: options.pr,
                ...(options.project ? { project: options.project } : {}),
                ...(options.allowFork ? { allowFork: true } : {}),
                ...(Object.keys(settings).length > 0 ? { settings } : {}),
              };
              const created = parseItemDto(await apiRequest<unknown>("POST", "/api/items", requestBody));
              if (options.json) printJson(created);
              else printItemAdded(created);
              return;
            }

            if (options.issue !== undefined) {
              const requestBody = {
                issue: options.issue,
                ...(options.project ? { project: options.project } : {}),
                ...(options.type ? { type: options.type } : {}),
                ...(Object.keys(settings).length > 0 ? { settings } : {}),
              };
              const created = parseItemDto(await apiRequest<unknown>("POST", "/api/items", requestBody));
              if (options.json) printJson(created);
              else printItemAdded(created);
              return;
            }

            const requestBody = {
              title: options.title,
              body,
              ...(options.type ? { type: options.type } : {}),
              ...(Object.keys(settings).length > 0 ? { settings } : {}),
            };
            const created = parseItemDto(
              await apiRequest<unknown>(
                "POST",
                `/api/projects/${encodeURIComponent(options.project!)}/items`,
                requestBody,
              ),
            );
            if (options.json) printJson(created);
            else printItemAdded(created);
          },
        ),
      {
        examples: [
          "crispy item add --project my-repo --title \"Fix crash on startup\" --body \"Steps to reproduce...\"",
          "crispy item add --issue https://github.com/acme/my-repo/issues/42 --type bug",
          "crispy item add --project my-repo --issue 42 --set autoMerge=false",
          "crispy item add --pr https://github.com/acme/my-repo/pull/42",
          "crispy item add --project my-repo --pr 42 --allow-fork --set autoMerge=false",
          "crispy item add --project my-repo --title \"Document setup\" --body-file README-notes.md --type docs",
          "echo \"Details\" | crispy item add --project my-repo --title \"New feature\" --body-file -",
          "crispy item add --project my-repo --title \"Urgent fix\" --set autoMerge=false --set requireReviewer=true",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("list")
        .description("List items, optionally filtered by project or stage")
        .option("--project <slug>", "Filter by project slug")
        .option("--stage <stage>", "Filter by item stage")
        .option("--json", "Print items as JSON")
        .action(async (options: { project?: string; stage?: string; json?: boolean }) => {
          const query = new URLSearchParams();
          if (options.project) query.set("project", options.project);
          if (options.stage) query.set("stage", options.stage);
          const suffix = query.toString() ? `?${query.toString()}` : "";
          const items = parseItemList(await apiRequest<unknown>("GET", `/api/items${suffix}`));
          if (options.json) printJson(items);
          else printItemList(items);
        }),
      {
        examples: [
          "crispy item list",
          "crispy item list --project my-repo --stage backlog",
          "crispy item list --json",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("show")
        .description("Show item details")
        .argument("<id>", "Item ID")
        .option("--json", "Print the item as JSON")
        .action(async (id: string, options: { json?: boolean }) => {
          const found = parseItemDto(await apiRequest<unknown>("GET", `/api/items/${encodeURIComponent(id)}`));
          if (options.json) printJson(found);
          else printItemDetails(found);
        }),
      { examples: ["crispy item show <id>", "crispy item show <id> --json"] },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("logs")
        .description("Show the event timeline for an item or its agent sessions")
        .argument("<id>", "Item ID")
        .option("--session [sessionId]", "Show agent session logs instead of item events")
        .option("--follow", "Poll for new events until the item or session is terminal")
        .option("--verbose", "Include event payload JSON or agent thought chunks")
        .option("--raw", "Print the full payload JSON for each session event")
        .option("--json", "Print events as JSON")
        .action(
          async (
            id: string,
            options: {
              session?: string | boolean;
              follow?: boolean;
              verbose?: boolean;
              raw?: boolean;
              json?: boolean;
            },
          ) => {
            if (options.session !== undefined) {
              const sessionId =
                typeof options.session === "string" && options.session.length > 0
                  ? options.session
                  : undefined;
              await runItemSessionLogs(id, sessionId, {
                follow: Boolean(options.follow),
                verbose: Boolean(options.verbose),
                raw: Boolean(options.raw),
                json: Boolean(options.json),
              });
              return;
            }
            const collected: ItemEventDto[] = [];
            let after = 0;
            while (true) {
              const events = parseItemEvents(
                await apiRequest<unknown>("GET", `/api/items/${encodeURIComponent(id)}/events?after=${after}`),
              );
              if (options.json) collected.push(...events);
              else printEvents(events, Boolean(options.verbose));
              if (events.length > 0) {
                after = events[events.length - 1]!.seq;
              }
              if (!options.follow) break;

              const current = parseItemDto(
                await apiRequest<unknown>("GET", `/api/items/${encodeURIComponent(id)}`),
              );
              if (isTerminalItemStage(current.stage)) {
                if (events.length === 0) break;
                continue;
              }
              await Bun.sleep(1000);
            }
            if (options.json) printJson(collected);
          },
        ),
      {
        examples: [
          "crispy item logs <id>",
          "crispy item logs <id> --verbose",
          "crispy item logs <id> --follow",
          "crispy item logs <id> --session",
          "crispy item logs <id> --session <sessionId> --follow",
          "crispy item logs <id> --session --follow --json",
          "crispy item logs <id> --session --verbose",
          "crispy item logs <id> --session --raw",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("wait")
        .description("Wait until an item reaches ready, merged, blocked, rejected, or cancelled")
        .argument("<id>", "Item ID")
        .option("--timeout <seconds>", "Maximum seconds to wait before failing")
        .option("--json", "Print the final item as JSON")
        .action(async (id: string, options: { timeout?: string; json?: boolean }) => {
          const timeoutSeconds =
            options.timeout !== undefined ? parsePositiveSeconds(options.timeout) : null;
          const deadline = timeoutSeconds !== null ? Date.now() + timeoutSeconds * 1000 : null;
          while (true) {
            const current = parseItemDto(
              await apiRequest<unknown>("GET", `/api/items/${encodeURIComponent(id)}`),
            );
            if (SETTLED_ITEM_STAGES.has(current.stage)) {
              if (options.json) printJson(current);
              else printItemDetails(current);
              if (current.stage !== "ready" && current.stage !== "merged") {
                throw new CliError("", ExitCode.Error);
              }
              return;
            }
            if (deadline !== null && Date.now() >= deadline) {
              throw new CliError(
                `Timed out after ${timeoutSeconds}s while item ${current.id} is still ${current.stage}.`,
                ExitCode.Error,
              );
            }
            const sleepMs =
              deadline !== null ? Math.min(1000, Math.max(1, deadline - Date.now())) : 1000;
            await Bun.sleep(sleepMs);
          }
        }),
      {
        examples: ["crispy item wait <id>", "crispy item wait <id> --timeout 600 --json"],
        exitCodes: [
          "0  settled at ready or merged",
          "1  settled at blocked/rejected/cancelled, timeout, or error",
          "2  validation or usage error",
          "3  server unreachable",
          "4  not found",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("retry")
        .description("Retry a blocked or rejected item, optionally with feedback")
        .argument("<id>", "Item ID")
        .option("--feedback <text>", "Operator feedback for the builder or reviewer")
        .option("--feedback-file <path>", "Read feedback from a file, or - for stdin")
        .option("--json", "Print the updated item as JSON")
        .action(
          async (
            id: string,
            options: { feedback?: string; feedbackFile?: string; json?: boolean },
          ) => {
            const feedback = await readFeedbackOption(options.feedback, options.feedbackFile);
            const updated = parseItemDto(
              await apiRequest<unknown>(
                "POST",
                `/api/items/${encodeURIComponent(id)}/retry`,
                feedback !== undefined ? { feedback } : undefined,
              ),
            );
            if (options.json) printJson(updated);
            else process.stdout.write(`Retried item ${updated.id}: stage ${updated.stage}, attempts ${updated.attempts}\n`);
          },
        ),
      {
        examples: [
          "crispy item retry <id>",
          "crispy item retry <id> --feedback \"Retry with the v2 API\"",
          "echo \"Clarification\" | crispy item retry <id> --feedback-file -",
          "crispy item retry <id> --json",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("revise")
        .description("Request a revision of a ready item with operator feedback")
        .argument("<id>", "Item ID")
        .option("--feedback <text>", "Operator feedback for the builder or reviewer")
        .option("--feedback-file <path>", "Read feedback from a file, or - for stdin")
        .option("--json", "Print the updated item as JSON")
        .action(
          async (
            id: string,
            options: { feedback?: string; feedbackFile?: string; json?: boolean },
          ) => {
            const feedback = await readFeedbackOption(options.feedback, options.feedbackFile);
            if (feedback === undefined) {
              throw new CliError("Either --feedback or --feedback-file is required.", ExitCode.Usage);
            }
            const updated = parseItemDto(
              await apiRequest<unknown>(
                "POST",
                `/api/items/${encodeURIComponent(id)}/revise`,
                { feedback },
              ),
            );
            if (options.json) printJson(updated);
            else process.stdout.write(`Revised item ${updated.id}: stage ${updated.stage}, attempts ${updated.attempts}\n`);
          },
        ),
      {
        examples: [
          "crispy item revise <id> --feedback \"Add regression tests\"",
          "crispy item revise <id> --feedback-file review-notes.md --json",
          "echo \"Re-check the edge case\" | crispy item revise <id> --feedback-file -",
        ],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("cancel")
        .description("Cancel a non-terminal item and stop its active sessions")
        .argument("<id>", "Item ID")
        .option("--json", "Print the updated item as JSON")
        .action(async (id: string, options: { json?: boolean }) => {
          const updated = parseItemDto(
            await apiRequest<unknown>("POST", `/api/items/${encodeURIComponent(id)}/cancel`),
          );
          if (options.json) printJson(updated);
          else process.stdout.write(`Cancelled item ${updated.id}.\n`);
        }),
      {
        examples: ["crispy item cancel <id>", "crispy item cancel <id> --json"],
      },
    ),
  );

  item.addCommand(
    addHelpText(
      new Command("cleanup")
        .description("Remove item builder and reviewer worktrees without deleting branches or PRs")
        .argument("<id>", "Item ID")
        .option("--json", "Print the updated item as JSON")
        .action(async (id: string, options: { json?: boolean }) => {
          const updated = parseItemDto(
            await apiRequest<unknown>("POST", `/api/items/${encodeURIComponent(id)}/cleanup`),
          );
          if (options.json) printJson(updated);
          else process.stdout.write(`Cleaned worktrees for item ${updated.id}.\n`);
        }),
      {
        examples: ["crispy item cleanup <id>", "crispy item cleanup <id> --json"],
      },
    ),
  );

  return item;
}
