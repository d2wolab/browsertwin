/**
 * `@wwt/protocol/testing` — fakes for developing against the frozen interfaces
 * without Chrome: FakeChrome (CDP record/replay), FakeMux (I4), FakeSdkHost
 * (I3 + I5, native contract), FakeExtensionBridge (I7), FakeAgentInputLog (I4).
 *
 * @module
 */
export * from "./fake-chrome.js";
export * from "./fake-mux.js";
export * from "./fake-sdk-host.js";
