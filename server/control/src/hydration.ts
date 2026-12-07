import { RunLifecycle } from "../../scheduler/src/index.ts";
import type { EventStoreLike, StoredEvent } from "../../storage/src/index.ts";
import { applySessionMetadata, isProviderUsage, isRecord } from "./persistence.ts";
import type {
  RunState,
  SessionMetadataOptions,
  SessionState,
} from "./types.ts";

export function hydrateControlPlane(
  store: EventStoreLike,
  sessions: Map<string, SessionState>,
  runs: Map<string, RunState>,
  idempotency: Map<string, string>,
  outputSequences: Map<string, number>,
): void {
  const byAggregate = new Map<string, StoredEvent[]>();
  for (const event of store.exportState().events) {
    const list = byAggregate.get(event.aggregateId) ?? [];
    list.push(event);
    byAggregate.set(event.aggregateId, list);
  }
  for (const events of byAggregate.values()) {
    events.sort((left, right) => left.sequence - right.sequence);
    for (const event of events) {
      applyStoredEvent(event, sessions, runs, outputSequences);
    }
  }
  for (const record of store.listIdempotency?.() ?? []) {
    const run = runs.get(record.runId);
    if (run && run.sessionId === record.sessionId) {
      run.idempotencyKey = record.idempotencyKey;
      run.requestFingerprint = record.requestFingerprint;
      idempotency.set(record.idempotencyKey, record.runId);
    }
  }
}

function ensureHydratedSession(
  sessions: Map<string, SessionState>,
  sessionId: string,
  generation: number,
): SessionState {
  let session = sessions.get(sessionId);
  if (!session) {
    session = { sessionId, generation, status: "ready" };
    sessions.set(sessionId, session);
  }
  return session;
}

function applyStoredEvent(
  event: StoredEvent,
  sessions: Map<string, SessionState>,
  runs: Map<string, RunState>,
  outputSequences: Map<string, number>,
): void {
  const payload = isRecord(event.payload) ? event.payload : {};
  const runId = typeof payload.runId === "string" ? payload.runId : undefined;
  switch (event.type) {
    case "SessionCreated": {
      const created: SessionState = {
        sessionId: event.aggregateId,
        generation: event.generation,
        status: "ready",
      };
      applySessionMetadata(created, payload as SessionMetadataOptions);
      sessions.set(event.aggregateId, created);
      break;
    }
    case "SessionUpdated": {
      const session = ensureHydratedSession(sessions, event.aggregateId, event.generation);
      applySessionMetadata(session, payload as SessionMetadataOptions);
      break;
    }
    case "RunnerDetached": {
      const session = ensureHydratedSession(sessions, event.aggregateId, event.generation);
      session.generation = event.generation;
      session.status = "disconnected";
      break;
    }
    case "RunnerAttached": {
      const session = ensureHydratedSession(sessions, event.aggregateId, event.generation);
      session.generation = event.generation;
      session.status = "ready";
      break;
    }
    case "RunQueued": {
      const session = ensureHydratedSession(sessions, event.aggregateId, event.generation);
      const queuedRunId = runId ?? event.eventId.replace(/:queued$/, "");
      const lifecycle = new RunLifecycle();
      lifecycle.status = "queued";
      runs.set(queuedRunId, {
        runId: queuedRunId,
        sessionId: event.aggregateId,
        lifecycle,
        idempotencyKey: "",
        prompt: "",
        requestFingerprint: "",
      });
      session.currentRunId = queuedRunId;
      break;
    }
    case "RunLeased": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) {
        run.lifecycle.status = "leased";
        run.lifecycle.leaseId = typeof payload.leaseId === "string" ? payload.leaseId : undefined;
        run.lifecycle.leaseExpiresAt = Number.MAX_SAFE_INTEGER;
      }
      break;
    }
    case "RunStarted": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) run.lifecycle.status = "running";
      break;
    }
    case "ApprovalRequested": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) run.lifecycle.status = "awaiting_approval";
      break;
    }
    case "ApprovalResponded": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) run.lifecycle.status = payload.approved === true ? "running" : "cancelled";
      break;
    }
    case "OutputChunk": {
      if (runId) {
        outputSequences.set(runId, (outputSequences.get(runId) ?? 0) + 1);
      }
      break;
    }
    case "RunCompleted": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) {
        run.lifecycle.status = "completed";
        if (isProviderUsage(payload.usage)) {
          run.usage = { ...payload.usage };
        }
      }
      if (typeof payload.providerSessionId === "string" && payload.providerSessionId) {
        const session = sessions.get(event.aggregateId);
        if (session) session.providerSessionId = payload.providerSessionId;
      }
      break;
    }
    case "RunFailed": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) run.lifecycle.status = "failed";
      break;
    }
    case "RunCancelled": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) run.lifecycle.status = "cancelled";
      break;
    }
    case "RunUnknown": {
      const run = runId ? runs.get(runId) : undefined;
      if (run) {
        run.lifecycle.status = "unknown";
        if (payload.reason === "runner_disconnected") {
          run.lifecycle.leaseId = undefined;
          run.lifecycle.leaseExpiresAt = undefined;
        }
      }
      break;
    }
  }
}
