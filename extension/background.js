import {
  accountScope, canPull, canPush, endpoint, fileUrl, originPattern, plain, planToken, profileOrigins, same, treeEqual, validateProfile,
} from "./model.js";
import { BrowserBookmarks, NextcloudBookmarks, checkBrowserScope, checkNextcloudScope, excludeUrls } from "./bookmarks.js";
import { previewSync, syncProfile } from "./sync.js";
import { connectionProfile, testConnection } from "./connection.js";
import { additions, forgetRestored, planRestore, writeRestore } from "./restore.js";

const api = globalThis.browser ?? globalThis.chrome;
const prefix = "quill:";
const storageVersion = 2;
const stateKey = id => `state:${id}`;
// Bookmark trees live under their own keys, so status reads and most checkpoints never touch them.
const parts = ["base", "pending", "backups"];
const profileKeys = id => [stateKey(id), ...parts.map(name => `${name}:${id}`)];
const cacheKey = id => `cache:${id}`;
const running = new Map();
const caches = new Map();
let queue = Promise.resolve();
let badge = Promise.resolve();
let keepAlive;
let initialDevice;

/**
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueue(task) {
  const result = queue.then(task);
  queue = result.then(() => {}, () => {});
  return result;
}

async function profiles() {
  return (await api.storage.local.get("profiles")).profiles ?? [];
}

// Version 1 kept the trees inside the state object, with a single `backup` at first.
const inline = state => Boolean(state) && [...parts, "backup"].some(name => name in state);

async function readState(id) {
  const data = await api.storage.local.get(profileKeys(id));
  const { backupTimes, reviewedTimes, backup, ...state } = data[stateKey(id)] ?? {};
  return {
    ...state,
    base: state.base ?? data[`base:${id}`] ?? null,
    pending: state.pending ?? data[`pending:${id}`] ?? null,
    backups: [...(state.backups ?? data[`backups:${id}`] ?? []), ...(backup ? [backup] : [])],
  };
}

const countBookmarks = nodes => nodes.reduce((count, node) => count + (node.url ? 1 : countBookmarks(node.children)), 0);

const reviewedTimes = backups => backups.filter(item => item.reviewed).map(item => item.createdAt);

function stateChanges(id, stored, next) {
  const { base, pending, backups, ...small } = next;
  const changes = {};
  if (base !== stored.base) changes[`base:${id}`] = base;
  if (pending !== stored.pending) changes[`pending:${id}`] = pending;
  // Sync copies the list, so compare the backups themselves.
  const sameBackups = backups.length === stored.backups?.length &&
    backups.every((backup, index) => backup === stored.backups[index]);
  if (!sameBackups) changes[`backups:${id}`] = backups;
  if (!sameBackups || base !== stored.base || Object.keys({ ...stored, ...small })
    .some(name => !parts.includes(name) && name !== "bookmarkCount" && stored[name] !== small[name])) {
    // The count lets the status view describe the base without loading it.
    changes[stateKey(id)] = { ...small, bookmarkCount: base ? countBookmarks(base) : null,
      backupTimes: backups.map(item => item.createdAt), reviewedTimes: reviewedTimes(backups) };
  }
  return changes;
}

// Only call this while no sync is running for the profile.
async function migrateState(id) {
  const key = stateKey(id);
  if (inline((await api.storage.local.get(key))[key])) {
    await api.storage.local.set(stateChanges(id, {}, await readState(id)));
  }
}

async function loadCache(id) {
  let cache = caches.get(id);
  try {
    const saved = cache ? undefined : (await api.storage.session?.get(cacheKey(id)))?.[cacheKey(id)];
    if (saved) cache = JSON.parse(saved);
  } catch (error) {
    console.error(error);
  }
  cache ??= { dav: {}, nextcloud: {} };
  caches.delete(id);
  caches.set(id, cache);
  if (caches.size > 4) caches.delete(caches.keys().next().value);
  return cache;
}

async function saveCache(id, cache) {
  try {
    // Chromium sorts the property names of stored objects, so store text to keep their order.
    await api.storage.session?.set({ [cacheKey(id)]: JSON.stringify(cache) });
  } catch {
    // The cache only saves work. Without room for it, the next sync reads the server again.
    await api.storage.session.remove(cacheKey(id)).catch(console.error);
  }
}

async function clearCache(id) {
  caches.delete(id);
  await api.storage.session?.remove(cacheKey(id));
}

// Updates run in order so a slower earlier read cannot replace a newer badge.
function updateBadge() {
  badge = badge.then(async () => {
    if (!api.action) return;
    const keys = (await profiles()).map(profile => stateKey(profile.id));
    const states = keys.length ? await api.storage.local.get(keys) : {};
    const problem = keys.some(key => states[key]?.error || states[key]?.review);
    if (problem) await api.action.setBadgeBackgroundColor({ color: "#b3261e" });
    await api.action.setBadgeText({ text: problem ? "!" : "" });
    await api.action.setTitle({ title: problem ? "Quill: sync needs attention" : "Quill" });
  }).catch(console.error);
  return badge;
}

async function device() {
  const data = await api.storage.local.get("device");
  if (data.device) return data.device;
  initialDevice ??= (async () => {
    const id = crypto.randomUUID();
    const browserInfo = await api.runtime.getBrowserInfo?.();
    const created = { id, name: `${browserInfo?.name ?? "Chromium"} · ${id.slice(0, 4)}` };
    await api.storage.local.set({ device: created });
    return created;
  })().catch(error => {
    initialDevice = undefined;
    throw error;
  });
  return initialDevice;
}

async function schedule(profile) {
  const name = prefix + profile.id;
  if (profile.paused) {
    await api.alarms.clear(name);
    return;
  }
  const alarm = await api.alarms.get(name);
  if (alarm?.periodInMinutes !== profile.interval) {
    await api.alarms.create(name, { periodInMinutes: profile.interval });
  }
}

async function cleanPermissions(list) {
  const needed = new Set(list.flatMap(profileOrigins));
  const { origins = [] } = await api.permissions.getAll();
  const unused = origins.filter(origin => /^https?:\/\//.test(origin) && !needed.has(origin));
  if (unused.length) await api.permissions.remove({ origins: unused });
}

async function restoreSchedules() {
  await api.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  const data = await api.storage.local.get(null);
  if ((data.storageVersion ?? 0) > storageVersion) {
    throw new Error("Quill storage requires a newer extension version.");
  }
  const list = data.profiles ?? [];
  if (list.some(profile => inline(data[stateKey(profile.id)]))) {
    await Promise.allSettled(running.values());
    for (const profile of list) await migrateState(profile.id);
  }
  if (data.storageVersion !== storageVersion) await api.storage.local.set({ storageVersion });
  const ids = new Set(list.map(profile => profile.id));
  for (const alarm of await api.alarms.getAll()) {
    if (alarm.name.startsWith(prefix) && !ids.has(alarm.name.slice(prefix.length))) {
      await api.alarms.clear(alarm.name);
    }
  }
  const orphaned = Object.keys(data).filter(key => /^(state|base|pending|backups):/.test(key) &&
    !ids.has(key.slice(key.indexOf(":") + 1)));
  if (orphaned.length) await api.storage.local.remove(orphaned);
  for (const profile of list) await schedule(profile);
  await updateBadge();
  await cleanPermissions(list);
}

function bookmarkScope(profile) {
  return [profile.backend, profile.url, profile.username, profile.remoteFolder, profile.folder];
}

function publicProfile(profile) {
  const { password, passphrase, ...settings } = profile;
  return { ...settings, hasPassword: Boolean(password), hasPassphrase: Boolean(passphrase) };
}

async function save(input) {
  if (!input || typeof input.url !== "string" || typeof input.username !== "string" ||
      typeof input.password !== "string" || typeof input.passphrase !== "string") {
    throw new Error("Invalid sync profile settings.");
  }
  const list = await profiles();
  const old = list.find(item => item.id === input.id);
  if (input.id && !old) throw new Error("This profile was removed.");
  const profile = validateProfile({ ...input, id: old?.id ?? crypto.randomUUID() }, old);
  const others = list.filter(item => item.id !== profile.id);
  if (!await api.permissions.contains({ origins: profileOrigins(profile) })) {
    throw new Error("Grant access to the configured backend before saving.");
  }
  if (profile.folder) {
    await new BrowserBookmarks(api.bookmarks).read(profile.folder);
    await checkBrowserScope(api.bookmarks, profile, others);
    if (profile.backend === "nextcloud") {
      await checkNextcloudScope(new NextcloudBookmarks(profile), profile, others);
    }
  }
  if (fileUrl(profile) && others.some(item => fileUrl(item) === fileUrl(profile))) {
    throw new Error("Use a different WebDAV file for each profile on this browser.");
  }

  if (old) list[list.indexOf(old)] = profile;
  else list.push(profile);
  const updates = { profiles: list, storageVersion };
  if (old) {
    await migrateState(profile.id);
    const stored = await readState(profile.id);
    const state = { ...stored };
    // Saving is how the user retries bookmarks that Nextcloud refused.
    delete state.refused;
    if (!same(bookmarkScope(old), bookmarkScope(profile))) {
      state.base = null;
      state.pending = null;
      state.review = null;
      delete state.syncedAt;
      delete state.error;
    }
    if (old.direction !== profile.direction) {
      state.pending = null;
      state.review = null;
    }
    if (fileUrl(old) !== fileUrl(profile) || old.username !== profile.username) {
      state.fileSeen = false;
      state.revision = 0;
      state.devices = [];
      state.tabsTruncated = null;
      delete state.syncedAt;
      delete state.error;
    }
    if (profile.tabMode === "off") {
      state.devices = [];
      state.tabsTruncated = null;
    }
    if (profile.direction === "pull") state.tabsTruncated = null;
    Object.assign(updates, stateChanges(profile.id, stored, state));
    await clearCache(profile.id);
  }
  await api.storage.local.set(updates);
  await schedule(profile);
  return publicProfile(profile);
}

async function run(profile, peers, approval) {
  const { id } = profile;
  await migrateState(id);
  let state = await readState(id);
  if (approval && state.review?.token !== approval) {
    throw new Error("This deletion review has changed. Run sync again to review the current changes.");
  }
  async function store(next) {
    await api.storage.local.set(stateChanges(id, state, next));
    state = next;
  }
  const cache = await loadCache(id);
  const cached = () => [cache.dav.file, cache.nextcloud.hash, cache.nextcloud.tree];
  const before = cached();
  let result;
  try {
    const synced = await syncProfile(api, profile, state, await device(), undefined, {
      approval, peers, cache, checkpoint: store,
    });
    result = { ...synced, error: "" };
  } catch (error) {
    result = { ...state, error: error.message || "Sync failed." };
  }
  await store(result);
  if (cached().some((value, index) => value !== before[index])) await saveCache(id, cache);
  return visibleStatus(profile, state);
}

// One Nextcloud account has one lock, so its bookmark syncs take turns. Other syncs only wait for a preview of their profile.
const turnKey = profile => profile.backend === "nextcloud" && profile.folder ? JSON.stringify(accountScope(profile)) : profile.id;

// Makes later syncs and previews with this key wait for this task.
function holdTurn(key, task) {
  const settled = task.catch(() => {});
  turns.set(key, settled);
  settled.then(() => { if (turns.get(key) === settled) turns.delete(key); });
}

// Chromium stops a worker after 30 seconds without an extension API call, and fetch does not count.
function keepAwake(task) {
  const alive = setInterval(() => api.runtime.getPlatformInfo().catch(() => {}), 20_000);
  return task.finally(() => clearInterval(alive));
}

// Reserve per-profile work briefly. Read-only views and different profiles never wait on its network calls.
/** @param {string} id @param {{scheduled?: boolean, changed?: boolean, approval?: string}} [request] */
async function startSync(id, { scheduled = false, changed = false, approval } = {}) {
  const reservation = await enqueue(async () => {
    const list = await profiles();
    const profile = list.find(item => item.id === id);
    if (!profile) {
      if (scheduled) {
        await api.alarms.clear(prefix + id);
        return {};
      }
      throw new Error("This profile was removed.");
    }
    if (scheduled && profile.paused) return {};
    // The profile may have been edited since the bookmark change that asked for this sync.
    if (changed && !syncsOnChange(profile)) return {};
    if (running.has(id)) {
      if (approval) throw new Error("A sync is already running for this profile. Try again when it completes.");
      if (changed) changedWhileSyncing.add(id);
      return { task: running.get(id) };
    }
    // This sync reads the browser now, so it covers a change that is still waiting.
    cancelChange(id);
    const key = turnKey(profile);
    const turn = turns.get(key) ?? Promise.resolve();
    const task = turn.then(() => run(profile, list.filter(item => item !== profile), approval)).then(async status => {
      // A change during a sync is usually its own write. It was the user's if the sync failed or the folder differs from what was synced.
      if (changedWhileSyncing.delete(id) && (status.error || await unsynced(profile))) syncSoon(id);
      return status;
    }).finally(async () => {
      running.delete(id);
      if (!running.size) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
      api.runtime.sendMessage?.({ type: "syncSettled", id }).catch(() => {});
      await updateBadge();
    });
    running.set(id, task);
    holdTurn(key, task);
    // As in keepAwake, for as long as any sync runs.
    keepAlive ??= setInterval(() => api.runtime.getPlatformInfo().catch(() => {}), 20_000);
    return { task };
  });
  return reservation.task;
}

function visibleStatus(profile, state) {
  const backups = state.backupTimes ??
    [...(state.backups ?? []), ...(state.backup ? [state.backup] : [])].map(item => item.createdAt);
  return {
    error: state.error, syncedAt: state.syncedAt, review: state.review,
    hasBackup: backups.length > 0, backups, reviewedBackups: state.reviewedTimes ?? reviewedTimes(state.backups ?? []), tabsTruncated: state.tabsTruncated ?? null,
    refused: state.refused ?? [],
    bookmarks: state.bookmarkCount ?? null, tabsPublished: state.tabsPublished ?? null,
    devices: canPull(profile.direction) && profile.tabMode !== "off" ? state.devices : [],
  };
}

// Plans the next sync of a saved profile without writing, storing, or reporting anything.
async function preview(id) {
  const { task } = await enqueue(async () => {
    const list = await profiles();
    const profile = list.find(item => item.id === id);
    if (!profile) throw new Error("This profile was removed.");
    if (!profile.folder) throw new Error("This profile does not sync bookmarks.");
    const key = turnKey(profile);
    const task = keepAwake((turns.get(key) ?? Promise.resolve()).then(async () =>
      previewSync(api, profile, await readState(id), await device(), undefined, list.filter(item => item !== profile))));
    holdTurn(key, task);
    return { task };
  });
  return task;
}

// Counts what a backup would add to the browser folder. With `apply`, adds it if `token` still names that plan.
// Run this in the queue, so that no sync starts.
async function restore({ id, createdAt, apply = false, token }) {
  if (typeof id !== "string" || !Number.isFinite(createdAt) || typeof apply !== "boolean" ||
      (apply && (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)))) throw new Error("Invalid restore request.");
  await Promise.allSettled([running.get(id)]);
  const profile = (await profiles()).find(item => item.id === id);
  if (!profile) throw new Error("This profile was removed.");
  if (!profile.folder) throw new Error("Choose a browser bookmark folder before restoring a backup.");
  if (!canPush(profile.direction)) {
    throw new Error("A receive-only profile mirrors the server, so its next sync would remove the restored bookmarks.");
  }
  await migrateState(id);
  const state = await readState(id);
  const backup = state.backups.find(item => item.createdAt === createdAt);
  if (!backup) throw new Error("This bookmark backup is no longer available.");
  if (state.review) throw new Error("A bookmark deletion is waiting for your review. Resolve it before restoring a backup.");
  // Finishing an interrupted sync could repeat its deletions.
  if (state.pending) throw new Error("The last sync did not finish. Press Sync now, then restore the backup.");
  const plan = planRestore(await new BrowserBookmarks(api.bookmarks).read(profile.folder), backup);
  const { bookmarks, folders } = plan;
  const current = await planToken([id, ...bookmarkScope(profile), profile.direction, createdAt, additions(profile.folder, plan.tree)]);
  if (apply && token !== current) {
    throw new Error("The folder, the backup, or this profile has changed since you opened this dialog. Open Restore again to review the current changes.");
  }
  if (apply && bookmarks.length) {
    const base = state.base && forgetRestored(state.base, bookmarks);
    if (!treeEqual(base, state.base)) await api.storage.local.set(stateChanges(id, state, { ...state, base }));
    // The new bookmarks are ordinary changes, so their events start the next sync.
    await writeRestore(api.bookmarks, profile.folder, plan);
  }
  return { token: current, folder: profile.folder, bookmarks: bookmarks.length, folders, items: bookmarks.slice(0, 100).map(({ title, url }) => ({ title, url })) };
}

async function findFolders(input) {
  if (!input || typeof input.url !== "string" || typeof input.username !== "string" ||
      typeof input.password !== "string") throw new Error("Enter a Nextcloud URL and credentials.");
  const url = endpoint(input.url).href.replace(/\/+$/, "");
  const username = input.username.trim();
  const old = (await profiles()).find(item => item.id === input.id);
  const password = input.password || (old && same(accountScope(old), ["nextcloud", url, username]) ? old.password : "");
  if (!username || !password || username.includes(":")) throw new Error("Enter a Nextcloud username and app password first.");
  if (!await api.permissions.contains({ origins: [originPattern(url)] })) throw new Error("Grant access to Nextcloud first.");
  const paths = await new NextcloudBookmarks({ url, username, password }).folders();
  const folders = [...paths.values()].slice(0, 2000)
    .map(path => ({ id: path.at(-1).id, label: path.map(node => node.title.slice(0, 120)).join(" / ").slice(0, 512) }));
  return { folders, truncated: paths.size > folders.length };
}

// Tests the settings in the form without saving them. A newly granted origin is kept until the next save, as in findFolders.
async function checkConnection(input) {
  const profile = connectionProfile(input, (await profiles()).find(item => item.id === input?.id));
  if (!await api.permissions.contains({ origins: profileOrigins(profile) })) {
    throw new Error("Grant access to the configured backend before testing.");
  }
  // Like a sync, a slow test must outlive the worker limit to remove its temporary file.
  const test = keepAwake(testConnection(profile));
  if (profile.backend === "nextcloud" && profile.usesBookmarks) {
    const account = JSON.stringify(accountScope(profile));
    // During a sync the test reports the held lock instead of waiting.
    if (!turns.has(account)) holdTurn(account, test);
  }
  return test;
}

// Leaves the browser time to connect to the network and restore its tabs before the first sync.
const startupDelay = 10_000;
function syncAtStartup() {
  setTimeout(async () => {
    try {
      for (const { id, paused } of await profiles()) {
        if (!paused) startSync(id, { scheduled: true }).catch(console.error);
      }
    } catch (error) {
      console.error(error);
    }
  }, startupDelay);
}

api.runtime.onInstalled.addListener(() => enqueue(restoreSchedules).catch(console.error));
api.runtime.onStartup.addListener(() => enqueue(restoreSchedules).then(syncAtStartup).catch(console.error));
api.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith(prefix)) {
    startSync(alarm.name.slice(prefix.length), { scheduled: true }).catch(console.error);
  }
});

// Sync shortly after a bookmark in a synced folder changes, so a burst of edits makes one sync.
const changeDelay = 5000;
const changeTimers = new Map();
const changedWhileSyncing = new Set();
// The last task that later syncs and previews must wait for, by Nextcloud account or profile ID.
const turns = new Map();

// A receive-only profile would only undo the change, so it waits for its schedule.
const syncsOnChange = profile => Boolean(profile.folder) && !profile.paused && canPush(profile.direction);

function cancelChange(id) {
  clearTimeout(changeTimers.get(id));
  changeTimers.delete(id);
}

function syncSoon(id) {
  cancelChange(id);
  changeTimers.set(id, setTimeout(() => {
    changeTimers.delete(id);
    startSync(id, { scheduled: true, changed: true }).catch(console.error);
  }, changeDelay));
}

// Whether the browser folder differs from what the last sync recorded.
async function unsynced(profile) {
  try {
    const { base, refused = [] } = await readState(profile.id);
    // The recorded tree tells the adapter which copy of a duplicated URL is the synced one.
    const adapter = new BrowserBookmarks(api.bookmarks, Boolean(api.runtime.getBrowserInfo), profile.backend === "nextcloud", base);
    return !treeEqual(plain(excludeUrls(await adapter.read(profile.folder), refused)), base ?? []);
  } catch {
    return false;
  }
}

/** @param {...string} folders The folders whose contents changed. */
async function bookmarksChanged(...folders) {
  const list = (await profiles()).filter(syncsOnChange);
  if (!list.length) return;
  const ancestors = new Set();
  for (let id of folders) {
    while (id && !ancestors.has(id)) {
      ancestors.add(id);
      id = (await api.bookmarks.get(id).catch(() => []))[0]?.parentId;
    }
  }
  for (const { id, folder } of list) {
    if (!ancestors.has(folder)) continue;
    if (running.has(id)) changedWhileSyncing.add(id);
    else syncSoon(id);
  }
}

const changed = (...folders) => { bookmarksChanged(...folders).catch(console.error); };
api.bookmarks?.onCreated?.addListener((_id, node) => changed(node.parentId));
api.bookmarks?.onRemoved?.addListener((_id, info) => changed(info.parentId));
api.bookmarks?.onChanged?.addListener(id => changed(id));
api.bookmarks?.onMoved?.addListener((_id, info) => changed(info.parentId, info.oldParentId));
api.bookmarks?.onChildrenReordered?.addListener(id => changed(id));

async function view(settings) {
  const list = await profiles();
  const states = list.length ? await api.storage.local.get(list.map(item => stateKey(item.id))) : {};
  const alarms = new Map((await api.alarms.getAll()).map(alarm => [alarm.name, alarm.scheduledTime]));
  return {
    device: await device(),
    profiles: list.map(profile => ({
      profile: settings ? publicProfile(profile) : { id: profile.id, name: profile.name, paused: profile.paused,
        direction: profile.direction, tabMode: profile.tabMode },
      status: { ...visibleStatus(profile, states[stateKey(profile.id)] ?? {}), syncing: running.has(profile.id),
        nextSync: alarms.get(prefix + profile.id) ?? null },
    })),
  };
}

async function handle(message) {
  if (!message || typeof message.type !== "string") throw new Error("Invalid Quill action.");
  if (message.type === "findFolders") return findFolders(message.profile);
  if (message.type === "testConnection") return checkConnection(message.profile);
  if (message.type === "view") return view(message.settings === true);
  if (message.type === "sync") {
    if (typeof message.id !== "string" ||
        (message.approval !== undefined && (typeof message.approval !== "string" || !/^[a-f0-9]{64}$/.test(message.approval)))) {
      throw new Error("Invalid sync request.");
    }
    return startSync(message.id, { approval: message.approval });
  }
  if (message.type === "preview") {
    if (typeof message.id !== "string") throw new Error("Invalid profile ID.");
    return preview(message.id);
  }
  if (message.type === "backup") {
    if (typeof message.id !== "string") throw new Error("Invalid profile ID.");
    const { createdAt } = message;
    if (createdAt !== undefined && !Number.isFinite(createdAt)) throw new Error("Invalid backup date.");
    const { backups } = await readState(message.id);
    return (createdAt === undefined ? backups[0] : backups.find(item => item.createdAt === createdAt)) ?? null;
  }
  if (message.type === "restore") return enqueue(() => restore(message));
  return enqueue(async () => {
    if (message.type === "device") {
      if (typeof message.name !== "string") throw new Error("Invalid device name.");
      const name = message.name.trim();
      if (!name || name.length > 60) throw new Error("Enter a device name of up to 60 characters.");
      await api.storage.local.set({ device: { ...await device(), name } });
      return;
    }
    if (!["save", "remove"].includes(message.type)) throw new Error("Unknown Quill action.");
    try {
      await Promise.allSettled(running.values());
      // A change waiting to sync was made under the old settings.
      const edited = message.type === "save" ? message.profile?.id : message.id;
      cancelChange(edited);
      changedWhileSyncing.delete(edited);
      if (message.type === "save") return await save(message.profile);
      if (typeof message.id !== "string") throw new Error("Invalid profile ID.");
      const list = await profiles();
      if (!list.some(item => item.id === message.id)) throw new Error("This profile was removed.");
      const keys = profileKeys(message.id);
      await clearCache(message.id);
      await api.storage.local.set({ profiles: list.filter(item => item.id !== message.id),
        ...Object.fromEntries(keys.map(key => [key, null])) });
      await api.alarms.clear(prefix + message.id);
      await api.storage.local.remove(keys);
    } finally {
      await updateBadge();
      await cleanPermissions(await profiles());
    }
  });
}

api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id || message?.type === "syncSettled") return false;
  handle(message).then(
    value => respond({ value }),
    error => respond({ error: error.message || "Quill could not complete the action." }),
  );
  return true;
});
