// Dependency-free fixture: a WebDAV file store, an emulation of the parts of the
// Nextcloud Bookmarks REST v2 API that Quill calls, and plain web pages for tabs.
// Binds to 127.0.0.1 only. Import startServer(), or run standalone: node test/e2e/fixture-server.mjs [port]
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const USER = "fixture-user";
export const PASSWORD = "fixture-app-password";
const API = "/index.php/apps/bookmarks/public/rest/v2/";
const ROOT = "-1";

const reply = (status, body, headers = {}) => ({ status, body, headers });
const json = (status, value) => reply(status, JSON.stringify(value), { "Content-Type": "application/json" });
const ok = value => json(200, { status: "success", ...value });
const fail = (status, message) => json(status, { status: "error", data: [message] });

/** One Nextcloud account: bookmark and folder IDs are independent; one bookmark per URL. */
class Bookmarks {
  nextFolder = 1;
  nextBookmark = 1;
  locked = false;
  folders = new Map([[ROOT, { id: ROOT, title: "", parent: null, children: [] }]]);
  bookmarks = new Map();

  addFolder(parent, title) {
    const id = String(this.nextFolder++);
    this.folders.set(id, { id, title, parent, children: [] });
    this.folders.get(parent).children.push({ type: "folder", id });
    return id;
  }

  /** Like the real app: an existing URL is updated and gains memberships. */
  addBookmark(url, title, parents) {
    let bookmark = [...this.bookmarks.values()].find(item => item.url === url);
    if (bookmark) bookmark.title = title;
    else {
      bookmark = { id: String(this.nextBookmark++), url, title };
      this.bookmarks.set(bookmark.id, bookmark);
    }
    for (const parent of parents) this.attach(parent, bookmark.id);
    return bookmark.id;
  }

  member = (folder, type, id) => this.folders.get(folder).children.some(item => item.type === type && item.id === id);
  attach(folder, id) {
    if (!this.member(folder, "bookmark", id)) this.folders.get(folder).children.push({ type: "bookmark", id });
  }
  detach(folder, type, id) {
    const entry = this.folders.get(folder);
    entry.children = entry.children.filter(item => item.type !== type || item.id !== id);
  }
  /** Simplification: a bookmark in no folder disappears (the real app moves it to its trash). */
  prune(id) {
    if (![...this.folders.keys()].some(folder => this.member(folder, "bookmark", id))) this.bookmarks.delete(id);
  }
  removeFolder(id) {
    const folder = this.folders.get(id);
    for (const child of [...folder.children]) {
      if (child.type === "folder") this.removeFolder(child.id);
      else { this.detach(id, "bookmark", child.id); this.prune(child.id); }
    }
    this.detach(folder.parent, "folder", id);
    this.folders.delete(id);
  }

  bookmarkJSON({ id, url, title }) {
    const folders = [...this.folders.keys()].filter(folder => this.member(folder, "bookmark", id)).map(Number);
    return { id: Number(id), url, target: url, title, description: "", tags: [], folders };
  }
  children(id, layers) {
    return this.folders.get(id).children.map(child => {
      if (child.type === "bookmark") return { type: "bookmark", ...this.bookmarkJSON(this.bookmarks.get(child.id)) };
      const folder = this.folders.get(child.id);
      return { type: "folder", id: Number(folder.id), title: folder.title, userId: USER, parent_folder: Number(id),
        ...(layers > 0 && { children: this.children(child.id, layers - 1) }) };
    });
  }
  folderTree(id) {
    return this.folders.get(id).children.filter(child => child.type === "folder").map(child => ({
      id: Number(child.id), title: this.folders.get(child.id).title, userId: USER,
      parent_folder: Number(id), children: this.folderTree(child.id),
    }));
  }
  /** Readable tree for assertions. */
  dump(id = ROOT) {
    return this.folders.get(id).children.map(child => {
      if (child.type === "folder") return { title: this.folders.get(child.id).title, children: this.dump(child.id) };
      const { title, url } = this.bookmarks.get(child.id);
      return { title, url };
    });
  }

  handle(method, path, query, body) {
    const data = body.length ? JSON.parse(body) : {};
    if (path === "lock") {
      if (method === "POST") {
        if (this.locked) return fail(423, "Resource is already locked");
        this.locked = true;
        return ok({});
      }
      if (method === "DELETE") { this.locked = false; return ok({}); }
    }
    if (path === "folder" && method === "GET") return ok({ data: this.folderTree(ROOT) });
    if (path === "folder" && method === "POST") {
      const parent = String(data.parent_folder ?? ROOT);
      if (!this.folders.has(parent)) return fail(400, "Parent folder does not exist");
      const id = this.addFolder(parent, data.title);
      return ok({ item: { id: Number(id), title: data.title, userId: USER, parent_folder: Number(parent) } });
    }
    if (path === "bookmark" && method === "GET") {
      const url = query.get("url");
      return ok({ data: [...this.bookmarks.values()].filter(item => url === null || item.url === url)
        .map(item => this.bookmarkJSON(item)) });
    }
    if (path === "bookmark" && method === "POST") {
      const parents = (data.folders ?? [ROOT]).map(String);
      if (!data.url || parents.some(id => !this.folders.has(id))) return fail(400, "Invalid bookmark");
      const id = this.addBookmark(data.url, data.title ?? data.url, parents);
      return ok({ item: this.bookmarkJSON(this.bookmarks.get(id)) });
    }
    let match = /^bookmark\/(\d+)$/.exec(path);
    if (match && method === "PUT") {
      const bookmark = this.bookmarks.get(match[1]);
      if (!bookmark) return fail(404, "Not found");
      if (data.title !== undefined) bookmark.title = data.title;
      return ok({ item: this.bookmarkJSON(bookmark) });
    }
    match = /^folder\/(-?\d+)(?:\/(children|hash|childorder|bookmarks)(?:\/(\d+))?)?$/.exec(path);
    if (!match) return fail(404, `Unemulated endpoint ${method} ${path}`);
    const [, id, part, child] = match;
    if (!this.folders.has(id)) return fail(404, "Folder not found");
    if (!part && method === "DELETE" && id !== ROOT) { this.removeFolder(id); return ok({}); }
    if (part === "children" && method === "GET") return ok({ data: this.children(id, Number(query.get("layers") ?? 0)) });
    if (part === "hash" && method === "GET") {
      const fields = query.getAll("fields[]");
      const visit = folder => [folder.title, folder.children.map(item => item.type === "folder"
        ? visit(this.folders.get(item.id))
        : (fields.length ? fields : ["title", "url"]).map(field => this.bookmarks.get(item.id)[field]))];
      return ok({ data: createHash("sha256").update(JSON.stringify(visit(this.folders.get(id)))).digest("hex") });
    }
    if (part === "bookmarks" && child) {
      if (!this.bookmarks.has(child)) return fail(404, "Bookmark not found");
      if (method === "POST") { this.attach(id, child); return ok({}); }
      if (method === "DELETE") { this.detach(id, "bookmark", child); this.prune(child); return ok({}); }
    }
    if (part === "childorder" && method === "PATCH") {
      const key = item => `${item.type}:${item.id}`;
      const wanted = data.data?.map(item => ({ type: item.type, id: String(item.id) })) ?? [];
      const folder = this.folders.get(id);
      if (JSON.stringify(wanted.map(key).sort()) !== JSON.stringify(folder.children.map(key).sort())) {
        return fail(400, "Children do not match");
      }
      folder.children = wanted;
      return ok({});
    }
    return fail(405, `Unemulated method ${method} ${path}`);
  }
}

export class Fixture {
  files = new Map(); // "/dav/name.json" -> { body: Buffer, etag }
  requests = [];     // { method, path, status, headers }
  nextcloud = new Bookmarks();
  /** Test hook. Return {status, body, headers} to override a response, or undefined. May be async
   * (to delay) and may mutate req.headers (for example delete req.headers["if-match"]). */
  intercept = undefined;
  /** Test hook to alter a finished response, e.g. to weaken ETags. */
  after = undefined;

  put(path, body) {
    const etag = `"${randomUUID()}"`;
    this.files.set(path, { body: Buffer.from(body), etag });
    return etag;
  }
  get = path => this.files.get(path)?.body.toString("utf8");
  delete = path => this.files.delete(path);
  count = (method, part = "") => this.requests.filter(item => item.method === method && item.path.includes(part)).length;
  reset() {
    this.files.clear();
    this.requests.length = 0;
    this.nextcloud = new Bookmarks();
    this.intercept = this.after = undefined;
  }

  dav(req, path, body) {
    const file = this.files.get(path);
    const match = req.headers["if-match"];
    const none = req.headers["if-none-match"];
    if (req.method === "GET") {
      if (!file) return reply(404, "");
      if (none === file.etag) return reply(304, "", { ETag: file.etag });
      return reply(200, file.body, { ETag: file.etag, "Content-Type": "application/octet-stream" });
    }
    if (req.method === "PUT") {
      if ((none === "*" && file) || (match !== undefined && (!file || (match !== "*" && match !== file.etag)))) {
        return reply(412, "");
      }
      return reply(file ? 204 : 201, "", { ETag: this.put(path, body) });
    }
    if (req.method === "DELETE") return reply(this.delete(path) ? 204 : 404, "");
    return reply(405, "");
  }

  control(req, url, body) {
    const path = url.searchParams.get("path");
    if (url.pathname === "/__control/state") {
      return json(200, { files: Object.fromEntries([...this.files].map(([key, file]) => [key, file.body.toString()])),
        nextcloud: this.nextcloud.dump(), locked: this.nextcloud.locked, requests: this.requests });
    }
    if (url.pathname === "/__control/file" && path) {
      if (req.method === "PUT") { this.put(path, body); return reply(204, ""); }
      if (req.method === "DELETE") return reply(this.delete(path) ? 204 : 404, "");
    }
    if (url.pathname === "/__control/reset" && req.method === "POST") { this.reset(); return reply(204, ""); }
    return reply(404, "");
  }

  async route(req, url, body) {
    if (url.pathname.startsWith("/__control/")) return this.control(req, url, body);
    if (url.pathname.startsWith("/page/")) {
      const title = decodeURIComponent(url.pathname.slice(6)).replace(/[<>&]/g, "");
      return reply(200, `<!doctype html><title>${title}</title><h1>${title}</h1>`, { "Content-Type": "text/html" });
    }
    const custom = await this.intercept?.(req, url, body);
    if (custom) return reply(custom.status, custom.body ?? "", custom.headers);
    const authorized = req.headers.authorization ===
      "Basic " + Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
    // /dav/ is anonymous, /dav-auth/ and the Nextcloud paths need the fixture credentials.
    if (url.pathname.startsWith("/dav/")) return this.dav(req, url.pathname, body);
    if (!authorized) return reply(401, "", { "WWW-Authenticate": 'Basic realm="fixture"' });
    if (url.pathname.startsWith("/dav-auth/")) return this.dav(req, url.pathname, body);
    if (url.pathname.startsWith(API)) {
      return this.nextcloud.handle(req.method, url.pathname.slice(API.length), url.searchParams, body.toString());
    }
    return reply(404, "");
  }
}

export async function startServer(port = 0) {
  const fixture = new Fixture();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, "http://127.0.0.1");
    const at = Date.now();
    let result;
    try {
      result = await fixture.route(req, url, Buffer.concat(chunks));
      result = await fixture.after?.(req, url, result) ?? result;
    } catch (error) {
      result = reply(500, String(error.stack));
    }
    if (!/^\/(__control|page)\//.test(url.pathname) && url.pathname !== "/favicon.ico") {
      const { authorization, ...headers } = req.headers;
      fixture.requests.push({ method: req.method, path: url.pathname + url.search, status: result.status, at,
        headers: { ...headers, ...(authorization && { authorization: "(present)" }) } });
    }
    res.writeHead(result.status, result.headers);
    res.end([204, 304].includes(result.status) ? undefined : result.body);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  fixture.origin = `http://127.0.0.1:${server.address().port}`;
  fixture.close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  return fixture;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startServer(Number(process.argv[2] ?? 0));
  fixture.nextcloud.addFolder(ROOT, "Quill");
  console.log(`${fixture.origin}  (user ${USER}, password ${PASSWORD}; control: /__control/state)`);
}
