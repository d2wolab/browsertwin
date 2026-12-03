// Fake browser process for ChromeHost tests: speaks NUL-delimited CDP JSON on
// fd 3 (in) / fd 4 (out) like `--remote-debugging-pipe`.
// FAKE_BROWSER_MODE: ok (default) | silent (never answers) | exit (exits at once) | crash (exits 7 after FAKE_BROWSER_CRASH_MS) | stubborn (answers Browser.close, keeps running)
// FAKE_BROWSER_ARGS_FILE: where to write argv. FAKE_BROWSER_PRODUCT: Browser.getVersion product (default Chrome/157.0.0.1).
import fs from "node:fs";
import net from "node:net";

const mode = process.env.FAKE_BROWSER_MODE || "ok";
if (process.env.FAKE_BROWSER_ARGS_FILE) fs.writeFileSync(process.env.FAKE_BROWSER_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
if (mode === "exit") process.exit(0);

// Linux and macOS: an fs read stream on a pipe blocks a libuv thread in read(),
// and process.exit() then waits for it until the parent closes the pipe (the
// crash and exit modes never ended). A net.Socket reads the pipe without a
// thread, so every platform uses one.
const open = (fd, readable) => new net.Socket({ fd, readable, writable: !readable });
const input = open(3, true);
const output = open(4, false);
const send = (obj) => output.write(JSON.stringify(obj) + "\0");
let buf = "";
input.on("data", (d) => {
  buf += d.toString("utf8");
  let i;
  while ((i = buf.indexOf("\0")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (mode === "silent") continue;
    if (msg.method === "Browser.getVersion") send({ id: msg.id, result: { protocolVersion: "1.3", product: process.env.FAKE_BROWSER_PRODUCT || "Chrome/157.0.0.1", revision: "@0", userAgent: "fake", jsVersion: "0" } });
    else if (msg.method === "Browser.close") {
      send({ id: msg.id, result: {} });
      // stubborn: answers but keeps running (like Chrome with a loaded extension).
      if (mode !== "stubborn") setTimeout(() => process.exit(0), 20);
    } else if (msg.method === "Test.echo") send({ id: msg.id, result: { echo: msg.params } });
    else send({ id: msg.id, result: {} });
  }
});
input.on("end", () => { if (mode !== "stubborn") process.exit(0); });
if (mode === "crash") setTimeout(() => process.exit(7), Number(process.env.FAKE_BROWSER_CRASH_MS || 300));
setInterval(() => {}, 1 << 30);
