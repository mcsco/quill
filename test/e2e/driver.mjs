// Drives Quill in real, headless browsers. Chromium (Brave) uses CDP through playwright-core;
// Firefox uses the Marionette protocol directly. Both expose the same Device and Page helpers.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { copyFile, cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { workRoot } from "./build.mjs";

const PLAYWRIGHT = process.env.PLAYWRIGHT_CORE ?? "/usr/lib/node_modules/@playwright/cli/node_modules/playwright-core";
const BRAVE = process.env.QUILL_CHROMIUM ?? "/usr/bin/brave-origin";
const FIREFOX = process.env.QUILL_FIREFOX ?? "/usr/bin/firefox";
const FIREFOX_ID = "quill@quill-sync";
const FIREFOX_UUID = "11111111-2222-4333-8444-555555555555";

/** One message per program or library that this browser's run needs and cannot find. */
export function checkInstalled(browser) {
  const needed = browser === "firefox" ? [["Firefox", FIREFOX, "QUILL_FIREFOX"]]
    : [["Brave or another Chromium browser", BRAVE, "QUILL_CHROMIUM"], ["playwright-core", PLAYWRIGHT, "PLAYWRIGHT_CORE"]];
  return needed.filter(([, path]) => !existsSync(path))
    .map(([what, path, variable]) => `${what} not found at ${path}. Set ${variable} to its absolute path.`);
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function until(check, what, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      last = undefined;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

/** Fresh HOME, and no display variables: nothing can reach the real desktop or real profiles. */
function isolatedEnv(home, extra = {}) {
  const { DISPLAY, WAYLAND_DISPLAY, XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME, ...env } = process.env;
  return { ...env, HOME: home, ...extra };
}

/** Each browser leads its own process group, so only processes started here are ever signalled. */
function start(command, args, env) {
  const child = spawn(command, args, { env, stdio: "ignore", detached: true });
  child.exited = new Promise(resolve => { child.once("exit", resolve); child.once("error", resolve); });
  return child;
}
const groupAlive = child => { try { process.kill(-child.pid, 0); return true; } catch { return false; } };
async function stop(child) {
  for (let i = 0; i < 30 && groupAlive(child); i++) await sleep(100);
  if (groupAlive(child)) { process.kill(-child.pid, "SIGTERM"); await sleep(1000); }
  if (groupAlive(child)) process.kill(-child.pid, "SIGKILL");
}

// ---------------------------------------------------------------- pages

class ChromiumPage {
  constructor(page) { this.page = page; }
  goto = url => this.page.goto(url);
  url = async () => this.page.url();
  eval = (fn, ...args) => this.page.evaluate(`(${fn})(...${JSON.stringify(args)})`);
  fill = (selector, value) => this.page.fill(selector, value);
  select = async (selector, value) => { await this.page.selectOption(selector, value); };
  click = selector => this.page.click(selector);
  resize = (width, height) => this.page.setViewportSize({ width, height });
  screenshot = path => this.page.screenshot({ path, fullPage: true });
  /** Clicks and saves the file the browser downloads; returns its suggested name. */
  async download(selector, path) {
    const [download] = await Promise.all([this.page.waitForEvent("download"), this.page.click(selector)]);
    await download.saveAs(path);
    return download.suggestedFilename();
  }
  close = () => this.page.close();
}

/** Raw CDP for the action popup, which playwright does not expose. Supports eval and screenshot only. */
class TargetPage {
  constructor(address) {
    this.nextId = 0;
    this.waiting = new Map();
    this.socket = new WebSocket(address);
    this.ready = new Promise((resolve, reject) => { this.socket.onopen = resolve; this.socket.onerror = reject; });
    this.socket.onmessage = ({ data }) => {
      const { id, error, result } = JSON.parse(data);
      const entry = this.waiting.get(id);
      this.waiting.delete(id);
      if (error) entry?.reject(new Error(error.message));
      else entry?.resolve(result);
    };
    this.socket.onclose = () => { for (const entry of this.waiting.values()) entry.reject(new Error("The popup closed")); };
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.waiting.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => reject(new Error(`${method} timed out`)), 10_000).unref();
    });
  }
  async eval(fn, ...args) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate",
      { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  async screenshot(path) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    await writeFile(path, Buffer.from(data, "base64"));
  }
  close = () => this.socket.close();
}

class FirefoxPage {
  constructor(device, handle) { this.device = device; this.handle = handle; }
  async send(command, params) {
    await this.device.send("WebDriver:SwitchToWindow", { handle: this.handle, focus: true });
    return this.device.send(command, params);
  }
  goto = url => this.send("WebDriver:Navigate", { url });
  url = async () => (await this.send("WebDriver:GetCurrentURL")).value;
  async eval(fn, ...args) {
    const script = `const done = arguments[arguments.length - 1];
      Promise.resolve().then(() => (${fn})(...JSON.parse(arguments[0])))
        .then(value => done(JSON.stringify({ value })), error => done(JSON.stringify({ error: String(error) })));`;
    const { value } = await this.send("WebDriver:ExecuteAsyncScript", { script, args: [JSON.stringify(args)] });
    const result = JSON.parse(value);
    if (result.error) throw new Error(result.error);
    return result.value;
  }
  async element(selector) {
    await until(() => this.eval(css => {
      const node = document.querySelector(css);
      if (!node || node.disabled || !node.getClientRects().length) return false;
      // Marionette scrolls a control only just into view, where the sticky save bar can cover it.
      node.scrollIntoView({ block: "center" });
      return true;
    }, selector), `${selector} to be visible and enabled`);
    const { value } = await this.send("WebDriver:FindElement", { using: "css selector", value: selector });
    return { id: Object.values(value)[0] };
  }
  async fill(selector, text) {
    const element = await this.element(selector);
    await this.send("WebDriver:ElementClear", element);
    if (text) await this.send("WebDriver:ElementSendKeys", { ...element, text });
  }
  async select(selector, value) {
    await this.element(selector);
    const option = await this.send("WebDriver:FindElement",
      { using: "css selector", value: `${selector} option[value="${value}"]` });
    await this.send("WebDriver:ElementClick", { id: Object.values(option.value)[0] });
  }
  click = async selector => this.send("WebDriver:ElementClick", await this.element(selector));
  async download(selector, path) {
    const directory = join(this.device.profile, "downloads");
    const list = () => readdir(directory).catch(() => []);
    const before = new Set(await list());
    await this.click(selector);
    const name = await until(async () => {
      const added = (await list()).filter(item => !before.has(item));
      return added.length === 1 && added[0].endsWith(".html") && (await stat(join(directory, added[0]))).size && added[0];
    }, "the download");
    await copyFile(join(directory, name), path);
    return name;
  }
  resize = (width, height) => this.send("WebDriver:SetWindowRect", { width, height });
  async screenshot(path) {
    const { value } = await this.send("WebDriver:TakeScreenshot", { full: true });
    await writeFile(path, Buffer.from(value, "base64"));
  }
  close = () => this.send("WebDriver:CloseWindow");
}

// ---------------------------------------------------------------- devices

/** One isolated browser profile with Quill installed. */
class Device {
  constructor(name) { this.name = name; }

  extensionPage = file => this.newPage(`${this.base}/${file}`);

  /** The Settings page, opened once and kept. Helpers below run in its extension context. */
  async settings() {
    if (!this.settingsPage) {
      this.settingsPage = await this.extensionPage("options.html");
      await this.settingsPage.resize(1100, 900);
      await until(() => this.settingsPage.eval(() => Boolean(document.querySelector("#device").value)), "Settings to load");
    }
    return this.settingsPage;
  }
  async eval(fn, ...args) { return (await this.settings()).eval(fn, ...args); }

  // Real browser bookmarks, through the extension's own bookmarks API.
  addFolder = (title, parent) => this.eval(async (title, parent) => {
    const api = globalThis.browser ?? chrome;
    parent ??= (await api.bookmarks.getTree())[0].children.find(node => ["1", "toolbar_____"].includes(node.id)).id;
    return (await api.bookmarks.create({ parentId: parent, title })).id;
  }, title, parent);
  addBookmark = (parentId, title, url) => this.eval(async (parentId, title, url) =>
    (await (globalThis.browser ?? chrome).bookmarks.create({ parentId, title, url })).id, parentId, title, url);
  updateBookmark = (id, changes) => this.eval(async (id, changes) => {
    await (globalThis.browser ?? chrome).bookmarks.update(id, changes);
  }, id, changes);
  removeBookmark = id => this.eval(async id => { await (globalThis.browser ?? chrome).bookmarks.remove(id); }, id);
  /** Browser IDs and titles of a folder's direct children, in order. */
  children = id => this.eval(async id => (await (globalThis.browser ?? chrome).bookmarks.getChildren(id))
    .map(({ id, title, url }) => ({ id, title, url })), id);
  /** [{title, url} | {title, children}] below a folder. */
  bookmarks = id => this.eval(async id => {
    const plain = nodes => nodes.map(({ title, url, children }) => url ? { title, url } : { title, children: plain(children) });
    return plain((await (globalThis.browser ?? chrome).bookmarks.getSubTree(id))[0].children);
  }, id);

  storage = () => this.eval(() => (globalThis.browser ?? chrome).storage.local.get(null));
  /** The toolbar badge as the action API reports it. */
  badge = () => this.eval(async () => {
    const { action } = globalThis.browser ?? chrome;
    return { text: await action.getBadgeText({}), title: await action.getTitle({}) };
  });
  async closeSettings() {
    await this.settingsPage?.close();
    this.settingsPage = undefined;
  }
  permissions = () => this.eval(() => (globalThis.browser ?? chrome).permissions.getAll());

  /** Fills in the real Settings form and presses Save. Omitted settings keep the form's defaults. */
  async saveProfile(settings) {
    const page = await this.settings();
    if (await page.eval(() => !document.querySelector("#profile-actions").hidden)) await page.click("#add");
    // Backend, folder and tab mode decide which other fields are shown.
    for (const name of ["backend", "folder", "tabMode", "direction"]) {
      if (settings[name] === undefined) continue;
      const selector = `[name="${name}"]`;
      await until(() => page.eval((css, value) =>
        [...document.querySelector(css).options].some(option => option.value === value), selector, settings[name]),
      `option ${settings[name]} in ${name}`);
      await page.select(selector, settings[name]);
    }
    for (const name of ["name", "url", "username", "password", "remoteFolder", "tabUrl", "interval", "passphrase"]) {
      if (settings[name] !== undefined) await page.fill(`[name="${name}"]`, String(settings[name]));
    }
    await page.click('#profile-form button[type="submit"]');
    const status = await this.status("Profile saved.");
    if (status !== "Profile saved.") throw new Error(`${this.name}: saving failed: ${status}`);
  }

  /** Waits for a settled status line and returns its text. */
  async status(expected) {
    const page = await this.settings();
    const read = () => page.eval(() => {
      const node = document.querySelector("#status");
      return node.hidden ? "" : node.textContent;
    });
    try {
      return await until(async () => {
        const text = await read();
        return text && text !== "Syncing…" && (!expected || text === expected || await page.eval(() =>
          document.querySelector("#status").classList.contains("error"))) && text;
      }, `${this.name} status`, 30_000);
    } catch (error) {
      throw new Error(`${error.message}; Settings shows: ${JSON.stringify(await read())}`);
    }
  }

  /** Presses Sync now in Settings and returns the resulting status text. */
  async sync() {
    const page = await this.settings();
    await page.click("#sync");
    return this.status();
  }

  async popup() {
    const page = await this.extensionPage("popup.html");
    await page.resize(400, 560);
    await until(() => page.eval(() => document.querySelector("#results").childElementCount > 0), "popup to render");
    return page;
  }
}

class ChromiumDevice extends Device {
  constructor(name, extension, origins) {
    super(name);
    this.extension = extension;
    this.origins = origins;
  }

  async spawn() {
    const portFile = join(this.profile, "DevToolsActivePort");
    await rm(portFile, { force: true });
    this.child = start(BRAVE, ["--headless=new", `--user-data-dir=${this.profile}`, "--remote-debugging-port=0",
      "--no-first-run", "--password-store=basic", "--disable-component-update", "--disable-background-networking",
      "--disable-sync", "--window-size=1100,900",
      // Fixtures are on 127.0.0.1; every other host fails to resolve.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ...(this.installed ? [] : [`--load-extension=${this.extension}`]), "about:blank"], isolatedEnv(this.profile));
    const port = await until(async () => (await readFile(portFile, "utf8").catch(() => "")).split("\n")[0], "Brave to start");
    this.port = port;
    await this.attach();
  }
  async attach() {
    const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.port}`, { timeout: 15_000 });
    this.context = this.browser.contexts()[0];
    this.version = `Brave (Chromium ${this.browser.version()})`;
  }

  async launch() {
    this.profile = await mkdtemp(join(workRoot, `chromium-${this.name}-`));
    const preferences = join(this.profile, "Default", "Preferences");
    // The first start registers the extension. Then record a remembered host grant, as if the user
    // had approved the prompt before, so permissions.request() resolves without a native dialog.
    // The manifest is untouched and the permission stays inactive until Quill requests it.
    await this.spawn();
    await until(() => this.context.serviceWorkers().length, "the extension service worker");
    await this.quit();
    const data = JSON.parse(await readFile(preferences, "utf8"));
    const [id, entry] = Object.entries(data.extensions.settings).find(([, item]) => item.path === this.extension);
    entry.runtime_granted_permissions = { api: [], explicit_host: this.origins, manifest_permissions: [], scriptable_host: [] };
    await writeFile(preferences, JSON.stringify(data));
    this.base = `chrome-extension://${id}`;
    await this.spawn();
    return this;
  }

  /** Drops every debugger connection, so Chromium applies its normal worker lifetime. Browser keeps running. */
  async detach() {
    await this.browser.close();
    this.settingsPage = undefined;
    if (!groupAlive(this.child)) throw new Error("Brave exited on detach");
  }
  /** Lists targets over HTTP, which attaches to none of them. */
  targets = async () => (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
  worker = async () => (await this.targets()).find(item => item.type === "service_worker" && item.url.startsWith(this.base));

  /** Stops the extension's service worker through CDP and proves that it is gone. */
  async stopWorker() {
    const page = await this.settings();
    const session = await this.context.newCDPSession(page.page);
    const versions = new Map();
    session.on("ServiceWorker.workerVersionUpdated", event => {
      for (const item of event.versions) versions.set(item.versionId, item);
    });
    await session.send("ServiceWorker.enable");
    const version = await until(() => [...versions.values()].find(item =>
      item.scriptURL.startsWith(this.base) && item.runningStatus === "running"), "a running extension worker");
    await session.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    await until(() => versions.get(version.versionId).runningStatus === "stopped", "the worker to stop");
    await until(async () => !await this.worker(), "the worker target to disappear");
    await session.detach();
  }

  /** Runs a sync in which the browser really performs `count` calls of one bookmarks method ("move", "remove") and the
   * worker is then stopped before it sees the last result. Returns false if the sync settled before that. The pause is
   * a wrapper around that API method inside the running worker; the extension files stay as built. */
  async syncInterrupted(method, count) {
    const page = await this.settings();
    await page.eval(() => chrome.runtime.sendMessage({ type: "view" })); // wakes the worker
    const worker = await until(() => this.context.serviceWorkers().find(item => item.url().startsWith(this.base)), "the worker");
    await worker.evaluate(([method, count]) => {
      const real = chrome.bookmarks[method].bind(chrome.bookmarks);
      let calls = 0;
      globalThis.harnessHeld = false;
      chrome.bookmarks[method] = async (...args) => {
        const result = await real(...args);
        if (++calls !== count) return result;
        globalThis.harnessHeld = true;
        return new Promise(() => {});
      };
    }, [method, count]);
    await page.click("#sync");
    const settled = () => page.eval(() => document.querySelector("#status").textContent !== "Syncing…");
    const outcome = await until(async () => await worker.evaluate(() => globalThis.harnessHeld) ? "held"
      : await settled() && "settled", "the sync to pause or settle");
    await this.stopWorker(); // also discards the wrapper
    return outcome === "held";
  }

  /** What the Reload button on chrome://extensions calls. Unpacked extensions need developer mode. */
  async reload() {
    await this.closeSettings();
    const page = await this.newPage("chrome://extensions/");
    await page.eval(async id => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      await chrome.developerPrivate.reload(id, { failQuietly: true });
    }, this.base.split("//")[1]);
    await sleep(1500);
    await page.close();
  }

  /** Restarts the browser on the same profile. --load-extension reinstalls the extension at every start, which never sends
   * runtime.onStartup, so this first records it as an ordinary unpacked extension, like one added with Load unpacked. */
  async restart() {
    await this.quit();
    this.settingsPage = undefined;
    const path = join(this.profile, "Default", "Preferences");
    const data = JSON.parse(await readFile(path, "utf8"));
    data.extensions.settings[this.base.split("//")[1]].location = 4;
    data.extensions.ui = { ...data.extensions.ui, developer_mode: true };
    await writeFile(path, JSON.stringify(data));
    this.installed = true;
    await this.spawn();
  }

  /** Replaces the files of the installed extension and restarts the browser on the same profile. */
  async upgrade(directory) {
    await this.quit();
    this.settingsPage = undefined;
    await rm(this.extension, { recursive: true });
    await cp(directory, this.extension, { recursive: true });
    await this.spawn();
  }

  async newPage(url) {
    const page = new ChromiumPage(await this.context.newPage());
    page.page.on("pageerror", error => this.errors.push(String(error)));
    await page.goto(url);
    return page;
  }
  errors = [];
  openUrls = async () => this.context.pages().map(page => page.url());

  /** The real toolbar popup, opened with chrome.action.openPopup() instead of a toolbar click. */
  async toolbarPopup() {
    const targets = async () => (await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json())
      .filter(target => target.url === `${this.base}/popup.html`);
    const before = new Set((await targets()).map(target => target.id));
    await this.eval(() => chrome.action.openPopup());
    const target = await until(async () => (await targets()).find(item => !before.has(item.id)), "the toolbar popup");
    const page = new TargetPage(target.webSocketDebuggerUrl);
    await page.ready;
    return page;
  }

  /** Screenshot of the browser's own bookmark manager at the given folder. */
  async bookmarksScreenshot(folder, path) {
    const page = await this.newPage(`chrome://bookmarks/?id=${folder}`);
    await page.resize(1000, 600);
    await sleep(700);
    await page.screenshot(path);
    await page.close();
  }

  async quit() {
    const session = await this.browser.newBrowserCDPSession();
    await session.send("Browser.close").catch(() => {});
    await Promise.race([this.child.exited, sleep(5000)]);
    await stop(this.child);
  }
  close = () => this.child && groupAlive(this.child) ? this.quit().catch(() => stop(this.child)) : undefined;
}

class FirefoxDevice extends Device {
  constructor(name, extension) {
    super(name);
    this.extension = extension;
  }

  async launch() {
    this.profile = await mkdtemp(join(workRoot, `firefox-${this.name}-`));
    const prefs = {
      "marionette.port": 0,
      "extensions.webextensions.uuids": JSON.stringify({ [FIREFOX_ID]: FIREFOX_UUID }),
      // Firefox's own test pref: permissions.request() is approved without the native prompt.
      "extensions.webextOptionalPermissionPrompts": false,
      "browser.shell.checkDefaultBrowser": false,
      "browser.aboutwelcome.enabled": false,
      "datareporting.policy.dataSubmissionEnabled": false,
      "app.update.disabledForTesting": true,
      "browser.download.folderList": 2, "browser.download.dir": join(this.profile, "downloads"),
      "browser.download.useDownloadDir": true, "browser.download.always_ask_before_handling_new_types": false,
      // Everything except the loopback fixtures goes to a dead proxy: no outside traffic.
      "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 9,
      "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 9,
    };
    await writeFile(join(this.profile, "user.js"), Object.entries(prefs)
      .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(""));
    this.child = start(FIREFOX, ["--headless", "--marionette", "--no-remote", "--profile", this.profile],
      // Needed to open moz-extension:// pages through Marionette.
      isolatedEnv(this.profile, { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" }));
    const port = await until(async () =>
      Number(await readFile(join(this.profile, "MarionetteActivePort"), "utf8").catch(() => 0)), "Firefox to start", 40_000);
    await this.connect(port);
    const { capabilities } = await this.send("WebDriver:NewSession", { capabilities: { alwaysMatch: {} } });
    this.version = `Firefox ${capabilities.browserVersion}`;
    await this.send("WebDriver:SetTimeouts", { script: 30_000, pageLoad: 30_000, implicit: 0 });
    await this.send("Addon:Install", { path: this.extension, temporary: true });
    this.base = `moz-extension://${FIREFOX_UUID}`;
    return this;
  }

  /** Marionette framing: "<byte length>:<JSON>", messages are [type, id, command|error, params|result]. */
  async connect(port) {
    this.waiting = new Map();
    this.nextId = 0;
    let buffer = Buffer.alloc(0);
    await new Promise((resolve, reject) => {
      this.socket = connect(port, "127.0.0.1");
      this.socket.on("error", reject);
      this.socket.on("close", () => { for (const entry of this.waiting.values()) entry.reject(new Error("Firefox disconnected")); });
      this.socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (true) {
          const colon = buffer.indexOf(58);
          const length = Number(buffer.subarray(0, colon));
          if (colon < 0 || buffer.length < colon + 1 + length) return;
          const message = JSON.parse(buffer.subarray(colon + 1, colon + 1 + length));
          buffer = buffer.subarray(colon + 1 + length);
          if (!Array.isArray(message)) { resolve(); continue; }
          const [, id, error, result] = message;
          const entry = this.waiting.get(id);
          this.waiting.delete(id);
          if (error) entry?.reject(new Error(`${entry.command}: ${error.error}: ${error.message}`));
          else entry?.resolve(result);
        }
      });
    });
  }
  send(command, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.waiting.set(id, { command, resolve, reject });
      const body = JSON.stringify([0, id, command, params]);
      this.socket.write(`${Buffer.byteLength(body)}:${body}`);
    });
  }

  async newPage(url) {
    // The current window may have been closed, and NewWindow needs a live one.
    const [live] = await this.send("WebDriver:GetWindowHandles");
    await this.send("WebDriver:SwitchToWindow", { handle: live, focus: false });
    const { handle } = await this.send("WebDriver:NewWindow", { type: "tab", focus: true });
    const page = new FirefoxPage(this, handle);
    await page.goto(url);
    return page;
  }
  /** Installs another build over the running temporary add-on: same ID, same profile, no restart. */
  async upgrade(directory) {
    await this.closeSettings();
    this.extension = directory;
    await this.send("Addon:Install", { path: directory, temporary: true });
  }
  async openUrls() {
    const urls = [];
    for (const handle of await this.send("WebDriver:GetWindowHandles")) {
      urls.push(await new FirefoxPage(this, handle).url());
    }
    return urls;
  }

  /** Like the Chromium version, but the sync ends because the call after which it stops reports an error: Marionette
   * cannot stop a background page on demand. The browser has performed that call. */
  async syncInterrupted(method, count) {
    await this.eval(async (method, count) => {
      // Kept on the background page: globals of one Marionette script are not visible to the next.
      const background = await browser.runtime.getBackgroundPage();
      const { bookmarks } = background.browser;
      const real = bookmarks[method];
      let calls = 0;
      bookmarks[method] = async (...args) => {
        const result = await real.apply(bookmarks, args);
        if (++calls === count) throw new Error("Interrupted by the harness.");
        return result;
      };
      background.harnessRestore = () => { bookmarks[method] = real; };
    }, method, count);
    const status = await this.sync();
    await this.eval(async () => (await browser.runtime.getBackgroundPage()).harnessRestore());
    return status === "Interrupted by the harness.";
  }

  /** Firefox's Library window is not capturable here: render the bookmarks API's answer instead. */
  async bookmarksScreenshot(folder, path) {
    const page = await this.extensionPage("popup.html");
    await page.eval(async id => {
      const [root] = await browser.bookmarks.getSubTree(id);
      const render = node => {
        const item = document.createElement("li");
        item.textContent = node.url ? `${node.title} — ${node.url}` : `[${node.title}]`;
        if (node.children) {
          const list = document.createElement("ul");
          list.append(...node.children.map(render));
          item.append(list);
        }
        return item;
      };
      const heading = document.createElement("h2");
      heading.textContent = "Harness dump of browser.bookmarks.getSubTree()";
      document.body.className = "";
      document.body.replaceChildren(heading, render(root));
    }, folder);
    await page.screenshot(path);
    await page.close();
  }

  async close() {
    if (!this.child || !groupAlive(this.child)) return;
    if (this.socket) this.send("Marionette:Quit", { flags: ["eForceQuit"] }).catch(() => {});
    await Promise.race([this.child.exited, sleep(5000)]);
    this.socket?.destroy();
    await stop(this.child);
  }
}

/** Create a device without starting it, so the caller can always close it. */
export function createDevice(browser, name, extension) {
  return browser === "firefox" ? new FirefoxDevice(name, extension)
    : new ChromiumDevice(name, extension, ["http://127.0.0.1/*"]);
}
