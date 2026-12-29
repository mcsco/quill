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
