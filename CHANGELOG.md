# Changelog

What changed in each release, and why it mattered. Newest first.

Versions follow [semantic versioning](https://semver.org/), loosely: a minor
bump may still change behaviour you relied on. Anything that does is called
out under **Changed** or **Upgrading**.

## 1.2.0 — 2026-12-25

A second audit of the whole console, and the repair that followed it. **If
anyone but you can reach the console, or you have viewer accounts, update:**
a viewer could read the console's own secrets through Files, and one request
from somebody not signed in could stop it. Everything found is in
[docs/AUDIT-2026-12.md](https://github.com/mexhi-byte/eznas/blob/main/docs/AUDIT-2026-12.md),
with what is still open and what has not been proven on a real NAS. The
fixes were run against the mock, the unit tests and the browser test.

### Security

- **Stored NAS credentials are sealed one by one and tied to their server.**
  Each API key and account password has its own key and nonce (AES-256-GCM),
  and a sealed value copied onto another server or field is refused. Records
  from earlier versions are upgraded when the console starts.
- **An optional lock.** Settings → Security can seal the stored credentials
  with a passphrase that is kept nowhere. After a restart the console is
  locked — no NAS access, no notifications — until an administrator enters it.
- **The encryption key can live away from the data it protects**
  (`EZNAS_KEY_FILE`, for example a Docker secret). A placeholder or very short
  `SESSION_SECRET` is refused on a new install and warned about on an old one.
- **An API key is no longer sent over a link nobody checked.** A server reached
  over plain `ws://`, or over `wss://` without a saved certificate, has to be
  accepted explicitly; TrueNAS revokes keys it sees over plain HTTP.
- **"Replace the key"** makes a new API key on the NAS, proves it works, and
  only then removes the old one. **"New encryption key"** re-seals everything
  the console stores. The console shows whose key it holds, warns when it is
  root's, and raises a notice two weeks before a key expires.
- Webhook addresses, ntfy topics and Telegram tokens are encrypted at rest.

- **A viewer could download the console's own secrets through Files.** A
  viewer with no folders assigned — the default — could open
  `/mnt/<pool>/eznas/eznas.env` and the files under `data/`: the secret that
  signs sessions, the stored API keys and their key, every password hash. That
  is enough to become an administrator. App passwords under `/mnt/.ix-apps`
  were readable the same way. Viewers are now refused the console's folder,
  its state files by name, and `/mnt/.ix-apps`, checked against where a path
  really leads.
- **One malformed request could stop the console**, from anybody who could
  reach its port, without signing in: `GET //`, a broken `Host` header, or a
  WebSocket upgrade to the same. Address parsing can no longer take the
  process down, and an error nothing caught is logged instead of fatal.
- **Search could run a command on a NAS whose shell is bash in a non-UTF-8
  locale.** The filter for control characters did not cover the bytes of an
  ordinary character such as `£`, which that shell's line editor acts on.
  Nothing a person typed is typed into the NAS any more: commands are sent
  encoded, and the line that marks one as finished is different every time,
  so output cannot fake it.
- **A second factor could be replaced or removed with only a session**, and a
  code could be used twice. Setting up, moving or turning off 2FA now takes
  the password or a current code; a code works once; wrong guesses are
  limited; turning 2FA on or off ends the account's other sessions.
- **The sign-in limit could be walked around** with a forged
  `CF-Connecting-IP` or `X-Forwarded-For` header behind a proxy, and signing
  in to one account reset the count for another. The limit is now per account
  as well as per address, and only the hop the proxy added is believed.
- **Signing out only cleared the cookie.** A copy of it kept working for up to
  twelve hours. Signing out now ends the session on the server.
- **Creating an account without saying which kind made an administrator.** A
  missing or misspelt role is now refused.
- **A scoped viewer could list file names outside their folders** by searching
  through a symlink. Search and the permissions view now check where the path
  really is.
- A viewer's search could stall the console for everyone; it is now bounded on
  the NAS and stops when the browser goes away. Recovery codes are longer and
  salted. Webhook addresses, Telegram bot tokens and ntfy topics are encrypted
  in `settings.json`. A console account is deleted only with its name typed
  back, checked on the server. App links from the NAS are opened only when
  they are `http` or `https`.

### Fixed

Found by running every feature against a real TrueNAS 25.04.2 (see
docs/AUDIT-2026-12.md, "Live test"):

- **Uploads, previews and downloads failed on a NAS with a self-signed
  certificate**: the pinned socket was never used, and the upload token was
  sent as `Bearer` where the NAS wants `Token`.
- **Replacing a failed drive failed** with "Disk 'sdd' not found": the NAS
  wants the drive's identifier, not its device name.
- **"This drive is not empty" never fired on a real NAS**: partitions are only
  reported when asked for (`join_partitions`).
- **App logs and app shell opened a shell on the NAS itself.** The NAS ignores
  a free-form shell command; both now use what it provides (its log stream,
  and `docker exec` by app and container).
- **The terminal started at 0×0**: the first size the page sends was lost.
- Creating a cloud credential echoed the secret key back to the browser.
- Folders showed `keyFormat: "null"` and no "referenced" size; the memory chart
  drew 100% for seconds the NAS was off; raw ZFS errors on rollback and on
  deleting a snapshot with clones are now plain sentences.
- A file name with a double quote can be uploaded.
- A scoped viewer asking for another folder's recycle bin is refused; viewers
  no longer see the certificate pin or what the API key may do.
- Sign-in rows in the audit log carry the name that was tried.
- The console starts from any working directory, and a build run from source
  calls itself "source", not "demo".


- **The recycle bin always opened empty**, so nothing deleted could be put
  back or purged from the console. It opens from its row, restores to the
  place it reports, and no longer renames a file whose own name ends in a
  timestamp.
- **"The NAS is not answering" was never mailed on a single-NAS install**: the
  notice was dropped when the NAS came back, before it was sent. What is owed
  is now delivered. A delivery that fails is tried again — after a minute,
  then less often — for a day. Clearing the list no longer sends everything
  in it again; a drive whose error counters return to zero is reported anew
  when they rise; stopping, restarting or updating an app from the console is
  not reported as "app stopped", and one that does not come back is.
- **Running `install.sh` on a NAS where EzNAS was installed as a Custom App
  made every saved server unreadable**, and printed a password that did not
  work. The script now recognises a data folder that has been used: it writes
  no password and no new secret, and refuses to take over a container that
  TrueNAS manages.

  **If this already happened to you** — saved servers stopped connecting after
  you ran the script — remove the `SESSION_SECRET` line from
  `/mnt/<pool>/eznas/eznas.env` and run the script again. API keys you
  re-entered in between will need entering once more.
- **An account with 2FA could not sign in at all once the console's secret
  changed** — recovery codes included. Recovery codes now work when the
  authenticator secret cannot be read.
- **Restoring a backup could replace working credentials with unreadable
  ones.** A backup always carries the key in force; a restore checks that
  everything in it can be read before it writes anything.
- **"Update to vX" in the console could not work**, and a failed build left a
  broken console. It now checks out the real release tag, builds beside the
  running copy and swaps only when the build succeeds.
- **Installing a TrueNAS update promised a restart that never happened.** It
  restarts when you say so, says so when it will not, and is confirmed against
  the version the NAS is actually offering.
- **Editing a network interface deleted every address but the first.** Other
  addresses, IPv6 included, are kept. The countdown after a network change
  survives a reload and shows even when the NAS's address moved.
- **Hot spares were shown as failed** and offered for replacement, and NVMe
  and SSD drives went red at normal temperatures.
- **The snapshot list stopped at 500, sorted by name**, so whole datasets had
  no snapshots to roll back to. Every snapshot is listed, newest first, with
  its date and time. Editing a snapshot schedule no longer resets "skip when
  empty" or its hours.
- **A failed SMB share creation left half a share**, and the retry said the
  name was taken. It is checked before it is created and undone if a later
  step fails.
- **Deleting or moving many items** was one shell session each and one long
  request; a large copy was cut off at 30 seconds. It is one session, runs to
  the end, and reports progress.
- **Uploads overwrote silently, could stall for ever and landed owned by
  root.** The server refuses a name that exists unless told to replace it,
  gives up on a stalled upload, and hands the file to the folder's owner.
  Uploads and previews work on a server added as `ws://`.
- **The setup wizard kept running after it was closed.** It can be stopped,
  survives a dropped connection, and can be run again to finish.
- A failed job stays on screen until dismissed. A removed server no longer
  strands a browser that had chosen it, and a default server can be set. Home
  no longer says "healthy" before the NAS has answered. The bell's count
  matches what it opens onto. Stripe capacity counts every drive. NFS refuses
  `192.168.1.256` and networks that are nearly everything. Restart restarts an
  app instead of redeploying it. The catalog says how many apps it is showing.
  Pools, disks and apps with spaces in their names work. State files that
  cannot be read are kept aside instead of written over. `npm run dev:server`
  starts; `npm start` reads `.env`.
- **With the NAS off, pages no longer come up empty.** Each says "The NAS is
  not answering", gives the reason and offers Retry, and a banner across the
  console stays until the NAS answers again.
- Replace disk: a member the NAS can no longer read is shown with the serial,
  model and size the console last saw behind it, marked as remembered.
- A restart or shutdown asked for from the console is no longer reported as
  the NAS not answering.
- A small upload no longer waits on a job that changed nothing. Exporting the
  key of a passphrase folder is refused in a sentence. Permissions name the
  people behind numeric entries. Search takes a single 中 or £. A schedule
  that skipped says nothing changed. Read-only off puts a share back on its
  preset. A share whose pool is disconnected says so. Apply with nothing
  waiting, and Update with nothing newer, are refused. A refused cloud key is
  reported as the account. A write sent to a read-only address is no longer
  answered as the read.
- Encrypted folders are listed on Backups & checks again, and a locked folder
  is shown as locked: a real TrueNAS only says so when asked in full.

### Added

- **Import a pool** on the Pools page: pools on the drives that are not in
  use (disconnected here, or moved from another machine) can be brought back.
- **Choose the pool for apps** from the Apps page when the NAS has none set.

- **A mail server for the console itself** (Settings → Notifications). With
  it, an outage of your only NAS is mailed while it lasts, instead of through
  the NAS that is down.
- **A weekly health summary**, off unless you turn it on: pools, drives, apps
  and updates in one message, through the same channels as everything else.
- **When each pool will be full**, at the rate it has been filling — on the
  Pools page and, once there is a date worth planning around, on Home. The
  console notes usage a few times a day; it needs some days before it says
  anything.
- **An audit log** of who changed what, and when.
- **A light theme**, and first-time visitors in daylight get it.
- **Signed images**: the released image is signed and carries an SBOM. The
  release build can no longer publish, every action is pinned by commit, and a
  tag has to be on `main`.
- Files can be opened and moved from the keyboard; dialogs keep focus inside
  them and Escape closes only the top one; sign-in fields are labelled. The
  terminal starts at the right size and can reconnect. Viewers no longer see
  buttons the server would refuse.
- An outage notice is followed by one all-clear saying how long the NAS was
  unreachable.
- Home: the last 24 hours of drive activity, beside processor, memory and
  network.
- A dataset can be encrypted with a key the NAS keeps. A new pool can have a
  hot spare.

### Changed

- **The recycle bin is per dataset, not per pool.** Deleting from a child
  dataset used to move the item into `.recycle` at the pool's root — a
  different filesystem, so every byte was copied and then removed. The bin is
  now `.recycle` at the root of the dataset the item is on, and a delete is a
  rename. What is already in a pool's bin still shows up, restores and empties.
- **More things ask for a name typed back, checked on the server**: building a
  pool (which also lists each drive by model and serial, and will not erase
  one that holds an old pool unless it is ticked), replacing a disk (its
  serial; a working member cannot be taken offline), removing a scrub,
  self-test, cloud, copy or snapshot schedule, running or creating a cloud
  task that downloads or mirrors, and applying permissions to everything
  inside a folder.
- Deleting a folder that is a dataset, or that has a dataset mounted inside
  it, is refused with a pointer to the Storage page.
- Disconnecting a pool keeps its shares and tasks unless asked otherwise.
  Deleting a user keeps their group unless asked otherwise.
- The installer pulls a named release by digest, keeps the previous console
  until the new one answers and puts it back if it does not, remembers its
  port, and no longer leaves the first password in `eznas.env` or
  `docker inspect`. The container runs read-only with capabilities dropped.
- `.env.example` no longer ships a `SESSION_SECRET` that works.

### Upgrading

- **A `.recycle` folder appears in each dataset you delete from**, shares of
  that dataset included.
- **Viewers lose access in Files to the console's own folder and to
  `/mnt/.ix-apps`.** That is the fix. `EZNAS_HOST_DIR` tells the console where
  on the NAS it is installed, so it can refuse that folder outright; the
  installer sets it. A Custom App install sets it in
  `deploy/truenas-custom-app.yaml` — check that it names your pool.
- **`TRUST_PROXY`** now says what kind of proxy: `1` (or `2`–`9`, the number of
  proxies in front) believes `X-Forwarded-For`; `cloudflare` also believes
  `CF-Connecting-IP`. If the console is behind Cloudflare and you had
  `TRUST_PROXY=1`, change it, or the sign-in limit will count Cloudflare's
  address.
- **Recovery codes issued from now on are longer.** The ones you already hold
  still work.
- **Setting up 2FA asks for your password first.**
- **The API changed where a confirmation was added.** A script that creates a
  pool, removes a schedule, replaces a disk, deletes a console account or
  applies an update has to send what the new console sends; the error message
  says what is missing. `POST /api/apps/<name>/start` and `stop` now answer
  with a job id.
- Node 22.15 or later when running from source.

## 1.1.0 — 2026-12-12

A security audit of the whole console, and the first thing the roadmap listed
after it: folders a viewer is confined to. **If you have viewer accounts, or
the console shares a hostname with your apps, update.** See
[docs/AUDIT-2026-12.md](https://github.com/mexhi-byte/eznas/blob/main/docs/AUDIT-2026-12.md)
for everything found,
including what is not fixed yet.

### Security

- **A viewer could run commands on the NAS through the search box.** Search
  types a `find` command into a shell on the NAS, with the query quoted — but
  quoting protects against the shell's parser, not against the terminal the
  line is typed into. A control character such as Ctrl-U erased the line and
  what followed ran as a command. Every control character is now refused in
  anything sent to the shell, and again on the finished command line.
- **A viewer could download the console's backup**, which holds the stored
  API keys, the key they are encrypted with, every password hash and the
  secret that signs sessions. Export is now an administrator's.
- **A viewer could read every app's passwords** (the app configuration
  route) and **the result of any job**, which for a dataset key export is the
  key. Both are now administrators only.
- **The root shell could be opened by a page from another port on the same
  host** — any app on the NAS. The `/shell` WebSocket now refuses an Origin
  that is not the console's own.
- **Move, rename and delete typed the NAS account's password into a
  connection that never checked the certificate pin.** The shell proxy
  already had the pin (the change proposed in #52, carried into this release);
  the command runner now has it too.
- **Changing a password did not sign anyone out.** It now ends every session
  the account has. So does demoting an administrator.
- Notification webhook addresses are no longer sent to viewers; applying a
  TrueNAS update could be confirmed with an empty request; the session cookie
  is `Secure` behind an HTTPS proxy; a tag starting with a dash is no longer
  accepted by self-update.

### Added

- **Folders a viewer can open.** Settings → People → edit a viewer → one
  folder to a line. With folders listed, Files shows that account those
  folders and the path down to them, and nothing beside them: listing,
  preview, download, search, permissions and the recycle bin are all checked
  on the server, against the path a symlink really leads to. An account with
  no folders listed behaves as before.
- **A viewer can change their own password and set up 2FA.** "Every change is
  refused" used to include those two.

### Fixed

- **Accounts with 2FA could not sign in**, and a wrong password said "Not
  signed in." The client replaced every sign-in error with that sentence, so
  the code field never appeared.
- A file whose name is not Latin-1 — Cyrillic, Chinese, an em dash — could be
  neither previewed nor downloaded.
- Clicking through folders quickly could show one folder's contents under
  another's name, with Upload aimed at the wrong one.
- A drive whose self-test ended "Completed: read failure" was shown as
  passing; one whose test was aborted by a reboot was shown as failing.
- A NAS that lost power without closing the connection looked connected until
  the operating system noticed. The connection now has a heartbeat.
- State files are written atomically, and an unreadable accounts file is kept
  rather than overwritten with a new admin.
- Snapshots of `tank/media` no longer include `tank/media2`; an NFS network of
  `0.0.0.0/0` is refused as the dialog always said it would be.
- `install.sh --uninstall` stopped halfway; `--pool` accepted a path;
  `--build` could delete an unrelated `src` folder; and the container would
  take ownership of whatever was mounted at `/data`, a whole pool included.
- `ws` updated for GHSA-37g9-w4hg-h9qr, with the build tools.

## 1.0.0 — 2026-09-16

The console does what it set out to do. A person who owns a TrueNAS box and
is not a storage administrator can install it from TrueNAS itself, be walked
from sign-in to a working Home page, set up a fresh box in one sitting, see
whether the data is safe and fix what is missing, do the everyday things, and
trust it: certificate pinned by default, its own backup a button, a browser
test on every change.

Same code as 0.7.1. The version says what the console is; the roadmap's own
gate — one run of the backup, encryption and setup flows against a real
25.04 box — was waived by the maintainer, so a wrong argument shape in one of
those shows up as a sentence in a dialog. Report it and it is a patch release.

## 0.7.1 — 2026-09-16

Housekeeping. No behaviour change.

### Changed

- The test runner and its coverage provider moved to Vitest 5, the React
  type definitions to 19.3, and the actions the release workflow uses to
  their current majors. This release is the first built by those actions.

## 0.7.0 — 2026-09-16

Safety, and a fresh box set up in one sitting. One page for what keeps the
data safe and a card on Home that says whether it is; a wizard from empty
drives to shared folders. The TrueNAS calls behind the new copies, locks and
schedules have been tested against the mock and not yet against a real box —
a mismatch shows up as a sentence in the dialog, and is a bug to report.

### Added

- **Set up this NAS**, on Home: a box with empty drives to a working home
  server in one sitting. The recommended layout is explained in usable space
  and survivable failures; then folders, people, shares, nightly snapshots, a
  monthly scrub and weekly self-tests, run in order with a line per step.
- **A layout recommendation** for the drives not in any pool, offered by the
  pool dialog's neighbour route and tested as pure logic.
- **`npm run demo`**: the console against the mock, already connected, for a
  public demo or a first look. **ROADMAP.md** says what 1.0 means;
  **ARCHITECTURE.md** is the picture.

- **Backups & checks**, one page for what keeps the data safe: scrub
  schedules, drive self-test schedules, copies off the NAS to Backblaze B2
  or S3, copies to a second pool by replication, locked folders, and whether
  the UPS service is on. Each gets the two-or-three-field version of itself;
  the full versions stay in TrueNAS.
- **"Is your data safe?" on Home.** Snapshots scheduled, each pool's last
  scrub and next, drives testing themselves, the newest copy elsewhere —
  each a fact with a date rather than a green tick.
- **Encrypted folders.** Create a folder with a passphrase, lock it, unlock
  it, export its key.
- **Time Machine** as a switch on the share dialog.
- **Back up and restore this console** from Settings → About: one file with
  the servers, their encrypted keys and the key that decrypts them, accounts
  and settings. The warning about the key file is now a button.

## 0.6.0 — 2026-09-16

The first ten minutes. Install from TrueNAS itself, sign in, and a setup
wizard takes you to a working Home page. Then groups, app logs, a NAS that
is not there to try it against, and the browser test 0.5.0 lacked.

### Added

- **Groups can be created, edited and deleted**, with members ticked by name.
  Deleting one first says which shared folders grant it access, because
  TrueNAS deletes the group and leaves those folders pointing at a number
  nobody owns.
- **Logs and a shell for every running app**, on the app's card. The browser
  sends an app name and a container id; the server builds the command.
- **A mock TrueNAS** (`npm run mock`) that answers every method the console
  calls, for trying the console without a NAS and for testing it.
- **A browser test** that signs in, walks the setup wizard and visits every
  page against the mock, on every pull request. Screenshots in the README are
  taken from the same run.

- **A first-run setup.** A console with no server asks five things in order —
  where the NAS is (guessed when the console runs on it), whether to trust
  its certificate, an API key with a link to the right page and a live test,
  the optional account password for file operations, and a summary — instead
  of an empty dashboard and a sentence about Settings.
- **The NAS certificate is shown and pinned by default.** The connection form
  looks at the certificate an address presents and describes it — who it is
  for, self-signed, valid until when — with the fingerprint underneath, and
  a switch that is on for a new server. A pinned server whose certificate
  changes is told so, and the new one is pinned only on purpose. The manual
  hex field is gone.
- **Installing an app asks the app's own questions.** The same schema-driven
  form the Configure dialog renders is shown before install, starting from
  the app's defaults, so storage paths and ports are chosen here rather than
  "afterwards, in TrueNAS".

- **Install as a TrueNAS Custom App.** Apps → Discover → Custom App, paste
  `deploy/truenas-custom-app.yaml`, change one line. No shell, no build.
- **A published image**, `ghcr.io/mexhi-byte/eznas`, for amd64 and arm64,
  built by the release workflow from every `v*` tag along with a tarball of
  the build and release notes taken from this file.
- **The container fixes its data folder's ownership on start** and runs as
  `PUID`:`PGID`, 1000:1000 unless told otherwise. Nothing to `chown` first.
- Formatting, linting and coverage in CI. Dependabot for npm, Actions and the
  base image.

### Changed

- **The server is in modules.** `server/index.ts` went from 2,453 lines to
  353; the routes live under `server/routes/` by subject, and the page files
  are named for their pages. No route changed.
- **`install.sh` pulls the published image** instead of cloning and building
  on the NAS. Install and update are each one pull. `--build` keeps the old
  behaviour and is the only mode that needs git. The host time zone is passed
  through so notification timestamps read as local time.
- **The Updates tab knows how this copy was installed.** A container is told
  to update from TrueNAS Apps or the installer, a git checkout can still
  update itself, a copied build is pointed at the release tarball.

### Security

- **The sign-in rate limit can no longer be stepped around with a header.** It
  keyed on `cf-connecting-ip` whenever the header was present, which is to
  say whenever the client chose to send one — so eight failed attempts locked
  out one made-up address and the ninth used another. Forwarded addresses are
  now believed only with `TRUST_PROXY=1`, for installs that really are behind
  Cloudflare or a reverse proxy. Set it there, or the limit keys on the
  proxy's address and locks everyone out together.

### Changed

- **The data directory defaults to `/opt/eznas/data`**, set in one place with
  `DATA_DIR`. An install that already has `/opt/truenas-ui/data` keeps using
  it; nothing moves. The per-file variables still work and still win.
- **The session cookie is now `eznas_session`.** Everyone signs in once more
  after this update. Other traces of the project's first name — the log
  prefix and the browser tab's title — are gone with it.
- **The default port is 8080**, matching the Dockerfile, the development
  proxy and the contributing guide, which between them had said 80, 8080 and
  8778. Set `PORT` if you relied on 80; the container is unaffected.

### Fixed

- **Sessions survive a restart when `SESSION_SECRET` is unset.** The store
  generated a secret once and kept it at `<data file>.key`; the session
  signer did not know that and made up its own on every start, so each
  restart signed everyone out. Both now use the kept one.

### Security

- **Every response now carries a content security policy** and the usual
  companions: no framing by other sites, no MIME sniffing, no referrer
  leaking past this origin. Scripts run only from the console itself.
- **Writes are refused when they come from another site.** A request naming
  an `Origin` other than the host it arrived at gets a 403; a body that is
  not JSON or an upload gets a 415. The session cookie was already
  `SameSite=Lax`; this is the second lock. Behind a reverse proxy, set
  `TRUST_PROXY=1` and pass `x-forwarded-host`, or writes will be refused.

### Added

- **Restart or shut down the NAS** from Settings → Servers. Like every other
  destructive action, it asks for the machine's hostname typed back, and the
  server refuses the request without it.
- **A first run with no `UI_PASSWORD` now works.** It used to log "nobody can
  sign in" and start anyway, leaving a console that ran and could not be
  used. There is still no default password — a fixed one would be published
  with this source, and the console holds a key equivalent to root on the
  NAS — so one is generated, printed once in the log, and the account is
  refused every write until that password has been replaced. The refusal is
  on the server, not in the browser.

## 0.5.2 — 2026-09-16

A security release. Nothing new to look at; one thing to read under
**Upgrading**.

### Security

- **Stored TrueNAS credentials are no longer encrypted with a key published in
  this repository.** The key derived from `SESSION_SECRET` fell back to a fixed
  string in the source when that was unset, so a `connections.json` obtained
  from a backup or a misconfigured share could be decrypted by anyone holding
  a copy of the source. A TrueNAS API key is equivalent to root on the NAS.
  Set `SESSION_SECRET` and it is used; leave it unset and a random one is
  generated on first run and kept at `<data file>.key`, mode `0600`.

### Upgrading

- **Rotate your TrueNAS API key and account password** if a copy of your data
  file may have left your machine while running 0.5.1 or earlier without
  `SESSION_SECRET` set. Data written under the old key is re-encrypted
  automatically on first start — but re-encrypting does not un-leak anything
  already taken.
- **Back up `<data file>.key` alongside the data file.** Without it, stored API
  keys cannot be read. This does not apply if you set `SESSION_SECRET`
  yourself, which `install.sh` has always done.

### Fixed

- Uploads that failed reported only `Upload failed (502)`. The transfer
  rejected with a raw socket error reading `socket hang up`, which the error
  handler matched as "cannot reach the NAS" and sent as a 502 — where a proxy
  may replace the body with its own page and destroy the reason. Upload
  failures are now 4xx, bytes received are checked against the length the
  browser announced, and a 5xx arriving as HTML says the reply did not come
  from the console at all.
- The apps page drew seven controls in a row that could not wrap, so they
  overlapped and the buttons underneath could not be clicked — which is why
  **Details** appeared to do nothing.
- **Details** showed only an error for apps deployed from a compose file, which
  have no catalog entry. It now leads with what the console already knows:
  state, version, containers, and the addresses the app is reachable at.

### Added

- Continuous integration running the typechecks, the test suite and the build
  on every pull request.
- `SECURITY.md`, `CONTRIBUTING.md`, issue and pull request templates.

## 0.5.1

The interfaces for the features 0.5.0 shipped without one. See the note under
0.5.0 — if you installed it and concluded that uploads, search and NFS exports
did not work, they were not reachable, and this is the release that fixes that.

### Added

- **Upload files** by dragging them into a folder or picking them. Serial, with
  per-file progress, transfer rate and cancel. Name clashes ask Replace, Keep
  both or Skip before any bytes move; Keep both splits on the last dot, so
  `archive.tar.gz` becomes `archive.tar (2).gz`.
- **Search for a file** without knowing which folder it is in. The filter box
  gains a second act: at two characters it offers to search the whole pool,
  streaming results as they are found, with Stop.
- **Create NFS exports** from the share dialog. A protocol switch changes which
  question is asked — SMB authenticates people, NFS authenticates machines —
  and an empty machine list is refused rather than exporting to the network.
  Root mapping sits behind Advanced, described by what it costs.
- **Open an app** to see what it is: screenshots, description, publisher,
  source, and how many versions exist to roll back to.
- **Logos and links for apps installed through TrueNAS's own interface.** These
  carry no catalog metadata, so the console matched them by name and derived
  their addresses from the ports they publish.
- **The recycle bin is a folder**, listed where it lives instead of behind a
  toolbar button, and restoring asks where: back where it came from, under a
  new name, or into a folder you name.

### Security

- A catalog app's home page, sources and maintainer links were rendered
  straight into `href`. A `javascript:` URL among them — that data is written
  by whoever published the chart — would run in the console's own origin on
  click. Only `http(s)` is accepted now, checked at the mapper and again in the
  component.

## 0.5.0

**Known issue, fixed in 0.5.1:** the release notes listed file uploads, search
and NFS exports. All three shipped a server route, a tested client helper and a
green test suite — and none of them had a caller in any component, so from the
browser they did not exist. `test/feature-wiring.test.ts` was added afterwards
so that a feature cannot ship unreachable again.

### Added

- **A verdict for every drive on the map** — the same `ok`/`warn`/`bad`
  judgement the health dialog shows, computed from ZFS status, error counters,
  failed self-tests and temperature, rather than colouring tiles by vdev status
  alone. ZFS reports `ONLINE` for a drive logging checksum errors.
- **An honest answer when a drive reports no temperature.** Virtual disks
  return exactly 0°C, which the console refuses to believe, and the tile was
  left blank — indistinguishable from a bug. It now says so, and a failure to
  read temperatures at all is reported rather than swallowed.
- A **Dockerfile** and `install.sh`, which installs under `/mnt/<pool>/eznas`
  so it survives TrueNAS updates.
- **Notification when a new console release exists.**
- The first **test suite** — this project had none.

### Security

- **The shell WebSocket refuses anyone who is not an admin.** A `viewer`
  account could previously reach a root shell on the NAS. The gate is enforced
  on the server; the Terminal tab is also hidden from viewers, but the hiding
  is cosmetic and the refusal is the fix.
- **The certificate pin is checked before anything is sent**, not after.

### Changed

- The file browser and the file routes moved into their own modules;
  `server/index.ts` had grown past the point where its shape was legible.

## 0.4

First public build. Home, drive array map, storage and snapshots, the file
browser, sharing, apps with configuration and recovered passwords,
notifications, four themes, 2FA, a web terminal, and network configuration with
a rollback countdown.
