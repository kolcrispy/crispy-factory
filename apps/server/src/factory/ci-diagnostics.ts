import {
  ghCheckRunAnnotations,
  ghCheckRunsForCommit,
  ghRunListForCommit,
  ghRunViewFailedLogs,
  type GhCheckRunAnnotation,
  type GhCheckRunSummary,
} from "../github/gh";
import { sanitizePrText } from "../github/pr";
import { isFailedConclusion, normalizeStatusCheckRollup } from "./checks";

export const CI_DIAGNOSTICS_MAX_CHARS = 12_000;

export interface CiDiagnosticEntry {
  label: string;
  text: string;
}

export interface CollectCiDiagnosticsInput {
  repo: string;
  headSha: string;
  rollup: unknown;
  home?: string;
}

const ACTIONS_RUN_URL_RE = /\/actions\/runs\/(\d+)/;
const TRUNCATION_PREFIX = "...[truncated]\n";

function actionsRunId(url: string | null): number | null {
  if (!url) return null;
  const match = ACTIONS_RUN_URL_RE.exec(url);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isFinite(id) ? id : null;
}

function cleanLabel(label: string, home: string): string {
  const cleaned = sanitizePrText(label, home).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "check";
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

function splitActionLogJobs(log: string): Array<{ job: string; text: string }> {
  const lines = log.split(/\r?\n/);
  const tabbed = lines.some((line) => {
    const first = line.indexOf("\t");
    return first > 0 && line.indexOf("\t", first + 1) > first;
  });
  if (!tabbed) return [{ job: "", text: log }];
  const groups = new Map<string, string[]>();
  const order: string[] = [];
  let current = "";
  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length >= 3 && (parts[0] ?? "").trim().length > 0) {
      current = (parts[0] ?? "").trim();
      if (!groups.has(current)) {
        groups.set(current, []);
        order.push(current);
      }
      groups.get(current)!.push(parts.slice(1).join("\t"));
    } else if (current.length > 0) {
      groups.get(current)!.push(line);
    }
  }
  const jobs = order
    .map((job) => ({ job, text: (groups.get(job) ?? []).join("\n").trim() }))
    .filter((entry) => entry.text.length > 0);
  return jobs.length > 0 ? jobs : [{ job: "", text: log }];
}

function formatAnnotation(annotation: GhCheckRunAnnotation): string {
  const location = annotation.path
    ? `${annotation.path}${annotation.startLine !== null ? `:${annotation.startLine}` : ""}`
    : "";
  const level = annotation.annotationLevel.trim()
    ? `[${annotation.annotationLevel.trim()}] `
    : "";
  const title = annotation.title.trim();
  const message = annotation.message.trim();
  const detail = [title, message].filter((value) => value.length > 0).join(": ");
  const raw = annotation.rawDetails.trim();
  const body = [detail, raw].filter((value) => value.length > 0).join("\n");
  if (body.length === 0) return "";
  return `- ${location ? `${location} ` : ""}${level}${body}`;
}

async function safeCheckRunAnnotations(
  repo: string,
  checkRunId: number,
): Promise<GhCheckRunAnnotation[]> {
  try {
    return await ghCheckRunAnnotations(repo, checkRunId);
  } catch {
    return [];
  }
}

export async function collectCiDiagnostics(
  input: CollectCiDiagnosticsInput,
): Promise<CiDiagnosticEntry[]> {
  const home = input.home ?? "";
  const failing = normalizeStatusCheckRollup(input.rollup).failingDetails;
  if (failing.length === 0) return [];

  const entries: CiDiagnosticEntry[] = [];
  const coveredNames = new Set<string>();
  const runNames = new Map<number, string[]>();
  const runLabels = new Map<number, string>();

  for (const check of failing) {
    const runId = actionsRunId(check.url);
    if (runId === null) continue;
    const names = runNames.get(runId) ?? [];
    if (!names.includes(check.name)) names.push(check.name);
    runNames.set(runId, names);
  }

  const needsRunList =
    runNames.size === 0 || failing.some((check) => actionsRunId(check.url) === null);
  if (needsRunList) {
    try {
      const runs = await ghRunListForCommit(input.repo, input.headSha);
      for (const run of runs) {
        if (!isFailedConclusion(run.conclusion)) continue;
        if (runNames.has(run.databaseId)) continue;
        const matched = failing
          .filter((check) => check.name === run.name)
          .map((check) => check.name);
        runNames.set(run.databaseId, matched);
        runLabels.set(run.databaseId, run.name.trim() || `run ${run.databaseId}`);
      }
    } catch {
      // Best-effort: fall through to check-run diagnostics.
    }
  }

  for (const [runId, names] of runNames) {
    let log: string;
    try {
      log = await ghRunViewFailedLogs(input.repo, runId);
    } catch {
      continue;
    }
    if (log.trim().length === 0) continue;
    const baseLabel =
      (names.length > 0 ? names.join(", ") : runLabels.get(runId)) || `run ${runId}`;
    for (const job of splitActionLogJobs(log)) {
      const text = sanitizePrText(job.text, home).trim();
      if (text.length === 0) continue;
      entries.push({
        label: cleanLabel(job.job ? `${baseLabel} / ${job.job}` : baseLabel, home),
        text,
      });
    }
    for (const name of names) coveredNames.add(name);
  }

  const uncovered = failing.filter((check) => !coveredNames.has(check.name));
  if (uncovered.length > 0) {
    const wantedNames = new Set(uncovered.map((check) => check.name));
    let checkRuns: GhCheckRunSummary[] = [];
    try {
      checkRuns = await ghCheckRunsForCommit(input.repo, input.headSha);
    } catch {
      checkRuns = [];
    }
    for (const run of checkRuns) {
      if (!wantedNames.has(run.name)) continue;
      if (run.conclusion !== null && !isFailedConclusion(run.conclusion)) continue;
      const annotations = await safeCheckRunAnnotations(input.repo, run.id);
      const parts: string[] = [];
      if (run.title.trim().length > 0) parts.push(run.title.trim());
      if (run.summary.trim().length > 0) parts.push(run.summary.trim());
      if (run.text.trim().length > 0) parts.push(run.text.trim());
      const annotationLines = annotations
        .map(formatAnnotation)
        .filter((line) => line.length > 0);
      if (annotationLines.length > 0) parts.push(annotationLines.join("\n"));
      const text = sanitizePrText(parts.join("\n"), home).trim();
      if (text.length === 0) continue;
      entries.push({
        label: cleanLabel(run.name || `check run ${run.id}`, home),
        text,
      });
    }
  }

  return entries;
}

function tailSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_PREFIX.length) return text.slice(-maxChars);
  return `${TRUNCATION_PREFIX}${text.slice(-(maxChars - TRUNCATION_PREFIX.length))}`;
}

function allocateBudgets(lengths: readonly number[], total: number): number[] {
  const budgets = new Array<number>(lengths.length).fill(0);
  let remaining = total;
  let pending = lengths.map((length, index) => ({ index, length }));
  while (pending.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / pending.length);
    if (share <= 0) {
      budgets[pending[0]!.index] = remaining;
      break;
    }
    const short = pending.filter((item) => item.length <= share);
    if (short.length === 0) {
      for (const item of pending) budgets[item.index] = share;
      break;
    }
    for (const item of short) {
      budgets[item.index] = item.length;
      remaining -= item.length;
    }
    pending = pending.filter((item) => item.length > share);
  }
  return budgets;
}

export function formatCiDiagnostics(
  entries: readonly CiDiagnosticEntry[],
  maxChars = CI_DIAGNOSTICS_MAX_CHARS,
): string {
  const usable = entries
    .map((entry) => ({ label: entry.label.trim() || "check", text: entry.text.trim() }))
    .filter((entry) => entry.text.length > 0);
  if (usable.length === 0 || maxChars <= 0) return "";
  const header = "CI failure diagnostics:";
  const blockHeaders = usable.map((entry) => `### ${entry.label}\n`);
  const overhead =
    header.length +
    1 +
    blockHeaders.reduce((sum, blockHeader) => sum + blockHeader.length, 0) +
    2 * (usable.length - 1);
  const bodyBudget = maxChars - overhead;
  if (bodyBudget <= 0) {
    const fallback = usable.map((entry) => `${entry.label}: ${entry.text}`).join("\n");
    return tailSlice(fallback, maxChars);
  }
  const budgets = allocateBudgets(
    usable.map((entry) => entry.text.length),
    bodyBudget,
  );
  const blocks = usable.map((entry, index) => {
    const clipped = tailSlice(entry.text, budgets[index] ?? 0);
    return `${blockHeaders[index]}${clipped}`;
  });
  const text = `${header}\n${blocks.join("\n\n")}`;
  return text.length <= maxChars ? text : tailSlice(text, maxChars);
}
