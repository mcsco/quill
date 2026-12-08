import assert from "node:assert/strict";
import test from "node:test";
import { validateProfile } from "../extension/model.js";

function event() {
  return { addListener(listener) { this.listener = listener; } };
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
          if (keys === null) return structuredClone(state);
          const names = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(names.map(key => [key, structuredClone(state[key])]));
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
    assert.equal(state.storageVersion, 1);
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
