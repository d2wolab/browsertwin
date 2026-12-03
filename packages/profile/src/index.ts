/**
 * @wwt/profile — Dedicated profile store and non-secret import.
 *
 * - {@link FileProfileStore}: I9 implementation.
 * - Never copies, decrypts or logs cookies, passwords or tokens; sign-in state is judged by presence only.
 *
 * @module
 */

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/profile";

export * from "./errors.js";
export * from "./longpath.js";
export * from "./acl.js";
export * from "./lock.js";
export * from "./signin.js";
export * from "./import.js";
export * from "./notices.js";
export * from "./store.js";
