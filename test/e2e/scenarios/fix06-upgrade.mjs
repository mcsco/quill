// Item 6: the baseline extension with real synced data is replaced by the build under test.
import { until } from "../driver.mjs";
import { OK, parsed } from "../lib.mjs";
export default async function (t) {
  const old = await t.buildBaseline();
  const a = await t.deviceFrom("A", old);
  const b = await t.deviceFrom("B", old);
  const path = "/dav/upgrade.json";
  const profile = { name: "Upgraded", url: t.server.origin + path, interval: 1440, direction: "both" };
  const folderA = await a.addFolder("Upgrade");
  const ids = [];
  for (let n = 1; n <= 5; n++) ids.push(await a.addBookmark(folderA, `A${n}`, `https://a${n}.example/`));
  const nested = await a.addFolder("Nested", folderA);
  await a.addBookmark(nested, "Deep", "https://deep.example/");
  await a.saveProfile({ ...profile, folder: folderA });
  t.equal(await a.sync(), OK, "old build, A: first sync");
  const folderB = await b.addFolder("Upgrade on B");
  await b.addBookmark(folderB, "B1", "https://b1.example/");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), OK, "old build, B: first sync");
  // Leaves a version 1 recovery backup to migrate.
  await a.removeBookmark(ids[4]);
  t.equal(await a.sync(), OK, "old build, A: deletion synced");
  t.equal(await b.sync(), OK, "old build, B: deletion received");
  if (t.browser === "chromium") {
    // Replacing the files and restarting is not enough: Chromium keeps the registered worker's old script.
    for (const device of [a, b]) {
      await device.upgrade(t.extension);
      const page = await device.settings();
      t.ok(await page.eval(async () => (await (await fetch("background.js")).text()).includes("migrateState")),
        `${device.name}: after the restart the installed files are the new build`);
      t.equal(await device.sync(), OK, `${device.name}: syncs after the restart`);
      const { storageVersion } = await device.storage();
      t.note(`${device.name}: after replacing the files and restarting, storageVersion is ${storageVersion}` +
        (storageVersion === 1 ? ": the OLD worker is still running behind the new pages" : ""));
    }
    await t.shot(await a.settings(), "A-restarted-before-reload");
  }
  const before = {};
  for (const [device, folder] of [[a, folderA], [b, folderB]]) {
    const data = await device.storage();
    const id = data.profiles[0].id;
    before[device.name] = { id, data, state: data[`state:${id}`], base: device.base, tree: await device.bookmarks(folder) };
    t.equal([data.storageVersion, Array.isArray(data[`state:${id}`].base), `base:${id}` in data], [1, true, false],
      `${device.name}: storage is version 1 with the tree inside state`);
  }
  t.ok(before.A.state.backup, "A: version 1 state has a backup");
  await t.shot(await a.settings(), "A-before-upgrade");
  const requests = t.server.requests.length;

  for (const device of [a, b]) await (t.browser === "chromium" ? device.reload() : device.upgrade(t.extension));
  for (const [device, folder] of [[a, folderA], [b, folderB]]) {
    const { name } = device;
    const { id, state, data: oldData, tree } = before[name];
    await until(async () => (await device.storage()).storageVersion === 2, `${name}: migration`);
    const data = await device.storage();
    t.equal(device.base, before[name].base, `${name}: same extension ID`);
    t.equal([data.profiles, data.device], [oldData.profiles, oldData.device], `${name}: profile and device are unchanged`);
    t.equal(data[`base:${id}`], state.base, `${name}: base:<id> holds the old base`);
    t.equal(["base", "pending", "backup", "backups"].filter(key => key in data[`state:${id}`]), [], `${name}: no tree is left in state:<id>`);
    t.equal(data[`backups:${id}`], state.backup ? [state.backup] : [], `${name}: old backup was migrated`);
    t.equal(await device.bookmarks(folder), tree, `${name}: bookmarks are unchanged`);
    const page = await device.settings();
    t.equal(await page.eval(() => document.querySelector("#heading").textContent), "Upgraded", `${name}: Settings shows the profile`);
    t.equal((await device.eval(async () => (await (globalThis.browser ?? chrome).alarms.getAll()).map(item => item.name))),
      [`quill:${id}`], `${name}: schedule survived`);
  }
  t.equal(t.server.requests.length, requests, "all of that was checked before any sync by the new build");
  await t.shot(await a.settings(), "A-after-upgrade");

  const target = await b.eval(async id => (await (globalThis.browser ?? chrome).bookmarks.getChildren(id))
    .find(item => item.title === "A1").id, folderB);
  await b.removeBookmark(target);
  t.equal(await b.sync(), OK, "B: next sync succeeds and sends a deletion");
  t.equal(await a.sync(), OK, "A: next sync succeeds");
  const expected = before.A.tree.filter(item => item.title !== "A1");
  t.equal(expected.length, before.A.tree.length - 1, "A1 was present on A before");
  t.equal(await a.bookmarks(folderA), expected, "A: the bookmark deleted on B is gone, everything else stayed");
  t.equal(parsed(t, path).bookmarks, expected, "server: not resurrected");
  t.equal(await b.sync(), OK, "B: syncs once more");
  t.ok(!(await b.bookmarks(folderB)).some(item => item.title === "A1"), "B: not resurrected");
  await t.shot(await a.settings(), "A-synced-after-upgrade");
  await t.bookmarksShot(a, folderA, "A-bookmarks-after-deletion-on-B");
}
