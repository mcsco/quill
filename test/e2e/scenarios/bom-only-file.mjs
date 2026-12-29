// A WebDAV file with only a UTF-8 byte order mark is not empty: Quill must reject it and leave it alone.
import { ALERT, OK, parsed } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const invalid = "WebDAV returned an empty or invalid JSON response. Check the configured URL.";
  const folder = await a.addFolder("BOM");
  await a.addBookmark(folder, "One", "https://one.example/");
  const path = "/dav/bom.json";
  const etag = t.server.put(path, Buffer.from([0xef, 0xbb, 0xbf]));
  await a.saveProfile({ name: "BOM", url: t.server.origin + path, folder, interval: 1440 });
  const status = await a.sync();
  await t.shot(await a.settings(), "bom-rejected");
  t.equal(status, invalid, "the BOM-only file is rejected as invalid JSON");
  t.equal(await a.badge(), ALERT, "the badge shows the error");
  t.equal([[...t.server.files.get(path).body], t.server.files.get(path).etag], [[0xef, 0xbb, 0xbf], etag], "the file still holds its three bytes");
  t.equal(t.server.count("PUT", path), 0, "no upload was attempted");

  const empty = "/dav/zero.json";
  t.server.put(empty, "");
  const folder2 = await a.addFolder("Zero");
  await a.addBookmark(folder2, "Two", "https://two.example/");
  await a.saveProfile({ name: "Zero bytes", url: t.server.origin + empty, folder: folder2, interval: 1440 });
  t.equal(await a.sync(), OK, "control: a zero-byte file syncs");
  t.equal(parsed(t, empty).bookmarks, [{ title: "Two", url: "https://two.example/" }], "control: the zero-byte file was filled");
  await t.shot(await a.settings(), "zero-byte-filled");
}
