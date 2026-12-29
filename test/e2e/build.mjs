// Builds a private copy: the repo's own scripts/build.mjs runs inside the work directory, so the
// manifest is exactly the shipped one and the repo's dist/ is never touched.
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = dirname(dirname(here));
/** Ignored by git. */
export const outputRoot = join(here, "output");
export const workRoot = resolve(process.env.QUILL_E2E_WORK ?? join(outputRoot, "work"));
// Commit 9b6923e, 2026-12-29: the last version that writes storage version 1.
const BASELINE = process.env.QUILL_E2E_BASELINE ?? "9b6923ee797b1181ac548a3f09cd25ce60622e98";

export async function build(extension, browser) {
  extension = resolve(extension);
  if (!existsSync(join(extension, "options.html"))) throw new Error(`Not an extension source directory: ${extension}`);
  const repo = existsSync(join(dirname(extension), "scripts/build.mjs")) ? dirname(extension) : repoRoot;
  await mkdir(workRoot, { recursive: true });
  const copy = await mkdtemp(join(workRoot, "build-"));
  await cp(extension, join(copy, "extension"), { recursive: true });
  await mkdir(join(copy, "scripts"));
  await cp(join(repo, "scripts/build.mjs"), join(copy, "scripts/build.mjs"));
  await cp(join(repo, "package.json"), join(copy, "package.json"));
  const result = spawnSync(process.execPath, [join(copy, "scripts/build.mjs")], { cwd: copy, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Build failed: ${result.stderr || result.error}`);
  return join(copy, "dist", browser);
}

/** Builds the extension as it was before the storage version 2 change, exported from git. */
export async function buildBaseline(browser) {
  await mkdir(workRoot, { recursive: true });
  const source = await mkdtemp(join(workRoot, "baseline-"));
  try {
    const archive = spawnSync("git", ["-C", repoRoot, "archive", "--format=tar", BASELINE, "extension", "scripts", "package.json"],
      { maxBuffer: 64 * 1024 * 1024 });
    if (archive.status !== 0) {
      throw new Error(`Cannot export baseline ${BASELINE} from git (is it in this clone?): ${archive.error ?? archive.stderr}`);
    }
    const tar = spawnSync("tar", ["-x", "-C", source], { input: archive.stdout });
    if (tar.status !== 0) throw new Error(`Cannot unpack the baseline: ${tar.error ?? tar.stderr}`);
    return await build(join(source, "extension"), browser);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}
