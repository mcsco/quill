import { endpoint, fileUrl, originPattern, canPull, profileOrigins, validateProfile } from "./model.js";

import { currentTabs } from "./sync.js";
import { connectionProfile } from "./connection.js";
import { setupHelp } from "./help.js";
import { action, api, byId, element, refusedText, renderTabs, send, showStatus, statusText, tabLimitText } from "./ui.js";

const form = /** @type {HTMLFormElement} */ (byId("profile-form"));
/** @typedef {"name" | "url" | "username" | "password" | "remoteFolder" | "tabUrl" | "interval" |
 * "passphrase" | "paused" | "clearPassword" | "clearPassphrase"} InputName */
/** @typedef {"backend" | "folder" | "tabMode" | "direction"} SelectName */
const fields = /** @type {HTMLFormControlsCollection & Record<InputName, HTMLInputElement> &
 * Record<SelectName, HTMLSelectElement>} */ (form.elements);
const status = byId("status");
let records = [];
let active = "";
let pending = false;
let availableTabs = [];
let selected = new Set();
let dirty = false;
let actionVersion = 0;
const folderField = /** @type {HTMLSelectElement} */ (byId("folders"));
const syncButton = /** @type {HTMLButtonElement} */ (byId("sync"));
const approveButton = /** @type {HTMLButtonElement} */ (byId("approve"));
const addButton = /** @type {HTMLButtonElement} */ (byId("add"));
const tabsButton = /** @type {HTMLButtonElement} */ (byId("show-tabs"));
const deviceField = /** @type {HTMLInputElement} */ (byId("device"));
const remotePicker = /** @type {HTMLSelectElement} */ (byId("remote-folders"));
const backupPicker = /** @type {HTMLSelectElement} */ (byId("backup-date"));
const removeDialog = /** @type {HTMLDialogElement} */ (byId("remove-dialog"));
const previewButton = /** @type {HTMLButtonElement} */ (byId("preview"));
const restoreButton = /** @type {HTMLButtonElement} */ (byId("restore"));
const restoreDialog = /** @type {HTMLDialogElement} */ (byId("restore-dialog"));

function toggleOptions() {
  const nextcloud = fields.backend.value === "nextcloud";
  const tabs = fields.tabMode.value !== "off";
  const publishes = fields.direction.value !== "pull";
  byId("url-label").textContent = nextcloud ? "Nextcloud server URL" : "WebDAV file URL";
  byId("url-hint").textContent = nextcloud ? "Use the base URL for your Nextcloud installation."
    : "Use a full file URL. Quill creates the file in an existing folder.";
  fields.url.placeholder = nextcloud ? "https://cloud.example.com/nextcloud"
    : "https://cloud.example.com/path/quill.json";
  const remoteFolder = nextcloud && Boolean(fields.folder.value);
  byId("nextcloud-folder").hidden = !remoteFolder;
  fields.remoteFolder.required = remoteFolder;
  fields.remoteFolder.disabled = !remoteFolder;
  byId("nextcloud-tabs").hidden = !(nextcloud && tabs);
  fields.tabUrl.required = nextcloud && tabs;
  fields.tabUrl.disabled = !(nextcloud && tabs);
  byId("tab-picker").hidden = !(publishes && fields.tabMode.value === "selected");
  byId("encryption").hidden = nextcloud && !tabs;
  fields.passphrase.disabled = nextcloud && !tabs;
  const profile = records.find(entry => entry.profile.id === active)?.profile;
  let sameAccount = false;
  let sameFile = false;
  if (profile?.backend === fields.backend.value) {
    try {
      const url = endpoint(fields.url.value);
      sameAccount = profile.username === fields.username.value.trim() &&
        (nextcloud ? profile.url === url.href.replace(/\/+$/, "") : new URL(profile.url).origin === url.origin);
      const effectiveFile = nextcloud ? fields.tabUrl.value : fields.url.value;
      sameFile = fileUrl(profile) === endpoint(effectiveFile).href;
    } catch {
      // An incomplete URL does not reuse a secret from another account or file.
    }
  }
  byId("password-saved").hidden = !(sameAccount && profile?.hasPassword);
  byId("clear-password").hidden = !(sameAccount && profile?.hasPassword);
  byId("clear-passphrase").hidden = !(sameFile && profile?.hasPassphrase) || (nextcloud && !tabs);
  if (byId("clear-password").hidden) fields.clearPassword.checked = false;
  if (byId("clear-passphrase").hidden) fields.clearPassphrase.checked = false;
  fields.password.placeholder = sameAccount && profile?.hasPassword ? "Leave blank to keep it" : "";
  fields.passphrase.placeholder = sameFile && profile?.hasPassphrase ? "Leave blank to keep it" : "";
  byId("encryption-hint").textContent = nextcloud
    ? "Encrypts the tab file. Bookmarks stay readable in the Nextcloud Bookmarks app."
    : "Use the same passphrase on every device. Set it before the first sync to a new file.";
  byId("direction-hint").textContent = {
    both: "The first sync combines both bookmark folders. Later syncs also apply deletions.",
    push: "The browser folder replaces the synced server bookmarks. This device only publishes tabs.",
    pull: "The server replaces the synced browser bookmarks. This device only receives tabs.",
  }[fields.direction.value];
}

function renderChoices() {
  const list = byId("tab-choices");
  list.replaceChildren();
  const choices = new Map(availableTabs.map(tab => [tab.url, tab.title]));
  for (const url of selected) if (!choices.has(url)) choices.set(url, url);
  for (const [url, title] of choices) {
    const label = element("label", "", "check choice");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selected.has(url);
    checkbox.disabled = pending;
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selected.add(url);
      else selected.delete(url);
      markDirty();
    });
    const text = element("span", title);
    text.title = url;
    label.append(checkbox, text);
    list.append(label);
  }
  if (!choices.size) list.append(element("p", "Open a web tab and refresh this list.", "hint"));
}

function renderNavigation() {
  const list = byId("profiles");
  list.replaceChildren();
  for (const { profile } of records) {
    const button = action(profile.name, () => {
      // Only the open profile is kept current, so read the status of the one being opened.
      if (selectProfile(profile.id)) refreshStatus();
    }, "tab");
    if (profile.id === active) button.setAttribute("aria-current", "page");
    button.title = profile.backend === "webdav" ? "WebDAV" : "Nextcloud Bookmarks";
    list.append(button);
  }
  if (active) addButton.removeAttribute("aria-current");
  else addButton.setAttribute("aria-current", "page");
}

const count = (number, one, many) => `${number.toLocaleString()} ${number === 1 ? one : many}`;

function renderSummary(record) {
  const pill = byId("status-pill");
  pill.hidden = !record;
  if (!record) return showStatus(byId("status-detail"), "");
  const { profile, status: info } = record;
  const [state, label] = info.syncing ? ["busy", "Syncing…"]
    : info.error || info.review ? ["attention", "Needs attention"]
      : profile.paused ? ["idle", "Paused"]
        : info.syncedAt ? ["ok", "Up to date"] : ["idle", "Not synced yet"];
  pill.dataset.state = state;
  pill.textContent = label;
  const others = info.devices?.length ?? 0;
  showStatus(byId("status-detail"), [
    profile.folder && info.bookmarks != null && count(info.bookmarks, "bookmark", "bookmarks"),
    profile.tabMode !== "off" && profile.direction !== "pull" && info.tabsPublished != null &&
      count(info.tabsPublished, "tab shared", "tabs shared"),
    others && `tabs from ${count(others, "other device", "other devices")}`,
    info.nextSync && !profile.paused &&
      `next sync at ${new Date(info.nextSync).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
  ].filter(Boolean).join(" · "));
}

function markDirty(value = true) {
  dirty = value;
  // Results describe the settings that were tested, not later edits.
  byId("connection-results").replaceChildren();
  updateActions();
}

function renderBackups(times, reviewed) {
  byId("backups").hidden = !times.length;
  const values = times.map(String);
  const options = times.map(time =>
    new Option(new Date(time).toLocaleString() + (reviewed.includes(time) ? " · large deletion" : ""), String(time)));
  const shown = list => list.map(option => option.value + option.text).join();
  if (shown(options) === shown([...backupPicker.options])) return;
  // Keep an older backup the user picked. Otherwise select the newest.
  const chosen = backupPicker.selectedIndex > 0 ? backupPicker.value : "";
  backupPicker.replaceChildren(...options);
  if (values.includes(chosen)) backupPicker.value = chosen;
}

function bookmarkList({ total, items }) {
  const list = element("ul", "", "tab-list");
  for (const { title, url, path, from, oldTitle, browserTitle } of items) {
    const row = document.createElement("li");
    const place = path.join(" / ");
    row.append(element("span", title || url), element("span", url, "hint"));
    if (oldTitle !== undefined && oldTitle !== title) row.append(element("span", `Was named “${oldTitle}”`, "hint"));
    if (browserTitle !== undefined) row.append(element("span", `Named “${browserTitle}” in this browser`, "hint"));
    if (from) row.append(element("span", `Moved from ${from.join(" / ") || "the synced folder"} to ${place || "the synced folder"}`, "hint"));
    else if (place) row.append(element("span", `In ${place}`, "hint"));
    list.append(row);
  }
  const more = total - items.length;
  return more ? [list, element("p", `and ${more.toLocaleString()} more`, "hint")] : [list];
}

const kinds = [["added", "Add", "Bookmarks to add"], ["removed", "Remove", "Bookmarks to remove"],
  ["moved", "Move", "Bookmarks to move"], ["renamed", "Rename", "Bookmarks to rename"]];
const sides = [["browser", "In this browser"], ["server", "On the server"]];

function sideSummary(side) {
  const { folders, order, kept, elsewhere } = side;
  return [
    ...kinds.map(([kind, label]) => side[kind].total && `${label} ${side[kind].total.toLocaleString()}`),
    kept?.total && `Keep ${count(kept.total, "existing Nextcloud title", "existing Nextcloud titles")}`,
    elsewhere?.total && `Rename ${elsewhere.total.toLocaleString()} elsewhere in your Nextcloud account`,
    folders.added && `Add ${count(folders.added, "folder", "folders")}`,
    folders.removed && `Remove ${count(folders.removed, "folder", "folders")}`,
    order && "Order changes only",
  ].filter(Boolean).join(" · ");
}

function renderPreview(plan) {
  const changes = plan.browser ? sides.map(([name, label]) => ({ label, side: plan[name], summary: sideSummary(plan[name]) })) : [];
  const changed = changes.some(({ summary }) => summary);
  showStatus(byId("preview-status"), plan.stop ? `This sync would stop: ${plan.stop}`
    : plan.review ? "This sync would pause for your approval because it would remove many bookmarks."
      : changed ? "" : "Nothing to sync. Both sides match.", Boolean(plan.stop));
  byId("preview-changes").replaceChildren(...(changed ? changes : []).map(({ label, side, summary }) => {
    const section = element("div", "", "change-side");
    section.append(element("h3", label), element("p", summary || "No changes", "hint"));
    // Only a Nextcloud plan has these lists.
    const { kept, elsewhere } = side;
    if (kept?.total) {
      section.append(element("p", "Nextcloud keeps one title per address. A bookmark that is already elsewhere in the account keeps its title there, unless you rename it in this browser after it has synced.", "hint"));
    }
    if (elsewhere?.total || (elsewhere && side.renamed.total)) {
      section.append(element("p", "Nextcloud keeps one title per address, so a rename shows in every folder of the account that holds the bookmark.", "hint"));
    }
    if (elsewhere?.unchecked) {
      section.append(element("p", `Not checked for another title elsewhere in the account: ${count(elsewhere.unchecked, "bookmark", "bookmarks")}. Any that have one keep it.`, "hint"));
    }
    for (const [kind, , title] of [...kinds, ["kept", "", "Bookmarks that keep their existing Nextcloud title"], ["elsewhere", "", "Bookmarks to rename elsewhere in your Nextcloud account"]]) {
      if (!side[kind]?.total) continue;
      const group = element("details", "", "snapshot");
      group.append(element("summary", title), ...bookmarkList(side[kind]));
      section.append(group);
    }
    return section;
  }));
}

function hidePreview() {
  byId("preview-panel").hidden = true;
}

// Lists what the paused deletion would remove. The token names the exact plan, so a list is only shown for that one.
let reviewed = "";
async function showReview(token) {
  reviewed = token;
  const region = byId("review-items");
  region.replaceChildren(element("p", "Loading the bookmarks…", "hint"));
  let content;
  let listed = false;
  try {
    const plan = await send("preview", { id: active });
    listed = plan.review?.token === token;
    if (listed) {
      content = sides.filter(([name]) => plan[name].removed.total)
        .flatMap(([name, label]) => [element("h3", label), ...bookmarkList(plan[name].removed)]);
    } else {
      content = [element("p", plan.stop ? `Could not list the bookmarks: ${plan.stop}`
        : "The changes are different from when this sync paused. Press Sync now to review the current ones.", "hint error")];
    }
  } catch (error) {
    content = [element("p", `Could not list the bookmarks: ${error.message}`, "hint error")];
  }
  if (reviewed !== token) return;
  region.replaceChildren(...content);
  // Without a list, the next update of the page tries again.
  if (!listed) reviewed = "";
}

function updateActions() {
  const record = records.find(entry => entry.profile.id === active);
  const info = record?.status;
  syncButton.disabled = pending || dirty || Boolean(info?.syncing);
  syncButton.textContent = info?.syncing ? "Syncing…" : "Sync now";
  syncButton.title = dirty ? "Save your profile changes before syncing." : "";
  approveButton.disabled = pending || dirty || Boolean(info?.syncing);
  const unavailable = dirty ? "Save your profile changes before previewing."
    : record && !record.profile.folder ? "This profile does not sync bookmarks."
      : info?.syncing ? "Wait for the running sync to finish." : "";
  previewButton.disabled = pending || Boolean(unavailable);
  previewButton.title = unavailable;
  const blocked = dirty ? "Save your profile changes before restoring."
    : record?.profile.direction === "pull" ? "A receive-only profile mirrors the server, so its next sync would remove the restored bookmarks."
      : record && !record.profile.folder ? "This profile does not sync bookmarks."
        : info?.review ? "Resolve the deletion review before restoring." : "";
  restoreButton.disabled = pending || Boolean(blocked) || Boolean(info?.syncing);
  restoreButton.title = blocked;
  byId("unsaved").hidden = !dirty;
  renderSummary(record);
  renderBackups(info?.backups ?? [], info?.reviewedBackups ?? []);
  showStatus(byId("tab-limit"), tabLimitText(info?.tabsTruncated));
  showStatus(byId("refused"), refusedText(info?.refused));
  byId("review").hidden = !info?.review;
  if (info?.review) {
    const { browser, server } = info.review;
    const changes = [
      browser.removed && `${browser.removed} of ${browser.total} bookmarks in this browser`,
      server.removed && `${server.removed} of ${server.total} bookmarks on the server`,
    ].filter(Boolean);
    byId("review-count").textContent = `This sync would remove ${changes.join(" and ")}.`;
    if (info.review.token !== reviewed) {
      if (pending || dirty || info.syncing) byId("review-items").replaceChildren();
      else showReview(info.review.token);
    }
  }
}

function selectFolder(id) {
  folderField.querySelector("[data-unavailable]")?.remove();
  if (id && ![...folderField.options].some(option => option.value === id)) {
    const option = new Option("Unavailable bookmark folder", id);
    option.dataset.unavailable = "";
    folderField.append(option);
  }
  folderField.value = id || "";
}

function selectProfile(id, force = false) {
  if (pending) return false;
  if (!force && (id === active || (dirty && !window.confirm("Discard unsaved profile changes?")))) {
    return false;
  }
  const record = records.find(entry => entry.profile.id === id);
  const profile = record?.profile;
  active = profile?.id ?? "";
  form.reset();
  remotePicker.hidden = true;
  byId("remote-panel").hidden = true;
  hidePreview();
  for (const name of ["name", "backend", "url", "username", "direction", "interval",
    "remoteFolder", "tabMode", "tabUrl"]) {
    if (profile) fields[name].value = profile[name];
  }
  selectFolder(profile?.folder);
  fields.paused.checked = Boolean(profile?.paused);
  selected = new Set(profile?.selectedTabs ?? []);
  byId("heading").textContent = profile?.name ?? "New profile";
  byId("heading-copy").textContent = profile ? statusText(profile, { ...record.status, error: "" })
    : "Choose where to sync your bookmarks and tabs.";
  byId("profile-actions").hidden = !profile;
  byId("show-tabs").hidden = !profile || !canPull(profile.direction) || profile.tabMode === "off";
  byId("remove").hidden = !profile;
  showStatus(status, record?.status.error ?? "", Boolean(record?.status.error));
  renderNavigation();
  renderChoices();
  toggleOptions();
  markDirty(false);
  return true;
}

function setPending(value) {
  if (value) actionVersion++;
  pending = value;
  for (const control of form.querySelectorAll("input, select, button")) {
    if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLButtonElement) {
      control.disabled = value;
    }
  }
  addButton.disabled = value;
  tabsButton.disabled = value;
  if (!value) toggleOptions();
  updateActions();
}

async function work(operation) {
  if (pending) return;
  setPending(true);
  try {
    await operation();
  } catch (error) {
    showStatus(status, error.message, true);
  } finally {
    setPending(false);
  }
}

async function loadProfiles() {
  const view = await send("view", { settings: true });
  records = view.profiles;
  return view.device;
}

byId("add").addEventListener("click", () => {
  if (selectProfile("") || !active) fields.name.focus();
});
form.addEventListener("input", event => {
  if (event.target === remotePicker ||
      !(event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement)) return;
  if (event.target === fields.password) fields.clearPassword.checked = false;
  if (event.target === fields.passphrase) fields.clearPassphrase.checked = false;
  markDirty();
  if (["url", "username", "backend"].includes(event.target.name)) remotePicker.hidden = true;
  if (["url", "username", "tabUrl"].includes(event.target.name)) toggleOptions();
});
form.addEventListener("change", toggleOptions);
window.addEventListener("beforeunload", event => {
  if (dirty) event.preventDefault();
});
function formInput() {
  toggleOptions();
  return { id: active, backend: fields.backend.value, folder: folderField.value, url: fields.url.value,
    name: fields.name.value, username: fields.username.value, password: fields.password.value,
    direction: fields.direction.value, interval: fields.interval.value,
    tabMode: fields.tabMode.value, paused: fields.paused.checked,
    selectedTabs: [...selected], remoteFolder: fields.remoteFolder.value,
    tabUrl: fields.tabUrl.disabled ? "" : fields.tabUrl.value,
    passphrase: fields.passphrase.disabled ? "" : fields.passphrase.value,
    clearPassword: fields.clearPassword.checked, clearPassphrase: fields.clearPassphrase.checked };
}
// Presence flags for validation. Only the background can resolve the actual saved secrets.
function savedProfile() {
  const existing = records.find(entry => entry.profile.id === active)?.profile;
  return existing && { ...existing, password: existing.hasPassword ? "saved credential" : "",
    passphrase: existing.hasPassphrase ? "saved credential" : "" };
}
form.addEventListener("submit", event => {
  event.preventDefault();
  const input = formInput();
  work(async () => {
    const profile = validateProfile(input, savedProfile());
    if (!await api.permissions.request({ origins: profileOrigins(profile) })) throw new Error("Backend access was declined.");
    const saved = await send("save", { profile: input });
    await loadProfiles();
    setPending(false);
    selectProfile(saved.id, true);
    showStatus(status, "Profile saved.");
  });
});

async function runSync(approval) {
  hidePreview();
  showStatus(status, "Syncing…");
  const result = await send("sync", { id: active, approval });
  await loadProfiles();
  const record = records.find(entry => entry.profile.id === active);
  if (!record) {
    setPending(false);
    selectProfile(records[0]?.profile.id, true);
    showStatus(status, "This profile was removed.", true);
    return;
  }
  byId("heading-copy").textContent = statusText(record.profile, { ...record.status, error: "" });
  showStatus(status, result.error || "Sync complete.", Boolean(result.error));
  if (!byId("remote-panel").hidden) renderTabs(byId("remote-tabs"), result.devices, status);
}

syncButton.addEventListener("click", () => work(() => runSync()));
previewButton.addEventListener("click", () => work(async () => {
  byId("preview-panel").hidden = false;
  byId("preview-changes").replaceChildren();
  showStatus(byId("preview-status"), "Reading both sides…");
  try {
    renderPreview(await send("preview", { id: active }));
  } catch (error) {
    showStatus(byId("preview-status"), error.message, true);
  }
}));
byId("close-preview").addEventListener("click", hidePreview);
approveButton.addEventListener("click", () => {
  const review = records.find(entry => entry.profile.id === active)?.status.review;
  if (review) work(() => runSync(review.token));
});
byId("backup").addEventListener("click", () => work(async () => {
  const backup = await send("backup", { id: active, createdAt: Number(backupPicker.value) });
  if (!backup) throw new Error("This bookmark backup is no longer available.");
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  function nodes(items) {
    return items.map(item => item.url
      ? `<DT><A HREF="${escape(item.url)}">${escape(item.title)}</A>
`
      : `<DT><H3>${escape(item.title)}</H3>
<DL><p>
${nodes(item.children)}</DL><p>
`).join("");
  }
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Quill bookmark backup</TITLE>
<H1>Quill bookmark backup</H1>
<DL><p>
${nodes([{ title: "Browser before sync", children: backup.browser }, { title: "Server before sync", children: backup.server }])}</DL><p>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const link = document.createElement("a");
  link.href = url;
  // Local time, to match the list.
  const date = new Date(backup.createdAt);
  const stamp = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replaceAll(":", "-");
  link.download = `quill-backup-${stamp}.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}));

const restored = ({ bookmarks, folders }) => count(bookmarks, "bookmark", "bookmarks") +
  (folders ? ` and ${count(folders, "folder", "folders")}` : "");
let restoring = { createdAt: 0, token: "" };
restoreButton.addEventListener("click", () => work(async () => {
  const createdAt = Number(backupPicker.value);
  const plan = await send("restore", { id: active, createdAt });
  restoring = { createdAt, token: plan.token };
  if (!plan.bookmarks) {
    showStatus(status, "Nothing to restore. Every bookmark in this backup is already in the folder.");
    return;
  }
  showStatus(status, "");
  // The form can still show a folder that another Settings tab has replaced.
  const folder = [...folderField.options].find(option => option.value === plan.folder)?.text;
  byId("restore-count").textContent = `This adds ${restored(plan)} to ${folder ? `“${folder}”` : "the synced folder"}.`;
  byId("restore-items").replaceChildren(...plan.items.map(({ title, url }) => {
    const row = document.createElement("li");
    row.append(element("span", title || url), element("span", url, "hint"));
    return row;
  }));
  const more = plan.bookmarks - plan.items.length;
  showStatus(byId("restore-more"), more ? `and ${more.toLocaleString()} more` : "");
  restoreDialog.returnValue = "";
  restoreDialog.showModal();
}));
restoreDialog.addEventListener("close", () => {
  if (restoreDialog.returnValue !== "restore") return;
  work(async () => {
    const result = await send("restore", { id: active, ...restoring, apply: true });
    await loadProfiles();
    const paused = records.find(entry => entry.profile.id === active)?.profile.paused;
    showStatus(status, `Restored ${restored(result)}.${paused ? " Press Sync now to send them to the server." : ""}`);
  });
});

byId("show-tabs").addEventListener("click", () => {
  byId("remote-panel").hidden = false;
  renderTabs(byId("remote-tabs"), records.find(entry => entry.profile.id === active)?.status.devices, status);
});
byId("close-tabs").addEventListener("click", () => { byId("remote-panel").hidden = true; });

byId("remove").addEventListener("click", () => {
  removeDialog.returnValue = "";
  removeDialog.showModal();
});
removeDialog.addEventListener("close", () => {
  if (removeDialog.returnValue !== "remove") return;
  work(async () => {
    await send("remove", { id: active });
    await loadProfiles();
    setPending(false);
    selectProfile(records[0]?.profile.id, true);
    showStatus(status, "Profile removed.");
  });
});

byId("device-form").addEventListener("submit", async event => {
  event.preventDefault();
  const feedback = byId("device-status");
  try {
    await send("device", { name: deviceField.value });
    showStatus(feedback, "Device name saved.");
  } catch (error) {
    showStatus(feedback, error.message, true);
  }
});

byId("refresh-tabs").addEventListener("click", async () => {
  try {
    availableTabs = await currentTabs(api);
    renderChoices();
  } catch (error) {
    showStatus(status, error.message, true);
  }
});

byId("test-connection").addEventListener("click", () => {
  const input = formInput();
  const region = byId("connection-results");
  work(async () => {
    region.replaceChildren(element("p", "Testing the connection…", "hint"));
    try {
      const profile = connectionProfile(input, savedProfile());
      if (!await api.permissions.request({ origins: profileOrigins(profile) })) throw new Error("Backend access was declined.");
      const results = await send("testConnection", { profile: input });
      const failed = results.filter(result => result.state === "failed").length;
      const list = element("ul", "", "check-results");
      for (const { name, state, detail } of results) {
        const row = document.createElement("li");
        const pill = element("span", { passed: "Passed", failed: "Failed", skipped: "Skipped" }[state], "pill");
        pill.dataset.state = { passed: "ok", failed: "attention", skipped: "idle" }[state];
        const text = document.createElement("div");
        text.append(element("h3", name), element("p", detail, "hint"));
        row.append(pill, text);
        list.append(row);
      }
      region.replaceChildren(element("p", failed ? `${failed} of ${results.length} checks failed.` : "The connection works.",
        failed ? "status-line error" : "status-line"), list);
    } catch (error) {
      region.replaceChildren(element("p", error.message, "status-line error"));
    }
  });
});

byId("find-folders").addEventListener("click", () => work(async () => {
  const url = endpoint(fields.url.value).href;
  const username = fields.username.value.trim();
  const password = fields.password.value;
  if (!username || username.includes(":")) throw new Error("Enter a Nextcloud username first.");
  if (!await api.permissions.request({ origins: [originPattern(url)] })) throw new Error("Backend access was declined.");
  const { folders, truncated } = await send("findFolders", { profile: { id: active, url, username, password } });
  const picker = remotePicker;
  picker.replaceChildren(new Option("Choose a Nextcloud folder", ""));
  for (const folder of folders) {
    if (/^[1-9]\d*$/.test(folder.id)) picker.append(new Option(folder.label, folder.id));
  }
  picker.hidden = false;
  const message = truncated ? "Showing the first 2,000 folders. You can also enter a folder ID."
    : folders.length ? "Select a Nextcloud folder below." : "Create a folder in Nextcloud Bookmarks, then try again.";
  showStatus(status, message);
}));
remotePicker.addEventListener("change", () => {
  if (remotePicker.value) {
    fields.remoteFolder.value = remotePicker.value;
    markDirty();
  }
});

async function refreshFolders() {
  const [root] = await api.bookmarks.getTree();
  const chosen = folderField.value;
  folderField.replaceChildren(new Option("Do not sync bookmarks", ""));
  function addFolders(nodes, path = []) {
    for (const node of nodes) {
      if (!node.children || node.unmodifiable) continue;
      const parts = [...path, node.title || "Bookmarks"];
      fields.folder.append(new Option(parts.join(" / "), node.id));
      addFolders(node.children, parts);
    }
  }
  addFolders(root.children);
  selectFolder(chosen);
}

let folderRefresh;
for (const event of [api.bookmarks.onCreated, api.bookmarks.onRemoved, api.bookmarks.onChanged, api.bookmarks.onMoved]) {
  event.addListener(() => {
    clearTimeout(folderRefresh);
    folderRefresh = setTimeout(() => refreshFolders().catch(error => showStatus(status, error.message, true)), 150);
  });
}
async function refreshStatus() {
  if (pending) return;
  const id = active;
  const version = actionVersion;
  const previousError = records.find(entry => entry.profile.id === id)?.status.error;
  try {
    const view = await send("view", { settings: true });
    if (pending || id !== active || version !== actionVersion) return;
    records = view.profiles;
    renderNavigation();
    updateActions();
    const record = records.find(entry => entry.profile.id === active);
    if (record) {
      byId("heading-copy").textContent = statusText(record.profile, { ...record.status, error: "" });
      const error = record.status.error;
      if (error && error !== previousError) showStatus(status, error, true);
      else if (!error && previousError && status.textContent === previousError) showStatus(status, "");
    }
  } catch (error) {
    showStatus(status, error.message, true);
  }
}
api.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.profiles || changes[`state:${active}`])) refreshStatus();
});
api.runtime.onMessage.addListener(message => {
  if (message.type !== "syncSettled" || message.id !== active) return;
  refreshStatus();
  // The listed changes were made or have changed. While an action is pending, the preview is still being read.
  if (!pending && !byId("preview-panel").hidden) {
    byId("preview-changes").replaceChildren();
    showStatus(byId("preview-status"), "A sync has run since this preview. Preview again to see what is left.");
  }
});

async function initialize() {
  const [device, tabs] = await Promise.all([loadProfiles(), currentTabs(api), refreshFolders()]);
  deviceField.value = device.name;
  availableTabs = tabs;
  const requested = location.hash.slice(1);
  const initial = records.find(entry => encodeURIComponent(entry.profile.id) === requested) ?? records[0];
  selectProfile(initial?.profile.id, true);
}

const deviceToggle = byId("device-toggle");
deviceToggle.addEventListener("click", () => {
  const form = byId("device-form");
  form.hidden = !form.hidden;
  deviceToggle.setAttribute("aria-expanded", String(!form.hidden));
  if (!form.hidden) deviceField.focus();
});

const themeButtons = /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll("[data-theme-choice]"));
function showTheme() {
  const theme = localStorage.getItem("theme") ?? "system";
  for (const button of themeButtons) button.setAttribute("aria-pressed", String(button.dataset.themeChoice === theme));
}
for (const button of themeButtons) {
  button.addEventListener("click", () => {
    // theme.js reads this before each Quill page paints.
    if (button.dataset.themeChoice === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", button.dataset.themeChoice);
    /** @type {any} */ (globalThis).applyTheme();
    showTheme();
  });
}
addEventListener("storage", showTheme);
showTheme();
setupHelp(byId("help-text"), () => fields.backend.value);

initialize().catch(error => showStatus(status, error.message, true));
