/**
 * Host API errors: a JSON-RPC error with a code from I11 `HOSTAPI_ERROR`.
 * @module
 */

import { HOSTAPI_ERROR } from "@wwt/protocol";

/** Error thrown by host API handlers; becomes a JSON-RPC `error` object. */
export class HostApiError extends Error {
  constructor(
    /** JSON-RPC error code (I11 `HOSTAPI_ERROR`). */
    readonly code: number,
    message: string,
    /** Optional `error.data`. */
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "HostApiError";
  }
}

/** `INVALID_PARAMS` error. */
export function invalidParams(message: string): HostApiError {
  return new HostApiError(HOSTAPI_ERROR.INVALID_PARAMS, message);
}

/** `NOT_AVAILABLE` error. */
export function notAvailable(message: string): HostApiError {
  return new HostApiError(HOSTAPI_ERROR.NOT_AVAILABLE, message);
}

/** `SPACE_NOT_FOUND` error. */
export function spaceNotFound(spaceId: unknown): HostApiError {
  return new HostApiError(HOSTAPI_ERROR.SPACE_NOT_FOUND, `no Space ${String(spaceId)}`);
}

/** `TARGET_NOT_FOUND` error. */
export function targetNotFound(targetId: unknown, spaceId?: unknown): HostApiError {
  const where = spaceId === undefined ? "" : ` in Space ${String(spaceId)}`;
  return new HostApiError(HOSTAPI_ERROR.TARGET_NOT_FOUND, `no tab ${String(targetId)}${where}`);
}

/** `STREAM_NOT_FOUND` error. */
export function streamNotFound(streamId: unknown): HostApiError {
  return new HostApiError(HOSTAPI_ERROR.STREAM_NOT_FOUND, `no stream ${String(streamId)}`);
}

/** Small param readers that throw `INVALID_PARAMS`. */
export const read = {
  object(value: unknown, what = "params"): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw invalidParams(`${what} must be an object`);
    return value as Record<string, unknown>;
  },
  string(p: Record<string, unknown>, key: string, optional = false): string {
    const v = p[key];
    if (v === undefined && optional) return undefined as unknown as string;
    if (typeof v !== "string" || v.length === 0) throw invalidParams(`${key} must be a non-empty string`);
    return v;
  },
  number(p: Record<string, unknown>, key: string, fallback?: number): number {
    const v = p[key];
    if (v === undefined && fallback !== undefined) return fallback;
    if (typeof v !== "number" || !Number.isFinite(v)) throw invalidParams(`${key} must be a finite number`);
    return v;
  },
  int(p: Record<string, unknown>, key: string, fallback?: number): number {
    const v = read.number(p, key, fallback);
    if (!Number.isInteger(v)) throw invalidParams(`${key} must be an integer`);
    return v;
  },
  spaceId(p: Record<string, unknown>): number {
    const v = p.spaceId;
    if (typeof v !== "number" || !Number.isInteger(v)) throw invalidParams("spaceId must be an integer");
    return v;
  },
};
