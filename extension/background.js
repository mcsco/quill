import { accountScope, canPull, endpoint, fileUrl, originPattern, profileOrigins, same, validateProfile } from "./model.js";
import { BrowserBookmarks, NextcloudBookmarks, checkBrowserScope, checkNextcloudScope } from "./bookmarks.js";
import { syncProfile } from "./sync.js";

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
  const { backupTimes, backup, ...state } = data[stateKey(id)] ?? {};
  return {
    ...state,
    base: state.base ?? data[`base:${id}`] ?? null,
    pending: state.pending ?? data[`pending:${id}`] ?? null,
    backups: [...(state.backups ?? data[`backups:${id}`] ?? []), ...(backup ? [backup] : [])],
  };
}

const countBookmarks = nodes => nodes.reduce((count, node) => count + (node.url ? 1 : countBookmarks(node.children)), 0);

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
      backupTimes: backups.map(item => item.createdAt) };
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

// Reserve per-profile work briefly. Read-only views and different profiles never wait on its network calls.
/** @param {string} id @param {{scheduled?: boolean, approval?: string}} [request] */
async function startSync(id, { scheduled = false, approval } = {}) {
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
    if (running.has(id)) {
      if (approval) throw new Error("A sync is already running for this profile. Try again when it completes.");
      return { task: running.get(id) };
    }
    const task = run(profile, list.filter(item => item !== profile), approval).finally(async () => {
      running.delete(id);
      if (!running.size) {
        clearInterval(keepAlive);
        keepAlive = undefined;
      }
      api.runtime.sendMessage?.({ type: "syncSettled", id }).catch(() => {});
      await updateBadge();
    });
    running.set(id, task);
    // Chromium stops a worker after 30 seconds without an extension API call, and fetch does not count.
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
    hasBackup: backups.length > 0, backups, tabsTruncated: state.tabsTruncated ?? null,
    refused: state.refused ?? [],
    bookmarks: state.bookmarkCount ?? null, tabsPublished: state.tabsPublished ?? null,
    devices: canPull(profile.direction) && profile.tabMode !== "off" ? state.devices : [],
  };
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

api.runtime.onInstalled.addListener(() => enqueue(restoreSchedules).catch(console.error));
api.runtime.onStartup.addListener(() => enqueue(restoreSchedules).catch(console.error));
api.alarms.onAlarm.addListener(alarm => {
  if (alarm.name.startsWith(prefix)) {
    startSync(alarm.name.slice(prefix.length), { scheduled: true }).catch(console.error);
  }
});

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
  if (message.type === "view") return view(message.settings === true);
  if (message.type === "sync") {
    if (typeof message.id !== "string" ||
        (message.approval !== undefined && (typeof message.approval !== "string" || !/^[a-f0-9]{64}$/.test(message.approval)))) {
      throw new Error("Invalid sync request.");
    }
    return startSync(message.id, { approval: message.approval });
  }
  if (message.type === "backup") {
    if (typeof message.id !== "string") throw new Error("Invalid profile ID.");
    const { createdAt } = message;
    if (createdAt !== undefined && !Number.isFinite(createdAt)) throw new Error("Invalid backup date.");
    const { backups } = await readState(message.id);
    return (createdAt === undefined ? backups[0] : backups.find(item => item.createdAt === createdAt)) ?? null;
  }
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
