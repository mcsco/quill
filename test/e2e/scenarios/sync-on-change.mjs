// A bookmark change in a synced folder is sent without pressing Sync now; a sync's own writes do not start another.
import { sleep, until } from "../driver.mjs";

export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const profile = { name: "Auto", backend: "webdav", url: `${t.server.origin}/dav/auto.json`, interval: 1440 };
  const titles = () => (JSON.parse(t.server.get("/dav/auto.json")).bookmarks ?? []).map(node => node.title);
  const folderA = await a.addFolder("Auto A");
  const outside = await a.addFolder("Not synced");
  for (const name of ["One", "Two", "Three"]) await a.addBookmark(folderA, name, `https://${name.toLowerCase()}.example/`);
  await a.saveProfile({ ...profile, folder: folderA });
  t.equal(await a.sync(), "Sync complete.", "A: first sync");
  const folderB = await b.addFolder("Auto B");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), "Sync complete.", "B: first sync");

  // A change outside the synced folder is ignored.
  let puts = t.server.count("PUT", "/dav/auto.json");
  let reads = t.server.count("GET", "/dav/auto.json");
  await a.addBookmark(outside, "Elsewhere", "https://elsewhere.example/");
  await sleep(8000);
  t.equal([t.server.count("PUT", "/dav/auto.json"), t.server.count("GET", "/dav/auto.json")], [puts, reads],
    "a bookmark added outside the synced folder starts no sync");

  // An addition, then a removal, each reach the server without Sync now.
  const four = await a.addBookmark(folderA, "Four", "https://four.example/");
  await until(() => titles().includes("Four"), "the added bookmark to reach the server", 20_000);
  t.ok(true, "A: an added bookmark reached the server on its own");
  await until(async () => /^Synced /.test(await (await a.settings()).eval(() => document.querySelector("#heading-copy").textContent))
    && await (await a.settings()).eval(() => document.querySelector("#status-pill").textContent === "Up to date"), "Settings to show the sync");
  await t.shot(await a.settings(), "A-synced-on-its-own");
  await a.removeBookmark(four);
  await until(() => !titles().includes("Four"), "the removal to reach the server", 20_000);
  t.ok(true, "A: a removed bookmark left the server on its own");

  // A burst of edits makes one upload.
  puts = t.server.count("PUT", "/dav/auto.json");
  for (const name of ["Five", "Six", "Seven"]) await a.addBookmark(folderA, name, `https://${name.toLowerCase()}.example/`);
  await until(() => titles().includes("Seven"), "the burst to reach the server", 20_000);
  await sleep(7000);
  t.equal(t.server.count("PUT", "/dav/auto.json") - puts, 1, "three quick additions made one upload");

  // B receives them with a manual sync. The bookmarks that sync creates in B do not start another sync.
  t.equal(await b.sync(), "Sync complete.", "B: manual sync");
  t.equal((await b.bookmarks(folderB)).map(node => node.title), ["One", "Two", "Three", "Five", "Six", "Seven"], "B: received the changes");
  puts = t.server.count("PUT", "/dav/auto.json");
  reads = t.server.count("GET", "/dav/auto.json");
  await sleep(8000);
  t.equal([t.server.count("PUT", "/dav/auto.json"), t.server.count("GET", "/dav/auto.json")], [puts, reads],
    "B: a sync's own bookmark writes start no further sync");
}
