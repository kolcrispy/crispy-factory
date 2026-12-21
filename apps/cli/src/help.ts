import type { Command } from "commander";

export const STANDARD_EXIT_CODES = [
  "0  success",
  "1  general error",
  "2  validation or usage error",
  "3  server unreachable (run `crispy serve`)",
  "4  resource not found",
  "5  state conflict or operation not allowed",
];

export function addHelpText(command: Command, options: { examples: string[]; exitCodes?: string[] }): Command {
  const exitCodes = options.exitCodes ?? STANDARD_EXIT_CODES;
  const text = [
    "",
    "Examples:",
    ...options.examples.map((example) => `  ${example}`),
    "",
    "Exit codes:",
    ...exitCodes.map((line) => `  ${line}`),
  ].join("\n");
  command.addHelpText("after", `\n${text}\n`);
  return command;
}
