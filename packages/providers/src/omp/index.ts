import { AcpClient, AcpError, type AcpClientOptions } from "../acp/client";
import { resolveProviderRuntime, type ProviderDefinition, type ProviderRuntime } from "../types";

export const ompDefinition: ProviderDefinition = {
  id: "omp",
  label: "OMP",
  executable: "omp",
  args: ["acp"],
  envVar: "CRISPY_OMP_BIN",
  loginHint: "Install OMP (`omp`), run `omp`, then `/login` to authenticate.",
};

export function resolveOmpRuntime(env: Record<string, string | undefined> = process.env): ProviderRuntime {
  return resolveProviderRuntime(ompDefinition, env);
}

export function createOmpClient(options: Omit<AcpClientOptions, "command" | "args">): AcpClient {
  const runtime = resolveOmpRuntime(options.env);
  if (!runtime.installed) {
    throw new AcpError(
      `OMP CLI (${ompDefinition.executable}) is not installed on PATH. ${ompDefinition.loginHint}`,
      "provider_unavailable",
    );
  }
  return new AcpClient({ ...options, command: runtime.command, args: runtime.args });
}
