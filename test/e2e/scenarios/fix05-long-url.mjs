// Item 5: a URL over 8,192 characters stays in the browser and does not block the rest.
import { OK, parsed } from "../lib.mjs";
export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const path = "/dav/long.json";
  const long = "https://long.example/?q=" + "x".repeat(8300);
  const folderA = await a.addFolder("Long URL");
  const normal = [{ title: "Before", url: "https://before.example/" }, { title: "After", url: "https://after.example/" }];
  await a.addBookmark(folderA, normal[0].title, normal[0].url);
  await a.addBookmark(folderA, "Very long", long);
  await a.addBookmark(folderA, normal[1].title, normal[1].url);
  const initial = await a.bookmarks(folderA);
  t.equal(initial[1].url.length, long.length, `the browser stores the ${long.length}-character URL`);
  const profile = { name: "Long URL", url: t.server.origin + path, interval: 1440 };
  await a.saveProfile({ ...profile, folder: folderA });
  t.equal(await a.sync(), OK, "A: sync completes");
  await t.shot(await a.settings(), "A-sync-complete");
  t.equal(parsed(t, path).bookmarks, normal, "server holds only the two normal bookmarks");
  t.ok(!t.server.get(path).includes("long.example"), "the long URL did not reach the server");
  const folderB = await b.addFolder("Long URL on B");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), OK, "B: sync completes");
  t.equal(await b.bookmarks(folderB), normal, "B: received the two normal bookmarks");
  await t.bookmarksShot(b, folderB, "B-bookmarks");
  await b.addBookmark(folderB, "From B", "https://from-b.example/");
  t.equal(await b.sync(), OK, "B: addition synced");
  t.equal(await a.sync(), OK, "A: second sync completes");
  t.equal(await a.bookmarks(folderA), [...initial, { title: "From B", url: "https://from-b.example/" }],
    "A: long bookmark is still in place and B's addition arrived");
  await t.bookmarksShot(a, folderA, "A-bookmarks");
}
