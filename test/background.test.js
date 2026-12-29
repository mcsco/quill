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

backgroundTest("migration splits version 1 state without losing the base, journal, or backup", async () => {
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
    { review: null, devices: [], fileSeen: true, revision: 0, syncedAt: 9, error: "", bookmarkCount: 1, backupTimes: [5] });
  assert.deepEqual(await send("backup", { id: "p" }), original.backup);
  assert.deepEqual(await send("backup", { id: "p", createdAt: 5 }), original.backup);
  assert.equal(await send("backup", { id: "p", createdAt: 6 }), null);
  await assert.rejects(send("backup", { id: "p", createdAt: "5" }), /Invalid backup date/);
  const migrated = structuredClone(f.state);
  await f.api.runtime.onStartup.listener();
  assert.deepEqual(f.state, migrated);
});

backgroundTest("a sync that starts before migration keeps the saved base", async () => {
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

backgroundTest("the badge follows sync failures and removal deletes every profile key", async () => {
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
