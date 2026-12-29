// A deletion review of a nested folder can be approved after a service worker restart.
import { OK, approveAfterRestart } from "../lib.mjs";
export const browsers = ["chromium"];
export default async function (t) {
  const [a] = await t.devices("A");
  const folder = await a.addFolder("Cache");
  const nested = await a.addFolder("Nested", folder);
  const ids = [];
  for (let n = 1; n <= 5; n++) ids.push(await a.addBookmark(nested, `Cached ${n}`, `https://cached${n}.example/`));
  await a.saveProfile({ name: "Cache", url: t.server.origin + "/dav/cache.json", folder, tabMode: "off", interval: 1440, passphrase: "fixture passphrase 123" });
  t.equal(await a.sync(), OK, "first sync");
  t.equal(await a.sync(), OK, "second sync in the same worker");
  await approveAfterRestart(t, a, ids);
}
