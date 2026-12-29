// Item 2, per-device limit: about 1,010 real open tabs.
import { until } from "../driver.mjs";
import { OK, parsed, popupText, visibleText } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const total = 1010;
  const urls = Array.from({ length: total }, (_, n) => `${t.server.origin}/page/T${n}`);
  await a.settings();
  const started = Date.now();
  // Firefox can create tabs unloaded; Brave loads each page.
  for (let from = 0; from < total; from += 50) {
    await a.eval(async (batch, lazy) => {
      const api = globalThis.browser ?? chrome;
      for (const url of batch) await api.tabs.create({ url, active: false, ...(lazy && { discarded: true }) });
    }, urls.slice(from, from + 50), t.browser === "firefox");
  }
  const openUrls = () => a.eval(async prefix => (await (globalThis.browser ?? chrome).tabs.query({}))
    .map(tab => tab.url).filter(url => url?.startsWith(prefix)), `${t.server.origin}/page/`);
  await until(async () => (await openUrls()).length === total, "all tabs to have their URL", 120_000);
  t.note(`${total} tabs opened in ${Math.round((Date.now() - started) / 1000)} s${t.browser === "firefox" ? " (created unloaded)" : ""}`);
  t.equal(new Set(await openUrls()).size, total, `${total} real tabs are open`);
  const folder = await a.addFolder("Thousand");
  await a.addBookmark(folder, "Kept", "https://kept.example/");
  await a.saveProfile({ name: "Thousand", url: `${t.server.origin}/dav/thousand.json`, folder, tabMode: "all", interval: 1440 });
  t.equal(await a.sync(), OK, "sync completes");
  const file = parsed(t, "/dav/thousand.json");
  t.equal(file.devices.map(item => item.tabs.length), [1000], "1,000 tabs were published");
  t.equal(file.bookmarks, await a.bookmarks(folder), "bookmarks were synced");
  const notice = "Sharing 1,000 of 1,010 open tabs. Quill shares up to 1,000 tabs per device and 5,000 per file.";
  t.equal(await visibleText(await a.settings(), "#tab-limit"), notice, "Settings shows 1,000 of 1,010");
  await t.shot(await a.settings(), "settings-notice");
  t.ok((await popupText(t, a, "popup-notice")).includes(notice), "popup shows 1,000 of 1,010");
}
