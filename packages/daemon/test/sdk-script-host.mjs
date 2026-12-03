/**
 * Script process for the SDK contract adapter: installs `globalThis.btwinRuntime` backed
 * by the real SdkHost over FakeMux/FakeChrome, imports the SDK (if `--sdk`), then the script.
 * Usage: node sdk-script-host.mjs <script.mjs> [--sdk <sdk index.js>]
 */
import { pathToFileURL } from "node:url";

import { connect, makeHost } from "./sdk-host-helpers.mjs";

const [scriptFile, ...rest] = process.argv.slice(2);
const sdkIndex = rest.indexOf("--sdk");
const sdkPath = sdkIndex >= 0 ? rest[sdkIndex + 1] : undefined;

const { host } = await makeHost();
globalThis.btwinRuntime = connect(host, `script-${process.pid}`);
if (sdkPath) await import(pathToFileURL(sdkPath).href);
await import(pathToFileURL(scriptFile).href);
