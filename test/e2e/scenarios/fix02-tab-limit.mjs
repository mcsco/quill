// Items 2 and 10: 4,998 foreign tabs leave room for 2; the notice goes away on "Receive only".
import { until } from "../driver.mjs";
import { OK, filled, parsed, popupText, visibleText } from "../lib.mjs";
const suffix = " Quill shares up to 1,000 tabs per device and 5,000 per file.";
export default async function (t) {
  const path = "/dav/limit.json";
  const seed = filled([1000, 1000, 1000, 1000, 998]);
  t.server.put(path, seed);
  const [a] = await t.devices("A");
  for (let n = 1; n <= 5; n++) await a.newPage(`${t.server.origin}/page/Tab%20${n}`);
  const folder = await a.addFolder("Tab limit");
  await a.addBookmark(folder, "Kept", "https://kept.example/");
  await a.addBookmark(folder, "Also kept", "https://also-kept.example/");
  await a.saveProfile({ name: "Limited", url: t.server.origin + path, folder, tabMode: "all", interval: 1440 });
  t.equal(await a.sync(), OK, "sync completes with 4,998 foreign tabs and 5 open tabs");
  const page = await a.settings();
  const mine = (await a.storage()).device.id;
  let file = parsed(t, path);
  t.equal(file.bookmarks, await a.bookmarks(folder), "bookmarks were synced");
  t.equal(file.devices.find(item => item.id === mine).tabs.map(tab => tab.url),
    [1, 2].map(n => `${t.server.origin}/page/Tab%20${n}`), "A's stored snapshot has 2 tabs");
  t.equal(file.devices.filter(item => item.id !== mine), JSON.parse(seed).devices, "the other devices' snapshots are unchanged");
  t.equal(file.devices.reduce((sum, item) => sum + item.tabs.length, 0), 5000, "file holds exactly 5,000 tabs");
  t.equal(await visibleText(page, "#tab-limit"), "Sharing 2 of 5 open tabs." + suffix, "Settings shows the notice with real numbers");
  await t.shot(page, "settings-notice");
  t.ok((await popupText(t, a, "popup-notice")).includes("Sharing 2 of 5 open tabs." + suffix), "popup shows the notice with real numbers");

  // Item 10
  const before = t.server.requests.length;
  await page.select('[name="direction"]', "pull");
  await page.click('#profile-form button[type="submit"]');
  t.equal(await a.status("Profile saved."), "Profile saved.", "item 10: switched to Receive only and saved");
  t.equal(await visibleText(page, "#tab-limit"), "", "item 10: Settings notice disappeared");
  await t.shot(page, "receive-only-settings");
  t.ok(!(await popupText(t, a, "receive-only-popup")).includes("Sharing"), "item 10: popup notice disappeared");
  await a.closeSettings();
  t.equal(await visibleText(await a.settings(), "#tab-limit"), "", "item 10: still gone after reopening Settings");
  t.equal(t.server.requests.length, before, "item 10: no sync ran (no request reached the server)");

  // No room at all.
  t.server.put(path, filled([1000, 1000, 1000, 1000, 1000]));
  const again = await a.settings();
  await again.select('[name="direction"]', "both");
  await again.click('#profile-form button[type="submit"]');
  await a.status("Profile saved.");
  t.server.files.get(path).body = Buffer.from(JSON.stringify({ ...parsed(t, path), bookmarks: file.bookmarks }));
  t.equal(await a.sync(), OK, "sync completes when other devices fill the file");
  t.equal(await visibleText(again, "#tab-limit"),
    "No open tabs are shared because tabs from other devices fill the file." + suffix, "Settings says no tabs are shared");
  await t.shot(again, "file-full");
}
