import { aligned, keyed, treeEqual } from "./model.js";

const listLimit = 200;
export const capped = items => ({ total: items.length, items: items.slice(0, listLimit) });

/**
 * Lists what changing the tree `before` into `target` does to its bookmarks, matching them as `reconcile` does.
 * A bookmark that leaves one folder and appears in another is moved, so `removed` counts what the deletion review counts.
 */
export function sideChanges(before, target) {
  const added = [];
  const removed = [];
  const renamed = [];
  const folders = { added: 0, removed: 0 };
  function collect(node, path, kind, found) {
    if (node.url) return void found.push({ title: node.title, url: node.url, path });
    folders[kind]++;
    for (const child of node.children) collect(child, [...path, node.title], kind, found);
  }
  function compare(left, right, path) {
    const current = keyed(left);
    const desired = aligned(right, current);
    for (const [key, node] of desired) {
      const old = current.get(key);
      if (!old) collect(node, path, "added", added);
      else if (node.children) compare(old.children, node.children, [...path, node.title]);
      else if (old.title !== node.title) renamed.push({ title: node.title, url: node.url, path, oldTitle: old.title });
    }
    for (const [key, node] of current) if (!desired.has(key)) collect(node, path, "removed", removed);
  }
  const changed = !treeEqual(before, target);
  if (changed) compare(before, target, []);

  const leaving = new Map();
  for (const item of removed) leaving.set(item.url, [...(leaving.get(item.url) ?? []), item]);
  const moved = [];
  const created = added.filter(item => {
    const old = leaving.get(item.url)?.shift();
    if (old) moved.push({ ...item, from: old.path, oldTitle: old.title });
    return !old;
  });
  const deleted = new Set([...leaving.values()].flat());
  const listed = added.length + removed.length + renamed.length + folders.added + folders.removed;
  return {
    added: capped(created), removed: capped(removed.filter(item => deleted.has(item))), moved: capped(moved), renamed: capped(renamed),
    folders, order: changed && !listed,
  };
}
