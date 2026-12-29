// (i)-(iii): an encrypted WebDAV file shared by two devices; edits and deletions propagate.
const PASSPHRASE = "fixture passphrase 123";

export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const url = `${t.server.origin}/dav/quill.json`;
  const profile = { name: "Encrypted WebDAV", backend: "webdav", url, passphrase: PASSPHRASE, interval: 1440 };

  const folderA = await a.addFolder("Quill E2E");
  await a.addBookmark(folderA, "Alpha", "https://alpha.example/");
  const beta = await a.addBookmark(folderA, "Beta", "https://beta.example/");
  const gamma = await a.addBookmark(folderA, "Gamma", "https://gamma.example/");
  const nested = await a.addFolder("Nested", folderA);
  await a.addBookmark(nested, "Delta", "https://delta.example/path?q=1");
  await a.addBookmark(nested, "Epsilon", "https://epsilon.example/");
  const initial = await a.bookmarks(folderA);

  await a.saveProfile({ ...profile, folder: folderA });
  await t.shot(await a.settings(), "A-profile-saved");
  t.equal((await a.permissions()).origins, ["http://127.0.0.1/*"], "A: saving activated only the fixture origin");
  t.equal(await a.sync(), "Sync complete.", "A: first sync reports success");
  await t.shot(await a.settings(), "A-first-sync-complete");
  const stored = t.server.get("/dav/quill.json");
  t.equal(JSON.parse(stored).format, "quill-aes-gcm", "server file uses the encrypted format");
  t.ok(!/example|Alpha|Nested/.test(stored), "server file contains no readable bookmark data");
  t.equal(t.server.requests.find(item => item.method === "PUT").headers["if-none-match"], "*",
    "first write was create-only (If-None-Match: *)");
  await t.bookmarksShot(a, folderA, "A-bookmarks");

  const folderB = await b.addFolder("Quill E2E on B");
  t.equal(await b.bookmarks(folderB), [], "B: folder starts empty");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), "Sync complete.", "B: first sync reports success");
  await t.shot(await b.settings(), "B-first-sync-complete");
  t.equal(await b.bookmarks(folderB), initial, "B: received A's bookmarks, nested folder and order");
  await t.bookmarksShot(b, folderB, "B-received-bookmarks");

  await a.updateBookmark(beta, { title: "Beta (edited on A)" });
  await a.removeBookmark(gamma);
  t.equal(await a.sync(), "Sync complete.", "A: sync after edit and deletion reports success");
  t.ok(t.server.requests.filter(item => item.method === "PUT").at(-1).headers["if-match"], "update used If-Match");
  t.equal(await b.sync(), "Sync complete.", "B: sync reports success");
  const expected = initial.filter(item => item.title !== "Gamma")
    .map(item => item.title === "Beta" ? { ...item, title: "Beta (edited on A)" } : item);
  t.equal(await b.bookmarks(folderB), expected, "B: edit and deletion arrived, nothing else changed");
  await t.bookmarksShot(b, folderB, "B-after-edit-and-deletion");

  await b.addBookmark(folderB, "Zeta from B", "https://zeta.example/");
  await b.sync();
  await a.sync();
  t.equal(await a.bookmarks(folderA), [...expected, { title: "Zeta from B", url: "https://zeta.example/" }],
    "A: received B's addition");
  await t.bookmarksShot(a, folderA, "A-received-addition-from-B");
}
