// A send-only sync deletes a server bookmark but the answer to its upload is lost. Another device then adds
// bookmarks, and the retry deletes those from the server. Every deleted bookmark must be in a backup.
import { OK, downloadBackups, parsed } from "../lib.mjs";
export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const path = "/dav/send.json";
  const item = name => ({ title: name, url: `https://${name.toLowerCase().replace(" ", "")}.example/` });
  const keep = [1, 2, 3, 4].map(n => item(`Keep ${n}`));
  const old = item("Old 1");
  const added = [1, 2].map(n => item(`New ${n}`));
  const profile = { name: "Send", url: t.server.origin + path, interval: 1440 };
  const folderA = await a.addFolder("Sender");
  for (const { title, url } of keep) await a.addBookmark(folderA, title, url);
  const oldId = await a.addBookmark(folderA, old.title, old.url);
  await a.saveProfile({ ...profile, folder: folderA, direction: "push" });
  t.equal(await a.sync(), OK, "A: five bookmarks sent");
  const folderB = await b.addFolder("Editor");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), OK, "B: received them");

  await a.removeBookmark(oldId);
  t.server.after = (req, url, result) => req.method === "PUT" ? { status: 500, body: "lost" } : result;
  t.equal(await a.sync(), "WebDAV returned HTTP 500.", "A: the upload is stored but answered with HTTP 500");
  await t.shot(await a.settings(), "A-uncertain-upload");
  t.server.after = undefined;
  t.equal(parsed(t, path).bookmarks, keep, "the server did store the deletion");

  t.equal(await b.sync(), OK, "B: receives the deletion");
  for (const { title, url } of added) await b.addBookmark(folderB, title, url);
  t.equal(await b.sync(), OK, "B: sends two new bookmarks");
  t.equal(parsed(t, path).bookmarks, [...keep, ...added], "the server holds B's additions");
  await t.bookmarksShot(b, folderB, "B-additions");

  t.equal(await a.sync(), OK, "A: the retry completes");
  t.equal(parsed(t, path).bookmarks, keep, "the retry removed B's additions from the server");
  const files = await downloadBackups(t, a);
  const has = (html, { title, url }) => html.includes(`<A HREF="${url}">${title}</A>`);
  t.equal([old, ...added].filter(node => !files.some(html => has(html, node))).map(node => node.title), [],
    "every bookmark removed from the server is in some downloaded backup");
  t.equal(files.length, 2, "the picker lists two backups");
}
