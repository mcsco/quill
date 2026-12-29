// node test/e2e/run.mjs [scenario ...|all] [--browser chromium|firefox] [--ext DIR] [--out DIR]
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { build, buildBaseline, outputRoot, repoRoot } from "./build.mjs";
import { checkInstalled, createDevice } from "./driver.mjs";
import { startServer } from "./fixture-server.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  browser: { type: "string", default: "chromium" },
  ext: { type: "string", default: join(repoRoot, "extension") },
  out: { type: "string", default: join(outputRoot, "evidence") },
} });
if (!["chromium", "firefox"].includes(values.browser)) throw new Error("--browser is chromium or firefox");
const missing = checkInstalled(values.browser);
if (missing.length) {
  console.error(missing.join("\n"));
  process.exit(1);
}
const available = (await readdir(join(import.meta.dirname, "scenarios"))).map(name => name.replace(/\.mjs$/, "")).sort();
const names = !positionals.length || positionals[0] === "all" ? available : positionals;
const out = resolve(values.out);
await mkdir(out, { recursive: true });
const extension = await build(values.ext, values.browser);
// Identifies which source a set of results belongs to.
const digest = createHash("sha256");
for (const name of (await readdir(extension)).filter(name => /\.(js|html|css|json)$/.test(name)).sort()) {
  digest.update(name).update(await readFile(join(extension, name)));
}
const source = { directory: resolve(values.ext), sha256: digest.digest("hex") };
console.log(`Extension ${resolve(values.ext)}\nBuild     ${extension}\nSHA-256   ${source.sha256}`);

const open = new Set();
async function closeAll() {
  await Promise.all([...open].map(async item => { open.delete(item); await item.close(); }));
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => closeAll().finally(() => process.exit(130)));

const results = [];
for (const name of names) {
  const { default: scenario, browsers } = await import(`./scenarios/${name}.mjs`);
  if (browsers && !browsers.includes(values.browser)) {
    console.log(`\n== ${name}: skipped, ${browsers.join("/")} only`);
    continue;
  }
  const result = { scenario: name, browser: values.browser, source, passed: false, checks: [], screenshots: [] };
  results.push(result);
  const devices = [];
  let shots = 0;
  const file = slug => {
    const path = join(out, `${values.browser}-${name}-${String(++shots).padStart(2, "0")}-${slug}.png`);
    result.screenshots.push(path);
    return path;
  };
  console.log(`\n== ${name} (${values.browser})`);
  const builds = [];
  result.notes = [];
  const t = {
    name,
    browser: values.browser,
    out,
    /** Records an observation that is not an assertion. */
    note(text) { result.notes.push(text); console.log(`  note  ${text}`); },
    /** Builds another extension source; returns its directory. */
    async build(source) {
      const directory = await build(source, values.browser);
      builds.push(directory);
      return directory;
    },
    /** Builds the extension from before the storage version 2 change; returns its directory. */
    async buildBaseline() {
      const directory = await buildBaseline(values.browser);
      builds.push(directory);
      return directory;
    },
    extension,
    /** Starts one device whose extension directory belongs to it alone, so it can be replaced. */
    async deviceFrom(label, directory) {
      const own = join(await t.build(values.ext), "../installed");
      await cp(directory, own, { recursive: true });
      const device = createDevice(values.browser, label, own);
      devices.push(device);
      open.add(device);
      await device.launch();
      result.version = device.version;
      return device;
    },
    /** Starts independent browser profiles, one per name. */
    async devices(...labels) {
      for (const label of labels) {
        const device = createDevice(values.browser, label, extension);
        devices.push(device);
        open.add(device);
      }
      await Promise.all(devices.slice(-labels.length).map(device => device.launch()));
      result.version = devices[0].version;
      return devices.slice(-labels.length);
    },
    equal(actual, expected, what) {
      if (!isDeepStrictEqual(actual, expected)) {
        throw new Error(`${what}\n  actual   ${JSON.stringify(actual)}\n  expected ${JSON.stringify(expected)}`);
      }
      result.checks.push(what);
      console.log(`  ok    ${what}`);
    },
    ok(value, what) { t.equal(Boolean(value), true, what); },
    async shot(page, slug) { const path = file(slug); await page.screenshot(path); console.log(`  shot  ${path}`); },
    async bookmarksShot(device, folder, slug) {
      const path = file(slug);
      await device.bookmarksScreenshot(folder, path);
      console.log(`  shot  ${path}`);
    },
  };
  try {
    t.server = await startServer();
    open.add(t.server);
    await scenario(t);
    if (values.browser === "chromium") t.equal(devices.flatMap(device => device.errors), [], "no uncaught errors in extension pages");
    result.passed = true;
    console.log(`PASS ${name} on ${result.version}`);
  } catch (error) {
    result.error = error.stack;
    console.log(`FAIL ${name}: ${error.stack}`);
    for (const device of devices) {
      if (device.settingsPage) await t.shot(device.settingsPage, `FAILED-${device.name}`).catch(() => {});
    }
  }
  await closeAll();
  for (const directory of builds) await rm(resolve(directory, "../.."), { recursive: true, force: true });
  // Failed runs keep their browser profiles in the work directory for inspection.
  if (result.passed) await Promise.all(devices.map(device => rm(device.profile, { recursive: true, force: true })));
}
await rm(resolve(extension, "../.."), { recursive: true, force: true });
await writeFile(join(out, `results-${values.browser}.json`), JSON.stringify(results, null, 2) + "\n");
console.log(`\n${results.filter(item => item.passed).length} of ${results.length} scenarios passed`);
process.exit(results.every(item => item.passed) ? 0 : 1);
