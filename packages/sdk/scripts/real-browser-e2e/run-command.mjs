// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import { spawn } from "node:child_process";

export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(command, args, {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...options.env },
      stdio: options.input ? ["pipe", "pipe", "pipe"] : "inherit",
    });
    const timer =
      options.timeoutMs &&
      setTimeout(() => {
        settled = true;
        child.kill("SIGINT");
        reject(
          new Error(
            `${command} ${args.join(" ")} timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error.code === "ENOENT" && options.btwinSdkPath) {
        reject(
          new Error(
            `btwin CLI not found at ${command}; install btwin or set BTWIN_REAL_E2E_CLI`,
          ),
        );
        return;
      }
      reject(error);
    });
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (
        /unknown option.*sdk-path|unrecognized option.*sdk-path/i.test(
          stdout + stderr,
        )
      ) {
        const error = new Error(
          `btwin nodejs --sdk-path is not supported; cannot verify SDK path ${options.btwinSdkPath || "configured SDK path"}`,
        );
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      if (code === 0) {
        if (
          /btwin's nodejs process exited with code\s+[1-9]\d*/.test(
            stdout + stderr,
          )
        ) {
          const error = new Error(
            `btwin nodejs reported an inner failure while exiting 0`,
          );
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      } else {
        const error = new Error(
          `${command} ${args.join(" ")} exited with code ${code}`,
        );
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      }
    });
    if (options.input) {
      child.stdin.end(options.input);
    }
  });
}
