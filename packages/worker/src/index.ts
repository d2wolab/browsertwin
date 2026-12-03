/**
 * @wwt/worker — script process side: SdkProxy, worker main, Page compatibility layer.
 * @module
 */

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/worker";

export * from "./sdk-proxy.js";
export * from "./builtins.js";
export * from "./worker-main.js";
export * from "./augment/index.js";
export * from "./diagnostics.js";
export * from "./control-notice.js";
export * from "./channel.js";
