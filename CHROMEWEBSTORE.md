# Chrome Web Store Listing — Keepass Cat

> Last Updated: 2026-11-29
> Single source of truth for the Chrome Web Store (and, where noted, Firefox AMO) listing.
>
> **Maintenance:** update this file whenever `scripts/manifest.ts` gains or loses a
> permission, whenever store-facing copy changes, and when a release adds a row below.
> Review status is deliberately **not** tracked: the developer dashboard is the
> authority and a copy here only goes stale. The packaged zips are built by CI from
> the extension output only, so this file is never shipped to the stores.

## Store Listing

**Extension Name** [REQUIRED]
Keepass Cat

**Short Description** [REQUIRED]
Open-source KeePass extension: kdbx database, one-click autofill, full password management (add, delete, edit). Self-hosted, secure.

> Exactly 132 characters — Chrome's hard limit. Any edit must *replace* text; appending will
> fail the upload. Must match `manifest.description` in `scripts/manifest.ts:37`.

**Detailed Description** [REQUIRED]

Keepass Cat connects your existing KeePass database to your browser. It opens the .kdbx file you already use — from your own WebDAV server, or straight from your computer in Chrome — and fills your logins as you browse. There is no Keepass Cat account and no server of ours: your database stays where you put it.

What it does

One-click autofill fills the username and password for the site you are on, and handles two-step logins where the password is asked for on a second page.

Four levels of URL matching rank the entry that fits the current site, with an optional regular expression when a site needs a looser or stricter rule.

Full entry management: create, edit and delete entries and groups, change passwords with the built-in generator, add custom fields, and store OTP secrets (otpauth://) with one-click codes and a countdown.

Local database file, in Chrome: point the extension at a .kdbx file on disk and changes are written straight back to that file. If another program changed the file in the meantime, the save is refused instead of overwriting it.

Your data stays yours: no analytics, no tracking, no advertising, and never a copy on our servers.

How to use it

1. Open the extension and choose your database: connect a WebDAV account, or, in Chrome, pick a .kdbx file from your computer.
2. Enter the master password, and the key file if your database uses one.
3. Browse to a site and click the matching entry, or press Ctrl + Shift + Space to fill the single best match.
4. Edit entries in the popup; changes are saved back to your database.

Privacy and permissions

The extension reads the current page only to find login fields and to match the site against your entries. It asks for access to pages so it can fill forms on whichever sites you choose to use it with. Nothing is sent to the developer and there is no telemetry.

Support

Questions and bug reports: https://github.com/helloworldbugs/keepass-cat/issues

**Category** [REQUIRED]
Productivity

**Single Purpose** [REQUIRED]
Autofill and manage the passwords stored in the user's own KeePass database.

**Primary Language** [REQUIRED]
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|---------|------|---------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `src/assets/icons/exported/128x128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 or 640×400 | 🟡 Verify | in dashboard |
| Screenshot 2 [RECOMMENDED] | 1280×800 or 640×400 | 🟡 Verify | in dashboard |
| Screenshot 3 [RECOMMENDED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 4 | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 5 | 1280×800 or 640×400 | ⬜ Not created | |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Not created | |
| Marquee Promo Tile | 1400×560 | ⬜ Not created | |

<!-- Status options: ⬜ Not created | 🟡 Needs update | ✅ Ready -->

### Screenshot Notes

Screenshots live only in the dashboard — they are not in this repository, so they drift
silently when the UI changes. Worth showing, in order: the entry list with matches for the
current site; the unlock screen; the editor with the password generator and OTP field; the
settings page with the database providers.

Every new feature that changes the popup (for example the local-file sync button) is a
reason to re-check the screenshots.

## Permissions Justification

<!-- Every permission in manifest.json needs a justification. The review team reads these.
     Be specific about WHY and WHICH user-facing feature, or the submission is rejected. -->

| Permission | Type | Justification |
|------------|------|---------------|
| `storage` | permissions | Stores the user's settings and the locally cached database. The cache is encrypted; the master password is never stored in plaintext. |
| `clipboardWrite` | permissions | Copies a password or a one-time code to the clipboard when the user clicks the copy button. Nothing is read from the clipboard. |
| `alarms` | permissions | Runs the periodic cleanup that expires remembered secrets and clears the clipboard after the user's chosen delay, so a copied password does not stay on the clipboard forever. |
| `notifications` | permissions | Shows a short system notification for actions that finish outside the popup (for example a one-time code copied by the keyboard shortcut), then clears it automatically. |
| `activeTab` | permissions | Reads the visible tab as an image so the user can scan an otpauth QR code from a web page into an entry. Granted by the toolbar click that opens the popup, which is exactly when the scan can run. |
| `tabs` | permissions | Reads the URL of the active tab to rank entries against the current site and to update the toolbar badge. Also used to message the content script in that tab. |
| `webNavigation` | permissions | Enumerates the frames of the active tab so autofill and one-time-code filling also work inside iframes. No navigation data is stored or transmitted. |
| `scripting` | permissions | Injects the fill routine into the page the user triggered, including frames. Runs only on the user's action (click, keyboard shortcut or toolbar button), never in the background on its own. |
| `offscreen` | permissions | Chrome only. The Manifest V3 service worker has no DOM, so the clipboard can only be cleared through a small offscreen document. Used solely for that. |
| `https://*/*`, `http://*/*` | host_permissions | The extension fills logins on arbitrary sites the user visits, and the database may be hosted on any WebDAV server. Matching happens locally against the user's entries; page content is never transmitted anywhere. |

Firefox build note: the MV2 manifest merges the host permissions into `permissions`,
because Firefox cannot prompt for per-site access after a user gesture. The justification
above is the same for AMO.

## Privacy & Data Use

<!-- Maps to the CWS data-use disclosure form. Must match what is already declared in the
     dashboard — verify before changing an answer, and keep the two in sync. -->

### Data Collection

**Does the extension collect user data?** Yes — only within the user's own device and their
own database server; nothing is sent to the developer.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | Yes | Only to the WebDAV endpoint the user configures (or not at all when the database is a local file) | Storing and autofilling the credentials in the user's own KeePass database | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | Yes — the current tab's URL, in memory | No | Ranking the user's entries against the site being visited, and the toolbar badge | No |
| User activity | No | No | — | No |
| Website content | Yes — form fields on the page where the user triggers a fill | No | Locating username/password inputs to autofill them | No |

No analytics, no crash reporting, no advertising identifiers, and no developer-operated
server of any kind.

### Data Use Certification

- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
https://github.com/helloworldbugs/keepass-cat/blob/main/PRIVACY.md

<!-- Keep PRIVACY.md in step with the table above. The 1.2.1 review was blocked because a
     newly added permission had no rationale; a mismatch between this file, PRIVACY.md and
     the dashboard costs days. -->

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
helloworldbugs

**Contact Email** [REQUIRED]
alive13460@gmail.com

**Support URL / Email** [RECOMMENDED]
https://github.com/helloworldbugs/keepass-cat/issues

**Homepage URL** [RECOMMENDED]
https://github.com/helloworldbugs/keepass-cat

## Version History

<!-- Most recent first. CI adds the tag, the release and the store upload automatically
     when `package.json` version is bumped on main; add the row here in the same change. -->

| Version | Date | Changes |
|---------|------|---------|
| 1.6.1 | 2026-12-24 | External Access is now allocated per client: 分配凭据 gives each credential its own port, a one-time never-expiring pairing code, a fixed permission scope set and group restriction. Each credential has 连接 / 断开 / 重连 buttons; an unexpected drop retries with a 2s/5s/10s/30s backoff, per-client connection state and error are shown, and the list offers copy guide, revoke and delete. Removed: the single global port, token lifetime, rate limit and the waiting-for-bridge line; old external-access data is cleared on upgrade (re-pair). The copied MCP guide was rewritten and blind-tested five times to work for any MCP client: command/args/env spec, a JSON example, ready-to-paste Windows and macOS/Linux commands; the bridge script 1.1.0 keeps one token file per port and answers unknown MCP methods with -32601. Login forms inside an open shadow DOM are now detected, filled and captured |
| 1.6.0 | 2026-12-23 | Password save prompt after login: a submitted login form is compared with the vault - a password no entry has offers "Save password?" (with the group to save into), a different password for the same username offers "Update password?". The badge flashes for 15 seconds, the card's Edit button opens the normal entry editor prefilled (or the existing entry), and the match list refreshes after a save or update. Works for login forms in iframes and Google's form-less two-step sign-in. Fixes: choosing "remember forever" could lose the remembered key when two key stores were created at once (Session expired on the next edit), and a fresh popup without a usable key now asks to unlock instead of showing a cached list it cannot edit |
| 1.5.2 | 2026-12-04 | WebDAV saves are now conditional: when another device saved since the database was loaded, the server refuses the upload and the extension merges the two versions instead of overwriting, so neither side's changes are lost. Refreshes use the server's own ETag (including ownCloud/Nextcloud's OC-ETag) and get a 304 after a save or an unlock instead of re-downloading and re-decrypting the file. Argon2 key derivation now runs in a worker, so the popup no longer freezes for several seconds while an entry is opened or saved, and its result is reused for the same file version |
| 1.5.1 | 2026-11-29 | The cached vault copy is no longer written to disk outside "remember forever", is refused when read in any other mode, and is removed the moment that mode is switched off - an older build's copy could otherwise be displayed without the master password. WebDAV: changing a server's password and adding it again no longer creates a second row that leaves the selected database pointing at a removed server; duplicate server rows are collapsed, and the selection is cleared when its server is deleted |
| 1.5.0 | 2026-11-25 | External Access: local AI tools (CodeX, Claude Code, DeepSeek Harness) can read from the unlocked vault through a local MCP bridge, off by default and configured once in a new settings tab. Pairing uses a one-time 15-minute code so the long-lived token never appears in the chat; scopes (groups / entry metadata / current OTP codes / passwords+notes), an optional group allow-list, a 7/14/30-day token lifetime (1h-30d), per-client revoke that takes effect immediately, a 60/min rate limit and a 500-entry audit log bound every request. OTP only ever returns the current code, never the secret. The page shows the live connection in real time and the bridge waits briefly for the extension to reconnect instead of failing |
| 1.4.11 | 2026-11-24 | A page using a third-party widget frame such as Cloudflare Turnstile no longer matches that widget's own saved login: frames now count for matching, the popup list, the badge and the shortcut only when they actually hold a fillable username or password field, so the badge and the popup agree again. The recycle bin row now stays visible even when every entry lives in sub-groups, and an internal error path and two pieces of dead code are cleaned up |
| 1.4.10 | 2026-11-12 | Searching the database leaves the recycle bin out entirely: it is not searched, and its row is hidden while a term is in the box, so it can no longer show a count that has nothing to do with the query. When a search matches nothing, both the database view and the match list now end with a "No matching entries." strip, drawn with the same floating bar as the status toast so the popup does not grow |
| 1.4.9 | 2026-11-12 | Recycle bin polish: deleted entries keep the normal row (only restore and permanent delete replace the action buttons), a deleted group opens to show what it still holds and its entries can be restored one by one, a closed group stays closed after a delete instead of springing open, the bin's count updates as soon as a group lands in it, and every row lines up with its group name and keeps the hover slide. Searching now opens the parents of a match, a save reports for one second before returning, and a custom field that fails validation blocks the save with the reason instead of being silently dropped |
| 1.4.8 | 2026-11-12 | The database view is a real group tree: sub-groups open in place, entries line up under the group that owns them, a group with a single child opens itself, deep nesting scrolls sideways, and groups are created from the "+" on the row they belong under. Deleting an entry or a group now moves it into the database's own recycle bin, where it can be restored to the group it came from, opened to look inside, or deleted for good; the bin row sits under a collapsed group, deleted items never match pages, and a setting in Advanced Settings turns the whole thing off. The entry screen's top bar only returns when the Back label itself is clicked |
| 1.4.7 | 2026-11-10 | Saving an edited entry now keeps the previous version in its history, the way KeePass does, so a plain edit can be undone too; an unchanged form adds no snapshot. A two-step sign-in no longer copies the OTP (and shows its notice) twice: the guard looks 30 seconds back instead of 8 |
| 1.4.6 | 2026-11-06 | Editing an entry and pressing Back returns to the same place: the match list keeps its scroll position, and the database view keeps its scroll, its expanded groups and an active search with the same filtered results. Login forms hosted in an iframe, such as email.163.com's dl.reg.163.com form, now fill both fields: the icon and page-load autofill match the frame's own URL, a hidden decoy password input no longer makes the real login field look like a sign-up form, and the popup list and badge include entries that match an embedded frame |
| 1.4.5 | 2026-11-05 | OTP scanning reads every QR code on the page, not just one: each otpauth code is decoded from its own element crop, and a page with several of them offers a picker (issuer and account) instead of silently using one; the history menu's Current version row shows the entry's creation time when it has no earlier versions; the copy-password icon is an upright key; entry action buttons are vertically centred in the taller match rows |
| 1.4.4 | 2026-11-04 | Row polish: the five action buttons only appear while hovering an entry, and a long title otherwise gets the full row width; the Open URL button is muted and inert for regex:/empty values and opens a scheme-less host over http; some row separators no longer disappear; the back chevron is aligned with its label; the custom-fields and URL hints are now small tooltip icons |
| 1.4.3 | 2026-11-03 | Edit-screen hover feedback: Save fades to 0.7 like the other primary buttons, the back label nudges 3px left and now reacts across the whole bar's back-click area, and the history/expiry dropdown triggers get a quiet hover pill (their duplicated styles now share one rule) |
| 1.4.2 | 2026-11-03 | Entry history: browse a password's past versions with the fields each one changed, preview a version read-only with the password in clear, then restore it (the replaced state is kept, so the restore can be undone) or delete it - either action only takes effect on Save. Expiry gets one-click presets in the footer (never / now / 1 week ... / custom) and expired entries are skipped by default and marked where they still appear. The edit screen keeps expiry and Delete in a bar pinned to the bottom and its back label is just "Back"; settings headings are smaller and the stored-data panel is gone |
| 1.4.1 | 2026-11-03 | Fill from a key button inside login fields, with a list when a page matches several entries and a switch to turn it off; the toolbar icon carries a red cross while the vault is locked; choosing an entry clears the field it does not fill; the count badge uses the browser's own text colour again |
| 1.4.0 | 2026-11-02 | Create a local database from the settings page (KDBX4 + Argon2, optional key file) and change a local database's unlock password, adding, swapping or dropping its key file; create a key file in the extension or import one; the local-file and key-file lists are tables with a status or type column. First-run users are sent to a rewritten guide that explains KeePass and offers either a new local database (with a note where the browser cannot write local files) or their existing .kdbx. Fixes: only a copied password arms the clipboard timer, and local-file errors are translated |
| 1.3.3 | 2026-10-29 | Entry rows slide in on hover again, eased over a quarter of a second; the 1.3.2 hover fix had left the slide unanimated, which read as a jump |
| 1.3.2 | 2026-10-28 | Local files: add and keep several .kdbx files at once, each with its own name, remove action and remembered password; a file added by an earlier version is migrated on first open without losing it. The .kdbx picker only offers .kdbx, and the key-file dialog only .key/.keyx. A provider's database list folds away when its switch is off |
| 1.3.1 | 2026-10-28 | Unlock screen: slider with tick marks and a value bubble, larger keyfile picker with a "No keyfile" row, keyfile icon turns gold when one is chosen, password field focused on open; clipboard timeout offers 15 s / 30 s / 1 min / 3 min / 5 min / 10 min with a per-copy alarm; entry rows no longer clip descenders and are more compact; the WebDAV action cells no longer wrap; the username clipboard notice is translated |
| 1.3.0 | 2026-10-26 | Local .kdbx file backend (Chrome only); default autofill shortcut shown in settings; switching a database provider off now forgets its cached secrets; groups identified by UUID |
| 1.2.3 | 2026-10-26 | Rebuild the view from the saved database instead of a re-download; empty groups stay visible; skip the download when the database is unchanged |
| 1.2.2 | 2026-10-23 | See the GitHub release notes |
| 1.2.1 | 2026-10-21 | See the GitHub release notes — resubmitted after adding privacy justifications for `offscreen` and `activeTab` |
| 1.2.0 | 2026-10-21 | See the GitHub release notes |

## Review Notes

<!-- For our records and for the agent; not published. -->

### Known Issues / Limitations

- The local-file backend is Chrome only: Firefox has no File System Access API, so the
  provider reports no databases there and the section is hidden.
- Writes to a local file are refused when the file changed on disk since it was loaded.
  Editing the *same* entry in two clients is last-writer-wins — KeePass has no field-level
  merge either.
- The Firefox build is Manifest V2 on purpose: MV3 support there is still poor.
- The popup is capped at 600px wide by Chrome.

### Rejection History

| Date | Reason | Fix Applied | Resubmitted |
|---------|------|---------|
| 2026-10-21 | `1.2.1` appeared published but the review stalled: the newly added `offscreen` and `activeTab` permissions had no privacy-practice rationale, so "Submit for review" stayed disabled | Rationale added in the dashboard for both permissions | 2026-10-21 |

### Pre-Submission Checklist

- [ ] `package.json` version bumped (and `scripts/manifest.ts` + `package-lock.json` with it)
- [ ] `manifest.description` unchanged since the copy above was written, or updated here too
- [ ] Every `permissions` / `host_permissions` entry has a row in the table above
- [ ] `PRIVACY.md` still matches the data-use table
- [ ] Store screenshots still show the current UI
- [ ] Release notes read correctly (CI generates them from commit subjects)
