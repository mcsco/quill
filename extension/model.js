export const directions = ["both", "push", "pull"];
export const canPush = direction => direction !== "pull";
export const canPull = direction => direction !== "push";
export const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** A SHA-256 of a plan, so that a confirmation only applies to what was shown. Chromium sorts the keys of stored objects, so list named fields. */
export async function planToken(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function webUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Some browser bookmarks and tabs do not have a portable URL.
  }
  return null;
}

export function endpoint(value) {
  let url;
  try {
    if (typeof value !== "string" || value.length > 8192) throw new Error();
    url = new URL(value);
  } catch {
    throw new Error("Enter a complete backend URL.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.href.includes("?") || url.href.includes("#") ||
      !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) {
    throw new Error("Enter an HTTPS address without credentials, a query, or a fragment. HTTP is allowed for localhost.");
  }
  return url;
}

export function originPattern(value) {
  const url = endpoint(value);
  return `${url.protocol}//${url.hostname}/*`;
}

export function accountScope(profile) {
  const url = endpoint(profile.url);
  return [profile.backend, profile.backend === "nextcloud" ? url.href.replace(/\/+$/, "") : url.origin, profile.username.trim()];
}

export function validateProfile(input, saved) {
  const strings = ["name", "backend", "url", "username", "password", "direction", "folder",
    "remoteFolder", "tabMode", "passphrase"];
  if (!input || strings.some(key => typeof input[key] !== "string" || input[key].length > 8192) ||
      !Array.isArray(input.selectedTabs) || input.selectedTabs.length > 1000 ||
      input.selectedTabs.some(url => !webUrl(url) || url.length > 8192) ||
      !["number", "string"].includes(typeof input.interval) ||
      (input.id !== undefined && typeof input.id !== "string")) {
    throw new Error("Invalid sync profile settings.");
  }
  const profile = {
    id: input.id,
    name: input.name.trim(),
    backend: input.backend,
    url: endpoint(input.url).href,
    username: input.username.trim(),
    password: input.password || (!input.clearPassword && saved?.password &&
      same(accountScope(input), accountScope(saved)) ? saved.password : ""),
    direction: input.direction,
    interval: Number(input.interval),
    paused: Boolean(input.paused),
    folder: input.folder,
    remoteFolder: input.remoteFolder.trim(),
    tabMode: input.tabMode,
    selectedTabs: [...new Set(input.selectedTabs.map(webUrl).filter(Boolean))],
    tabUrl: "",
    passphrase: input.passphrase,
  };
  if (!profile.name || profile.name.length > 80) throw new Error("Enter a profile name.");
  if (!["webdav", "nextcloud"].includes(profile.backend) || !directions.includes(profile.direction) ||
      !["off", "all", "pinned", "selected"].includes(profile.tabMode)) {
    throw new Error("Unknown sync option.");
  }
  if (!Number.isInteger(profile.interval) || profile.interval < 1 || profile.interval > 1440) {
    throw new Error("Choose an interval from 1 to 1440 minutes.");
  }
  if (Boolean(profile.username) !== Boolean(profile.password) || profile.username.includes(":")) {
    throw new Error("Enter both a username (without a colon) and an app password, or leave both blank.");
  }
  if (!profile.folder && profile.tabMode === "off") throw new Error("Choose bookmarks, tabs, or both.");
  if (profile.backend === "nextcloud") {
    profile.url = profile.url.replace(/\/+$/, "");
    if (!profile.username) throw new Error("Nextcloud requires a username and app password.");
    if (profile.folder && (!/^[1-9]\d*$/.test(profile.remoteFolder) || !Number.isSafeInteger(Number(profile.remoteFolder)))) {
      throw new Error("Enter the ID of a dedicated Nextcloud Bookmarks folder.");
    }
    if (profile.tabMode !== "off") {
      profile.tabUrl = endpoint(input.tabUrl).href;
      if (new URL(profile.tabUrl).origin !== new URL(profile.url).origin) {
        throw new Error("The Nextcloud Files URL must use the same origin as your Nextcloud server.");
      }
    }
  } else {
    profile.remoteFolder = "";
    profile.tabUrl = profile.url;
  }
  if (fileUrl(profile)?.endsWith("/")) throw new Error("Enter a complete WebDAV file URL.");
  if (!fileUrl(profile)) profile.passphrase = "";
  else if (!profile.passphrase && !input.clearPassphrase && saved?.passphrase && fileUrl(saved) === fileUrl(profile)) {
    profile.passphrase = saved.passphrase;
  }
  if (profile.passphrase && (profile.passphrase.length < 12 || !profile.passphrase.trim())) {
    throw new Error("Use a sync passphrase of at least 12 characters.");
  }
  return profile;
}

export function profileOrigins(profile) {
  return [...new Set([
    ...(profile.backend === "nextcloud" && profile.folder ? [originPattern(profile.url)] : []),
    ...(fileUrl(profile) ? [originPattern(fileUrl(profile))] : []),
  ])];
}

export const fileUrl = profile => profile.backend === "webdav" ? profile.url : profile.tabUrl;

export function keyed(nodes) {
  const counts = new Map();
  return new Map(nodes.map(node => {
    const identity = node.url ? ["url", node.url] : ["folder", node.title];
    const signature = JSON.stringify(identity);
    const occurrence = (counts.get(signature) ?? 0) + 1;
    counts.set(signature, occurrence);
    return [JSON.stringify([signature, occurrence]), node];
  }));
}

// Match unchanged same-name folders before pairing the remaining occurrences.
export function aligned(nodes, reference) {
  const entries = keyed(nodes);
  const groups = new Map();
  for (const [key, node] of entries) {
    if (node.children) {
      if (!groups.has(node.title)) groups.set(node.title, []);
      groups.get(node.title).push([key, node]);
    }
  }
  const prior = new Map();
  for (const [key, node] of reference) {
    if (node.children && groups.has(node.title)) {
      if (!prior.has(node.title)) prior.set(node.title, []);
      prior.get(node.title).push([key, node]);
    }
  }
  const aliases = new Map();
  for (const [title, group] of groups) {
    const old = prior.get(title) ?? [];
    if (group.length < 2 && old.length < 2) continue;
    const used = new Set();
    const exact = new Map();
    const signature = node => JSON.stringify(plain(node.children));
    for (const [key, node] of old) {
      const content = signature(node);
      if (!exact.has(content)) exact.set(content, []);
      exact.get(content).push(key);
    }
    for (const matches of exact.values()) matches.reverse();
    for (const [key, node] of group) {
      const match = exact.get(signature(node))?.pop();
      if (match) {
        aliases.set(key, match);
        used.add(match);
      }
    }
    const available = old.filter(([candidate]) => !used.has(candidate));
    const unmatched = group.filter(([key]) => !aliases.has(key));
    if (unmatched.length && available.length > 1 && group.length !== old.length) {
      // An ordinal match could resurrect the deleted sibling when multiple folders were edited.
      function childUrls(nodes, urls = new Set()) {
        for (const node of nodes) {
          if (node.url) urls.add(node.url);
          else if (node.children) childUrls(node.children, urls);
        }
        return urls;
      }
      const candidates = new Map();
      for (const [key, node] of available) {
        for (const url of childUrls(node.children)) {
          candidates.set(url, candidates.has(url) ? null : key);
        }
      }
      for (const [key, node] of unmatched) {
        const matches = new Set([...childUrls(node.children)].map(url => candidates.get(url)).filter(Boolean));
        if (matches.size !== 1) continue;
        const [match] = matches;
        if (used.has(match)) continue;
        aliases.set(key, match);
        used.add(match);
      }
      const undecided = unmatched.filter(([key]) => !aliases.has(key)).length;
      if (undecided && available.filter(([key]) => !used.has(key)).length > 1) {
        throw new Error("Multiple same-named folders changed ambiguously. Rename them to distinct titles before syncing.");
      }
    }
    const remaining = available.filter(([key]) => !used.has(key)).reverse();
    let added = old.length;
    for (const [key] of unmatched) {
      if (aliases.has(key)) continue;
      aliases.set(key, remaining.pop()?.[0] ?? JSON.stringify([JSON.stringify(["folder", title]), ++added]));
    }
  }
  return new Map([...entries].map(([key, node]) => [aliases.get(key) ?? key, node]));
}

export function plain(nodes) {
  return nodes.filter(node => !node.skip).map(node => node.url
    ? { title: node.title, url: node.url }
    : { title: node.title, children: plain(node.children) });
}

export function mergeTrees(base, local, remote) {
  const previous = keyed(base);
  const here = aligned(local, previous);
  const there = aligned(remote, previous);
  const keys = entries => [...entries.keys()];
  const order = same(keys(previous), keys(here)) ? [...there.keys(), ...here.keys()] : [...here.keys(), ...there.keys()];
  const result = [];
  for (const key of new Set(order)) {
    const old = previous.get(key);
    const left = here.get(key);
    const right = there.get(key);
    if (left?.children && right?.children) {
      result.push({ title: left.title, children: mergeTrees(old?.children ?? [], left.children, right.children) });
    } else if (nodeEqual(left, old)) {
      if (right) result.push(right);
    } else if (nodeEqual(right, old)) {
      if (left) result.push(left);
    } else if (!left || !right) {
      // Keep an item edited on one side when the other side deleted it.
      result.push(left ?? right);
    } else {
      result.push(left);
    }
  }
  return result;
}

export function changesSinceAttempt(before, attempted, actual) {
  if (treeEqual(actual, attempted)) return before;
  if (treeEqual(actual, before)) return actual;
  // Revert completed parts of the planned write while preserving intervening edits.
  const initial = keyed(before);
  const planned = aligned(attempted, initial);
  const current = aligned(actual, initial);
  const result = new Map();
  for (const key of new Set([...current.keys(), ...initial.keys()])) {
    const old = initial.get(key);
    const next = planned.get(key);
    const seen = current.get(key);
    const value = nodeEqual(seen, next) ? old
      : (old?.children && next?.children && seen?.children)
        ? { title: seen.title, children: changesSinceAttempt(old.children, next.children, seen.children) }
        : seen;
    if (value) result.set(key, value);
  }
  const actualOrder = [...current.keys()];
  const expectedOrder = [...planned.keys()].filter(key => current.has(key));
  const originalOrder = [...initial.keys()];
  const order = same(actualOrder.filter(key => planned.has(key)), expectedOrder)
    ? [...originalOrder, ...result.keys()] : [...result.keys()];
  return [...new Set(order)].filter(key => result.has(key)).map(key => result.get(key));
}

export function treeEqual(left, right) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((node, index) => nodeEqual(node, right[index]));
}

function nodeEqual(left, right) {
  return left === right || Boolean(left && right && left.title === right.title &&
    left.url === right.url && treeEqual(left.children, right.children));
}

export function validTree(nodes, depth = 0, budget = { remaining: 20_000 }) {
  if (!Array.isArray(nodes) || depth > 100) return false;
  return nodes.every(node => --budget.remaining >= 0 && node && typeof node.title === "string" && node.title.length <= 8192 &&
    (node.url === undefined
      ? validTree(node.children, depth + 1, budget)
      : node.children === undefined && typeof node.url === "string" && node.url.length <= 8192 && webUrl(node.url) === node.url));
}

export const snapshotLifetime = 30 * 24 * 60 * 60 * 1000;

// Keep snapshots from devices with skewed clocks so devices do not repeatedly delete and re-add them.
export function retainSnapshot(device, now) {
  return device.updated <= now + snapshotLifetime && now - device.updated < snapshotLifetime;
}

export function freshSnapshot(device, now = Date.now()) {
  return device.updated <= now + 24 * 60 * 60_000 && now - device.updated < snapshotLifetime;
}

export function validSnapshot(device) {
  return device && typeof device.id === "string" && device.id.length <= 128 &&
    typeof device.name === "string" && device.name.length <= 80 &&
    Number.isSafeInteger(device.updated) && device.updated >= 0 &&
    Array.isArray(device.tabs) && device.tabs.length <= 1000 && device.tabs.every(tab =>
      tab && typeof tab.title === "string" && tab.title.length <= 8192 &&
      typeof tab.url === "string" && tab.url.length <= 8192 && webUrl(tab.url) === tab.url);
}
