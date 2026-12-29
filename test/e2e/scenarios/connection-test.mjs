// Test connection in Settings: compliant and non-compliant WebDAV, wrong credentials, Nextcloud. Nothing is saved.
import { until } from "../driver.mjs";
import { PASSWORD, USER } from "../fixture-server.mjs";

const FILE = JSON.stringify({ format: "quill", version: 1, bookmarks: [{ title: "Kept", url: "https://kept.example/" }], devices: [] });
const WEBDAV = ["Server", "Sign-in", "Sync file", "Write access", "ETag", "Conditional writes", "Cleanup"];

export default async function (t) {
  const [a] = await t.devices("A");
  const folder = await a.addFolder("Connection");
  const page = await a.settings();
  await page.resize(1100, 1900);
  await until(() => page.eval(id => [...document.querySelector("#folders").options].some(item => item.value === id), folder), "folder option");
  async function run() {
    await page.click("#test-connection");
    return until(() => page.eval(() => {
      const region = document.querySelector("#connection-results");
      const rows = [...region.querySelectorAll("li")].map(row =>
        [row.querySelector("h3").textContent, row.querySelector(".pill").textContent, row.querySelector("p").textContent]);
      return rows.length && !document.querySelector("#test-connection").disabled &&
        { summary: region.firstElementChild.textContent, role: region.getAttribute("role"), rows };
    }), "the connection results");
  }
  const states = ({ rows }) => Object.fromEntries(rows.map(([name, state]) => [name, state]));
  const row = ({ rows }, name) => rows.find(item => item[0] === name);
  const passed = names => Object.fromEntries(names.map(name => [name, "Passed"]));
  async function shots(slug) {
    for (const theme of ["light", "dark"]) {
      await page.click(`[data-theme-choice="${theme}"]`);
      await t.shot(page, `${slug}-${theme}`);
    }
  }
  const probes = () => [...t.server.files.keys()].filter(path => path.includes("quill-probe"));

  // An incomplete form is explained next to the button.
  await page.click("#test-connection");
  t.equal(await until(() => page.eval(() => document.querySelector("#connection-results .error")?.textContent), "a form error"),
    "Enter a complete backend URL.", "an empty form is explained beside the button");

  const etag = t.server.put("/dav/quill.json", FILE);
  await page.fill('[name="url"]', `${t.server.origin}/dav/quill.json`);
  const good = await run();
  t.note(JSON.stringify(good));
  t.equal(states(good), passed(WEBDAV), "compliant WebDAV: every check passes, in an unnamed and unsaved profile");
  t.equal([good.summary, good.role], ["The connection works.", "status"], "summary in a status region");
  await shots("webdav-passed");

  await page.fill('[name="passphrase"]', "fixture passphrase 123");
  t.equal(await page.eval(() => document.querySelector("#connection-results").childElementCount), 0, "an edit clears the old results");
  t.equal(row(await run(), "Sync file"), ["Sync file", "Failed",
    "The remote file is unencrypted. Use its original settings or a new file URL."], "an encryption mismatch is reported");
  await page.fill('[name="passphrase"]', "");

  t.server.intercept = req => { delete req.headers["if-match"]; };
  const ignoring = await run();
  t.note(JSON.stringify(ignoring));
  t.equal(states(ignoring), { ...passed(WEBDAV), "Conditional writes": "Failed" }, "a server that ignores If-Match fails that check only");
  t.ok(row(ignoring, "Conditional writes")[2].includes("ignored If-Match"), "the result names the ignored header");
  await shots("webdav-ignores-if-match");
  t.server.intercept = undefined;

  await page.fill('[name="url"]', `${t.server.origin}/dav-auth/quill.json`);
  await page.fill('[name="username"]', USER);
  await page.fill('[name="password"]', "wrong password");
  const denied = await run();
  t.note(JSON.stringify(denied));
  t.equal(row(denied, "Sign-in"), ["Sign-in", "Failed", "The server refused the username or password (HTTP 401)."], "wrong credentials are reported");
  await shots("wrong-credentials");

  const remote = t.server.nextcloud.addFolder("-1", "Quill");
  await page.select('[name="backend"]', "nextcloud");
  await page.select("#folders", folder);
  await page.select('[name="tabMode"]', "all");
  await page.fill('[name="url"]', t.server.origin);
  await page.fill('[name="password"]', PASSWORD);
  await page.fill('[name="remoteFolder"]', remote);
  await page.fill('[name="tabUrl"]', `${t.server.origin}/dav-auth/tabs.json`);
  const cloud = await run();
  t.note(JSON.stringify(cloud));
  t.ok(cloud.rows.length === 12 && cloud.rows.every(([, state]) => state === "Passed"), "Nextcloud: every check passes, tab file included");
  t.equal(t.server.nextcloud.locked, false, "the account lock is released");
  await shots("nextcloud-passed");
  t.server.nextcloud.locked = true;
  t.equal(row(await run(), "Sync lock"), ["Sync lock", "Failed", "Another sync holds the lock (HTTP 423). Try again when it finishes."],
    "a held lock is reported");
  t.equal(t.server.nextcloud.locked, true, "and left to its holder");

  t.equal([t.server.get("/dav/quill.json"), t.server.files.get("/dav/quill.json").etag], [FILE, etag], "the sync file is untouched");
  t.equal([...t.server.files.keys()], ["/dav/quill.json"], "no temporary file is left and no file was created");
  t.ok(t.server.count("DELETE", "quill-probe") >= 4, "each temporary file was deleted by request");
  t.equal(t.server.nextcloud.dump(remote), [], "no bookmark was added");
  t.equal((await a.storage()).profiles ?? [], [], "nothing was saved");

  // A saved profile is tested with its stored password, which the form never shows.
  t.server.nextcloud.locked = false;
  await a.closeSettings();
  await a.saveProfile({ name: "Saved", backend: "webdav", url: `${t.server.origin}/dav-auth/saved.json`, username: USER, password: PASSWORD,
    folder, interval: 1440 });
  const settings = await a.settings();
  await settings.click("#test-connection");
  const text = await until(() => settings.eval(() => document.querySelector("#connection-results .status-line")?.textContent), "the saved profile's results");
  t.equal([text, await settings.eval(() => document.querySelector('[name="password"]').value)], ["The connection works.", ""],
    "a saved password is used while its field is blank");
  t.equal([probes(), t.server.get("/dav-auth/saved.json")], [[], undefined], "still no temporary file and no sync file");
}
