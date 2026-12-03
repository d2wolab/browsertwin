import test from "node:test";
import assert from "node:assert/strict";
import { buildChromeArgs, CHROME_BASE_FLAGS, CHROME_FORBIDDEN_FLAGS, cdpMethodNotFoundMessage } from "../dist/index.js";

test("chrome: canonical pipe argv", () => {
  assert.deepEqual(buildChromeArgs({ userDataDir: "/p" }), [
    "--user-data-dir=/p",
    "--remote-debugging-pipe",
    "--no-startup-window",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
    "--enable-unsafe-extension-debugging",
  ]);
});

test("chrome: port transport and forbidden flags", () => {
  const args = buildChromeArgs({ userDataDir: "/p", transport: "port", port: 9333 });
  assert.equal(args[1], "--remote-debugging-port=9333");
  assert.throws(() => buildChromeArgs({ userDataDir: "/p", transport: "port" }), RangeError);
  assert.throws(() => buildChromeArgs({ userDataDir: "/p", extra: ["--enable-automation"] }), RangeError);
  for (const f of CHROME_BASE_FLAGS) assert.ok(!CHROME_FORBIDDEN_FLAGS.includes(f));
  assert.equal(cdpMethodNotFoundMessage("btwinAutomation.foo"), "'btwinAutomation.foo' wasn't found");
});
