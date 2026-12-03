/**
 * Script process used by adapters/fake.mjs: installs `globalThis.btwinRuntime` from a
 * private FakeSdkHost, imports the SDK (if `--sdk <entry>`), then the script.
 * Usage: node fake-script-host.mjs <script.mjs> [--sdk <sdk index.js>]
 */
import { pathToFileURL } from "node:url";

import { FakeSdkHost, createFakeSdkRuntime } from "@wwt/protocol/testing";

const [scriptFile, ...rest] = process.argv.slice(2);
const sdkIndex = rest.indexOf("--sdk");
const sdkPath = sdkIndex >= 0 ? rest[sdkIndex + 1] : undefined;

globalThis.btwinRuntime = createFakeSdkRuntime(new FakeSdkHost(), `script-${process.pid}`, { pid: process.pid });
if (sdkPath) await import(pathToFileURL(sdkPath).href);
await import(pathToFileURL(scriptFile).href);
