# Quill

Quill syncs native browser bookmarks and lets you reopen tabs from your other devices. Each sync profile uses a Nextcloud Bookmarks folder or a WebDAV file you choose. Quill has no hosted service, ads, or analytics.

## Build and install

Requires Node.js 22 or later and the `zip` command. The extension has no runtime package dependencies. TypeScript is available as a development-only dependency for `npm run check` after `npm ci`.

```sh
node scripts/build.mjs
node --test
```

- **Chrome, Brave, Edge, and other Chromium browsers** (Chromium 120 or later). Open your browser’s extensions manager, enable **Developer mode**, choose **Load unpacked**, and select `dist/chromium`.
- **Firefox** (140 or later). Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist/firefox/manifest.json`. A temporary installation ends when Firefox closes. Firefox release builds require a signed package for persistent installation. [Firefox Extension Workshop](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

The build also generates `dist/quill-chromium.zip` and `dist/quill-firefox.zip`. The packages are unsigned.

## Set up each device

Open **Quill → Settings** and create a profile on each device. Use the same storage location and, if enabled, the same passphrase on every device in that profile. Choose the native browser bookmark folder independently on each device. Use **Sync now** for the first run.

| Storage | What to enter |
| --- | --- |
| WebDAV | The full HTTPS URL to a dedicated file, such as `https://cloud.example.com/remote.php/dav/files/alex/quill.json`. Its parent directory must already exist. The server must support GET, PUT, conditional writes, and strong ETags. Quill accepts Nextcloud’s strong `OC-ETag` when it matches a weak standard `ETag` on the same response. If neither header provides a usable validator, configure the proxy to preserve strong ETags. Enter a username and app password if required. [Nextcloud WebDAV operations](https://docs.nextcloud.com/server/stable/developer_manual/client_apis/WebDAV/basic.html) |
| Nextcloud Bookmarks | The base HTTPS URL of your Nextcloud installation, your username, and an app password. Create a dedicated folder in the Bookmarks app and select it using **Find folders** or enter its ID. For tabs, provide a separate Nextcloud Files WebDAV file URL on the same server. [Nextcloud Bookmarks API](https://nextcloud-bookmarks.readthedocs.io/en/latest/) |

Use a separate WebDAV file per profile and non-overlapping bookmark folders. Do not create the WebDAV file in advance; Quill creates it on the first sync. An existing empty file causes the error “WebDAV returned an empty or invalid JSON response.” Delete the empty file and sync again. Nextcloud Bookmarks sync requires version 10 or later for its per-account sync lock. An HTTPS endpoint is required outside localhost. Enter the final endpoint URL directly because Quill rejects redirects.

## Sync behavior

- **Bidirectional** combines existing bookmarks on the first sync. Later runs apply additions, edits, and deletions on both sides. Items are matched by URL within a folder, and folders by title within their parent. Quill uses matching contents to distinguish same-named sibling folders and stops when it cannot match an ambiguous change safely. A folder rename or move is treated as removal and addition. An edit takes precedence over a concurrent deletion, and the syncing device’s title takes precedence when both sides rename the same bookmark.
- **Send only** mirrors your selected browser bookmarks to storage. **Receive only** mirrors stored bookmarks into the selected browser folder. Both can remove bookmarks that are missing from the source. A sync that would remove at least half of either side’s bookmarks, or 100 bookmarks from either side, pauses until you approve that exact change in Settings. Quill keeps the most recent pre-deletion backup, which you can download and import into a browser as bookmark HTML. Start a new WebDAV profile with a sending or bidirectional device.
- Bookmark scope includes nested folders. HTTP and HTTPS bookmarks sync. Quill preserves browser-specific URLs and separators, and stops if removing a folder would also remove one of those excluded items. Nextcloud uses one bookmark per URL across the account. Updating that bookmark’s title can affect other folders containing it. Quill removes membership from the selected folder. Current Nextcloud Bookmarks versions soft-delete that membership. [Nextcloud Bookmarks service](https://github.com/nextcloud/bookmarks/blob/master/lib/Service/BookmarkService.php)
- For tabs, publish all web tabs, pinned web tabs, or URLs picked from currently open tabs. Private and internal browser tabs are excluded. Use the Quill popup to see and reopen tabs from other devices. Quill refreshes unchanged snapshots every 12 hours. A snapshot expires after 30 days without an update. Pausing or removing a profile leaves its last uploaded snapshot on the server until expiry.
- Scheduled sync intervals range from 1 to 1440 minutes while the browser is running. A paused profile can still sync manually.

## Privacy and encryption

Quill sends sync data only to the backend you configure. An optional passphrase encrypts the full WebDAV file with AES-256-GCM and a key derived using PBKDF2-SHA-256 with 600,000 iterations. Encrypted files are authenticated against their exact WebDAV URL and revision. A browser rejects revisions older than the latest one it has seen. Upgrade all devices before a sending device rewrites an existing encrypted file to the new format. Set the passphrase on each device before syncing to a new file. To change encryption settings, use a new file URL and seed it from a device with your current data.

WebDAV encryption covers bookmarks and tabs stored in that file. Bookmarks stored through the Nextcloud Bookmarks API remain readable in the Bookmarks app. Your app password, passphrase, cached snapshots, recovery backups, and sync state are stored locally in the browser profile so scheduled sync can run unattended. Protect the browser profile and keep a copy of the passphrase.
