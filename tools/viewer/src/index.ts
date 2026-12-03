/**
 * @wwt/viewer — minimal host API viewer for tests and manual checks.
 * Run `node tools/viewer/dist/cli.js`.
 * @module
 */

/** Package name, for diagnostics. */
export const PACKAGE_NAME = "@wwt/viewer";

export * from "./server.js";
export { PAGE_HTML } from "./page.js";
