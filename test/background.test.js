import assert from "node:assert/strict";
import test from "node:test";
import { validateProfile } from "../extension/model.js";

function event() {
  return { addListener(listener) { this.listener = listener; } };
}

// Chromium returns stored objects with their property names sorted.
function stored(value) {
  if (Array.isArray(value)) return value.map(stored);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stored(value[key])]));
}

test("background coalesces syncs, serves views during network waits, and cleans orphaned state", async () => {
  const primary = validateProfile({
    id: "primary", name: "Primary", backend: "webdav", url: "https://primary.test/a.json",
    username: "me", password: "app password", direction: "push", interval: 15, paused: false,
    folder: "", remoteFolder: "", tabMode: "all", selectedTabs: [], passphrase: "shared passphrase",
  });
  const secondary = { ...primary, id: "secondary", name: "Secondary", url: "https://secondary.test/b.json",
    tabUrl: "https://secondary.test/b.json", passphrase: "" };
  const state = {
    profiles: [primary, secondary],
    device: { id: "test", name: "Test device" },
    "state:orphan": { base: [] },
  };
  const alarms = new Map([["quill:orphan", { name: "quill:orphan", periodInMinutes: 15 }]]);
  const origins = new Set(["https://primary.test/*", "https://secondary.test/*", "https://unused.test/*"]);
  const api = {
    runtime: { id: "quill", onMessage: event(), onInstalled: event(), onStartup: event() },
    alarms: {
      onAlarm: event(),
      getAll: async () => [...alarms.values()],
      get: async name => alarms.get(name),
      clear: async name => alarms.delete(name),
      create: async (name, details) => alarms.set(name, { name, ...details }),
    },
    permissions: {
      getAll: async () => ({ origins: [...origins] }),
      contains: async request => request.origins.every(origin => origins.has(origin)),
      remove: async request => request.origins.forEach(origin => origins.delete(origin)),
    },
    storage: {
      local: {
        get: async keys => {
          if (keys === null) return stored(state);
          const names = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(names.map(key => [key, stored(state[key])]));
        },
        set: async changes => Object.assign(state, structuredClone(changes)),
        remove: async keys => { for (const key of Array.isArray(keys) ? keys : [keys]) delete state[key]; },
      },
    },
    tabs: { query: async () => [] },
  };
  let releasing;
  const gate = new Promise(resolve => { releasing = resolve; });
  let started;
  const begin = new Promise(resolve => { started = resolve; });
  let reads = 0;
  const previousFetch = globalThis.fetch;
  globalThis.browser = api;
  globalThis.fetch = async (url, init) => {
    if (url.startsWith("https://nextcloud.test/")) {
      return Response.json({ status: "success", data: [{ id: 10, title: "Quill" }] });
    }
    if (url.startsWith("https://primary.test") && init.method === "GET") {
      reads++;
      started();
      await gate;
    }
    return init.method === "GET" ? new Response(null, { status: 404 }) : new Response(null, { status: 204 });
  };

  try {
    await import("../extension/background.js");
    await api.runtime.onInstalled.listener();
    assert.equal(state.storageVersion, 2);
    assert(!alarms.has("quill:orphan"));
    assert(!state["state:orphan"]);
    assert(!origins.has("https://unused.test/*"));

    function send(message) {
      return new Promise(resolve => api.runtime.onMessage.listener(message, { id: "quill" }, resolve));
    }
    const first = send({ type: "sync", id: "primary" });
    await begin;
    const coalesced = send({ type: "sync", id: "primary" });
    const view = (await send({ type: "view", settings: true })).value;
    assert.equal(view.profiles[0].status.syncing, true);
    assert.equal(view.profiles[0].profile.password, undefined);
    assert.equal(view.profiles[0].profile.passphrase, undefined);
    assert.equal(view.profiles[0].profile.hasPassword, true);
    assert.equal(view.profiles[0].profile.hasPassphrase, true);
    const independent = await send({ type: "sync", id: "secondary" });
    assert.equal(independent.value.error, "");
    // A save waits behind the running sync. Folder discovery remains available
    // and retains a newly granted origin until the profile can be saved.
    const saved = send({ type: "save", profile: { ...primary, name: "Renamed", password: "", passphrase: "" } });
    origins.add("https://nextcloud.test/*");
    const discovery = await send({ type: "findFolders", profile: {
      url: "https://nextcloud.test", username: "me", password: "app password",
    } });
    assert.deepEqual(discovery.value.folders, [{ id: "10", label: "Quill" }]);
    assert(origins.has("https://nextcloud.test/*"));
    releasing();
    assert.deepEqual(await first, await coalesced);
    assert.equal(reads, 1);

    const updated = (await saved).value;
    assert.equal(updated.hasPassword, true);
    assert.equal(updated.hasPassphrase, true);
    assert(!origins.has("https://nextcloud.test/*"));
    assert.equal(state.profiles[0].password, primary.password);
    assert.equal(state.profiles[0].passphrase, primary.passphrase);
    const removed = await send({ type: "remove", id: "primary" });
    assert.equal(removed.error, undefined);
    assert(!alarms.has("quill:primary"));
    assert(!origins.has("https://primary.test/*"));
    assert(origins.has("https://secondary.test/*"));
  } finally {
    releasing();
    delete globalThis.browser;
    globalThis.fetch = previousFetch;
  }
});

const bookmark = name => ({ title: name, url: `https://example.test/${name}` });
const davProfile = validateProfile({
  id: "p", name: "P", backend: "webdav", url: "https://dav.test/a.json",
  username: "me", password: "app password", direction: "both", interval: 15, paused: false,
  folder: "folder", remoteFolder: "", tabMode: "off", selectedTabs: [], passphrase: "",
});

// Browser and WebDAV fixture. `start` loads a fresh module instance, like a restarted worker.
let instance = 0;
function fixture(state, children = []) {
  const session = {};
  const server = { body: undefined, version: 0, down: false, statuses: [], conditions: [] };
  const badge = { text: "" };
  const reads = [];
  const writes = [];
  const list = keys => Array.isArray(keys) ? keys : [keys];
  const area = (data, log = { reads: [], writes: [] }) => ({
    get: async keys => {
      if (keys === null) return stored(data);
      log.reads.push(...list(keys));
      return Object.fromEntries(list(keys).filter(key => key in data).map(key => [key, stored(data[key])]));
    },
    set: async changes => {
      log.writes.push(...Object.keys(changes));
      Object.assign(data, structuredClone(changes));
    },
    remove: async keys => { for (const key of list(keys)) delete data[key]; },
  });
  let created = 0;
  const calls = { platform: 0 };
  const api = {
    runtime: { id: "quill", onMessage: event(), onInstalled: event(), onStartup: event(),
      getPlatformInfo: async () => { calls.platform++; return {}; } },
    alarms: { onAlarm: event(), getAll: async () => [], get: async () => undefined, clear: async () => true, create: async () => {} },
    permissions: { getAll: async () => ({ origins: [] }), contains: async () => true, remove: async () => true },
    storage: { local: area(state, { reads, writes }), session: area(session) },
    action: {
      setBadgeText: async ({ text }) => { badge.text = text; },
      setBadgeBackgroundColor: async () => {},
      setTitle: async ({ title }) => { badge.title = title; },
    },
    tabs: { query: async () => [] },
    bookmarks: {
      getSubTree: async id => [structuredClone({ id, parentId: "root", children })],
      getChildren: async () => structuredClone(children),
      getTree: async () => [{ id: "root", children: [{ id: "folder", parentId: "root", children: structuredClone(children) },
        { id: "elsewhere", parentId: "root", children: [] }] }],
      onCreated: event(), onRemoved: event(), onChanged: event(), onMoved: event(),
      // "folder" is the synced folder and "elsewhere" a sibling, both below "root".
      get: async id => [{ id, ...(id !== "root" && { parentId: ["folder", "elsewhere"].includes(id) ? "root" : "folder" }) }],
      create: async node => {
        const item = { ...node, id: `new${++created}` };
        children.push(item);
        return item;
      },
    },
  };
  async function fetcher(_url, init) {
    if (server.gate) await server.gate;
    if (server.down) return new Response(null, { status: 500 });
    const headers = { ETag: `"v${server.version}"` };
    let response;
    if (init.method === "PUT") {
      await server.beforePut?.();
      server.body = new TextDecoder().decode(init.body);
      response = new Response(null, { status: 204, headers: { ETag: `"v${++server.version}"` } });
    } else {
      const condition = init.headers["If-None-Match"];
      server.conditions.push(condition);
      response = server.body === undefined ? new Response(null, { status: 404 })
        : condition === headers.ETag ? new Response(null, { status: 304 }) : new Response(server.body, { headers });
    }
    server.statuses.push(response.status);
    return response;
  }
  async function start() {
    globalThis.browser = api;
    globalThis.fetch = fetcher;
    await import(`../extension/background.js?instance=${++instance}`);
    return async (type, details = {}) => {
      const response = await new Promise(resolve =>
        api.runtime.onMessage.listener({ type, ...details }, { id: "quill" }, resolve));
      if (response.error) throw new Error(response.error);
      return response.value;
    };
  }
  return { api, state, session, server, badge, reads, writes, children, calls, start };
}

function backgroundTest(name, work) {
  test(name, async context => {
    const previousFetch = globalThis.fetch;
    try {
      await work(context);
    } finally {
      delete globalThis.browser;
      globalThis.fetch = previousFetch;
    }
  });
}

const legacyState = () => ({
  storageVersion: 1, profiles: [davProfile], device: { id: "A", name: "Desk" },
  "state:p": {
    base: [bookmark("one")], pending: { local: [bookmark("one")], localTarget: [bookmark("two")] },
    backup: { createdAt: 5, browser: [bookmark("old")], server: [] },
    review: null, devices: [], fileSeen: true, revision: 0, syncedAt: 9, error: "",
  },
});

backgroundTest("migration splits version 1 state without losing the base, journal, or backup", async context => {
  // Holds back the sync that follows a browser start.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const original = legacyState()["state:p"];
  const f = fixture(legacyState());
  const send = await f.start();
  // Status and backups are available before migration.
  const early = (await send("view")).profiles[0].status;
  assert.deepEqual([early.hasBackup, early.backups, early.tabsTruncated], [true, [5], null]);
  assert.deepEqual(await send("backup", { id: "p" }), original.backup);

  await f.api.runtime.onInstalled.listener();
  assert.equal(f.state.storageVersion, 2);
  assert.deepEqual(f.state["base:p"], original.base);
  assert.deepEqual(f.state["pending:p"], original.pending);
  assert.deepEqual(f.state["backups:p"], [original.backup]);
  assert.deepEqual(f.state["state:p"],
    { review: null, devices: [], fileSeen: true, revision: 0, syncedAt: 9, error: "", bookmarkCount: 1, backupTimes: [5], reviewedTimes: [] });
  assert.deepEqual(await send("backup", { id: "p" }), original.backup);
  assert.deepEqual(await send("backup", { id: "p", createdAt: 5 }), original.backup);
  assert.equal(await send("backup", { id: "p", createdAt: 6 }), null);
  await assert.rejects(send("backup", { id: "p", createdAt: "5" }), /Invalid backup date/);
  const migrated = structuredClone(f.state);
  await f.api.runtime.onStartup.listener();
  assert.deepEqual(f.state, migrated);
});

backgroundTest("a sync that starts before migration keeps the saved base", async context => {
  // Holds back the sync that follows a browser start.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(legacyState(), [{ id: "1", ...bookmark("one") }]);
  delete f.state["state:p"].pending;
  // The other device deleted "one". Without the base, a first-sync merge would restore it.
  f.server.body = JSON.stringify({ format: "quill", version: 1, bookmarks: [], devices: [] });
  f.api.bookmarks.remove = async () => { f.children.length = 0; };
  const send = await f.start();
  f.api.alarms.onAlarm.listener({ name: "quill:p" });
  await f.api.runtime.onStartup.listener();
  // Joins the scheduled sync if it is still running.
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.deepEqual(f.children, []);
  assert.deepEqual(f.state["base:p"], []);
  assert.equal(f.state["backups:p"].length, 2);
  assert.equal(f.state["state:p"].backupTimes[1], 5);
  assert(!("base" in f.state["state:p"]));
});

backgroundTest("checkpoints write only changed parts and view reads only the small state", async () => {
  const f = fixture({ profiles: [davProfile] }, [{ id: "1", ...bookmark("one") }]);
  const send = await f.start();
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.deepEqual(f.state["base:p"], [bookmark("one")]);
  assert.equal(f.state["pending:p"], null);

  f.writes.length = 0;
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert(!f.writes.some(key => /^(base|pending|backups):/.test(key)));

  f.children.push({ id: "2", ...bookmark("two") });
  f.writes.length = 0;
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.equal(f.writes.filter(key => key === "base:p").length, 1);
  assert(!f.writes.includes("backups:p"));

  f.reads.length = 0;
  await send("view", { settings: true });
  assert(f.reads.includes("state:p"));
  assert(!f.reads.some(key => /^(base|pending|backups):/.test(key)));
});

backgroundTest("the server cache survives a worker restart and is cleared by a save", async () => {
  const f = fixture({ profiles: [davProfile] }, [{ id: "1", ...bookmark("one") }]);
  let send = await f.start();
  await send("sync", { id: "p" });
  // Stored as text, so the property order of cached trees survives.
  assert.equal(typeof f.session["cache:p"], "string");

  send = await f.start();
  f.server.statuses.length = f.server.conditions.length = 0;
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.deepEqual(f.server.conditions, ['"v1"']);
  assert.deepEqual(f.server.statuses, [304]);

  await send("save", { profile: { ...davProfile, password: "", passphrase: "" } });
  assert.deepEqual(f.session, {});
  assert.deepEqual(f.state["base:p"], [bookmark("one")]);

  // A full session area leaves the sync working without a cache.
  f.api.storage.session.set = async () => { throw new Error("quota"); };
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.deepEqual(f.session, {});
  send = await f.start();
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.equal(f.server.conditions.at(-1), undefined);
});

backgroundTest("a worker restart with unchanged tabs costs one conditional read and no write", async () => {
  const f = fixture({ profiles: [{ ...davProfile, folder: "", tabMode: "all" }] });
  f.api.tabs.query = async () => [bookmark("open")];
  let send = await f.start();
  assert.equal((await send("sync", { id: "p" })).error, "");
  send = await f.start();
  f.server.statuses.length = 0;
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.deepEqual(f.server.statuses, [304]);
});

backgroundTest("a deletion approval survives a worker restart after the review", async () => {
  const f = fixture({ profiles: [{ ...davProfile, direction: "push" }] });
  const children = ["a", "b", "c", "d", "e"].map(bookmark);
  f.server.body = JSON.stringify({ format: "quill", version: 1, bookmarks: [{ title: "Work", children }], devices: [] });
  let send = await f.start();
  const { error, review } = await send("sync", { id: "p" });
  assert.match(error, /would remove many/);
  send = await f.start();
  assert.equal((await send("sync", { id: "p", approval: review.token })).error, "");
  assert.deepEqual(f.server.statuses, [200, 304, 204]);
  assert.deepEqual(JSON.parse(f.server.body).bookmarks, []);
});

backgroundTest("changing the bookmark scope resets the base but keeps backups", async () => {
  const f = fixture(legacyState());
  const send = await f.start();
  await send("save", { profile: { ...davProfile, folder: "other", password: "", passphrase: "" } });
  assert.equal(f.state["base:p"], null);
  assert.equal(f.state["pending:p"], null);
  assert.equal(f.state["backups:p"].length, 1);
  assert.equal((await send("view")).profiles[0].status.syncedAt, undefined);
});

backgroundTest("the badge follows sync failures and removal deletes every profile key", async context => {
  // Holds back the sync that follows a browser start.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({ profiles: [davProfile] }, [{ id: "1", ...bookmark("one") }]);
  let send = await f.start();
  f.server.down = true;
  assert.match((await send("sync", { id: "p" })).error, /HTTP 500/);
  assert.equal(f.badge.text, "!");
  f.badge.text = "";
  send = await f.start();
  await f.api.runtime.onStartup.listener();
  assert.equal(f.badge.text, "!");

  f.server.down = false;
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.equal(f.badge.text, "");

  f.state["state:p"].review = { token: "x" };
  await f.api.runtime.onStartup.listener();
  assert.equal(f.badge.text, "!");
  await send("remove", { id: "p" });
  assert.equal(f.badge.text, "");
  assert.deepEqual(Object.keys(f.state).filter(key => key.endsWith(":p")), []);
  assert.deepEqual(f.session, {});
});

backgroundTest("a running sync calls an extension API periodically and stops when it settles", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const f = fixture({ profiles: [davProfile] }, [{ id: "1", ...bookmark("one") }]);
  const send = await f.start();
  let release;
  f.server.gate = new Promise(resolve => { release = resolve; });
  const syncing = send("sync", { id: "p" });
  while (!(await send("view")).profiles[0].status.syncing) await new Promise(setImmediate);
  context.mock.timers.tick(45_000);
  assert.equal(f.calls.platform, 2);
  release();
  assert.equal((await syncing).error, "");
  context.mock.timers.tick(60_000);
  assert.equal(f.calls.platform, 2);
});

backgroundTest("status lists refused URLs, a later success clears the badge, and a save clears the list", async () => {
  const profile = validateProfile({ ...davProfile, backend: "nextcloud", url: "https://cloud.test", remoteFolder: "10" });
  const refused = bookmark("refused");
  const f = fixture({ profiles: [profile] }, [{ id: "1", ...refused }]);
  const send = await f.start();
  globalThis.fetch = async url => url.includes("/bookmark?")
    ? Response.json({ status: "error", data: ["Failed to parse URL"] }, { status: 400 })
    : Response.json({ status: "success", data: url.includes("/hash") ? "0".repeat(64) : [] });
  const status = async () => (await send("view")).profiles[0].status;
  assert.deepEqual((await status()).refused, []);

  const failed = await send("sync", { id: "p" });
  assert.match(failed.error, /HTTP 400\. Bookmark: /);
  assert.deepEqual(failed.refused, [refused.url]);
  assert.equal(f.badge.text, "!");
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert.equal(f.badge.text, "");
  assert.deepEqual((await status()).refused, [refused.url]);
  assert.equal(f.children.length, 1);

  await send("save", { profile: { ...profile, password: "", passphrase: "" } });
  assert.deepEqual((await status()).refused, []);
  assert.match((await send("sync", { id: "p" })).error, /HTTP 400/);
});

backgroundTest("a bookmark change in a synced folder syncs once after a quiet period", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  // Lets the folder lookup run, then waits for any sync it started.
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
    while ((await send("view")).profiles.some(item => item.status.syncing)) await new Promise(setImmediate);
  };
  const profiles = [davProfile, { ...davProfile, id: "pull", url: "https://dav.test/b.json", tabUrl: "https://dav.test/b.json",
    folder: "elsewhere", direction: "pull" }];
  const f = fixture({ profiles }, [{ id: "1", ...bookmark("one") }]);
  const send = await f.start();
  const { onCreated, onRemoved, onMoved } = f.api.bookmarks;

  // A burst of edits restarts the wait, and only the profile whose folder holds the change syncs.
  onCreated.listener("2", { id: "2", parentId: "folder" });
  await settle();
  context.mock.timers.tick(4000);
  onRemoved.listener("2", { parentId: "folder" });
  await settle();
  context.mock.timers.tick(4000);
  await settle();
  assert.deepEqual(f.server.statuses, []);
  context.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(f.server.statuses, [404, 204]);
  assert.equal(f.state["state:p"].error, "");
  assert.equal(f.state["state:pull"], undefined);

  // A change outside every synced folder, or inside a receive-only one, does not start a sync.
  onCreated.listener("9", { id: "9", parentId: "elsewhere" });
  onMoved.listener("9", { parentId: "root", oldParentId: "elsewhere" });
  await settle();
  context.mock.timers.tick(10_000);
  await settle();
  assert.equal(f.server.statuses.length, 2);

  // Changes during a sync that succeeds are that sync's own writes.
  let release;
  f.server.gate = new Promise(resolve => { release = resolve; });
  const syncing = send("sync", { id: "p" });
  while (!(await send("view")).profiles[0].status.syncing) await new Promise(setImmediate);
  onCreated.listener("3", { id: "3", parentId: "folder" });
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
  release();
  f.server.gate = undefined;
  assert.equal((await syncing).error, "");
  const after = f.server.statuses.length;
  context.mock.timers.tick(10_000);
  await settle();
  assert.equal(f.server.statuses.length, after);

  // After a sync that fails, the change may have been the user's, so try again.
  f.server.gate = new Promise(resolve => { release = resolve; });
  f.server.down = true;
  const failing = send("sync", { id: "p" });
  while (!(await send("view")).profiles[0].status.syncing) await new Promise(setImmediate);
  onCreated.listener("4", { id: "4", parentId: "folder" });
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
  release();
  f.server.gate = undefined;
  assert.match((await failing).error, /HTTP 500/);
  f.server.down = false;
  const failed = f.server.statuses.length;
  context.mock.timers.tick(5000);
  await settle();
  assert(f.server.statuses.length > failed);
  assert.equal(f.state["state:p"].error, "");

  // Sync now covers a change that is still waiting, so no second sync follows.
  onCreated.listener("5", { id: "5", parentId: "folder" });
  await settle();
  assert.equal((await send("sync", { id: "p" })).error, "");
  let count = f.server.statuses.length;
  context.mock.timers.tick(10_000);
  await settle();
  assert.equal(f.server.statuses.length, count);

  // A bookmark the user adds while a sync is uploading is sent by a follow-up sync.
  f.children.push({ id: "5", ...bookmark("five") });
  f.server.beforePut = async () => {
    f.server.beforePut = undefined;
    f.children.push({ id: "6", ...bookmark("six") });
    onCreated.listener("6", { id: "6", parentId: "folder" });
    for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
  };
  assert.equal((await send("sync", { id: "p" })).error, "");
  assert(f.server.body.includes("example.test/five") && !f.server.body.includes("example.test/six"));
  context.mock.timers.tick(5000);
  await settle();
  assert(f.server.body.includes("example.test/six"));

  // Switching to receive-only before the wait ends cancels the sync, which would have removed the new bookmark.
  f.children.push({ id: "7", ...bookmark("seven") });
  onCreated.listener("7", { id: "7", parentId: "folder" });
  await settle();
  await send("save", { profile: { ...davProfile, direction: "pull", password: "", passphrase: "" } });
  count = f.server.statuses.length;
  context.mock.timers.tick(10_000);
  await settle();
  assert.equal(f.server.statuses.length, count);
  assert(f.children.some(node => node.id === "7"));
});

backgroundTest("a browser start syncs each profile that is not paused, and an update syncs none", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const profile = (id, paused) => ({ ...davProfile, id, paused, folder: "", tabMode: "all",
    url: `https://dav.test/${id}.json`, tabUrl: `https://dav.test/${id}.json` });
  const f = fixture({ profiles: [profile("broken", false), profile("paused", true), profile("fine", false)] });
  const send = await f.start();
  const reads = [];
  const fetcher = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.method === "GET") reads.push(url);
    if (url.includes("broken")) throw new TypeError("offline");
    return fetcher(url, init);
  };
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
    while ((await send("view")).profiles.some(item => item.status.syncing)) await new Promise(setImmediate);
  };
  await f.api.runtime.onInstalled.listener();
  context.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(reads, []);

  await f.api.runtime.onStartup.listener();
  await settle();
  assert.deepEqual(reads, []);
  context.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(reads, ["https://dav.test/broken.json", "https://dav.test/fine.json"]);
  assert.match(f.state["state:broken"].error, /Could not reach/);
  assert.equal(f.state["state:fine"].error, "");
  assert.equal(f.state["state:paused"], undefined);
});

// A server for the connection test. `ignore` names conditional headers that it does not honour.
async function connectionServer({ files = {}, ignore = [], status = () => undefined, weak = false } = {}) {
  const f = fixture({ profiles: [davProfile] });
  const send = await f.start();
  const stored = new Map(Object.entries(files).map(([path, body]) => [path, { body, etag: '"seed"' }]));
  const requests = [];
  let version = 0;
  let locked = false;
  globalThis.fetch = async (address, init) => {
    const { pathname } = new URL(address);
    const { method } = init;
    requests.push({ method, pathname, headers: init.headers });
    const forced = status(method, pathname, requests);
    if (forced instanceof Error) throw forced;
    if (forced) return new Response(null, { status: forced });
    if (pathname.includes("/rest/v2/")) {
      if (pathname.endsWith("/lock")) {
        if (method === "POST" && locked) return new Response(null, { status: 423 });
        locked = method === "POST";
        return Response.json({ status: "success" });
      }
      return Response.json({ status: "success", data: [{ id: 10, title: "Quill", children: [{ id: 11, title: "Home" }] }] });
    }
    const file = stored.get(pathname);
    if (method === "GET") {
      return file ? new Response(file.body, { headers: { ETag: (weak ? "W/" : "") + file.etag } }) : new Response(null, { status: 404 });
    }
    if (method === "DELETE") return new Response(null, { status: stored.delete(pathname) ? 204 : 404 });
    const none = !ignore.includes("If-None-Match") && init.headers["If-None-Match"];
    const match = !ignore.includes("If-Match") && init.headers["If-Match"];
    if ((none && file) || (match && match !== file?.etag)) return new Response(null, { status: 412 });
    stored.set(pathname, { body: init.body, etag: `"v${++version}"` });
    return new Response(null, { status: 201 });
  };
  const before = structuredClone(f.state);
  return { f, requests, stored, locked: () => locked,
    async test(changes = {}) {
      const results = await send("testConnection", { profile: { ...davProfile, name: "", password: "", folder: "", ...changes } });
      // Nothing was saved, no temporary file is left, and the real file was only read.
      assert.deepEqual(f.state, before);
      assert.deepEqual([...stored.keys()], Object.keys(files));
      for (const { method, pathname } of requests) {
        assert(method === "GET" || pathname.endsWith("/lock") || /\.quill-probe-[0-9a-f-]{36}$/.test(pathname), `${method} ${pathname}`);
      }
      return Object.fromEntries(results.map(({ name, state, detail }) => [name, [state, detail]]));
    } };
}
const states = results => Object.fromEntries(Object.entries(results).map(([name, [state]]) => [name, state]));
const quillFile = JSON.stringify({ format: "quill", version: 1, bookmarks: [bookmark("one")], devices: [] });
const allPassed = { Server: "passed", "Sign-in": "passed", "Sync file": "passed", "Write access": "passed",
  ETag: "passed", "Conditional writes": "passed", Cleanup: "passed" };

backgroundTest("the connection test passes on a compliant server and uses the saved password", async () => {
  const server = await connectionServer({ files: { "/a.json": quillFile } });
  const results = await server.test();
  assert.deepEqual(states(results), allPassed);
  assert.equal(results["Sync file"][1], "Found a Quill file without encryption.");
  assert.equal(results["Conditional writes"][1], "The server honours conditional writes.");
  assert(server.requests.every(item => item.headers.Authorization === `Basic ${btoa("me:app password")}`));
  assert.deepEqual(server.requests.map(item => item.method), ["GET", "GET", "PUT", "GET", "GET", "PUT", "PUT", "GET", "PUT", "GET", "GET", "DELETE"]);
  assert(server.requests.every(item => item.pathname !== "/a.json" || item.method === "GET"));
  assert.match(server.requests.at(-1).pathname, /\.quill-probe-/);
  assert.deepEqual([...server.stored.keys()], ["/a.json"]);

  // The saved password belongs to one account, so another address or username does not get it.
  await assert.rejects(server.test({ url: "https://other.test/a.json" }), /app password/);
  assert.equal(server.requests.length, 12);
  server.f.api.permissions.contains = async () => false;
  await assert.rejects(server.test(), /Grant access/);
});

backgroundTest("the connection test reports a server that ignores conditional headers", async () => {
  let results = await (await connectionServer({ ignore: ["If-None-Match"] })).test();
  assert.deepEqual(states(results), { ...allPassed, "Conditional writes": "failed" });
  assert.match(results["Conditional writes"][1], /ignored If-None-Match and overwrote an existing file\. Devices/);
  assert.match(results["Sync file"][1], /will create it/);
  results = await (await connectionServer({ ignore: ["If-Match"] })).test();
  assert.deepEqual(states(results), { ...allPassed, "Conditional writes": "failed" });
  assert.match(results["Conditional writes"][1], /ignored If-Match and accepted an outdated write\. Devices/);
  results = await (await connectionServer({ weak: true })).test();
  assert.deepEqual(states(results), { ...allPassed, ETag: "failed", "Conditional writes": "skipped" });
});

backgroundTest("the connection test explains refused credentials, redirects, and an unreachable server", async () => {
  const later = { "Sync file": "skipped", "Write access": "skipped", ETag: "skipped", "Conditional writes": "skipped" };
  let server = await connectionServer({ status: () => 401 });
  let results = await server.test();
  assert.deepEqual(states(results), { Server: "passed", "Sign-in": "failed", ...later });
  assert.equal(results["Sign-in"][1], "The server refused the username or password (HTTP 401).");
  assert.equal(server.requests.length, 1);
  results = await (await connectionServer({ status: () => 302 })).test();
  assert.deepEqual(states(results), { Server: "failed", "Sign-in": "skipped", ...later });
  assert.match(results.Server[1], /redirected/);
  results = await (await connectionServer({ status: () => new TypeError("offline") })).test();
  assert.match(results.Server[1], /Could not reach the backend/);
});

backgroundTest("the connection test reports a missing folder, a foreign file, and encryption mismatches", async () => {
  let results = await (await connectionServer({ status: method => method === "PUT" ? 409 : undefined })).test();
  assert.deepEqual(states(results), { Server: "passed", "Sign-in": "passed", "Sync file": "skipped", "Write access": "failed",
    ETag: "skipped", "Conditional writes": "skipped" });
  assert.match(results["Write access"][1], /folder for this file does not exist \(HTTP 409\)/);

  // A failed file check does not stop the independent ones.
  for (const [body, passphrase, message] of [
    ["<html>", "", /invalid JSON/], ['{"a":1}', "", /incompatible/],
    [quillFile, "long enough passphrase", /remote file is unencrypted/],
    ['{"format":"quill-aes-gcm"}', "", /requires its encryption passphrase/],
  ]) {
    const server = await connectionServer({ files: { "/a.json": body } });
    results = await server.test({ passphrase });
    assert.deepEqual(states(results), { ...allPassed, "Sync file": "failed" });
    assert.match(results["Sync file"][1], message);
    assert.equal(server.stored.get("/a.json").body, body);
  }
  // A receive-only profile never writes, so nothing is written for it.
  const receiving = await connectionServer({ files: { "/a.json": quillFile } });
  assert.equal(states(await receiving.test({ direction: "pull" }))["Write access"], "skipped");
  assert.deepEqual(receiving.requests.map(item => item.method), ["GET"]);
});

backgroundTest("the connection test deletes only a temporary file it has verified as its own", async () => {
  // A step fails without an answer after the file was created.
  let server = await connectionServer({ status: (method, _path, requests) =>
    method === "PUT" && requests.filter(item => item.method === "PUT").length === 2 ? new TypeError("offline") : undefined });
  let results = await server.test();
  assert.deepEqual([results["Conditional writes"][0], results.Cleanup[0]], ["failed", "passed"]);
  assert.match(results["Conditional writes"][1], /did not finish/);
  // The answer to the first write is lost, and the server stored nothing.
  server = await connectionServer({ status: method => method === "PUT" ? new DOMException("late", "TimeoutError") : undefined });
  results = await server.test();
  assert.equal(results["Write access"][1], "The server did not answer in time.");
  assert.equal(server.requests.at(-1).method, "GET");
  assert(!server.requests.some(item => item.method === "DELETE"));
  assert.deepEqual(results.Cleanup, ["passed", "No temporary file was found on the server."]);

  server = await connectionServer({ status: method => method === "DELETE" ? 405 : undefined });
  const { value } = await new Promise(resolve => server.f.api.runtime.onMessage.listener(
    { type: "testConnection", profile: davProfile }, { id: "quill" }, resolve));
  const [name] = [...server.stored.keys()];
  assert.match(name, /^\/a\.json\.quill-probe-/);
  assert.deepEqual([value.at(-1).name, value.at(-1).state], ["Cleanup", "failed"]);
  assert(value.at(-1).detail.includes("(HTTP 405)") && value.at(-1).detail.endsWith(name.slice(1)));
});

backgroundTest("the Nextcloud connection test checks the app, folder, lock, and tab file", async () => {
  const nextcloud = { backend: "nextcloud", url: "https://dav.test/cloud", password: "app password", folder: "folder", remoteFolder: "11" };
  let server = await connectionServer();
  let results = await server.test({ ...nextcloud, tabMode: "all", tabUrl: "https://dav.test/tabs.json" });
  assert(Object.values(states(results)).every(state => state === "passed"), JSON.stringify(results));
  assert.equal(Object.keys(results).length, 12);
  assert.equal(results["Bookmark folder"][1], "Found “Quill / Home”.");
  assert.equal(server.locked(), false);

  results = await server.test({ ...nextcloud, remoteFolder: "99", tabMode: "all", tabUrl: "" });
  assert.deepEqual([results["Bookmark folder"][0], results["Sync lock"][0], results["Tab file"][0]], ["failed", "passed", "skipped"]);
  results = await server.test({ ...nextcloud, folder: "", remoteFolder: "" });
  assert.deepEqual([results["Bookmarks app"][0], results["Bookmark folder"][0]], ["passed", "skipped"]);

  const locked = method => method === "POST" ? 423 : undefined;
  server = await connectionServer({ status: locked });
  results = await server.test(nextcloud);
  assert.match(results["Sync lock"][1], /Another sync holds the lock/);
  assert(!server.requests.some(item => item.method === "DELETE"));
  results = await (await connectionServer({ status: () => 404 })).test(nextcloud);
  assert.match(results["Bookmarks app"][1], /app is missing or the address is wrong/);
  results = await (await connectionServer({ status: () => 401 })).test({ ...nextcloud, tabMode: "all", tabUrl: "https://dav.test/tabs.json" });
  assert.deepEqual([results["Sign-in"][0], results["Tab file"][0]], ["failed", "skipped"]);
});

backgroundTest("a sync waits while the connection test holds the Nextcloud lock", async () => {
  const profile = validateProfile({ ...davProfile, backend: "nextcloud", url: "https://dav.test", remoteFolder: "10" });
  const server = await connectionServer();
  server.f.state.profiles = [profile];
  const paths = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetcher = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    paths.push(`${init.method} ${url.split("/v2/")[1]}`);
    if (paths.length === 1) await gate;
    return url.includes("/hash") ? Response.json({ status: "success", data: "0".repeat(64) })
      : url.includes("/children") ? Response.json({ status: "success", data: [] }) : fetcher(url, init);
  };
  const send = (type, details) => new Promise(resolve =>
    server.f.api.runtime.onMessage.listener({ type, ...details }, { id: "quill" }, resolve));
  const testing = send("testConnection", { profile });
  while (!paths.length) await new Promise(setImmediate);
  const syncing = send("sync", { id: "p" });
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
  assert.equal(paths.length, 1);
  release();
  assert.equal((await testing).value.at(-1).state, "passed");
  assert.equal((await syncing).value.error, "");
  assert.deepEqual(paths.slice(0, 4), ["GET folder", "POST lock", "DELETE lock", "POST lock"]);
});

const folder = (title, ...children) => ({ title, children });
// A profile with a backup, whose fixture stores created bookmarks in nested folders.
async function restorable({ children = [], backup, profile = {}, state = {} }) {
  const f = fixture({ profiles: [{ ...davProfile, ...profile }], "backups:p": [{ createdAt: 5, server: [], browser: [], ...backup }],
    ...state }, children);
  let created = 0;
  const creates = [];
  const find = (nodes, id) => nodes.flatMap(node => node.id === id ? [node] : find(node.children ?? [], id));
  f.api.bookmarks.create = async ({ parentId, title, url }) => {
    const item = { id: `c${++created}`, title, ...(url ? { url } : { children: [] }) };
    (["folder", "elsewhere"].includes(parentId) ? f.children : find(f.children, parentId)[0].children).push(item);
    creates.push(title);
    f.api.bookmarks.onCreated.listener?.(item.id, { ...item, parentId });
    return item;
  };
  const send = await f.start();
  const tree = nodes => nodes.map(({ title, url, children = [] }) => url ? { title, url } : { title, children: tree(children) });
  // Without a token, applying reviews the current plan first, as Settings does.
  const restore = async (apply, createdAt = 5, token) => {
    if (apply === true) token ??= (await send("restore", { id: "p", createdAt })).token;
    const { token: current, folder, ...plan } = await send("restore", { id: "p", createdAt, ...(apply !== undefined && { apply }), token });
    return plan;
  };
  return { ...f, creates, send, tree: () => tree(f.children), restore };
}

backgroundTest("a restore is bound to the plan that was confirmed", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const nextcloud = { backend: "nextcloud", url: "https://cloud.test", remoteFolder: "10", tabUrl: "" };
  const changed = /has changed since you opened this dialog\. Open Restore again/;
  const refused = async (change, message = changed, profile = {}) => {
    const f = await restorable({ profile, children: [{ id: "1", ...bookmark("one") }],
      backup: { browser: [bookmark("one"), folder("Work", bookmark("two"))] } });
    const { token } = await f.send("restore", { id: "p", createdAt: 5 });
    await change(f, changes => f.send("save", { profile: { ...f.state.profiles[0], ...changes } }));
    const before = structuredClone([f.children, f.state]);
    f.creates.length = 0;
    await assert.rejects(f.send("restore", { id: "p", createdAt: 5, apply: true, token }), message);
    assert.deepEqual([f.creates, f.children, f.state], [[], ...before]);
  };
  await refused((f, save) => save({ folder: "elsewhere" }));
  await refused((f, save) => save({ remoteFolder: "11" }), changed, nextcloud);
  await refused((f, save) => save({ url: "https://other.test/a.json" }));
  await refused((f, save) => save({ username: "someone" }));
  await refused((f, save) => save({ direction: "push" }));
  await refused(f => { f.state["backups:p"][0].browser[1].children[0].title = "Other"; });
  await refused(f => { f.state["backups:p"][0].createdAt = 6; }, /no longer available/);
  await refused(f => { f.children.length = 0; });
  await refused((f, save) => save({ direction: "pull" }), /receive-only/);
  await refused(f => { f.state["state:p"] = { review: { token: "x" } }; }, /waiting for your review/);
  await refused(f => f.send("remove", { id: "p" }), /was removed/);
  // A second Settings tab confirms the same dialog.
  await refused(async f => { await f.restore(true); });

  // Settings that do not decide where the bookmarks go keep the confirmation valid, as does another key order.
  const f = await restorable({ backup: { browser: [bookmark("one")] } });
  const { token } = await f.send("restore", { id: "p", createdAt: 5 });
  await f.send("save", { profile: { ...f.state.profiles[0], name: "Renamed", interval: 30 } });
  f.state["backups:p"][0].browser = [{ url: bookmark("one").url, title: "one" }];
  assert.equal((await f.send("restore", { id: "p", createdAt: 5, apply: true, token })).bookmarks, 1);
  assert.deepEqual(f.tree(), [bookmark("one")]);
  await assert.rejects(f.send("restore", { id: "p", createdAt: 5, apply: true }), /Invalid restore request/);
});

backgroundTest("a restore plan covers bookmarks beyond the listed ones", async () => {
  const names = Array.from({ length: 120 }, (_, index) => bookmark(`n${index}`));
  const f = await restorable({ backup: { browser: names } });
  const plan = await f.send("restore", { id: "p", createdAt: 5 });
  assert.deepEqual([plan.items.length, plan.bookmarks, plan.folder], [100, 120, "folder"]);
  f.state["backups:p"][0].browser[119].title = "Other";
  await assert.rejects(f.send("restore", { id: "p", createdAt: 5, apply: true, token: plan.token }), /has changed since/);
  assert.deepEqual(f.creates, []);
});

backgroundTest("a restore adds only what is missing, in nested folders, and once", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await restorable({
    children: [{ id: "1", title: "Renamed since", url: bookmark("one").url },
      { id: "2", title: "Work", children: [{ id: "3", ...bookmark("kept") }] }, { id: "4", type: "separator" }],
    backup: {
      browser: [bookmark("one"), folder("Work", bookmark("kept"), bookmark("two"), folder("Deep", bookmark("three")))],
      server: [bookmark("one"), folder("Work", { ...bookmark("two"), title: "Server title" }, bookmark("four")), folder("Empty")],
    },
  });
  const expected = { bookmarks: 3, folders: 1, items: [bookmark("two"), bookmark("three"), bookmark("four")] };
  const before = structuredClone(f.children);
  assert.deepEqual(await f.restore(), expected);
  assert.deepEqual(f.children, before);
  assert.deepEqual(await f.restore(true), expected);
  assert.deepEqual(f.children.slice(0, 3).map(node => node.id), ["1", "2", "4"]);
  assert.deepEqual(f.tree().slice(0, 2), [{ title: "Renamed since", url: bookmark("one").url },
    folder("Work", bookmark("kept"), bookmark("two"), folder("Deep", bookmark("three")), bookmark("four"))]);
  const after = structuredClone(f.children);
  assert.deepEqual(await f.restore(true), { bookmarks: 0, folders: 0, items: [] });
  assert.deepEqual(f.children, after);
});

backgroundTest("a restore pairs same-named folders in order and never copies a URL within their path", async () => {
  const backup = { browser: [folder("Work", bookmark("a"), bookmark("a")), folder("Work", bookmark("b"))] };
  const all = await restorable({ backup });
  assert.equal((await all.restore(true)).folders, 2);
  assert.deepEqual(all.tree(), [folder("Work", bookmark("a")), folder("Work", bookmark("b"))]);
  const one = await restorable({ backup, children: [{ id: "1", title: "Work", children: [{ id: "2", ...bookmark("b") }] }] });
  assert.equal((await one.restore(true)).folders, 0);
  assert.deepEqual(one.tree(), [folder("Work", bookmark("b"), bookmark("a"))]);
  assert.equal((await one.restore()).bookmarks, 0);
});

backgroundTest("a restore is refused when a sync would undo it or the limits would be exceeded", async () => {
  const backup = { browser: [bookmark("one")] };
  const refused = async (options, message) => {
    const f = await restorable({ backup, ...options });
    await assert.rejects(f.restore(), message);
    await assert.rejects(f.restore(true), message);
    assert.deepEqual(f.creates, []);
  };
  await refused({ profile: { direction: "pull" } }, /receive-only/);
  await refused({ profile: { folder: "", tabMode: "all" } }, /Choose a browser bookmark folder/);
  await refused({ state: { "state:p": { review: { token: "x" } } } }, /waiting for your review/);
  await refused({ state: { "pending:p": { local: [], localTarget: [] } } }, /did not finish/);
  // Excluded items count, because the next sync counts them too.
  const full = Array.from({ length: 20_000 }, (_, index) => ({ id: `s${index}`, type: "separator" }));
  await refused({ children: full }, /exceed Quill’s item limits/);
  const f = await restorable({ backup, children: full.slice(1) });
  assert.equal((await f.restore(true)).bookmarks, 1);
  await assert.rejects(f.restore(true, 6), /no longer available/);
  await assert.rejects(f.send("restore", { id: "p" }), /Invalid restore request/);
  await assert.rejects(f.restore("yes"), /Invalid restore request/);
});

backgroundTest("a restore waits for a running sync, holds back new ones, and is then sent", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const turns = async () => { for (let turn = 0; turn < 30; turn++) await new Promise(setImmediate); };
  const f = await restorable({ backup: { browser: [bookmark("one"), bookmark("two")] }, children: [{ id: "1", ...bookmark("one") }] });
  const { token } = await f.send("restore", { id: "p", createdAt: 5 });
  let release;
  f.server.gate = new Promise(resolve => { release = resolve; });
  const syncing = f.send("sync", { id: "p" });
  await turns();
  const restoring = f.restore(true, 5, token);
  await turns();
  assert.deepEqual(f.creates, []);
  release();
  f.server.gate = undefined;
  assert.equal((await syncing).error, "");
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  const { create } = f.api.bookmarks;
  f.api.bookmarks.create = async node => { await held; return create(node); };
  const requests = f.server.statuses.length;
  const queued = f.send("sync", { id: "p" });
  await turns();
  assert.equal(f.server.statuses.length, requests);
  resume();
  assert.equal((await restoring).bookmarks, 1);
  assert.equal((await queued).error, "");
  assert.deepEqual(JSON.parse(f.server.body).bookmarks, [bookmark("one"), bookmark("two")]);
});

backgroundTest("the sync after a restore keeps a bookmark that the server had deleted too", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const work = folder("Work", bookmark("two"));
  const f = await restorable({ backup: { browser: [bookmark("one"), work] }, children: [{ id: "1", ...bookmark("one") }],
    // Deleted in this browser and on another device since the last sync.
    state: { "base:p": [bookmark("one"), work], "state:p": { fileSeen: true, revision: 0, devices: [], error: "" } } });
  f.server.body = JSON.stringify({ format: "quill", version: 1, bookmarks: [bookmark("one")], devices: [] });
  await f.restore(true);
  for (let turn = 0; turn < 30; turn++) await new Promise(setImmediate);
  context.mock.timers.tick(5000);
  for (let turn = 0; turn < 60; turn++) await new Promise(setImmediate);
  assert.equal((await f.send("view")).profiles[0].status.error, "");
  assert.deepEqual(JSON.parse(f.server.body).bookmarks, [bookmark("one"), work]);
  assert.deepEqual(f.tree(), [bookmark("one"), work]);
});

backgroundTest("a restore that the browser interrupts says how far it got", async () => {
  const f = await restorable({ backup: { browser: [bookmark("one"), bookmark("two")] } });
  const { create } = f.api.bookmarks;
  f.api.bookmarks.create = async node => {
    if (f.creates.length === 1) throw new Error("No room.");
    return create(node);
  };
  await assert.rejects(f.restore(true), /Restored 1 of 2 bookmarks, then the browser reported an error: No room\. Restore again/);
  f.api.bookmarks.create = create;
  assert.equal((await f.restore(true)).bookmarks, 1);
  assert.deepEqual(f.tree(), [bookmark("one"), bookmark("two")]);
});

backgroundTest("a preview waits for a running sync, holds back the next one, and changes nothing", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const turns = async () => { for (let turn = 0; turn < 30; turn++) await new Promise(setImmediate); };
  const f = fixture({ profiles: [davProfile] }, [{ id: "1", ...bookmark("one") }]);
  const send = await f.start();
  const messages = [];
  f.api.runtime.sendMessage = async message => { messages.push(message); };
  const gate = () => {
    let release;
    f.server.gate = new Promise(resolve => { release = resolve; });
    return () => { f.server.gate = undefined; release(); };
  };
  let open = gate();
  const syncing = send("sync", { id: "p" });
  await turns();
  const waiting = send("preview", { id: "p" });
  await turns();
  assert.deepEqual(f.server.conditions, []);
  open();
  assert.equal((await syncing).error, "");
  const settled = await waiting;
  assert.deepEqual([settled.stop, settled.review, settled.server.added.total], ["", null, 0]);

  f.children.push({ id: "2", ...bookmark("two") });
  const before = structuredClone([f.state, f.session, f.badge]);
  f.writes.length = messages.length = f.server.statuses.length = 0;
  open = gate();
  const previewing = send("preview", { id: "p" });
  await turns();
  assert.equal((await send("view")).profiles[0].status.syncing, false);
  const platform = f.calls.platform;
  context.mock.timers.tick(45_000);
  assert.equal(f.calls.platform, platform + 2);
  const next = send("sync", { id: "p" });
  await turns();
  assert.deepEqual([f.state, f.session, f.badge, f.writes, messages], [...before, [], []]);
  open();
  assert.deepEqual((await previewing).server.added.items, [{ ...bookmark("two"), path: [] }]);
  assert.equal((await next).error, "");
  // The preview read the whole file. The sync still had its cached copy.
  assert.deepEqual(f.server.statuses, [200, 304, 204]);
  context.mock.timers.tick(60_000);
  assert.equal(f.calls.platform, platform + 2);
});

backgroundTest("a failing preview reports the reason without storing an error or a badge", async () => {
  const f = fixture({ profiles: [davProfile, { ...davProfile, id: "tabs", folder: "", tabMode: "all" }], device: { id: "A", name: "Desk" } });
  const send = await f.start();
  f.server.down = true;
  const before = structuredClone(f.state);
  const plan = await send("preview", { id: "p" });
  assert.match(plan.stop, /HTTP 500/);
  assert.equal(plan.browser, null);
  assert.deepEqual([f.state, f.session, f.badge], [before, {}, { text: "" }]);
  await assert.rejects(send("preview", { id: "gone" }), /was removed/);
  await assert.rejects(send("preview", { id: "tabs" }), /does not sync bookmarks/);
  await assert.rejects(send("preview"), /Invalid profile ID/);
});

backgroundTest("a preview waits for another sync of its Nextcloud account", async () => {
  const profile = (id, remoteFolder, folder) => validateProfile({ ...davProfile, id, backend: "nextcloud", url: "https://cloud.test", remoteFolder, folder });
  const f = fixture({ profiles: [profile("p", "10", "folder"), profile("q", "11", "elsewhere")] });
  const send = await f.start();
  const paths = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  globalThis.fetch = async (url, init) => {
    paths.push(`${init.method} ${url.split("/v2/")[1]}`);
    if (paths.length === 1) await gate;
    return Response.json({ status: "success", data: url.includes("/hash") ? "0".repeat(64)
      : url.endsWith("/folder") ? [{ id: 10, title: "P" }, { id: 11, title: "Q" }] : [] });
  };
  const syncing = send("sync", { id: "p" });
  const previewing = send("preview", { id: "q" });
  for (let turn = 0; turn < 30; turn++) await new Promise(setImmediate);
  assert.deepEqual(paths, ["POST lock"]);
  release();
  assert.equal((await syncing).error, "");
  assert.equal((await previewing).stop, "");
  assert.deepEqual(paths.slice(paths.indexOf("DELETE lock") + 1), ["GET folder", "GET folder/11/children?layers=100"]);
});

backgroundTest("status says which backups came from an approved deletion", async () => {
  const f = fixture({ profiles: [davProfile] }, ["a", "b", "c", "d", "e", "f"].map((name, index) => ({ id: String(index), ...bookmark(name) })));
  f.api.bookmarks.remove = async () => {};
  const send = await f.start();
  await send("sync", { id: "p" });
  f.children.splice(0, 1);
  await send("sync", { id: "p" });
  f.children.splice(0, 5);
  const { review } = await send("sync", { id: "p" });
  const status = await send("sync", { id: "p", approval: review.token });
  assert.equal(status.backups.length, 2);
  assert.deepEqual(status.reviewedBackups, [status.backups[0]]);
  assert.deepEqual((await send("view")).profiles[0].status.reviewedBackups, status.reviewedBackups);
});
