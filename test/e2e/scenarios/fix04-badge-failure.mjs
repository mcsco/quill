// Item 4: a failed sync sets the badge, manual and scheduled; the next good sync clears it.
import { sleep, until } from "../driver.mjs";
import { OK, popupText } from "../lib.mjs";
export default async function (t) {
  const [a] = await t.devices("A");
  const folder = await a.addFolder("Failure");
  await a.addBookmark(folder, "One", "https://one.example/");
  await a.saveProfile({ name: "Failing", url: `${t.server.origin}/dav/fail.json`, folder, interval: 1 });
  t.equal(await a.sync(), OK, "first sync works");
  t.equal(await a.badge(), { text: "", title: "Quill" }, "badge is clear");
  const down = () => { t.server.intercept = () => ({ status: 500, body: "broken" }); };
  const failed = "WebDAV returned HTTP 500.";
  const alert = { text: "!", title: "Quill: sync needs attention" };
  down();
  t.equal(await a.sync(), failed, "HTTP 500 is reported in Settings");
  await t.shot(await a.settings(), "settings-error");
  t.equal(await a.badge(), alert, 'badge shows "!"');
  t.ok((await popupText(t, a, "popup-error")).includes(failed), "popup shows the error");
  t.server.intercept = undefined;
  t.equal(await a.sync(), OK, "sync works after the server recovers");
  t.equal(await a.badge(), { text: "", title: "Quill" }, "badge clears");
  await t.shot(await a.settings(), "recovered");

  // The same through the profile's one-minute alarm with every extension page closed.
  await a.closeSettings();
  down();
  const from = t.server.requests.length;
  await until(() => t.server.requests.slice(from).some(item => item.status === 500), "the scheduled sync", 90_000);
  await sleep(1000);
  t.equal(await a.badge(), alert, 'scheduled failure sets the badge to "!"');
  t.ok((await popupText(t, a, "popup-error-scheduled")).includes(failed), "popup shows the scheduled error");
  t.server.intercept = undefined;
  t.equal(await a.sync(), OK, "sync works again");
  t.equal((await a.badge()).text, "", "badge clears again");
}
