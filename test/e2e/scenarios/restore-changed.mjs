// The profile changes in another Settings tab while the Restore dialog is open. Confirming the dialog must not write anything.
import { setTimeout as delay } from "node:timers/promises";
import { until } from "../driver.mjs";
import { OK, mutations, nextcloudProfile } from "../lib.mjs";

const CHANGED = "The folder, the backup, or this profile has changed since you opened this dialog. Open Restore again to review the current changes.";

export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const [firstRemote, secondRemote] = ["Quill one", "Quill two"].map(title => cloud.addFolder("-1", title));
  const original = await a.addFolder("Original");
  const other = await a.addFolder("Replacement");
  const [one, two] = ["One", "Two"].map(title => ({ title, url: `https://${title.toLowerCase()}.example/` }));
  await a.addBookmark(original, one.title, one.url);
  const removed = await a.addBookmark(original, two.title, two.url);
  await a.saveProfile(nextcloudProfile(t, "Restore", original, firstRemote));
  t.equal(await a.sync(), OK, "two bookmarks synced");
  await a.removeBookmark(removed);
  t.equal(await a.sync(), OK, "a deletion synced, which makes a backup of both");

  const page = await a.settings();
  const count = () => page.eval(() => document.querySelector("#restore-count").textContent);
  const open = async () => {
    await until(() => page.eval(() => !document.querySelector("#restore").disabled), "Restore to be enabled");
    await page.click("#restore");
    await until(() => page.eval(() => document.querySelector("#restore-dialog").open), "the dialog");
  };
  /** Runs `change` in a second Settings tab. */
  async function elsewhere(change) {
    const tab = await a.extensionPage("options.html");
    await tab.resize(1100, 900);
    await until(() => tab.eval(() => !document.querySelector("#profile-actions").hidden), "the second Settings tab");
    await change(tab);
    await tab.close();
  }
  async function confirm(expected, what) {
    const from = t.server.requests.length;
    const before = [await a.bookmarks(original), await a.bookmarks(other), cloud.dump()];
    await page.click('#restore-dialog button[value="restore"]');
    t.equal(await a.status(expected), expected, `${what}: the message appears`);
    t.ok(await page.eval(() => !document.querySelector("#restore-dialog").open), `${what}: the dialog is closed`);
    // A bookmark change would sync after five seconds.
    await delay(7000);
    t.equal([await a.bookmarks(original), await a.bookmarks(other), cloud.dump()], before, `${what}: neither browser folder nor Nextcloud changed`);
    t.equal(mutations(t, from), [], `${what}: nothing was sent`);
  }

  await open();
  t.ok(/^This adds 1 bookmark to “.*Original”\.$/.test(await count()), `the dialog adds one to Original (${await count()})`);
  await elsewhere(async tab => {
    await tab.select('[name="folder"]', other);
    await tab.fill('[name="remoteFolder"]', secondRemote);
    await tab.click('#profile-form button[type="submit"]');
    await until(() => tab.eval(() => document.querySelector("#status").textContent === "Profile saved."), "the other tab to save");
  });
  await confirm(CHANGED, "changed folders");
  await t.shot(page, "refused");

  await open();
  t.ok(/^This adds 2 bookmarks to “.*Replacement”\.$/.test(await count()), `the reopened dialog names the new folder (${await count()})`);
  await t.shot(page, "reopened");
  await page.click('#restore-dialog button[value="restore"]');
  t.equal(await a.status("Restored 2 bookmarks."), "Restored 2 bookmarks.", "the current plan can be confirmed");
  t.equal([await a.bookmarks(original), await a.bookmarks(other)], [[one], [one, two]], "only the new folder received them");
  await until(() => cloud.dump(secondRemote).length === 2 && !cloud.locked, "the restored bookmarks to be sent", 20_000);

  const [last] = await a.children(other);
  await a.removeBookmark(last.id);
  t.equal(await a.sync(), OK, "another deletion synced");
  await open();
  await elsewhere(async tab => {
    await tab.click("#remove");
    await tab.click('#remove-dialog button[value="remove"]');
    await until(() => tab.eval(() => document.querySelector("#status").textContent === "Profile removed."), "the other tab to remove the profile");
  });
  await confirm("This profile was removed.", "removed profile");
  await t.shot(page, "removed");
}
