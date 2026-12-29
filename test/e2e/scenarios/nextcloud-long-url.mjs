// A server bookmark with a URL over 8,192 characters does not block other writes to its folder.
import { OK, mutations, nextcloudProfile } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const long = { title: "Very long", url: `https://long.example/?q=${"x".repeat(8300)}` };
  const first = { title: "First", url: "https://first.example/" };
  const added = { title: "Unrelated", url: "https://unrelated.example/" };
  cloud.addBookmark(first.url, first.title, [remote]);
  cloud.addBookmark(long.url, long.title, [remote]);
  const folder = await a.addFolder("Long server URL");
  await a.saveProfile(nextcloudProfile(t, "Long server URL", folder, remote));
  t.equal(await a.sync(), OK, "first sync completes");
  t.equal(await a.bookmarks(folder), [first], "the browser received only the normal bookmark");
  await a.addBookmark(folder, added.title, added.url);
  const status = await a.sync();
  await t.shot(await a.settings(), "sync-after-unrelated-addition");
  t.equal(status, OK, "adding an unrelated bookmark syncs without an error");
  t.equal(cloud.dump(remote), [first, long, added], "the server has the addition and still has the long bookmark");
  t.equal(await a.bookmarks(folder), [first, added], "the browser keeps its two bookmarks");
  await t.bookmarksShot(a, folder, "browser-bookmarks");
  const from = t.server.requests.length;
  t.equal(await a.sync(), OK, "another sync completes");
  t.equal(mutations(t, from), [], "another sync makes no mutating request");
}
