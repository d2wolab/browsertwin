/**
 * Ring-buffer {@link AgentInputLog} (I4). Written by the humanizer, read by the
 * InputWatcher to tell agent input from user input.
 *
 * @module
 */

import type { AgentInputLog, AgentInputRecord } from "@wwt/protocol";

/** Options of {@link RingAgentInputLog}. */
export interface RingAgentInputLogOptions {
  /** Records kept per target (default 4,096). */
  perTarget?: number;
  /** Records older than this (ms, by `sentAt`) are dropped on append (default 10 min). */
  maxAgeMs?: number;
}

/**
 * Per-target ring buffers. `query` is O(log n + k) on a target's buffer
 * because records are appended in `sentAt` order per target.
 */
export class RingAgentInputLog implements AgentInputLog {
  private readonly byTarget = new Map<string, AgentInputRecord[]>();
  private readonly perTarget: number;
  private readonly maxAgeMs: number;

  constructor(options: RingAgentInputLogOptions = {}) {
    this.perTarget = options.perTarget ?? 4096;
    this.maxAgeMs = options.maxAgeMs ?? 10 * 60_000;
  }

  append(record: AgentInputRecord): AgentInputRecord {
    let list = this.byTarget.get(record.targetId);
    if (!list) {
      list = [];
      this.byTarget.set(record.targetId, list);
    }
    list.push(record);
    // sentAt is monotonic per target in practice; keep order if a caller passes an older one.
    for (let i = list.length - 1; i > 0 && list[i - 1].sentAt > list[i].sentAt; i--) {
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
    }
    const cutoff = record.sentAt - this.maxAgeMs;
    let drop = Math.max(0, list.length - this.perTarget);
    while (drop < list.length && list[drop].sentAt < cutoff) drop++;
    if (drop > 0) list.splice(0, drop);
    return record;
  }

  ack(record: AgentInputRecord, ackAt: number): void {
    record.ackAt = ackAt;
  }

  query(targetId: string, sinceMs: number): AgentInputRecord[] {
    const list = this.byTarget.get(targetId);
    if (!list || list.length === 0) return [];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid].sentAt < sinceMs) lo = mid + 1;
      else hi = mid;
    }
    return list.slice(lo);
  }

  /** Drops a closed target's records. */
  forget(targetId: string): void {
    this.byTarget.delete(targetId);
  }
}
