// Item 3: review threshold, badge, several backups and choosing an older one.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { OK, REVIEW, parsed, visibleText } from "../lib.mjs";
export default async function (t) {
  const [small, a] = await t.devices("Small", "A");
  const clean = { text: "", title: "Quill" };
  const alarm = { text: "!", title: "Quill: sync needs attention" };
  const setup = async (device, path, count) => {
    const folder = await device.addFolder("Review");
    const ids = [];
    for (let n = 1; n <= count; n++) ids.push(await device.addBookmark(folder, `First ${n}`, `https://first${n}.example/`));
    await device.saveProfile({ name: "Review", url: t.server.origin + path, folder, interval: 1440 });
    t.equal(await device.sync(), OK, `${device.name}: ${count} bookmarks synced`);
    return { folder, ids };
  };
  const two = await setup(small, "/dav/two.json", 2);
  await small.removeBookmark(two.ids[0]);
  t.equal(await small.sync(), OK, "Small: deleting 1 of 2 syncs without a review");
  t.equal(await visibleText(await small.settings(), "#review"), "", "Small: no review panel");
  t.equal(parsed(t, "/dav/two.json").bookmarks, [{ title: "First 2", url: "https://first2.example/" }], "Small: deletion reached the server");
  await t.shot(await small.settings(), "small-no-review");

  const path = "/dav/ten.json";
  const { folder, ids } = await setup(a, path, 10);
  const page = await a.settings();
  const options = () => page.eval(() => document.querySelector("#backups").hidden ? []
    : [...document.querySelector("#backup-date").options].map(({ value, text }) => ({ value, text })));
  t.equal(await options(), [], "A: no backup picker yet");
  t.equal(await a.badge(), clean, "A: badge is clear after the first sync");

  async function round(remove, total, slug) {
    for (const id of remove) await a.removeBookmark(id);
    const stored = t.server.get(path);
    t.equal(await a.sync(), REVIEW, `${slug}: deleting ${remove.length} of ${total} pauses the sync`);
    t.equal(await visibleText(page, "#review-count"),
      `This sync would remove ${remove.length} of ${total} bookmarks on the server.`, `${slug}: review panel shows the counts`);
    t.equal(t.server.get(path), stored, `${slug}: server is untouched before approval`);
    t.equal(await a.badge(), alarm, `${slug}: toolbar badge shows "!"`);
    await t.shot(page, `${slug}-review-panel`);
    await page.click("#approve");
    t.equal(await a.status(OK), OK, `${slug}: approval completes the sync`);
    t.equal(await a.badge(), clean, `${slug}: badge clears`);
    t.equal(await visibleText(page, "#review"), "", `${slug}: review panel is gone`);
    t.equal(parsed(t, path).bookmarks, await a.bookmarks(folder), `${slug}: deletion reached the server`);
  }
  await round(ids.slice(0, 6), 10, "round1");
  const first = await options();
  t.equal(first.length, 1, "backup picker appears with one entry");
  await t.shot(page, "picker-one-entry");

  const later = [];
  for (let n = 1; n <= 8; n++) later.push(await a.addBookmark(folder, `Second ${n}`, `https://second${n}.example/`));
  t.equal(await a.sync(), OK, "8 more bookmarks synced (12 in total)");
  await round(later.slice(0, 7), 12, "round2");
  const both = await options();
  t.equal(both.length, 2, "picker lists two entries");
  t.equal(both[1], first[0], "older entry is second, newest first");
  await page.select("#backup-date", both[1].value);
  await t.shot(page, "picker-two-entries-older-chosen");
  // An open select list is not capturable, so show both entries expanded for one picture.
  await page.eval(() => { document.querySelector("#backup-date").size = 2; });
  await t.shot(page, "picker-two-entries-expanded-by-harness");
  await page.eval(() => { document.querySelector("#backup-date").size = 0; });
  t.equal(await page.eval(() => document.querySelector("#backup-date").value), both[1].value, "older backup is chosen");

  const file = join(t.out, `${t.browser}-fix03-downloaded-older-backup.html`);
  const name = await page.download("#backup", file);
  t.note(`browser file name: ${name}`);
  t.ok(/^quill-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.html$/.test(name), "download has a dated file name");
  const html = await readFile(file, "utf8");
  t.equal([1, 2, 3, 4, 5, 6].filter(n => !html.includes(`<A HREF="https://first${n}.example/">First ${n}</A>`)), [],
    "older backup contains all 6 bookmarks deleted in round 1");
  t.ok(!html.includes("second"), "older backup has nothing from round 2");
  const view = await a.newPage(pathToFileURL(file).href);
  await t.shot(view, "downloaded-older-backup");
  await view.close();

  await page.select("#backup-date", both[0].value);
  const newest = join(t.out, `${t.browser}-fix03-downloaded-newest-backup.html`);
  await page.download("#backup", newest);
  const text = await readFile(newest, "utf8");
  t.ok([1, 2, 3, 4, 5, 6, 7].every(n => text.includes(`https://second${n}.example/`)) && !text.includes("https://first1.example/"),
    "newest backup contains round 2's deletions and not round 1's");
}
