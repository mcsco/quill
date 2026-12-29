import { keyed, plain, validTree } from "./model.js";

const place = (path, url) => JSON.stringify([...path, url]);

function visit(nodes, seen, path = []) {
  for (const node of nodes) {
    if (node.url) seen(path, node);
    else if (node.children) visit(node.children, seen, [...path, node.title]);
  }
}

/**
 * Adds to `tree`, the browser folder as BrowserBookmarks reads it, what is missing from it. Added nodes have no ID.
 * A bookmark is present if any folder with the same titles on its path holds its URL, whatever its title.
 * The nth folder with a title stands for the nth one in the backup. A folder is only added to hold a bookmark.
 */
export function planRestore(tree, backup) {
  const present = new Set();
  visit(tree, (path, node) => present.add(place(path, node.url)));
  const bookmarks = [];
  let folders = 0;
  function add(existing, wanted, path) {
    const here = keyed(existing.filter(node => !node.skip));
    for (const [key, node] of keyed(wanted)) {
      if (node.url) {
        const id = place(path, node.url);
        if (present.has(id)) continue;
        present.add(id);
        const { title, url } = node;
        existing.push({ title, url });
        bookmarks.push({ title, url, place: id });
        continue;
      }
      const folder = here.get(key) ?? { title: node.title, children: [] };
      add(folder.children, node.children, [...path, node.title]);
      if (!here.has(key) && folder.children.length) {
        existing.push(folder);
        folders++;
      }
    }
  }
  add(tree, backup.browser, []);
  add(tree, backup.server, []);
  // Excluded items count toward the limit when the folder is read again.
  const counted = nodes => nodes.map(node => node.skip ? { title: "", url: "https://excluded.invalid/" }
    : node.children ? { ...node, children: counted(node.children) } : node);
  if (bookmarks.length && !validTree(counted(tree))) {
    throw new Error("Restoring this backup would exceed Quill’s item limits. Nothing was changed.");
  }
  return { tree, bookmarks, folders };
}

/** What the plan adds, by the ID of the existing folder that receives it. */
export function additions(folder, nodes) {
  const added = nodes.filter(node => !node.id);
  return [...(added.length ? [[folder, plain(added)]] : []),
    ...nodes.flatMap(node => node.id && node.children ? additions(node.id, node.children) : [])];
}

// A restored bookmark that the last sync recorded would look unchanged, so a deletion on the server would remove it again.
export function forgetRestored(base, bookmarks) {
  const restored = new Set(bookmarks.map(item => item.place));
  const filter = (nodes, path) => nodes.filter(node => !node.url || !restored.has(place(path, node.url)))
    .map(node => node.url ? node : { ...node, children: filter(node.children, [...path, node.title]) });
  return filter(base, []);
}

/** Creates the planned nodes that have no ID yet, at the end of their folders. */
export async function writeRestore(api, parentId, { tree, bookmarks }) {
  let written = 0;
  async function write(parent, nodes) {
    for (const node of nodes) {
      if (node.skip) continue;
      const { title, url } = node;
      const id = node.id ?? (await api.create({ parentId: parent, title, ...(url && { url }) })).id;
      if (url && !node.id) written++;
      if (node.children) await write(id, node.children);
    }
  }
  try {
    await write(parentId, tree);
  } catch (error) {
    throw new Error(`Restored ${written} of ${bookmarks.length} bookmarks, then the browser reported an error: ${error.message} Restore again to add the rest.`);
  }
}
