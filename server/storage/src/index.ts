import { ProtocolError, type Envelope } from "../../../core/protocol/src/index.ts";
import {
  paginateChunks,
  type ChunkPage,
  type EventStoreLike,
  type Snapshot,
  type StoreState,
  type StoredChunk,
  type StoredDeviceRecord,
  type StoredEvent,
  type StoredIdempotencyRecord,
} from "./types.ts";

export { SqliteEventStore } from "./sqlite-store.ts";
export { paginateChunks } from "./types.ts";
export type {
  ChunkPage,
  EventStoreLike,
  Snapshot,
  StoreState,
  StoredChunk,
  StoredDeviceRecord,
  StoredEvent,
  StoredIdempotencyRecord,
} from "./types.ts";

export class EventStore implements EventStoreLike {
  private readonly events: StoredEvent[] = [];
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly eventIds = new Map<string, StoredEvent>();
  private readonly sequences = new Map<string, number>();
  private readonly chunks = new Map<string, StoredChunk[]>();
  private readonly sessionRunOrder = new Map<string, string[]>();
  private readonly idempotencyRecords = new Map<string, StoredIdempotencyRecord>();
  private readonly deviceRecords = new Map<string, StoredDeviceRecord>();

  append(event: Omit<StoredEvent, "sequence" | "createdAt">): StoredEvent {
    const existing = this.eventIds.get(event.eventId);
    if (existing) {
      const same = existing.aggregateId === event.aggregateId && existing.generation === event.generation && existing.type === event.type && JSON.stringify(existing.payload) === JSON.stringify(event.payload);
      if (!same) throw new ProtocolError("IDEMPOTENCY_CONFLICT", "Event id was reused with different content", { eventId: event.eventId });
      return existing;
    }
    const sequence = (this.sequences.get(event.aggregateId) ?? 0) + 1;
    const stored: StoredEvent = {
      ...event,
      sequence,
      createdAt: new Date().toISOString(),
    };
    this.events.push(stored);
    this.eventIds.set(stored.eventId, stored);
    this.sequences.set(stored.aggregateId, sequence);
    return stored;
  }

  appendEnvelope<T>(
    aggregateId: string,
    envelope: Envelope<T>,
    type: string,
  ): StoredEvent {
    return this.append({
      eventId: envelope.requestId,
      aggregateId,
      generation: envelope.generation,
      type,
      payload: envelope.payload,
    });
  }

  readAfter(aggregateId: string, cursor = 0): StoredEvent[] {
    return this.events.filter(
      (event) => event.aggregateId === aggregateId && event.sequence > cursor,
    );
  }

  latestSequence(aggregateId: string): number {
    return this.sequences.get(aggregateId) ?? 0;
  }

  saveSnapshot(snapshot: Omit<Snapshot, "createdAt">): Snapshot {
    const stored = { ...snapshot, createdAt: new Date().toISOString() };
    this.snapshots.set(snapshot.aggregateId, stored);
    return stored;
  }

  getSnapshot(aggregateId: string): Snapshot | undefined {
    return this.snapshots.get(aggregateId);
  }

  exportState(): StoreState {
    return {
      events: this.events.map((event) => ({ ...event })),
      snapshots: [...this.snapshots.values()].map((snapshot) => ({ ...snapshot })),
    };
  }

  importState(state: StoreState): void {
    this.events.splice(0, this.events.length, ...state.events.map((event) => ({ ...event })));
    this.eventIds.clear();
    this.sequences.clear();
    for (const event of this.events) this.eventIds.set(event.eventId, event);
    for (const event of this.events) this.sequences.set(event.aggregateId, Math.max(this.sequences.get(event.aggregateId) ?? 0, event.sequence));
    this.snapshots.clear();
    for (const snapshot of state.snapshots) {
      this.snapshots.set(snapshot.aggregateId, { ...snapshot });
    }
  }

  appendChunk(chunk: Omit<StoredChunk, "createdAt">): StoredChunk {
    const list = this.chunks.get(chunk.runId) ?? [];
    const existing = list.find((item) => item.chunkIndex === chunk.chunkIndex);
    if (existing) {
      if (existing.sessionId !== chunk.sessionId || existing.role !== chunk.role || existing.digest !== chunk.digest) {
        throw new ProtocolError("IDEMPOTENCY_CONFLICT", "Chunk index was reused with different content");
      }
      return { ...existing };
    }
    const stored: StoredChunk = { ...chunk, createdAt: new Date().toISOString() };
    list.push(stored);
    list.sort((left, right) => left.chunkIndex - right.chunkIndex);
    this.chunks.set(chunk.runId, list);
    const runOrder = this.sessionRunOrder.get(chunk.sessionId) ?? [];
    if (!runOrder.includes(chunk.runId)) {
      runOrder.push(chunk.runId);
      this.sessionRunOrder.set(chunk.sessionId, runOrder);
    }
    return { ...stored };
  }

  readChunks(sessionId: string, runId: string, afterChunk = 0, maxBytes = 32 * 1024): ChunkPage {
    const all = (this.chunks.get(runId) ?? []).filter(
      (item) => item.sessionId === sessionId && item.chunkIndex >= afterChunk,
    );
    return paginateChunks(all, afterChunk, maxBytes);
  }

  deleteSessionData(sessionId: string): void {
    for (let index = this.events.length - 1; index >= 0; index -= 1) {
      if (this.events[index]?.aggregateId === sessionId) {
        this.eventIds.delete(this.events[index]!.eventId);
        this.events.splice(index, 1);
      }
    }
    this.sequences.delete(sessionId);
    this.snapshots.delete(sessionId);
    const runOrder = this.sessionRunOrder.get(sessionId) ?? [];
    for (const runId of runOrder) {
      this.chunks.delete(runId);
    }
    this.sessionRunOrder.delete(sessionId);
    for (const [key, record] of this.idempotencyRecords.entries()) {
      if (record.sessionId === sessionId) this.idempotencyRecords.delete(key);
    }
  }

  saveIdempotency(record: Omit<StoredIdempotencyRecord, "createdAt">): void {
    if (!this.idempotencyRecords.has(record.idempotencyKey)) {
      this.idempotencyRecords.set(record.idempotencyKey, { ...record, createdAt: new Date().toISOString() });
    }
  }

  listIdempotency(): StoredIdempotencyRecord[] {
    return [...this.idempotencyRecords.values()].map((record) => ({ ...record }));
  }

  saveDevice(record: StoredDeviceRecord): void {
    this.deviceRecords.set(record.deviceId, {
      ...record,
      scopes: [...record.scopes],
    });
  }

  listDevices(): StoredDeviceRecord[] {
    return [...this.deviceRecords.values()]
      .map((record) => ({ ...record, scopes: [...record.scopes] }))
      .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  }

  compactBodies(options: { keepLatestRunsPerSession: number }): number {
    const keep = Math.max(0, Math.floor(options.keepLatestRunsPerSession));
    let pruned = 0;
    for (const [sessionId, runOrder] of this.sessionRunOrder.entries()) {
      if (runOrder.length <= keep) continue;
      const removeCount = runOrder.length - keep;
      const toRemove = runOrder.splice(0, removeCount);
      for (const runId of toRemove) {
        const list = this.chunks.get(runId);
        if (list) {
          pruned += list.length;
          this.chunks.delete(runId);
        }
      }
      this.sessionRunOrder.set(sessionId, runOrder);
    }
    return pruned;
  }
}
