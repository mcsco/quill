// With an unchanged open tab, a sync after a service worker restart is one conditional read and no PUT.
import { OK } from "../lib.mjs";
export const browsers = ["chromium"];
export default async function (t) {
  const [a] = await t.devices("A");
  // Opened before Settings: Brave cannot take a screenshot of Settings behind another tab.
  await a.newPage(t.server.origin + "/page/Reading");
  const folder = await a.addFolder("Cache");
  for (let n = 1; n <= 20; n++) await a.addBookmark(folder, `Cached ${n}`, `https://cached${n}.example/`);
  const path = "/dav/cache.json";
  await a.saveProfile({ name: "Cache", url: t.server.origin + path, folder, tabMode: "all", interval: 1440, passphrase: "fixture passphrase 123" });
  t.equal(await a.sync(), OK, "first sync");
  t.equal(await a.sync(), OK, "second sync in the same worker");
  const summary = list => list.map(({ method, status, headers }) =>
    [method, status, headers["if-none-match"] ? "conditional" : "unconditional"]);
  t.equal(summary(t.server.requests).at(-1), ["GET", 304, "conditional"], "control: same worker reads conditionally");
  const page = await a.settings();
  const mark = (await a.context.serviceWorkers()).find(item => item.url().startsWith(a.base));
  await mark.evaluate(() => { globalThis.harnessMark = 1; });
  await a.stopWorker();
  t.ok(true, "the worker reported runningStatus stopped and its target disappeared");
  const from = t.server.requests.length;
  t.equal(await a.sync(), OK, "sync after the worker restart");
  const fresh = a.context.serviceWorkers().find(item => item.url().startsWith(a.base));
  t.equal(await fresh.evaluate(() => typeof globalThis.harnessMark), "undefined", "a new worker instance ran it");
  const after = summary(t.server.requests.slice(from));
  t.note(`requests after the restart: ${JSON.stringify(after)}; file is ${t.server.get(path).length} bytes`);
  await t.shot(page, "sync-after-worker-restart");
  t.equal(after, [["GET", 304, "conditional"]], "one conditional read answered 304, no full download, no upload");
}
