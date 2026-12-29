import assert from "node:assert/strict";
import test from "node:test";
import { connectionProfile, testConnection } from "../extension/connection.js";

const document = (bookmarks, devices = []) => JSON.stringify({ format: "quill", version: 1, bookmarks, devices });
const quillFile = document([{ title: "Kept", url: "https://kept.example/" }]);
const tabs = [{ id: "other", name: "Other", updated: Date.now(), tabs: [] }];
const isProbe = path => path.includes(".quill-probe-");

const profile = changes => connectionProfile({
  name: "", backend: "webdav", url: "https://dav.test/a.json", username: "", password: "", direction: "both", folder: "folder",
  remoteFolder: "", tabMode: "off", selectedTabs: [], tabUrl: "", passphrase: "", ...changes,
});

/**
 * `path` maps a request to the stored resource, `ignore` drops conditional headers, and `respond` can answer first.
 * `store` performs the request, so that `respond` can also lose the answer to a write that succeeded.
 */
function server({ file, path = pathname => pathname, ignore = false, respond = (_request, store) => store() } = {}) {
  const stored = new Map(file === undefined ? [] : [["/a.json", { body: file, etag: '"seed"' }]]);
  const requests = [];
  let version = 0;
  async function fetcher(address, { method, headers, body }) {
    const { pathname } = new URL(address);
    const request = { method, pathname, headers, body };
    requests.push(request);
    return respond(request, () => {
      const key = path(pathname, method);
      const current = stored.get(key);
      const refused = !ignore && ((headers["If-None-Match"] && current) ||
        (headers["If-Match"] && headers["If-Match"] !== current?.etag));
      if (refused) return new Response(null, { status: 412 });
      if (method === "PUT") {
        stored.set(key, { body, etag: `"v${++version}"` });
        return new Response(null, { status: 201 });
      }
      if (!current) return new Response(null, { status: 404 });
      if (method === "DELETE") {
        stored.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response(current.body, { headers: { ETag: current.etag } });
    }, requests);
  }
  return { stored, requests, count: method => requests.filter(item => item.method === method).length,
    async test(changes) {
      const results = await testConnection(profile(changes), fetcher);
      return Object.fromEntries(results.map(({ name, state, detail }) => [name, [state, detail]]));
    } };
}
const toOneFile = () => "/a.json";

test("a server with one document at both addresses keeps it", async () => {
  const dav = server({ file: quillFile, path: toOneFile });
  const results = await dav.test();
  assert.equal(dav.count("DELETE"), 0);
  assert.equal(dav.stored.get("/a.json")?.body, quillFile);
  // The address is new and random, so an answer there already shows the problem.
  assert.equal(dav.count("PUT"), 0);
  assert.equal(results["Write access"][0], "failed");
  assert.match(results["Write access"][1], /already returns a file at a new, random address/);
  assert.equal(results.Cleanup, undefined);
});

test("a rejected creation is never followed by a deletion", async () => {
  for (const code of [403, 409, 412]) {
    const dav = server({ file: quillFile, path: toOneFile, respond: ({ method, pathname }, store) =>
      method === "PUT" ? new Response(null, { status: code })
        : method === "GET" && isProbe(pathname) ? new Response(null, { status: 404 }) : store() });
    const results = await dav.test();
    assert.equal(dav.count("DELETE"), 0, `HTTP ${code}`);
    assert.equal(dav.stored.get("/a.json")?.body, quillFile);
    assert.equal(results["Write access"][0], "failed");
    assert.equal(results.Cleanup, undefined);
  }
});

test("a server that stores the temporary file at the sync file's address gets one write and no deletion", async () => {
  for (const options of [
    { path: toOneFile },
    { path: toOneFile, ignore: true },
    // Reads tell the addresses apart, but writes do not.
    { file: quillFile, ignore: true, path: (pathname, method) => method === "GET" ? pathname : "/a.json" },
  ]) {
    const dav = server(options);
    const results = await dav.test();
    assert.equal(dav.count("PUT"), 1);
    assert.equal(dav.count("DELETE"), 0);
    assert.equal(results["Write access"][0], "failed");
    assert.match(results["Write access"][1], /stored the temporary file at the sync file’s own address/);
    assert.equal(results["Conditional writes"][0], "skipped");
    assert.equal(results.Cleanup[0], "failed");
    assert.match(results.Cleanup[1], /nothing was deleted/);
  }
});

const lost = () => { throw new DOMException("late", "TimeoutError"); };

test("after a lost answer, something else at the temporary address is not deleted", async () => {
  const dav = server({ file: quillFile, respond({ method, pathname }, store, requests) {
    if (method === "PUT") lost();
    const written = requests.some(item => item.method === "PUT");
    return method === "GET" && isProbe(pathname) && written ? new Response(document(null), { headers: { ETag: '"other"' } }) : store();
  } });
  const results = await dav.test();
  assert.equal(dav.count("DELETE"), 0);
  assert.equal(results["Write access"][1], "The server did not answer in time.");
  assert.equal(results.Cleanup[0], "failed");
  assert.match(results.Cleanup[1], /returned something else at the temporary address.*a\.json\.quill-probe-/);
});

test("after a lost answer, a stored temporary file is verified and removed", async () => {
  const dav = server({ file: quillFile, respond({ method }, store) {
    const response = store();
    return method === "PUT" ? lost() : response;
  } });
  const results = await dav.test();
  const removal = dav.requests.at(-1);
  assert.equal(removal.method, "DELETE");
  assert.equal(removal.headers["If-Match"], '"v1"');
  assert(dav.requests.slice(0, -1).some((item, index) =>
    index > dav.requests.findIndex(({ method }) => method === "PUT") && item.method === "GET" && item.pathname === removal.pathname));
  assert.deepEqual([...dav.stored.keys()], ["/a.json"]);
  assert.deepEqual(results.Cleanup, ["passed", "The temporary file is removed."]);
});

test("after a lost answer, a temporary file at the sync file's address is not deleted", async () => {
  const dav = server({ path: toOneFile, respond({ method }, store) {
    const response = store();
    return method === "PUT" ? lost() : response;
  } });
  const results = await dav.test();
  assert.equal(dav.count("DELETE"), 0);
  assert.match(results.Cleanup[1], /sync file’s own address/);
});

test("without an answer to the verification, the temporary file is left and named", async () => {
  const dav = server({ file: quillFile, respond({ method, pathname }, store, requests) {
    if (method === "PUT") { store(); lost(); }
    if (isProbe(pathname) && requests.some(item => item.method === "PUT")) throw new TypeError("offline");
    return store();
  } });
  const results = await dav.test();
  assert.equal(dav.count("DELETE"), 0);
  assert.equal(results.Cleanup[0], "failed");
  assert.match(results.Cleanup[1], /may still be on the server.*Look for a\.json\.quill-probe-/);
});

test("a sync file that changes during the test stops it, and the temporary file is removed", async () => {
  const dav = server({ file: quillFile, respond({ method }, store) {
    const response = store();
    if (method === "PUT") dav.stored.set("/a.json", { body: document([]), etag: '"other device"' });
    return response;
  } });
  const results = await dav.test();
  assert.equal(dav.count("PUT"), 1);
  assert.match(results["Write access"][1], /changed during the test/);
  assert.deepEqual([...dav.stored.keys()], ["/a.json"]);
  assert.equal(results.Cleanup[0], "passed");
});

test("nothing is written while the sync file cannot be read", async () => {
  const dav = server({ respond: () => new Response(null, { status: 500 }) });
  const results = await dav.test();
  assert.deepEqual(dav.requests.map(item => item.method), ["GET"]);
  assert.equal(results["Write access"][0], "skipped");
});

test("a compliant server passes and only ever reads the sync file", async () => {
  for (const file of [quillFile, undefined]) {
    const dav = server({ file });
    const results = await dav.test();
    assert(Object.values(results).every(([state]) => state === "passed"), JSON.stringify(results));
    assert.equal(Object.keys(results).length, 7);
    assert.equal(dav.stored.get("/a.json")?.body, file);
    assert.equal(dav.stored.size, file ? 1 : 0);
    const own = dav.requests.filter(item => item.pathname === "/a.json");
    assert(own.length && own.every(item => item.method === "GET"));
    assert(dav.requests.every(item => item.pathname === "/a.json" || isProbe(item.pathname)));
    const bodies = dav.requests.filter(item => item.method === "PUT").map(item => item.body);
    await dav.test();
    assert.notEqual(dav.requests.findLast(item => item.method === "PUT").body, bodies[0], "each run has its own content");
  }
});

const missing = "The WebDAV sync file is missing. Restore it or check the file URL.";
const noBookmarks = "The WebDAV file has no bookmark data. Sync from a sending device first.";

test("a receive-only bookmark profile needs the file and its bookmark data", async () => {
  for (const [file, message] of [["", noBookmarks], [document(null), noBookmarks], [document(null, tabs), noBookmarks], [undefined, missing]]) {
    const dav = server({ file });
    for (const tabMode of ["off", "all"]) {
      assert.deepEqual((await dav.test({ direction: "pull", tabMode }))["Sync file"], ["failed", message]);
    }
    assert(dav.requests.every(item => item.method === "GET"));
    for (const direction of ["both", "push"]) {
      assert.equal((await server({ file }).test({ direction }))["Sync file"][0], "passed");
    }
  }
  assert.equal((await server({ file: document([]) }).test({ direction: "pull" }))["Sync file"][0], "passed");
});

test("a receive-only tab profile needs the file, but no bookmark data", async () => {
  const changes = { direction: "pull", folder: "", tabMode: "all" };
  for (const file of ["", document(null)]) {
    const [state, detail] = (await server({ file }).test(changes))["Sync file"];
    assert.equal(state, "passed");
    assert.doesNotMatch(detail, /Quill will fill/);
  }
  assert.equal((await server({ file: document(null, tabs) }).test(changes))["Sync file"][0], "passed");
  assert.deepEqual((await server().test(changes))["Sync file"], ["failed", missing]);
});

test("a receive-only Nextcloud profile does not need bookmark data in its tab file", async () => {
  const dav = server({ file: document(null), respond: ({ method, pathname }, store) => pathname.includes("/rest/v2/")
    ? Response.json({ status: "success", data: method === "GET" ? [{ id: 10, title: "Quill", children: [] }] : [] }) : store() });
  const results = await dav.test({ backend: "nextcloud", url: "https://dav.test", username: "me", password: "app password",
    remoteFolder: "10", direction: "pull", tabMode: "all", tabUrl: "https://dav.test/a.json" });
  assert.equal(results["Tab file"][0], "passed");
  assert.doesNotMatch(results["Tab file"][1], /Quill will fill/);
});
