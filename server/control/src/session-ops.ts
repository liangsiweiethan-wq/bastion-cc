import { createHash } from "node:crypto";
import type { ProviderUsage } from "../../adapters/src/index.ts";
import { RunLifecycle, type RunStatus } from "../../scheduler/src/index.ts";
import type { EventStoreLike, StoredChunk, StoredEvent } from "../../storage/src/index.ts";
import { requestFingerprint } from "./persistence.ts";
import type {
  ExportedRun,
  PersistedControlState,
  RunState,
  SessionExport,
  SessionState,
  UsageMetrics,
} from "./types.ts";

export function readAllRunChunks(store: EventStoreLike, sessionId: string, runId: string): StoredChunk[] {
  const all: StoredChunk[] = [];
  let cursor = 0;
  while (true) {
    const page = store.readChunks(sessionId, runId, cursor, 1024 * 1024);
    all.push(...page.chunks);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  return all;
}

export function buildSessionExport(
  session: SessionState,
  sessionRuns: RunState[],
  store: EventStoreLike,
  format: "json" | "markdown",
): SessionExport {
  const runs: ExportedRun[] = sessionRuns.map((run) => ({
    runId: run.runId,
    status: run.lifecycle.status,
    chunks: readAllRunChunks(store, session.sessionId, run.runId),
  }));
  const lines: string[] = [
    `# Session: ${session.title ?? session.sessionId}`,
    "",
    `- Session ID: \`${session.sessionId}\``,
    ...(session.project ? [`- Project: \`${session.project}\``] : []),
    ...(session.parentSessionId ? [`- Parent Session: \`${session.parentSessionId}\``] : []),
    `- Status: \`${session.status}\``,
    ...(session.approvalMode ? [`- Approval Mode: \`${session.approvalMode}\``] : []),
    ...(session.reasoningEffort ? [`- Reasoning Effort: \`${session.reasoningEffort}\``] : []),
    "",
  ];
  for (const run of runs) {
    lines.push(`## Run \`${run.runId}\` (${run.status})`, "");
    for (const chunk of run.chunks) {
      lines.push(`### ${chunk.role === "prompt" ? "Prompt" : `Output #${chunk.chunkIndex}`}`, "", chunk.text, "");
    }
  }
  return {
    sessionId: session.sessionId,
    format,
    markdown: lines.join("\n").trimEnd() + "\n",
    session,
    runs,
  };
}

export function computeUsageMetrics(
  sessions: ReadonlyMap<string, SessionState>,
  runs: ReadonlyMap<string, RunState>,
  store: EventStoreLike,
): UsageMetrics {
  let activeRuns = 0;
  let awaitingApprovalRuns = 0;
  let promptBytes = 0;
  let outputBytes = 0;
  let totalChunks = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  for (const run of runs.values()) {
    const status = run.lifecycle.status;
    if (status === "queued" || status === "leased" || status === "running" || status === "awaiting_approval") {
      activeRuns += 1;
    }
    if (status === "awaiting_approval") {
      awaitingApprovalRuns += 1;
    }
    if (run.usage) {
      inputTokens += run.usage.inputTokens;
      outputTokens += run.usage.outputTokens;
      cacheReadTokens += run.usage.cacheReadInputTokens;
      cacheWriteTokens += run.usage.cacheCreationInputTokens;
    }
    for (const chunk of readAllRunChunks(store, run.sessionId, run.runId)) {
      totalChunks += 1;
      if (chunk.role === "prompt") promptBytes += chunk.bytes;
      else outputBytes += chunk.bytes;
    }
  }
  const cacheDenominator = cacheReadTokens + cacheWriteTokens + inputTokens;
  const cacheHitRate = cacheDenominator > 0
    ? Math.round((cacheReadTokens / cacheDenominator) * 1000) / 10
    : 0;
  return {
    totalSessions: sessions.size,
    totalRuns: runs.size,
    activeRuns,
    awaitingApprovalRuns,
    promptBytes,
    outputBytes,
    totalChunks,
    estimatedTokens: Math.ceil((promptBytes + outputBytes) / 4),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
  };
}

export function filterAndListSessions(
  sessions: ReadonlyMap<string, SessionState>,
  runs: ReadonlyMap<string, RunState>,
  store: EventStoreLike,
  filter: { query?: string | undefined; project?: string | undefined },
): Array<SessionState & { runCount: number; lastSequence: number; currentRunStatus?: RunStatus }> {
  const runCounts = new Map<string, number>();
  for (const run of runs.values()) {
    runCounts.set(run.sessionId, (runCounts.get(run.sessionId) ?? 0) + 1);
  }
  const query = filter.query?.trim().toLowerCase() ?? "";
  const projectFilter = filter.project?.trim();
  return [...sessions.values()]
    .filter((session) => {
      if (projectFilter && session.project !== projectFilter) return false;
      if (!query) return true;
      return (
        session.sessionId.toLowerCase().includes(query)
        || (session.title?.toLowerCase().includes(query) ?? false)
        || (session.project?.toLowerCase().includes(query) ?? false)
      );
    })
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
    .map((session) => {
      const currentRun = session.currentRunId ? runs.get(session.currentRunId) : undefined;
      const currentRunStatus = currentRun?.lifecycle.status;
      return {
        ...session,
        runCount: runCounts.get(session.sessionId) ?? 0,
        lastSequence: store.latestSequence(session.sessionId),
        ...(currentRunStatus === undefined ? {} : { currentRunStatus }),
      };
    });
}

export function applyRunTelemetry(
  session: SessionState,
  run: RunState,
  telemetry: { providerSessionId?: string; usage?: ProviderUsage; cumulative?: boolean },
): void {
  if (telemetry.providerSessionId) {
    session.providerSessionId = telemetry.providerSessionId;
  }
  if (telemetry.usage) {
    if (telemetry.cumulative || !run.usage) {
      run.usage = { ...telemetry.usage };
    } else {
      run.usage = {
        inputTokens: run.usage.inputTokens + telemetry.usage.inputTokens,
        outputTokens: run.usage.outputTokens + telemetry.usage.outputTokens,
        cacheReadInputTokens: run.usage.cacheReadInputTokens + telemetry.usage.cacheReadInputTokens,
        cacheCreationInputTokens: run.usage.cacheCreationInputTokens + telemetry.usage.cacheCreationInputTokens,
      };
    }
  }
}

export function cloneRunState(run: RunState): RunState {
  const cloneLifecycle = new RunLifecycle();
  cloneLifecycle.status = run.lifecycle.status;
  cloneLifecycle.leaseId = run.lifecycle.leaseId;
  cloneLifecycle.leaseExpiresAt = run.lifecycle.leaseExpiresAt;
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    idempotencyKey: run.idempotencyKey,
    prompt: run.prompt,
    requestFingerprint: run.requestFingerprint,
    lifecycle: cloneLifecycle,
    ...(run.usage === undefined ? {} : { usage: { ...run.usage } }),
  };
}

export function serializeControlState(
  sessions: ReadonlyMap<string, SessionState>,
  runs: ReadonlyMap<string, RunState>,
  idempotency: ReadonlyMap<string, string>,
  store: EventStoreLike,
): PersistedControlState {
  return {
    sessions: [...sessions.values()],
    runs: [...runs.values()].map((run) => ({
      runId: run.runId,
      sessionId: run.sessionId,
      idempotencyKey: run.idempotencyKey,
      prompt: run.prompt,
      requestFingerprint: run.requestFingerprint,
      status: run.lifecycle.status,
      ...(run.lifecycle.leaseId === undefined ? {} : { leaseId: run.lifecycle.leaseId }),
      ...(run.lifecycle.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: run.lifecycle.leaseExpiresAt }),
      ...(run.usage === undefined ? {} : { usage: run.usage }),
    })),
    idempotency: [...idempotency.entries()],
    store: store.exportState(),
  };
}

export function restoreImportedControlState(
  state: PersistedControlState,
  sessions: Map<string, SessionState>,
  runs: Map<string, RunState>,
  idempotency: Map<string, string>,
  outputSequences: Map<string, number>,
  store: EventStoreLike,
): void {
  sessions.clear();
  runs.clear();
  idempotency.clear();
  outputSequences.clear();
  for (const session of state.sessions) sessions.set(session.sessionId, { ...session });
  for (const item of state.runs) {
    const lifecycle = new RunLifecycle();
    lifecycle.status = item.status;
    lifecycle.leaseId = item.leaseId;
    lifecycle.leaseExpiresAt = item.leaseExpiresAt;
    runs.set(item.runId, {
      runId: item.runId,
      sessionId: item.sessionId,
      idempotencyKey: item.idempotencyKey,
      prompt: item.prompt,
      requestFingerprint: typeof item.requestFingerprint === "string"
        ? item.requestFingerprint
        : requestFingerprint(item.sessionId, 0, item.runId, item.prompt),
      lifecycle,
      ...(item.usage === undefined ? {} : { usage: item.usage }),
    });
  }
  for (const [key, runId] of state.idempotency) idempotency.set(key, runId);
  store.importState(state.store);
}

export function collectForkSeedChunks(
  store: EventStoreLike,
  sourceSessionId: string,
  sourceRuns: readonly RunState[],
): StoredChunk[] {
  const collected: StoredChunk[] = [];
  for (const run of sourceRuns) {
    for (const chunk of readAllRunChunks(store, sourceSessionId, run.runId)) {
      collected.push(chunk);
    }
  }
  return collected;
}

export function deleteSessionState(
  sessions: Map<string, SessionState>,
  runs: Map<string, RunState>,
  idempotency: Map<string, string>,
  outputSequences: Map<string, number>,
  store: EventStoreLike,
  sessionId: string,
): void {
  sessions.delete(sessionId);
  for (const [runId, run] of runs.entries()) {
    if (run.sessionId === sessionId) {
      runs.delete(runId);
      outputSequences.delete(runId);
    }
  }
  for (const [key, runId] of idempotency.entries()) {
    if (!runs.has(runId)) idempotency.delete(key);
  }
  store.deleteSessionData(sessionId);
}

export function disconnectSessionState(
  session: SessionState,
  runs: ReadonlyMap<string, RunState>,
  store: EventStoreLike,
): SessionState {
  session.generation += 1;
  session.status = "disconnected";
  const run = session.currentRunId ? runs.get(session.currentRunId) : undefined;
  if (run && ["leased", "running", "awaiting_approval"].includes(run.lifecycle.status)) {
    run.lifecycle.status = "unknown";
    run.lifecycle.leaseId = undefined;
    run.lifecycle.leaseExpiresAt = undefined;
    store.append({
      eventId: `${run.runId}:unknown:disconnect:${session.generation}`,
      aggregateId: session.sessionId,
      generation: session.generation,
      type: "RunUnknown",
      payload: { runId: run.runId, reason: "runner_disconnected" },
    });
  }
  store.append({
    eventId: `session:${session.sessionId}:disconnect:${session.generation}`,
    aggregateId: session.sessionId,
    generation: session.generation,
    type: "RunnerDetached",
    payload: { sessionId: session.sessionId, generation: session.generation },
  });
  return { ...session };
}

export function recordRunOutputChunk(
  store: EventStoreLike,
  outputSequences: Map<string, number>,
  session: SessionState,
  run: RunState,
  leaseId: string,
  text: string,
): void {
  run.lifecycle.assertLease(leaseId);
  const sequence = (outputSequences.get(run.runId) ?? 0) + 1;
  outputSequences.set(run.runId, sequence);
  const bytes = Buffer.byteLength(text, "utf8");
  const digest = createHash("sha256").update(text).digest("hex");
  store.append({
    eventId: `${run.runId}:output:${sequence}`,
    aggregateId: session.sessionId,
    generation: session.generation,
    type: "OutputChunk",
    payload: { runId: run.runId, bytes, digest },
  });
  store.appendChunk({ runId: run.runId, sessionId: session.sessionId, chunkIndex: sequence, role: "output", text, bytes, digest });
}

export function executeTransitionWithRollback(
  store: EventStoreLike,
  run: RunState,
  transition: () => void,
  event: Omit<StoredEvent, "sequence" | "createdAt">,
): void {
  const before = { status: run.lifecycle.status, leaseId: run.lifecycle.leaseId, leaseExpiresAt: run.lifecycle.leaseExpiresAt };
  transition();
  try {
    store.append(event);
  } catch (error) {
    run.lifecycle.status = before.status;
    run.lifecycle.leaseId = before.leaseId;
    run.lifecycle.leaseExpiresAt = before.leaseExpiresAt;
    throw error;
  }
}
