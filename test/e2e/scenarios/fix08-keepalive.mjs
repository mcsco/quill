// Item 8: an alarm-started Nextcloud first sync that takes well over 60 s, with no page open and no debugger attached.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PASSWORD, USER } from "../fixture-server.mjs";
import { sleep, until } from "../driver.mjs";
export const browsers = ["chromium"];
export default async function (t) {
  const [a] = await t.devices("A");
  const cloud = t.server.nextcloud;
  const remote = cloud.addFolder("-1", "Quill");
  const folder = await a.addFolder("Keep alive");
  const count = 48;
  for (let n = 1; n <= count; n++) await a.addBookmark(folder, `Item ${n}`, `https://item${n}.example/`);
  const wanted = await a.bookmarks(folder);
  await a.saveProfile({ name: "Keep alive", backend: "nextcloud", url: t.server.origin, username: USER, password: PASSWORD,
    folder, remoteFolder: remote, interval: 1 });
  t.server.requests.length = 0;
  // Slow enough that four requests at a time take over 60 s, and done early enough before the next alarm for the worker to go idle.
  t.server.intercept = () => sleep(1600);
  await a.closeSettings();
  await a.detach();

  // Everything below only lists targets over HTTP and reads the fixture.
  const start = Date.now();
  const second = at => ((at - start) / 1000).toFixed(1);
  const samples = [];
  const isLock = (item, method) => item.path.endsWith("/lock") && item.method === method;
  const finished = () => t.server.requests.find(item => isLock(item, "DELETE"));
  let extensionPages = 0;
  while (Date.now() - start < 260_000 && !finished()) {
    const targets = await a.targets();
    extensionPages += targets.filter(item => item.type !== "service_worker" && item.url.startsWith(a.base)).length;
    samples.push({ at: Date.now(), worker: targets.find(item => item.type === "service_worker" && item.url.startsWith(a.base))?.id ?? null });
    await sleep(500);
  }
  const requests = [...t.server.requests];
  const first = requests.find(item => isLock(item, "POST"));
  const done = finished();
  const during = samples.filter(item => first && item.at >= first.at && (!done || item.at <= done.at));
  const changes = samples.filter((item, index) => !index || item.worker !== samples[index - 1].worker)
    .map(item => `${second(item.at)} s ${item.worker ? "worker " + item.worker.slice(0, 6) : "no worker"}`);
  t.note(`worker timeline: ${changes.join("; ")}`);
  t.note(`lock taken at ${first && second(first.at)} s, released at ${done ? second(done.at) : "never"}${done ? " s" : ""}; ` +
    `${requests.length} requests; ${cloud.dump(remote).length} of ${count} bookmarks on the server; locked=${cloud.locked}`);
  t.note(`lock requests: ${requests.filter(item => item.path.endsWith("/lock")).map(item => `${second(item.at)} s ${item.method} ${item.status}`).join("; ")}`);
  await writeFile(join(t.out, "chromium-fix08-timeline.json"), JSON.stringify({ changes,
    requests: requests.map(item => ({ second: Number(second(item.at)), method: item.method, path: item.path, status: item.status })) }, null, 1));
  t.server.intercept = undefined;
  let gone;
  if (done) gone = await until(async () => !await a.worker(), "the idle worker to stop", 58_000).catch(() => false);

  await a.attach();
  const page = await a.settings();
  await t.shot(page, "settings-after-scheduled-sync");
  const data = await a.storage();
  const state = data[`state:${data.profiles[0].id}`];
  t.note(`profile state: error=${JSON.stringify(state?.error)}, syncedAt ${state?.syncedAt ? "set" : "unset"}`);
  t.equal(extensionPages, 0, "no extension page was open");
  t.ok(first, "the alarm started a sync");
  t.ok(done, "the sync released the account lock");
  t.ok(done.at - first.at > 60_000, `the sync took over 60 s (${second(done.at) - second(first.at) | 0} s)`);
  t.equal(new Set(during.map(item => item.worker)).size, 1, "one worker instance stayed alive for the whole sync");
  t.equal(requests.filter(item => isLock(item, "POST")).length, 1, "it was one sync, not a retry");
  t.equal(cloud.dump(remote), wanted, `all ${count} bookmarks arrived in order`);
  t.equal(cloud.locked, false, "the lock is free");
  t.equal([state.error, Boolean(state.syncedAt)], ["", true], "the profile records a successful sync");
  t.ok(gone, "the worker goes idle again after the sync (keep-alive is cleared)");
}
