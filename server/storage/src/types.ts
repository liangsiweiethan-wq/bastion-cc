import type { Envelope } from "../../../core/protocol/src/index.ts";

export interface StoredChunk {
  runId: string;
  sessionId: string;
  chunkIndex: number;
  role: "prompt" | "output";
  text: string;
  bytes: number;
  digest: string;
  createdAt: string;
}

export interface ChunkPage {
  chunks: StoredChunk[];
  nextCursor: number;
  hasMore: boolean;
}

export interface StoredEvent {
  eventId: string;
  aggregateId: string;
  sequence: number;
  generation: number;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface Snapshot {
  aggregateId: string;
  sequence: number;
  generation: number;
  state: unknown;
  createdAt: string;
}

export interface StoreState {
  events: StoredEvent[];
  snapshots: Snapshot[];
}

export interface StoredDeviceRecord {
  deviceId: string;
  label: string;
  scopes: readonly string[];
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
  credentialHashHex: string;
}

export interface StoredIdempotencyRecord {
  idempotencyKey: string;
  sessionId: string;
  runId: string;
  requestFingerprint: string;
  createdAt: string;
}

export interface EventStoreLike {
  append(event: Omit<StoredEvent, "sequence" | "createdAt">): StoredEvent;
  appendEnvelope<T>(aggregateId: string, envelope: Envelope<T>, type: string): StoredEvent;
  readAfter(aggregateId: string, cursor?: number): StoredEvent[];
  latestSequence(aggregateId: string): number;
  saveSnapshot(snapshot: Omit<Snapshot, "createdAt">): Snapshot;
  getSnapshot(aggregateId: string): Snapshot | undefined;
  exportState(): StoreState;
  importState(state: StoreState): void;
  appendChunk(chunk: Omit<StoredChunk, "createdAt">): StoredChunk;
  readChunks(sessionId: string, runId: string, afterChunk?: number, maxBytes?: number): ChunkPage;
  deleteSessionData(sessionId: string): void;
  compactBodies(options: { keepLatestRunsPerSession: number }): number;
  saveIdempotency?(record: Omit<StoredIdempotencyRecord, "createdAt">): void;
  listIdempotency?(): StoredIdempotencyRecord[];
  saveDevice?(record: StoredDeviceRecord): void;
  listDevices?(): StoredDeviceRecord[];
}

export function paginateChunks(all: StoredChunk[], cursor: number, maxBytes: number): ChunkPage {
  const limit = Math.max(1, maxBytes);
  const chunks: StoredChunk[] = [];
  let totalBytes = 0;
  for (const chunk of all) {
    if (chunks.length > 0 && totalBytes + chunk.bytes > limit) {
      return {
        chunks,
        nextCursor: chunks[chunks.length - 1]!.chunkIndex + 1,
        hasMore: true,
      };
    }
    chunks.push(chunk);
    totalBytes += chunk.bytes;
  }
  const last = chunks[chunks.length - 1];
  return {
    chunks,
    nextCursor: last ? last.chunkIndex + 1 : cursor,
    hasMore: false,
  };
}
