import { existsSync } from "node:fs";

export const PROVIDER_IDS = ["antigravity", "omp"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  executable: string;
  args: readonly string[];
  envVar: "CRISPY_ANTIGRAVITY_BIN" | "CRISPY_OMP_BIN";
  loginHint: string;
}

export interface ProviderRuntime {
  id: ProviderId;
  command: string;
  args: string[];
  installed: boolean;
  definition: ProviderDefinition;
}

export function resolveProviderRuntime(
  definition: ProviderDefinition,
  env: Record<string, string | undefined> = process.env,
): ProviderRuntime {
  const override = env[definition.envVar]?.trim();
  if (!override) {
    return {
      id: definition.id,
      command: definition.executable,
      args: [...definition.args],
      installed: Bun.which(definition.executable) !== null,
      definition,
    };
  }

  // Allow JS/TS fake provider scripts in tests to run cross-platform without executable permissions.
  if (/\.(?:[cm]?[jt]s)$/i.test(override)) {
    return {
      id: definition.id,
      command: process.execPath,
      args: [override, ...definition.args],
      installed: existsSync(override),
      definition,
    };
  }

  const resolved = Bun.which(override) ?? (existsSync(override) ? override : null);
  return {
    id: definition.id,
    command: resolved ?? override,
    args: [...definition.args],
    installed: resolved !== null,
    definition,
  };
}
