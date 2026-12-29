// Preview changes lists what a sync would do without writing anything, and the deletion review names the bookmarks.
import { until } from "../driver.mjs";
import { OK, REVIEW, nextcloudProfile, parsed, visibleText } from "../lib.mjs";

export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const path = "/dav/preview.json";
  const profile = { name: "Preview", backend: "webdav", url: t.server.origin + path, interval: 1440 };
  const url = title => `https://${title.toLowerCase()}.example/`;
  const names = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

  /** Presses Preview changes and returns what the panel shows. No request may write, and no state may change. */
  async function preview(device, what) {
    const page = await device.settings();
    await until(() => page.eval(() => !document.querySelector("#preview").disabled), "Preview changes to be enabled");
    const state = async () => { const { device: _, ...data } = await device.storage(); return data; };
    const before = [await state(), await device.badge()];
    const from = t.server.requests.length;
    await page.click("#preview");
    const shown = await until(() => page.eval(() => {
      const status = document.querySelector("#preview-status");
      if (document.querySelector("#preview-panel").hidden || document.querySelector("#sync").disabled) return null;
      return { status: status.hidden ? "" : status.textContent, sides: [...document.querySelectorAll(".change-side")].map(side => ({
        label: side.querySelector("h3").textContent, summary: side.querySelector("p").textContent,
        lists: Object.fromEntries([...side.querySelectorAll("details")].map(group => [group.querySelector("summary").textContent,
          [...group.querySelectorAll("li")].map(row => [...row.children].map(node => node.textContent))])),
      })) };
    }), "the preview");
    const requests = t.server.requests.slice(from).map(item => item.method);
    t.ok(requests.length && requests.every(method => method === "GET"), `${what}: only GET requests (${requests.join(", ")})`);
    t.equal([await state(), await device.badge()], before, `${what}: stored state and badge are unchanged`);
    return shown;
  }
  async function shots(page, slug) {
    await page.eval(() => { for (const group of document.querySelectorAll("#preview-changes details")) group.open = true; });
    for (const theme of ["light", "dark"]) {
      await page.click(`[data-theme-choice="${theme}"]`);
      await t.shot(page, `${slug}-${theme}`);
    }
  }

  const folderA = await a.addFolder("Preview A");
  const ids = [];
  for (const name of names) ids.push(await a.addBookmark(folderA, name, url(name)));
  const work = await a.addFolder("Work", folderA);
  await a.addBookmark(work, "Ten", url("Ten"));
  await a.saveProfile({ ...profile, folder: folderA });
  const first = await preview(a, "A before its first sync");
  t.equal(first.status, "", "A: no warning");
  t.equal(first.sides.map(({ label, summary }) => [label, summary]),
    [["In this browser", "No changes"], ["On the server", "Add 10 · Add 1 folder"]], "A: everything would be sent");
  t.equal(first.sides[1].lists, { "Bookmarks to add": [...names.map(name => [name, url(name)]), ["Ten", url("Ten"), "In Work"]] },
    "A: the list has titles, addresses, and the subfolder");
  t.equal(t.server.get(path), undefined, "A: the preview created no file");
  let page = await a.settings();
  await shots(page, "first-sync-A");
  t.equal(await a.sync(), OK, "A: first sync");
  t.equal(await visibleText(page, "#preview-panel"), "", "A: Sync now closes the preview");

  const folderB = await b.addFolder("Preview B");
  await b.addBookmark(folderB, "Uno", url("One"));
  await b.addBookmark(folderB, "Local", url("Local"));
  await b.saveProfile({ ...profile, folder: folderB });
  const joining = await preview(b, "B before its first sync");
  t.equal(joining.sides.map(({ summary }) => summary), ["Add 9 · Add 1 folder", "Add 1 · Rename 1"], "B: would receive 9, send 1, and rename 1");
  t.equal(joining.sides[1].lists, { "Bookmarks to add": [["Local", url("Local")]],
    "Bookmarks to rename": [["Uno", url("One"), "Was named “One”"]] }, "B: the lists name them");
  t.equal((await b.bookmarks(folderB)).length, 2, "B: the browser folder is unchanged");
  await shots(await b.settings(), "first-sync-B");
  const listed = parsed(t, path).bookmarks.length + 1;
  t.equal(await b.sync(), OK, "B: first sync");
  t.equal(parsed(t, path).bookmarks.length, listed, "B: the sync did what the preview said");
  t.equal(await a.sync(), OK, "A: receives B's changes");

  // Six of eleven are deleted. The review names them without another click.
  for (const id of ids.slice(1, 7)) await a.removeBookmark(id);
  const paused = t.server.requests.length;
  t.equal(await a.sync(), REVIEW, "A: deleting 6 of 11 pauses the sync");
  const rows = () => page.eval(() => [...document.querySelectorAll("#review-items li")].map(row => [...row.children].map(node => node.textContent)));
  await until(async () => (await rows()).length, "the review list");
  t.equal(await rows(), names.slice(1, 7).map(name => [name, url(name)]), "the review lists the six bookmarks");
  t.equal(await visibleText(page, "#review-items h3"), "On the server", "under the side that loses them");
  t.equal(await visibleText(page, "#review-count"), "This sync would remove 6 of 11 bookmarks on the server.", "beside the same count");
  t.equal(t.server.requests.slice(paused).filter(item => item.method !== "GET"), [], "neither the paused sync nor its list wrote anything");
  await shots(page, "review");

  // The server file changes before the approval, so the list would no longer be what the review approves.
  const file = parsed(t, path);
  t.server.put(path, JSON.stringify({ ...file, bookmarks: [...file.bookmarks, { title: "Extra", url: url("Extra") }] }));
  await a.closeSettings();
  page = await a.settings();
  const different = "The changes are different from when this sync paused. Press Sync now to review the current ones.";
  await until(async () => await visibleText(page, "#review-items") === different, "the notice that the plan changed");
  t.equal(await rows(), [], "after a change on the server the review asks for another sync instead of listing");
  await t.shot(page, "review-outdated");
  t.equal(await a.sync(), REVIEW, "A: the next sync pauses again");
  await until(async () => (await rows()).length, "the new review list");
  t.equal([(await rows()).length, await visibleText(page, "#review-count")],
    [6, "This sync would remove 6 of 12 bookmarks on the server."], "the new review lists the six again");
  const asked = await preview(a, "A while the review is open");
  t.equal(asked.status, "This sync would pause for your approval because it would remove many bookmarks.", "the preview says that the sync would pause");
  await shots(page, "preview-during-review");
  await page.click("#approve");
  t.equal(await a.status(OK), OK, "A: approved");
  t.equal(parsed(t, path).bookmarks.map(node => node.title).sort(), ["Eight", "Extra", "Local", "Nine", "Uno", "Work"], "exactly the six are gone");
  const settled = await preview(a, "A after the approval");
  t.equal(settled, { status: "Nothing to sync. Both sides match.", sides: [] }, "nothing is left to sync");
  t.ok(/\d.* · large deletion$/.test(await page.eval(() => document.querySelector("#backup-date").selectedOptions[0].text)),
    "the backup picker labels the approved deletion");
  await shots(page, "settled");

  // A sync in the background makes the open preview outdated.
  await a.addBookmark(folderA, "Later", url("Later"));
  await until(async () => (await visibleText(page, "#preview-status")).startsWith("A sync has run since this preview."), "the preview to be marked as outdated");
  await page.fill('[name="name"]', "Renamed");
  t.equal(await page.eval(() => { const { disabled, title } = document.querySelector("#preview"); return [disabled, title]; }),
    [true, "Save your profile changes before previewing."], "unsaved edits disable the preview with a reason");
  await page.click('#profile-form button[type="submit"]');
  await a.status("Profile saved.");
  t.server.delete(path);
  const missing = await preview(a, "A without its file");
  t.equal(missing, { status: "This sync would stop: The WebDAV sync file is missing. Restore it or check the file URL.", sides: [] },
    "the reason a sync would stop is shown");
  await shots(page, "stopped");
  await page.click('button.help[data-help="preview"]');
  await t.shot(page, "help-dark");

  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  cloud.addBookmark(url("Server"), "Server", [remote]);
  const unrelated = cloud.addFolder("-1", "Unrelated");
  cloud.addBookmark(url("Twice"), "Outside title", [unrelated]);
  const folder = await a.addFolder("Cloud");
  for (const title of ["Copy one", "Copy two"]) await a.addBookmark(folder, title, url("Twice"));
  await a.saveProfile(nextcloudProfile(t, "Cloud", folder, remote));
  const mixed = await preview(a, "Nextcloud before the first sync");
  t.equal(mixed.sides.map(({ summary, lists }) => [summary, lists]), [["Add 1 · Rename 1", { "Bookmarks to add": [["Server", url("Server")]],
    "Bookmarks to rename": [["Outside title", url("Twice"), "Was named “Copy one”"]] }],
  ["Add 1 · Keep 1 existing Nextcloud title", { "Bookmarks to add": [["Outside title", url("Twice")]],
    "Bookmarks that keep their existing Nextcloud title": [["Outside title", url("Twice"), "Named “Copy one” in this browser"]] }]],
  "Nextcloud: the extra copy is not listed, and the title that stays is");
  t.ok((await visibleText(page, "#preview-changes")).includes("Nextcloud keeps one title per address. A bookmark that is already elsewhere in the account keeps its title there, unless you rename it in this browser after it has synced."),
    "Nextcloud: the panel explains the account-wide title");
  t.equal(cloud.dump(unrelated), [{ title: "Outside title", url: url("Twice") }], "Nextcloud: the preview renamed nothing");
  t.equal([cloud.locked, t.server.count("POST", "/lock")], [false, 0], "Nextcloud: the account lock was never taken");
  await shots(page, "nextcloud");
  t.equal(await a.sync(), OK, "Nextcloud: first sync");
  t.equal(cloud.dump(unrelated), [{ title: "Outside title", url: url("Twice") }], "Nextcloud: the sync kept the title in the unrelated folder");
  t.equal((await a.bookmarks(folder)).map(node => node.title).sort(), ["Copy two", "Outside title", "Server"], "Nextcloud: the synced browser copy took that title");
  t.equal((await preview(a, "Nextcloud afterwards")).status, "Nothing to sync. Both sides match.", "Nextcloud: nothing is left");
}
