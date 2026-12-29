// Seeded two-device WebDAV sync fuzz: node test/fuzz/webdav.mjs [runs=2000] [faults=1] [sameNameFolders=1]
// Two browsers make random bookmark and folder edits and sync through one file, optionally with failures
// injected into fetch and bookmark calls. Every run must converge, keep each bookmark nobody deleted,
// create no duplicates and leave no recovery journal. Exits 1 on any violation.
import { syncProfile, model, browser, dav, rng, treeOf, urls, options } from "./harness.mjs";
const runs = Number(process.argv[2] ?? 2000), faults = (process.argv[3] ?? "1") === "1", dupFolders = (process.argv[4] ?? "1") === "1";
const profile = model.validateProfile(options);
const failures = new Map(); let total = 0;
const note = (kind, seed, detail) => { if (!failures.has(kind)) failures.set(kind, []); failures.get(kind).push({ seed, detail }); };
for (let seed = 1; seed <= runs; seed++) {
  const rand = rng(seed); const pick = l => l[Math.floor(rand() * l.length)];
  let fuse = Infinity; const tick = async () => { if (--fuse === 0) throw new TypeError("injected fault"); };
  const store = dav({ before: tick });
  const devs = ["A", "B"].map(id => ({ id, api: browser([], [], { before: tick }), state: {}, dev: { id, name: id } }));
  const added = new Set(), deleted = new Set(); let uid = 0;
  const folders = (n, out = [n]) => { for (const c of n.children) if (c.children) folders(c, out); return out; };
  const leaves = (n, out = []) => { for (const c of n.children) { if (c.children) leaves(c, out); else out.push(c); } return out; };
  function mutate(d) {
    const root = d.api.root, r = rand(), fs = folders(root);
    if (r < 0.4) { const url = `https://example.test/${++uid}`; const p = pick(fs);
      p.children.splice(Math.floor(rand() * (p.children.length + 1)), 0, { id: `m${uid}`, parentId: p.id, title: `t${uid}`, url }); added.add(url);
    } else if (r < 0.55) { const l = leaves(root); if (!l.length) return; const n = pick(l); const p = d.api.find(n.parentId);
      p.children = p.children.filter(c => c !== n); deleted.add(n.url);
    } else if (r < 0.7) { const l = leaves(root); if (!l.length) return; pick(l).title = `r${++uid}`;
    } else if (r < 0.82) { const p = pick(fs); p.children.push({ id: `m${++uid}`, parentId: p.id, title: dupFolders ? pick(["F1", "F2"]) : `F${uid}`, children: [] });
    } else if (r < 0.9) { const f = fs.filter(x => x !== root); if (!f.length) return; const n = pick(f); const p = d.api.find(n.parentId);
      for (const u of urls(treeOf(n))) deleted.add(u); p.children = p.children.filter(c => c !== n);
    } else { const p = pick(fs); if (p.children.length < 2) return; const [n] = p.children.splice(Math.floor(rand() * p.children.length), 1);
      p.children.splice(Math.floor(rand() * (p.children.length + 1)), 0, n); }
  }
  async function sync(d, inject) {
    fuse = inject ? 1 + Math.floor(rand() * 25) : Infinity;
    const checkpoint = next => { d.state = structuredClone(next); }; let approval;
    for (let i = 0; i < 4; i++) {
      try { d.state = structuredClone(await syncProfile(d.api, profile, d.state, d.dev, store.fetch, { checkpoint, approval })); fuse = Infinity; return true; }
      catch (e) { fuse = Infinity;
        if (/remove many/.test(e.message)) { approval = d.state.review.token; continue; }
        if (/injected fault|Could not reach|folder is unavailable/.test(e.message)) return false;
        note("unexpected error: " + e.message.slice(0, 90), seed, ""); return "stop"; }
    }
    note("approval loop", seed, ""); return "stop";
  }
  let stopped = false;
  for (let round = 0; round < 12 && !stopped; round++) {
    for (const d of devs) for (let i = Math.floor(rand() * 4); i > 0; i--) mutate(d);
    for (let i = 1 + Math.floor(rand() * 3); i > 0 && !stopped; i--) if (await sync(pick(devs), faults && rand() < 0.4) === "stop") stopped = true;
  }
  if (stopped) continue; total++;
  let ok = true;
  for (let i = 0; i < 3 && ok; i++) for (const d of devs) if (await sync(d, false) !== true) { ok = false; break; }
  if (!ok) { note("final sync failed", seed, ""); continue; }
  const [ta, tb] = devs.map(d => treeOf(d.api.root)); const remote = JSON.parse(store.body).bookmarks;
  if (JSON.stringify(ta) !== JSON.stringify(tb)) note("devices diverged", seed, "");
  if (JSON.stringify(ta) !== JSON.stringify(remote)) note("device != remote", seed, "");
  const present = new Set(urls(ta));
  const lost = [...added].filter(u => !deleted.has(u) && !present.has(u));
  if (lost.length) note("LOST bookmarks never deleted", seed, lost.join(","));
  if (urls(ta).length - present.size) note("duplicate urls created", seed, "");
  if (devs.some(d => d.state.pending)) note("pending left", seed, "");
}
console.log(JSON.stringify({ runs, faults, dupFolders, completed: total, failureKinds: failures.size }));
for (const [kind, list] of failures) console.log(kind, "x" + list.length, JSON.stringify(list.slice(0, 3)));
process.exitCode = failures.size || total !== runs ? 1 : 0;
