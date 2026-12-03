#!/usr/bin/env node
/**
 * `btwin` executable entry (also run as `wwt-browser`).
 * @module
 */

import { processIo, runCli } from "./main.js";

process.exitCode = await runCli(process.argv.slice(2), processIo());
