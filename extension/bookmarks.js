import { aligned, keyed, plain, same, treeEqual, validTree, webUrl } from "./model.js";
import { checkResponse, readJSON, rejectedWrite, request } from "./storage.js";

// Identifies a URL within one browser folder.
const slot = (folder, url) => `${folder} ${url}`;

// The browser IDs that the last sync recorded for its bookmarks, by folder and URL.
function managedIds(nodes, folder, ids = new Map()) {
  for (const node of nodes) {
    if (node.children) managedIds(node.children, node.id, ids);
    else ids.set(slot(folder, node.url), node.id);
  }
  return ids;
}

/** @param {Map<string, string> | null} known With a map, only one bookmark for a URL in each folder is managed. */
function browserNode(node, budget, known, depth = 0) {
  if (--budget.remaining < 0 || depth > 100) throw new Error("The selected browser folder exceeds Quill’s item limits.");
  const url = webUrl(node.url);
  if (node.unmodifiable || node.type === "separator" || (node.url !== undefined && !url) || url?.length > 8192) {
    return { id: node.id, skip: true };
  }
  return url ? { id: node.id, title: node.title, url }
    : { id: node.id, title: node.title, children: browserNodes(node, budget, known, depth + 1) };
}

function browserNodes(parent, budget, known, depth = 0) {
  const items = (parent.children ?? []).map(node => browserNode(node, budget, known, depth));
  if (!known) return items;
  const managed = new Map();
  for (const { id, url } of items) {
    if (url && (!managed.has(url) || known.get(slot(parent.id, url)) === id)) managed.set(url, id);
  }
  return items.map(item => item.url && managed.get(item.url) !== item.id ? { id: item.id, skip: true, duplicate: item.url } : item);
}

export class BrowserBookmarks {
  /** @type {(() => Promise<void>) | undefined} */
  beforeMutation;

  // With uniqueUrls, only one bookmark for a URL in each folder is managed: the one in `base`,
  // the tree with IDs that the last sync recorded, while it is still there. Otherwise the first.
  constructor(api, indexesAfterRemoval = false, uniqueUrls = false, base = null) {
    this.api = api;
    this.indexesAfterRemoval = indexesAfterRemoval;
    this.uniqueUrls = uniqueUrls;
    this.base = base ?? [];
  }

  async read(id) {
    let root;
    try {
      [root] = await this.api.getSubTree(id);
    } catch {
      throw new Error("The selected browser folder is unavailable. Choose an existing folder in Settings.");
    }
    if (!root?.children || root.unmodifiable || !root.parentId) {
      throw new Error("The selected browser folder is unavailable or read-only.");
    }
    const budget = { remaining: 20_000 };
    const nodes = browserNodes(root, budget, this.uniqueUrls ? managedIds(this.base, id) : null);
    if (!validTree(plain(nodes))) throw new Error("The selected browser folder exceeds Quill’s item limits.");
    return nodes;
  }

  async create(parentId, node) {
    await this.beforeMutation?.();
    const created = await this.api.create({
      parentId, title: node.title, ...(node.url && { url: node.url }),
    });
    return { ...node, id: created.id };
  }

  async rename(node, title) {
    await this.beforeMutation?.();
    await this.api.update(node.id, { title });
  }

  async remove(node) {
    // A concurrent addition or a browser-only child must survive.
    await this.beforeMutation?.();
    await this.api.remove(node.id);
  }

  async order(parent, targetIds) {
    const children = await this.api.getChildren(parent);
    const positions = new Map(targetIds.map((id, index) => [id, index]));
    const actual = children.map(node => node.id);
    const managed = actual.filter(id => positions.has(id));
    if (managed.length !== targetIds.length) throw new Error("Browser bookmarks changed during sync. Run sync again.");
    if (same(managed, targetIds)) return;

    // Keep the longest subsequence of items already in target order.
    const tails = [];
    const predecessor = new Map();
    for (const id of managed) {
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (positions.get(tails[middle]) < positions.get(id)) low = middle + 1;
        else high = middle;
      }
      if (low) predecessor.set(id, tails[low - 1]);
      tails[low] = id;
    }
    const keep = new Set();
    for (let id = tails.at(-1); id !== undefined; id = predecessor.get(id)) keep.add(id);

    const place = async (id, before) => {
      const from = actual.indexOf(id);
      const insertion = from < before ? before - 1 : before;
      if (from === insertion) return;
      // Chromium indexes the original list, Firefox indexes after the removal.
      const destination = this.indexesAfterRemoval ? insertion : before;
      await this.beforeMutation?.();
      await this.api.move(id, { parentId: parent, index: destination });
      actual.splice(insertion, 0, ...actual.splice(from, 1));
    };
    // A move must never put a managed copy behind its excluded duplicate, even between two moves.
    // No ID is recorded for it before a sync completes, so after an interruption the first copy counts.
    const duplicates = new Map();
    if (this.uniqueUrls) {
      const managedUrls = new Map(children.filter(node => node.url && positions.has(node.id)).map(node => [webUrl(node.url), node.id]));
      for (const node of children) {
        const first = node.url && !node.unmodifiable && !positions.has(node.id) && managedUrls.get(webUrl(node.url));
        if (first) duplicates.set(first, [...(duplicates.get(first) ?? []), node.id]);
      }
    }
    let next = null;
    for (let index = targetIds.length - 1; index >= 0; index--) {
      const id = targetIds[index];
      if (!keep.has(id)) {
        const before = next === null ? actual.length : actual.indexOf(next);
        const overtaken = (duplicates.get(id) ?? [])
          .filter(copy => actual.indexOf(copy) > actual.indexOf(id) && actual.indexOf(copy) < before);
        for (const copy of overtaken) await place(copy, before);
        await place(id, overtaken.length ? actual.indexOf(overtaken[0]) : before);
      }
      next = id;
    }
  }
}

function remoteId(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error("Nextcloud returned an invalid item ID.");
  }
  return String(value);
}

export function folderPaths(nodes, childrenKey, limit = 20_000) {
  const paths = new Map();
  function visit(items, parent) {
    if (!Array.isArray(items) || parent.length > 100) throw new Error("The folder hierarchy is invalid or too deeply nested.");
    for (const node of items) {
      if (--limit < 0 || !node || !["string", "number"].includes(typeof node.id) ||
          typeof node.title !== "string" || node.title.length > 8192) {
        throw new Error("The folder hierarchy is invalid or exceeds Quill’s item limits.");
      }
      const id = String(node.id);
      if (paths.has(id)) throw new Error("The folder hierarchy contains repeated folder IDs.");
      const path = [...parent, { id, title: node.title }];
      paths.set(id, path);
      if (node[childrenKey] !== undefined) visit(node[childrenKey], path);
    }
  }
  visit(nodes, []);
  return paths;
}

export function overlaps(paths, first, second) {
  return first === second || paths.get(first)?.some(node => node.id === second) ||
    paths.get(second)?.some(node => node.id === first);
}

export async function checkBrowserScope(api, profile, others) {
  if (!profile.folder || !others.some(item => item.folder)) return;
  const [root] = await api.getTree();
  const ancestors = new Map();
  const stack = [[root, null]];
  while (stack.length) {
    const [node, parent] = stack.pop();
    ancestors.set(node.id, parent);
    for (const child of node.children ?? []) stack.push([child, node.id]);
  }
  function contains(child, parent) {
    for (let id = child; id; id = ancestors.get(id)) if (id === parent) return true;
    return false;
  }
  if (others.some(item => item.folder &&
      (contains(profile.folder, item.folder) || contains(item.folder, profile.folder)))) {
    throw new Error("Bookmark folders overlap across profiles. Choose separate folders before syncing.");
  }
}

export async function checkNextcloudScope(adapter, profile, others) {
  const peers = others.filter(item => item.folder && item.backend === "nextcloud" &&
    profile.url === item.url && profile.username === item.username);
  if (!peers.length) return;
  const paths = await adapter.folders();
  if (peers.some(item => overlaps(paths, profile.remoteFolder, item.remoteFolder))) {
    throw new Error("Nextcloud Bookmarks folders overlap across profiles. Choose separate server folders.");
  }
}

// Requests in flight while adding bookmarks, kept low for a personal server.
const concurrency = 4;
// A preview looks up at most this many bookmarks, and starts no lookup after this time.
const lookupLimit = 100;
const lookupTime = 30_000;

// Bookmarks also answers 400 for a missing permission, a reached limit, or a database error, so read its reason.
async function refusesUrl(response) {
  if (response.status !== 400) return response.status === 414 || response.status === 422;
  const reason = await readJSON(response, "Nextcloud Bookmarks").catch(() => null);
  return /\bURL\b/i.test(JSON.stringify(reason?.data));
}

export class NextcloudBookmarks {
  index = new Map();
  /** @type {Set<string>} */
  unordered = new Set();
  // Adding one of these URLs leaves the title of a bookmark that the account already has, and reports it in `existing`.
  /** @type {Set<string>} */
  added = new Set();
  /** @type {Map<string, string>} */
  existing = new Map();
  /** @type {Error | undefined} */
  failure;
  /** @type {(() => Promise<(() => Promise<void>) | undefined>) | undefined} */
  beforeMutation;

  constructor(profile, fetcher) {
    this.base = `${profile.url}/index.php/apps/bookmarks/public/rest/v2/`;
    this.request = request(profile, fetcher);
  }

  async call(path, method = "GET", data) {
    if (this.failure && path !== "lock") throw this.failure;
    const body = data === undefined ? undefined : JSON.stringify(data);
    const undo = path !== "lock" && method !== "GET" ? await this.beforeMutation?.() : undefined;
    const response = await this.request(this.base + path, {
      method, ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body }),
    });
    if (rejectedWrite(response.status)) await undo?.();
    const refused = /^bookmark(\?|$)/.test(path) && await refusesUrl(response);
    checkResponse(response, "Nextcloud Bookmarks", { refused });
    const result = await readJSON(response, "Nextcloud Bookmarks");
    if (result?.status !== "success") throw new Error("Nextcloud Bookmarks rejected the operation.");
    return result;
  }

  async children(parent) {
    const { data } = await this.call(`folder/${remoteId(parent)}/children`);
    if (!Array.isArray(data)) throw new Error("Nextcloud returned an invalid list of bookmarks.");
    return data;
  }

  async folders() {
    const { data } = await this.call("folder");
    return folderPaths(data, "children");
  }

  async locked(work) {
    await this.call("lock", "POST");
    let failed = false;
    try {
      return await work();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        await this.call("lock", "DELETE");
      } catch (error) {
        if (!failed) throw error;
      }
    }
  }

  async read(parent, cache) {
    let hash;
    if (cache) {
      const result = await this.call(`folder/${remoteId(parent)}/hash?fields[]=title&fields[]=url`);
      hash = result.data;
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash)) {
        throw new Error("Nextcloud returned an invalid bookmark folder hash.");
      }
      if (hash === cache.hash) return cache.tree;
    }
    const { data } = await this.call(`folder/${remoteId(parent)}/children?layers=100`);
    const seen = new Set([parent]);
    let remaining = 20_000;
    const parse = async (nodes, depth) => {
      if (!Array.isArray(nodes) || depth > 100) throw new Error("The Nextcloud folder is invalid or too deeply nested.");
      const result = [];
      const urls = new Set();
      const ids = new Set();
      for (const node of nodes) {
        if (--remaining < 0 || !node || typeof node.title !== "string" || node.title.length > 8192) {
          throw new Error("Nextcloud returned an invalid bookmark tree or exceeded Quill’s item limits.");
        }
        const id = remoteId(node.id);
        const identity = `${node.type}:${id}`;
        if (ids.has(identity)) throw new Error("Nextcloud returned a repeated child ID.");
        ids.add(identity);
        if (node.type === "bookmark") {
          const url = webUrl(node.url ?? node.target);
          if (!url || url.length > 8192 || urls.has(url)) result.push({ id, type: node.type, skip: true, ...(urls.has(url) && { alias: url }) });
          else {
            urls.add(url);
            result.push({ id, title: node.title, url });
          }
        } else if (node.type === "folder") {
          if (seen.has(id) || depth === 100) throw new Error("The Nextcloud folder is circular or too deeply nested.");
          seen.add(id);
          const children = node.children === undefined ? await this.children(id) : node.children;
          result.push({ id, title: node.title, children: await parse(children, depth + 1) });
        } else {
          throw new Error("Nextcloud returned an invalid bookmark or folder.");
        }
      }
      return result;
    };
    const tree = await parse(data, 0);
    if (cache) {
      cache.hash = hash;
      cache.tree = tree;
    }
    return tree;
  }

  async bookmarkByUrl(url) {
    if (this.index.has(url)) return this.index.get(url);
    const slashless = new URL(url).origin === url.slice(0, -1) ? url.slice(0, -1) : null;
    for (const candidate of slashless ? [url, slashless] : [url]) {
      const { data } = await this.call(`bookmark?url=${encodeURIComponent(candidate)}&page=-1`);
      if (!Array.isArray(data)) throw new Error("Nextcloud returned an invalid bookmark lookup.");
      const match = data.find(bookmark => webUrl(bookmark?.url ?? bookmark?.target) === url);
      if (!match) continue;
      if (typeof match.title !== "string" || match.title.length > 8192) throw new Error("Nextcloud returned an invalid bookmark title.");
      const entry = { id: remoteId(match.id), title: match.title, url };
      this.index.set(url, entry);
      return entry;
    }
    return null;
  }

  /** The titles that these URLs already have in the account. It only reads. `unchecked` counts the URLs without an answer. */
  async titlesElsewhere(urls) {
    const queue = urls.slice(0, lookupLimit);
    const deadline = Date.now() + lookupTime;
    const titles = new Map();
    let checked = 0;
    const worker = async () => {
      while (queue.length && Date.now() <= deadline) {
        const url = queue.shift();
        try {
          const existing = await this.bookmarkByUrl(url);
          checked++;
          if (existing) titles.set(url, existing.title);
        } catch {
          // The sync reports what is wrong with this URL or the server.
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return { titles, unchecked: urls.length - checked };
  }

  async create(parent, node) {
    if (!node.url) {
      const { item } = await this.call("folder", "POST", { parent_folder: Number(parent), title: node.title });
      return { ...node, id: remoteId(item?.id) };
    }
    // Nextcloud bookmarks have one ID and can belong to multiple folders.
    try {
      return await this.createBookmark(parent, node);
    } catch (error) {
      // Name the bookmark, and pass on a URL the server refuses so the next sync can exclude it.
      throw Object.assign(new Error(`${error.message} Bookmark: ${node.url.slice(0, 200)}`),
        error.refused && { refused: node.url });
    }
  }

  // Adds bookmarks to existing folders, a few at a time, and reports each one's ID.
  async createAll(items) {
    // Folders that share a URL share one bookmark, so add those one after another.
    const byUrl = new Map();
    const parents = new Set();
    for (const item of items) {
      byUrl.set(item.node.url, [...(byUrl.get(item.node.url) ?? []), item]);
      // The server can give bookmarks added at the same time equal positions.
      if (parents.has(item.parentId)) this.unordered.add(item.parentId);
      parents.add(item.parentId);
    }
    const queue = [...byUrl.values()];
    const next = async () => {
      try {
        for (const { parentId, node, created } of queue.shift()) created((await this.create(parentId, node)).id);
      } catch (error) {
        // The first failure stops the others before their next request.
        this.failure ??= error;
      }
    };
    const worker = async () => {
      while (queue.length && !this.failure) await next();
    };
    // The first write saves the journal, and undoes it if rejected, so nothing may run beside it.
    if (this.beforeMutation) await next();
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (this.failure) throw this.failure;
  }

  async createBookmark(parent, node) {
    const existing = await this.bookmarkByUrl(node.url);
    if (existing) {
      await this.call(`folder/${parent}/bookmarks/${existing.id}`, "POST");
      if (this.added.has(node.url)) this.existing.set(node.url, existing.title);
      else if (existing.title !== node.title) await this.rename(existing, node.title);
      return { ...node, id: existing.id };
    }
    const { item } = await this.call("bookmark", "POST", {
      url: node.url, title: node.title, folders: [Number(parent)],
    });
    const created = { id: remoteId(item?.id), title: item.title, url: node.url };
    this.index.set(node.url, created);
    if (created.title !== node.title) await this.rename(created, node.title);
    return { ...node, id: created.id };
  }

  async rename(node, title) {
    const { item } = await this.call(`bookmark/${node.id}`, "PUT", { title });
    if (item?.title !== title) throw new Error("Nextcloud did not preserve the bookmark title.");
    const entry = this.index?.get(node.url);
    if (entry?.id === node.id) entry.title = title;
  }

  async remove(node, parent) {
    if (node.url) {
      await this.call(`folder/${parent}/bookmarks/${node.id}`, "DELETE");
    } else {
      if ((await this.children(node.id)).length) throw new Error("A Nextcloud folder changed during sync or contains excluded items.");
      await this.call(`folder/${node.id}`, "DELETE");
    }
  }

  async order(parent, targetIds, types) {
    const data = await this.children(parent);
    // Folder and bookmark IDs occupy independent namespaces.
    const identity = (id, type) => `${type}:${id}`;
    const target = targetIds.map((id, index) => ({ id, type: types[index] }));
    const managed = new Set(target.map(node => identity(node.id, node.type)));
    const before = data.map(node => ({ id: remoteId(node.id), type: node.type }));
    let next = 0;
    const after = before.map(node => managed.has(identity(node.id, node.type)) ? target[next++] : node);
    if (next !== target.length) throw new Error("Nextcloud bookmarks changed during sync. Run sync again.");
    if (this.unordered.has(parent) || !same(before, after)) await this.call(`folder/${parent}/childorder`, "PATCH", { data: after });
  }
}

function titlesByUrl(nodes, titles = new Map()) {
  for (const node of nodes) {
    if (node.children) titlesByUrl(node.children, titles);
    else if (titles.has(node.url)) titles.get(node.url).add(node.title);
    else titles.set(node.url, new Set([node.title]));
  }
  return titles;
}

// Titles by URL of the browser's bookmarks that had another title at the last sync.
function renamedTitles(browser, base, titles = new Map()) {
  const previous = keyed(base);
  for (const [key, node] of aligned(browser, previous)) {
    const old = previous.get(key);
    if (node.children) renamedTitles(node.children, old?.children ?? [], titles);
    else if (old && old.title !== node.title) titles.set(node.url, [...(titles.get(node.url) ?? []), node.title]);
  }
  return titles;
}

// Nextcloud has one title per URL. Prefer the first renamed bookmark's title, then the server's. A new copy is not a rename.
export function unifyTitles(tree, server, base, browser) {
  const stored = titlesByUrl(server);
  let renamed;
  const chosen = new Map();
  for (const [url, set] of titlesByUrl(tree)) {
    if (set.size < 2) continue;
    renamed ??= renamedTitles(browser, base);
    const titles = [...set];
    const current = stored.get(url) ?? new Set();
    chosen.set(url, renamed.get(url)?.find(title => !current.has(title)) ??
      titles.find(title => current.has(title)) ?? [...current][0] ?? titles[0]);
  }
  return withTitles(tree, chosen);
}

/** The tree with these titles, by URL. */
export function withTitles(tree, titles) {
  const apply = nodes => nodes.map(node => node.children ? { ...node, children: apply(node.children) }
    : titles.has(node.url) ? { ...node, title: titles.get(node.url) } : node);
  return titles.size ? apply(tree) : tree;
}

/**
 * The URLs whose browser bookmarks the user renamed. `known` lists bookmarks with the IDs and titles they had before,
 * and `written` those that an interrupted sync may have changed. Another copy that takes over is not a rename.
 */
export function editedUrls(bookmarks, known, written) {
  const ids = new Set(known.map(node => node.id));
  const titles = titlesByUrl([...known, ...written]);
  return new Set(bookmarks.filter(({ id, title, url }) => ids.has(id) && titles.get(url)?.has(title) === false).map(({ url }) => url));
}

export function supportedByNextcloud(tree, titles = new Map()) {
  const urls = new Set();
  for (const node of tree) {
    if (node.children) {
      supportedByNextcloud(node.children, titles);
    } else {
      if (urls.has(node.url)) throw new Error("Nextcloud cannot store the same URL twice in a folder.");
      if (titles.has(node.url) && titles.get(node.url) !== node.title) {
        throw new Error("Nextcloud uses one title per URL. Give matching bookmarks the same title.");
      }
      urls.add(node.url);
      titles.set(node.url, node.title);
    }
  }
}

// Turns bookmarks with these URLs, including extra copies, into excluded items.
export function excludeUrls(nodes, urls) {
  return nodes.map(node => urls.includes(node.url ?? node.duplicate ?? node.alias) ? { id: node.id, skip: true }
    : node.children ? { ...node, children: excludeUrls(node.children, urls) } : node);
}

// The tree without its excluded items, keeping the IDs.
export function managedNodes(nodes) {
  return nodes.filter(node => !node.skip).map(node => node.children ? { ...node, children: managedNodes(node.children) } : node);
}

// Whether two equal trees also have the same IDs and `kept` marks.
export function sameIds(left, right) {
  const ids = nodes => nodes.flatMap(node => [node.id, node.kept, ...ids(node.children ?? [])]);
  return same(ids(left), ids(right));
}

function hasSkipped(nodes) {
  return nodes.some(node => node.skip || (node.children && hasSkipped(node.children)));
}

export function checkRemovals(before, target) {
  const current = keyed(before.filter(item => !item.skip));
  const desired = aligned(target, current);
  let removed = 0;
  for (const [key, node] of current) {
    const replacement = desired.get(key);
    if (!node.children) {
      if (!replacement) removed++;
      continue;
    }
    if (!replacement && hasSkipped(node.children)) {
      throw new Error("A folder scheduled for deletion contains excluded bookmarks or separators. Move those items before syncing.");
    }
    removed += (replacement ? 0 : 1) + checkRemovals(node.children, replacement?.children ?? []);
  }
  const urls = new Set(target.map(item => item.url));
  for (const node of before) {
    if (node.duplicate && !urls.has(node.duplicate)) {
      throw new Error(`A bookmark scheduled for deletion has duplicates in its browser folder. Delete the extra copies before syncing: ${node.duplicate.slice(0, 200)}`);
    }
    if (node.alias && !urls.has(node.alias)) {
      throw new Error("Nextcloud has multiple bookmarks for the same normalized URL. Resolve those duplicates in Nextcloud before deleting that URL.");
    }
  }
  return removed;
}

/** Resolves to the managed nodes of the resulting tree with their IDs. IDs that `createAll` reports are missing. */
export async function reconcile(adapter, parent, before, target) {
  const pending = [];
  const added = [];

  async function prepare(parentId, children, desiredTree) {
    if (treeEqual(plain(children), desiredTree)) return managedNodes(children);
    const previous = keyed(children.filter(node => !node.skip));
    const desired = aligned(desiredTree, previous);
    const ids = [];
    const types = [];
    const result = [];
    for (const [key, node] of desired) {
      const existing = previous.get(key);
      types.push(node.url ? "bookmark" : "folder");
      if (!existing && node.url && adapter.createAll) {
        const index = ids.push(null) - 1;
        added.push({ parentId, node, created: id => { ids[index] = id; } });
        continue;
      }
      const current = existing ?? await adapter.create(parentId, node);
      if (node.children) {
        result.push({ id: current.id, title: node.title, children: await prepare(current.id, existing?.children ?? [], node.children) });
      } else if (current.title !== node.title) {
        await adapter.rename(current, node.title);
      }
      if (node.url) result.push({ id: current.id, title: node.title, url: node.url });
      ids.push(current.id);
    }
    const removed = [...previous].reverse().filter(([key]) => !desired.has(key)).map(([, node]) => node);
    pending.push({ parentId, ids, types, removed });
    return result;
  }

  async function remove(node, parentId) {
    for (const child of [...(node.children ?? [])].reverse()) await remove(child, node.id);
    await adapter.remove(node, parentId);
  }

  const result = await prepare(parent, before, target);
  if (added.length) await adapter.createAll(added);
  // Attach bookmarks to their new folders before removing their old memberships.
  for (const entry of pending) {
    for (const node of entry.removed) await remove(node, entry.parentId);
    await adapter.order(entry.parentId, entry.ids, entry.types);
  }
  return result;
}
