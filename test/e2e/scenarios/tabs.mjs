// (iv): A publishes its open tabs, B's popup lists them and reopens one.
import { until } from "../driver.mjs";

export default async function (t) {
  const [a, b] = await t.devices("A", "B");
  const profile = { name: "Tabs only", backend: "webdav", url: `${t.server.origin}/dav/tabs.json`,
    tabMode: "all", interval: 1440, passphrase: "fixture passphrase 123" };
  const pages = ["Reading%20list", "Trip%20plan"].map(name => `${t.server.origin}/page/${name}`);
  for (const url of pages) await a.newPage(url);

  await a.saveProfile(profile);
  t.equal(await a.sync(), "Sync complete.", "A: published its tabs");
  await t.shot(await a.settings(), "A-published");

  await b.saveProfile(profile);
  // Sync from the popup itself this time.
  const popup = await b.popup();
  await popup.click("#results .popup-card .button");
  await until(() => popup.eval(() => document.querySelector("#status").textContent === "Sync complete."), "popup sync");
  t.ok(true, "B: popup Sync now reports success");
  await popup.click("#results details summary");
  const listed = await until(() => popup.eval(() => {
    const rows = [...document.querySelectorAll(".tab-list button")].map(node => ({ title: node.textContent, url: node.title }));
    return rows.length && rows;
  }), "tab list");
  t.equal(listed, [{ title: "Reading list", url: pages[0] }, { title: "Trip plan", url: pages[1] }],
    "B: popup lists exactly A's web tabs, without its extension pages");
  await t.shot(popup, "B-popup-lists-A-tabs");

  if (b.toolbarPopup) {
    // Chromium only: the same content in the real action popup rather than popup.html in a tab.
    const real = await b.toolbarPopup();
    await until(() => real.eval(() => Boolean(document.querySelector("#results details"))), "popup to render");
    await real.eval(() => document.querySelector("#results details summary").click());
    t.equal(await until(() => real.eval(() => {
      const rows = [...document.querySelectorAll(".tab-list button")].map(node => node.textContent);
      return rows.length && rows;
    }), "tab list"), ["Reading list", "Trip plan"], "B: real toolbar popup lists A's tabs");
    await t.shot(real, "B-real-toolbar-popup");
  }

  t.ok(!(await b.openUrls()).includes(pages[1]), "B: the tab is not open yet");
  await popup.click(".tab-list li:nth-child(2) button");
  await until(async () => (await b.openUrls()).includes(pages[1]), "tab to open");
  t.ok(true, "B: clicking a listed tab opened it");
}
