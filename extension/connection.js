import { NextcloudBookmarks } from "./bookmarks.js";
import { canPush, fileUrl, validateProfile } from "./model.js";
import { WebDAV, rejectedWrite, request, strongETag } from "./storage.js";

const timeLimit = 60_000;

/** The form as a profile to test. Settings that the test does not use may still be incomplete. */
export function connectionProfile(input, saved) {
  const profile = validateProfile({ ...input, name: "Connection test", interval: 15, selectedTabs: [],
    folder: input?.folder || "none", remoteFolder: "1",
    tabMode: input?.backend === "nextcloud" && !input.tabUrl ? "off" : input?.tabMode }, saved);
  return { ...profile, remoteFolder: input.remoteFolder.trim(), tabMode: input.tabMode,
    // Before anything is chosen in step 2, the account itself can still be tested.
    usesBookmarks: Boolean(input.folder) || !fileUrl(profile) };
}

/**
 * Checks the backend without touching the sync file or any bookmark.
 * @returns {Promise<{name: string, state: "passed" | "failed" | "skipped", detail: string}[]>}
 */
export async function testConnection(profile, fetcher = fetch) {
  const results = [];
  const nextcloud = profile.backend === "nextcloud";
  const deadline = AbortSignal.timeout(timeLimit);
  let status;
  let etagHeader;
  let cleaning = false;
  async function tracked(url, init) {
    status = undefined;
    // Removing the temporary file and releasing the lock keep their own time limit.
    const signal = cleaning || init.method === "DELETE" ? init.signal : AbortSignal.any([init.signal, deadline]);
    const response = await fetcher(url, { ...init, signal });
    status = response.status;
    etagHeader = response.headers.get("ETag");
    return response;
  }
  function add(name, state, detail) {
    const result = { name, state, detail };
    results.push(result);
    return result;
  }
  const skip = (names, detail) => { for (const name of names) add(name, "skipped", detail); };
  // Chromium before 124 reports a timeout as an AbortError.
  const reason = error => ["TimeoutError", "AbortError"].includes(error.name) ? "The server did not answer in time." : error.message;

  /** Adds the server and sign-in results. Returns whether the later checks can run. */
  function answered(url, error, prefix, later) {
    if (!status || (status >= 300 && status < 400)) {
      add(`${prefix}Server`, "failed", reason(error));
      skip([`${prefix}Sign-in`, ...later], "Needs an answer from the server.");
      return false;
    }
    const { host, protocol } = new URL(url);
    add(`${prefix}Server`, "passed", `Reached ${host}${protocol === "https:" ? " over HTTPS" : ""}.`);
    if (status === 401 || status === 403) {
      add(`${prefix}Sign-in`, "failed", status === 403 ? "The server denied access to this address (HTTP 403)."
        : profile.username ? "The server refused the username or password (HTTP 401)."
          : "The server requires a username and app password (HTTP 401).");
      skip(later, "Needs a successful sign-in.");
      return false;
    }
    if (error && (nextcloud && !prefix || status >= 400)) {
      add(`${prefix}Sign-in`, "skipped", "The server’s answer does not show whether it accepted the credentials.");
    } else {
      add(`${prefix}Sign-in`, "passed", profile.username ? "The server accepted the credentials." : "No credentials were needed.");
    }
    return true;
  }

  async function testFile() {
    const prefix = nextcloud ? "Tab file · " : "";
    const fileName = nextcloud ? "Tab file" : "Sync file";
    const writes = ["Write access", "ETag", "Conditional writes"].map(name => prefix + name);
    const url = fileUrl(profile);
    let file;
    let error;
    try {
      file = await new WebDAV(profile, url, tracked).read();
    } catch (caught) {
      error = caught;
    }
    const before = { status, etag: etagHeader };
    if (!answered(url, error, prefix, [fileName, ...writes])) return;
    const receives = !canPush(profile.direction);
    const { bookmarks, devices } = file?.document ?? {};
    const state = error ? add(fileName, "failed", reason(error))
      : file.etag === null ? receives
        ? add(fileName, "failed", "The WebDAV sync file is missing. Restore it or check the file URL.")
        : add(fileName, "passed", "There is no file yet. Quill will create it on the first sync.")
        : bookmarks === null && receives && !nextcloud && profile.usesBookmarks
          ? add(fileName, "failed", "The WebDAV file has no bookmark data. Sync from a sending device first.")
        : bookmarks === null && !devices.length ? add(fileName, "passed", receives
          ? "The file is empty until a sending device syncs to it." : "The file is empty. Quill will fill it on the first sync.")
          : add(fileName, "passed", profile.passphrase ? "Found an encrypted Quill file, and the passphrase opens it."
            : "Found a Quill file without encryption.");
    if (receives) skip(writes, "A receive-only profile does not write to the file.");
    else if (before.status !== 404 && !(before.status >= 200 && before.status < 300)) skip(writes, "Needs a readable sync file.");
    else await testWrites(url, writes, `${prefix}Cleanup`, file, state, before);
  }

  // Works on a temporary file next to the sync file, which is only ever read. A server can map both addresses to one
  // file, so only the first write happens before they are known to be separate, and only verified content is deleted.
  async function testWrites(url, names, cleanup, file, fileResult, before) {
    const [access, tag, conditional] = names;
    const probeUrl = `${url}.quill-probe-${crypto.randomUUID()}`;
    const name = probeUrl.slice(probeUrl.lastIndexOf("/") + 1);
    // An empty Quill file that no other test or device can have written.
    const probeBody = JSON.stringify({ format: "quill", version: 1, bookmarks: null, devices: [], probe: crypto.randomUUID() });
    const send = request(profile, tracked);
    const put = headers => send(probeUrl, {
      method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: probeBody,
    });
    /** Reads an address only as far as needed to tell whether it holds this test's content. */
    async function peek(address) {
      const response = await send(address);
      const result = { status: response.status, ok: response.ok, etag: response.headers.get("ETag"), own: false };
      if (!response.ok || !response.body) return result;
      const reader = response.body.getReader();
      const utf8 = new TextDecoder();
      let text = "";
      while (text.length <= probeBody.length) {
        const { value, done } = await reader.read();
        if (done) return { ...result, own: text === probeBody };
        text += utf8.decode(value, { stream: true });
      }
      await reader.cancel();
      return result;
    }
    let stored = false;
    let accepted = false;
    let writable = false;
    let etag = file?.etag ?? undefined;
    let outcome;
    const problems = [];
    try {
      const vacant = await peek(probeUrl);
      if (vacant.status !== 404) {
        add(access, "failed", vacant.ok
          ? "The server already returns a file at a new, random address next to the sync file, so the test wrote nothing. Check the file URL."
          : `The server answered HTTP ${vacant.status} instead of 404 for a file that does not exist, so the test wrote nothing.`);
        return;
      }
      stored = true;
      const created = await put({ "If-None-Match": "*" });
      stored = !rejectedWrite(created.status);
      if (!created.ok) {
        const missing = [404, 409].includes(created.status);
        add(access, "failed", missing ? `The folder for this file does not exist (HTTP ${created.status}). Create it on the server first.`
          : `The server refused a temporary file next to the sync file (HTTP ${created.status}).`);
        if (missing && file?.etag === null) {
          Object.assign(fileResult, { state: "skipped", detail: "There is no file yet, and no folder to hold it." });
        }
        return;
      }
      accepted = true;
      const current = await peek(url);
      const problem = current.own ? "The server stored the temporary file at the sync file’s own address. The test stopped without another write."
        : current.status !== before.status || current.etag !== before.etag
          ? "The sync file changed during the test, perhaps because another device synced. The test stopped. Run it again."
          : (await peek(probeUrl)).own ? "" : "The server accepted a temporary file next to the sync file but does not return its content.";
      if (problem) {
        add(access, "failed", problem);
        outcome = ["skipped", "The test stopped before this check."];
        return;
      }
      writable = true;
      add(access, "passed", "Created a temporary file next to the sync file.");
      let ignored = false;
      function refused(response, header, effect) {
        if (response.status === 412) return;
        if (response.ok) ignored = true;
        problems.push(response.ok ? `The server ignored ${header} and ${effect}.`
          : `The server answered HTTP ${response.status} instead of 412 to a write that ${header} should stop.`);
      }
      refused(await put({ "If-None-Match": "*" }), "If-None-Match", "overwrote an existing file");
      refused(await put({ "If-Match": `"${crypto.randomUUID()}"` }), "If-Match", "accepted an outdated write");
      const probe = await new WebDAV({ ...profile, passphrase: "" }, probeUrl, tracked).read();
      etag ??= probe.etag;
      const usable = strongETag(probe.etag);
      if (usable) {
        const updated = await put({ "If-Match": probe.etag });
        if (!updated.ok) problems.push(`The server refused an update with the correct If-Match (HTTP ${updated.status}).`);
      }
      if (ignored) problems.push("Devices that sync at the same time could overwrite each other’s changes.");
      outcome = problems.length ? ["failed", problems.join(" ")]
        : usable ? ["passed", "The server honours conditional writes."]
          : ["skipped", "Refuses outdated writes, but an update could not be tested without a strong ETag."];
    } catch (error) {
      if (writable) outcome = ["failed", [...problems, "The test did not finish.", reason(error)].join(" ")];
      else add(access, "failed", reason(error));
    } finally {
      if (etag === undefined) skip([tag], "Needs a file to check.");
      else if (strongETag(etag)) add(tag, "passed", "The server sends strong ETags.");
      else add(tag, "failed", "WebDAV requires a strong ETag for safe updates. Check whether proxy compression weakens or strips ETags.");
      if (outcome) add(conditional, outcome[0], outcome[1]);
      else skip([conditional], "Needs write access.");
      if (stored) await clean();
    }

    async function clean() {
      cleaning = true;
      try {
        const current = await peek(url);
        const probe = await peek(probeUrl);
        if (current.own) {
          add(cleanup, "failed", "The temporary file is at the sync file’s own address, so nothing was deleted. If that file held data, restore it from a backup.");
        } else if (probe.status === 404 && !accepted) {
          add(cleanup, "passed", "No temporary file was found on the server.");
        } else if (probe.ok && !probe.own) {
          add(cleanup, "failed", `The server returned something else at the temporary address, so nothing was deleted. A temporary file may remain: ${name}`);
        } else if (!probe.own || !(current.ok || current.status === 404)) {
          add(cleanup, "failed", `The temporary file could not be verified, so nothing was deleted. It may still be on the server: ${name}`);
        } else {
          const removed = await send(probeUrl, { method: "DELETE", headers: strongETag(probe.etag) ? { "If-Match": probe.etag } : {} });
          if (removed.ok || removed.status === 404) add(cleanup, "passed", "The temporary file is removed.");
          else add(cleanup, "failed", `The server did not delete the temporary file (HTTP ${removed.status}). Sync does not need this, but delete the file yourself: ${name}`);
        }
      } catch (error) {
        add(cleanup, "failed", `The temporary file may still be on the server. ${reason(error)} Look for ${name}`);
      } finally {
        cleaning = false;
      }
    }
  }

  /** Returns whether the server refused the credentials. */
  async function testBookmarks() {
    const later = ["Bookmarks app", "Bookmark folder", "Sync lock"];
    const cloud = new NextcloudBookmarks(profile, tracked);
    let folders;
    let error;
    try {
      folders = await cloud.folders();
    } catch (caught) {
      error = caught;
    }
    if (!answered(profile.url, error, "", later)) return status === 401;
    if (error) {
      add(later[0], "failed", status === 404
        ? "Nextcloud Bookmarks did not answer (HTTP 404). The app is missing or the address is wrong." : reason(error));
      skip(later.slice(1), "Needs the Bookmarks app.");
      return false;
    }
    add(later[0], "passed", "Nextcloud Bookmarks answered.");
    const id = profile.remoteFolder;
    const path = folders.get(id);
    if (!id) add(later[1], "skipped", "No folder ID is entered yet.");
    else if (path) add(later[1], "passed", `Found “${path.map(node => node.title).join(" / ").slice(0, 512)}”.`);
    else add(later[1], "failed", `There is no folder with the ID ${id.slice(0, 40)}.`);
    let held = false;
    try {
      await cloud.locked(async () => { held = true; });
      add(later[2], "passed", "The account lock was taken and released.");
    } catch (caught) {
      add(later[2], "failed", held ? `The account lock was taken but not released. ${reason(caught)}`
        : status === 423 ? "Another sync holds the lock (HTTP 423). Try again when it finishes."
          : status === 404 || status === 405 ? `The app has no sync lock (HTTP ${status}). Quill needs Nextcloud Bookmarks 10 or later.`
            : reason(caught));
    }
    return false;
  }

  if (!nextcloud) await testFile();
  else {
    let refused = false;
    if (profile.usesBookmarks) refused = await testBookmarks();
    else skip(["Nextcloud Bookmarks"], "This profile does not sync bookmarks.");
    if (refused && profile.tabMode !== "off") skip(["Tab file"], "Needs a successful sign-in.");
    else if (fileUrl(profile)) await testFile();
    else if (profile.tabMode !== "off") skip(["Tab file"], "Enter the tab file URL to test it.");
  }
  return results;
}
