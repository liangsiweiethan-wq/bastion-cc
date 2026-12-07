import type { ProviderUsage } from "../../adapters/src/index.ts";
import type { RunLifecycle, RunStatus } from "../../scheduler/src/index.ts";
import type { StoredChunk, StoreState } from "../../storage/src/index.ts";

export type ApprovalMode = "manual" | "auto-edit" | "plan-only";
export type ReasoningEffort = "low" | "medium" | "high" | "max";

export interface SessionMetadataOptions {
  title?: string | undefined;
  project?: string | undefined;
  approvalMode?: ApprovalMode | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  parentSessionId?: string | undefined;
  accountProfile?: string | undefined;
  providerSessionId?: string | undefined;
}

export interface SessionState {
  sessionId: string;
  generation: number;
  status: "created" | "ready" | "disconnected";
  currentRunId?: string;
  title?: string;
  project?: string;
  approvalMode?: ApprovalMode;
  reasoningEffort?: ReasoningEffort;
  parentSessionId?: string;
  accountProfile?: string;
  providerSessionId?: string;
}

export interface ExportedRun {
  runId: string;
  status: RunStatus;
  chunks: StoredChunk[];
}

export interface SessionExport {
  sessionId: string;
  format: "json" | "markdown";
  markdown: string;
  session: SessionState;
  runs: ExportedRun[];
}

export interface UsageMetrics {
  totalSessions: number;
  totalRuns: number;
  activeRuns: number;
  awaitingApprovalRuns: number;
  promptBytes: number;
  outputBytes: number;
  totalChunks: number;
  estimatedTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
}

export interface RunState {
  runId: string;
  sessionId: string;
  lifecycle: RunLifecycle;
  idempotencyKey: string;
  prompt: string;
  requestFingerprint: string;
  usage?: ProviderUsage;
}

export interface PersistedRun {
  runId: string;
  sessionId: string;
  idempotencyKey: string;
  prompt: string;
  requestFingerprint?: string;
  status: RunStatus;
  leaseId?: string;
  leaseExpiresAt?: number;
  usage?: ProviderUsage;
}

export interface PersistedControlState {
  sessions: SessionState[];
  runs: PersistedRun[];
  idempotency: Array<[string, string]>;
  store: StoreState;
}
