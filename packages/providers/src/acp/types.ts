export class AcpError extends Error {
  override name = "AcpError";
  readonly code: string | number | undefined;

  constructor(message: string, code?: string | number) {
    super(message);
    this.code = code;
  }
}

export interface AcpClientInfo {
  name: string;
  version: string;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities: Record<string, unknown>;
  clientInfo: AcpClientInfo;
}

export interface AcpInitializeResult {
  protocolVersion?: unknown;
  agentCapabilities?: unknown;
  [key: string]: unknown;
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: unknown[];
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string | boolean;
  options: AcpConfigOptionChoice[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  configOptions: AcpConfigOption[];
}

export interface AcpPromptResult {
  stopReason?: string;
  [key: string]: unknown;
}

export interface AcpPermissionOption {
  optionId?: string;
  id?: string;
  name?: string;
  kind?: string;
  [key: string]: unknown;
}

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  onUpdate?: (update: unknown) => void;
  onStderr?: (line: string) => void;
  onExit?: (info: { code: number | null }) => void;
}

export function normalizeAcpUpdate(update: unknown): Record<string, unknown> {
  if (typeof update !== "object" || update === null || Array.isArray(update)) {
    return { type: "unknown", value: update };
  }
  const record = update as Record<string, unknown>;
  const sessionUpdate = typeof record.sessionUpdate === "string" ? record.sessionUpdate : undefined;
  const existingType = typeof record.type === "string" ? record.type : undefined;
  return {
    ...record,
    type: existingType ?? sessionUpdate ?? "unknown",
    ...(sessionUpdate ? { sessionUpdate } : {}),
  };
}
