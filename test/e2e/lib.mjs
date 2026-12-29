// Shared by the fix-verification scenarios.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PASSWORD, USER } from "./fixture-server.mjs";

export const parsed = (t, path) => JSON.parse(t.server.get(path));
export const visibleText = (page, selector) => page.eval(css => {
  const node = document.querySelector(css);
  return node && node.getClientRects().length ? node.textContent : "";
}, selector);
/** A valid Quill file holding other devices' tabs: `counts` tabs each. */
export function filled(counts) {
  return JSON.stringify({ format: "quill", version: 1, bookmarks: null, devices: counts.map((count, index) => ({
    id: randomUUID(), name: `Other ${index + 1}`, updated: Date.now() - 60_000,
    tabs: Array.from({ length: count }, (_, tab) => ({ url: `https://other${index}.example/${tab}`, title: `Tab ${tab}` })),
  })) });
}
export async function popupText(t, device, slug) {
  const page = await device.popup();
  const text = await page.eval(() => document.querySelector("#results").innerText);
  await t.shot(page, slug);
  await page.close();
  return text;
}
export const OK = "Sync complete.";
export const REVIEW = "Sync paused because it would remove many bookmarks. Review the deletion in Quill Settings.";
/** Removes the bookmarks, restarts the worker while the deletion review is open, then approves once. */
export async function approveAfterRestart(t, device, ids) {
  for (const id of ids) await device.removeBookmark(id);
  t.equal(await device.sync(), REVIEW, "review requested");
  const review = async () => {
    const data = await device.storage();
    return data[`state:${data.profiles[0].id}`].review;
  };
  const { token } = await review();
  await device.stopWorker();
  const page = await device.settings();
  await page.click("#approve");
  const message = await device.status(OK);
  const pending = await review();
  t.note(`approval result: ${message}; token changed: ${Boolean(pending && pending.token !== token)}`);
  await t.shot(page, "approved-after-worker-restart");
  t.equal(message, OK, "approval after the worker restart works on the first try");
}

export const CLEAN = { text: "", title: "Quill" };
export const ALERT = { text: "!", title: "Quill: sync needs attention" };
/** saveProfile() settings for the emulated Nextcloud account. */
export const nextcloudProfile = (t, name, folder, remoteFolder) => ({ name, backend: "nextcloud", url: t.server.origin,
  username: USER, password: PASSWORD, folder, remoteFolder, interval: 1440 });
/** "METHOD path" of the requests since `from` that change bookmarks (the account lock is not one). */
export const mutations = (t, from) => t.server.requests.slice(from)
  .filter(item => item.method !== "GET" && !item.path.endsWith("/lock")).map(item => `${item.method} ${item.path}`);
/** [method, status, conditional?] of the requests since `from`. */
export const summary = (t, from) => t.server.requests.slice(from).map(({ method, status, headers }) =>
  [method, status, headers["if-none-match"] ? "conditional" : "unconditional"]);
/** Downloads every backup in the Settings picker, newest first, and photographs the picker and each file. */
export async function downloadBackups(t, device) {
  const page = await device.settings();
  const times = await page.eval(() => document.querySelector("#backups").hidden ? []
    : [...document.querySelector("#backup-date").options].map(option => option.value));
  // An open select list is not capturable, so expand it for the picture.
  await page.eval(count => { document.querySelector("#backup-date").size = count; }, Math.max(2, times.length));
  await t.shot(page, "backup-picker-expanded-by-harness");
  await page.eval(() => { document.querySelector("#backup-date").size = 0; });
  const files = [];
  for (const [index, time] of times.entries()) {
    await page.select("#backup-date", time);
    const file = join(t.out, `${t.browser}-${t.name}-backup-${index + 1}.html`);
    await page.download("#backup", file);
    files.push(await readFile(file, "utf8"));
    const view = await device.newPage(pathToFileURL(file).href);
    await t.shot(view, `downloaded-backup-${index + 1}`);
    await view.close();
  }
  return files;
}
