// A bookmark whose URL Nextcloud refuses stops one sync, is then left out with a notice, and is retried after a save.
import { ALERT, CLEAN, OK, mutations, nextcloudProfile, popupText, visibleText } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const good = [1, 2].map(n => ({ title: `Good ${n}`, url: `https://good${n}.example/` }));
  const refused = { title: "Refused", url: "https://refused.example/" };
  t.server.intercept = (req, url) => req.method === "GET" && url.pathname.endsWith("/bookmark") &&
    url.searchParams.get("url") === refused.url
    ? { status: 400, body: '{"status":"error","data":["Failed to parse URL"]}', headers: { "Content-Type": "application/json" } } : undefined;
  const folder = await a.addFolder("Refused");
  const local = [good[0], refused, good[1]];
  for (const { title, url } of local) await a.addBookmark(folder, title, url);
  await a.saveProfile(nextcloudProfile(t, "Refused", folder, remote));
  const page = await a.settings();
  const error = `Nextcloud Bookmarks returned HTTP 400. Bookmark: ${refused.url}`;
  const notice = `Nextcloud refused 1 bookmark, so it is not synced: ${refused.url}. Save the profile in Settings to try it again.`;

  t.equal(await a.sync(), error, "first sync fails and names the bookmark");
  t.equal(await a.badge(), ALERT, 'badge shows "!"');
  await t.shot(page, "first-sync-names-bookmark");
  t.equal(await a.sync(), OK, "next sync completes");
  t.equal(cloud.dump(remote), good, "both good bookmarks are on the server");
  t.equal(await a.bookmarks(folder), local, "the refused bookmark is still in the browser");
  t.equal(await a.badge(), CLEAN, "badge clears");
  t.equal(await visibleText(page, "#refused"), notice, "Settings shows the notice");
  await t.shot(page, "settings-notice");
  t.ok((await popupText(t, a, "popup-notice")).includes(notice), "popup shows the notice");
  await t.bookmarksShot(a, folder, "browser-keeps-refused");
  const from = t.server.requests.length;
  t.equal(await a.sync(), OK, "a further sync completes");
  t.equal(mutations(t, from), [], "a further sync makes no mutating request");
  t.equal(await visibleText(page, "#refused"), notice, "the notice stays");

  await page.click('#profile-form button[type="submit"]');
  t.equal(await a.status("Profile saved."), "Profile saved.", "saving the unchanged profile");
  t.equal(await visibleText(page, "#refused"), "", "saving clears the notice in Settings");
  await t.shot(page, "saved-notice-cleared");
  t.equal(await a.sync(), error, "the following sync fails and names the bookmark");
  await t.shot(page, "sync-after-save-names-bookmark");
  t.equal(await a.sync(), OK, "the sync after that completes again");
  t.equal(cloud.dump(remote), good, "the server still holds exactly the good bookmarks");
  t.equal(await a.bookmarks(folder), local, "the browser still holds all three");
  t.equal(cloud.locked, false, "lock is free");
}
