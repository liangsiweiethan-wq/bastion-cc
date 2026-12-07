import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  ControlPlane,
  isApprovalMode,
  isReasoningEffort,
  type SessionMetadataOptions,
} from "../../control/src/index.ts";
import { ProtocolError } from "../../../core/protocol/src/index.ts";
import type { DeviceRegistry } from "../../auth/src/index.ts";
import type { ProviderAdapter } from "../../adapters/src/index.ts";

export interface HttpControlServerOptions {
  plane?: ControlPlane;
  /** Defaults to 127.0.0.1. Public binding requires an auth token. */
  host?: string;
  port?: number;
  authToken?: string | undefined;
  totpSecret?: string | undefined;
  deviceRegistry?: DeviceRegistry | undefined;
  provider?: ProviderAdapter | undefined;
  maxBodyBytes?: number;
  version?: string | undefined;
}

export interface HttpControlServer {
  readonly server: Server;
  start(): Promise<void>;
  close(): Promise<void>;
  address(): { host: string; port: number } | undefined;
}

export interface ActiveExecutionHandle {
  sessionId: string;
  abort: () => void;
}

export interface ControlRequestOptions {
  plane: ControlPlane;
  authToken?: string | undefined;
  totpSecret?: string | undefined;
  deviceRegistry?: DeviceRegistry | undefined;
  provider?: ProviderAdapter | undefined;
  activeExecutions?: Map<string, ActiveExecutionHandle> | undefined;
  sseCleanups?: Set<() => void> | undefined;
  maxBodyBytes: number;
  version: string;
}

export function formatEventMetadata(event: {
  eventId: string;
  aggregateId: string;
  sequence: number;
  generation: number;
  type: string;
  createdAt: string;
}) {
  return {
    eventId: event.eventId,
    aggregateId: event.aggregateId,
    sequence: event.sequence,
    generation: event.generation,
    type: event.type,
    createdAt: event.createdAt,
  };
}

export function publicProtocolMessage(code: string, fallback: string): string {
  return {
    INVALID_ENVELOPE: "Request is invalid",
    STALE_GENERATION: "Request belongs to an expired connection",
    IDEMPOTENCY_CONFLICT: "Idempotency key conflicts with an earlier request",
    CAPABILITY_DENIED: "Capability denied",
    INVALID_STATE: "Operation is not valid in the current state",
    NOT_FOUND: "Resource not found",
    UNSUPPORTED_VERSION: "Protocol version is not supported",
  }[code] ?? (code === "UNKNOWN" ? "Request failed" : fallback);
}

export async function readJson(request: IncomingMessage, maxBytes: number, timeoutMs = 15_000): Promise<Record<string, any>> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const target = request as unknown as { destroy?: (err?: Error) => void };
    target.destroy?.(new ProtocolError("INVALID_ENVELOPE", "Request body timed out"));
  }, timeoutMs);
  timer.unref?.();
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      if (timedOut) throw new ProtocolError("INVALID_ENVELOPE", "Request body timed out");
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) throw new ProtocolError("INVALID_ENVELOPE", "Request body is too large");
      chunks.push(buffer);
    }
    if (timedOut) throw new ProtocolError("INVALID_ENVELOPE", "Request body timed out");
    if (size === 0) return {};
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new SyntaxError("JSON body must be an object");
    return value;
  } finally {
    clearTimeout(timer);
  }
}

export function requiredId(value: unknown, name: string): string {
  return boundedString(value, name, 200);
}

export function optionalBoundedString(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) {
    throw new Error(`${name} must be a string of at most ${max} characters`);
  }
  return value;
}

export function parseEnum<T extends string>(value: unknown, name: string, guard: (candidate: unknown) => candidate is T): T {
  if (!guard(value)) throw new Error(`${name} has invalid value`);
  return value;
}

export function parseSessionMetadata(body: Record<string, unknown>): SessionMetadataOptions {
  const metadata: SessionMetadataOptions = {};
  const title = optionalBoundedString(body.title, "title", 200);
  if (title !== undefined) metadata.title = title;
  const project = optionalBoundedString(body.project, "project", 200);
  if (project !== undefined) metadata.project = project;
  if (body.approvalMode !== undefined) {
    metadata.approvalMode = parseEnum(body.approvalMode, "approvalMode", isApprovalMode);
  }
  if (body.reasoningEffort !== undefined) {
    metadata.reasoningEffort = parseEnum(body.reasoningEffort, "reasoningEffort", isReasoningEffort);
  }
  const accountProfile = optionalBoundedString(body.accountProfile, "accountProfile", 100);
  if (accountProfile !== undefined) {
    if (accountProfile !== "" && !/^[A-Za-z0-9._-]+$/.test(accountProfile)) {
      throw new Error("accountProfile contains invalid characters");
    }
    metadata.accountProfile = accountProfile;
  }
  return metadata;
}

export function boundedString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

export function nonNegativeInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) throw new Error(`${name} must be a non-negative integer`);
  return value as number;
}

export function positiveInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw new Error(`${name} must be a positive integer`);
  return value as number;
}

export function parseCursor(value: string | null): number {
  if (value === null || value === "") return 0;
  const cursor = Number(value);
  return nonNegativeInteger(cursor, "cursor");
}

export function runMetadata(run: {
  runId: string;
  sessionId: string;
  lifecycle: { status: string; leaseId: string | undefined; leaseExpiresAt: number | undefined };
}): Record<string, unknown> {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    status: run.lifecycle.status,
    leaseId: run.lifecycle.leaseId,
    leaseExpiresAt: run.lifecycle.leaseExpiresAt,
  };
}

export function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.end(payload);
}

export function writeControlError(response: ServerResponse, error: unknown, segments: readonly string[]): void {
  if (
    error instanceof ProtocolError
    && error.code === "CAPABILITY_DENIED"
    && segments[1] === "devices"
    && segments[2] === "redeem-pair"
  ) {
    writeJson(response, 429, {
      ok: false,
      error: { code: "RATE_LIMITED", message: "Too many failed pairing attempts" },
    });
    return;
  }
  const status = error instanceof ProtocolError && error.code === "NOT_FOUND" ? 404
    : error instanceof ProtocolError && error.code === "INVALID_STATE" ? 409
    : error instanceof ProtocolError && error.code === "STALE_GENERATION" ? 409
    : error instanceof SyntaxError ? 400
    : 400;
  const safe = error instanceof ProtocolError
    ? { code: error.code, message: publicProtocolMessage(error.code, error.message) }
    : { code: "INVALID_REQUEST", message: "Request failed" };
  writeJson(response, status, { ok: false, error: safe });
}
