// A deleted set of bookmarks is restored from a backup in Settings and reaches the server and the other device.
import { until } from "../driver.mjs";
import { OK, REVIEW, parsed, visibleText } from "../lib.mjs";

export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const path = "/dav/restore.json";
  const profile = { name: "Restore", backend: "webdav", url: t.server.origin + path, interval: 1440 };
  const folderA = await a.addFolder("Restore A");
  const ids = [];
  const add = async (parent, name) => ids.push(await a.addBookmark(parent, name, `https://${name.toLowerCase()}.example/`));
  for (const name of ["One", "Two", "Three", "Four", "Five", "Six"]) await add(folderA, name);
  const work = await a.addFolder("Work", folderA);
  await add(work, "Seven");
  await add(work, "Eight");
  const deep = await a.addFolder("Deep", work);
  await add(deep, "Nine");
  await add(deep, "Ten");
  await a.saveProfile({ ...profile, folder: folderA });
  t.equal(await a.sync(), OK, "A: 10 bookmarks synced");
  const folderB = await b.addFolder("Restore B");
  await b.saveProfile({ ...profile, folder: folderB });
  t.equal(await b.sync(), OK, "B: received them");
  // Sorted, because a restored bookmark goes to the end of its folder.
  const sorted = nodes => nodes.map(node => node.children ? { ...node, children: sorted(node.children) } : node)
    .sort((left, right) => left.title < right.title ? -1 : 1);
  const original = sorted(await a.bookmarks(folderA));

  // Three at the top and the whole Work folder except Seven.
  for (const id of [ids[0], ids[1], ids[2], ids[7], ids[8], ids[9]]) await a.removeBookmark(id);
  await a.removeBookmark(deep);
  await a.updateBookmark(ids[3], { title: "Four renamed" });
  original.find(node => node.title === "Four").title = "Four renamed";
  const page = await a.settings();
  t.equal(await a.sync(), REVIEW, "A: deleting 6 of 10 pauses the sync");
  await page.click("#approve");
  t.equal(await a.status(OK), OK, "A: approved");
  t.equal(await b.sync(), REVIEW, "B: also asks before deleting 6");
  await (await b.settings()).click("#approve");
  t.equal(await b.status(OK), OK, "B: approved");
  t.equal(sorted(await b.bookmarks(folderB)), sorted(await a.bookmarks(folderA)), "B: has the 4 that are left");
  t.equal((await a.bookmarks(folderA)).length, 4, "A: 3 bookmarks and Work are left at the top");

  // The dialog lists what would be added. Cancel adds nothing.
  await page.resize(1100, 900);
  const enabled = () => until(() => page.eval(() => !document.querySelector("#restore").disabled), "Restore to be enabled");
  const open = async () => {
    await enabled();
    await page.click("#restore");
    await until(() => page.eval(() => document.querySelector("#restore-dialog").open), "the dialog");
  };
  const before = await a.bookmarks(folderA);
  await page.click('[data-theme-choice="light"]');
  await open();
  const shown = await page.eval(() => ({ count: document.querySelector("#restore-count").textContent,
    items: [...document.querySelectorAll("#restore-items li")].map(row => [...row.children].map(node => node.textContent)),
    more: document.querySelector("#restore-more").hidden }));
  t.ok(/^This adds 6 bookmarks and 1 folder to “.*Restore A”\.$/.test(shown.count), `the dialog counts them (${shown.count})`);
  t.equal(shown.items.map(([title]) => title).sort(), ["Eight", "Nine", "One", "Ten", "Three", "Two"], "the dialog lists the 6 titles");
  t.ok(shown.items.every(([title, url]) => url === `https://${title.toLowerCase()}.example/`) && shown.more, "with their addresses");
  await t.shot(page, "dialog-light");
  await page.click('#restore-dialog button[value="cancel"]');
  t.equal(await a.bookmarks(folderA), before, "Cancel adds nothing");
  await page.click('[data-theme-choice="dark"]');
  await open();
  await t.shot(page, "dialog-dark");

  const syncs = t.server.count("PUT", path);
  await page.click('#restore-dialog button[value="restore"]');
  t.equal(await a.status("Restored 6 bookmarks and 1 folder."), "Restored 6 bookmarks and 1 folder.", "the status line reports the result");
  t.equal(sorted(await a.bookmarks(folderA)), original, "A: has all 10 again, nested, and the renamed one keeps its title");
  await until(() => t.server.count("PUT", path) > syncs, "the restored bookmarks to be sent", 20_000);
  t.equal(sorted(parsed(t, path).bookmarks), original, "the server has them without Sync now");
  await until(() => page.eval(() => document.querySelector("#status-detail").textContent.startsWith("10 bookmarks")), "the status card to count 10");
  await t.shot(page, "restored-dark");
  await page.click('[data-theme-choice="light"]');
  await t.shot(page, "restored-light");
  await t.bookmarksShot(a, folderA, "A-bookmarks");

  t.equal(await b.sync(), OK, "B: syncs");
  t.equal(sorted(await b.bookmarks(folderB)), original, "B: has them back");
  t.equal(sorted(await a.bookmarks(folderA)), original, "A: still has them");

  await enabled();
  await page.click("#restore");
  const nothing = "Nothing to restore. Every bookmark in this backup is already in the folder.";
  t.equal(await a.status(nothing), nothing, "restoring again finds nothing");
  t.ok(await page.eval(() => !document.querySelector("#restore-dialog").open), "and opens no dialog");
  await t.shot(page, "nothing-to-restore");

  // A long list is capped, scrolls, and wraps long text.
  const many = await a.addFolder("Many", folderA);
  await a.eval(async parentId => {
    const { bookmarks } = globalThis.browser ?? chrome;
    for (let n = 1; n <= 120; n++) {
      await bookmarks.create({ parentId, title: n === 1 ? "Long".repeat(60) : `Item ${n}`, url: `https://many.example/${n === 1 ? "x".repeat(300) : n}` });
    }
  }, many);
  t.equal(await a.sync(), OK, "A: 120 more synced");
  await a.eval(id => (globalThis.browser ?? chrome).bookmarks.removeTree(id), many);
  t.equal(await a.sync(), REVIEW, "A: deleting them needs approval");
  t.ok(await page.eval(() => document.querySelector("#restore").disabled && document.querySelector("#restore").title.includes("deletion review")),
    "Restore is off while a review is pending");
  await page.click("#approve");
  t.equal(await a.status(OK), OK, "A: approved");
  await open();
  t.equal(await page.eval(() => {
    const list = document.querySelector("#restore-items");
    return [list.children.length, document.querySelector("#restore-more").textContent, list.scrollHeight > list.clientHeight, list.scrollWidth <= list.clientWidth];
  }), [100, "and 20 more", true, true], "the dialog lists 100, says how many more, and only scrolls down");
  await t.shot(page, "dialog-many");
  await page.click('#restore-dialog button[value="restore"]');
  t.equal(await a.status("Restored 120 bookmarks and 1 folder."), "Restored 120 bookmarks and 1 folder.", "all 120 are restored");

  // Receive-only: Restore is off with an explanation, Download stays.
  await page.select('[name="direction"]', "pull");
  await page.click('#profile-form button[type="submit"]');
  await a.status("Profile saved.");
  const pull = await page.eval(() => ({ disabled: document.querySelector("#restore").disabled, title: document.querySelector("#restore").title,
    download: document.querySelector("#backup").disabled }));
  t.ok(pull.disabled && pull.title.startsWith("A receive-only profile mirrors the server") && !pull.download, "receive-only: Restore is disabled, Download is not");
  t.equal(await visibleText(page, "#backup"), "Download bookmark backup", "receive-only: Download is shown");
  await page.click('button.help[data-help="restore"]');
  await t.shot(page, "receive-only");
}
