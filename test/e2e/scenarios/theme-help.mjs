// The theme switch applies at once, persists, and reaches the popup; each setting's "?" explains it.
import { until } from "../driver.mjs";

export default async function (t) {
  const [a] = await t.devices("A");
  const folder = await a.addFolder("Theme");
  await a.addBookmark(folder, "Alpha", "https://alpha.example/");
  await a.saveProfile({ name: "Personal", backend: "webdav", url: `${t.server.origin}/dav/theme.json`,
    folder, tabMode: "all", interval: 30, passphrase: "fixture passphrase 123" });
  t.equal(await a.sync(), "Sync complete.", "profile syncs");
  const page = await a.settings();
  // Tall enough that the sticky save bar sits below the form in the screenshots.
  await page.resize(1100, 1640);
  const summary = await page.eval(() => ({ pill: document.querySelector("#status-pill").textContent,
    detail: document.querySelector("#status-detail").textContent, steps: document.querySelectorAll(".step-number").length }));
  t.equal([summary.pill, summary.steps], ["Up to date", 3], "status card says Up to date above three numbered steps");
  t.ok(/^1 bookmark · \d+ tabs? shared · next sync at /.test(summary.detail), `status card counts and next sync (${summary.detail})`);
  const look = () => page.eval(() => ({
    chosen: document.documentElement.dataset.theme ?? "system",
    pressed: document.querySelector("[data-theme-choice][aria-pressed=true]").dataset.themeChoice,
    paper: getComputedStyle(document.documentElement).backgroundColor,
    ink: getComputedStyle(document.body).color,
  }));
  const luminance = color => { const [r, g, b] = color.match(/\d+/g).map(Number); return (r * 299 + g * 587 + b * 114) / 1000; };

  await page.click('[data-theme-choice="light"]');
  const light = await look();
  t.equal([light.chosen, light.pressed], ["light", "light"], "Light is selected");
  t.ok(luminance(light.paper) > 200 && luminance(light.ink) < 80, "light theme: light page, dark text");
  await t.shot(page, "settings-light");

  await page.click('[data-theme-choice="dark"]');
  const dark = await look();
  t.equal([dark.chosen, dark.pressed], ["dark", "dark"], "Dark is selected");
  t.ok(luminance(dark.paper) < 50 && luminance(dark.ink) > 200, "dark theme: dark page, light text");
  const fields = await page.eval(() => [...document.querySelectorAll("#profile-form input:not([type=checkbox]), #profile-form select")]
    .filter(node => node.offsetParent).map(node => getComputedStyle(node).backgroundColor));
  t.ok(fields.length > 5 && fields.every(color => luminance(color) < 60), "dark theme: every visible field is dark");
  await t.shot(page, "settings-dark");

  // Each visible setting has a description, shown on click and closed with Escape.
  const keys = await page.eval(() => [...document.querySelectorAll("button.help")].filter(node => node.offsetParent).map(node => node.dataset.help));
  t.ok(keys.length >= 11, `help buttons on the visible settings (${keys.join(", ")})`);
  const texts = [];
  for (const key of keys) {
    await page.click(`button.help[data-help="${key}"]`);
    texts.push(await page.eval(key => {
      const text = document.querySelector("#help-text");
      const box = text.getBoundingClientRect();
      return { shown: !text.hidden, length: text.textContent.length, inside: box.left >= 0 && box.right <= document.documentElement.clientWidth,
        expanded: document.querySelector(`button.help[data-help="${key}"]`).getAttribute("aria-expanded") };
    }, key));
  }
  t.ok(texts.every(item => item.shown && item.length > 60 && item.inside && item.expanded === "true"),
    "every description opens on click, has text and fits the window");
  await page.click('button.help[data-help="direction"]');
  await t.shot(page, "help-direction-dark");
  await page.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  t.ok(await page.eval(() => document.querySelector("#help-text").hidden), "Escape closes the description");
  await page.eval(() => document.querySelector('button.help[data-help="passphrase"]').dispatchEvent(new MouseEvent("mouseenter")));
  t.ok(await page.eval(() => !document.querySelector("#help-text").hidden), "hovering opens a description");
  await page.eval(() => document.querySelector('button.help[data-help="passphrase"]').dispatchEvent(new MouseEvent("mouseleave")));
  t.ok(await page.eval(() => document.querySelector("#help-text").hidden), "leaving closes it");
  await page.select('[name="backend"]', "nextcloud");
  await page.click('button.help[data-help="url"]');
  t.ok(await page.eval(() => document.querySelector("#help-text").textContent.includes("Nextcloud installation")), "the address help follows the backend");
  await page.select('[name="backend"]', "webdav");
  await page.eval(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

  // The choice is stored, so the popup and a reopened Settings page use it.
  const popup = await a.popup();
  t.ok(luminance(await popup.eval(() => getComputedStyle(document.documentElement).backgroundColor)) < 50, "popup is dark too");
  await t.shot(popup, "popup-dark");
  await a.closeSettings();
  const again = await a.settings();
  await again.resize(1100, 1640);
  await again.click("#device-toggle");
  t.ok(await again.eval(() => !document.querySelector("#device-form").hidden && document.activeElement.id === "device"),
    "This device opens the device name form");
  await again.fill('[name="name"]', "Personal renamed");
  t.ok(await again.eval(() => !document.querySelector("#unsaved").hidden && document.querySelector("#sync").disabled),
    "an edit shows Unsaved changes and holds Sync now");
  await again.fill('[name="name"]', "Personal");
  await again.click('#profile-form button[type="submit"]');
  await until(() => again.eval(() => document.querySelector("#unsaved").hidden), "save to finish");
  await until(() => again.eval(() => document.querySelector("[data-theme-choice][aria-pressed=true]")?.dataset.themeChoice === "dark"), "theme to persist");
  t.ok(true, "Dark is still selected after reopening Settings");
  await again.click('[data-theme-choice="system"]');
  t.equal(await again.eval(() => [document.documentElement.dataset.theme ?? "system", localStorage.getItem("theme")]), ["system", null],
    "System clears the saved choice");
  await again.click('[data-theme-choice="light"]');
  await again.click('button.help[data-help="folder"]');
  await t.shot(again, "help-folder-light");
}
