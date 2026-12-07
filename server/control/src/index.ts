import {
  ProtocolError,
  assertCurrentGeneration,
  type Envelope,
} from "../../../core/protocol/src/index.ts";
import { createHash } from "node:crypto";
import type { ProviderUsage } from "../../adapters/src/index.ts";
import { RunLifecycle, type RunStatus } from "../../scheduler/src/index.ts";
import {
  EventStore,
  type ChunkPage,
  type EventStoreLike,
  type StoredEvent,
} from "../../storage/src/index.ts";
import { hydrateControlPlane } from "./hydration.ts";
import {
  applySessionMetadata,
  isApprovalMode,
  isReasoningEffort,
  parsePersistedState,
  requestFingerprint,
} from "./persistence.ts";
import {
  applyRunTelemetry,
  buildSessionExport,
  cloneRunState,
  collectForkSeedChunks,
  computeUsageMetrics,
  deleteSessionState,
  disconnectSessionState,
  executeTransitionWithRollback,
  filterAndListSessions,
  recordRunOutputChunk,
  restoreImportedControlState,
  serializeControlState,
} from "./session-ops.ts";
import type {
  ApprovalMode,
  ExportedRun,
  PersistedControlState,
  PersistedRun,
  ReasoningEffort,
  RunState,
  SessionExport,
  SessionMetadataOptions,
  SessionState,
  UsageMetrics,
} from "./types.ts";

export { isApprovalMode, isReasoningEffort };
export type {
  ApprovalMode,
  ExportedRun,
  PersistedControlState,
  PersistedRun,
  ReasoningEffort,
  RunState,
  SessionExport,
  SessionMetadataOptions,
  SessionState,
  UsageMetrics,
};

const ACTIVE_RUN_STATUSES = new Set<RunStatus>(["queued", "leased", "running", "awaiting_approval"]);

export class ControlPlane {
  readonly store: EventStoreLike;
  private readonly sessions = new Map<string, SessionState>();
  private readonly runs = new Map<string, RunState>();
  private readonly idempotency = new Map<string, string>();
  private readonly outputSequences = new Map<string, number>();

  constructor(store: EventStoreLike = new EventStore()) {
    this.store = store;
    hydrateControlPlane(this.store, this.sessions, this.runs, this.idempotency, this.outputSequences);
  }

  createSession(sessionId: string, options: SessionMetadataOptions = {}): SessionState {
    if (this.sessions.has(sessionId)) {
      throw new ProtocolError("IDEMPOTENCY_CONFLICT", "Session already exists", { sessionId });
    }
    const session: SessionState = { sessionId, generation: 0, status: "ready" };
    applySessionMetadata(session, options);
    this.sessions.set(sessionId, session);
    this.store.append({
      eventId: `session:${sessionId}:created`,
      aggregateId: sessionId,
      generation: 0,
      type: "SessionCreated",
      payload: { ...session },
    });
    return { ...session };
  }

  updateSession(sessionId: string, patch: SessionMetadataOptions): SessionState {
    const session = this.getSessionRecord(sessionId);
    const updatedFields = applySessionMetadata(session, patch);
    if (Object.keys(updatedFields).length > 0) {
      const nextSeq = this.store.latestSequence(sessionId) + 1;
      this.store.append({
        eventId: `session:${sessionId}:updated:${nextSeq}`,
        aggregateId: sessionId,
        generation: session.generation,
        type: "SessionUpdated",
        payload: { sessionId, ...updatedFields },
      });
    }
    return { ...session };
  }

  forkSession(
    sourceSessionId: string,
    newSessionId: string,
    options: { title?: string | undefined; project?: string | undefined } = {},
  ): SessionState {
    if (newSessionId === sourceSessionId || this.sessions.has(newSessionId)) {
      throw new ProtocolError("IDEMPOTENCY_CONFLICT", "Target forked session already exists", { sessionId: newSessionId });
    }
    const source = this.getSessionRecord(sourceSessionId);
    const sourceRuns = [...this.runs.values()].filter((run) => run.sessionId === sourceSessionId);
    const forkedTitle = (options.title?.trim() || `${source.title ?? source.sessionId} (Fork)`).slice(0, 200);
    const forkedProject = options.project !== undefined ? options.project : source.project;
    const created = this.createSession(newSessionId, {
      title: forkedTitle,
      ...(forkedProject !== undefined ? { project: forkedProject } : {}),
      ...(source.approvalMode !== undefined ? { approvalMode: source.approvalMode } : {}),
      ...(source.reasoningEffort !== undefined ? { reasoningEffort: source.reasoningEffort } : {}),
      ...(source.accountProfile !== undefined ? { accountProfile: source.accountProfile } : {}),
      parentSessionId: source.sessionId,
    });

    const collectedChunks = collectForkSeedChunks(this.store, source.sessionId, sourceRuns);
    if (collectedChunks.length > 0) {
      const seedRunId = `fork-${newSessionId}-seed`;
      const firstPrompt = collectedChunks[0]!.role === "prompt"
        ? collectedChunks[0]!.text
        : `[Forked context from ${source.sessionId}]`;
      const remaining = collectedChunks[0]!.role === "prompt" ? collectedChunks.slice(1) : collectedChunks;
      this.startRun({
        protocolMajor: 1,
        protocolMinor: 0,
        messageType: "run.start",
        requestId: `fork-${newSessionId}`,
        sessionId: newSessionId,
        runId: seedRunId,
        generation: 0,
        idempotencyKey: `fork-${source.sessionId}-${newSessionId}`,
        payload: { prompt: firstPrompt },
      }, firstPrompt);
      const leaseId = `fork-lease-${seedRunId}`;
      this.leaseRun(newSessionId, seedRunId, leaseId, 60_000);
      this.markRunning(newSessionId, seedRunId, leaseId);
      for (const chunk of remaining) {
        this.recordOutputChunk(newSessionId, seedRunId, leaseId, chunk.role === "prompt" ? `[Prompt]\n${chunk.text}` : chunk.text);
      }
      this.completeRun(newSessionId, seedRunId, leaseId, "completed");
    }

    return this.getSession(created.sessionId);
  }

  exportSession(sessionId: string, format: "json" | "markdown" = "json"): SessionExport {
    const session = this.getSession(sessionId);
    const sessionRuns = [...this.runs.values()].filter((run) => run.sessionId === sessionId);
    return buildSessionExport(session, sessionRuns, this.store, format);
  }

  getUsageMetrics(): UsageMetrics {
    return computeUsageMetrics(this.sessions, this.runs, this.store);
  }

  getSession(sessionId: string): SessionState {
    return { ...this.getSessionRecord(sessionId) };
  }

  listSessions(filter: { query?: string | undefined; project?: string | undefined } = {}): Array<
    SessionState & { runCount: number; lastSequence: number; currentRunStatus?: RunStatus }
  > {
    return filterAndListSessions(this.sessions, this.runs, this.store, filter);
  }

  deleteSession(sessionId: string): { deleted: true; sessionId: string } {
    this.getSessionRecord(sessionId);
    deleteSessionState(this.sessions, this.runs, this.idempotency, this.outputSequences, this.store, sessionId);
    return { deleted: true, sessionId };
  }

  private getSessionRecord(sessionId: string): SessionState {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ProtocolError("NOT_FOUND", "Session not found", { sessionId });
    return session;
  }

  startRun<T>(envelope: Envelope<T>, prompt: string): RunState {
    if (!envelope.sessionId || !envelope.idempotencyKey) {
      throw new ProtocolError("INVALID_ENVELOPE", "run.start requires sessionId and idempotencyKey");
    }
    const session = this.getSessionRecord(envelope.sessionId);
    assertCurrentGeneration(session.generation, envelope.generation);
    const existing = this.idempotency.get(envelope.idempotencyKey);
    if (existing) {
      const prior = this.runs.get(existing);
      if (!prior) throw new ProtocolError("UNKNOWN", "Idempotency record points to missing run");
      const fingerprint = requestFingerprint(envelope.sessionId, envelope.generation, envelope.runId, prompt);
      if (prior.requestFingerprint !== fingerprint) {
        throw new ProtocolError("IDEMPOTENCY_CONFLICT", "Idempotency key was reused for different request content");
      }
      return cloneRunState(prior);
    }
    const activeRun = session.currentRunId ? this.runs.get(session.currentRunId) : undefined;
    if (activeRun && ACTIVE_RUN_STATUSES.has(activeRun.lifecycle.status)) {
      throw new ProtocolError("INVALID_STATE", "Session already has an active run", {
        sessionId: envelope.sessionId,
        activeRunId: activeRun.runId,
      });
    }
    const runId = envelope.runId ?? `run-${envelope.requestId}`;
    const run: RunState = {
      runId,
      sessionId: envelope.sessionId,
      lifecycle: new RunLifecycle(),
      idempotencyKey: envelope.idempotencyKey,
      prompt,
      requestFingerprint: requestFingerprint(envelope.sessionId, envelope.generation, envelope.runId, prompt),
    };
    this.store.append({
      eventId: `${runId}:queued`,
      aggregateId: envelope.sessionId,
      generation: session.generation,
      type: "RunQueued",
      // Prompt bodies stay in the private body store. The event log only
      // carries metadata so cursor recovery and notifications cannot leak it.
      payload: { runId },
    });
    this.store.appendChunk({
      runId,
      sessionId: envelope.sessionId,
      chunkIndex: 0,
      role: "prompt",
      text: prompt,
      bytes: Buffer.byteLength(prompt, "utf8"),
      digest: createHash("sha256").update(prompt).digest("hex"),
    });
    this.runs.set(runId, run);
    this.idempotency.set(envelope.idempotencyKey, runId);
    this.store.saveIdempotency?.({
      idempotencyKey: envelope.idempotencyKey,
      sessionId: envelope.sessionId,
      runId,
      requestFingerprint: run.requestFingerprint,
    });
    session.currentRunId = runId;
    return cloneRunState(run);
  }

  leaseRun(sessionId: string, runId: string, leaseId: string, ttlMs: number): RunState {
    const run = this.getRun(sessionId, runId);
    executeTransitionWithRollback(this.store, run, () => run.lifecycle.lease(leaseId, ttlMs), {
      eventId: `${runId}:leased:${leaseId}`,
      aggregateId: sessionId,
      generation: this.getSessionRecord(sessionId).generation,
      type: "RunLeased",
      payload: { runId, leaseId },
    });
    return cloneRunState(run);
  }

  leaseNextQueuedRun(_runnerId: string, leaseId: string, ttlMs: number, sessionId?: string): RunState | undefined {
    for (const run of this.runs.values()) {
      if (sessionId !== undefined && run.sessionId !== sessionId) continue;
      if (run.lifecycle.status !== "queued") continue;
      if (this.getSessionRecord(run.sessionId).status !== "ready") continue;
      return this.leaseRun(run.sessionId, run.runId, leaseId, ttlMs);
    }
    return undefined;
  }

  renewRunLease(sessionId: string, runId: string, leaseId: string, ttlMs: number): RunState {
    const run = this.getRun(sessionId, runId);
    run.lifecycle.renew(leaseId, ttlMs);
    return cloneRunState(run);
  }

  markRunning(sessionId: string, runId: string, leaseId: string): RunState {
    const run = this.getRun(sessionId, runId);
    executeTransitionWithRollback(this.store, run, () => {
      run.lifecycle.assertLease(leaseId);
      run.lifecycle.transition("running");
    }, {
      eventId: `${runId}:running`,
      aggregateId: sessionId,
      generation: this.getSessionRecord(sessionId).generation,
      type: "RunStarted",
      payload: { runId },
    });
    return cloneRunState(run);
  }

  requestApproval(sessionId: string, runId: string, leaseId: string, reason: string): RunState {
    const run = this.getRun(sessionId, runId);
    executeTransitionWithRollback(this.store, run, () => {
      run.lifecycle.assertLease(leaseId);
      run.lifecycle.transition("awaiting_approval");
    }, {
      eventId: `${runId}:approval`,
      aggregateId: sessionId,
      generation: this.getSessionRecord(sessionId).generation,
      type: "ApprovalRequested",
      payload: { runId, reason },
    });
    return cloneRunState(run);
  }

  respondApproval(sessionId: string, runId: string, leaseId: string, approved: boolean): RunState {
    const run = this.getRun(sessionId, runId);
    executeTransitionWithRollback(this.store, run, () => {
      run.lifecycle.assertLease(leaseId);
      if (run.lifecycle.status !== "awaiting_approval") {
        throw new ProtocolError("INVALID_STATE", "Run is not awaiting approval");
      }
      run.lifecycle.transition(approved ? "running" : "cancelled");
    }, {
      eventId: `${runId}:approval:${approved ? "approved" : "denied"}`,
      aggregateId: sessionId,
      generation: this.getSessionRecord(sessionId).generation,
      type: "ApprovalResponded",
      payload: { runId, approved },
    });
    return cloneRunState(run);
  }

  cancelRun(sessionId: string, runId: string, leaseId: string): RunState {
    const run = this.getRun(sessionId, runId);
    executeTransitionWithRollback(this.store, run, () => run.lifecycle.cancel(leaseId), {
      eventId: `${runId}:cancelled`,
      aggregateId: sessionId,
      generation: this.getSessionRecord(sessionId).generation,
      type: "RunCancelled",
      payload: { runId },
    });
    return cloneRunState(run);
  }

  recordRunTelemetry(
    sessionId: string,
    runId: string,
    telemetry: { providerSessionId?: string; usage?: ProviderUsage; cumulative?: boolean },
  ): void {
    applyRunTelemetry(this.getSessionRecord(sessionId), this.getRun(sessionId, runId), telemetry);
  }

  completeRun(sessionId: string, runId: string, leaseId: string, status: Extract<RunStatus, "completed" | "failed" | "unknown">): RunState {
    const run = this.getRun(sessionId, runId);
    const session = this.getSessionRecord(sessionId);
    const payload: Record<string, unknown> = status === "completed"
      ? {
          runId,
          ...(session.providerSessionId ? { providerSessionId: session.providerSessionId } : {}),
          ...(run.usage ? { usage: run.usage } : {}),
        }
      : { runId };
    executeTransitionWithRollback(this.store, run, () => {
      run.lifecycle.assertLease(leaseId);
      run.lifecycle.transition(status);
    }, {
      eventId: `${runId}:${status}`,
      aggregateId: sessionId,
      generation: session.generation,
      type: status === "completed" ? "RunCompleted" : status === "failed" ? "RunFailed" : "RunUnknown",
      payload,
    });
    return cloneRunState(run);
  }

  recordOutputChunk(sessionId: string, runId: string, leaseId: string, text: string): void {
    recordRunOutputChunk(this.store, this.outputSequences, this.getSessionRecord(sessionId), this.getRun(sessionId, runId), leaseId, text);
  }

  getRunTranscript(
    sessionId: string,
    runId: string,
    afterChunk = 0,
    maxBytes = 32 * 1024,
  ): ChunkPage & { runId: string; sessionId: string; status: RunStatus } {
    const run = this.getRun(sessionId, runId);
    const page = this.store.readChunks(sessionId, runId, afterChunk, maxBytes);
    return { runId: run.runId, sessionId: run.sessionId, status: run.lifecycle.status, ...page };
  }

  compactSessions(keepLatestRunsPerSession = 5): { prunedChunks: number } {
    if (!Number.isInteger(keepLatestRunsPerSession) || keepLatestRunsPerSession < 0) {
      throw new ProtocolError("INVALID_ENVELOPE", "keepLatestRunsPerSession must be a non-negative integer");
    }
    return { prunedChunks: this.store.compactBodies({ keepLatestRunsPerSession }) };
  }

  resume(sessionId: string, cursor = 0): StoredEvent[] {
    this.getSessionRecord(sessionId);
    return this.store.readAfter(sessionId, cursor);
  }

  disconnect(sessionId: string): SessionState {
    return disconnectSessionState(this.getSessionRecord(sessionId), this.runs, this.store);
  }

  reconnect(sessionId: string): SessionState {
    const session = this.getSessionRecord(sessionId);
    session.status = "ready";
    this.store.append({
      eventId: `session:${sessionId}:reconnect:${session.generation}`,
      aggregateId: sessionId,
      generation: session.generation,
      type: "RunnerAttached",
      payload: { sessionId, generation: session.generation },
    });
    return { ...session };
  }

  getRun(sessionId: string, runId: string): RunState {
    const run = this.runs.get(runId);
    if (!run || run.sessionId !== sessionId) throw new ProtocolError("NOT_FOUND", "Run not found", { runId });
    return run;
  }

  exportState(): PersistedControlState {
    return serializeControlState(this.sessions, this.runs, this.idempotency, this.store);
  }

  importState(value: unknown): void {
    restoreImportedControlState(parsePersistedState(value), this.sessions, this.runs, this.idempotency, this.outputSequences, this.store);
  }
}
