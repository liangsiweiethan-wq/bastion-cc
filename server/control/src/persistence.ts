import { createHash } from "node:crypto";
import { ProtocolError } from "../../../core/protocol/src/index.ts";
import type { ProviderUsage } from "../../adapters/src/index.ts";
import type { RunStatus } from "../../scheduler/src/index.ts";
import type { StoreState } from "../../storage/src/index.ts";
import type {
  ApprovalMode,
  PersistedControlState,
  PersistedRun,
  ReasoningEffort,
  SessionMetadataOptions,
  SessionState,
} from "./types.ts";

export function requestFingerprint(
  sessionId: string,
  generation: number,
  runId: string | undefined,
  prompt: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ sessionId, generation, runId: runId ?? null, prompt }))
    .digest("hex");
}

export function parsePersistedState(value: unknown): PersistedControlState {
  if (!isRecord(value) || !Array.isArray(value.sessions) || !Array.isArray(value.runs) || !Array.isArray(value.idempotency) || !isRecord(value.store)) {
    throw new ProtocolError("INVALID_ENVELOPE", "Persisted control state has an invalid shape");
  }
  const sessions = value.sessions.map((item) => {
    if (!isRecord(item) || typeof item.sessionId !== "string" || !Number.isInteger(item.generation) || !isSessionStatus(item.status)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Persisted session is invalid");
    }
    return {
      sessionId: item.sessionId,
      generation: item.generation as number,
      status: item.status,
      ...(item.currentRunId === undefined ? {} : { currentRunId: requireString(item.currentRunId, "currentRunId") }),
      ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
      ...(typeof item.project === "string" && item.project ? { project: item.project } : {}),
      ...(isApprovalMode(item.approvalMode) ? { approvalMode: item.approvalMode } : {}),
      ...(isReasoningEffort(item.reasoningEffort) ? { reasoningEffort: item.reasoningEffort } : {}),
      ...(typeof item.parentSessionId === "string" && item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
      ...(typeof item.accountProfile === "string" && item.accountProfile ? { accountProfile: item.accountProfile } : {}),
      ...(typeof item.providerSessionId === "string" && item.providerSessionId ? { providerSessionId: item.providerSessionId } : {}),
    } satisfies SessionState;
  });
  const runs = value.runs.map((item) => {
    if (!isRecord(item) || typeof item.runId !== "string" || typeof item.sessionId !== "string" || typeof item.idempotencyKey !== "string" || typeof item.prompt !== "string" || !isRunStatus(item.status)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Persisted run is invalid");
    }
    if (item.leaseExpiresAt !== undefined && (!Number.isInteger(item.leaseExpiresAt) || (item.leaseExpiresAt as number) < 0)) {
      throw new ProtocolError("INVALID_ENVELOPE", "Persisted lease expiry is invalid");
    }
    return {
      runId: item.runId,
      sessionId: item.sessionId,
      idempotencyKey: item.idempotencyKey,
      prompt: item.prompt,
      ...(typeof item.requestFingerprint === "string" ? { requestFingerprint: item.requestFingerprint } : {}),
      status: item.status,
      ...(item.leaseId === undefined ? {} : { leaseId: requireString(item.leaseId, "leaseId") }),
      ...(item.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: item.leaseExpiresAt as number }),
      ...(isProviderUsage(item.usage) ? { usage: item.usage } : {}),
    } satisfies PersistedRun;
  });
  const idempotency = value.idempotency.map((item) => {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || typeof item[1] !== "string") {
      throw new ProtocolError("INVALID_ENVELOPE", "Persisted idempotency entry is invalid");
    }
    return [item[0], item[1]] as [string, string];
  });
  const store = value.store as Record<string, unknown>;
  if (!Array.isArray(store.events) || !Array.isArray(store.snapshots)) {
    throw new ProtocolError("INVALID_ENVELOPE", "Persisted event store is invalid");
  }
  return { sessions, runs, idempotency, store: store as unknown as StoreState };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolError("INVALID_ENVELOPE", `Persisted ${field} is invalid`);
  }
  return value;
}

export function isSessionStatus(value: unknown): value is SessionState["status"] {
  return value === "created" || value === "ready" || value === "disconnected";
}

export function isRunStatus(value: unknown): value is RunStatus {
  return value === "queued" || value === "leased" || value === "running" || value === "awaiting_approval" || value === "completed" || value === "failed" || value === "cancelled" || value === "expired" || value === "unknown";
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "manual" || value === "auto-edit" || value === "plan-only";
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "max";
}

export function applySessionMetadata(session: SessionState, options: SessionMetadataOptions): Record<string, unknown> {
  const updated: Record<string, unknown> = {};
  if (options.title !== undefined) {
    const trimmed = typeof options.title === "string" ? options.title.trim() : "";
    if (trimmed) {
      session.title = trimmed;
      updated.title = trimmed;
    } else {
      delete session.title;
      updated.title = "";
    }
  }
  if (options.project !== undefined) {
    const trimmed = typeof options.project === "string" ? options.project.trim() : "";
    if (trimmed) {
      session.project = trimmed;
      updated.project = trimmed;
    } else {
      delete session.project;
      updated.project = "";
    }
  }
  if (options.approvalMode !== undefined && isApprovalMode(options.approvalMode)) {
    session.approvalMode = options.approvalMode;
    updated.approvalMode = options.approvalMode;
  }
  if (options.reasoningEffort !== undefined && isReasoningEffort(options.reasoningEffort)) {
    session.reasoningEffort = options.reasoningEffort;
    updated.reasoningEffort = options.reasoningEffort;
  }
  if (options.parentSessionId !== undefined && typeof options.parentSessionId === "string" && options.parentSessionId) {
    session.parentSessionId = options.parentSessionId;
    updated.parentSessionId = options.parentSessionId;
  }
  if (options.accountProfile !== undefined) {
    const trimmed = typeof options.accountProfile === "string" ? options.accountProfile.trim() : "";
    if (trimmed) {
      session.accountProfile = trimmed;
      updated.accountProfile = trimmed;
    } else {
      delete session.accountProfile;
      updated.accountProfile = "";
    }
  }
  if (options.providerSessionId !== undefined && typeof options.providerSessionId === "string" && options.providerSessionId) {
    session.providerSessionId = options.providerSessionId;
    updated.providerSessionId = options.providerSessionId;
  }
  return updated;
}

export function isProviderUsage(value: unknown): value is ProviderUsage {
  if (!isRecord(value)) return false;
  return (
    typeof value.inputTokens === "number"
    && typeof value.outputTokens === "number"
    && typeof value.cacheReadInputTokens === "number"
    && typeof value.cacheCreationInputTokens === "number"
  );
}
