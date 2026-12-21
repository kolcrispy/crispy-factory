import { AcpClient, AcpError, type AcpClientOptions } from "../acp/client";
import { resolveProviderRuntime, type ProviderDefinition, type ProviderRuntime } from "../types";

export const antigravityDefinition: ProviderDefinition = {
  id: "antigravity",
  label: "Antigravity",
  executable: "agy",
  args: ["acp"],
  envVar: "CRISPY_ANTIGRAVITY_BIN",
  loginHint: "Install the Antigravity CLI (`agy`) and complete its login flow via the agy CLI.",
};

export function resolveAntigravityRuntime(env: Record<string, string | undefined> = process.env): ProviderRuntime {
  return resolveProviderRuntime(antigravityDefinition, env);
}

export function createAntigravityClient(
  options: Omit<AcpClientOptions, "command" | "args">,
): AcpClient {
  const runtime = resolveAntigravityRuntime(options.env);
  if (!runtime.installed) {
    throw new AcpError(
      `Antigravity CLI (${antigravityDefinition.executable}) is not installed on PATH. ${antigravityDefinition.loginHint}`,
      "provider_unavailable",
    );
  }
  return new AcpClient({ ...options, command: runtime.command, args: runtime.args });
}
