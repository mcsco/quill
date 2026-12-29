// Errors that say nothing about the URL (403, or a 400 without a reason) must not exclude a bookmark.
import { ALERT, OK, nextcloudProfile, popupText, visibleText } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const local = ["Good 1", "Blocked", "Good 2"].map(title => ({ title, url: `https://${title.toLowerCase().replace(" ", "")}.example/` }));
  const folder = await a.addFolder("Blocked");
  for (const { title, url } of local) await a.addBookmark(folder, title, url);
  await a.saveProfile(nextcloudProfile(t, "Blocked", folder, remote));
  const page = await a.settings();
  const cases = [[403, '{"status":"error","data":["Insufficient permissions"]}', "denied access. Check the credentials and permissions."],
    [400, "", "returned HTTP 400."]];
  for (const [status, body, message] of cases) {
    t.server.intercept = (req, url) => req.method === "GET" && url.searchParams.get("url") === local[1].url ? { status, body } : undefined;
    for (const attempt of [1, 2]) {
      t.equal(await a.sync(), `Nextcloud Bookmarks ${message} Bookmark: ${local[1].url}`, `HTTP ${status}: sync ${attempt} fails and names the bookmark`);
      t.equal(await visibleText(page, "#refused"), "", `HTTP ${status}: no refusal notice in Settings after sync ${attempt}`);
    }
    await t.shot(page, `http-${status}-no-notice`);
    t.ok(!(await popupText(t, a, `http-${status}-popup-no-notice`)).includes("refused"), `HTTP ${status}: no refusal notice in the popup`);
    t.equal(await a.badge(), ALERT, `HTTP ${status}: badge shows "!"`);
  }
  t.server.intercept = undefined;
  t.equal(await a.sync(), OK, "sync completes once the server answers normally");
  t.equal(cloud.dump(remote).map(node => node.title).sort(), ["Blocked", "Good 1", "Good 2"], "all three bookmarks reach the server");
  t.equal(await a.bookmarks(folder), local, "the browser is unchanged");
  await t.shot(page, "recovered");
}
