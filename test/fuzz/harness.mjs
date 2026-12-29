// In-memory browser and WebDAV fakes for the randomized sync checks.
import assert from "node:assert/strict";
export const X = new URL("../../extension/", import.meta.url).href;
export const { syncProfile } = await import(X + "sync.js");
export const model = await import(X + "model.js");
export const bm = await import(X + "bookmarks.js");
export const storageMod = await import(X + "storage.js");

export const bookmark = (name, title = name) => ({ title, url: `https://example.test/${name}` });
export const folder = (title, children) => ({ title, children });
export const options = {
  id: "profile", name: "Test", backend: "webdav", url: "https://dav.example.test/quill.json",
  username: "", password: "", direction: "both", interval: 15, folder: "folder",
  remoteFolder: "", tabMode: "off", selectedTabs: [], passphrase: "",
};

export function browser(initial, tabs = [], hooks = {}) {
  let count = 0;
  const root = { id: "folder", parentId: "root", children: [] };
  const calls = { create: 0, remove: 0, update: 0, move: 0, getSubTree: 0, getChildren: 0, getTree: 0 };
  function setup(parent, nodes) {
    for (const { children, ...node } of nodes) {
      const created = { ...node, id: String(++count), parentId: parent.id };
      parent.children.push(created);
      if (children) { created.children = []; setup(created, children); }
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
  const guard = async name => { calls[name]++; await hooks.before?.(name); };
  const api = {
    async getTree() { await guard("getTree"); return [{ id: "root", children: [structuredClone(root)] }]; },
    async getSubTree(id) { await guard("getSubTree"); const n = find(id); if (!n) throw new Error("missing"); return [structuredClone(n)]; },
    async getChildren(id) { await guard("getChildren"); return structuredClone(find(id).children); },
    async create({ parentId, ...node }) {
      await guard("create");
      const parent = find(parentId);
      const created = { ...node, id: String(++count), parentId };
      if (!node.url) created.children = [];
      parent.children.push(created);
      return created;
    },
    async remove(id) {
      await guard("remove");
      const item = find(id);
      assert(!item.children?.length, "cannot remove nonempty folder");
      const parent = find(item.parentId);
      parent.children = parent.children.filter(child => child.id !== id);
    },
    async update(id, fields) { await guard("update"); Object.assign(find(id), fields); },
    async move(id, { parentId, index }) {
      await guard("move");
      const items = find(parentId).children;
      const current = items.findIndex(item => item.id === id);
      const insertion = index > current ? index - 1 : index;
      items.splice(insertion, 0, ...items.splice(current, 1));
    },
  };
  return { root, find, calls, bookmarks: api, tabs: { query: async () => tabs }, permissions: { contains: async () => true } };
}

export function dav(hooks = {}) {
  let body;
  let version = 0;
  const etag = () => `"v${version}"`;
  const stats = { get: 0, put: 0, notModified: 0 };
  return {
    stats,
    get body() { return body; },
    set body(v) { body = v; version++; },
    fetch: async (_url, init) => {
      await hooks.before?.(init.method);
      if (init.method === "GET") {
        stats.get++;
        if (init.headers["If-None-Match"] === etag() && body) { stats.notModified++; return new Response(null, { status: 304 }); }
        return body !== undefined ? new Response(body, { headers: { ETag: etag() } }) : new Response(null, { status: 404 });
      }
      stats.put++;
      const ok = body !== undefined ? init.headers["If-Match"] === etag() : init.headers["If-None-Match"] === "*";
      if (!ok) return new Response(null, { status: 412 });
      body = new TextDecoder().decode(init.body);
      version++;
      await hooks.after?.(init.method);
      return new Response(null, { status: 204, headers: { ETag: etag() } });
    },
  };
}

export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function treeOf(node) {
  return (node.children ?? []).map(c => c.children ? { title: c.title, children: treeOf(c) } : { title: c.title, url: c.url });
}
export function urls(tree, out = []) {
  for (const n of tree) { if (n.url) out.push(n.url); else urls(n.children, out); }
  return out;
}
