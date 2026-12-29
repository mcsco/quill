import { validSnapshot, validTree } from "./model.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const iterations = 600_000;
const legacyData = encoder.encode("Quill sync file v1");
const fileLimit = 16 * 1024 * 1024;
export const strongETag = etag => /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag);
function webDAVValidator(headers) {
  const etag = headers.get("ETag") ?? "";
  const nextcloud = headers.get("OC-ETag");
  // A compression proxy can weaken the standard header while preserving
  // Nextcloud's original validator for the very same representation.
  return nextcloud && strongETag(nextcloud) && etag === `W/${nextcloud}` ? nextcloud : etag;
}

const associatedData = (url, revision) => encoder.encode(JSON.stringify(["Quill", 2, url, iterations, revision]));

function toBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function fromBase64(value) {
  if (typeof value !== "string") throw new Error("Invalid encrypted file.");
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function encryptionKey(passphrase, salt) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase),
    "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function encodeFile(document, passphrase, url, revision) {
  if (!passphrase) return JSON.stringify(document);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: associatedData(url, revision) },
    await encryptionKey(passphrase, salt), encoder.encode(JSON.stringify(document)));
  return JSON.stringify({
    format: "quill-aes-gcm", version: 2, iterations, revision,
    salt: toBase64(salt), iv: toBase64(iv), data: toBase64(new Uint8Array(ciphertext)),
  });
}

function parseJSON(body, service) {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${service} returned an empty or invalid JSON response. Check the configured URL.`);
  }
}

async function decode(body, passphrase, url) {
  let document = parseJSON(body, "WebDAV");
  let revision = 0;
  if (document?.format === "quill-aes-gcm") {
    if (!passphrase) throw new Error("This sync file requires its encryption passphrase.");
    const legacy = document.version === 1;
    if (!legacy && (document.version !== 2 || document.iterations !== iterations ||
        !Number.isSafeInteger(document.revision) || document.revision < 1)) {
      throw new Error("The WebDAV encryption format is incompatible.");
    }
    revision = legacy ? 0 : document.revision;
    try {
      const salt = fromBase64(document.salt);
      const iv = fromBase64(document.iv);
      if (salt.length !== 16 || iv.length !== 12) throw new Error();
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: legacy ? legacyData : associatedData(url, revision) },
        await encryptionKey(passphrase, salt), fromBase64(document.data));
      document = JSON.parse(decoder.decode(plaintext));
    } catch {
      throw new Error("Could not decrypt the sync file. Check the passphrase, file URL, and file integrity.");
    }
  } else if (passphrase) {
    throw new Error("The remote file is unencrypted. Use its original settings or a new file URL.");
  }
  checkDocument(document);
  return { document, revision };
}

const emptyDocument = () => ({ format: "quill", version: 1, bookmarks: null, devices: [] });

function checkDocument(document) {
  if (document?.format !== "quill" || document.version !== 1 ||
      !(document.bookmarks === null || validTree(document.bookmarks)) ||
      !Array.isArray(document.devices) || document.devices.length > 100 ||
      !document.devices.every(validSnapshot) ||
      document.devices.reduce((count, device) => count + device.tabs.length, 0) > 5000 ||
      new Set(document.devices.map(device => device.id)).size !== document.devices.length) {
    throw new Error("The WebDAV sync file is incompatible or exceeds Quill’s item limits.");
  }
}

export async function decodeFile(body, passphrase, url) {
  return (await decode(body, passphrase, url)).document;
}

export function request(profile, fetcher = fetch) {
  const authorization = profile.username ? "Basic " + toBase64(encoder.encode(`${profile.username}:${profile.password}`)) : null;
  /**
   * @param {string} url
   * @param {{method?: string, headers?: Record<string, string>, body?: BodyInit}} [options]
   */
  return async (url, { method = "GET", headers = {}, body } = {}) => {
    let response;
    try {
      response = await fetcher(url, {
        method,
        headers: { Accept: "application/json", ...(authorization && { Authorization: authorization }), ...headers },
        body,
        cache: "no-store",
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (error instanceof TypeError) throw new Error("Could not reach the backend. Check the URL, network, and TLS certificate.");
      throw error;
    }
    if (response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400 && response.status !== 304)) {
      throw new Error("The backend redirected the request. Configure its final URL in Quill.");
    }
    return response;
  };
}

export const rejectedWrite = status => [400, 401, 403, 404, 405, 409, 412, 413, 415, 423].includes(status);

export function checkResponse(response, service, details = {}) {
  if (response.ok) return;
  if (response.status === 401 || response.status === 403) {
    throw new Error(`${service} denied access. Check the credentials and permissions.`);
  }
  if (response.status === 423) throw new Error(`${service} is locked by another operation. Try again shortly.`);
  throw Object.assign(new Error(`${service} returned HTTP ${response.status}.`), details);
}

async function readBody(response, service) {
  if (!response.body) return { body: "", size: 0 };
  let size = 0;
  let body = "";
  const reader = response.body.getReader();
  const utf8 = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) return { body: body + utf8.decode(), size };
    size += value.byteLength;
    if (size > fileLimit) {
      await reader.cancel();
      throw new Error(`${service} response exceeds 16 MiB.`);
    }
    body += utf8.decode(value, { stream: true });
  }
}

export async function readJSON(response, service) {
  return parseJSON((await readBody(response, service)).body, service);
}

export class WebDAV {
  constructor(profile, url, fetcher, cache) {
    this.url = url;
    this.passphrase = profile.passphrase;
    this.request = request(profile, fetcher);
    this.cache = cache;
  }

  async read() {
    const cached = this.cache?.file;
    const response = await this.request(this.url, {
      headers: cached && strongETag(cached.etag) ? { "If-None-Match": cached.etag } : {},
    });
    if (response.status === 304 && cached) return cached;
    if (response.status === 404) {
      if (this.cache) delete this.cache.file;
      return { etag: null, revision: 0, document: emptyDocument() };
    }
    checkResponse(response, "WebDAV");
    const { body, size } = await readBody(response, "WebDAV");
    // A file created in advance has no content yet, but its ETag still guards the first write.
    const content = response.status === 200 && size === 0 ? { document: emptyDocument(), revision: 0 }
      : await decode(body, this.passphrase, this.url);
    const file = { ...content, etag: webDAVValidator(response.headers) };
    if (this.cache) this.cache.file = file;
    return file;
  }

  // Makes the body of a write, or throws what would stop it, without contacting the server.
  async prepare(document, { etag, revision }) {
    if (etag !== null && !strongETag(etag)) {
      throw new Error("WebDAV requires a strong ETag for safe updates. Check whether proxy compression weakens or strips ETags.");
    }
    checkDocument(document);
    const nextRevision = this.passphrase ? revision + 1 : 0;
    if (!Number.isSafeInteger(nextRevision)) throw new Error("The encrypted file reached its revision limit.");
    const body = encoder.encode(await encodeFile(document, this.passphrase, this.url, nextRevision));
    if (body.byteLength > fileLimit) throw new Error("The WebDAV sync file exceeds 16 MiB.");
    return { body, nextRevision };
  }

  /** @param {{beforeSend?: () => Promise<void>, rejected?: () => Promise<void>}} [hooks] */
  async write(document, file, hooks = {}) {
    const { beforeSend, rejected } = hooks;
    const { etag } = file;
    const { body, nextRevision } = await this.prepare(document, file);
    await beforeSend?.();
    if (this.cache) delete this.cache.file;
    const response = await this.request(this.url, {
      method: "PUT",
      headers: {
        "Content-Type": this.passphrase ? "application/octet-stream" : "application/json",
        ...(etag === null ? { "If-None-Match": "*" } : { "If-Match": etag }),
      },
      body,
    });
    if (rejectedWrite(response.status)) await rejected?.();
    if (response.status === 412 || response.status === 423) return null;
    if (response.status === 409) throw new Error("WebDAV rejected the file path (HTTP 409). Check that its parent folder exists.");
    checkResponse(response, "WebDAV");
    const writtenETag = response.headers.get("ETag");
    if (this.cache && writtenETag && strongETag(writtenETag) && response.status !== 202) {
      this.cache.file = { document, revision: nextRevision, etag: writtenETag };
    }
    return { revision: nextRevision };
  }
}
