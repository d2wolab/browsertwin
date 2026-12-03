/**
 * SdkProxy: `globalThis.btwinRuntime` inside a script process.
 * Arguments are validated in-process and synchronously with the shared
 * {@link validateSdkArgs}; every other call is forwarded as an I2 `sdkCall`.
 *
 * @module
 */

import { takeHandOffMessage } from "./handoff-message.js";
import { SDK_METHODS, validateSdkArgs } from "@wwt/protocol";
import type { DaemonToWorker, SdkMethod, WorkerToDaemon } from "@wwt/protocol";

import { handedOffSpaceId, stillActiveSpaceId, userControlGuidance, userStillActiveNotice } from "./control-notice.js";

/** Transport to the daemon (the fork IPC channel, or a test double). */
export interface WorkerChannel {
  /** Sends one message to the daemon. */
  send(message: WorkerToDaemon): void;
}

/** What {@link createSdkProxy} returns. */
export interface SdkProxyHandle {
  /** The object to install as `globalThis.btwinRuntime`. Plain, writable, not frozen. */
  runtime: Record<string, unknown>;
  /** Feeds one daemon message (sdkResult / sdkReject / cdpMessage / cdpSendError). */
  handleMessage(message: DaemonToWorker): boolean;
  /** Rejects every pending call (daemon went away). */
  failPending(message: string, errorCode: string): void;
  /** Currently selected Space id (local state), if any. */
  selectedSpace(): number | undefined;
}

/** Options of {@link createSdkProxy}. */
export interface SdkProxyOptions {
  /**
   * Prints one line of guidance for the agent (the worker writes it to the run's stdout). Called after
   * a successful `handOffTaskSpace` with what to do while the user has control.
   */
  notice?(line: string): void;
}

interface Pending {
  method: SdkMethod;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Methods that are not forwarded as `sdkCall`. */
const LOCAL_METHODS: ReadonlySet<SdkMethod> = new Set(["useTaskSpace", "sendCDPMessage"]);

/**
 * Builds the proxy. All methods are own, enumerable, writable functions (SDK
 * contract). Results are delivered on a later macrotask like the product.
 * @param channel Transport to the daemon.
 */
export function createSdkProxy(channel: WorkerChannel, options: SdkProxyOptions = {}): SdkProxyHandle {
  const runtime: Record<string, unknown> = {};
  const validate = (method: SdkMethod, args: readonly unknown[]): void => validateSdkArgs(method, args);
  const pending = new Map<number, Pending>();
  let nextCallId = 1;
  let selected: number | undefined;

  for (const method of SDK_METHODS) {
    let fn: (...args: unknown[]) => unknown;
    if (method === "useTaskSpace") {
      fn = (...args) => {
        validate(method, args);
        selected = args[0] as number;
        channel.send({ type: "selectSpace", spaceId: selected });
        return selected;
      };
    } else if (method === "sendCDPMessage") {
      fn = (...args) => {
        validate(method, args);
        channel.send({ type: "cdpSend", payload: args[0] as string });
        return undefined;
      };
    } else {
      fn = (...args) => {
        // task.handOff({ message }): the SDK calls handOffTaskSpace() without it.
        if (method === "handOffTaskSpace" && args.length === 0) {
          const m = takeHandOffMessage();
          if (m) args = [m];
        }
        validate(method, args);
        return new Promise((resolve, reject) => {
          const callId = nextCallId++;
          pending.set(callId, { method, resolve, reject });
          channel.send({ type: "sdkCall", callId, method, args });
        });
      };
    }
    Object.defineProperty(runtime, method, { value: fn, enumerable: true, writable: true, configurable: true });
  }
  runtime.onCDPMessage = undefined;
  runtime.onSendCDPMessageError = undefined;

  const deliver = (slot: "onCDPMessage" | "onSendCDPMessageError", ...args: unknown[]): void => {
    setImmediate(() => {
      const callback = runtime[slot];
      if (typeof callback === "function") (callback as (...a: unknown[]) => void)(...args);
    });
  };

  return {
    runtime,
    selectedSpace: () => selected,
    handleMessage(message) {
      switch (message.type) {
        case "sdkResult": {
          const entry = pending.get(message.callId);
          if (!entry) return true;
          pending.delete(message.callId);
          if (entry.method === "handOffTaskSpace") {
            const id = handedOffSpaceId(message.value);
            if (id !== undefined) options.notice?.(userControlGuidance(id));
          }
          if (entry.method === "takeOverTaskSpace" || entry.method === "claimTaskSpace") {
            const still = stillActiveSpaceId(message.value);
            if (still !== false) options.notice?.(userStillActiveNotice(still));
          }
          setImmediate(() => entry.resolve(message.value));
          return true;
        }
        case "sdkReject": {
          const entry = pending.get(message.callId);
          if (!entry) return true;
          pending.delete(message.callId);
          const error = new Error(message.message) as Error & { error_code?: string };
          error.error_code = message.error_code;
          setImmediate(() => entry.reject(error));
          return true;
        }
        case "cdpMessage":
          deliver("onCDPMessage", message.payload);
          return true;
        case "cdpSendError":
          deliver("onSendCDPMessageError", message.message, message.error_code);
          return true;
        default:
          return false;
      }
    },
    failPending(message, errorCode) {
      for (const [id, entry] of pending) {
        pending.delete(id);
        const error = new Error(message) as Error & { error_code?: string };
        error.error_code = errorCode;
        entry.reject(error);
      }
    },
  };
}
