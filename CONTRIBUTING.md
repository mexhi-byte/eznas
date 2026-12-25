# Contributing

Thanks for looking. This is a small project with a specific idea of what it is
for, so a note on that before the mechanics.

## What EzNAS is trying to be

A console someone can hand to a person who owns a NAS but is not an
administrator. TrueNAS's own interface is complete and assumes you know what a
vdev is. This one assumes you do not, and tries to make the safe thing the
obvious thing.

Two consequences worth knowing before you write code:

- **A feature is not done when the endpoint works.** It is done when somebody
  can reach it from the browser. Version 0.5.0 shipped file uploads, search and
  NFS exports — each with a route, a tested client helper, and a green suite —
  and none of them had a single caller in any component. `test/feature-wiring.test.ts`
  exists because of that, and new features should extend it.
- **Errors are sentences.** "Say which machines may mount this. An export with
  no restriction is open to every device on the network" beats
  `EINVAL: networks`. If a message would leave someone searching a forum, it is
  not finished.

## Getting it running

Node 22.15 or newer.

```sh
npm install
DATA_DIR=./data npm run dev:server   # the API, on :8080, restarting on change
npm run dev:web                      # the browser build, on :5173, proxying /api to :8080
```

`dev:server` runs the TypeScript sources directly. `DATA_DIR=./data` keeps the
console's state in the checkout (it is in `.gitignore`); without it the
default is `/opt/eznas/data`, which you probably cannot write to. Both
`dev:server` and `npm start` read a `.env` file if there is one, so the same
line can live there instead: see `.env.example`. The first start prints a
generated admin password in the terminal.

You do not need a TrueNAS box. `npm run mock` starts one that is not there,
answering every method the console calls from fixtures; add it in the console
as `ws://127.0.0.1:18443` with the API key `1-mock`. Leave `SESSION_SECRET`
unset: one is generated and kept beside the data file.

## Before you open a pull request

```sh
npm run format        # Prettier writes; CI only checks
npm run lint          # oxlint, for behaviour rather than style
npx tsc -p tsconfig.json --noEmit
npx tsc -p tsconfig.server.json --noEmit
npm run test:coverage # the summary is a list of what nothing exercises
npm run build
npm run e2e           # the browser, against the mock; needs `npx playwright install chromium` once
```

CI runs exactly these. Running them first saves a round trip.

`test/install-script.test.ts` runs `install.sh` itself against a stand-in
`docker`; a change to the installer comes with a test there.

## Tests

Write the failing test first. Not as ceremony — as the only way to know the test
can fail at all. A guard was added to this repo asserting a feature was
reachable, and it passed whether the feature was wired up or not, because
`"uploadFileXX".includes("uploadFile")` is `true`. It was only found by
deliberately breaking the thing it guarded and watching it stay green.

**So: break what you are testing and watch the test fail, before you make it
pass.**

Prefer pure functions for anything with rules in it — path handling, name
collisions, validation — and test those directly. Route logic is testable
against a fake NAS object that records what it was asked to do; see
`test/nfs.test.ts` for the pattern. What matters there is often the _order_:
that a bad request reaches the NAS not at all, rather than merely failing.

## Commits

Imperative, sentence case, no `feat:`/`fix:`/`chore:` prefix:

```
Validate an NFS export's machine list before creating it
```

The body explains **why**, and is where the value is. Assume the reader can see
the diff and cannot see your reasoning. If the change fixes something subtle,
say what the old behaviour was and why it was wrong.

Sign off with:

```
Co-Authored-By: <name> <email>
```

## Code

Match what is around you. Some specifics that are not obvious:

- **Server imports use `.js` specifiers from `.ts` sources** (`module: NodeNext`).
- **Route modules never import from `server/index.ts`.** It calls `store.init()`
  and `server.listen()` at module scope, so importing it from a module it
  imports is a cycle resolving to a half-initialised object. Shared helpers live
  in `server/http.ts`.
- **Every path is confined to `/mnt`** via `underMnt`.
- **No new runtime dependencies** without discussing it first.
- **Comments explain why, not what.** A comment restating the line above it is
  noise; one explaining why the obvious approach was wrong is the reason the
  next person does not undo your work.

## Conduct

Be kind. The full version is in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Reporting bugs

Include the TrueNAS version, whether it is bare metal or virtualised, and how
you installed EzNAS. A surprising amount turns on that: drives in a VM report
0°C, and apps deployed through TrueNAS's "Custom App" button carry no catalog
metadata at all — both have looked like bugs in this console before.

Security issues are reported privately instead. See `SECURITY.md`.
