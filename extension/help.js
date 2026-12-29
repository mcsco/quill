const help = {
  name: "A label for this profile, shown in Settings and the toolbar menu. Each profile syncs one bookmark folder, a set of open tabs, or both, with one storage location.",
  backend: "Where the synced data is kept. WebDAV stores everything in one file on any WebDAV server and can encrypt it. Nextcloud Bookmarks stores bookmarks in the Nextcloud Bookmarks app, where you can also use them on the web, and keeps tabs in a separate WebDAV file.",
  "url-webdav": "The full HTTPS address of the file Quill reads and writes, for example https://cloud.example.com/remote.php/dav/files/alex/quill.json. The folder must already exist. Quill creates the file on the first sync. Use the same address on every device, and a different file for each profile.",
  "url-nextcloud": "The address of your Nextcloud installation, such as https://cloud.example.com or https://example.com/nextcloud. Do not include the path to an app or a file. Enter the final address, because Quill rejects redirects.",
  username: "Your account name on the server. Leave it and the password blank only if the WebDAV file needs no sign-in. Nextcloud always needs both.",
  password: "For Nextcloud, create an app password under Personal settings, Security, and use it here in place of your account password. It is stored in this browser profile so scheduled sync can run unattended, and Settings never displays it again.",
  test: "Checks the current settings without saving them or changing any bookmark. It also writes a temporary file next to the WebDAV file, to see whether the server keeps devices from overwriting each other, and deletes it.",
  folder: "The folder in this browser whose bookmarks are synced, including its subfolders. Choose it separately on each device. Only HTTP and HTTPS bookmarks sync. Other items in the folder, such as separators and browser pages, stay in place and are left alone. Choose “Do not sync bookmarks” for a tabs-only profile.",
  remoteFolder: "The folder in the Nextcloud Bookmarks app that mirrors the browser folder. Create a dedicated folder there first, then use Find folders to pick it. Nextcloud keeps one bookmark and one title per address, so a second copy of an address in one browser folder stays in the browser and is not synced.",
  tabMode: "Which of this device’s open tabs are published for your other devices. All web tabs shares every regular tab, Pinned shares only pinned tabs, and Selected shares the addresses you tick whenever they are open. Private windows are never shared. Other devices list these tabs in the toolbar menu and open them on demand. A device shares up to 1,000 tabs.",
  tabUrl: "Tabs are not part of the Nextcloud Bookmarks app, so Quill keeps them in a WebDAV file in Nextcloud Files, for example https://cloud.example.com/remote.php/dav/files/alex/quill-tabs.json. It must be on the same server. Use the same address on every device.",
  direction: "Bidirectional merges both sides on the first sync, then applies additions, edits and deletions in both directions. Send only makes the server match this browser. Receive only makes this browser match the server. The one-way modes remove items the source lacks. A sync that would remove many bookmarks pauses until you approve it, and Quill keeps a backup of what it removes.",
  interval: "How often Quill syncs on its own while the browser is running, from 1 to 1,440 minutes (one day). Shorter intervals pick up changes from your other devices sooner and contact the server more often. Quill also syncs shortly after the browser starts. Changes you make to bookmarks in the synced folder are sent a few seconds later without waiting for the interval, unless the profile is receive-only or paused. Sync now always works.",
  passphrase: "Encrypts the WebDAV file with AES-256 so the server cannot read your bookmarks and tabs. Use at least 12 characters and the same passphrase on every device, and set it before the first sync to a new file. It cannot be recovered if you lose it. To change it, switch to a new file address. Bookmarks kept in the Nextcloud Bookmarks app are not encrypted by it.",
  paused: "Stops the scheduled sync and the sync after a bookmark change for this profile. Nothing is removed, and Sync now still works. Tabs this device already shared stay on the server until they expire after 30 days.",
  preview: "Lists the bookmarks the next sync would add, remove, move or rename in this browser and on the server, and changes nothing. Use it before a first sync to see what will be combined. It shows both sides as they are now, so later edits are not included. For Nextcloud it also looks for the new bookmarks elsewhere in your account, because one that is already there keeps its title. A bidirectional profile then renames the browser bookmark to match, and a send-only profile leaves it as it is. Shared tabs are not listed.",
  restore: "Puts back every bookmark in the chosen backup that is missing from the synced browser folder, in its original subfolder. Nothing already there is removed, moved or renamed, even if its title has changed since. You see the list before anything is added. A receive-only profile cannot restore, because its next sync would remove the bookmarks again. Download the backup instead.",
  device: "The name your other devices show next to the tabs this browser shares. It applies to every profile in this browser.",
};

// One description is shown at a time: on hover or keyboard focus, and pinned open by a click.
export function setupHelp(text, backend) {
  let pinned = null;
  let shown = null;
  function place(button) {
    const box = button.getBoundingClientRect();
    const width = Math.min(360, document.documentElement.clientWidth - 24);
    text.style.width = `${width}px`;
    const left = Math.max(12, Math.min(box.left + scrollX - 14, scrollX + document.documentElement.clientWidth - width - 12));
    text.style.left = `${left}px`;
    text.style.top = `${box.bottom + scrollY + 8}px`;
  }
  function show(button) {
    const key = button.dataset.help;
    text.textContent = help[key === "url" ? `url-${backend()}` : key] ?? "";
    text.hidden = false;
    place(button);
    shown?.setAttribute("aria-expanded", "false");
    shown = button;
    button.setAttribute("aria-expanded", "true");
  }
  function hide() {
    text.hidden = true;
    shown?.setAttribute("aria-expanded", "false");
    shown = pinned = null;
  }
  for (const button of document.querySelectorAll("button.help")) {
    button.addEventListener("mouseenter", () => { if (!pinned) show(button); });
    button.addEventListener("mouseleave", () => { if (!pinned) hide(); });
    button.addEventListener("focus", () => { if (!pinned) show(button); });
    button.addEventListener("blur", () => { if (pinned !== button) hide(); });
    button.addEventListener("click", () => {
      if (pinned === button) return hide();
      show(button);
      pinned = button;
    });
  }
  document.addEventListener("keydown", event => { if (event.key === "Escape" && shown) hide(); });
  document.addEventListener("click", event => {
    if (pinned && !(event.target instanceof Element && event.target.closest("button.help, #help-text"))) hide();
  });
  addEventListener("resize", () => { if (shown) place(shown); });
}
