import { freshSnapshot, webUrl } from "./model.js";

export const api = globalThis.browser ?? globalThis.chrome;
export const byId = id => document.getElementById(id);

export async function send(type, details = {}) {
  const response = await api.runtime.sendMessage({ type, ...details });
  if (!response) throw new Error("Quill’s background process did not respond. Try again.");
  if (response.error) throw new Error(response.error);
  return response.value;
}

export function showStatus(element, message, error = false) {
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle("error", error);
}

export function statusText(profile, status) {
  if (status.syncing) return "Syncing…";
  if (status.error) return status.error;
  const time = status.syncedAt ? new Date(status.syncedAt).toLocaleString() : null;
  return [profile.paused ? "Scheduled sync paused" : "", time ? `Synced ${time}` : "Ready to sync"]
    .filter(Boolean).join(" · ");
}

export function tabLimitText(truncated) {
  if (!truncated) return "";
  const { published, open } = truncated;
  const shared = published ? `Sharing ${published.toLocaleString()} of ${open.toLocaleString()} open tabs.`
    : "No open tabs are shared because tabs from other devices fill the file.";
  return `${shared} Quill shares up to ${(1000).toLocaleString()} tabs per device and ${(5000).toLocaleString()} per file.`;
}

export function refusedText(urls) {
  if (!urls?.length) return "";
  const [url] = urls;
  const [count, them] = urls.length === 1 ? ["1 bookmark, so it is", "it"] : [`${urls.length} bookmarks, so they are`, "them"];
  const shown = url.length > 80 ? `${url.slice(0, 80)}…` : url;
  return `Nextcloud refused ${count} not synced: ${shown}${urls.length > 1 ? " and others" : ""}. Save the profile in Settings to try ${them} again.`;
}

export function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function action(text, handler, className = "button small") {
  const button = element("button", text, className);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

export function renderTabs(container, devices = [], status) {
  container.replaceChildren();
  const now = Date.now();
  const visible = devices.filter(device => freshSnapshot(device, now))
    .sort((left, right) => right.updated - left.updated);
  if (!visible.length) {
    container.append(element("p", "No recent tab snapshots from other devices.", "hint"));
  }
  for (const device of visible) {
    const group = document.createElement("details");
    group.className = "snapshot";
    const tabs = device.tabs.flatMap(tab => {
      const url = webUrl(tab.url);
      return url ? [{ ...tab, url }] : [];
    });
    const count = tabs.length;
    const summary = element("summary", `${device.name} · ${count} ${count === 1 ? "tab" : "tabs"}`);
    group.append(summary, element("p", new Date(device.updated).toLocaleString(), "hint"));
    if (tabs.length) {
      group.addEventListener("toggle", () => {
        if (!group.open || group.querySelector("ul")) return;
        const list = document.createElement("ul");
        list.className = "tab-list";
        for (const { url, title } of tabs) {
          const row = document.createElement("li");
          const button = action(title || url, async () => {
            try {
              await api.tabs.create({ url });
            } catch (error) {
              showStatus(status, error.message, true);
            }
          }, "tab-open");
          button.title = url;
          row.append(button, element("span", new URL(url).host, "hint"));
          list.append(row);
        }
        group.append(list);
      });
    }
    container.append(group);
  }
}
