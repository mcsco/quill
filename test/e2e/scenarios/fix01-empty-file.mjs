// Item 1: an existing zero-byte file at the profile URL is filled, guarded by its ETag.
import { OK } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  for (const [slug, passphrase] of [["plain", undefined], ["encrypted", "fixture passphrase 123"]]) {
    const path = `/dav/empty-${slug}.json`;
    const etag = t.server.put(path, "");
    t.equal(t.server.get(path), "", `${slug}: fixture file exists and is empty`);
    const folder = await a.addFolder(`Empty ${slug}`);
    await a.addBookmark(folder, `One ${slug}`, `https://${slug}.example/`);
    await a.saveProfile({ name: `Empty ${slug}`, url: t.server.origin + path, folder, interval: 1440, passphrase });
    t.equal(await a.sync(), OK, `${slug}: first sync reports success`);
    const [get, put, ...rest] = t.server.requests.filter(item => item.path === path);
    t.equal([get.method, get.status, put.method, put.status, rest.length], ["GET", 200, "PUT", 204, 0], `${slug}: one read, one write`);
    t.equal([put.headers["if-match"], put.headers["if-none-match"]], [etag, undefined], `${slug}: write used If-Match with the empty file's ETag`);
    const document = JSON.parse(t.server.get(path));
    if (passphrase) t.equal([document.format, document.revision], ["quill-aes-gcm", 1], "encrypted: file is encrypted, revision 1");
    else t.equal(document.bookmarks, [{ title: "One plain", url: "https://plain.example/" }], "plain: bookmark reached the file");
    await t.shot(await a.settings(), `${slug}-sync-complete`);
  }
}
