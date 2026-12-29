import assert from "node:assert/strict";
import test from "node:test";
import { syncProfile, tabSnapshots } from "../extension/sync.js";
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
function cloud(initial = []) {
  let count = 10;
  let writes = 0;
  const links = new Map();
  const folders = new Map([["10", []]]);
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
  return {
    tree,
    get writes() { return writes; },
    rename(url, title) { byUrl(url).title = title; },
    // Answers a lookup (GET) or creation (POST) of this URL with an error.
    refuse(url, method, status, message) { refusals.set(`${method} ${url}`, [status, message]); },
    accept() { refusals.clear(); },
    replace(nodes) { folders.clear(); folders.set("10", []); links.clear(); setup(nodes, 10); },
    fetch: async (address, init) => {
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
    },
  };
}

const nextcloudProfile = direction => validateProfile({
  ...options, backend: "nextcloud", url: "https://cloud.example.test", remoteFolder: "10", username: "user", password: "app", direction,
});

function nextcloudClient(initial, server, direction = "both", firefox = false) {
  const client = browser(initial, [], firefox);
  const profile = nextcloudProfile(direction);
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
