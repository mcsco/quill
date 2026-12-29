// After a browser restart each active profile syncs without waiting for its interval; a paused one does not.
// Firefox drops a temporary add-on on restart, so this runs in Chromium only.
import { sleep, until } from "../driver.mjs";

export const browsers = ["chromium"];

export default async function (t) {
  const [a] = await t.devices("A");
  const profile = { backend: "webdav", folder: "", tabMode: "all", interval: 1440 };
  await a.saveProfile({ ...profile, name: "Active", url: `${t.server.origin}/dav/active.json` });
  t.equal(await a.sync(), "Sync complete.", "first sync");
  await a.saveProfile({ ...profile, name: "Paused", url: `${t.server.origin}/dav/paused.json` });
  const page = await a.settings();
  await page.click('[name="paused"]');
  await page.click('#profile-form button[type="submit"]');
  await until(async () => (await a.storage()).profiles[1].paused, "the pause to be saved");

  const before = t.server.requests.length;
  await a.restart();
  const started = Date.now();
  await until(() => t.server.requests.length > before, "a sync after the browser start", 30_000);
  t.note(`first request ${Date.now() - started} ms after the harness attached`);
  await sleep(3000);
  const paths = new Set(t.server.requests.slice(before).map(item => item.path));
  t.equal([...paths], ["/dav/active.json"], "only the active profile synced after the restart");
}
