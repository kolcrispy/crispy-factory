export const PROVIDER_IDS = ["antigravity", "omp"] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  executable: string;
  args: readonly string[];
  loginHint: string;
}

export const PROVIDERS: Record<ProviderId, ProviderDefinition> = {
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    executable: "agy",
    args: ["acp"],
    loginHint: "Install the Antigravity CLI (`agy`) and complete its login flow via the agy CLI.",
  },
  omp: {
    id: "omp",
    label: "OMP",
    executable: "omp",
    args: ["acp"],
    loginHint: "Install OMP (`omp`), run `omp`, then `/login` to authenticate.",
  },
};
