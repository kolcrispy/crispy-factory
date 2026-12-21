import { AcpClient, type AcpClientOptions } from "./acp/client";
import { antigravityDefinition, createAntigravityClient, resolveAntigravityRuntime } from "./antigravity";
import { ompDefinition, createOmpClient, resolveOmpRuntime } from "./omp";
import { PROVIDER_IDS, resolveProviderRuntime, type ProviderDefinition, type ProviderId, type ProviderRuntime } from "./types";

export * from "./acp/client";
export * from "./acp/types";
export * from "./antigravity";
export * from "./omp";
export * from "./types";

export const PROVIDERS: Record<ProviderId, ProviderDefinition> = {
  antigravity: antigravityDefinition,
  omp: ompDefinition,
};

export function resolveProviderRuntimeById(
  providerId: ProviderId,
  env: Record<string, string | undefined> = process.env,
): ProviderRuntime {
  return resolveProviderRuntime(PROVIDERS[providerId], env);
}

export function createAcpClientForProvider(
  providerId: ProviderId,
  options: Omit<AcpClientOptions, "command" | "args">,
): AcpClient {
  return providerId === "antigravity" ? createAntigravityClient(options) : createOmpClient(options);
}

export { PROVIDER_IDS, resolveAntigravityRuntime, resolveOmpRuntime };
export type { ProviderDefinition, ProviderId, ProviderRuntime };
