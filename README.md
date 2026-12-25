# EzNAS

A beautifully simplified, open-source web UI for TrueNAS. Built for homelabs, powered by WebSockets.

TrueNAS ships an interface built for storage administrators. This is one built for the person who
owns the box: pools you can read at a glance, apps as icons rather than a count, a file browser that
can actually move and delete things, and notifications for the situations TrueNAS stays quiet about.

**How far to trust it.** Every release is run against the project's own stand-in NAS
(`npm run mock`), its unit tests and a browser test. No release has yet been verified on real
TrueNAS hardware as part of being released, and the parts that most need it — backups, encrypted
folders, the setup wizard — say so in the [roadmap](ROADMAP.md). Try it on a NAS whose data you
have a copy of, and [say what you find](https://github.com/mexhi-byte/eznas/issues). It holds a
key that is root on your NAS, so read [Security](#security) before putting it anywhere the
internet can reach.

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Reporting a vulnerability](SECURITY.md)

<p align="center">
  <img src="docs/screenshots/home.png" alt="Home: one screen answering whether the NAS is fine and what to do next" width="820">
</p>

<table>
  <tr>
    <td><img src="docs/screenshots/drives.png" alt="Drive array map, one tile per drive with a verdict in words"></td>
    <td><img src="docs/screenshots/apps.png" alt="Apps, with Logs and Shell on every running app"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/files.png" alt="The file browser, inside a shared folder"></td>
    <td><img src="docs/screenshots/safety.png" alt="Backups and checks: scrubs, self-tests, copies elsewhere, locked folders"></td>
  </tr>
</table>

_Screenshots are of the console running against its own demo NAS (`npm run mock`), so nobody's real
serial numbers are in them. `npm run screenshots` regenerates them._

---

## What it does

**Home** — one screen answering "is it fine, and what do I want to do". Overall capacity, pool cards
with nicknames you choose, plain-language health ("Mostly file cache, which is exactly right"), your
apps as a logo grid, and three quick actions: share a folder, install an app, check the drives.

**Drive array map** — every physical drive drawn in its vdev, colour-coded, each explaining what its
layout buys you ("2 copies of everything. Survives 1 drive failing"). Click a drive for its health:
ZFS error counters, throughput, SMART attributes and self-tests, with a verdict in words first. Each
tile carries that same verdict, so a drive logging checksum errors is not green merely because ZFS
still calls it `ONLINE` — and a drive that reports no temperature says so rather than showing a gap.

**Storage** — pools, datasets, and snapshots you can actually take: create, clone, roll back, hold,
copy to another pool, and scheduled snapshots with retention.

**Files** — browse, preview images, video, audio, PDFs and text, create folders, rename, drag items
between folders, and set who can use a folder. **Upload** by dragging files in, with progress, a
transfer rate and cancel; a name that already exists asks before anything is overwritten. **Search**
the whole pool for a file when you cannot remember which folder it is in, streaming results as they
are found. Deleted items go to a per-dataset **recycle bin**, which is a folder in the listing rather
than a button, and putting something back asks where: its original place, a new name, or a folder
you choose.

**Sharing** — put a folder on the network and say who may use it, in one step. The share and the
filesystem ACL are set together, because a share without permissions appears on the network and then
refuses everybody. Windows and Mac get **SMB**, which authenticates people; Linux and Unix get
**NFS**, which authenticates machines — so the dialog asks a different question depending on which,
and refuses to create an export that would be open to every device on your network.

**Apps** — install from the catalog through the app's own questions, then start, stop, update, open,
and edit configuration: a real form built from a catalog app's own schema, or the compose file for a
custom app. Open any app for its screenshots, description,
publisher and source. Apps deployed through TrueNAS's own "Custom App" button carry no catalog
metadata, so the console finds their logo by name and works out where to reach them from the ports
they publish. Plus a **Passwords** panel that digs out the credentials an app generated at install
and never showed you again.

**Backups & checks** — one page for what keeps the data safe: monthly scrubs, weekly drive self-tests,
nightly copies to Backblaze or S3, copies to a second pool, folders that lock with a passphrase, and
the UPS. Home carries an "Is your data safe?" card that says what is in place and what is missing,
with dates rather than ticks.

**Notifications** — the console runs its own checks every minute: pool health, capacity against a
threshold you set, drive temperature, ZFS read/write/checksum errors, apps stopping on their own,
scrub results, updates, and the NAS not answering. A standing condition is reported once, not once a
minute, and clears when it resolves. A delivery that fails is tried again for a day. Give the console
a **mail server of its own** (Settings → Notifications) and an outage of your only NAS is mailed
while it lasts, rather than through the NAS that is down. An optional **weekly summary** puts pools,
drives, apps and pending updates in one message.

**When a pool will be full** — the console notes how full each pool is a few times a day and, once
it has some days to go on, says when it fills at that rate: on the Pools page, and on Home when
there is a date worth planning around.

**Who changed what** — an audit log of sign-ins and of every change made through the console, with
the account and the time.

**Also** — seven themes, a light one included (and what a first-time visitor in daylight gets),
per-account 2FA, a web terminal, network configuration with a rollback countdown, SMTP, and restart
or shutdown with the hostname typed back.

## Requirements

- **TrueNAS SCALE 25.04 (Fangtooth) or newer.** The console speaks JSON-RPC at `/api/current`, the
  interface TrueNAS's own UI uses, and never the REST API, which TrueNAS has deprecated and is
  retiring. The method shapes are written from 25.04's; they do change between TrueNAS releases,
  and a mismatch shows up as a sentence in the console rather than a crash. See the note at the
  top about what has and has not been run on real hardware.
- An API key for the console, made on the NAS under Credentials → Users. The first-run setup links
  to the page and tests the key as you paste it.
- To run from source rather than the image: Node.js 22.15 or newer.

## Install

Three ways. The first needs no shell at all.

**As a TrueNAS app**, from the NAS's own interface. Apps → Discover → Custom App → _Install via
YAML_, paste [`deploy/truenas-custom-app.yaml`](deploy/truenas-custom-app.yaml), change the two
lines marked `CHANGE THIS` to a folder on one of your pools, save. TrueNAS pulls the image, starts
it, restarts it with the machine, and lists it under Apps. Open `http://<nas>:8080`: the console has
created an `admin` account and printed its password once in the app's log (Apps → EzNAS → Logs),
and will ask you to replace it before anything else. The file names one release rather than
`latest`; to update, edit the app and change the version in its `image:` line.

**From a shell on the NAS**, which does the same with Docker directly and keeps everything under
`/mnt/<pool>/eznas` so it survives a TrueNAS update. Take the script from a release, check it, then
run it (replace `X.Y.Z` with the version on the
[releases page](https://github.com/mexhi-byte/eznas/releases)):

```bash
curl -fsSLO https://github.com/mexhi-byte/eznas/releases/download/vX.Y.Z/install.sh
curl -fsSLO https://github.com/mexhi-byte/eznas/releases/download/vX.Y.Z/install.sh.sha256
sha256sum -c install.sh.sha256 && sudo bash install.sh --pool tank
```

Releases up to 1.1.0 did not attach the script; for those, clone the repository at the tag and run
`sudo bash install.sh --pool tank` from the clone. Piping a script from the tip of a branch into a
root shell is the one way this is not offered.

Replace `tank` with the pool to install into; leave `--pool` off and the script lists your pools and
asks. What it does:

- Pulls the newest release by its version, and by the digest that release published when there is
  one — nothing is built on the NAS. `--ref 1.1.0` installs a particular version, `--ref latest`
  follows the registry's moving tag, `--build` builds from source instead.
- Prints the first password, which the console generates and makes you replace at the first
  sign-in. It is in no env file and not in `docker inspect`. Until it has been replaced it is kept
  in `/mnt/<pool>/eznas/first-password`, readable by root only, so a first run that fails can still
  show it; the next run removes that file once the password has been changed.
- Starts the container with every capability dropped except the four its start-up needs, no way to
  gain more, and a read-only filesystem apart from its data folder.
- Run again, it updates: the running console is set aside, the new one started, and the old one
  removed only once the new one answers — or put back if it does not. The port and settings from
  the first run are kept.
- It refuses to touch a console that was installed as a TrueNAS app, because TrueNAS manages that
  container. `--help` lists the rest.

The image is `ghcr.io/mexhi-byte/eznas`, built for amd64 and arm64 on every release, tagged
`1.1.0`, `1.1` and `latest`. It runs as `PUID`:`PGID` (1000:1000 unless set) and fixes the data
folder's ownership itself on start, so there is nothing to `chown`.

**Verify the image before trusting it with your NAS.** From the release after 1.1.0 onwards every
published tag is signed with [cosign](https://docs.sigstore.dev/) using Sigstore keyless OIDC, and an SPDX software
bill of materials is attested to the same digest. The signature's certificate ties the image to
this repository and the release workflow in it, so a signature from any other source — a mirror,
a fork, someone's private key — fails to verify. For version `X.Y.Z`:

```bash
cosign verify ghcr.io/mexhi-byte/eznas:X.Y.Z \
  --certificate-identity-regexp '^https://github.com/mexhi-byte/eznas/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The SBOM is attached to each GitHub release as `eznas-vX.Y.Z.sbom.spdx.json`, and is also
attested to the image: `cosign verify-attestation --type spdxjson …` with the same identity
flags fetches it from Sigstore directly.

**Just to look**, without a NAS at all: `npm run demo` builds the console and runs it against a
TrueNAS that is not there, already connected. Sign in as `demo` with `demo-demo-demo`. Host that on
anything with Node and you have a public demo; nothing in it is real.

**From source**, for development or if you would rather not run a container:

```bash
git clone https://github.com/mexhi-byte/eznas.git
cd eznas
npm ci
npm run build
npm start
```

Then open `http://<host>:8080`. With nothing configured, the console creates an `admin` account
with a generated password, prints it once in its own log, and refuses to do anything else until you
have replaced it; it keeps its state in `/opt/eznas/data`, which has to exist and be writable by
whoever runs it — or set `DATA_DIR` to a folder that is.

To set anything, `cp .env.example .env` and edit it: `npm start` reads `.env` from the folder it is
run in. Every setting is optional and each is explained in that file; the ones most people touch
are under [Settings](#settings) below.

### The first run

However it was installed, a console with no server yet asks five things in order instead of showing
an empty dashboard: where the NAS is (guessed, when the console runs on the NAS itself), whether to
trust the certificate it found there (shown in words and pinned by default), an API key (with a link
to the page on the NAS and a test as you paste), whether to add the account password that moving and
deleting files needs, and a summary. Nothing is saved until the last screen. Skipping it brings it
back next time, because a console with no server cannot do anything.

Run it under systemd for anything permanent, as a user of its own rather than as root:

```bash
sudo useradd --system --home /opt/eznas --shell /usr/sbin/nologin eznas
sudo mkdir -p /opt/eznas/data
sudo chown -R eznas:eznas /opt/eznas/data
sudo touch /opt/eznas/.env && sudo chown root:eznas /opt/eznas/.env && sudo chmod 640 /opt/eznas/.env
```

```ini
[Unit]
Description=EzNAS console
After=network-online.target
Wants=network-online.target

[Service]
User=eznas
Group=eznas
WorkingDirectory=/opt/eznas
Environment=DATA_DIR=/opt/eznas/data
# Optional settings, one NAME=value to a line. The "-" means "if it exists".
EnvironmentFile=-/opt/eznas/.env
ExecStart=/usr/bin/node dist/server/index.js
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/eznas/data
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

The code under `/opt/eznas` stays owned by whoever installed it; the `eznas` user can read it and
write only to `data/`. Updating in place from the console (a git checkout) needs that user to own
the checkout as well, and `ReadWritePaths=/opt/eznas`.

### Settings

All optional, all read from the environment (`.env` for `npm start`, `environment:` in the Custom
App file, `eznas.env` beside an `install.sh` install).

| Variable                                                                | What it is                                                                                                                                                                                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                  | Port to listen on. 8080.                                                                                                                                                                                            |
| `DATA_DIR`                                                              | Where the console keeps its state. `/opt/eznas/data`; `/data` in the image.                                                                                                                                         |
| `SESSION_SECRET`                                                        | Signs sessions and encrypts stored credentials. Leave unset to have one generated and kept beside the data. Never change it on a console that has saved servers.                                                    |
| `UI_USERNAME`, `UI_PASSWORD`                                            | The first administrator, read once when there are no accounts. Without `UI_PASSWORD` one is generated, printed once in the log, and has to be replaced at first sign-in.                                            |
| `TRUST_PROXY`                                                           | `1` behind one reverse proxy, `2`–`9` behind that many, `cloudflare` behind a Cloudflare tunnel or proxy. Unset: forwarded headers are ignored. See [Security](#security).                                          |
| `EZNAS_KEY_FILE`                                                        | Path to the encryption key, e.g. a Docker secret, so the key does not sit beside the data it protects.                                                                                                              |
| `EZNAS_UNLOCK`                                                          | Set to `passphrase` to start locked until an admin unlocks: stored credentials stay unreadable until then.                                                                                                          |
| `EZNAS_HOST_DIR`                                                        | The folder on the NAS holding the console's own files, when it runs on the NAS it manages — `/mnt/tank/eznas`. The file browser refuses it to viewers. `install.sh` sets it; the Custom App file has a line for it. |
| `TRUENAS_URL`, `TRUENAS_API_KEY`, `TRUENAS_NAME`, `TRUENAS_FINGERPRINT` | Adopt a NAS on first start instead of adding it in the console.                                                                                                                                                     |
| `RELEASE_CHANNEL`                                                       | `container` when running from an image, so the console points at the image for updates instead of trying to rebuild itself.                                                                                         |
| `UPDATE_REPO`                                                           | The GitHub repository the update check reads. `mexhi-byte/eznas`.                                                                                                                                                   |
| `PUID`, `PGID`, `TZ`                                                    | Image only: the user the console runs as, and the time zone for notification timestamps.                                                                                                                            |

`.env.example` also lists a variable for each individual state file, for the rare install that
wants one of them somewhere else.

## Security

Read this part.

- **The console holds an API key with full control of the NAS.** Anyone who can reach it and sign in
  can do anything to your storage. Put it behind a VPN or an identity proxy; do not expose it to the
  internet on a password alone.
- **Console accounts are not NAS accounts.** They are local to this app, scrypt-hashed in
  `data/accounts.json`, with roles of `admin` or `viewer`. The viewer role is enforced at the API,
  not by hiding buttons — every non-`GET` request from a viewer is refused.
- **A viewer can read every file unless you say which folders are theirs.** The console acts with the
  NAS's API key regardless of who is signed in, so folder permissions on the NAS govern SMB, NFS and
  apps — not what the console can see. Settings → People → edit a viewer → _Folders they can open_
  confines that account's file browser to the folders listed, enforced on the server. Pool, share and
  app names on the other pages stay visible to every account; app passwords, job results and the
  console's own backup are administrators only.
- **Give the console a hostname of its own if you can.** Browsers treat every port on one host as
  the same site. The console refuses a terminal opened by another origin, but a console at
  `nas.example.com` beside apps at `nas.example.com:8096` shares more with them than one at
  `console.example.com` does.
- **The optional stored NAS password** is only needed for move, rename and delete, because TrueNAS's
  API has no call for any of them and they have to run as shell commands. It is AES-256-GCM encrypted
  at rest, never returned to the browser, and never reaches the shell's output or history. Leave it
  unset and the file browser stays read-only.
- **`SESSION_SECRET` is the encryption key** for stored credentials, derived by SHA-256. Set it with
  `openssl rand -hex 32` and treat it as a secret; changing it invalidates every session and every
  stored API key. If you do not set one, a random key is generated on first run and kept beside the
  data file as `<data file>.key` with mode `0600` — **back that up with your data, because without
  it the stored API keys cannot be read.**
- **Versions before 0.5.2 used a fixed key from the source** when `SESSION_SECRET` was unset, which
  means anything they wrote could be decrypted by anyone holding the file and a copy of this
  repository. Such data is re-encrypted automatically on first start. If a copy of your data file
  may already have left your machine, **rotate the TrueNAS API key and the account password** —
  re-encrypting does not un-leak what was taken.
- **The NAS certificate is pinned by default.** TrueNAS uses a self-signed certificate, so pinning is
  the only way this connection can be authenticated. The console looks at the certificate when a
  server is added, shows it in words with the fingerprint underneath, and remembers it unless you
  turn that off. A different certificate later is refused and reported, not silently accepted.
- **Behind a reverse proxy or tunnel, set `TRUST_PROXY`** so the sign-in rate limit sees the real
  client address: `1` for one proxy (the address that proxy appended to `x-forwarded-for` is
  believed, not the first entry, which the client chooses), `2` and up for a chain of that many, or
  `cloudflare` for a Cloudflare tunnel, the only case in which `cf-connecting-ip` is read. Without
  it those headers are ignored, because anything can send them — and a lockout keyed on a header
  the client chooses is not one.
- **When the console runs on the NAS it manages, its own folder is on that NAS** — the keys it runs
  on, under `/mnt`. Set `EZNAS_HOST_DIR` to that folder (the installer does) and the file browser
  refuses it to viewer accounts.
- **Destructive actions require typing the name** of what is about to be lost, and the API enforces
  that too — a mis-aimed script fails instead of succeeding on the wrong pool. That covers creating,
  exporting and destroying pools, deleting and locking datasets, snapshots and rollbacks, wiping and
  replacing a drive (by its serial number), removing a scrub, self-test, cloud, replication or
  snapshot schedule, a cloud task that pulls or mirrors, removing shares, users, groups and apps,
  applying a TrueNAS update, and restart or shutdown. The name is worked out on the server from what
  the NAS says, never taken from the same request that claims to confirm it.

## How it talks to TrueNAS

Everything goes over JSON-RPC 2.0 on `wss://…/api/current` — the same interface TrueNAS's own UI
uses, and the only one that survives the removal of the REST API in 25.10. The live figures on Home
are a `core.subscribe` push about once a second, not a poll.

A few things have no API at all on 25.04: **moving, renaming, copying and deleting files**. Those go
through the NAS's shell WebSocket, quoted and confined to `/mnt`. See `server/nas-exec.ts` for what
that costs and how it is contained.

## Updating

Settings → App updates checks this repository's releases and shows what changed. What it can do
about it depends on how the console was installed:

- **As a TrueNAS app or through `install.sh`**: it runs from an image, which cannot replace itself
  from the inside. Update from Apps → EzNAS → Update, or re-run the installer. Both pull the new
  image; `data/` is a mounted folder and is untouched.
- **From a git checkout**: it can update itself in place. The current build is saved as `dist.prev`
  first, and `data/` is never touched.
- **From a release tarball**: each release attaches `eznas-vX.Y.Z.tar.gz` (and its `.sha256`) with
  `dist/`, `package.json` and `package-lock.json`. Unpack it over the install, run
  `npm ci --omit=dev` so the dependencies match the ones that build was tested with — a release
  that only fixes a dependency changes nothing otherwise — and restart.

## Layout

```
server/     Node API. truenas.ts is the JSON-RPC client; index.ts starts the
            server, checks who is asking, and hands the request on.
  routes/        one module per subject: apps, console, disks, files,
                 nas-users, network, safety, shares, snapshots, storage, system
  http.ts        helpers every route needs, and the one place both sides may import
  accounts.ts    console users, scrypt hashes, roles
  secret.ts      the key stored credentials are encrypted with
  monitors.ts    the checks that generate notifications
  nas-exec.ts    shell commands, for what the API cannot do
  self-update.ts release checking and in-place update
web/        React front end, no framework beyond it. One file per page, named for it.
test/       vitest. Pure logic directly, routes against a NAS that records
            what it was asked to do, and against the mock over the real protocol.
mock/       A TrueNAS that is not there: every method the console calls,
            answered from fixtures. `npm run mock`, then add ws://127.0.0.1:18443
            with API key 1-mock. Also what the browser test runs against.
e2e/        Playwright. Sign in, set up, see every page — the test 0.5.0 lacked.
deploy/     The compose file for TrueNAS's Custom App button.
scripts/    release-notes.sh, which turns a changelog section into a release;
            ts-resolve.mjs, which lets the dev server run from source.
data/       Runtime state. Not in git, and not touched by updates.
```

Releases are made by pushing a `v*` tag that matches `package.json`, on a commit that is on `main`.
The release workflow runs every check CI runs, with a token that can only read; a second job, which
runs no npm, then publishes the image for both architectures, signs it, and attaches the tarball,
the installer with its checksum, the image digest and the SBOM. The notes are the changelog
section; if the section is missing, the release fails rather than going out blank. Bump the version
in `deploy/truenas-custom-app.yaml` in the same change as `package.json`: a test fails if they differ.

A route module must never import from `server/index.ts`: it starts the server at module scope, so
importing it from something it imports resolves to a half-initialised object. Shared helpers live in
`server/http.ts` for that reason.

## EzNAS and HexOS

People ask, because both put a simpler face on TrueNAS. They are different kinds of thing.

- **HexOS** is a commercial, paid product: its own operating system image built on TrueNAS, with a
  cloud-connected dashboard, a guided first setup, and app installs its makers curate.
- **EzNAS** is a free, MIT-licensed web console that runs on a stock TrueNAS SCALE install you
  already have, as one container. There is no account to create and nothing it depends on outside
  your network; it talks to the NAS over the same API TrueNAS's own interface uses, and removing it
  leaves the NAS exactly as it was.

What EzNAS does not do: it has no remote-access service (reach it over your own VPN), it is not an
installer or an operating system (TrueNAS has to be installed first), nobody is paid to support it,
and it has not yet been proven across a wide range of hardware — see the note at the top. If you
want something that works out of the box with a company behind it, that is what HexOS sells. If you
want to keep stock TrueNAS and add a friendlier front door you can read the source of, that is this.

## Where it is going

[ROADMAP.md](ROADMAP.md) says what 1.0 means and what comes after; [ARCHITECTURE.md](ARCHITECTURE.md)
is the one picture and the three rules.

## Contributing

Bug reports and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for how the
project is put together and what it is trying to be. Two things worth knowing before you start: a
feature is not finished when its endpoint works, only when someone can reach it from the browser;
and errors here are meant to be sentences, not codes.

Security issues are reported privately rather than in a public issue. See
[SECURITY.md](SECURITY.md).

## Licence

MIT. See [LICENSE](LICENSE).
