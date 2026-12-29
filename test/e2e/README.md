# Quill end-to-end harness

Runs Quill in real headless browsers (Brave, Firefox) against a loopback fixture server. Nothing is downloaded and there
is no npm dependency.

## Requirements

Node 22+, `zip`, `git`, `tar`, and the programs below. A run stops with a message if the browser or `playwright-core` is missing.

| Variable | Default | Needed for |
| --- | --- | --- |
| `QUILL_CHROMIUM` | `/usr/bin/brave-origin` | Chromium runs |
| `PLAYWRIGHT_CORE` | `/usr/lib/node_modules/@playwright/cli/node_modules/playwright-core` | Chromium runs: directory of an installed `playwright-core` |
| `QUILL_FIREFOX` | `/usr/bin/firefox` | Firefox runs |
| `QUILL_E2E_WORK` | `test/e2e/output/work` | temporary builds and browser profiles |
| `QUILL_E2E_BASELINE` | commit 9b6923e | old build in `fix06-upgrade`: a git ref whose extension still writes storage version 1 |

Use absolute paths. Only Brave has been tested as the Chromium browser. The baseline is exported with `git archive`, so its
commit must be in the clone (a shallow clone may lack it).

## Run

From the repository root:

```sh
node test/e2e/run.mjs                             # every scenario in Brave, about 7 minutes
node test/e2e/run.mjs --browser firefox           # every scenario in Firefox, about 3 minutes
node test/e2e/run.mjs webdav tabs                 # chosen scenarios
node test/e2e/run.mjs --ext DIR --out DIR         # another extension source, another evidence directory
node test/e2e/fixture-check.mjs                   # protocol self-check of the fixture
node test/e2e/fixture-server.mjs 8099             # fixture alone, for manual use
```

`npm run test:e2e:chromium` does the same as the first command; put options after `--`. `--ext` defaults to the repository's
`extension/`, `--out` to `test/e2e/output/evidence`. Both defaults and the work directory are ignored by git. A new run
overwrites `results-<browser>.json` and screenshots of the same name. The exit status is 0 only if every scenario
passed. `results-<browser>.json` holds the checks, screenshot paths and a SHA-256 of the tested build. Each run copies
the source and runs a copy of `scripts/build.mjs` (found next to the extension directory, else the repository's), so the
shipped manifest is used and `dist/` is untouched.

## Add a scenario

Create `scenarios/<name>.mjs` exporting `async function (t)`. It gets a fresh server and fresh browser profiles.

- `const [a, b] = await t.devices("A", "B")`; `t.equal`, `t.ok`, `t.shot(page, slug)`, `t.bookmarksShot(device, folderId, slug)`.
- Device: `saveProfile({...})`, `sync()` (returns the status text), `status()`, `addFolder`, `addBookmark`,
  `updateBookmark`, `removeBookmark`, `bookmarks(id)`, `newPage(url)` (open a tab), `popup()`, `storage()`, `permissions()`,
  `eval(fn, ...args)` in the Settings page, `settings()` for `click`/`fill`/`select`. Chromium also has `toolbarPopup()`.
  `saveProfile` always creates a new profile; edit an existing one with the page helpers.
- Server: `get(path)`, `put(path, body)`, `delete(path)`, `requests`, `count(method, pathPart)`, `nextcloud` (state and
  `dump(folderId)`). `intercept(req, url, body)` can return `{status, body, headers}`, delay, or edit `req.headers`
  (delete `if-match` to emulate a server that ignores it). `after(req, url, result)` can alter a response.
- `/dav/` is anonymous; `/dav-auth/` and the Nextcloud paths need `USER`/`PASSWORD` from `fixture-server.mjs`.
- A sync that removes half or more of a side's bookmarks pauses for review, so seed enough bookmarks.

## Fix verification scenarios

`fix01` to `fix09` cover the 2026-12-29 fixes (item 10 is in `fix02-tab-limit`). `fix07` and `fix08` export `browsers =
["chromium"]` and are skipped on Firefox. `fix08` alone takes about 4 minutes. Helpers for these: `device.badge()`,
`closeSettings()`, `upgrade(dir)`, `page.download(selector, path)`, `t.build(source)`, `t.buildBaseline()`,
`t.deviceFrom(label, dir)`, `t.note(text)`; Chromium only: `stopWorker()`, `reload()`, `detach()`/`attach()`. A debugger
keeps a worker alive, so lifetime tests must `detach()` first. Brave cannot take a screenshot of a page behind another
tab: open other tabs before the page you photograph.

`cache-tabs`, `nested` and `review-restart` come from a later review and cover worker restarts (Chromium only): no upload
after a restart when nothing changed, and a deletion review that can still be approved after a restart.

From the same review, in both browsers:

- `backup-retry-local`, `backup-retry-server`: a deletion is interrupted, bookmarks are added, and the retry deletes those
  too. Every deleted bookmark is in a downloaded backup. The first stops a receive-only sync between two browser
  deletions, the second stores a send-only upload but answers HTTP 500.
- `nextcloud-titles`: a new copy of a URL takes the established title, a rename of an existing copy wins.
- `reorder-interrupted`: the synced copy stays ahead of an excluded duplicate when a reorder stops after any move.
- `nextcloud-long-url`: an over-long server URL does not block other writes.
- `bom-only-file`: a file with only a byte order mark is rejected and left alone.
- `nextcloud-refused`, `nextcloud-not-refused`: a refused URL is left out after one failed sync and retried after a save.
  HTTP 403 and a 400 without a reason never exclude a bookmark.
- `theme-help`: the theme switch applies, persists and reaches the popup; the status card, numbered steps, save bar and every “?” description work.
- `sync-on-change`: a bookmark change in the synced folder is sent without Sync now, a burst makes one upload, and a
  sync's own writes start no further sync.
- `sync-on-change-races`, `sync-on-change-move`: an edit during a slow upload, a switch to receive-only, Sync now right
  after an edit, and a move between two profiles on one Nextcloud account.
- `connection-test`: Test connection on a compliant server, one that ignores `If-Match`, wrong credentials, and the
  Nextcloud emulation; the probe file is gone afterwards and nothing is saved.
- `sync-at-start` (Chromium only): unpaused profiles sync about ten seconds after a browser restart. Uses
  `device.restart()`.
- `preview-changes`: Preview changes lists both sides before and after syncs with GET requests only, a Nextcloud preview names a bookmark
  it would rename in an unrelated folder, the deletion review
  names the bookmarks and notices a changed plan, and an approved deletion's backup is labelled.
- `restore-changed`: another Settings tab changes the folders, then removes the profile, while the Restore dialog is open.
  Confirming it writes nothing to either folder or server, and the reopened dialog names the new folder.
- `restore-backup`: a backup is restored through the dialog, reaches the server without Sync now, and comes back on a
  second device.

`device.syncInterrupted(method, count)` wraps `bookmarks[method]` in the running background context, so the browser really
performs `count` calls and the sync then stops. Chromium's worker is stopped through CDP. In Firefox the last call reports an
error instead, because the harness cannot stop its background page on demand. A stopped worker leaves the Nextcloud lock held; the
scenario frees it by hand.

## Real, pre-granted, emulated

- Real: browsers, extension build and manifest, background worker, Settings and popup clicks, bookmarks, tabs, HTTP.
- Pre-granted: **the native host-permission prompt is never shown or tested.** Brave: the test profile's Preferences
  get a remembered grant for `http://127.0.0.1/*` (`runtime_granted_permissions`); Quill still has to request it, and any
  other origin would hang on the prompt. Firefox: `extensions.webextOptionalPermissionPrompts=false` approves every request.
- Emulated: WebDAV and the Nextcloud Bookmarks API, written from what `bookmarks.js` calls, not checked against a real
  server. The lock only rejects a second lock; hashes differ from the real ones; no trash, URL normalisation, ETag
  weakening, TLS, redirects or rate limits.
- Popup: driven as `popup.html` in a tab. On Brave the real action popup is also opened, through
  `chrome.action.openPopup()` rather than a toolbar click, and its tab list is read.
- Bookmark evidence: Brave shows its own bookmark manager (one level at a time; nested contents are asserted, not pictured).
  Firefox shows a list the harness renders from the bookmarks API.
- Test bookmarks are created through the extension's bookmarks API, not the browser UI.
- Not covered: Firefox page errors.

## Safety and known issues

- Browsers run headless with a fresh profile and HOME, without display variables. Firefox is started with
  `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`, needed to open `moz-extension://` pages. Only process groups started here are stopped.
- Machine-wide Brave policies still apply ("Your browser is managed" is visible in the bookmark manager).
- Playwright's own launcher stalls with this Brave build, so the driver spawns Brave and attaches over CDP.
- Failed or interrupted runs leave profiles in `test/e2e/output/work/`; delete that directory when no run is active.
