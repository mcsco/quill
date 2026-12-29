import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));

for (const browser of ["chromium", "firefox"]) {
  const directory = new URL(`dist/${browser}/`, root);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await cp(new URL("extension/", root), directory, { recursive: true });
  const manifest = {
    manifest_version: 3,
    name: "Quill",
    version,
    description: "Sync native bookmarks and open tabs with your own storage.",
    permissions: ["alarms", "bookmarks", "storage", "tabs", "unlimitedStorage"],
    optional_host_permissions: ["https://*/*", "http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"],
    incognito: "not_allowed",
    icons: Object.fromEntries([16, 32, 48, 128].map(size => [size, `icons/${size}.png`])),
    action: { default_title: "Quill", default_popup: "popup.html", default_icon: { 16: "icons/16.png", 32: "icons/32.png" } },
    options_ui: { page: "options.html", open_in_tab: true },
    background: browser === "firefox"
      ? { scripts: ["background.js"], type: "module" }
      : { service_worker: "background.js", type: "module" },
  };
  if (browser === "firefox") {
    manifest.browser_specific_settings = {
      gecko: {
        id: "quill@quill-sync",
        strict_min_version: "140.0",
        data_collection_permissions: {
          required: ["bookmarksInfo", "browsingActivity", "authenticationInfo"],
        },
      },
    };
  } else {
    manifest.minimum_chrome_version = "120";
  }
  await writeFile(new URL("manifest.json", directory), JSON.stringify(manifest, null, 2) + "\n");

  const archive = new URL(`dist/quill-${browser}.zip`, root);
  const result = spawnSync("zip", ["-q", "-FS", "-r", decodeURIComponent(archive.pathname), "."], {
    cwd: directory,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`zip failed for ${browser}`);
  console.log(`Built dist/${browser}/ and dist/quill-${browser}.zip`);
}
