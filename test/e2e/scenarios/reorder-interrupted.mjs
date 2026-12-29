// The server moves a bookmark behind the others while the browser folder holds an excluded second copy of it. The
// synced copy must stay ahead of the extra copy, also when the sync stops after any browser move.
import { OK, mutations, nextcloudProfile } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  for (const cut of [0, 1, 2]) {
    const what = cut ? `stopped after move ${cut}` : "uninterrupted";
    const slug = cut ? `cut${cut}` : "uninterrupted";
    const url = name => `https://${name}${cut}.example/`;
    const remote = cloud.addFolder("-1", `Order ${cut}`);
    const folder = await a.addFolder(`Order ${cut}`);
    const id = {};
    for (const [title, name] of [["Original", "original"], ["B", "b"], ["Copy", "original"], ["C", "c"]]) {
      id[title] = await a.addBookmark(folder, title, url(name));
    }
    const titles = async () => (await a.children(folder)).map(node => node.title);
    const firstCopy = async () => (await a.children(folder)).find(node => node.url === url("original")).id;
    const server = () => cloud.dump(remote).map(node => node.title);
    await a.saveProfile(nextcloudProfile(t, `Order ${cut}`, folder, remote));
    t.equal(await a.sync(), OK, `${what}: first sync`);
    t.equal(server(), ["Original", "B", "C"], `${what}: the server holds one copy`);
    if (!cut) await t.bookmarksShot(a, folder, "before");
    const { children } = cloud.folders.get(remote);
    children.push(children.shift());
    t.equal(server(), ["B", "C", "Original"], `${what}: the server order changed`);

    if (cut) {
      t.ok(await a.syncInterrupted("move", cut), `${what}: the sync was interrupted`);
      const now = await titles();
      t.note(`${what}: browser order ${now.join(", ")}; account lock still held: ${cloud.locked}`);
      await t.bookmarksShot(a, folder, `${slug}-interrupted`);
      t.equal(await firstCopy(), id.Original, `${what}: the first copy is still the original bookmark`);
      t.ok(now.join() !== "Original,B,Copy,C", `${what}: the browser order had really changed`);
      // A stopped worker cannot release the lock. On a real server it has to expire; the fixture's does not.
      cloud.locked = false;
    }
    t.equal(await a.sync(), OK, cut ? `${what}: the retry completes` : `${what}: sync completes`);
    t.equal(await firstCopy(), id.Original, `${what}: afterwards the first copy is the original bookmark`);
    t.equal(await titles(), ["B", "C", "Original", "Copy"], `${what}: final browser order`);
    t.equal(server(), ["B", "C", "Original"], `${what}: server order and titles are unchanged`);
    await t.bookmarksShot(a, folder, `${slug}-final`);
    const from = t.server.requests.length;
    t.equal(await a.sync(), OK, `${what}: another sync completes`);
    t.equal(mutations(t, from), [], `${what}: another sync makes no mutating request`);
  }
  await t.shot(await a.settings(), "settings");
}
