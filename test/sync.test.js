import assert from "node:assert/strict";
import test from "node:test";
import { syncProfile, tabSnapshots } from "../extension/sync.js";
import { WebDAV, decodeFile, encodeFile } from "../extension/storage.js";
import { endpoint, mergeTrees, originPattern, validateProfile } from "../extension/model.js";
import { BrowserBookmarks, NextcloudBookmarks, checkBrowserScope, checkNextcloudScope, checkRemovals, reconcile, supportedByNextcloud } from "../extension/bookmarks.js";

const bookmark = (name, title = name) => ({ title, url: `https://example.test/${name}` });
const folder = (title, children) => ({ title, children });
const options = {
  id: "profile", name: "Test", backend: "webdav", url: "https://dav.example.test/quill.json",
  username: "", password: "", direction: "both", interval: 15, folder: "folder",
  remoteFolder: "", tabMode: "off", selectedTabs: [], passphrase: "",
};
const deviceA = { id: "A", name: "Desk" };
const deviceB = { id: "B", name: "Laptop" };

function browser(initial, tabs = []) {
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
      const insertion = index > current ? index - 1 : index;
      items.splice(insertion, 0, ...items.splice(current, 1));
    },
  };
  return {
    root, bookmarks: api, tabs: { query: async () => tabs }, permissions: { contains: async () => true },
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
        if (init.headers["If-None-Match"] === etag() && body) {
          conditionalReads++;
          return new Response(null, { status: 304 });
        }
        return body ? new Response(body, { headers: { ETag: etag() } }) : new Response(null, { status: 404 });
      }
      assert.equal(init.method, "PUT");
      assert.equal(init.redirect, "manual");
      if (body) assert.equal(init.headers["If-Match"], etag());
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
  const receiver = browser([bookmark("b"), { title: "Local file", url: "file:///example" }]);
  const storage = dav();
  const push = validateProfile({ ...options, direction: "push" });
  const pull = validateProfile({ ...options, direction: "pull" });
  await syncProfile(sender, push, {}, deviceA, storage.fetch);
  let state = {};
  const checkpoint = update => { state = update; };
  await assert.rejects(syncProfile(receiver, pull, state, deviceB, storage.fetch, { checkpoint }), /would remove many/);
  assert.equal(receiver.root.children[0].url, bookmark("b").url);
  await syncProfile(receiver, pull, state, deviceB, storage.fetch, { checkpoint, approval: state.review.token });
  assert.deepEqual(state.backup.browser, [bookmark("b")]);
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
  const source = browser([bookmark("old")]);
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
  assert.deepEqual(state.backup.server, [bookmark("old"), bookmark("new")]);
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
    { ...deviceB, updated: time + 60 * 60_000, tabs: [] },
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
