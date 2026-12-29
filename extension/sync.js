import {
  BrowserBookmarks, NextcloudBookmarks, checkBrowserScope, checkNextcloudScope,
  checkRemovals, editedUrls, excludeUrls, managedNodes, reconcile, sameIds, supportedByNextcloud, unifyTitles, withTitles,
} from "./bookmarks.js";
import { capped, sideChanges } from "./preview.js";
import { WebDAV } from "./storage.js";
import {
  canPull, canPush, changesSinceAttempt, fileUrl, freshSnapshot, mergeTrees, plain, planToken,
  profileOrigins, retainSnapshot, same, treeEqual, validTree, webUrl,
} from "./model.js";

const heartbeat = 12 * 60 * 60_000;
const backupLimit = 5;
const refusedLimit = 100;

export async function currentTabs(api) {
  const tabs = await api.tabs.query({ windowType: "normal" });
  return tabs.flatMap(tab => {
    const url = webUrl(tab.url);
    return url && url.length <= 8192 && !tab.incognito
      ? [{ url, title: (tab.title || url).slice(0, 8192), pinned: tab.pinned }] : [];
  });
}

function filterTabs(tabs, profile) {
  const selected = new Set(profile.selectedTabs);
  return tabs.filter(tab => profile.tabMode === "all" ||
    (profile.tabMode === "pinned" && tab.pinned) ||
    (profile.tabMode === "selected" && selected.has(tab.url)))
    .map(({ url, title }) => ({ url, title }));
}

export function tabSnapshots(existing, tabs, device, now) {
  const active = existing.filter(item => retainSnapshot(item, now));
  if (!tabs) return existing;
  const others = active.reduce((count, item) => count + (item.id === device.id ? 0 : item.tabs.length), 0);
  tabs = tabs.slice(0, Math.min(1000, 5000 - others));
  const index = active.findIndex(item => item.id === device.id);
  const current = active[index];
  if (current?.name === device.name && treeEqual(current.tabs, tabs) && Math.abs(now - current.updated) < heartbeat) return active;
  const updated = { id: device.id, name: device.name, updated: now, tabs };
  if (index < 0) active.push(updated);
  else active[index] = updated;
  return active;
}

function bookmarkCounts(tree) {
  const counts = new Map();
  let total = 0;
  function visit(nodes) {
    for (const node of nodes) {
      if (node.url) {
        total++;
        counts.set(node.url, (counts.get(node.url) ?? 0) + 1);
      } else {
        visit(node.children);
      }
    }
  }
  visit(tree);
  return { counts, total };
}

const bookmarksIn = nodes => nodes.flatMap(node => node.url ? [node] : bookmarksIn(node.children));

function deletions(before, target) {
  const { counts, total } = bookmarkCounts(before);
  const remaining = bookmarkCounts(target).counts;
  let removed = 0;
  for (const [url, count] of counts) removed += Math.max(0, count - (remaining.get(url) ?? 0));
  return { removed, total };
}

// Each bookmark's folder titles, title, and URL.
function entries(nodes, path = []) {
  return nodes.flatMap(node => node.url ? [JSON.stringify([...path, node.title, node.url])]
    : entries(node.children, [...path, node.title]));
}

// Whether every bookmark that `target` drops from `before` is in the backed up tree.
function covers(backup, before, target) {
  const kept = new Set([...entries(backup), ...entries(target)]);
  return entries(before).every(entry => kept.has(entry));
}

// Keeps the newest backup, and drops those of reviewed deletions last.
function limitBackups(backups) {
  const kept = [...backups];
  while (kept.length > backupLimit) {
    const index = kept.findLastIndex(item => !item.reviewed);
    kept.splice(index > 0 ? index : -1, 1);
  }
  return kept;
}

async function deletionReview(profile, local, remote, target) {
  const browser = canPull(profile.direction) ? deletions(local, target) : { removed: 0, total: 0 };
  const server = canPush(profile.direction) ? deletions(remote, target) : { removed: 0, total: 0 };
  const large = ({ removed, total }) => (removed >= 5 && removed * 2 >= total) || removed >= 100;
  if (!large(browser) && !large(server)) return { browser, server };
  // Trees from storage or another device can have a different key order.
  const token = await planToken([
    profile.id, profile.direction, profile.folder, profile.remoteFolder, profile.url, ...[local, remote, target].map(plain),
  ]);
  return { browser, server, token };
}

export async function syncProfile(api, profile, previous, device, fetcher, options = {}) {
  const { backup: legacyBackup, ...saved } = previous;
  let state = { ...saved, backups: limitBackups([...(saved.backups ?? []), ...(legacyBackup ? [legacyBackup] : [])]) };
  let tabsTruncated = null;
  let tabsPublished = null;
  const checkpoint = async patch => {
    const next = { ...state, ...patch };
    await options.checkpoint?.(next);
    state = next;
  };
  const push = canPush(profile.direction);
  const pull = canPull(profile.direction);
  const peers = options.peers ?? [];
  const localAdapter = profile.folder ? new BrowserBookmarks(
    api.bookmarks, Boolean(api.runtime?.getBrowserInfo), profile.backend === "nextcloud", state.base) : null;
  const nextcloud = localAdapter && profile.backend === "nextcloud" ? new NextcloudBookmarks(profile, fetcher) : null;
  const storage = fileUrl(profile) ? new WebDAV(profile, fileUrl(profile), fetcher, options.cache?.dav) : null;
  const now = Date.now();

  if (!await api.permissions.contains({ origins: profileOrigins(profile) })) {
    throw new Error("Backend access was revoked. Edit and save this profile to grant it again.");
  }

  async function readFile() {
    const file = await storage.read();
    if (file.etag === null && (state.fileSeen || !push)) {
      throw new Error("The WebDAV sync file is missing. Restore it or check the file URL.");
    }
    if (file.revision < (state.revision ?? 0)) {
      throw new Error("The encrypted WebDAV file is older than the last revision this browser saw.");
    }
    if (file.etag !== null && (!state.fileSeen || file.revision > (state.revision ?? 0))) {
      await checkpoint({ fileSeen: true, revision: file.revision });
    }
    return file;
  }

  async function retry(work) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await work()) return;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1) + Math.random() * 150));
    }
    throw new Error("The WebDAV file changed or remained locked during sync. Try again shortly.");
  }

  const tabs = profile.tabMode !== "off" && push ? filterTabs(await currentTabs(api), profile) : null;
  function fileChanges(file, bookmarks = file.document.bookmarks) {
    const devices = tabSnapshots(file.document.devices, tabs, device, now);
    return { ...file.document, bookmarks, devices };
  }
  function needsWrite(file, updated) {
    return !same(file.document, updated) || (push && profile.passphrase && file.etag !== null && file.revision === 0);
  }

  async function finishFile(file, updated) {
    if (profile.tabMode === "off") return;
    const devices = pull ? updated.devices.filter(item => item.id !== device.id && freshSnapshot(item, now)) : [];
    await checkpoint({ devices, fileSeen: file.etag !== null || state.fileSeen });
    const published = updated.devices.find(item => item.id === device.id)?.tabs.length;
    if (tabs) tabsPublished = published;
    if (tabs && published < tabs.length) tabsTruncated = { published, open: tabs.length };
  }

  async function syncBookmarks(file, remote, remoteRaw, cached = false) {
    await checkBrowserScope(api.bookmarks, profile, peers);
    const found = await localAdapter.read(profile.folder);
    // Exclude URLs that Nextcloud refused on every side, so their absence never counts as a deletion.
    const known = nextcloud && state.refused?.length ? state.refused : [];
    const present = known.length ? bookmarkCounts(plain(found)).counts : new Map();
    const refused = known.filter(url => present.has(url));
    if (refused.length < known.length) await checkpoint({ refused });
    const visible = nodes => refused.length ? excludeUrls(nodes, refused) : nodes;
    const synced = tree => tree && refused.length ? plain(visible(tree)) : tree;
    const localRaw = visible(found);
    const local = plain(localRaw);
    remote = synced(remote);
    const serverRaw = remoteRaw && visible(remoteRaw);
    const previousBase = synced(state.base) ?? [];
    if (remote === null && (state.base || !push)) {
      throw new Error("The WebDAV file has no bookmark data. Sync from a sending device first.");
    }
    const originalRemote = remote ?? [];
    const pending = state.pending;
    const fromBrowser = pending?.local
      ? changesSinceAttempt(synced(pending.local), synced(pending.localTarget ?? pending.target), local) : local;
    const fromServer = pending?.remote
      ? changesSinceAttempt(synced(pending.remote), synced(pending.remoteTarget ?? pending.target), originalRemote) : originalRemote;
    const combined = push && pull ? mergeTrees(previousBase, fromBrowser, fromServer)
      : pull ? originalRemote : local;
    // Server titles that Quill leaves alone although the browser has another, by URL. The base marks them for a send-only
    // profile and the journal lists the bookmarks they may concern, so that only a rename of such a bookmark wins later.
    const kept = new Map();
    let target = push && nextcloud ? unifyTitles(combined, fromServer, previousBase, fromBrowser) : combined;
    const managed = bookmarksIn(managedNodes(localRaw));
    const recorded = bookmarksIn(state.base ?? []);
    const editedSince = known => editedUrls(managed, known, bookmarksIn(pending?.localTarget ?? []));
    const edited = editedSince(recorded);
    function keepTitles(titles) {
      for (const { title, url } of bookmarksIn(combined)) {
        if (titles.has(url) && titles.get(url) !== title && !edited.has(url)) kept.set(url, titles.get(url));
      }
      target = withTitles(target, kept);
    }
    if (push && nextcloud) {
      const known = [...recorded.filter(node => node.kept), ...(pending?.titles ?? [])];
      const urls = new Set(known.map(node => node.url));
      const renamed = editedSince(known);
      keepTitles(new Map(bookmarksIn(originalRemote).filter(({ url }) => urls.has(url) && !renamed.has(url))
        .map(({ title, url }) => [url, title])));
    }
    if (!validTree(target)) throw new Error("The combined bookmark tree exceeds Quill’s item limits.");
    let writeLocal = pull && !treeEqual(local, target);
    const writeRemote = push && !treeEqual(remote, target);

    // The bookmarks that are new to the server folder. They can already be elsewhere in the account, and keep their title there.
    const additions = () => {
      const { counts } = bookmarkCounts(originalRemote);
      return bookmarksIn(target).filter(({ url }) => !counts.has(url));
    };

    // The lists come from the trees that the sync would write. The checks below can still stop it.
    const listChanges = () => Object.assign(options.preview, { browser: sideChanges(local, writeLocal ? target : local),
      server: sideChanges(originalRemote, writeRemote ? target : originalRemote) });
    if (options.preview) listChanges();

    let localRemovals = writeLocal ? checkRemovals(localRaw, target) : 0;
    if (writeRemote && nextcloud) {
      if (cached) {
        const fresh = await nextcloud.read(profile.remoteFolder);
        if (!same(fresh, remoteRaw)) {
          options.cache.nextcloud = {};
          return syncBookmarks(null, plain(fresh), fresh);
        }
      }
      supportedByNextcloud(target);
    }
    const remoteRemovals = writeRemote ? checkRemovals(serverRaw ?? originalRemote, target) : 0;

    const review = await deletionReview(profile, local, originalRemote, target);
    if (review.token && !options.preview && review.token !== options.approval) {
      await checkpoint({ review });
      throw new Error("Sync paused because it would remove many bookmarks. Review the deletion in Quill Settings.");
    }

    const updated = file && fileChanges(file, writeRemote ? target : file.document.bookmarks);
    const writeFile = updated && needsWrite(file, updated);
    if (options.preview) {
      if (review.token) options.preview.review = review;
      if (writeFile) await storage.prepare(updated, file);
      if (writeRemote && nextcloud) {
        const added = new Map(additions().map(({ title, url }) => [url, title]));
        const { titles, unchecked } = await nextcloud.titlesElsewhere([...added.keys()]);
        keepTitles(titles);
        writeLocal = pull && !treeEqual(local, target);
        listChanges();
        const items = [...added].filter(([url, title]) => titles.has(url) && titles.get(url) !== title);
        options.preview.server.kept = capped(items.filter(([url]) => !edited.has(url))
          .map(([url, browserTitle]) => ({ title: titles.get(url), url, path: [], browserTitle })));
        // A renamed bookmark that the server has since dropped from the folder is still renamed elsewhere.
        options.preview.server.elsewhere = { ...capped(items.filter(([url]) => edited.has(url))
          .map(([url, title]) => ({ title, url, path: [], oldTitle: titles.get(url) }))), unchecked };
      }
      return true;
    }
    async function verifyLocal() {
      await checkBrowserScope(api.bookmarks, profile, peers);
      if (!same(localRaw, visible(await localAdapter.read(profile.folder)))) {
        throw new Error("Browser bookmarks changed during sync. Run sync again to include the edits.");
      }
    }

    async function stage(side, original) {
      const needsBackup = Boolean(localRemovals || remoteRemovals);
      // Only record the side about to change. A prior write on the other side can
      // have a different target when this is a retry after an intervening edit.
      const previous = { pending: state.pending ?? null, review: state.review ?? null, backups: state.backups };
      await verifyLocal();
      // An edit since the interrupted attempt can add removals that its backup lacks.
      const [saved] = state.pending?.savedBackup ? state.backups : [];
      const covered = saved && (!localRemovals || covers(saved.browser, local, target)) &&
        (!remoteRemovals || covers(saved.server, originalRemote, target));
      // Past the check above, a token means that the user approved this deletion.
      const reviewed = review.token ? { reviewed: true } : {};
      let { backups } = state;
      if (needsBackup && !covered) {
        backups = limitBackups([{ createdAt: now, browser: local, server: originalRemote, ...reviewed }, ...backups]);
      } else if (needsBackup && review.token && !saved.reviewed) {
        backups = [{ ...saved, ...reviewed }, ...backups.slice(1)];
      }
      await checkpoint({
        backups,
        pending: { ...state.pending, [side]: original, [side + "Target"]: target,
          savedBackup: needsBackup || Boolean(state.pending?.savedBackup),
          ...(nextcloud && { titles: managed.filter(({ url }) => kept.has(url) || nextcloud.added.has(url)) }) },
        review: null,
      });
      return () => checkpoint(previous);
    }

    if (writeFile) {
      let undo;
      const result = await storage.write(updated, file, {
        async beforeSend() {
          if (writeRemote) undo = await stage("remote", fromServer);
          else await verifyLocal();
        },
        async rejected() { await undo?.(); },
      });
      if (!result) return false;
      await checkpoint({ fileSeen: true, revision: result.revision });
    }
    if (writeRemote && nextcloud) {
      if (options.cache) options.cache.nextcloud = {};
      nextcloud.beforeMutation = async () => {
        nextcloud.beforeMutation = undefined;
        return stage("remote", fromServer);
      };
      nextcloud.added = new Set(additions().map(({ url }) => url).filter(url => !edited.has(url)));
      try {
        await reconcile(nextcloud, profile.remoteFolder, serverRaw, target);
      } catch (error) {
        // Only the next sync excludes the URL. Going on with this one would record it as synced.
        if (error.refused && refused.length < refusedLimit) await checkpoint({ refused: [...refused, error.refused] });
        throw error;
      }
      keepTitles(nextcloud.existing);
      writeLocal = pull && !treeEqual(local, target);
      if (writeLocal) localRemovals = checkRemovals(localRaw, target);
    }
    let written;
    if (writeLocal) {
      localAdapter.beforeMutation = async () => {
        localAdapter.beforeMutation = undefined;
        await stage("local", fromBrowser);
      };
      written = await reconcile(localAdapter, profile.folder, localRaw, target);
    }
    // Send-only leaves differing browser titles in place, so remember them to recognize later edits.
    // For Nextcloud, its browser IDs tell the synced copy of a URL from the others.
    const marked = nodes => nodes.map(node => node.children ? { ...node, children: marked(node.children) }
      : kept.has(node.url) ? { ...node, kept: true } : node);
    const base = nextcloud ? written ?? (pull ? managedNodes(localRaw) : marked(managedNodes(localRaw))) : pull ? target : local;
    if (state.pending || state.review || !treeEqual(state.base, base) || !sameIds(state.base, base)) {
      await checkpoint({ base, pending: null, review: null });
    }
    if (file) await finishFile(file, updated);
    return true;
  }

  if (nextcloud) {
    const work = async () => {
      await checkNextcloudScope(nextcloud, profile, peers);
      const cached = options.cache?.nextcloud?.tree;
      const raw = await nextcloud.read(profile.remoteFolder, options.cache?.nextcloud);
      await syncBookmarks(null, plain(raw), raw, raw === cached);
    };
    // A preview only reads, so it does not take the account lock and never blocks another device.
    await (options.preview ? work() : nextcloud.locked(work));
  } else if (localAdapter) {
    await retry(async () => {
      const file = await readFile();
      return syncBookmarks(file, file.document.bookmarks, null);
    });
  }

  if (options.preview) return;
  if (storage && (!localAdapter || nextcloud)) {
    await retry(async () => {
      const file = await readFile();
      const updated = fileChanges(file);
      if (needsWrite(file, updated)) {
        const result = await storage.write(updated, file);
        if (!result) return false;
        await checkpoint({ fileSeen: true, revision: result.revision });
      }
      await finishFile(file, updated);
      return true;
    });
  }
  return { ...state, tabsTruncated, tabsPublished, syncedAt: now };
}

/**
 * Runs a sync up to its first write and returns its plan. Nothing is written or saved, and `previous` stays as it is.
 * `stop` is the error that would end the sync. The lists are null if it comes before the changes are known.
 * It gets no cache, so it reads both sides in full and leaves the next sync's cache alone.
 */
export async function previewSync(api, profile, previous, device, fetcher, peers) {
  const plan = { browser: null, server: null, review: null, stop: "" };
  try {
    await syncProfile(api, profile, previous, device, fetcher, { peers, preview: plan });
  } catch (error) {
    plan.stop = error.message || "Sync failed.";
  }
  return plan;
}
