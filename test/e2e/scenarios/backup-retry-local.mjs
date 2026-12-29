// A receive-only sync is interrupted between two browser deletions, the user adds bookmarks, and the retry deletes
// those too. Every bookmark that was deleted must be in a backup.
import { OK, downloadBackups } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const path = "/dav/mirror.json";
  const item = name => ({ title: name, url: `https://${name.toLowerCase().replace(" ", "")}.example/` });
  const keep = [1, 2, 3, 4].map(n => item(`Keep ${n}`));
  const old = [1, 2].map(n => item(`Old ${n}`));
  const added = [1, 2, 3].map(n => item(`New ${n}`));
  t.server.put(path, JSON.stringify({ format: "quill", version: 1, bookmarks: keep, devices: [] }));
  const folder = await a.addFolder("Mirror");
  for (const { title, url } of [...keep, ...old]) await a.addBookmark(folder, title, url);
  await a.saveProfile({ name: "Mirror", url: t.server.origin + path, folder, direction: "pull", interval: 1440 });

  t.ok(await a.syncInterrupted("remove", 1), "the sync was interrupted after one browser deletion");
  const left = await a.bookmarks(folder);
  t.equal(left.length, 5, "one of the two old bookmarks is gone, the other is still there");
  await t.bookmarksShot(a, folder, "interrupted-one-of-two-deleted");
  for (const { title, url } of added) await a.addBookmark(folder, title, url);
  await t.bookmarksShot(a, folder, "user-added-three");
  const before = await a.bookmarks(folder);

  t.equal(await a.sync(), OK, "the retry completes");
  t.equal(await a.bookmarks(folder), keep, "the retry removed the remaining old bookmark and the three new ones");
  await t.bookmarksShot(a, folder, "after-retry");
  const files = await downloadBackups(t, a);
  const has = (html, { title, url }) => html.includes(`<A HREF="${url}">${title}</A>`);
  t.equal([...old, ...added].filter(node => !files.some(html => has(html, node))).map(node => node.title), [],
    "every deleted bookmark is in some downloaded backup");
  t.equal(files.length, 2, "the picker lists two backups");
  t.equal(before.filter(node => !has(files[0], node)), [], "the newest backup holds everything the folder had before the retry");
  t.equal(old.filter(node => !has(files[1], node)), [], "the first backup is preserved with both old bookmarks");
}
