// (v): Nextcloud Bookmarks backend against the emulated API, nested folders in both directions.
import { PASSWORD, USER } from "../fixture-server.mjs";
import { until } from "../driver.mjs";

export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const outside = cloud.addFolder("-1", "Private");
  cloud.addBookmark("https://outside.example/", "Outside", [outside]);
  const serverNested = cloud.addFolder(remote, "From server");
  const one = cloud.addBookmark("https://one.example/", "Server one", [serverNested]);
  cloud.addBookmark("https://two.example/", "Server two", [serverNested]);
  const synced = () => cloud.dump(remote);
  const byTitle = tree => [...tree].sort((x, y) => x.title < y.title ? -1 : 1);

  const folder = await a.addFolder("Quill E2E");
  const local = await a.addFolder("From browser", folder);
  await a.addBookmark(local, "Browser one", "https://browser-one.example/");
  const deeper = await a.addFolder("Deeper", local);
  await a.addBookmark(deeper, "Browser two", "https://browser-two.example/");

  // Find folders fills the ID, as a user would do it.
  const page = await a.settings();
  await page.select('[name="backend"]', "nextcloud");
  await until(() => page.eval(id => [...document.querySelector("#folders").options].some(item => item.value === id), folder),
    "folder option");
  await page.select("#folders", folder);
  await page.fill('[name="url"]', t.server.origin);
  await page.fill('[name="username"]', USER);
  await page.fill('[name="password"]', PASSWORD);
  await page.click("#find-folders");
  await until(() => page.eval(() => !document.querySelector("#remote-folders").hidden), "Nextcloud folder list");
  t.equal(await page.eval(() => [...document.querySelector("#remote-folders").options].slice(1).map(item => item.text)),
    ["Quill", "Quill / From server", "Private"], "Find folders lists the server's folders");
  await page.select("#remote-folders", remote);
  await t.shot(page, "A-find-folders");
  await a.saveProfile({ name: "Nextcloud", interval: 1440 });
  t.equal(await page.eval(() => document.querySelector('[name="remoteFolder"]').value), remote, "picked folder ID was saved");

  t.equal(await a.sync(), "Sync complete.", "first sync reports success");
  await t.shot(page, "A-first-sync-complete");
  const merged = [
    { title: "From browser", children: [
      { title: "Browser one", url: "https://browser-one.example/" },
      { title: "Deeper", children: [{ title: "Browser two", url: "https://browser-two.example/" }] },
    ] },
    { title: "From server", children: [
      { title: "Server one", url: "https://one.example/" }, { title: "Server two", url: "https://two.example/" },
    ] },
  ];
  t.equal(byTitle(await a.bookmarks(folder)), merged, "browser holds both nested folders");
  t.equal(byTitle(synced()), merged, "server holds both nested folders");
  t.equal(synced(), await a.bookmarks(folder), "both sides have the same order");
  t.equal(cloud.dump(outside), [{ title: "Outside", url: "https://outside.example/" }], "folder outside the scope is untouched");
  await t.bookmarksShot(a, folder, "A-merged-bookmarks");

  cloud.bookmarks.get(one).title = "Server one (renamed on server)";
  await a.addBookmark(deeper, "Browser three", "https://browser-three.example/");
  t.equal(await a.sync(), "Sync complete.", "second sync reports success");
  merged[0].children[1].children.push({ title: "Browser three", url: "https://browser-three.example/" });
  merged[1].children[0].title = "Server one (renamed on server)";
  t.equal(byTitle(await a.bookmarks(folder)), merged, "server rename reached the browser");
  t.equal(byTitle(synced()), merged, "browser addition reached the nested server folder");
  await t.bookmarksShot(a, serverFolderId(await a.eval(async id =>
    (await (globalThis.browser ?? chrome).bookmarks.getChildren(id)).map(({ id, title }) => ({ id, title })), folder)),
  "A-server-rename-received");

  t.ok(t.server.count("POST", "/lock") >= 2, "account lock was taken for the syncs");
  t.equal(cloud.locked, false, "account lock is released");
}

const serverFolderId = children => children.find(item => item.title === "From server").id;
