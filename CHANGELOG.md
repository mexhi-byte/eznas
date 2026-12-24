# Changelog

What changed in each release, and why it mattered. Newest first.

Versions follow [semantic versioning](https://semver.org/), loosely: the
console is pre-1.0, so a minor bump may still change behaviour you relied on.
Anything that does is called out under **Changed** or **Upgrading**.

## Unreleased

### Fixed

- **A notification whose delivery failed was lost.** One timeout from Discord,
  ntfy, Telegram or the mail server and that notice was never sent. It is now
  tried again — after a minute, then less and less often — for a day.
- **"The NAS is not answering" was e-mailed through the NAS that was not
  answering.** It now goes through another connected server if there is one,
  and otherwise is sent, marked as late, once a server is back.
- **Clearing the notification list sent everything in it again** on the next
  check. Cleared notices are now hidden rather than forgotten.
- **A drive returning errors was only ever reported once.** The notice is now
  dropped when its error counters go back to zero, so new errors are news.
- **Stopping, restarting or updating an app from the console raised "app
  stopped".** The console no longer reports what you just asked it to do.
- **Running `install.sh` on a NAS where EzNAS was installed as a Custom App
  made every saved server unreadable.** The app keeps its own key beside its
  data; the script saw no env file, took it for a new install and wrote a new
  `SESSION_SECRET`, which overrides that key. It also printed a first password
  for an account that already had a different one. The script now recognises a
  data folder that has been used: it writes no password and no new secret, and
  carries over a `SESSION_SECRET` the running container was given.

  **If this already happened to you** — saved servers stopped connecting after
  you ran the script — remove the `SESSION_SECRET` line from
  `/mnt/<pool>/eznas/eznas.env` and run the script again. The script now
  points this out when it sees both a secret in the env file and a key in the
  data folder. API keys you re-entered in between will need entering once more.

### Changed

- **The recycle bin is per dataset, not per pool.** Deleting from a child
  dataset used to move the item into `.recycle` at the pool's root — a
  different filesystem, so every byte was copied and then removed, under a
  30-second limit that a large folder did not meet. The bin is now `.recycle`
  at the root of the dataset the item is on, and a delete is a rename: instant,
  and the space stays counted where it was. **You will see a `.recycle` folder
  appear in each dataset you delete from**, shares of that dataset included.
  What is already in a pool's bin stays there and still shows up, restores and
  empties from the bin of the dataset it was deleted out of.
- Deleting a folder that is a dataset, or that has a dataset mounted inside
  it, is refused with a pointer to the Storage page. It used to be attempted.

## 1.1.0 — 2026-12-12

A security audit of the whole console, and the first thing the roadmap listed
after it: folders a viewer is confined to. **If you have viewer accounts, or
the console shares a hostname with your apps, update.** See
[docs/AUDIT-2026-12.md](docs/AUDIT-2026-12.md) for everything found,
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
  connection that never checked the certificate pin.** The shell proxy got
  the pin in #52; the command runner now has it too.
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
