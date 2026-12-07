import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isApprovalMode, isReasoningEffort } from "../../control/src/index.ts";
import { ProtocolError, PROTOCOL_MAJOR, PROTOCOL_MINOR } from "../../../core/protocol/src/index.ts";
import { ExecutionService } from "../../execution/src/index.ts";
import {
  boundedString,
  nonNegativeInteger,
  parseEnum,
  positiveInteger,
  readJson,
  requiredId,
  runMetadata,
  writeJson,
  type ControlRequestOptions,
} from "./validation.ts";

export const RUNNER_ACTIONS = new Set(["start-running", "heartbeat", "output", "request-approval", "complete"]);

export async function handleRunStart(
  sessionId: string,
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlRequestOptions,
): Promise<void> {
  const body = await readJson(request, options.maxBodyBytes);
  const prompt = boundedString(body.prompt, "prompt", 32 * 1024);
  const requestId = boundedString(body.requestId, "requestId", 200);
  const idempotencyKey = boundedString(body.idempotencyKey, "idempotencyKey", 200);
  const generation = nonNegativeInteger(body.generation, "generation");
  const shouldExecute = body.execute === true;
  const runAsync = body.async === true;
  const requestedApprovalMode = body.approvalMode === undefined
    ? undefined
    : parseEnum(body.approvalMode, "approvalMode", isApprovalMode);
  const requestedReasoningEffort = body.reasoningEffort === undefined
    ? undefined
    : parseEnum(body.reasoningEffort, "reasoningEffort", isReasoningEffort);
  if (shouldExecute && (!options.provider || options.provider.name === "unconfigured")) {
    throw new ProtocolError("UNKNOWN", "No provider adapter is configured");
  }
  const sessionRecord = options.plane.getSession(sessionId);
  const run = options.plane.startRun({
    protocolMajor: PROTOCOL_MAJOR,
    protocolMinor: PROTOCOL_MINOR,
    messageType: "run.start",
    requestId,
    sessionId,
    ...(body.runId === undefined ? {} : { runId: boundedString(body.runId, "runId", 200) }),
    generation,
    idempotencyKey,
    payload: { prompt },
  }, prompt);
  if (shouldExecute && options.provider && run.lifecycle.status === "queued") {
    const leaseId = `lease-${randomUUID()}`;
    options.plane.leaseRun(sessionId, run.runId, leaseId, 60_000);
    const controller = new AbortController();
    options.activeExecutions?.set(run.runId, {
      sessionId,
      abort: () => controller.abort(),
    });
    const heartbeat = setInterval(() => {
      try {
        options.plane.renewRunLease(sessionId, run.runId, leaseId, 60_000);
      } catch {
        clearInterval(heartbeat);
      }
    }, 20_000);
    heartbeat.unref?.();
    const execution = new ExecutionService(options.plane, options.provider);
    const effectiveMode = requestedApprovalMode ?? sessionRecord.approvalMode;
    const effectiveEffort = requestedReasoningEffort ?? sessionRecord.reasoningEffort;
    const executionPrompt = effectiveMode === "plan-only" ? `[PLAN-ONLY MODE]\n${prompt}` : prompt;
    const runPromise = execution.execute(sessionId, run.runId, leaseId, {
      runId: run.runId,
      prompt: executionPrompt,
      signal: controller.signal,
      ...(effectiveMode !== undefined ? { approvalMode: effectiveMode } : {}),
      ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
    }).finally(() => {
      clearInterval(heartbeat);
      if (options.activeExecutions?.get(run.runId)?.sessionId === sessionId) {
        options.activeExecutions.delete(run.runId);
      }
    });
    if (runAsync) {
      void runPromise.catch(() => {});
      writeJson(response, 202, { ok: true, data: runMetadata(options.plane.getRun(sessionId, run.runId)) });
      return;
    }
    await runPromise;
    writeJson(response, 201, { ok: true, data: runMetadata(options.plane.getRun(sessionId, run.runId)) });
    return;
  }
  writeJson(response, 201, { ok: true, data: runMetadata(run) });
}

export async function handleRunAction(
  sessionId: string,
  action: string,
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlRequestOptions,
): Promise<boolean> {
  if (action === "cancel") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    const cancelled = options.plane.cancelRun(sessionId, runId, leaseId);
    const active = options.activeExecutions?.get(runId);
    if (active && active.sessionId === sessionId) {
      active.abort();
      options.activeExecutions?.delete(runId);
    }
    writeJson(response, 200, { ok: true, data: runMetadata(cancelled) });
    return true;
  }
  if (action === "approve") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    if (typeof body.approved !== "boolean") throw new Error("approved must be a boolean");
    writeJson(response, 200, { ok: true, data: runMetadata(options.plane.respondApproval(sessionId, runId, leaseId, body.approved)) });
    return true;
  }
  if (action === "start-running") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    writeJson(response, 200, { ok: true, data: runMetadata(options.plane.markRunning(sessionId, runId, leaseId)) });
    return true;
  }
  if (action === "heartbeat") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    const ttlMs = body.ttlMs === undefined ? 30_000 : positiveInteger(body.ttlMs, "ttlMs");
    writeJson(response, 200, { ok: true, data: runMetadata(options.plane.renewRunLease(sessionId, runId, leaseId, ttlMs)) });
    return true;
  }
  if (action === "output") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    const text = boundedString(body.text, "text", 32 * 1024);
    options.plane.recordOutputChunk(sessionId, runId, leaseId, text);
    writeJson(response, 200, { ok: true, data: { recorded: true, runId } });
    return true;
  }
  if (action === "request-approval") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    const reason = boundedString(body.reason, "reason", 500);
    writeJson(response, 200, { ok: true, data: runMetadata(options.plane.requestApproval(sessionId, runId, leaseId, reason)) });
    return true;
  }
  if (action === "complete") {
    const body = await readJson(request, options.maxBodyBytes);
    const runId = requiredId(body.runId, "runId");
    const leaseId = requiredId(body.leaseId, "leaseId");
    const status = body.status;
    if (status !== "completed" && status !== "failed" && status !== "unknown") {
      throw new Error("status must be completed, failed, or unknown");
    }
    writeJson(response, 200, { ok: true, data: runMetadata(options.plane.completeRun(sessionId, runId, leaseId, status)) });
    return true;
  }
  return false;
}
