# Quill handoff

The first implementation ships separate Chromium and Firefox Manifest V3 builds. Profiles sync native HTTP and HTTPS bookmarks using WebDAV or the Nextcloud Bookmarks API. Tab snapshots use WebDAV and can be reopened from the toolbar. Users can choose a folder, tab filter, sync direction, schedule, and optional WebDAV passphrase.

Run `node scripts/build.mjs` to regenerate the unpacked builds and archives under `dist/`. The README covers setup, one-way mirroring, conflict behavior, and encryption scope.

## Validation

- `node --test --test-isolation=none` passed all five tests. Coverage includes two-device bookmark updates and deletion, one-way scope, encrypted tab filtering, conditional-write retry, and Nextcloud membership changes.
- Brave Origin 158 rendered the settings and popup pages. The browser smoke test saved a profile through Settings and wrote an encrypted file to a local WebDAV fixture. The fixture build pre-granted access to its loopback host.
- Firefox 162 temporarily installed the generated Firefox archive, read native bookmarks, rendered both pages, and wrote an encrypted file to a local WebDAV fixture. The test profile pre-granted access to the fixture host through browser automation.
- Initial headless attempts stalled on browser-level host permission prompts or extension-page navigation. Fixture grants and Firefox’s test automation context provided a working path.
- Nextcloud Bookmarks was exercised against an API fixture. Validation against a live Nextcloud installation remains open. Distribution packages are unsigned.

The next release check is a sync against a live Nextcloud Bookmarks server and a test of the interactive host permission prompts.

## Hardening review

Version 0.2 adds confirmation for a sync that would remove at least half of either side’s bookmarks or at least 100 on one side. It saves a pre-deletion bookmark HTML backup and records a checkpoint before mutating either side. Both bookmark folder scopes are rechecked at runtime. Same-name folders use their contents to resolve occurrence changes, with an error when the remaining match is ambiguous.

WebDAV reports weak validators, redirects, invalid bodies, and missing parent collections separately. It reuses strong ETags for conditional reads and avoids rewriting unchanged tabs before the 12-hour heartbeat. Encrypted files now authenticate their URL, KDF parameters, and revision. Sending devices upgrade legacy encrypted files when first synced. Upgrade older clients before that write.

Nextcloud uses its per-account lock, subtree reads, hash validation, and a batched bookmark lookup. Nextcloud’s current membership removal API uses soft deletion. Settings receives only saved-secret flags. Each profile has its own coalesced sync task, and unused host grants, stale alarms, and generated build files are removed.

Nineteen automated tests, TypeScript JavaScript checking, package integrity checks, and the stale-build-file check passed. Brave rendered deletion review and verified encrypted sync, secret fields, unsaved edits, approval, backup download, and reopening a synced tab from another device. Firefox loaded the archive and wrote an encrypted WebDAV file. Both browser smoke tests granted the loopback permission in their fixtures. Live Nextcloud and interactive permission prompts remain unverified.

## 0.2.0 follow-up

Folder discovery retains newly granted origins until save, removal, or startup cleanup and runs outside the profile mutation queue. Settings validates before requesting access and prefers typed credentials over stale clear checkboxes. Background refreshes preserve local save and sync feedback.

The sync journal records only the side about to change after preflight succeeds. Definitive write rejections restore the earlier journal and review. Uncertain responses preserve the attempted write for recovery. Nextcloud uses cached URL-filtered lookups rather than loading the entire account. WebDAV immediately reuses strong ETags returned by completed PUTs.

All 23 tests, the JavaScript type check, and both archive integrity checks passed. A temporary Brave profile verified validation before permission requests and secret replacement using a pre-granted local WebDAV fixture. The existing deletion threshold remains in place. Live Nextcloud and native permission dialogs remain unverified.

## Live Nextcloud validation

The live Nextcloud 35.0.3 instance passed encrypted WebDAV creation, conditional updates, stale-write rejection, bookmark merging, and tab sync with two simulated browser clients. Quill now accepts the matching strong Nextcloud `OC-ETag` preserved when gzip weakens the standard `ETag`. The dedicated WebDAV test files were removed.

Both Bookmarks API route variants and the corresponding app pages returned HTTP 404 for the test account. Live Bookmarks sync is blocked until the app is available to that account. The test did not exercise native permission dialogs.

All 24 tests and JavaScript type checking passed. Chromium and Firefox packages were rebuilt.

After the Bookmarks app was enabled, the live Nextcloud Bookmarks check passed. Two simulated browser clients synced a nested folder and propagated a title change and deletion. Folder discovery and Quill’s per-account lock ran against the live API. The dedicated test folder was removed. This retest did not exercise native browser permission dialogs.

## Native permission dialogs

Brave Origin 158 (Chromium) and Firefox 162 completed the four permission paths with the shipped extension in fresh profiles on isolated displays and a loopback fixture. Invalid settings produced validation feedback without a prompt. Find folders prompted once, and saving the same origin required no second approval. Denying a different origin produced the decline message and left the profile unsaved. Revoking the active origin in each browser's extension settings caused Sync now to report that access was revoked.

After regranting and removing the profile, Firefox's Add-ons Manager showed the origin toggle off. In Brave, the active origin was absent from the extension permission API and a cross-origin read failed, although Site access still showed the remembered grant. Chromium keeps the remembered grant separately from the active set when an extension calls its permissions removal API. [Chromium permission model](https://chromium.googlesource.com/chromium/src/%2B/main/extensions/docs/permissions.md)

## 0.2.0 user testing

A user test on Brave with a live Nextcloud account found two setup issues. The Nextcloud Bookmarks folder picker does not offer the account root (ID `-1`), by design, so bookmarks stored at the root had to be moved into a dedicated folder. Root support was reviewed and deferred. If it is added, it needs bidirectional-only sync, a root-overlaps-everything scope check (the current `checkNextcloudScope` would miss root because `folders()` omits it), a mandatory first-sync review, and live verification of `-1` for children, hash, and ordering.

Tab sync failed with “WebDAV returned an empty or invalid JSON response” because the user had created an empty file at the tab URL. `WebDAV.read` treats only HTTP 404 as a new file, and an empty 200 body fails JSON parsing. Deleting the file fixed it. The README now says not to pre-create the WebDAV file, and the 0.2.0 release notes were updated with the same note.

Next step: in `WebDAV.read` (`extension/storage.js`), treat a 0-byte 200 response as a new empty document while keeping its strong ETag, so the first write uses `If-Match` rather than `If-None-Match: *`. Add a test and verify against a WebDAV fixture.

## Icon refresh

The italic Q icon is replaced by a bird with glasses sitting on a book. `assets/icon.svg` is the source for the 32, 48, and 128 px files, and `assets/icon-16.svg` is a simplified, pixel-aligned drawing for 16 px. Export with `rsvg-convert -w <size> <source> -o extension/icons/<size>.png`. The toolbar action previously listed only the 32 px icon, so the manifest now also lists the 16 px one.

User testing in Brave confirmed the toolbar icon but found the old Q still drawn as text in the popup and Settings headers. Both headers now use `icons/128.png`. Both packages were rebuilt and the automated tests passed. The Firefox icon check and Mozilla signing are on hold until the extension is ready for public release. The empty-file fix described above remains open.

## Code review and fixes, 2026-12-29

A full review found no critical data-loss, security, or crash defect, but several smaller defects and performance costs. They were fixed the same day by sub-agents working in batches, each checked by diff review, the test suite, and a two-device fuzz.

Fixed:

- A zero-byte WebDAV file is filled on first sync, using `If-Match` with its ETag.
- A device publishes at most 1,000 tabs, fewer if the file would pass 5,000. State records `tabsTruncated` (`{ published, open }` or `null`), and Settings and the popup show a notice.
- Tab snapshots from devices with skewed clocks are kept in the file (`retainSnapshot`) and shown when up to 24 hours ahead.
- The half-of-total deletion review needs at least 5 removals. The 100 rule is unchanged.
- The five newest pre-deletion backups are kept, and Settings has a picker to download one.
- A bookmark whose URL exceeds 8,192 characters is an excluded item instead of blocking the folder.
- Nextcloud profiles: a second copy of a URL in a browser folder is an excluded item, and differing titles for one URL are unified (new edit, then server title, then first in order). Receive-only stops with an error rather than deleting a URL that still has extra copies.
- A Nextcloud error while adding a bookmark names the bookmark’s URL.
- Storage version 2 splits state into `state:<id>` (small), `base:<id>`, `pending:<id>`, and `backups:<id>`. Version 1 data is migrated at startup and before any sync or save. Do not downgrade afterwards.
- Sync caches persist in `storage.session` under `cache:<id>`, so an idle sync after a worker restart is one conditional request.
- A 20-second keep-alive runs while any sync is running.
- The toolbar badge shows “!” while any profile has an error or a pending review.

Validation:

- 44 tests pass. `npm run check` was not run because `node_modules` is absent.
- Headless Brave 159 passed 13 of 13 scenarios and Firefox 162 passed 11 of 11 against local fixtures, on the final code. The Nextcloud API in these runs is an emulation, and the native permission prompt is pre-granted.
- Without the keep-alive, Chromium stopped the worker about 35 seconds into a scheduled Nextcloud sync and left the lock held. With it, a 148-second sync completed.
- Against the live Nextcloud 35.0.4 test account, ten of eleven scenarios passed using the real sync code with a fake browser. Test data was removed and the lock is free.
- The first-round harness evidence was in the session scratchpad and is superseded by the second round below.

## Second review, 2026-12-29

An independent review of the fixes reproduced four more defects and two smaller ones. All are fixed, along with the refused-URL defect the live test had found.

Fixed:

- Chromium returns stored objects with sorted keys, so text comparisons failed after a worker restart: an idle sync with tabs uploaded again, and a deletion approval was rejected once. The session cache is now stored as JSON text, tabs are compared by field, and review tokens hash normalized trees. A review left pending by the earlier build may need one more review.
- A retried deletion reuses the attempt’s backup only when it holds every bookmark about to be removed (same URL, title, and folder path). Otherwise another backup is added and the first is kept.
- Only a response of zero bytes counts as an empty WebDAV file. A file holding only a byte-order mark is rejected.
- Nextcloud titles: only a renamed existing bookmark counts as an edit. A new copy takes the server’s title, or the first in folder order when the server has none.
- `BrowserBookmarks.order` moves overtaken duplicates first, so an excluded duplicate never precedes its synced copy between moves.
- An over-long server URL is a plain excluded item. Only a real normalized duplicate carries `alias`.
- A URL that Nextcloud refuses (414, 422, or a 400 whose reason mentions the URL, on the bookmark lookup or create) fails one sync, is saved in `state:<id>.refused` (at most 100), and is excluded on every side afterwards. Saving the profile clears the list. Status exposes `refused`, and Settings and the popup show a notice.

Validation on the final code:

- 62 tests pass. `npm run check` was not run because `node_modules` is absent.
- The browser harness is now in `test/e2e/` (see `test/e2e/README.md`). Headless Brave 159 passed 24 of 24 scenarios and Firefox 162 passed 19 of 19; five scenarios need a service worker and are Chromium only. The Nextcloud API in these runs is an emulation, and the native permission prompt is pre-granted.
- Each second-round scenario fails on the build from before this round.
- Unit tests now run with `node --test "test/*.test.js"` (or `npm test`), because a bare `node --test` would also load the harness under `test/`. The seeded two-device WebDAV fuzz is `node test/fuzz/webdav.mjs` and passed 2,000 of 2,000 runs with injected faults. After the move to `test/e2e/`, the full browser run passed again in both browsers.
- Against the live Nextcloud 35.0.4 test account, 30 of 30 checks passed using the real sync code with a fake browser. Test data was removed and the lock is free.
- Both packages in `dist/` were rebuilt from the final code.

Still open:

- Each refused URL costs one failed sync before it is excluded, and a 400 for a reached limit or missing permission was not triggered on the live server.
- A first Nextcloud sync is slow: about 1.6 seconds and two sequential requests per new bookmark on the test server, under the account lock.
- A worker stopped mid-sync by a browser exit or crash leaves the Nextcloud lock held until the server expires it. Expiry on a real server is untested.
- An interrupted bidirectional reorder can push the half-finished browser order to the server. No bookmarks or titles are lost.
- A new copy placed before the original in one folder becomes the synced copy. Telling them apart needs stored browser IDs.
- Every deletion makes a backup, so five small deletions push out a large deletion’s backup.
- An unpacked Chromium installation keeps its old worker after the files are replaced until Reload is pressed. A packaged update was not tested.
- Quill does not probe for WebDAV servers that ignore `If-Match`, and a 101st device publishing tabs would still fail the file check.
- Whether a manual sync longer than five minutes survives in Chromium is untested.

Next step: decide between faster first Nextcloud syncs and stored browser IDs for duplicate handling.

## Settings redesign, 2026-12-29

Settings is rebuilt as one column of three numbered steps, with profiles as tabs, a status card, and a sticky save bar.

- The status card shows a state pill, the last sync, the bookmark count, shared tabs, other devices, and the next scheduled sync. The background supplies `bookmarks` (kept as `bookmarkCount` in `state:<id>`), `tabsPublished`, and `nextSync` (from the alarm) in each status.
- A System, Light, and Dark switch stores the choice in `localStorage` under `theme`. `theme.js` applies it before each page paints, and the popup follows it.
- Each setting has a “?” button. `help.js` holds the descriptions and shows one on hover, focus, or click.
- Chromium sets a 75% body font size on extension pages, which had shrunk the form controls. `ui.css` now resets it.
- The page must tolerate a status without the new fields: an unpacked Chromium installation can pair new pages with the previous worker until Reload is pressed.

All 62 unit tests pass. With the new `theme-help` scenario, Brave passed 25 of 25 and Firefox 20 of 20. The harness now scrolls a control to the middle of the window before Firefox clicks it, because the save bar can cover a control at the bottom edge.

## Sync on bookmark change, 2026-12-29

The background now syncs a profile about five seconds after a bookmark inside its browser folder is created, changed, moved, or removed.

- `bookmarksChanged` in `background.js` walks up from the changed folder and matches profile folders, so a change elsewhere in the browser starts nothing.
- Each change restarts the five-second wait, so a burst makes one sync.
- Receive-only and paused profiles are skipped.
- A change seen while a profile is syncing queues another sync only if that sync fails or the browser folder then differs from the recorded base, so a sync’s own writes do not start one but an edit made during a slow upload is sent.
- A sync that starts for a profile cancels its waiting timer, so Sync now is not followed by a second sync. Saving or removing a profile cancels the timer too, and the timer rechecks the profile when it fires, so switching to receive-only cannot delete a just-added bookmark.
- Bookmark syncs for one Nextcloud account take turns, because the account has one lock. Moving a bookmark between two profiles on one account used to fail the second sync with HTTP 423.
- The timer does not survive a stopped worker. The scheduled sync is the fallback.

63 unit tests pass. With the `sync-on-change`, `sync-on-change-races`, and `sync-on-change-move` scenarios (the last two came from a review that reproduced the three cases above), Brave passed 28 of 28 and Firefox 23 of 23.

Suggested and not built: change preview before a first sync or deletion review, a restore button for backups, a test-connection button that also probes `If-Match` support, faster first Nextcloud syncs, sync at browser start, and keeping a large deletion’s backup when small ones follow.

## Seven features, 2026-12-29

Built by sub-agents on the local branch `more-features` and checked one by one.

- **Change preview.** `previewSync` (`sync.js`) runs a sync up to its first write and returns per-side lists of added, removed, moved, and renamed bookmarks (`preview.js`). The `preview` message runs it without cache, lock, or stored state. Settings has a Preview changes panel, and the deletion review lists the bookmarks when the dry run produces the pending review’s token.
- **Restore.** `restore.js` and the `restore` message add back what a backup holds and the folder lacks. It drops restored items from the stored base first, so the next sync does not delete them again. It is refused for receive-only profiles, a pending review, or an unfinished journal.
- **Test connection.** `connection.js` and the `testConnection` message check the form’s settings without saving. The conditional-write probe uses `<file>.quill-probe-<uuid>` and always tries to delete it. On Nextcloud the deleted probe stays in the Files trash.
- **Sync at browser start.** `onStartup` syncs each unpaused profile ten seconds after `restoreSchedules`. `onInstalled` does not.
- **Faster Nextcloud adds.** `NextcloudBookmarks.createAll` adds new bookmarks with four requests in flight after folders are created one at a time. A folder that gained two or more bookmarks always gets the `childorder` PATCH, because parallel creates can tie on position. On the test server 100 new bookmarks went from 164.5 to 56.9 seconds.
- **Protected backups.** A backup from an approved deletion carries `reviewed: true`. `limitBackups` keeps the newest backup and drops reviewed ones last. Status exposes `reviewedBackups` (stored as `reviewedTimes`).
- **Remembered synced copy.** For Nextcloud profiles the stored base carries browser IDs, and `BrowserBookmarks` takes it as a fourth argument, so the copy managed at the last sync stays managed while it is in its folder. WebDAV bases hold no IDs.

The account queue in `background.js` is now `turns`, keyed by Nextcloud account or profile ID, and previews and connection tests take a turn too. `fix08-keepalive` uses a 1.6 second fixture delay, because the faster adds finished its sync in under a minute.

Validation on the combined code: 104 unit tests, fuzz 2,000 of 2,000, Brave 32 of 32 scenarios, Firefox 26 of 26 (six are Chromium only), and 16 of 16 live checks against Nextcloud 35.0.4 with a simulated browser. Not verified: `npm run check`, native permission prompts, restore on a Nextcloud profile in a browser, and sync at start in Firefox beyond its unit test.

Still open: skipping the per-bookmark lookup would roughly halve Nextcloud requests but relies on server behaviour only read in source; an interrupted first sync has no remembered copy yet; removals and per-folder ordering on Nextcloud are still sequential; and the earlier items on lock expiry, interrupted bidirectional reorders, unpacked Chromium reloads, and servers that ignore `If-Match` during sync (Test connection now detects them, sync does not).

## Review of the seven features, 2026-12-29

An independent review reproduced four defects and one portability issue. All are fixed on `more-features`.

- **Test connection could delete a file it had not created.** The probe now reads its random address first and writes only if that answers 404. After creating the file it confirms the sync file is unchanged and that the probe address returns this run’s unique content before writing again. It deletes only content it has read back as its own, with `If-Match` when the ETag is strong, and sends no DELETE after a refused creation. Remaining worst case: a server that answers 404 for the probe address, routes writes there to the sync file, and ignores `If-None-Match` can still have the sync file overwritten once; the test detects and reports it.
- **Test connection accepted an empty file for a receive-only profile.** It now applies the sync’s requirement and message. It still cannot see a profile’s sync history, so a previously synced profile whose file has vanished passes as a first sync would.
- **Restore could write into a folder chosen after the dialog opened.** The dry `restore` message returns a token over the profile’s scope and direction, the backup, and every addition (`planToken` in `model.js`, shared with the deletion review). `apply` must carry it, and a mismatch writes nothing.
- **Preview missed Nextcloud renames outside the selected folder.** `NextcloudBookmarks.outsideRenames` looks up each bookmark to be added (at most 100, four at a time, about 30 seconds) and the plan carries `server.elsewhere = { total, items, unchecked }`.
- **`Map.groupBy` is replaced with a loop.** An audit found no other API beyond ES2023 or the minimum browsers. Chromium 120 to 123 name a timeout `AbortError`, which `connection.js` now accepts.

Validation: 121 unit tests (including the new `test/connection.test.js`), fuzz 2,000 of 2,000, Brave 33 of 33 and Firefox 27 of 27 browser scenarios, and 8 of 8 live checks of the reworked connection test and preview against Nextcloud 35. The probe’s safety branches are covered by unit tests only, because the live server behaves correctly. `npm run check` now passes. Its first run found one error, a tuple parameter in `connection.js` given a plain string array, which is fixed.

Open decision: on a first sync, an address that already exists elsewhere in the Nextcloud account is renamed to the browser’s title. Keeping the server’s title instead would match the existing server-title preference.

## Nextcloud keeps an existing title, 2026-12-29

The owner decided the open question above. Adding a bookmark whose address already exists elsewhere in the Nextcloud account no longer renames it there.

- `createBookmark` attaches the existing bookmark and leaves its title for addresses this sync is adding (`nextcloud.added`), and reports the title in `nextcloud.existing`. After the server write, `syncBookmarks` applies those titles to the target, so a bidirectional profile renames the browser copy in the same sync and the base records that title.
- A send-only profile keeps the browser title and marks the base node `kept: true` while the titles differ, so later syncs do not retry the rename.
- A rename is the same browser bookmark ID with a different title (`editedUrls`). It still wins in every folder of the account.
- The journal gains `pending.titles`, so a retry after an interruption knows whose title to leave alone.
- The preview’s lookup is now `titlesElsewhere`, and the plan carries `server.kept`.

Still able to change a title elsewhere in the account, by existing rules: a duplicate taking over after the synced copy is deleted; a first sync where the synced server folder itself already holds the address under another title; and, on send-only, a server-side rename of a bookmark without a recorded difference.

Validation: 129 unit tests, a clean `npm run check`, fuzz 2,000 of 2,000, Brave 33 of 33 and Firefox 27 of 27 browser scenarios, and 15 of 15 live cases against Nextcloud 35. The live lookup returns nothing for an address that is only in the Bookmarks trash, so a re-added bookmark takes its new title; Nextcloud reuses the trashed record, whose trash entry then shows the new title too.
