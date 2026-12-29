// As nested.mjs, but with a published tab and two earlier worker restarts, neither of which may upload.
import { OK, approveAfterRestart, summary } from "../lib.mjs";
export const browsers = ["chromium"];
export default async function (t) {
  const [a] = await t.devices("A");
  await a.newPage(t.server.origin + "/page/Reading");
  const folder = await a.addFolder("Cache");
  const nested = await a.addFolder("Nested", folder);
  const ids = [];
  for (let n = 1; n <= 5; n++) ids.push(await a.addBookmark(nested, `Cached ${n}`, `https://cached${n}.example/`));
  await a.saveProfile({ name: "Cache", url: t.server.origin + "/dav/cache.json", folder, tabMode: "all", interval: 1440, passphrase: "fixture passphrase 123" });
  t.equal(await a.sync(), OK, "first sync");
  t.equal(await a.sync(), OK, "second sync in the same worker");
  for (let n = 1; n <= 2; n++) {
    await a.stopWorker();
    const from = t.server.requests.length;
    t.equal(await a.sync(), OK, `sync after worker restart ${n}`);
    t.equal(summary(t, from), [["GET", 304, "conditional"]], `restart ${n}: one conditional read answered 304, no upload`);
  }
  t.note(`requests: ${JSON.stringify(t.server.requests.map(item => [item.method, item.status]))}`);
  await approveAfterRestart(t, a, ids);
}
