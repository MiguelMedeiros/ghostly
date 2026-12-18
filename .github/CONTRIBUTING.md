# Contributing to Ghostly 👻

We welcome all ghosts, ghouls, and developers! Here's how to haunt our codebase.

## How to contribute

**Open an issue.** Bugs, ideas and protocol proposals are all welcome there: see
[Bugs, features and protocol proposals](#bugs-features-and-protocol-proposals).

**Pull requests from outside are not reviewed, and are closed.** Changes land through the maintainer's own
pipeline, so an outside pull request cannot be merged as it is. If you wrote a fix, describe it in an issue (a link to
your branch is welcome) and it will be picked up from there. Security flaws go through a private advisory, never an
issue: see [Security](#security).

The rest of this page documents how the code is built and how changes land, for reading and for forks.

## Getting started

### Prerequisites

- Node.js 22.12 or newer (CI uses 22; the CLI workspace needs 22.12)
- Rust (stable)
- The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system, to build Desktop

### Setup

```bash
git clone https://github.com/MiguelMedeiros/ghostly.git
cd ghostly
npm install
npm run tauri dev
```

## Branches

- **`dev`** is where work lands: features and fixes branch off it and come back to it in a pull request.
- **`main`** is what was released. It moves only for a release (`dev` merged into it with a merge commit, never a squash) or a hotfix.
- **A hotfix** branches off `main`, is released from there, and `main` is then merged back into `dev`.

Releases: [docs/RELEASING.md](../docs/RELEASING.md).

## Commands

| Command | What |
|---|---|
| `npm run dev` | the shared UI in Vite, no Tauri |
| `npm run tauri dev` | the Desktop app (Tauri + Vite) |
| `npm run tauri build` | a Desktop build for production |
| `npm run build:web` | the web app → `apps/web/dist` |
| `npm run build:extension` | the extension → `apps/extension/dist` (load it unpacked in `chrome://extensions`) |
| `npm run lint` / `npm run lint:fix` | ESLint |
| `npm run typecheck` | TypeScript, every workspace |
| `npm run test:affected` | before pushing: only what your change can break (unit, lint, typecheck, Rust; the e2e picked with `--port <n>`) |
| `npm test` | every unit test: `test:packages` (core, browser, sdk, extension, cli) then `test:app` (UI components, matrix, scripts) |
| `npm run test:ui` | only the UI's component tests ([apps/ui/src/test/README.md](../apps/ui/src/test/README.md)) |
| `npm run test:map` | every feature in `e2e/features.json` has a test, and the file is sorted (`-- --fix` sorts it) |
| `npm run locales:sort` | sorts the keys of every locale file |
| `node tools/scripts/changes.mjs` | checks the changelog entries in `docs/changelog/unreleased/` (`--preview [<version>]` prints the release notes they make) |
| `npm run test:e2e` | end-to-end: real browsers, the web app and the extension ([e2e/README.md](../e2e/README.md)) |
| `npm run e2e:full` | end-to-end with the gated suites, on a local Docker stack of regtest services |
| `npm run build && npm run check:desktop-bundle` | Desktop got its Desktop wiring, not a browser stand-in (seconds, runs anywhere) |

The website has its own commands in [apps/website/README.md](../apps/website/README.md). The testing guide is [docs/TESTING.md](../docs/TESTING.md).

## Project structure

```
ghostly/
├── apps/
│   ├── ui/              # The shared React UI every app builds (src/, index.html, the Vite configs)
│   ├── web/             # Ghostly on the web (app.ghostly.tools)
│   ├── extension/       # Ghostly Browser (Chromium extension, Manifest V3)
│   ├── desktop/         # Ghostly Desktop: the Tauri app (Rust)
│   └── website/         # ghostly.tools (Next.js)
├── packages/
│   ├── core/            # The Ghost protocol, shared by every client (TypeScript)
│   ├── browser/         # The Ghostly peer: engine, wallets, storage, the platform layer under the UI
│   ├── react/           # React hooks shared by the clients
│   ├── sdk/             # @ghostlytools/sdk: adapter contracts for outside authors
│   ├── cli/             # ghostly (@ghostlytools/cli): the engine on Node for bots (daemon, socket API, events)
│   └── iroh-web/        # Iroh compiled for browsers (relay only)
├── native/
│   └── transports/      # Iroh (Rust) and the HyperDHT endpoint and sidecar (Node) for Desktop, Iroh for browsers
├── infra/
│   ├── docker-compose.yml # Ghostly on the web in Docker (apps/web/Dockerfile)
│   └── services/
│       ├── hyperdht-relay/ # The HyperDHT relay for browsers (dht-relay over WebSocket)
│       └── push-relay/     # A reference push relay for browsers that cannot post a wake-up themselves
├── tools/
│   ├── scripts/         # Repository scripts: changelog, version bump, test selection, CI gates
│   ├── patches/         # patch-package patches, applied on install
│   └── vitest.shared.ts # What every Vitest config shares
├── e2e/                 # Playwright end-to-end suites and their Docker stack
└── docs/                # Protocol, WISPs, guides; docs/changelog/unreleased/ holds the next release's notes
```

The SDK's example adapter, built outside the app on `@ghostlytools/sdk`, is in `packages/sdk/examples/adapter`.

## Pull requests

This is the maintainer's flow. Outside pull requests are closed: [open an issue](#how-to-contribute) instead.

1. Branch off `dev`:
   ```bash
   git checkout -b feat/spooky-feature origin/dev
   ```
2. Make your change, **with its tests** (below). A change people will notice gets a changelog entry: one file in
   [`docs/changelog/unreleased/`](../docs/changelog/unreleased/README.md), not a line in `CHANGELOG.md`.
3. Before pushing, run what your change can break:
   ```bash
   npm run test:affected -- --port 50310   # unit, lint, typecheck, Rust, and the e2e tagged with the features you touched
   ```
4. Open the pull request against `dev`. A draft early is fine: on every push it runs CI's fast tier (lint, types, the unit tests the change reaches; see [docs/TESTING.md](../docs/TESTING.md#what-ci-runs)). Mark it ready when it is done, which runs everything.
5. **CI Success** is the one required check on `dev`. Pull requests land through the [merge train](../docs/TESTING.md#the-merge-queue): once a pull request is reviewed and green, the reviewer adds the label `queue`, and the train merges it with the others in line, in the order they were queued, as one squashed commit each. Don't arm auto-merge or merge by hand, and don't rebase just to catch up with `dev`. If the train takes it out of line (`queue:conflict`, `queue:failed`, or a push after it was queued), fix it (a conflict: rebase onto `dev`, or merge `dev` in), and add `queue` again once it is reviewed and green. A pull request labelled `queue:hold` never lands, even with `queue`: the train waits until the hold comes off. One that changes `.github/workflows/` and is behind `dev` gets `queue:hand-merge`: the train may not push it, so a coordinator brings it up to date and lands it. So does one behind a workflow change on `dev`, which GitHub does not let the train merge.

CI runs the full lint, typecheck, unit tests, builds and the Rust and Desktop checks on every pull request ([What CI runs](../docs/TESTING.md#what-ci-runs)). The app's e2e suites run before every release and nightly, not on pull requests, so run the specs your change touches yourself (`npm run test:affected -- --port <n>` picks them). Run the whole suites only to reproduce a CI failure.

### Tests expected with a feature

- **Unit tests** for the logic (Vitest; Rust `#[cfg(test)]` for `apps/desktop`).
- **An e2e test** for what a person does or sees (Playwright, `e2e/`).
- **One line in `e2e/features.json`** for a new feature, in its alphabetical place by id (`npm run test:map -- --fix` sorts the file), and each test says what it covers: `{ tag: ["@feature:<id>"] }` in Playwright, `// covers: <id>` in Vitest and Rust (`// guards: #<issue>` for a test that guards a bug instead). `npm run test:map` fails in CI on a feature with no test that is not on `e2e/allow-untested.json`, on a test file the pull request adds that declares nothing, and on a new user feature with no ungated e2e test.

Details: [docs/TESTING.md](../docs/TESTING.md).

### Files many pull requests touch

Lists that every feature adds to are kept sorted, one entry per line, so two pull requests open at the same time add lines in different places instead of both at the end. Generated files are not committed.

| What | Where it goes | Check |
|---|---|---|
| A feature | its line in `e2e/features.json`, at its place by id; its globs in `paths` by glob | `npm run test:map` (`-- --fix` sorts) |
| A string | `apps/ui/src/locales/<language>/<area>.json`, below | `npm run locales:sort`, the i18n tests |
| A release note | a file in `docs/changelog/unreleased/` | `node tools/scripts/changes.mjs` |
| A WISP change | a file in `docs/wisps/changes/<wisp>/` | `npm run sync:references` in `apps/website/` |
| A Desktop command | its alphabetical place in `apps/desktop/src/lib.rs` (`commands!`), `apps/desktop/build.rs` (`COMMANDS`) and `apps/desktop/capabilities/default.json` (`allow-*`) | `cargo test` in `apps/desktop` |
| A CLI command | its alphabetical place in `packages/cli/src/commands/<area>.ts`, and its row in the command table of `packages/cli/README.md` | the CLI's `commands` and `readme` tests |

Not committed, so regenerate them when you need them: `apps/website/lib/*.json` (`npm run sync:references` in `apps/website/`, once after a checkout; its `dev` and `build` do it themselves), `apps/desktop/gen/schemas/` (any Desktop build), and the test map (`npm run test:map:write` writes `docs/test-map.md`).

### Text in the app

Every string the app shows goes through `t("area.key")`. Each language is a folder of one file per area of the app, `apps/ui/src/locales/<language>/<area>.json`: add a key to its area's file in all eight languages (English in `en/`, the source). A new area is a new file in every folder, plus its two lines in `apps/ui/src/locales/en/index.ts`, which gives `t()` its types. Keys are sorted in every file: `npm run locales:sort` puts them in order, and the i18n tests fail on a file out of order, on a key missing from a language, and on a placeholder a translation drops.

### Writing docs and site copy

- A change to a WISP (`docs/wisps/`) adds one file to its folder in `docs/wisps/changes/` saying what changed; do not edit a Revision row or a log line. See [WISP 00](../docs/wisps/00-process.md#revisions).
- Keep the README short; details go in `docs/`. A new topic gets its own page there and one link from the README.
- No em dashes or en dashes (U+2014, U+2013) in `docs/`, `apps/website/`, this file or `.github/SECURITY.md`: use a period, a comma, a colon or parentheses, and a hyphen or "to" in a range. `npm run lint` in `apps/website/` checks the files the site renders (`apps/website/scripts/check-dashes.mjs`).
- Short sentences, plain words. Prefer a table or a list to a long paragraph.

## Security

Never open a public issue or pull request about a security flaw before its fix is released. Report it privately through a [GitHub security advisory](https://github.com/MiguelMedeiros/ghostly/security/advisories/new); the fix is prepared in the advisory's private fork. See [SECURITY.md](SECURITY.md).

## Bugs, features and protocol proposals

- **Bugs**: check [Issues](https://github.com/MiguelMedeiros/ghostly/issues) first. Then open one with steps to reproduce, what you expected, what happened, and your OS and app version.
- **Features**: open an issue with the `enhancement` label: the problem, your proposed solution, the alternatives.
- **Protocol proposals**: see the [WISP catalogue](../docs/wisps/README.md) and the [process draft](../docs/wisps/00-process.md). Keep implemented behavior apart from proposed wire formats, and include security and compatibility analysis and an interoperability plan. Draft status does not mean an integration is shipped.

## Code style

- **TypeScript/React**: follow the existing patterns; functional components.
- **Rust**: `cargo fmt`, and `cargo clippy -- -D warnings` passes.
- **Commits**: clear and descriptive (`feat(wallet): …`, `fix(chat): …`).
- **Comments**: only to explain *why*, not *what*.

---

<p align="center">
  <em>Thanks for helping make Ghostly even spookier! 👻</em>
</p>
