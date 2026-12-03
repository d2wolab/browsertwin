// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadEnvFile as loadNodeEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SRC_DIR, "..");

export function agentWorkspace() {
  if (process.env.BTWIN_AGENT_WORKSPACE) {
    return resolvePath(process.env.BTWIN_AGENT_WORKSPACE);
  }

  // "btwin" is SDK_ENTRY_SKILL_DIR in scripts/layout.mjs (the bundle sits in dist/sdk/).
  const bundledSkill = resolve(SRC_DIR, "agent-skills", "btwin");
  if (existsSync(bundledSkill)) {
    return bundledSkill;
  }

  // Unbundled run from packages/sdk/dist/src: the entry Skill source in packages/sdk/skill.
  return resolve(REPO_ROOT, "..", "skill");
}

/**
 * Root of the per-user state btwin keeps between rounds: Page ledgers
 * and the shared download directory.
 */
export function runtimeStateDir() {
  return resolvePath(
    process.env.BTWIN_STATE_DIR ||
      join(homedir(), ".btwin", "state"),
  );
}

function resolvePath(path) {
  if (path.startsWith("~")) {
    return resolve(
      process.env.HOME || process.env.USERPROFILE || ".",
      path.slice(1),
    );
  }
  return resolve(path);
}

function loadEnvFile(path) {
  if (!existsSync(path)) {
    return;
  }
  loadNodeEnvFile(path);
}

export function loadEnv() {
  loadEnvFile(resolve(REPO_ROOT, ".env"));
  loadEnvFile(resolve(agentWorkspace(), ".env"));
}
