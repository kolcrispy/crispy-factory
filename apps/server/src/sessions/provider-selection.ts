import type { AgentProvider } from "@crispy-factory/contracts";

export type ProviderPreference = "auto" | AgentProvider;

const PROVIDER_ORDER: AgentProvider[] = ["antigravity", "omp"];

export interface ProviderSelectionInput {
  role: "builder" | "reviewer";
  preference: ProviderPreference;
  installed: AgentProvider[];
  busyCounts?: Partial<Record<AgentProvider, number>>;
  builderProvider?: AgentProvider | null;
}

export interface ProviderSelectionResult {
  provider: AgentProvider | null;
  fallback: boolean;
  waiting: boolean;
  note?: string;
}

function pickLeastBusy(
  candidates: AgentProvider[],
  busyCounts: Partial<Record<AgentProvider, number>>,
): AgentProvider {
  return [...candidates].sort((a, b) => {
    const busyDiff = (busyCounts[a] ?? 0) - (busyCounts[b] ?? 0);
    if (busyDiff !== 0) return busyDiff;
    return PROVIDER_ORDER.indexOf(a) - PROVIDER_ORDER.indexOf(b);
  })[0]!;
}

export function selectProvider(input: ProviderSelectionInput): ProviderSelectionResult {
  const installed = PROVIDER_ORDER.filter((provider) => input.installed.includes(provider));
  const busyCounts = input.busyCounts ?? {};

  if (installed.length === 0) {
    return { provider: null, fallback: false, waiting: true, note: "waiting for provider" };
  }

  if (input.preference !== "auto") {
    if (installed.includes(input.preference)) {
      return { provider: input.preference, fallback: false, waiting: false };
    }
    const fallback = pickLeastBusy(installed, busyCounts);
    return {
      provider: fallback,
      fallback: true,
      waiting: false,
      note: `Provider ${input.preference} is not available; falling back to ${fallback}`,
    };
  }

  if (input.role === "builder") {
    return {
      provider: pickLeastBusy(installed, busyCounts),
      fallback: false,
      waiting: false,
    };
  }

  const nonBuilder = input.builderProvider
    ? installed.filter((provider) => provider !== input.builderProvider)
    : installed;
  if (nonBuilder.length > 0) {
    return {
      provider: pickLeastBusy(nonBuilder, busyCounts),
      fallback: false,
      waiting: false,
    };
  }
  return {
    provider: pickLeastBusy(installed, busyCounts),
    fallback: false,
    waiting: false,
  };
}
