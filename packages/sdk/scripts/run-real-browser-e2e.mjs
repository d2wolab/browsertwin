#!/usr/bin/env node
// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import { runRealBrowserE2e } from "./real-browser-e2e/runner.mjs";

await runRealBrowserE2e();
