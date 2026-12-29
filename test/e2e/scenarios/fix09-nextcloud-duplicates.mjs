// Item 9: duplicate URL in one folder, and one URL under two titles in two subfolders.
import { PASSWORD, USER } from "../fixture-server.mjs";
import { OK } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const folder = await a.addFolder("Duplicates");
  const twice = "https://twice.example/", shared = "https://shared.example/";
  await a.addBookmark(folder, "Copy one", twice);
  await a.addBookmark(folder, "Copy two", twice);
  for (const n of ["one", "two"]) await a.addBookmark(await a.addFolder(`Sub ${n}`, folder), `Title ${n}`, shared);
  await t.bookmarksShot(a, folder, "browser-before");
  await a.saveProfile({ name: "Duplicates", backend: "nextcloud", url: t.server.origin, username: USER, password: PASSWORD,
    folder, remoteFolder: remote, interval: 1440 });
  t.equal(await a.sync(), OK, "sync completes");
  await t.shot(await a.settings(), "sync-complete");
  const sub = n => ({ title: `Sub ${n}`, children: [{ title: "Title one", url: shared }] });
  t.equal(cloud.dump(remote), [{ title: "Copy one", url: twice }, sub("one"), sub("two")],
    "server holds one membership of the duplicate and one title for the shared URL");
  t.equal(cloud.bookmarks.size, 2, "server has two bookmarks in total");
  const local = [{ title: "Copy one", url: twice }, { title: "Copy two", url: twice }, sub("one"), sub("two")];
  t.equal(await a.bookmarks(folder), local, "browser keeps both copies in the folder; the shared URL has one title");
  await t.bookmarksShot(a, folder, "browser-after");
  const from = t.server.requests.length;
  t.equal(await a.sync(), OK, "second sync completes");
  const later = t.server.requests.slice(from);
  t.equal(later.filter(item => item.method !== "GET" && !item.path.endsWith("/lock")).map(item => `${item.method} ${item.path}`), [],
    "second sync makes no mutating request (only the account lock and reads)");
  t.ok(later.length >= 3, "the second sync did talk to the server");
  t.equal(await a.bookmarks(folder), local, "browser is unchanged by the second sync");
  t.equal(cloud.locked, false, "lock is free");
}
