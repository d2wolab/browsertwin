/**
 * `@wwt/protocol` — frozen interfaces I1–I11 of BrowserTwin.
 *
 * | ID | Module |
 * |---|---|
 * | I1 | {@link "./ipc.js"} CLI ↔ daemon frames |
 * | I2 | {@link "./worker-rpc.js"} script process ↔ daemon RPC |
 * | I3 | {@link "./sdk-host.js"} SdkHostService, error codes, reason keys |
 * | I4 | {@link "./cdp-mux.js"} CdpMux, AgentInputLog |
 * | I5 | {@link "./space.js"} Space model, ControlEvent |
 * | I6 | {@link "./snapshot.js"} SnapshotEngine |
 * | I7 | {@link "./ui.js"} OverlayController, InputWatcher, ExtensionBridge |
 * | I8 | {@link "./chrome.js"} ChromeHost, launch flags |
 * | I9 | {@link "./profile.js"} ProfileStore |
 * | I10 | {@link "./paths.js"} paths, names, server-name rules |
 * | I11 | {@link "./hostapi.js"} host API for external apps |
 *
 * Fakes for tests live in `@wwt/protocol/testing`.
 *
 * @module
 */
export * from "./snapshot.js";
export * from "./sdk-host.js";
export * from "./space.js";
export * from "./cdp-mux.js";
export * from "./chrome.js";
export * from "./ipc.js";
export * from "./worker-rpc.js";
export * from "./paths.js";
export * from "./ui.js";
export * from "./profile.js";
export * from "./hostapi.js";
export * from "./i18n.js";
export * from "./read-probes.js";
export * from "./settle.js";
export * from "./bar.js";
export * from "./activity.js";
export * from "./spelling.js";
