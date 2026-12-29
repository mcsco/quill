import { canPull } from "./model.js";
import { action, api, byId, element, refusedText, renderTabs, send, showStatus, statusText, tabLimitText } from "./ui.js";

const results = byId("results");
const status = byId("status");
let syncingHere = false;
async function openSettings(profileId = "") {
  try {
    if (profileId) {
      await api.tabs.create({ url: api.runtime.getURL("options.html") + "#" + encodeURIComponent(profileId) });
    } else {
      await api.runtime.openOptionsPage();
    }
    window.close();
  } catch (error) {
    showStatus(status, error.message, true);
  }
}
byId("settings").addEventListener("click", () => openSettings());

async function render() {
  const { profiles } = await send("view");
  results.replaceChildren();
  if (!profiles.length) {
    const empty = element("section", "", "popup-empty");
    empty.append(
      element("h1", "Set up sync"),
      element("p", "Add a profile to sync bookmarks and tabs with your storage.", "hint"),
      action("Create a profile", () => openSettings(), "button primary"),
    );
    results.append(empty);
    return;
  }
  for (const { profile, status: info } of profiles) {
    const card = element("section", "", "popup-card");
    const header = element("div", "", "side-heading");
    const button = action(info.review ? "Review deletion" : info.syncing ? "Syncing…" : "Sync now", async () => {
      if (info.review) return openSettings(profile.id);
      syncingHere = true;
      const buttons = [...results.querySelectorAll("button")];
      for (const control of buttons) control.disabled = true;
      showStatus(status, "Syncing…");
      try {
        const synced = await send("sync", { id: profile.id });
        showStatus(status, synced.error || "Sync complete.", Boolean(synced.error));
        await render();
      } catch (error) {
        showStatus(status, error.message, true);
      } finally {
        syncingHere = false;
        for (const control of buttons) control.disabled = false;
      }
    });
    button.disabled = info.syncing;
    header.append(element("h2", profile.name), button);
    card.append(header, element("p", statusText(profile, info), info.error ? "hint error" : "hint"));
    const tabLimit = tabLimitText(info.tabsTruncated);
    if (tabLimit) card.append(element("p", tabLimit, "hint"));
    const refused = refusedText(info.refused);
    if (refused) card.append(element("p", refused, "hint"));
    if (profile.tabMode !== "off" && canPull(profile.direction)) {
      const tabs = element("div", "", "popup-tabs");
      tabs.append(element("h3", "Tabs from other devices"));
      const list = document.createElement("div");
      renderTabs(list, info.devices, status);
      tabs.append(list);
      card.append(tabs);
    }
    results.append(card);
  }
}

function refresh() {
  render().catch(error => showStatus(status, error.message, true));
}
api.runtime.onMessage.addListener(message => {
  if (message.type === "syncSettled" && !syncingHere) refresh();
});
refresh();
