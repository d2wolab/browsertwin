// Derived from an MIT-licensed SDK (see packages/sdk/LICENSE); modified for BrowserTwin.
import {
  chmod,
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { rollup } from "rollup";
import resolve from "@rollup/plugin-node-resolve";
import typescript from "@rollup/plugin-typescript";

import { guidePlatforms, renderGuide } from "./render-guide.mjs";
import { SDK_ENTRY_SKILL_DIR, SDK_GUIDE_DIR } from "./layout.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(root, "dist");
const outDir = join(distDir, "out");
const bundledCliDir = outDir;
const bundledCli = join(bundledCliDir, "index.js");
// The usage guide printed by `btwin skill`, versioned with this SDK.
const guideSource = join(root, "skill-body", "SKILL.md");
const bundledGuideDir = join(outDir, SDK_GUIDE_DIR);
// The entry Skill (installed as agent-skills/btwin). It
// carries the site learnings, which the runtime also reads from this copy.
const entrySkillSourceDir = join(root, "skill");
const bundledEntrySkillDir = join(outDir, "agent-skills", SDK_ENTRY_SKILL_DIR);
const entrySkillEntries = [
  "SKILL.md",
  "references",
  "scripts",
  "agents",
  "assets",
  "learnings",
];
const buildLock = join(root, ".build.lock");

// The pre-commit hooks build once and then run several checks that each start
// with `npm run build`. They set this flag so those checks reuse that output.
if (isTruthy(process.env.BTWIN_REUSE_BUILD)) {
  if (await exists(bundledCli)) {
    console.log(
      `reusing the existing build at ${bundledCli} (BTWIN_REUSE_BUILD)`,
    );
    process.exit(0);
  }
  console.log("BTWIN_REUSE_BUILD is set but no build exists; building");
}

let lock;
try {
  lock = await open(buildLock, "wx");
} catch (error) {
  if (error?.code === "EEXIST") {
    throw new Error("another @wwt/sdk build is already running");
  }
  throw error;
}

try {
  await rm(distDir, { recursive: true, force: true });
  await rm(join(root, "artifacts"), { recursive: true, force: true });
  await rm(join(root, "btwin.js"), { force: true });
  await rm(join(root, "bin"), { recursive: true, force: true });
  await mkdir(bundledCliDir, { recursive: true });

  const common = {
    platform: "node",
    format: "esm",
    target: "node22",
    logLevel: "info",
  };

  await build({
    ...common,
    entryPoints: await tsEntryPoints(["scripts", "src"]),
    outdir: "dist",
    outbase: ".",
    bundle: false,
    sourcemap: false,
    absWorkingDir: root,
  });

  const rollupConfig = {
    input: join(root, "src/index.ts"),
    external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
    plugins: [
      resolve(),
      typescript({
        tsconfig: join(root, "tsconfig.json"),
        compilerOptions: {
          noEmit: false,
          declaration: false,
          removeComments: false,
        },
      }),
    ],
  };
  const bundle = await rollup(rollupConfig);
  await bundle.write({ file: bundledCli, format: "esm", sourcemap: false });
  await bundle.close();

  // `SKILL.md` keeps every platform's passages, for launchers that do not
  // pick a platform guide; `SKILL.<platform>.md` drops the others'.
  await mkdir(bundledGuideDir, { recursive: true });
  const guideMarkdown = await readFile(guideSource, "utf8");
  await writeFile(
    join(bundledGuideDir, "SKILL.md"),
    renderGuide(guideMarkdown, { name: guideSource }),
  );
  for (const platform of guidePlatforms) {
    await writeFile(
      join(bundledGuideDir, `SKILL.${platform}.md`),
      renderGuide(guideMarkdown, { platform, name: guideSource }),
    );
  }
  for (const entry of entrySkillEntries) {
    await cp(
      join(entrySkillSourceDir, entry),
      join(bundledEntrySkillDir, entry),
      { recursive: true },
    );
  }
  await chmod(bundledCli, 0o755);
} finally {
  await lock.close();
  await rm(buildLock, { force: true });
}

async function tsEntryPoints(dirs) {
  const files = [];
  for (const dir of dirs) {
    files.push(...(await collectTsFiles(join(root, dir), dir)));
  }
  return files.sort();
}

async function collectTsFiles(absDir, relativeDir) {
  const entries = await readdir(absDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = `${relativeDir}/${entry.name}`;
    const absPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(absPath, relativePath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(relativePath);
    }
  }
  return files;
}

function isTruthy(value) {
  return value === "1" || value === "true";
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
