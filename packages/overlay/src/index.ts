/**
 * @wwt/overlay — in-window status overlay (top bar, border, virtual cursor)
 * drawn with the CDP `Overlay` domain on daemon-internal sessions (I7).
 * @module
 */

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/overlay";

export * from "./geometry.js";
export * from "./trail.js";
export * from "./controller.js";
