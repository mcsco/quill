import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { previewSync, syncProfile, tabSnapshots } from "../extension/sync.js";
import { WebDAV, decodeFile, encodeFile } from "../extension/storage.js";
import { endpoint, freshSnapshot, mergeTrees, originPattern, snapshotLifetime, validateProfile } from "../extension/model.js";
import { BrowserBookmarks, NextcloudBookmarks, checkBrowserScope, checkNextcloudScope, checkRemovals, reconcile, supportedByNextcloud } from "../extension/bookmarks.js";

const bookmark = (name, title = name) => ({ title, url: `https://example.test/${name}` });
const folder = (title, children) => ({ title, children });
const options = {
  id: "profile", name: "Test", backend: "webdav", url: "https://dav.example.test/quill.json",
  username: "", password: "", direction: "both", interval: 15, folder: "folder",
  remoteFolder: "", tabMode: "off", selectedTabs: [], passphrase: "",
};
const many = (prefix, count) => Array.from({ length: count }, (_, index) => bookmark(`${prefix}${index}`));
const deviceA = { id: "A", name: "Desk" };
const deviceB = { id: "B", name: "Laptop" };

function browser(initial, tabs = [], firefox = false) {
  let count = 0;
  const root = { id: "folder", parentId: "root", children: [] };
  function setup(parent, nodes) {
    for (const { children, ...node } of nodes) {
      const created = { ...node, id: String(++count), parentId: parent.id };
      parent.children.push(created);
      if (children) {
        created.children = [];
        setup(created, children);
      }
    }
  }
  function find(id, node = root) {
    if (node.id === id) return node;
    for (const child of node.children ?? []) {
      const found = find(id, child);
      if (found) return found;
    }
    return undefined;
  }
  setup(root, initial);
  const api = {
    async getSubTree(id) { return [structuredClone(find(id))]; },
    async getChildren(id) { return structuredClone(find(id).children); },
    async create({ parentId, ...node }) {
      const parent = find(parentId);
      const created = { ...node, id: String(++count), parentId };
      if (!node.url) created.children = [];
      parent.children.push(created);
      return created;
    },
    async remove(id) {
      const item = find(id);
      assert(!item.children?.length, "cannot remove nonempty folder");
      const parent = find(item.parentId);
      parent.children = parent.children.filter(child => child.id !== id);
    },
    async update(id, fields) { Object.assign(find(id), fields); },
    async move(id, { parentId, index }) {
      const items = find(parentId).children;
      const current = items.findIndex(item => item.id === id);
      const insertion = !firefox && index > current ? index - 1 : index;
      items.splice(insertion, 0, ...items.splice(current, 1));
    },
  };
  return {
    ...(firefox && { runtime: { getBrowserInfo() {} } }), root, bookmarks: api, tabs: { query: async () => tabs }, permissions: { contains: async () => true },
  };
}

function dav({ putETag = false } = {}) {
  let body;
  let version = 0;
  let conflict = false;
  let conditionalReads = 0;
  const etag = () => `"v${version}"`;
  return {
    get body() { return body; },
    get writes() { return version; },
    get conditionalReads() { return conditionalReads; },
    replace(value) { body = value; version++; },
    failOnce() { conflict = true; },
    remove() { body = undefined; },
    fetch: async (_url, init) => {
      if (init.method === "GET") {
        if (init.headers["If-None-Match"] === etag() && body !== undefined) {
          conditionalReads++;
          return new Response(null, { status: 304 });
        }
        return body !== undefined ? new Response(body, { headers: { ETag: etag() } }) : new Response(null, { status: 404 });
      }
      assert.equal(init.method, "PUT");
      assert.equal(init.redirect, "manual");
      if (body !== undefined) assert.equal(init.headers["If-Match"], etag());
      else assert.equal(init.headers["If-None-Match"], "*");
      if (conflict) {
        conflict = false;
        return new Response(null, { status: 412 });
      }
      body = new TextDecoder().decode(init.body);
      version++;
      return new Response(null, { status: 204, headers: putETag ? { ETag: etag() } : {} });
    },
  };
}

test("first bidirectional sync merges nested folders and subsequent changes propagate across devices", async () => {
  const a = browser([folder("Work", [bookmark("a")]), bookmark("old")]);
  const b = browser([folder("Work", [bookmark("b")]), bookmark("old")]);
  const storage = dav();
  const profile = validateProfile(options);
  const checkpointA = await syncProfile(a, profile, {}, deviceA, storage.fetch);
  const checkpointB = await syncProfile(b, profile, {}, deviceB, storage.fetch);
  const mergedA = await syncProfile(a, profile, checkpointA, deviceA, storage.fetch);
  assert.deepEqual(mergedA.base, [folder("Work", [bookmark("b"), bookmark("a")]), bookmark("old")]);

  await a.bookmarks.remove(a.root.children[1].id);
  await b.bookmarks.update(b.root.children[0].children[0].id, { title: "Edited" });
  await syncProfile(a, profile, mergedA, deviceA, storage.fetch);
  const updated = await syncProfile(b, profile, checkpointB, deviceB, storage.fetch);
  assert.deepEqual(updated.base, [folder("Work", [bookmark("b", "Edited"), bookmark("a")])]);
  assert.equal(b.root.children.length, 1);
});

test("one-way receive mirrors only portable items and protects excluded descendants", async () => {
  const sender = browser([bookmark("a")]);
  const receiver = browser([...many("b", 5), { title: "Local file", url: "file:///example" }]);
  const storage = dav();
  const push = validateProfile({ ...options, direction: "push" });
  const pull = validateProfile({ ...options, direction: "pull" });
  await syncProfile(sender, push, {}, deviceA, storage.fetch);
  let state = {};
  const checkpoint = update => { state = update; };
  await assert.rejects(syncProfile(receiver, pull, state, deviceB, storage.fetch, { checkpoint }), /would remove many/);
  assert.equal(receiver.root.children[0].url, bookmark("b0").url);
  await syncProfile(receiver, pull, state, deviceB, storage.fetch, { checkpoint, approval: state.review.token });
  assert.deepEqual(state.backups[0].browser, many("b", 5));
  assert.deepEqual(receiver.root.children.map(node => node.url), ["file:///example", bookmark("a").url]);
  const protectedFolder = browser([folder("Local", [bookmark("b"), { type: "separator", title: "" }])]);
  await assert.rejects(syncProfile(protectedFolder, pull, {}, deviceB, storage.fetch), /excluded bookmarks/);
  assert.equal(protectedFolder.root.children[0].children.length, 2);
});

test("encrypted tab snapshots filter private and unselected tabs and retry a stale conditional write", async () => {
  const storage = dav();
  storage.failOnce();
  const a = browser([], [
    bookmark("keep", "Café"),
    bookmark("skip"),
    { ...bookmark("private"), incognito: true },
    { url: "about:config" },
  ]);
  const b = browser([], [{ ...bookmark("pinned"), pinned: true }, bookmark("unpinned")]);
  const passphrase = "long shared passphrase";
  const settings = { ...options, folder: "", passphrase };
  const selected = validateProfile({ ...settings, tabMode: "selected", selectedTabs: [bookmark("keep").url] });
  const pinned = validateProfile({ ...settings, tabMode: "pinned" });
  const pushed = await syncProfile(a, selected, {}, deviceA, storage.fetch);
  const pulled = await syncProfile(b, pinned, {}, deviceB, storage.fetch);
  assert.deepEqual(pulled.devices.map(device => device.tabs), [[bookmark("keep", "Café")]]);
  assert(!storage.body.includes("example.test"));
  const decoded = await decodeFile(storage.body, passphrase, selected.url);
  assert.deepEqual(decoded.devices.map(device => device.tabs), [[bookmark("keep", "Café")], [bookmark("pinned")]]);
  await assert.rejects(decodeFile(storage.body, "incorrect passphrase", selected.url), /Could not decrypt/);
  storage.remove();
  await assert.rejects(syncProfile(a, selected, pushed, deviceA, storage.fetch), /sync file is missing/);
});

test("folder deletion loses to a concurrent edit, and local title wins concurrent title edits", () => {
  const base = [folder("Folder", [bookmark("one")]), bookmark("two")];
  const local = [bookmark("two", "Local")];
  const remote = [folder("Folder", [bookmark("one", "New")]), bookmark("two", "Remote")];
  assert.deepEqual(mergeTrees(base, local, remote), [bookmark("two", "Local"), remote[0]]);
});

test("Nextcloud moves an existing bookmark by attaching before removing the old membership", async () => {
  const local = browser([folder("Left", []), folder("Right", [bookmark("one")])]);
  const link = { type: "bookmark", id: 9, ...bookmark("one"), tags: ["keep"] };
  const folders = new Map([
    ["10", [{ type: "folder", id: 20, title: "Left" }, { type: "folder", id: 30, title: "Right" }]],
    ["20", [link]], ["30", []],
  ]);
  const requests = [];
  const fetcher = async (url, init) => {
    const path = url.split("/rest/v2/")[1];
    requests.push([init.method, path]);
    assert.equal(init.headers.Authorization, "Basic dXNlcjphcHA=");
    const reply = (fields = {}) => Response.json({ status: "success", ...fields });
    if (path === "lock") return reply();
    if (path === "folder/10/children?layers=100") {
      return reply({ data: folders.get("10").map(node => ({ ...node, children: folders.get(String(node.id)) })) });
    }
    if (path.endsWith("/children")) return reply({ data: folders.get(path.split("/")[1]) });
    if (path.startsWith("bookmark?url=")) return reply({ data: [link] });
    if (path === "folder/30/bookmarks/9" && init.method === "POST") {
      folders.get("30").push(link);
      return reply();
    }
    if (path === "folder/20/bookmarks/9" && init.method === "DELETE") {
      assert.deepEqual(folders.get("30"), [link]);
      folders.get("20").pop();
      return reply();
    }
    assert.fail(`Unexpected Nextcloud request ${init.method} ${path}`);
  };
  const profile = validateProfile({
    ...options, backend: "nextcloud", url: "https://cloud.example.test/nc", remoteFolder: "10",
    username: "user", password: "app", direction: "push",
  });
  await syncProfile(local, profile, {}, deviceA, fetcher);
  assert.deepEqual(folders.get("30")[0].tags, ["keep"]);
  assert.deepEqual(requests[0], ["POST", "lock"]);
  assert.deepEqual(requests.at(-1), ["DELETE", "lock"]);
  assert.equal(requests.filter(([, path]) => path.startsWith("bookmark?url=")).length, 1);
  assert(!requests.some(([method, path]) => method === "DELETE" && path === "bookmark/9"));
});

test("deletion approval is scoped to the reviewed plan and stores a pre-sync backup", async () => {
  const storage = dav();
  const self = browser([]);
  const source = browser(many("old", 5));
  const profile = validateProfile({ ...options, direction: "push" });
  await syncProfile(source, profile, {}, deviceB, storage.fetch);
  let state = {};
  const checkpoint = next => { state = next; };
  const run = approval => syncProfile(self, profile, state, deviceA, storage.fetch, { approval, checkpoint });
  await assert.rejects(run(), /remove many/);
  const first = state.review.token;
  await source.bookmarks.create({ parentId: "folder", ...bookmark("new") });
  await syncProfile(source, profile, {}, deviceB, storage.fetch);
  await assert.rejects(run(first), /remove many/);
  assert.notEqual(state.review.token, first);
  await run(state.review.token);
  assert.deepEqual(state.backups[0].server, [...many("old", 5), bookmark("new")]);
  assert.deepEqual(JSON.parse(storage.body).bookmarks, []);
});

test("a remote commit followed by a browser edit resumes without losing either edit", async () => {
  const storage = dav();
  const local = browser([bookmark("local")]);
  const remote = browser([bookmark("remote")]);
  const profile = validateProfile(options);
  await syncProfile(remote, profile, {}, deviceB, storage.fetch);
  let state = {};
  const checkpoint = next => { state = next; };
  const fetcher = async (url, init) => {
    const response = await storage.fetch(url, init);
    if (init.method === "PUT") await local.bookmarks.update(local.root.children[0].id, { title: "New local title" });
    return response;
  };
  await assert.rejects(syncProfile(local, profile, state, deviceA, fetcher, { checkpoint }), /changed during sync/);
  assert(state.pending?.remote);
  assert.equal(state.fileSeen, true);
  const recovered = await syncProfile(local, profile, state, deviceA, storage.fetch, { checkpoint });
  assert.deepEqual(recovered.base, [bookmark("local", "New local title"), bookmark("remote")]);
  assert.equal(recovered.pending, null);
});

test("deleting the first same-name folder and editing the second preserves the surviving folder", async () => {
  const before = [folder("Work", [bookmark("a")]), folder("Work", [bookmark("b")])];
  const left = before.slice(1);
  const right = [before[0], folder("Work", [bookmark("b", "Edited")])];
  assert.deepEqual(mergeTrees(before, left, right), [right[1]]);
  const local = browser(before);
  const surviving = local.root.children[1].id;
  const adapter = new BrowserBookmarks(local.bookmarks);
  await reconcile(adapter, "folder", await adapter.read("folder"), left);
  assert.deepEqual(local.root.children.map(node => node.id), [surviving]);
});

test("idle encrypted snapshots keep their timestamp and immediately reuse the PUT response validator", async () => {
  const storage = dav({ putETag: true });
  const profile = validateProfile({ ...options, folder: "", tabMode: "all", passphrase: "a long shared passphrase" });
  const client = browser([], [bookmark("open")]);
  const cache = { dav: {} };
  const first = await syncProfile(client, profile, {}, deviceA, storage.fetch, { cache });
  const saved = storage.body;
  const second = await syncProfile(client, profile, first, deviceA, storage.fetch, { cache });
  await syncProfile(client, profile, second, deviceA, storage.fetch, { cache });
  assert.equal(storage.writes, 1);
  assert.equal(storage.conditionalReads, 2);
  assert.equal(storage.body, saved);
  const time = Date.now();
  assert.deepEqual(tabSnapshots([
    { ...deviceA, updated: time - 100, tabs: [] },
    { ...deviceB, updated: time + snapshotLifetime + 60_000, tabs: [] },
  ], [], deviceA, time), [{ ...deviceA, updated: time - 100, tabs: [] }]);
});

test("WebDAV diagnoses proxy compression, invalid bodies, redirects, and missing parent collections", async () => {
  const profile = validateProfile(options);
  const empty = { format: "quill", version: 1, bookmarks: [], devices: [] };
  const weak = new WebDAV(profile, profile.url, async () => new Response(JSON.stringify(empty), { headers: { ETag: 'W/"a"' } }));
  await assert.rejects(weak.write(empty, await weak.read()), /proxy compression/);
  const missing = new WebDAV(profile, profile.url, async () => new Response(null, { status: 409 }));
  await assert.rejects(missing.write(empty, { etag: null, revision: 0 }), /parent folder/);
  for (const body of ["", "<!doctype html>"]) {
    await assert.rejects(decodeFile(body, "", profile.url), /empty or invalid JSON/);
  }
  const large = new WebDAV(profile, profile.url, async () => new Response("X".repeat(16 * 1024 * 1024 + 1)));
  await assert.rejects(large.read(), /exceeds 16 MiB/);
  const redirect = new WebDAV(profile, profile.url, async () => Response.redirect("https://other.test"));
  await assert.rejects(redirect.read(), /redirected/);
});

test("encrypted files reject downgrade, cross-file replay and old observed revisions", async () => {
  const storage = dav();
  const profile = validateProfile({ ...options, folder: "", tabMode: "pinned", passphrase: "a long shared passphrase" });
  const client = browser([]);
  const first = await syncProfile(client, profile, {}, deviceA, storage.fetch);
  const saved = storage.body;
  const document = await decodeFile(saved, profile.passphrase, profile.url);
  await assert.rejects(decodeFile(saved, profile.passphrase, profile.url + ".other"), /Could not decrypt/);
  await assert.rejects(decodeFile(JSON.stringify(document), profile.passphrase, profile.url), /unencrypted/);
  storage.replace(await encodeFile(document, profile.passphrase, profile.url, 2));
  const latest = await syncProfile(client, profile, first, deviceA, storage.fetch);
  storage.replace(saved);
  await assert.rejects(syncProfile(client, profile, latest, deviceA, storage.fetch), /older than/);
});

test("backend address and message-derived profile fields are validated", () => {
  assert.equal(originPattern("http://[::1]:8080/path"), "http://[::1]/*");
  assert.equal(originPattern("https://example.test:8443/path"), "https://example.test/*");
  for (const url of [null, "http://example.test/", "https://a:b@example.test", "https://example.test/?a=b", "file:///tmp"]) {
    assert.throws(() => endpoint(url), /URL|HTTPS/);
  }
  assert.throws(() => validateProfile({ ...options, name: null }), /Invalid sync profile/);
  assert.throws(() => validateProfile({ ...options, selectedTabs: {} }), /Invalid sync profile/);
  assert.throws(() => validateProfile({ ...options, passphrase: " ".repeat(12) }), /passphrase/);
});

test("Nextcloud normalizes aliases, preserves excluded children and checks nested remote scopes", async () => {
  const data = [{ type: "bookmark", id: 1, url: "https://example.test", title: "First" },
    { type: "bookmark", id: 2, url: "https://example.test/", title: "Second" }];
  const profile = validateProfile({ ...options, backend: "nextcloud", remoteFolder: "10", username: "user", password: "app" });
  const adapter = new NextcloudBookmarks(profile, async url => {
    if (url.endsWith("/folder")) return Response.json({ status: "success", data: [{ id: 10, title: "Outer", children: [{ id: 20, title: "Inner" }] }] });
    return Response.json({ status: "success", data });
  });
  const tree = await adapter.read("10");
  assert.equal(tree[0].url, "https://example.test/");
  assert.equal(tree[1].skip, true);
  assert.throws(() => checkRemovals(tree, []), /normalized URL/);
  await assert.rejects(checkNextcloudScope(adapter, profile, [{ ...profile, remoteFolder: "20" }]), /overlap/);
  assert.throws(() => supportedByNextcloud([bookmark("a"), bookmark("a")]), /same URL twice/);
  const cyclic = new NextcloudBookmarks(profile, async () => Response.json({
    status: "success", data: [{ type: "folder", id: 10, title: "Cycle", children: [] }],
  }));
  await assert.rejects(cyclic.read("10"), /circular/);
});

test("moved local folders are checked again at runtime", async () => {
  const api = { getTree: async () => [{ id: "root", children: [{ id: "folder", children: [{ id: "moved" }] }] }] };
  await assert.rejects(checkBrowserScope(api, { folder: "folder" }, [{ folder: "moved" }]), /overlap/);
});

test("native ordering rotates bookmarks in one move without moving skipped children", async () => {
  for (const firefox of [false, true]) {
    const nodes = [{ id: "a" }, { id: "skip-1" }, { id: "b" }, { id: "c" }, { id: "skip-2" }, { id: "d" }];
    const moves = [];
    const api = {
      getChildren: async () => structuredClone(nodes),
      async move(id, { index }) {
        assert(!id.startsWith("skip"));
        moves.push(id);
        const from = nodes.findIndex(item => item.id === id);
        const insertion = !firefox && index > from ? index - 1 : index;
        nodes.splice(insertion, 0, ...nodes.splice(from, 1));
      },
    };
    const adapter = new BrowserBookmarks(api, firefox);
    await adapter.order("parent", ["b", "c", "d", "a"]);
    assert.deepEqual(moves, ["a"]);
    assert.deepEqual(nodes.filter(node => !node.id.startsWith("skip")).map(node => node.id), ["b", "c", "d", "a"]);
    assert.deepEqual(nodes.filter(node => node.id.startsWith("skip")).map(node => node.id), ["skip-1", "skip-2"]);
    await adapter.order("parent", ["d", "a", "b", "c"]);
    assert.deepEqual(nodes.filter(node => !node.id.startsWith("skip")).map(node => node.id), ["d", "a", "b", "c"]);
  }
});

test("Nextcloud order distinguishes folders and bookmarks with the same ID", async () => {
  const profile = validateProfile({ ...options, backend: "nextcloud", remoteFolder: "10", username: "user", password: "app" });
  let order;
  const adapter = new NextcloudBookmarks(profile, async (_url, init) => {
    if (init.method === "PATCH") {
      order = JSON.parse(init.body).data;
      return Response.json({ status: "success" });
    }
    return Response.json({
      status: "success", data: [{ id: 9, type: "folder" }, { id: 7, type: "bookmark" }, { id: 9, type: "bookmark" }],
    });
  });
  await adapter.order("10", ["9", "9"], ["bookmark", "folder"]);
  assert.deepEqual(order, [{ id: "9", type: "bookmark" }, { id: "7", type: "bookmark" }, { id: "9", type: "folder" }]);
});

test("a sending device upgrades an unchanged legacy encrypted file", async () => {
  const storage = dav();
  const profile = validateProfile({ ...options, passphrase: "legacy shared passphrase" });
  const client = browser([bookmark("legacy")]);
  const document = { format: "quill", version: 1, bookmarks: [bookmark("legacy")], devices: [] };
  const bytes = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", bytes.encode(profile.passphrase), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", iterations: 600_000, salt },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes.encode("Quill sync file v1") },
    key, bytes.encode(JSON.stringify(document)));
  const base64 = value => Buffer.from(value).toString("base64");
  storage.replace(JSON.stringify({
    format: "quill-aes-gcm", version: 1, salt: base64(salt), iv: base64(iv), data: base64(ciphertext),
  }));
  const result = await syncProfile(client, profile, {}, deviceA, storage.fetch);
  assert.equal(result.revision, 1);
  assert.equal(JSON.parse(storage.body).version, 2);
  assert.deepEqual(await decodeFile(storage.body, profile.passphrase, profile.url), document);
});

test("Nextcloud explicitly restores an untitled bookmark after a server assigns a title", async () => {
  const profile = validateProfile({ ...options, backend: "nextcloud", remoteFolder: "10", username: "user", password: "app" });
  const node = bookmark("icon", "");
  const received = [];
  const adapter = new NextcloudBookmarks(profile, async (url, init) => {
    const path = url.split("/rest/v2/")[1];
    if (path.startsWith("bookmark?url=")) return Response.json({ status: "success", data: [] });
    received.push([path, init.method, JSON.parse(init.body)]);
    return Response.json({ status: "success", item: { id: 3, title: init.method === "PUT" ? "" : "Page title" } });
  });
  assert.deepEqual(await adapter.create("10", node), { ...node, id: "3" });
  assert.deepEqual(received, [
    ["bookmark", "POST", { url: node.url, title: "", folders: [10] }],
    ["bookmark/3", "PUT", { title: "" }],
  ]);
});

test("a local edit detected before a write leaves no pending checkpoint", async () => {
  const storage = dav();
  const local = browser([bookmark("local")]);
  const profile = validateProfile(options);
  const read = local.bookmarks.getSubTree;
  let reads = 0;
  local.bookmarks.getSubTree = async id => {
    if (++reads === 2) await local.bookmarks.update(local.root.children[0].id, { title: "Edited" });
    return read(id);
  };
  let state = {};
  await assert.rejects(syncProfile(local, profile, {}, deviceA, storage.fetch, {
    checkpoint: next => { state = next; },
  }), /changed during sync/);
  assert(!state.pending);
  assert.equal(storage.writes, 0);
});

test("definite WebDAV rejections restore the old journal and leave the local side unattempted", async () => {
  const profile = validateProfile(options);
  const remote = { format: "quill", version: 1, bookmarks: [bookmark("remote")], devices: [] };
  for (const code of [401, 403, 409, 500]) {
    const local = browser([bookmark("local")]);
    let state = {};
    const fetcher = async (_url, init) => {
      if (init.method === "GET") return Response.json(remote, { headers: { ETag: '"strong"' } });
      assert(state.pending.remote, "the server attempt is durable before transmission");
      assert(!state.pending.local, "the browser has not been modified yet");
      return new Response(null, { status: code });
    };
    await assert.rejects(syncProfile(local, profile, state, deviceA, fetcher, {
      checkpoint: next => { state = next; },
    }));
    assert.equal(Boolean(state.pending), code === 500);
  }
  const local = browser([bookmark("local")]);
  let persisted = {};
  await assert.rejects(syncProfile(local, profile, {}, deviceA, async (_url, init) => {
    assert.equal(init.method, "GET");
    return Response.json(remote, { headers: { ETag: 'W/"weak"' } });
  }, { checkpoint: next => { persisted = next; } }), /strong ETag/);
  assert(!persisted.pending);
});

test("Nextcloud lookup only asks for the target URL and validates a matching title", async () => {
  const profile = validateProfile({ ...options, backend: "nextcloud", remoteFolder: "10", username: "user", password: "app" });
  const target = "https://example.test/";
  const lookups = [];
  const adapter = new NextcloudBookmarks(profile, async (url, init) => {
    assert.equal(init.method, "GET");
    const address = new URL(url);
    assert(address.pathname.endsWith("/bookmark"));
    const candidate = address.searchParams.get("url");
    lookups.push(candidate);
    return Response.json({ status: "success", data: candidate === target
      ? [] : [{ id: 3, title: "Existing", url: "https://example.test" }] });
  });
  assert.equal((await adapter.bookmarkByUrl(target)).id, "3");
  assert.equal((await adapter.bookmarkByUrl(target)).id, "3");
  assert.deepEqual(lookups, [target, "https://example.test"]);

  const invalid = new NextcloudBookmarks(profile, async () => Response.json({
    status: "success", data: [{ id: 3, url: target, title: null }],
  }));
  await assert.rejects(invalid.bookmarkByUrl(target), /invalid bookmark title/);
});

test("profile validation prefers typed secrets and only retains saved ones in scope", () => {
  const old = validateProfile({ ...options, username: "me", password: "old", passphrase: "old shared passphrase" });
  const next = validateProfile({
    ...options, username: "me", password: "new", passphrase: "new shared passphrase",
    clearPassword: true, clearPassphrase: true,
  }, old);
  assert.equal(next.password, "new");
  assert.equal(next.passphrase, "new shared passphrase");
  assert.throws(() => validateProfile({ ...options, url: "https://different.test/quill.json", username: "me" }, old), /app password/);
  assert.throws(() => validateProfile({ ...options, url: "https://dav.example.test/" }, old), /complete WebDAV file URL/);
  assert.equal(validateProfile({ ...options, username: "me" }, old).password, "old");
});

test("Nextcloud's matching strong OC-ETag supports conditional writes through proxy compression", async () => {
  const profile = validateProfile(options);
  const document = { format: "quill", version: 1, bookmarks: [], devices: [] };
  for (const nextcloudTag of ['"revision"', '"unrelated"', 'W/"revision"']) {
    let writes = 0;
    const storage = new WebDAV(profile, profile.url, async (_url, init) => {
      if (init.method === "GET") return Response.json(document, {
        headers: { ETag: 'W/"revision"', "OC-ETag": nextcloudTag },
      });
      writes++;
      assert.equal(init.headers["If-Match"], '"revision"');
      return new Response(null, { status: 204 });
    });
    const file = await storage.read();
    if (nextcloudTag === '"revision"') await storage.write(document, file);
    else await assert.rejects(storage.write(document, file), /strong ETag/);
    assert.equal(writes, nextcloudTag === '"revision"' ? 1 : 0);
  }
});

test("an empty WebDAV file is filled conditionally, but never replaces synced bookmarks", async () => {
  const profile = validateProfile(options);
  const storage = dav();
  storage.replace("");
  const local = browser([bookmark("a")]);
  await assert.rejects(syncProfile(local, validateProfile({ ...options, direction: "pull" }), {}, deviceB, storage.fetch), /no bookmark data/);
  // The fake server requires If-Match with the empty file's ETag.
  const state = await syncProfile(local, profile, {}, deviceA, storage.fetch);
  assert.deepEqual(JSON.parse(storage.body).bookmarks, [bookmark("a")]);

  storage.replace("");
  const writes = storage.writes;
  await assert.rejects(syncProfile(local, profile, state, deviceA, storage.fetch), /no bookmark data/);
  assert.equal(storage.writes, writes);
  assert.equal(storage.body, "");
  assert.equal(local.root.children.length, 1);

  const encrypted = validateProfile({ ...options, passphrase: "a long shared passphrase" });
  const first = await syncProfile(local, encrypted, {}, deviceA, storage.fetch);
  assert.equal(first.revision, 1);
  storage.replace("");
  await assert.rejects(syncProfile(local, encrypted, first, deviceA, storage.fetch), /older than/);
  // The last body holds only a byte-order mark, which the decoder drops.
  for (const body of [" ", "\n", "{", new Uint8Array([0xef, 0xbb, 0xbf])]) {
    storage.replace(body);
    await assert.rejects(syncProfile(local, profile, {}, deviceA, storage.fetch), /empty or invalid JSON/);
    assert.equal(storage.body, body);
  }
});

test("published tabs are capped per device and per file without blocking bookmark sync", async () => {
  const storage = dav();
  const profile = validateProfile({ ...options, tabMode: "all" });
  const tabs = many("tab", 1001);
  const client = browser([bookmark("a")], tabs);
  let state = await syncProfile(client, profile, {}, deviceA, storage.fetch);
  assert.deepEqual(state.tabsTruncated, { published: 1000, open: 1001 });
  const document = JSON.parse(storage.body);
  assert.deepEqual(document.bookmarks, [bookmark("a")]);
  assert.deepEqual(document.devices[0].tabs, tabs.slice(0, 1000));

  const others = [1000, 1000, 1000, 1000, 700].map((count, index) =>
    ({ id: `other${index}`, name: "Other", updated: Date.now(), tabs: many("other", count) }));
  storage.replace(JSON.stringify({ ...document, devices: others }));
  state = await syncProfile(client, profile, state, deviceA, storage.fetch);
  assert.deepEqual(state.tabsTruncated, { published: 300, open: 1001 });
  assert.deepEqual(JSON.parse(storage.body).devices.at(-1).tabs, tabs.slice(0, 300));
  const writes = storage.writes;
  state = await syncProfile(client, profile, state, deviceA, storage.fetch);
  assert.equal(storage.writes, writes);

  others[4].tabs = many("other", 1000);
  storage.replace(JSON.stringify({ ...document, devices: others }));
  await client.bookmarks.create({ parentId: "folder", ...bookmark("b") });
  state = await syncProfile(client, profile, state, deviceA, storage.fetch);
  assert.deepEqual(state.tabsTruncated, { published: 0, open: 1001 });
  assert.deepEqual(JSON.parse(storage.body).bookmarks, [bookmark("a"), bookmark("b")]);

  tabs.length = 0;
  state = await syncProfile(client, profile, state, deviceA, storage.fetch);
  assert.equal(state.tabsTruncated, null);
  state = await syncProfile(client, validateProfile(options), { ...state, tabsTruncated: { published: 1, open: 2 } }, deviceA, storage.fetch);
  assert.equal(state.tabsTruncated, null);
});

test("devices with skewed clocks keep each other's snapshots and stop rewriting the file", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const storage = dav();
  const profile = validateProfile({ ...options, folder: "", tabMode: "all" });
  const a = browser([], [bookmark("a")]);
  const b = browser([], [bookmark("b")]);
  let stateA = {};
  let stateB = {};
  for (let round = 0; round < 4; round++) {
    t.mock.timers.setTime(start + 10 * 60_000);
    stateA = await syncProfile(a, profile, stateA, deviceA, storage.fetch);
    t.mock.timers.setTime(start);
    stateB = await syncProfile(b, profile, stateB, deviceB, storage.fetch);
  }
  assert.equal(storage.writes, 2);
  assert.deepEqual(stateB.devices.map(device => device.id), ["A"]);
  assert.deepEqual(stateA.devices.map(device => device.id), ["B"]);

  const day = 24 * 60 * 60_000;
  assert(freshSnapshot({ updated: start + day }, start));
  assert(!freshSnapshot({ updated: start + day + 1 }, start));
  const ids = updated => tabSnapshots([{ ...deviceB, updated, tabs: [] }], [], deviceA, start).map(device => device.id);
  assert.deepEqual(ids(start + snapshotLifetime), ["B", "A"]);
  assert.deepEqual(ids(start + snapshotLifetime + 1), ["A"]);
  assert.deepEqual(ids(start - snapshotLifetime), ["A"]);
  // A device whose own clock was corrected republishes instead of keeping its future timestamp.
  assert.equal(tabSnapshots([{ ...deviceA, updated: start + 2 * day, tabs: [] }], [], deviceA, start)[0].updated, start);
});

test("the half-of-total deletion review needs at least five removals", async () => {
  const profile = validateProfile(options);
  for (const [total, removed, paused] of [[2, 1, false], [8, 4, false], [10, 5, true], [11, 5, false], [300, 99, false], [300, 100, true]]) {
    const storage = dav();
    const client = browser(many("item", total));
    const state = await syncProfile(client, profile, {}, deviceA, storage.fetch);
    for (const node of client.root.children.slice(0, removed)) await client.bookmarks.remove(node.id);
    const run = syncProfile(client, profile, state, deviceA, storage.fetch);
    if (paused) await assert.rejects(run, /remove many/);
    else assert.equal((await run).base.length, total - removed);
  }
});

test("the five newest deletion backups are kept, including a legacy one, with one per attempt", async () => {
  const profile = validateProfile(options);
  const storage = dav();
  const client = browser(many("item", 12));
  const legacy = { createdAt: 1, browser: [bookmark("legacy")], server: [] };
  let state = await syncProfile(client, profile, { backup: legacy }, deviceA, storage.fetch);
  assert.equal("backup" in state, false);
  assert.deepEqual(state.backups, [legacy]);
  const removeAndSync = async fetcher => {
    await client.bookmarks.remove(client.root.children[0].id);
    state = await syncProfile(client, profile, state, deviceA, fetcher, { checkpoint: next => { state = next; } });
  };
  await removeAndSync(storage.fetch);
  assert.deepEqual(state.backups.map(item => item.server.length), [12, 0]);

  const failing = code => async (url, init) => init.method === "PUT"
    ? new Response(null, { status: code }) : storage.fetch(url, init);
  // A definite rejection leaves no backup behind. An uncertain one keeps its backup for the retry.
  await assert.rejects(removeAndSync(failing(403)));
  assert.equal(state.backups.length, 2);
  await assert.rejects(syncProfile(client, profile, state, deviceA, failing(500), { checkpoint: next => { state = next; } }));
  assert.equal(state.backups.length, 3);
  state = await syncProfile(client, profile, state, deviceA, storage.fetch, { checkpoint: next => { state = next; } });
  assert.deepEqual(state.backups.map(item => item.server.length), [11, 12, 0]);

  for (let count = 0; count < 3; count++) await removeAndSync(storage.fetch);
  assert.deepEqual(state.backups.map(item => item.server.length), [8, 9, 10, 11, 12]);
});

function receiver(initial, storage) {
  const client = browser(initial);
  const profile = validateProfile({ ...options, direction: "pull" });
  const { remove } = client.bookmarks;
  const result = {
    client, state: {},
    // Interrupts the sync after this many removals.
    failAfter(count) {
      client.bookmarks.remove = async id => {
        if (count-- <= 0) throw new Error("interrupted");
        await remove(id);
      };
    },
    sync: approval => syncProfile(client, profile, result.state, deviceB, storage.fetch,
      { approval, checkpoint: next => { result.state = next; } }),
  };
  return result;
}

test("a retry backs up bookmarks added since the interrupted deletion, also after a review", async () => {
  for (const count of [1, 5]) {
    const storage = dav();
    await syncProfile(browser([bookmark("keep")]), validateProfile(options), {}, deviceA, storage.fetch);
    const initial = [bookmark("keep"), bookmark("a"), bookmark("b")];
    const target = receiver(initial, storage);
    target.failAfter(1);
    await assert.rejects(target.sync(), /interrupted/);
    assert.equal(target.client.root.children.length, 2);
    for (const node of many("new", count)) await target.client.bookmarks.create({ parentId: "folder", ...node });
    target.failAfter(Infinity);
    if (count === 5) await assert.rejects(target.sync(), /would remove many/);
    await target.sync(target.state.review?.token);
    assert.deepEqual(target.client.root.children.map(node => node.title), ["keep"]);
    assert.deepEqual(target.state.backups.map(item => item.browser), [[...initial.slice(0, 2), ...many("new", count)], initial]);
  }
});

test("a retry of an unchanged deletion plan reuses its backup", async () => {
  const storage = dav();
  await syncProfile(browser([bookmark("keep")]), validateProfile(options), {}, deviceA, storage.fetch);
  const initial = [bookmark("keep"), folder("Work", [bookmark("a"), bookmark("b")])];
  const target = receiver(initial, storage);
  for (const removals of [1, 0, 1]) {
    target.failAfter(removals);
    await assert.rejects(target.sync(), /interrupted/);
  }
  target.failAfter(Infinity);
  await target.sync();
  assert.equal(target.client.root.children.length, 1);
  assert.deepEqual(target.state.backups.map(item => item.browser), [initial]);
});

test("a retry backs up server bookmarks added since an uncertain write, and a rejection drops only that backup", async () => {
  const storage = dav();
  const both = validateProfile(options);
  const push = validateProfile({ ...options, direction: "push" });
  const other = browser([bookmark("keep"), bookmark("a")]);
  const otherState = await syncProfile(other, both, {}, deviceB, storage.fetch);
  const client = browser([bookmark("keep")]);
  let state = {};
  const sync = code => syncProfile(client, push, state, deviceA, async (url, init) => code && init.method === "PUT"
    ? new Response(null, { status: code }) : storage.fetch(url, init), { checkpoint: next => { state = next; } });
  await assert.rejects(sync(500), /HTTP 500/);
  await other.bookmarks.create({ parentId: "folder", ...bookmark("new") });
  await syncProfile(other, both, otherState, deviceB, storage.fetch);
  await assert.rejects(sync(403), /denied access/);
  assert.deepEqual(state.backups.map(item => item.server.length), [2]);
  await sync();
  assert.deepEqual(state.backups.map(item => item.server), [
    [bookmark("keep"), bookmark("a"), bookmark("new")], [bookmark("keep"), bookmark("a")],
  ]);
});

test("tab comparison and deletion approval ignore the key order of stored trees", async () => {
  const now = Date.now();
  const existing = [{ ...deviceA, updated: now - 100, tabs: [{ title: "Tab", url: bookmark("tab").url }] }];
  assert.equal(tabSnapshots(existing, [{ url: bookmark("tab").url, title: "Tab" }], deviceA, now)[0].updated, now - 100);
  assert.equal(tabSnapshots(existing, [{ url: bookmark("tab").url, title: "Renamed" }], deviceA, now)[0].updated, now);

  const storage = dav();
  const children = many("old", 5);
  const write = work => storage.replace(JSON.stringify({ format: "quill", version: 1, bookmarks: [work], devices: [] }));
  const profile = validateProfile({ ...options, direction: "push" });
  let state = {};
  const run = approval => syncProfile(browser([]), profile, state, deviceA, storage.fetch,
    { approval, checkpoint: next => { state = next; } });
  write({ title: "Work", children });
  await assert.rejects(run(), /remove many/);
  write({ children, title: "Work" });
  await run(state.review.token);
  assert.deepEqual(JSON.parse(storage.body).bookmarks, []);
});

test("a bookmark with an over-long URL stays local and does not block its folder", async () => {
  const storage = dav();
  const base = "https://example.test/";
  const limit = { title: "Limit", url: base + "x".repeat(8192 - base.length) };
  const long = { title: "Long", url: limit.url + "x" };
  const client = browser([bookmark("a"), long, limit]);
  await syncProfile(client, validateProfile(options), {}, deviceA, storage.fetch);
  assert.deepEqual(JSON.parse(storage.body).bookmarks, [bookmark("a"), limit]);
  assert.deepEqual(client.root.children.map(node => node.title), ["a", "Long", "Limit"]);
});

// Stateful Bookmarks REST v2 fake: one bookmark per URL, with memberships in any number of folders.
function cloud(initial = [], latency = 0) {
  let count = 10;
  let writes = 0;
  let active = 0;
  let peak = 0;
  const requests = [];
  const links = new Map();
  // Folder 20 is outside the profile's folder 10.
  const folders = new Map([["10", []], ["20", []]]);
  const refusals = new Map();
  const byUrl = url => [...links.values()].find(link => link.url === url);
  function addLink({ url, title }, parents) {
    assert(!byUrl(url), "the account already has this URL");
    const link = { id: ++count, url, title };
    links.set(String(link.id), link);
    for (const parent of parents) folders.get(String(parent)).push({ type: "bookmark", id: link.id });
    return link;
  }
  function addFolder(title, parent) {
    const item = { type: "folder", id: ++count, title };
    folders.set(String(item.id), []);
    folders.get(String(parent)).push(item);
    return item;
  }
  function setup(nodes, parent) {
    for (const node of nodes) {
      const link = node.url && byUrl(node.url);
      if (link) folders.get(String(parent)).push({ type: "bookmark", id: link.id });
      else if (node.url) addLink(node, [parent]);
      else setup(node.children, addFolder(node.title, parent).id);
    }
  }
  setup(initial, 10);
  const list = (id, deep) => folders.get(id).map(item => item.type === "bookmark" ? { ...item, ...links.get(String(item.id)) }
    : { ...item, ...(deep && { children: list(String(item.id), true) }) });
  const tree = (id = "10") => folders.get(id).map(item => {
    if (item.type === "folder") return folder(item.title, tree(String(item.id)));
    const { title, url } = links.get(String(item.id));
    return { title, url };
  });
  const drop = (parent, type, id) => {
    const index = folders.get(parent).findIndex(item => item.type === type && String(item.id) === id);
    assert(index >= 0, "the item is not in this folder");
    folders.get(parent).splice(index, 1);
  };
  async function answer(address, init) {
    const { pathname, searchParams } = new URL(address);
    const path = pathname.split("/rest/v2/")[1];
    const [kind, id, action, link] = path.split("/");
    const body = init.body && JSON.parse(init.body);
    const reply = (fields = {}) => Response.json({ status: "success", ...fields });
    if (kind === "lock") return reply();
    if (init.method !== "GET") writes++;
    const refusal = kind === "bookmark" && refusals.get(`${init.method} ${body?.url ?? searchParams.get("url")}`);
    if (refusal) return Response.json({ status: "error", data: [refusal[1]] }, { status: refusal[0] });
    switch (`${init.method} ${kind}${action ? `/${action}` : ""}`) {
      case "GET folder/children": return reply({ data: list(id, searchParams.has("layers")) });
      case "GET bookmark": return reply({ data: [byUrl(searchParams.get("url"))].filter(Boolean) });
      case "POST bookmark": return reply({ item: addLink(body, body.folders) });
      case "PUT bookmark": return reply({ item: Object.assign(links.get(id), body) });
      case "POST folder": return reply({ item: addFolder(body.title, body.parent_folder) });
      case "DELETE folder":
        for (const [parent, items] of folders) if (items.some(item => item.type === "folder" && String(item.id) === id)) drop(parent, "folder", id);
        return reply();
      case "POST folder/bookmarks":
        assert(!folders.get(id).some(item => item.type === "bookmark" && String(item.id) === link), "already in this folder");
        folders.get(id).push({ type: "bookmark", id: Number(link) });
        return reply();
      case "DELETE folder/bookmarks": drop(id, "bookmark", link); return reply();
      case "PATCH folder/childorder": {
        const items = folders.get(id);
        assert.equal(body.data.length, items.length);
        folders.set(id, body.data.map(next => items.find(item => item.type === next.type && String(item.id) === String(next.id))));
        return reply();
      }
      default: return assert.fail(`Unexpected Nextcloud request ${init.method} ${path}`);
    }
  }
  return {
    tree, requests,
    get writes() { return writes; },
    get active() { return active; },
    get peak() { return peak; },
    rename(url, title) { byUrl(url).title = title; },
    addOutside(nodes) { setup(nodes, 20); },
    detach(url) { drop("10", "bookmark", String(byUrl(url).id)); },
    // The title of every URL in the account.
    titles: () => new Map([...links.values()].map(link => [link.url, link.title])),
    // Answers a lookup (GET) or creation (POST) of this URL with an error.
    refuse(url, method, status, message) { refusals.set(`${method} ${url}`, [status, message]); },
    accept() { refusals.clear(); },
    replace(nodes) { folders.clear(); folders.set("10", []).set("20", []); links.clear(); setup(nodes, 10); },
    fetch: async (address, init) => {
      requests.push(`${init.method} ${address.split("/rest/v2/")[1]}`);
      peak = Math.max(peak, ++active);
      try {
        if (latency) await delay(latency);
        return await answer(address, init);
      } finally {
        active--;
      }
    },
  };
}

const nextcloudProfile = direction => validateProfile({
  ...options, backend: "nextcloud", url: "https://cloud.example.test", remoteFolder: "10", username: "user", password: "app", direction,
});

function nextcloudClient(initial, server, direction = "both", firefox = false) {
  const client = browser(initial, [], firefox);
  let profile = nextcloudProfile(direction);
  let writes = 0;
  let state = {};
  for (const name of ["create", "remove", "update", "move"]) {
    const original = client.bookmarks[name];
    client.bookmarks[name] = (...args) => { writes++; return original(...args); };
  }
  const contents = (nodes = client.root.children) => nodes.map(({ title, url, children }) =>
    children ? folder(title, contents(children)) : { title, url });
  const sync = async approval => {
    state = await syncProfile(client, profile, state, deviceA, server.fetch, { approval, checkpoint: next => { state = next; } });
  };
  return {
    ...client, contents, sync,
    async settled() {
      const before = [writes, server.writes];
      await sync();
      assert.deepEqual([writes, server.writes], before, "a sync without changes must not write");
    },
    get writes() { return writes; },
    get state() { return state; },
    setState(next) { state = next; },
    setDirection(next) { profile = nextcloudProfile(next); },
  };
}

test("Nextcloud syncs the first copy of a repeated URL and leaves the others in the browser", async () => {
  const initial = [bookmark("a"), bookmark("b"), bookmark("a", "Copy"), folder("Work", [bookmark("a"), bookmark("a")])];
  for (const direction of ["both", "push"]) {
    const server = cloud();
    const client = nextcloudClient(initial, server, direction);
    await client.sync();
    assert.deepEqual(server.tree(), [bookmark("a"), bookmark("b"), folder("Work", [bookmark("a")])]);
    assert.deepEqual(client.contents(), initial);
    await client.settled();
  }
  const receiver = nextcloudClient(initial, cloud([bookmark("a"), bookmark("b"), folder("Work", [bookmark("a")])]), "pull");
  await receiver.settled();
  assert.deepEqual(receiver.contents(), initial);
});

test("a server deletion stops while the browser folder still has duplicates", async () => {
  for (const direction of ["both", "pull"]) {
    const server = cloud([bookmark("a"), bookmark("b")]);
    const client = nextcloudClient([bookmark("a"), bookmark("b"), bookmark("a", "Copy")], server, direction);
    await client.sync();
    server.replace([bookmark("b")]);
    await assert.rejects(client.sync(), /has duplicates.*https:\/\/example\.test\/a$/);
    assert.equal(client.root.children.length, 3);
    await client.bookmarks.remove(client.root.children[2].id);
    await client.sync();
    assert.deepEqual(client.contents(), [bookmark("b")]);
    await client.settled();
  }
});

test("reordering keeps the synced copy ahead of its duplicates", async () => {
  for (const direction of ["both", "pull"]) {
    const server = cloud([bookmark("a"), bookmark("b"), bookmark("c")]);
    const client = nextcloudClient([bookmark("a"), bookmark("b"), bookmark("a", "Copy"), bookmark("c")], server, direction);
    await client.sync();
    server.replace([bookmark("b"), bookmark("c"), bookmark("a")]);
    await client.sync();
    assert.deepEqual(client.contents(), [bookmark("b"), bookmark("c"), bookmark("a"), bookmark("a", "Copy")]);
    await client.settled();
    assert.deepEqual(server.tree(), [bookmark("b"), bookmark("c"), bookmark("a")]);
  }
});

test("a reorder interrupted after any move keeps the synced copy first and the server title", async () => {
  const initial = [bookmark("a"), bookmark("b"), bookmark("a", "Copy"), bookmark("c"), bookmark("b", "Copy"), bookmark("a", "Copy 2")];
  const firstIds = client => ["a", "b", "c"].map(name => client.root.children.find(node => node.url === bookmark(name).url).id);
  for (const firefox of [false, true]) {
    for (const direction of ["both", "pull"]) {
      for (const order of ["acb", "bac", "bca", "cab", "cba"]) {
        for (let failAfter = 1, interrupted = true; interrupted; failAfter++) {
          const server = cloud([..."abc"].map(name => bookmark(name)));
          const client = nextcloudClient(initial, server, direction, firefox);
          await client.sync();
          const ids = firstIds(client);
          server.replace([...order].map(name => bookmark(name)));
          const { move } = client.bookmarks;
          let moves = 0;
          client.bookmarks.move = async (...args) => {
            await move(...args);
            assert.deepEqual(firstIds(client), ids, `${order}: move ${moves + 1} put a duplicate first`);
            if (++moves === failAfter) throw new Error("interrupted");
          };
          interrupted = await client.sync().then(() => false, error => {
            if (error.message !== "interrupted") throw error;
            return true;
          });
          client.bookmarks.move = move;
          await client.sync();
          assert.deepEqual(firstIds(client), ids);
          const managed = client.contents().filter((node, index, nodes) => nodes.findIndex(item => item.url === node.url) === index);
          assert.deepEqual(managed, server.tree());
          assert.deepEqual(managed.map(node => node.title).sort(), ["a", "b", "c"]);
          if (!interrupted || direction === "pull") assert.deepEqual(managed.map(node => node.title), [...order]);
          await client.settled();
        }
      }
    }
  }
});

test("an over-long server URL stays on the server without blocking other writes", async () => {
  const long = { title: "Long", url: `https://example.test/${"x".repeat(8192)}` };
  const server = cloud([bookmark("a"), long, folder("Work", [long])]);
  const client = nextcloudClient([], server);
  await client.sync();
  await client.bookmarks.create({ parentId: "folder", ...bookmark("b") });
  await client.sync();
  assert.deepEqual(server.tree(), [bookmark("a"), long, folder("Work", [long]), bookmark("b")]);
  assert.deepEqual(client.contents(), [bookmark("a"), folder("Work", []), bookmark("b")]);
  await client.settled();
  await client.bookmarks.remove(client.root.children[1].id);
  await assert.rejects(client.sync(), /contains excluded bookmarks/);
});

test("Nextcloud unifies differing titles for one URL and propagates later renames", async () => {
  const titled = title => [folder("Left", [bookmark("a", title)]), folder("Right", [bookmark("a", title)])];
  const server = cloud();
  const client = nextcloudClient([folder("Left", [bookmark("a", "First")]), folder("Right", [bookmark("a", "Second")])], server);
  const settled = async title => {
    assert.deepEqual(server.tree(), titled(title));
    assert.deepEqual(client.contents(), titled(title));
    await client.settled();
  };
  await client.sync();
  await settled("First");
  for (const [index, title] of [[1, "Edited right"], [0, "Edited left"]]) {
    await client.bookmarks.update(client.root.children[index].children[0].id, { title });
    await client.sync();
    await settled(title);
  }
  server.rename(bookmark("a").url, "Edited on server");
  await client.sync();
  await settled("Edited on server");
});

test("an unedited copy added to another folder takes the established title", async () => {
  const titles = nodes => nodes.map(node => node.children[0].title);
  for (const direction of ["both", "push"]) {
    // The new copy comes first in folder order, so order alone cannot choose the right title.
    const added = [folder("Left", []), folder("Right", [bookmark("a", "Original")])];
    const server = cloud();
    const client = nextcloudClient(added, server, direction);
    await client.sync();
    await client.bookmarks.create({ parentId: client.root.children[0].id, ...bookmark("a", "Page default") });
    await client.sync();
    assert.deepEqual(titles(server.tree()), ["Original", "Original"]);
    assert.deepEqual(titles(client.contents()), direction === "both" ? ["Original", "Original"] : ["Page default", "Original"]);
    await client.settled();
    await client.bookmarks.update(client.root.children[0].children[0].id, { title: "Edited" });
    await client.sync();
    assert.deepEqual(titles(server.tree()), ["Edited", "Edited"]);
    await client.settled();
  }
});

test("a first Nextcloud sync prefers the server title over differing browser titles", async () => {
  for (const direction of ["both", "push"]) {
    for (const right of ["Original", "Other"]) {
      const server = cloud([folder("Right", [bookmark("a", "Original")])]);
      const client = nextcloudClient([folder("Left", [bookmark("a", "Page default")]), folder("Right", [bookmark("a", right)])], server, direction);
      await client.sync();
      assert.deepEqual(server.tree().map(node => node.children[0].title), ["Original", "Original"]);
      await client.settled();
    }
  }
});

test("the first of two different renames in folder order wins", async () => {
  for (const direction of ["both", "push"]) {
    const server = cloud();
    const client = nextcloudClient([folder("Left", [bookmark("a")]), folder("Right", [bookmark("a")]), folder("New", [])], server, direction);
    await client.sync();
    for (const [index, title] of [[1, "Second"], [0, "First"]]) {
      await client.bookmarks.update(client.root.children[index].children[0].id, { title });
    }
    await client.bookmarks.create({ parentId: client.root.children[2].id, ...bookmark("a", "Page default") });
    await client.bookmarks.move(client.root.children[2].id, { parentId: "folder", index: 0 });
    await client.sync();
    assert.deepEqual(server.tree().map(node => node.children[0].title), ["First", "First", "First"]);
    await client.settled();
  }
});

test("a rename interrupted after the server write still wins on retry", async () => {
  const server = cloud();
  const client = nextcloudClient([folder("Left", [bookmark("a")]), folder("Right", [bookmark("a")])], server);
  await client.sync();
  await client.bookmarks.update(client.root.children[1].children[0].id, { title: "Edited" });
  const { update } = client.bookmarks;
  client.bookmarks.update = async () => { throw new Error("interrupted"); };
  await assert.rejects(client.sync(), /interrupted/);
  assert.equal(server.tree()[0].children[0].title, "Edited");
  client.bookmarks.update = update;
  await client.sync();
  assert.deepEqual(client.contents(), server.tree());
  assert.equal(client.contents()[0].children[0].title, "Edited");
  await client.settled();
});

test("send-only sync keeps differing browser titles without alternating the server title", async () => {
  const server = cloud();
  const initial = [folder("Left", [bookmark("a", "First")]), folder("Right", [bookmark("a", "Second")])];
  const client = nextcloudClient(initial, server, "push");
  await client.sync();
  assert.deepEqual(server.tree().map(node => node.children[0].title), ["First", "First"]);
  await client.settled();
  await client.settled();
  assert.deepEqual(client.contents(), initial);
  assert.equal(client.writes, 0);
  await client.bookmarks.update(client.root.children[1].children[0].id, { title: "Edited" });
  await client.sync();
  assert.deepEqual(server.tree().map(node => node.children[0].title), ["Edited", "Edited"]);
  await client.settled();
  assert.equal(client.contents()[0].children[0].title, "First");
});

test("WebDAV still syncs repeated URLs and differing titles unchanged", async () => {
  const storage = dav();
  const initial = [bookmark("a"), bookmark("a", "Copy"), folder("Work", [bookmark("a", "Other")])];
  const client = browser(initial);
  const profile = validateProfile(options);
  const state = await syncProfile(client, profile, {}, deviceA, storage.fetch);
  assert.deepEqual(JSON.parse(storage.body).bookmarks, initial);
  assert.deepEqual(state.base, initial);
  await syncProfile(client, profile, state, deviceA, storage.fetch);
  assert.equal(storage.writes, 1);
  const other = browser([]);
  await syncProfile(other, profile, {}, deviceB, storage.fetch);
  assert.deepEqual(other.root.children.map(node => node.title), ["a", "Copy", "Work"]);
});

const refused = bookmark("refused");
// As Bookmarks and its web server answer: a malformed host on lookup or creation, and an over-long request.
const urlRefusals = [["GET", 400, "Failed to parse URL"], ["POST", 400, "Invalid URL"], ["GET", 414, ""], ["POST", 414, ""], ["POST", 422, ""]];

test("a URL that Nextcloud refuses stops one sync and is excluded from the next", async () => {
  for (const [method, status, message] of urlRefusals) {
    for (const direction of ["both", "push"]) {
      for (const nested of [false, true]) {
        const wrap = nodes => nested ? [folder("Work", nodes)] : nodes;
        const initial = wrap([bookmark("a"), refused, bookmark("b"), { ...refused, title: "Copy" }]);
        const server = cloud();
        server.refuse(refused.url, method, status, message);
        const client = nextcloudClient(initial, server, direction);
        await assert.rejects(client.sync(), new RegExp(`HTTP ${status}\\. Bookmark: ${refused.url}$`));
        assert.deepEqual(client.state.refused, [refused.url]);
        assert(!client.state.base);
        await client.sync();
        assert.deepEqual(server.tree(), wrap([bookmark("a"), bookmark("b")]));
        assert.deepEqual(client.contents(), initial);
        assert.deepEqual(client.state.refused, [refused.url]);
        assert.equal(client.state.pending, null);
        await client.settled();
        assert.equal(client.writes, 0);
      }
    }
  }
});

test("each refused URL stops one sync, up to a limit", async () => {
  const server = cloud();
  const urls = many("refused", 101);
  for (const { url } of urls) server.refuse(url, "GET", 400, "Failed to parse URL");
  const client = nextcloudClient([bookmark("a"), urls[0], bookmark("b"), urls[1], bookmark("c")], server);
  await assert.rejects(client.sync(), /refused0$/);
  await assert.rejects(client.sync(), /refused1$/);
  await client.sync();
  assert.deepEqual(server.tree(), [bookmark("a"), bookmark("b"), bookmark("c")]);
  await client.settled();
  for (const node of urls.slice(2)) await client.bookmarks.create({ parentId: "folder", ...node });
  for (const { url } of urls.slice(2)) await assert.rejects(client.sync(), new RegExp(`${url}$`));
  await assert.rejects(client.sync(), /refused100$/);
  assert.deepEqual(client.state.refused, urls.slice(0, 100).map(node => node.url));
});

test("errors that do not concern the URL never mark it as refused", async () => {
  const errors = [[401, ""], [403, ""], [423, ""], [429, ""], [500, "Invalid URL"], [503, ""],
    // Bookmarks also answers 400 for a missing permission, a reached limit, and database errors.
    [400, "Could not add bookmark"], [400, "User limit exceeded"], [400, "Bookmark already exists"]];
  for (const method of ["GET", "POST"]) {
    for (const [status, message] of errors) {
      const server = cloud();
      server.refuse(refused.url, method, status, message);
      const client = nextcloudClient([bookmark("a"), refused, bookmark("b")], server);
      for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(client.sync(), /Bookmark: https/);
      assert(!client.state.refused?.length, `${method} ${status} ${message}`);
      server.accept();
      await client.sync();
      assert.deepEqual(server.tree(), [bookmark("a"), refused, bookmark("b")]);
    }
  }
  const server = cloud();
  const offline = nextcloudClient([refused], { ...server, fetch: async (url, init) => {
    if (url.includes("/bookmark?")) throw new TypeError("offline");
    return server.fetch(url, init);
  } });
  await assert.rejects(offline.sync(), /Could not reach/);
  assert(!offline.state.refused?.length);
});

test("removing a refused bookmark from the browser forgets its URL", async () => {
  const server = cloud();
  server.refuse(refused.url, "GET", 400, "Failed to parse URL");
  const client = nextcloudClient([bookmark("a"), folder("Work", [refused])], server);
  await assert.rejects(client.sync());
  await client.sync();
  await client.bookmarks.remove(client.root.children[1].children[0].id);
  await client.sync();
  assert.deepEqual(client.state.refused, []);
  server.accept();
  await client.bookmarks.create({ parentId: "folder", ...refused });
  await client.sync();
  assert.deepEqual(server.tree(), [bookmark("a"), folder("Work", []), refused]);
});

test("a refused bookmark is never deleted from the browser or the server", async () => {
  // The server already holds the bookmark, but its lookup is refused once the user moves it.
  for (const direction of ["both", "push"]) {
    const server = cloud();
    const client = nextcloudClient([folder("Left", [bookmark("a"), refused]), folder("Right", [])], server, direction);
    await client.sync();
    server.refuse(refused.url, "GET", 414, "");
    const [left, right] = client.root.children;
    await client.bookmarks.remove(left.children[1].id);
    await client.bookmarks.create({ parentId: right.id, ...refused });
    await client.bookmarks.create({ parentId: right.id, ...bookmark("b") });
    const moved = client.contents();
    await assert.rejects(client.sync(), /HTTP 414/);
    await client.sync();
    assert.deepEqual(server.tree(), [folder("Left", [bookmark("a"), refused]), folder("Right", [bookmark("b")])]);
    assert.deepEqual(client.contents(), moved);
    await client.settled();
  }
  // Another device deletes the folder that holds the refused bookmark.
  const server = cloud();
  server.refuse(refused.url, "POST", 400, "Invalid URL");
  const client = nextcloudClient([bookmark("a"), folder("Work", [bookmark("b"), refused])], server);
  await assert.rejects(client.sync());
  await client.sync();
  server.replace([bookmark("a")]);
  await assert.rejects(client.sync(), /contains excluded bookmarks/);
  assert.deepEqual(client.contents(), [bookmark("a"), folder("Work", [bookmark("b"), refused])]);
});

test("a refusal during a reviewed deletion keeps one backup and still asks about the new plan", async () => {
  const server = cloud(many("old", 6));
  server.refuse(refused.url, "GET", 400, "Failed to parse URL");
  const client = nextcloudClient([bookmark("a"), refused], server, "push");
  await assert.rejects(client.sync(), /would remove many/);
  await assert.rejects(client.sync(client.state.review.token), /HTTP 400/);
  assert.equal(server.tree().length, 7);
  await assert.rejects(client.sync(), /would remove many/);
  await client.sync(client.state.review.token);
  assert.deepEqual(server.tree(), [bookmark("a")]);
  assert.deepEqual(client.contents(), [bookmark("a"), refused]);
  for (const node of many("old", 6)) assert(client.state.backups.some(backup => backup.server.some(item => item.url === node.url)));
});

const nested = () => [
  ...many("top", 12),
  folder("Work", [...many("work", 9), folder("Deep", many("deep", 11)), bookmark("last")]),
  bookmark("between"),
  folder("Home", many("home", 10)),
];
const countRequests = (server, prefix) => server.requests.filter(line => line.startsWith(prefix)).length;

test("many new Nextcloud bookmarks are created a few at a time in the right folders and order", async t => {
  for (const direction of ["both", "push"]) {
    const latency = 10;
    const server = cloud([], latency);
    const client = nextcloudClient(nested(), server, direction);
    const start = performance.now();
    await client.sync();
    const elapsed = performance.now() - start;
    assert.deepEqual(server.tree(), nested());
    assert.deepEqual(client.contents(), nested());
    assert.equal(server.peak, 4);
    assert.equal(countRequests(server, "GET bookmark?"), 44);
    assert.equal(countRequests(server, "POST bookmark"), 44);
    assert.equal(countRequests(server, "PATCH"), 4);
    // One request at a time would need at least this long.
    const sequential = server.requests.length * latency;
    t.diagnostic(`${direction}: ${server.requests.length} requests in ${Math.round(elapsed)} ms, ${sequential} ms one at a time`);
    assert(elapsed < sequential * 0.8);
    await client.settled();
    const other = nextcloudClient([], server);
    await other.sync();
    assert.deepEqual(other.contents(), nested());
  }
});

test("a URL added to several folders in one sync becomes one Nextcloud bookmark", async () => {
  const shared = bookmark("shared");
  const initial = [shared, folder("Left", [shared, bookmark("a")]), folder("Right", [bookmark("b"), shared])];
  // The cloud rejects a second bookmark with the same URL.
  const server = cloud([], 2);
  const client = nextcloudClient(initial, server);
  await client.sync();
  assert.deepEqual(server.tree(), initial);
  assert.equal(countRequests(server, `GET bookmark?url=${encodeURIComponent(shared.url)}`), 1);
  assert.equal(countRequests(server, "POST bookmark"), 3);
  assert.equal(server.requests.filter(line => /^POST folder\/\d+\/bookmarks\//.test(line)).length, 2);
  await client.settled();
});

test("a failure among concurrent Nextcloud requests stops the sync, and later syncs converge", async () => {
  const errors = [["GET", 400, "Failed to parse URL"], ["POST", 400, "Invalid URL"], ["GET", 500, ""], ["POST", 500, ""],
    ["GET", 401, ""], ["POST", 423, ""], ["POST", 429, ""]];
  for (const [method, status, message] of errors) {
    const failing = bookmark("work4");
    const server = cloud([], 2);
    server.refuse(failing.url, method, status, message);
    const client = nextcloudClient(nested(), server);
    await assert.rejects(client.sync(), new RegExp(`Bookmark: ${failing.url}$`));
    assert.equal(server.active, 0);
    // The 16 bookmarks before it, itself, and at most three in flight with it.
    assert(countRequests(server, "GET bookmark?") <= 20);
    assert.equal(countRequests(server, "PATCH"), 0);
    assert.equal(server.requests.at(-1), "DELETE lock");
    assert.deepEqual(client.state.refused ?? [], status === 400 ? [failing.url] : []);
    if (status !== 400) server.accept();
    await client.sync();
    const drop = nodes => nodes.filter(node => status !== 400 || node.url !== failing.url)
      .map(node => node.children ? folder(node.title, drop(node.children)) : node);
    assert.deepEqual(server.tree(), drop(nested()));
    assert.deepEqual(client.contents(), nested());
    await client.settled();
  }
});

test("no Nextcloud request starts after another one failed", async () => {
  const server = cloud([], 2);
  let failed = false;
  const late = [];
  const client = nextcloudClient(many("item", 20), { ...server, fetch: async (url, init) => {
    if (failed) late.push(`${init.method} ${url.split("/rest/v2/")[1]}`);
    if (init.method === "GET" && url.includes("item6&")) {
      failed = true;
      return new Response(null, { status: 503 });
    }
    return server.fetch(url, init);
  } });
  await assert.rejects(client.sync(), /HTTP 503\. Bookmark: .*item6$/);
  assert.deepEqual(late, ["DELETE lock"]);
  assert.equal(server.active, 0);
});

test("concurrent Nextcloud writes wait for one recovery journal", async () => {
  const profile = nextcloudProfile("both");
  const run = async server => {
    const saved = [];
    let state = {};
    const checkpoint = async next => {
      const writes = server.writes;
      await delay(5);
      assert.equal(server.writes, writes, "a write was sent while the journal was being saved");
      state = next;
      saved.push({ pending: Boolean(next.pending), writes });
    };
    const sync = syncProfile(browser(many("item", 10)), profile, state, deviceA, server.fetch, { checkpoint });
    return { sync, saved, state: () => state };
  };
  const server = cloud([], 1);
  const good = await run(server);
  await good.sync;
  assert.equal(server.peak, 4);
  assert.deepEqual(good.saved, [{ pending: true, writes: 0 }, { pending: false, writes: 11 }]);

  // The first write is rejected before any other is sent, so the journal can be undone.
  const denied = cloud([], 1);
  denied.refuse(bookmark("item0").url, "POST", 403, "");
  const bad = await run(denied);
  await assert.rejects(bad.sync, /denied access/);
  assert.equal(denied.writes, 1);
  assert.deepEqual(bad.saved, [{ pending: true, writes: 0 }, { pending: false, writes: 1 }]);
  assert.equal(bad.state().pending, null);
});

test("the backup of a reviewed deletion outlives later small deletions", async () => {
  const profile = validateProfile(options);
  const storage = dav();
  const client = browser(many("item", 40));
  let state = {};
  const sync = async (approval, fetcher = storage.fetch) => {
    state = await syncProfile(client, profile, state, deviceA, fetcher, { approval, checkpoint: next => { state = next; } });
  };
  const remove = async count => {
    for (const node of client.root.children.slice(0, count)) await client.bookmarks.remove(node.id);
  };
  const sizes = () => state.backups.map(item => `${item.server.length}${item.reviewed ? " reviewed" : ""}`);
  await sync();
  await remove(20);
  await assert.rejects(sync(), /remove many/);
  await sync(state.review.token);
  assert.deepEqual(sizes(), ["40 reviewed"]);
  for (let count = 0; count < 6; count++) {
    await remove(1);
    await sync();
  }
  assert.deepEqual(sizes(), ["15", "16", "17", "18", "40 reviewed"]);

  // A rejected write puts back the backup that its own backup pushed out.
  await remove(1);
  const failing = code => async (url, init) => init.method === "PUT" ? new Response(null, { status: code }) : storage.fetch(url, init);
  await assert.rejects(sync(undefined, failing(403)), /denied access/);
  assert.deepEqual(sizes(), ["15", "16", "17", "18", "40 reviewed"]);
  await sync();
  assert.deepEqual(sizes(), ["14", "15", "16", "17", "40 reviewed"]);

  // The flag also survives an uncertain reviewed write, whose retry needs its own approval.
  await remove(7);
  await assert.rejects(sync(), /remove many/);
  await assert.rejects(sync(state.review.token, failing(500)), /HTTP 500/);
  assert.deepEqual(sizes(), ["13 reviewed", "14", "15", "16", "40 reviewed"]);
});

test("with only reviewed backups, a new small one replaces the oldest", async () => {
  const profile = validateProfile(options);
  const storage = dav();
  const client = browser(many("item", 3));
  const old = (createdAt, reviewed) => ({ createdAt, browser: [], server: [], ...(reviewed && { reviewed }) });
  let state = await syncProfile(client, profile, { backups: [5, 4, 3, 2, 1].map(time => old(time, true)) }, deviceA, storage.fetch);
  const times = () => state.backups.slice(1).map(item => item.createdAt);
  for (let count = 0; count < 2; count++) {
    await client.bookmarks.remove(client.root.children[0].id);
    state = await syncProfile(client, profile, state, deviceA, storage.fetch);
    assert.equal(state.backups[0].server.length, 3 - count);
    assert(!state.backups[0].reviewed);
    assert.deepEqual(times(), [5, 4, 3, 2]);
  }
  state.backups = [old(5), old(4, true), old(3), old(2, true), old(1)];
  state = await syncProfile(client, profile, { ...state, backup: old(0) }, deviceA, storage.fetch);
  assert.deepEqual(state.backups.map(item => item.createdAt), [5, 4, 3, 2, 1]);
});

test("a reviewed retry marks the backup it adds or reuses", async () => {
  for (const added of [0, 5]) {
    const storage = dav();
    const sender = browser(many("item", 9));
    const profile = validateProfile(options);
    const sent = await syncProfile(sender, profile, {}, deviceA, storage.fetch);
    const target = receiver(many("item", 9), storage);
    // Four of nine removals need no review. The retry has to remove more, so it does.
    for (const node of sender.root.children.slice(0, 4)) await sender.bookmarks.remove(node.id);
    const next = await syncProfile(sender, profile, sent, deviceA, storage.fetch);
    target.failAfter(0);
    await assert.rejects(target.sync(), /interrupted/);
    assert.deepEqual(target.state.backups.map(item => Boolean(item.reviewed)), [false]);
    for (const node of sender.root.children.slice(0, 3)) await sender.bookmarks.remove(node.id);
    await syncProfile(sender, profile, next, deviceA, storage.fetch);
    for (const node of many("new", added)) await target.client.bookmarks.create({ parentId: "folder", ...node });
    target.failAfter(1);
    await assert.rejects(target.sync(), /remove many/);
    await assert.rejects(target.sync(target.state.review.token), /interrupted/);
    assert.deepEqual(target.state.backups.map(item => Boolean(item.reviewed)), added ? [true, false] : [true]);
    target.failAfter(Infinity);
    await assert.rejects(target.sync(), /remove many/);
    await target.sync(target.state.review.token);
    assert.equal(target.client.root.children.length, 2);
    assert.deepEqual(target.state.backups.map(item => Boolean(item.reviewed)), added ? [true, false] : [true]);
  }
});

const addFirst = async (client, node, parentId = "folder") => {
  const { id } = await client.bookmarks.create({ parentId, ...node });
  await client.bookmarks.move(id, { parentId, index: 0 });
  return id;
};
const moveInto = (id, from, to) => {
  const node = from.children.splice(from.children.findIndex(item => item.id === id), 1)[0];
  to.children.push({ ...node, parentId: to.id });
};

test("a new copy placed before the synced bookmark does not replace it", async () => {
  for (const firefox of [false, true]) {
    for (const direction of ["both", "push", "pull"]) {
      for (const nested of [false, true]) {
        const wrap = nodes => nested ? [folder("Work", nodes)] : nodes;
        const server = cloud(wrap([bookmark("a"), bookmark("b")]));
        const client = nextcloudClient(wrap([bookmark("a"), bookmark("b")]), server, direction, firefox);
        await client.sync();
        const parent = nested ? client.root.children[0] : client.root;
        const [original] = parent.children;
        await addFirst(client, bookmark("a", "Copy"), parent.id);
        await client.settled();
        await client.settled();
        assert.deepEqual(server.tree(), wrap([bookmark("a"), bookmark("b")]));
        assert.deepEqual(client.contents(), wrap([bookmark("a", "Copy"), bookmark("a"), bookmark("b")]));

        // Later edits on either side still concern the original, and the copy is still an extra one.
        if (direction !== "pull") {
          await client.bookmarks.update(original.id, { title: "Edited" });
          await client.sync();
          assert.deepEqual(server.tree(), wrap([bookmark("a", "Edited"), bookmark("b")]));
        }
        if (direction !== "push") {
          server.replace(wrap([bookmark("b"), bookmark("a", "Server")]));
          await client.sync();
          assert.deepEqual(client.contents(), wrap([bookmark("a", "Copy"), bookmark("b"), bookmark("a", "Server")]));
          server.replace(wrap([bookmark("b")]));
          await assert.rejects(client.sync(), /has duplicates/);
        }
      }
    }
  }
});

test("a rename and a new copy placed first in one sync keep the renamed bookmark", async () => {
  const server = cloud();
  const client = nextcloudClient([bookmark("a")], server);
  await client.sync();
  await client.bookmarks.update(client.root.children[0].id, { title: "Edited" });
  await addFirst(client, bookmark("a"));
  await client.sync();
  assert.deepEqual(server.tree(), [bookmark("a", "Edited")]);
  assert.deepEqual(client.contents(), [bookmark("a"), bookmark("a", "Edited")]);
  await client.settled();
});

test("bookmarks and folders that a sync creates in the browser are remembered too", async () => {
  const server = cloud([folder("Work", [bookmark("a")]), bookmark("b")]);
  const client = nextcloudClient([], server);
  await client.sync();
  await addFirst(client, bookmark("a", "Copy"), client.root.children[0].id);
  await addFirst(client, bookmark("b", "Copy"));
  await client.settled();
  assert.deepEqual(server.tree(), [folder("Work", [bookmark("a")]), bookmark("b")]);
});

test("the first remaining copy takes over when the synced one is deleted or moved away", async () => {
  for (const deleted of [true, false]) {
    const server = cloud();
    const client = nextcloudClient([bookmark("a"), folder("Other", [bookmark("a")])], server);
    await client.sync();
    const [original, other] = client.root.children;
    const kept = other.children[0].id;
    await addFirst(client, bookmark("a", "Second"));
    await addFirst(client, bookmark("a", "First"));
    await client.settled();
    if (deleted) await client.bookmarks.remove(original.id);
    else moveInto(original.id, client.root, client.root.children.find(node => node.children));
    await client.sync();
    // The copy that took over counts as a rename, so its title is the URL's title everywhere.
    assert.deepEqual(server.tree(), [bookmark("a", "First"), folder("Other", [bookmark("a", "First")])]);
    assert.deepEqual(client.contents(), [bookmark("a", "First"), bookmark("a", "Second"),
      folder("Other", [bookmark("a", "First"), ...(deleted ? [] : [bookmark("a")])])]);
    assert.equal(client.root.children[2].children[0].id, kept);
    await client.settled();
    await addFirst(client, bookmark("a", "Third"));
    await client.settled();
  }
});

test("each device keeps its own synced copy", async () => {
  const server = cloud();
  const a = nextcloudClient([bookmark("a")], server);
  const b = nextcloudClient([bookmark("x"), bookmark("a")], server);
  await a.sync();
  await b.sync();
  await a.sync();
  const names = client => client.root.children.map(node => node.title);
  await addFirst(a, bookmark("a", "Copy A"));
  await b.bookmarks.create({ parentId: "folder", ...bookmark("a", "Copy B") });
  const before = [names(a), names(b)];
  for (const client of [a, b, a, b]) await client.settled();
  assert.deepEqual([names(a), names(b)], before);
  server.rename(bookmark("a").url, "Server");
  await a.sync();
  await b.sync();
  assert.deepEqual([names(a), names(b)], before.map(list => list.map(name => name === "a" ? "Server" : name)));
});

test("remembered browser IDs follow the synced bookmarks and are saved only when they change", async () => {
  const server = cloud();
  const client = nextcloudClient([bookmark("a"), folder("Work", [bookmark("b")])], server);
  await client.sync();
  const ids = nodes => nodes.flatMap(node => [node.id, ...ids(node.children ?? [])]);
  assert.deepEqual(ids(client.state.base), ["1", "2", "3"]);
  const fields = Object.keys(client.state);

  const copy = await addFirst(client, bookmark("a"));
  const { base } = client.state;
  await client.settled();
  assert.equal(client.state.base, base);
  await client.bookmarks.remove("1");
  // The trees are equal, but another bookmark is the synced one now.
  await client.settled();
  assert.deepEqual(ids(client.state.base), [copy, "2", "3"]);
  assert.deepEqual(Object.keys(client.state), fields);

  // Chromium returns stored objects with sorted keys, and an older version stored no IDs.
  const profile = nextcloudProfile("both");
  const sorted = nodes => nodes.map(({ children, id, title, url }) => children ? { children: sorted(children), id, title } : { id, title, url });
  for (const [stored, saves] of [[sorted(client.state.base), 0], [client.contents(), 1]]) {
    let count = 0;
    const result = await syncProfile(client, profile, { ...client.state, base: stored }, deviceA, server.fetch, { checkpoint: () => { count++; } });
    assert.equal(count, saves);
    assert.deepEqual(ids(result.base), [copy, "2", "3"]);
  }
});

test("a sync interrupted before its state is saved keeps the synced copy", async () => {
  for (const firefox of [false, true]) {
    for (let failAfter = 1, interrupted = true; interrupted; failAfter++) {
      const server = cloud([..."abc"].map(name => bookmark(name)));
      const client = nextcloudClient([..."abc"].map(name => bookmark(name)), server, "both", firefox);
      await client.sync();
      const original = client.root.children[0].id;
      await addFirst(client, bookmark("a", "Copy"));
      await client.bookmarks.create({ parentId: "folder", ...bookmark("a", "Copy 2") });
      server.replace([bookmark("c"), bookmark("b", "Server b"), bookmark("a", "Server a")]);
      const originals = { move: client.bookmarks.move, update: client.bookmarks.update };
      let calls = 0;
      for (const [name, call] of Object.entries(originals)) {
        client.bookmarks[name] = async (...args) => {
          await call(...args);
          if (++calls === failAfter) throw new Error("interrupted");
        };
      }
      interrupted = await client.sync().then(() => false, error => {
        assert.equal(error.message, "interrupted");
        return true;
      });
      Object.assign(client.bookmarks, originals);
      await client.sync();
      assert.equal(client.root.children.find(node => node.id === original).title, "Server a");
      assert.deepEqual(client.contents().map(node => node.title).filter(title => title.startsWith("Copy")).sort(), ["Copy", "Copy 2"]);
      assert.deepEqual(server.tree().map(node => node.title).sort(), ["Server a", "Server b", "c"]);
      await client.settled();
    }
  }
});

test("WebDAV state holds no browser IDs", async () => {
  const state = await syncProfile(browser([bookmark("a"), bookmark("a", "Copy")]), validateProfile(options), {}, deviceA, dav().fetch);
  assert.deepEqual(state.base, [bookmark("a"), bookmark("a", "Copy")]);
});

const rows = (nodes, path = []) => nodes.flatMap(node => node.children ? rows(node.children, [...path, node.title])
  : [JSON.stringify([path, node.title, node.url])]);
const contents = nodes => nodes.map(({ title, url, children }) => children ? folder(title, contents(children)) : { title, url });
const davWorld = (initial, storage, direction = "both", more = {}) => ({
  client: browser(initial), fetch: storage.fetch, state: {}, profile: validateProfile({ ...options, direction, ...more }),
  server: () => storage.body ? JSON.parse(storage.body).bookmarks ?? [] : [],
});
const cloudWorld = (initial, server, direction = "both") => ({
  client: browser(initial), fetch: server.fetch, state: {}, profile: nextcloudProfile(direction), server: () => server.tree(), account: server.titles,
});
const sync = (world, approval) => syncProfile(world.client, world.profile, world.state, deviceA, world.fetch,
  { approval, checkpoint: next => { world.state = next; } }).then(state => { world.state = state; });
const totals = side => Object.fromEntries(["added", "removed", "moved", "renamed"].map(name => [name, side[name].total]).filter(([, total]) => total));
const titles = list => list.items.map(item => item.title);

// Runs a preview and proves that it only reads.
async function preview(world) {
  const before = structuredClone([world.state, contents(world.client.root.children), world.server()]);
  const requests = [];
  const bookmarks = { ...world.client.bookmarks };
  for (const name of ["create", "remove", "update", "move"]) bookmarks[name] = () => assert.fail(`the preview called ${name}`);
  const plan = await previewSync({ ...world.client, bookmarks }, world.profile, world.state, deviceA, (url, init) => {
    requests.push(init.method);
    return world.fetch(url, init);
  });
  assert(requests.every(method => method === "GET"), requests.join());
  assert.deepEqual([world.state, contents(world.client.root.children), world.server()], before);
  return plan;
}

// The bookmarks of `before` after the changes in the plan, which must all apply to it.
function applied(before, side) {
  const result = rows(before);
  for (const { path, title, url } of [...side.removed.items, ...side.renamed.items.map(item => ({ ...item, title: item.oldTitle })),
    ...side.moved.items.map(item => ({ ...item, path: item.from, title: item.oldTitle }))]) {
    const index = result.indexOf(JSON.stringify([path, title, url]));
    assert(index >= 0, `${title} is not there to change`);
    result.splice(index, 1);
  }
  for (const { path, title, url } of [...side.added.items, ...side.moved.items, ...side.renamed.items]) result.push(JSON.stringify([path, title, url]));
  return result.sort();
}

// Runs a preview, then the real sync, and compares what changed with the plan.
async function agree(world) {
  const plan = await preview(world);
  const trees = () => [contents(world.client.root.children), world.server()];
  const before = trees();
  const account = world.account?.();
  if (plan.stop) {
    await assert.rejects(sync(world), error => error.message === plan.stop);
    assert.deepEqual(trees(), before);
    return plan;
  }
  if (plan.review) {
    await assert.rejects(sync(world), /remove many/);
    // Both reviews name the same plan, and the list holds as many bookmarks as the review counts.
    assert.equal(world.state.review.token, plan.review.token);
    assert.deepEqual([plan.browser.removed.total, plan.server.removed.total],
      [world.state.review.browser.removed, world.state.review.server.removed]);
  }
  await sync(world, plan.review?.token);
  const folders = nodes => nodes.reduce((count, node) => count + (node.children ? 1 + folders(node.children) : 0), 0);
  for (const [index, side] of [plan.browser, plan.server].entries()) {
    const after = trees()[index];
    assert.deepEqual(rows(after).sort(), applied(before[index], side));
    assert.equal(folders(after) - folders(before[index]), side.folders.added - side.folders.removed);
    assert.equal(side.order, !side.folders.added && !side.folders.removed && !Object.keys(totals(side)).length &&
      JSON.stringify(after) !== JSON.stringify(before[index]));
  }
  if (account) {
    // Every title in the account that changed is in one of the lists.
    const { elsewhere, renamed, moved } = plan.server;
    const next = new Map([...renamed.items, ...moved.items].map(item => [item.url, item.title]));
    for (const { url, title, oldTitle } of elsewhere?.items ?? []) {
      assert.equal(account.get(url), oldTitle);
      assert.notEqual(title, oldTitle);
      next.set(url, title);
    }
    const now = world.account();
    for (const [url, title] of account) assert.equal(now.get(url), next.get(url) ?? title, `the title of ${url}`);
  }
  const settled = await preview(world);
  for (const side of [settled.browser, settled.server]) {
    assert.deepEqual([totals(side), side.folders, side.order], [{}, { added: 0, removed: 0 }, false]);
  }
  return plan;
}

const outsideTitle = "Outside title";
// A server whose account already has the bookmark "a" outside the synced folder, under another title.
function elsewhere(more = []) {
  const server = cloud();
  server.addOutside([bookmark("a", outsideTitle), ...more]);
  return server;
}
const titleOf = (server, name = "a") => server.titles().get(bookmark(name).url);
// Stored state comes back as a copy, and Chromium sorts its keys.
const restart = client => client.setState(JSON.parse(JSON.stringify(client.state, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([x], [y]) => x < y ? -1 : 1)) : value)));

test("an address already in the Nextcloud account keeps its title, and a new one gets the browser title", async () => {
  for (const direction of ["both", "push"]) {
    for (const wrap of [node => [node], node => [folder("Work", [folder("Deep", [node])])]]) {
      const server = elsewhere();
      const client = nextcloudClient([...wrap(bookmark("a", "Mine")), bookmark("new", "New title")], server, direction);
      await client.sync();
      assert.deepEqual(server.tree("20"), [bookmark("a", outsideTitle)]);
      assert.deepEqual(server.tree(), [...wrap(bookmark("a", outsideTitle)), bookmark("new", "New title")]);
      assert.equal(countRequests(server, "PUT"), 0);
      const kept = direction === "both" ? outsideTitle : "Mine";
      assert.deepEqual(client.contents(), [...wrap(bookmark("a", kept)), bookmark("new", "New title")]);
      assert.deepEqual(contents(client.state.base), client.contents());
      await client.settled();
      restart(client);
      await client.settled();
      assert.equal(countRequests(server, "GET bookmark?"), 2, "each address is looked up once");
    }
  }
});

test("a later rename of a bookmark that kept its Nextcloud title is sent", async () => {
  for (const direction of ["both", "push"]) {
    const server = elsewhere();
    const client = nextcloudClient([bookmark("a", "Mine")], server, direction);
    await client.sync();
    restart(client);
    for (const title of ["Edited", "Mine", "Edited again"]) {
      await client.bookmarks.update(client.root.children[0].id, { title });
      await client.sync();
      assert.deepEqual([titleOf(server), client.contents()], [title, [bookmark("a", title)]]);
      await client.settled();
    }
  }
});

test("a send-only profile leaves a kept Nextcloud title alone until the browser bookmark is renamed", async () => {
  const server = elsewhere();
  const client = nextcloudClient([folder("Left", [bookmark("a", "Mine")]), folder("Right", [])], server, "push");
  await client.sync();
  const [left, right] = client.root.children;
  // Moving, copying, and a rename on the server are not renames in the browser.
  const { id } = left.children[0];
  left.children = [];
  right.children.push({ id, parentId: right.id, ...bookmark("a", "Mine") });
  await client.sync();
  assert.deepEqual(server.tree(), [folder("Left", []), folder("Right", [bookmark("a", outsideTitle)])]);
  await client.settled();
  await client.bookmarks.create({ parentId: left.id, ...bookmark("a", "Page default") });
  await client.sync();
  assert.equal(titleOf(server), outsideTitle);
  await client.bookmarks.remove(id);
  await client.sync();
  assert.deepEqual(server.tree(), [folder("Left", [bookmark("a", outsideTitle)]), folder("Right", [])]);
  server.rename(bookmark("a").url, "Renamed on server");
  await client.settled();
  assert.equal(titleOf(server), "Renamed on server");
  assert.deepEqual(client.contents(), [folder("Left", [bookmark("a", "Page default")]), folder("Right", [])]);
  // Replacing the browser bookmark by another one is not a rename either.
  await client.bookmarks.remove(left.children[0].id);
  await client.bookmarks.create({ parentId: left.id, ...bookmark("a", "Added again") });
  await client.sync();
  await client.settled();
  assert.equal(titleOf(server), "Renamed on server");
  assert.deepEqual(client.contents()[0], folder("Left", [bookmark("a", "Added again")]));
  // Once the titles match, nothing is remembered and the profile mirrors the browser title again.
  server.rename(bookmark("a").url, "Added again");
  await client.settled();
  assert(!JSON.stringify(client.state).includes("kept"));
  server.rename(bookmark("a").url, "Renamed on server");
  await client.sync();
  assert.equal(titleOf(server), "Added again");
});

test("a kept Nextcloud title reaches the browser when a send-only profile becomes bidirectional", async () => {
  const server = elsewhere();
  const client = nextcloudClient([bookmark("a", "Mine")], server, "push");
  await client.sync();
  client.setDirection("both");
  await client.sync();
  assert.deepEqual([titleOf(server), client.contents()], [outsideTitle, [bookmark("a", outsideTitle)]]);
  await client.settled();
});

test("every copy of an address takes the title that Nextcloud already has", async () => {
  for (const direction of ["both", "push"]) {
    const slash = title => ({ title, url: "https://slash.test/" });
    const server = elsewhere([{ title: "Slashless", url: "https://slash.test" }]);
    const initial = [folder("Left", [bookmark("a", "First"), slash("Mine"), bookmark("b", "One")]),
      folder("Right", [bookmark("a", outsideTitle), bookmark("b", "Two")])];
    const client = nextcloudClient(initial, server, direction);
    await client.sync();
    const names = nodes => nodes.map(node => node.children.map(item => item.title));
    assert.deepEqual(names(server.tree()), [[outsideTitle, "Slashless", "One"], [outsideTitle, "One"]]);
    assert.deepEqual(names(client.contents()), names(direction === "both" ? server.tree() : initial));
    assert.equal(countRequests(server, "PUT"), 0);
    await client.settled();
  }
});

test("a rename wins over the title elsewhere when the server dropped the bookmark from the folder", async () => {
  for (const direction of ["both", "push"]) {
    const server = elsewhere();
    const client = nextcloudClient([bookmark("a", "Mine"), bookmark("b")], server, direction);
    await client.sync();
    server.detach(bookmark("a").url);
    await client.bookmarks.update(client.root.children[0].id, { title: "Edited" });
    await client.sync();
    assert.deepEqual(server.tree("20"), [bookmark("a", "Edited")]);
    await client.settled();

    // The bookmark is back in the folder, but its rename is not sent.
    server.detach(bookmark("a").url);
    await client.bookmarks.update(client.root.children.find(node => node.url === bookmark("a").url).id, { title: "Edited again" });
    const { fetch } = server;
    server.fetch = async (url, init) => init.method === "PUT" ? new Response(null, { status: 503 }) : fetch(url, init);
    await assert.rejects(client.sync(), /HTTP 503/);
    assert.equal(server.tree().length, 2);
    server.fetch = fetch;
    await client.sync();
    assert.equal(titleOf(server), "Edited again");
    await client.settled();
  }
});

test("a sync interrupted after any write keeps the titles elsewhere in the account", async () => {
  const nodes = title => [bookmark("n1"), folder("Work", [bookmark("a", title), bookmark("n2")]), bookmark("b", title)];
  for (const direction of ["both", "push"]) {
    for (const between of ["nothing", "server rename", "browser rename", "new copy"]) {
      for (let failAfter = 1, interrupted = true; interrupted; failAfter++) {
        const server = elsewhere([bookmark("b", outsideTitle)]);
        const initial = nodes("Mine");
        const client = nextcloudClient(initial, server, direction);
        let calls = 0;
        // The write is done, but its answer never arrives.
        const lose = call => async (...args) => {
          const result = await call(...args);
          if (++calls === failAfter) throw new Error("interrupted");
          return result;
        };
        const { fetch } = server;
        const { update } = client.bookmarks;
        const failing = lose(fetch);
        server.fetch = (url, init) => (init.method === "GET" || url.endsWith("/lock") ? fetch : failing)(url, init);
        client.bookmarks.update = lose(update);
        interrupted = await client.sync().then(() => false, () => true);
        server.fetch = fetch;
        client.bookmarks.update = update;
        restart(client);
        const attached = JSON.stringify(server.tree()).includes(bookmark("a").url);
        const first = client.root.children.find(node => node.title === "Work").children[0];
        let expected = outsideTitle;
        if (between === "server rename") server.rename(bookmark("a").url, expected = "Renamed on server");
        if (between === "browser rename") {
          await client.bookmarks.update(first.id, { title: "Edited" });
          // Before it is in the synced folder, it is not a synced bookmark yet.
          if (attached) expected = "Edited";
        }
        if (between === "new copy") await addFirst(client, bookmark("a", "Page default"));
        await client.sync();
        const at = `${direction}, ${between}, write ${failAfter}`;
        assert.deepEqual([titleOf(server), titleOf(server, "b")], [expected, outsideTitle], at);
        const urls = list => rows(list).map(row => JSON.parse(row)[2]).sort();
        assert.deepEqual(urls(client.contents()), [...urls(initial), ...(between === "new copy" ? [bookmark("a").url] : [])].sort(), at);
        assert.deepEqual(urls(server.tree()), urls(client.contents()), at);
        if (direction === "both") assert.deepEqual(client.contents(), server.tree(), at);
        await client.settled();
      }
    }
  }
});

test("a deletion review does not depend on titles elsewhere in the account", async () => {
  const server = cloud();
  server.addOutside(many("item", 130).map(node => ({ ...node, title: outsideTitle })));
  const world = cloudWorld(many("old", 6), server);
  await sync(world);
  for (const node of [...world.client.root.children]) await world.client.bookmarks.remove(node.id);
  for (const node of many("item", 130)) await world.client.bookmarks.create({ parentId: "folder", ...node });
  await assert.rejects(sync(world), /remove many/);
  assert.equal(countRequests(server, "GET bookmark?"), 6, "a paused sync looks nothing up");
  // The preview checks only 100 of the 130.
  assert.equal((await preview(world)).review.token, world.state.review.token);
  await sync(world, world.state.review.token);
  assert(server.tree().every(node => node.title === outsideTitle));
  assert.deepEqual(contents(world.client.root.children), server.tree());
});

test("a preview of a first sync lists what each side would receive", async () => {
  const storage = dav();
  const empty = await agree(davWorld([folder("Work", [bookmark("a")]), bookmark("shared")], storage));
  assert.deepEqual(empty.server.added.items, [{ ...bookmark("a"), path: ["Work"] }, { ...bookmark("shared"), path: [] }]);
  assert.deepEqual([empty.server.folders, totals(empty.browser), empty.review, empty.stop], [{ added: 1, removed: 0 }, {}, null, ""]);

  const joined = await agree(davWorld([bookmark("b"), bookmark("shared", "Mine")], storage));
  assert.deepEqual([totals(joined.browser), totals(joined.server)], [{ added: 1 }, { added: 1, renamed: 1 }]);
  assert.deepEqual(joined.server.renamed.items, [{ ...bookmark("shared", "Mine"), path: [], oldTitle: "shared" }]);
  assert.deepEqual(titles(joined.browser.added), ["a"]);
  const receiving = await agree(davWorld([bookmark("c")], storage, "pull"));
  assert.deepEqual([totals(receiving.browser), totals(receiving.server)], [{ added: 3, removed: 1 }, {}]);
  assert.deepEqual(totals((await agree(davWorld([], dav()))).server), {});
});

test("a preview names the bookmarks behind a deletion review, a move, and an order change", async () => {
  const world = davWorld([...many("item", 10), folder("Old", [bookmark("x")])], dav());
  await sync(world);
  const { bookmarks, root } = world.client;
  for (const node of root.children.slice(0, 6)) await bookmarks.remove(node.id);
  await bookmarks.update(root.children.at(-1).id, { title: "New" });
  const plan = await agree(world);
  assert.deepEqual(plan.review.server, { removed: 6, total: 11 });
  assert.deepEqual(titles(plan.server.removed), many("item", 6).map(node => node.title));
  // The renamed folder is not a deletion of what it holds.
  assert.deepEqual(plan.server.moved.items, [{ ...bookmark("x"), path: ["New"], from: ["Old"], oldTitle: "x" }]);
  assert.deepEqual(plan.server.folders, { added: 1, removed: 1 });

  await bookmarks.move(root.children[0].id, { parentId: "folder", index: 2 });
  const order = await agree(world);
  assert.deepEqual([order.server.order, order.browser.order, totals(order.server)], [true, false, {}]);
  await bookmarks.update(root.children[0].id, { title: "Renamed" });
  assert.deepEqual(totals((await agree(world)).server), { renamed: 1 });
});

test("a preview caps its lists and keeps the full counts", async () => {
  const plan = await preview(davWorld(many("item", 250), dav()));
  assert.deepEqual([plan.server.added.total, plan.server.added.items.length], [250, 200]);
});

test("a Nextcloud preview takes no lock and leaves out duplicates and refused URLs", async () => {
  const refusing = bookmark("refused");
  const server = cloud([folder("Work", [bookmark("s", "Server")])]);
  server.refuse(refusing.url, "GET", 400, "Failed to parse URL");
  const world = cloudWorld([bookmark("a"), bookmark("a", "Copy"), refusing, bookmark("s", "Mine")], server);
  const first = await preview(world);
  assert.deepEqual(titles(first.server.added), ["a", "refused", "Server"]);
  assert.deepEqual(first.browser.renamed.items, [{ ...bookmark("s", "Server"), path: [], oldTitle: "Mine" }]);
  assert(!server.requests.some(line => line.includes("lock")));
  await assert.rejects(sync(world), /HTTP 400/);
  assert.deepEqual(world.state.refused, [refusing.url]);
  // Without a change to the stored list of refused URLs, the next preview leaves the bookmark out.
  const next = await agree(world);
  assert(!titles(next.server.added).includes("refused"));
  assert.deepEqual(contents(world.client.root.children).slice(0, 3), [bookmark("a"), bookmark("a", "Copy"), refusing]);
  for (const direction of ["push", "pull"]) await agree(cloudWorld([bookmark("a"), folder("L", [bookmark("a", "Other")])], cloud([bookmark("b")]), direction));
});

test("a Nextcloud preview lists the bookmarks that keep their title elsewhere in the account", async () => {
  const server = cloud([bookmark("shared")]);
  server.addOutside([bookmark("two", "Outside title"), bookmark("same"), folder("Deep", [bookmark("shared")])]);
  const initial = [bookmark("one"), bookmark("two"), folder("Sub", [bookmark("same")])];
  const kept = { total: 1, items: [{ ...bookmark("two", "Outside title"), path: [], browserTitle: "two" }] };
  const plan = await agree(cloudWorld(initial, server));
  assert.deepEqual([totals(plan.server), totals(plan.browser)], [{ added: 3 }, { added: 1, renamed: 1 }]);
  assert.deepEqual(titles(plan.server.added), ["one", "Outside title", "same"]);
  assert.deepEqual(plan.browser.renamed.items, [{ ...bookmark("two", "Outside title"), path: [], oldTitle: "two" }]);
  assert.deepEqual([plan.server.kept, plan.server.elsewhere], [kept, { total: 0, items: [], unchecked: 0 }]);
  assert.deepEqual(server.tree("20")[0], bookmark("two", "Outside title"));

  const sending = elsewhere();
  const world = cloudWorld([bookmark("a", "Mine")], sending, "push");
  const sent = await agree(world);
  assert.deepEqual([totals(sent.server), totals(sent.browser)], [{ added: 1 }, {}]);
  assert.deepEqual(sent.server.kept.items, [{ ...bookmark("a", outsideTitle), path: [], browserTitle: "Mine" }]);
  assert.deepEqual([contents(world.client.root.children), sending.tree("20")], [[bookmark("a", "Mine")], [bookmark("a", outsideTitle)]]);

  // An edit wins over a deletion on the server, and renames the bookmark that is still elsewhere.
  sending.detach(bookmark("a").url);
  await world.client.bookmarks.update(world.client.root.children[0].id, { title: "Edited" });
  const edited = await agree(world);
  assert.deepEqual([edited.server.kept.total, edited.server.elsewhere.items], [0, [{ ...bookmark("a", "Edited"), path: [], oldTitle: outsideTitle }]]);

  const receiving = cloud([bookmark("a")]);
  receiving.addOutside([bookmark("b", "Outside title")]);
  assert.equal((await agree(cloudWorld([bookmark("b")], receiving, "pull"))).server.elsewhere, undefined);
});

test("a Nextcloud preview limits its lookups and counts what it did not check", async t => {
  const server = cloud([], 1);
  server.addOutside(many("item", 130).map(node => ({ ...node, title: "Outside title" })));
  const plan = await preview(cloudWorld(many("item", 130), server));
  assert.deepEqual([plan.stop, plan.server.added.total, plan.server.kept.total, plan.server.elsewhere.unchecked], ["", 130, 100, 30]);
  assert.deepEqual(plan.server.kept.items.map(item => item.browserTitle), many("item", 100).map(node => node.title));
  assert.equal(countRequests(server, "GET bookmark?url="), 100);
  assert.equal(server.peak, 4);

  const failing = cloud();
  failing.addOutside(many("item", 6).map(node => ({ ...node, title: "Outside title" })));
  failing.refuse(bookmark("item1").url, "GET", 400, "Failed to parse URL");
  failing.refuse(bookmark("item3").url, "GET", 500, "Database error");
  const partial = await preview(cloudWorld(many("item", 6), failing));
  assert.deepEqual([partial.stop, partial.server.added.total, partial.server.elsewhere.unchecked], ["", 6, 2]);
  assert.deepEqual(partial.server.kept.items.map(item => item.browserTitle), ["item0", "item2", "item4", "item5"]);

  // A server that hardly answers does not hold the preview up for every bookmark.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const slow = cloud();
  const world = cloudWorld(many("item", 50), slow);
  const { fetch } = world;
  world.fetch = async (url, init) => {
    if (url.includes("bookmark?url=")) t.mock.timers.tick(10_000);
    return fetch(url, init);
  };
  const late = await preview(world);
  const lookups = countRequests(slow, "GET bookmark?url=");
  assert(lookups < 10, `${lookups} lookups`);
  assert.deepEqual([late.stop, late.server.elsewhere.unchecked], ["", 50 - lookups]);
});

test("a preview after an interrupted sync plans from the journal", async () => {
  const storage = dav();
  await sync(davWorld([bookmark("keep"), bookmark("new")], storage));
  const world = davWorld([bookmark("keep"), bookmark("local")], storage);
  const { create } = world.client.bookmarks;
  world.client.bookmarks.create = async () => { throw new Error("interrupted"); };
  await assert.rejects(sync(world), /interrupted/);
  world.client.bookmarks.create = create;
  assert(world.state.pending.local && world.state.pending.remote);
  const plan = await agree(world);
  assert.deepEqual([totals(plan.browser), totals(plan.server)], [{ added: 1 }, {}]);
});

test("a preview reports the error that would stop the sync, with the changes when they are known", async () => {
  const storage = dav();
  const world = davWorld([bookmark("a"), folder("Local", [bookmark("b")])], storage);
  await sync(world);
  storage.replace(JSON.stringify({ format: "quill", version: 1, bookmarks: [bookmark("a")], devices: [] }));
  await world.client.bookmarks.create({ parentId: world.client.root.children[1].id, title: "File", url: "file:///x" });
  const blocked = await agree(world);
  assert.match(blocked.stop, /contains excluded bookmarks/);
  assert.deepEqual(titles(blocked.browser.removed), ["b"]);
  storage.remove();
  const missing = await agree(world);
  assert.match(missing.stop, /sync file is missing/);
  assert.equal(missing.browser, null);
  assert.match((await agree(davWorld([], dav(), "pull"))).stop, /sync file is missing/);

  const passphrase = "a long shared passphrase";
  const encrypted = dav();
  encrypted.replace(await encodeFile({ format: "quill", version: 1, bookmarks: [], devices: [] }, passphrase, options.url, 1));
  const locked = { ...davWorld([bookmark("a")], encrypted, "both", { passphrase: "a wrong shared passphrase" }), server: () => [] };
  assert.match((await agree(locked)).stop, /Could not decrypt/);

  const weak = { ...davWorld([bookmark("a")], dav()), fetch: async () => Response.json(
    { format: "quill", version: 1, bookmarks: [], devices: [] }, { headers: { ETag: 'W/"weak"' } }) };
  const plan = await agree(weak);
  assert.match(plan.stop, /strong ETag/);
  assert.deepEqual(titles(plan.server.added), ["a"]);

  const work = (...names) => folder("Work", names.map(name => bookmark(name)));
  const ambiguous = davWorld([work("a"), work("b"), work("c")], dav());
  await sync(ambiguous);
  const [first, second, third] = ambiguous.client.root.children;
  await ambiguous.client.bookmarks.remove(first.children[0].id);
  await ambiguous.client.bookmarks.remove(first.id);
  for (const { children } of [second, third]) await ambiguous.client.bookmarks.update(children[0].id, { url: bookmark(`${children[0].title}2`).url });
  assert.match((await agree(ambiguous)).stop, /changed ambiguously/);
  const revoked = davWorld([], dav());
  revoked.client.permissions = { contains: async () => false };
  assert.match((await agree(revoked)).stop, /access was revoked/);
});

test("previews agree with the syncs that follow them for random edits on both sides", async () => {
  let seed = 7;
  const pick = count => (seed = seed * 1103515245 + 12345 & 0x7fffffff) % count;
  // A URL has one title per tree, as the Nextcloud fake requires.
  const random = (depth = 0, names = {}) => {
    const urls = new Set();
    return Array.from({ length: pick(6) }, () => {
      if (depth < 2 && !pick(3)) return folder(`F${pick(3)}`, random(depth + 1, names));
      const name = `u${pick(9)}`;
      return bookmark(name, names[name] ??= `T${pick(3)}`);
    }).filter(node => !node.url || (!urls.has(node.url) && urls.add(node.url)));
  };
  let stopped = 0;
  for (let round = 0; round < 150; round++) {
    const direction = ["both", "push", "pull"][round % 3];
    for (const nextcloud of [false, true]) {
      const storage = dav();
      const server = cloud(random());
      server.addOutside(random());
      storage.replace(JSON.stringify({ format: "quill", version: 1, bookmarks: random(), devices: [] }));
      const world = nextcloud ? cloudWorld(random(), server, direction) : davWorld(random(), storage, direction);
      stopped += Boolean((await agree(world)).stop);
      if (nextcloud) {
        server.replace(random());
        server.addOutside(random());
      } else storage.replace(JSON.stringify({ format: "quill", version: 1, bookmarks: random(), devices: [] }));
      world.client = browser(random());
      stopped += Boolean((await agree(world)).stop);
    }
  }
  assert(stopped < 200, `${stopped} of 600 rounds stopped`);
});
