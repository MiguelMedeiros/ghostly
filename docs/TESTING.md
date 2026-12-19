# Testing

Every user-visible feature and every protocol capability of Ghostly is listed once in [`e2e/features.json`](../e2e/features.json), with a stable id, the WISP that describes it, the clients it exists in and the infrastructure it needs. Every test says which of those ids it covers. [`tools/scripts/test-map.mjs`](../tools/scripts/test-map.mjs) puts the two together: it runs no test, it reads the declarations, prints the matrix and fails when something is off. CI runs it on every pull request (Frontend lint and types job); it takes well under a second.

```bash
npm run test:map              # check, and print the summary
npm run test:map -- --matrix  # every feature's row
npm run test:map -- --warnings  # the test files that declare nothing
npm run test:map:write        # write the whole map to docs/test-map.md (not committed)
npm run coverage              # unit test line coverage per package (coverage/<package>/index.html)
npm run test:affected         # before pushing: only the tests your change can break (see below)
```

## What fails the check

- a feature with no test at all that is not on [`e2e/allow-untested.json`](../e2e/allow-untested.json): a list of today's real gaps, each with a one-line reason. It only shrinks: when a feature on it gets a test, the check fails until the line is taken off.
- a tag or a `covers` comment naming an id that is not in the inventory (a typo, or a feature nobody added);
- an allow-list entry that is not a feature, or has no reason;
- a malformed inventory entry: duplicate id, a WISP not in [`docs/wisps/numbering.json`](wisps/numbering.json), an unknown client or infrastructure.

On a pull request, CI also checks what it adds against its base (`npm run test:map -- --base=origin/dev` does the same before you push, from the branch's merge base):

- a test file it adds that declares nothing: no `@feature` tag, `covers:` or `guards:` line (see below). A test file already on the base that declares nothing is only a warning.
- a `kind: feature` it adds to `e2e/features.json` that exists in the web app, the extension or Desktop, with no ungated e2e test in one of those clients (unit tests, `@gated` and `@perf` specs do not count), unless the allow list gives the reason. For such a feature, the allow list's reason is why it has no ungated e2e test, and the line comes off once it has one.

## Declaring what a test covers

**Playwright** (`e2e/**/*.spec.ts`): a tag on the test, or on a `describe` when every test in it covers the feature.

```ts
test("two people chat", { tag: ["@feature:chat.paired.pair", "@feature:chat.paired.send"] }, async ({ peer }) => { … });
test("LND pays a chat request", { tag: ["@feature:wallet.lightning.lnd.pay", "@gated"] }, async ({ peer }) => { … });
```

- `@gated`: the test runs only when its infrastructure is there (`GHOSTLY_*_REGTEST`, `GHOSTLY_S3_*`, …; `test.skip` otherwise). It counts in the Gated column, not in its client's. `@network` alone is not gated: the test needs a service on the Internet (a public chain server, Breez's regtest), so the release gate leaves it out and the nightly `E2E (full)` runs it.
- `@perf`: the test's pass hangs on milliseconds or frame times (`budget()` in `e2e/support/perfBudget.ts`), which a shared runner misses at random. `e2e/playwright.config.ts` leaves it out of every run unless `E2E_PERF=1`: only the nightly `E2E (perf)` runs it, and keeps what each budget measured. What such a test checks besides (rows in the page, commits, writes) stays in a twin without the tag. Like `@gated`, it counts in the Gated column, not in its client's: the twin is the feature's ungated e2e test.
- The folder decides the client: `e2e/web/` web, `e2e/extension/` extension, `e2e/desktop/` desktop. A spec elsewhere (a combination matrix, say) names its clients with `@client:web`, `@client:extension`, `@client:desktop` in the same tag array.
- Tags are plain string literals in `tag: [...]`: the check reads them without running Playwright. `npx playwright test --grep @feature:chat.paired.send` runs every test of one feature.

**vitest** (`*.test.ts`, `*.test.tsx`, anywhere but `e2e/`) and **Rust** (`#[cfg(test)]` modules): a comment line, usually just below the imports.

```ts
// covers: chat.paired.session, core.capabilities
// covers-gated: wallet.lightning.lnd.pay
```

`covers-gated:` is for tests that skip themselves unless an environment variable is set (`*.regtest.test.ts`, `TEST_NATIVE`, …).

A test that guards a bug rather than a feature (a regression test for a race, a tooling script's test) names the issue or pull request instead, in any test file, a spec too:

```ts
// guards: #1234, #1240
```

Tag what the test would catch if it broke, not everything it happens to touch.

## Adding a feature

Add one line to `e2e/features.json`, in its alphabetical place by id (one feature per line; `npm run test:map -- --fix` sorts the file, and the check fails on a file out of order, so that pull requests adding features at the same time touch different lines; the ids are `area.thing[.detail]`, lowercase, dashes inside words), in the same pull request as the feature and its tests. `kind` is `feature` for something a person does or sees, `protocol` for a capability underneath (a record format, a handshake, a provider contract). `infra` names what it needs from outside the process, from the `infra` table at the top of the file; the entries with `fake` have a stand-in in `e2e/support/` already.

A new source file gets a line in the file's `paths` too (see below), or a glob that already matches it; otherwise `npm run test:affected` runs every e2e spec whenever it changes, and `npm run test:map -- --warnings` lists it.

## Testing only what changed

Before pushing, run what your change can break, not everything: CI runs the rest on the pull request (see [What CI runs](#what-ci-runs)).

```bash
npm run test:affected                     # vs origin/dev + your working tree: unit, lint, typecheck, Rust
npm run test:affected -- --port 50310     # also the e2e picked: builds apps/web/, serves it on 50310, stops it after
npm run test:affected -- --list           # what would run, and why; runs nothing
npm run test:affected -- --no-e2e --no-rust
npm run test:affected -- --no-stack       # @gated tests: leave .env.e2e as it is, do not ask the shared stack
npm run test:affected -- --base HEAD~1    # another base;  --files a.ts b.tsx  instead of the diff
npm run test:affected -- --integration    # also the integration tests the change reaches (see below)
```

It prints each step with the reason it runs, runs whole, or is skipped, then a summary with timings, and exits non-zero when a step fails. [`tools/scripts/test-affected.mjs`](../tools/scripts/test-affected.mjs) runs it; what it picks is decided in [`tools/scripts/affected/select.mjs`](../tools/scripts/affected/select.mjs), which has its own tests (`npm run test:scripts`).

| Step | What runs |
|---|---|
| Unit | `vitest related <changed files> --run --maxWorkers=$JOBS` in each workspace whose tests can import them (core, browser, sdk, extension, ui, matrix, scripts, cli); changed tests run themselves. A change in `packages/core/src` is followed through the `@ghostly/core` barrel to the files that import one of the changed module's names (type-only imports aside): through `index.ts`, every test is "related" to every core module. A test that imports a file outside its workspace by relative path (`packages/browser/test/chatConnection.test.ts` imports `apps/ui/src/components/ChatConnection.tsx`) or by workspace package name (`@ghostly/iroh-web`, as its `package.json` exports map it) runs when that file, or anything it imports that way, changes; the chain is read through every file git knows (`native/`, `apps/web/`'s own files included), not a list of folders. Most CLI tests run the built `dist/ghostly.mjs` through `packages/cli/test/support/cli.ts`, so a change the binary is built from (`packages/cli/src` and what it imports from `@ghostly/browser` and `@ghostly/core`) runs those tests too. A test that reads a file from disk by a name written in it (`contentSecurityPolicy.test.ts` reads `apps/web/nginx-headers.conf`, `agentDocs.test.ts` reads `docs/CLI.md`, `index.css` joined to a folder above the test, `join(import.meta.dirname, "..", "public", "_locales")`) runs when that file, or a file in that folder, changes, docs included: no import graph shows those reads. The UI's tests read the locale files the same way (`apps/ui/vitest.ui.config.ts`), so a changed `apps/ui/src/locales/<language>/<area>.json` runs the tests of the files naming a key of that area (`"chat.…"`) and the tests that load a locale whole (`test/i18n/`'s key checks among them). |
| Lint | `eslint` on the changed files |
| Typecheck | `tsc --noEmit -p` of each touched package and of the packages importing it (a core change rechecks everything: its API breaks the importers, not core) |
| Rust | `cargo fmt --check`, `clippy -D warnings` and `test` for `apps/desktop` (+ `native/transports`), only when they changed (or `rust-toolchain.toml`) |
| E2E | changed file → features (`"paths"` in `e2e/features.json`) → the web and extension tests tagged with them (`--grep @feature:…`), plus changed specs and the specs importing a changed `e2e/support` helper, `--workers=$E2E_WORKERS`. Without `--port` (or `E2E_WEB_PORT`, or `E2E_WEB_URL` for a build you serve yourself) it says what it would run and runs none. Desktop specs run on Linux only: it prints the command instead. |

**Falling back.** When the diff cannot be narrowed, that area runs whole, and the plan says why: `package-lock.json`, a root `package.json` change other than `"scripts"`, or `tools/patches/` run everything; a Vitest config or setup file runs its project whole, and so does a file the scripts' tests read from disk (`.github/workflows/`, `e2e/features.json`, the web image's Dockerfile and nginx files, `tauri.conf.json`, the Android Gradle wrapper), which `vitest related` cannot see, while a doc, crate or config one of them reads (the README, `RELEASING.md`, the iroh-web crate and its build, `translate.rs`) runs the tests that read it, and so does a file of `tools/scripts` itself that its tests, or the scripts they import, name (`test-durations.json`, `integration-tests.json`, `quarantine.json`, `store-keys.sh`, a fixture under `test/fixtures/`); `eslint.config.mjs` the whole lint; a `tsconfig` every typecheck; `e2e/playwright.config.ts`, a file the `paths` map marks `"*"` (the app shell, `@ghostly/core`'s `index.ts`, the pairing path every spec walks through, `en.json`, whose strings the specs click) or a file no glob matches runs every e2e spec.

**The `paths` map.** At the end of `e2e/features.json`, sorted by glob like the features by id: a glob (`*`, `**/`, `{a,b}`) → the features a change there can break, as ids, `area.*` prefixes (the id `area` and everything under it), `"*"` for everything, or `[]` for nothing an e2e spec sees (docs, tests, tooling, Rust). A file matching several globs gets all their features. `npm run test:map` (in CI) fails on a pattern that names no feature and warns on a source file no glob matches.

**Gated tests and the shared stack.** When the e2e picked include `@gated` tests, the plan counts them: those whose spec reads one of the e2e stack's variables (`e2e/infra/env.mjs`) and those waiting on something the stack does not provide (Breez's hosted regtest, a measurement's `E2E_JOIN_RUNS`), which skip unless you set it. For the first kind it prefers the shared stack on the test server "one" ([e2e/README.md](../e2e/README.md#on-another-host-the-shared-stack-on-one)):

| | What `test:affected` does |
|---|---|
| a run with the e2e (`--port`, `E2E_WEB_URL`) | `node e2e/infra/infra.mjs status --host one` (opens this machine's connection to one and its port forwards); if it answers and `.env.e2e` does not point there, `npm run e2e:infra:use -- --host one` (forwards + `.env.e2e`) before Playwright |
| `--list` | `node e2e/infra/infra.mjs check --host one`: the same verdict through the connection this machine already has, read-only; with none running it says "not checked". It prints what a run would do, `use` command included, and writes nothing |
| one does not answer (or `use` fails) | says why and how many gated tests will skip. If `.env.e2e` points at one, its variables go to Playwright empty, so those tests skip instead of timing out on dead ports (and the Cashu tests use the public mint). A `.env.e2e` naming another stack (a local one) is used as it is |

It never starts, stops, resets or seeds a stack, here or on one, and never falls back to a local Docker stack: when one is down, `npm run e2e:infra:status -- --host one` tells you why, and bringing it up is a decision for whoever owns it. The decisions are pure functions in [`tools/scripts/affected/stack.mjs`](../tools/scripts/affected/stack.mjs), tested in `tools/scripts/test/affected-stack.test.ts`.

**Workers.** Locally Vitest runs at most `JOBS` workers (default 2; [`tools/vitest.shared.ts`](../tools/vitest.shared.ts), shared by every Vitest config) and Playwright `E2E_WORKERS` (default 2; `MATRIX_WORKERS` for the matrix), so a plain `npm test` or `npx playwright test` no longer takes a worker per core. CI is unchanged (Vitest's default, 2 Playwright workers). `--maxWorkers` / `--workers` on the command line still win.

### When several sessions share a machine

- verify with `npm run test:affected` (2 workers), never the whole `npm test` / `npm run typecheck` / `test:e2e`: those are CI's job, on the draft pull request;
- serve e2e builds only on your session's port range (`--port`); `test:affected` stops the preview it started, and you stop every other server or container you started when you finish;
- a known flaky or load-sensitive test failing locally is not a reason to rerun the whole suite: rerun that file, and let CI judge.

### Quarantine

A flaky test can leave the gate for at most 7 days while its open `kind:flake` issue is worked on:

- an end-to-end test gets the tag `@quarantine` and, at most 5 lines above it with no other `@quarantine` between them, `// quarantine: #<issue> until <YYYY-MM-DD>`. `e2e/playwright.config.ts` and `e2e/playwright.desktop.config.ts` leave it out ([`e2e/support/quarantine.ts`](../e2e/support/quarantine.ts));
- a unit test file gets an entry in [`tools/scripts/quarantine.json`](../tools/scripts/quarantine.json): `{ "file", "config", "issue", "until" }`, paths from the repository root. Every Vitest config leaves it out (`quarantined()` in `tools/vitest.shared.ts`).

With `GHOSTLY_QUARANTINE=1` both run: the nightly E2E (full) sets it, and `node tools/scripts/quarantine.mjs --run` runs the unit test files. `node tools/scripts/quarantine.mjs` fails, one line each, on a date past or more than 7 days ahead: CI runs it on every pull request. With `GHOSTLY_FLAKE_TOKEN` (a token that can read the issues; the nightly has it, a pull request's build gets no secret) it also fails on an issue that is closed or not `kind:flake`. Fixed: take the tag, the line or the entry out in the fix's pull request.

## What CI runs

**CI** (`.github/workflows/ci.yml`) runs on every pull request into `dev` or `main` and on every push to them. A new push to a pull request cancels the run it replaces. It takes about 3.5 minutes.

A **draft** pull request gets the fast tier: lint and types, the unit tests its change reaches (`test:affected`, on four runners), the site's checks when the site changed, and the Rust job when Rust changed. Its gate job is named **CI Success (draft)**, so it never counts as the required **CI Success**. Marking it ready (`gh pr ready`) starts the full run, which reports CI Success. A pull request that already has `queue` when it is marked ready (or gets a push while it has it), and whose head is behind its base, keeps the fast tier and CI Success (draft): the merge train boards it on that, and the batch's full run on the base's tip is its gate. So does one at the base's tip while other pull requests are already in line (`queue`, not held, not drafts, not red in CI on their head, which never board until a re-run or a push): it rides their batch. Not one that changes a workflow, which the train lands only alone on its own full run, nor one from a fork, which the train never boards, nor the train's own rebase of a lone pull request: those get the full run at the tip whoever is in line. At the base's tip with nobody else in line it gets the full run, as a lone pull request the train rebases there does, since the train lands that one on its own run. So once the fast tier is green, add `queue` first and then `gh pr ready`. Many sessions push drafts at once, and the free plan runs about 20 jobs at a time (5 on macOS); the full run takes about 14.

| Job | What it runs | When |
|---|---|---|
| Changed paths | [`tools/scripts/ci-changes.mjs`](../tools/scripts/ci-changes.mjs): which jobs below this pull request needs, from its files and whether it is a draft | always (pushes run everything, but a push to `dev` whose tree a pull request's CI Success already passed runs only Tauri Backend and the lint and types cache) |
| Frontend lint and types | `npm run lint`, `npm run typecheck`, `node tools/scripts/changes.mjs` (the `docs/changelog/unreleased/` entries), `npm run test:map -- --summary` (the check, and the map on the run's summary page); ESLint and tsc start from dev's cache of the day (`--cache`, `typecheck.mjs --build-info`) | always; a tested push to `dev` only saves that cache, the day's first |
| Frontend tests (app) 1/3 to 3/3 | `npm run test:app` (UI components, matrix, scripts) in 3 shards balanced by time (`test-shards.mjs --app`, the same durations file); the UI's tests are cut by their files | not in a draft |
| Affected unit tests (draft 1/4 to 4/4) | `test-affected.mjs --base HEAD^1 --no-e2e --no-rust --no-lint --no-typecheck --unit-group <i>/4`: `vitest related` per project over the change, 4 workers; ui, browser and cli each on a runner of their own, every other project on the fourth, and the cli cut in two halves by time (`vitest --shard`, [`tools/vitest.shards.ts`](../tools/vitest.shards.ts)): the first on the third runner, the second on the fourth. A UI run the plan predicts long (all of it, or test files it reaches that took 180 s or more in CI's record, `tools/scripts/test-durations.json`) is cut the same way, its first half on the first runner and its second on the runner the plan predicts lightest (the `groups predicted` line) | a draft only, in place of the app's tests and the packages shards |
| Frontend tests (packages 1/4 to 4/4) | `npm run test:packages` (core, browser, sdk, extension and the headless CLI, whose tests build it and pair two bots) in 4 shards balanced by time ([`tools/scripts/test-shards.mjs`](../tools/scripts/test-shards.mjs), `tools/scripts/test-durations.json`), less the integration tests (next row). The packages' jobs and the app's together are `npm test` |
| Integration tests | the package tests that start real peers, daemons or a DHT, listed in [`tools/scripts/integration-tests.json`](../tools/scripts/integration-tests.json) (about 40% of the packages' time, and most of their flakes), on two runners: `test-shards.mjs --integration <n> 2`, the CLI's two-peer story first on the first, with nothing beside it. The shards and the draft tier leave them out (`GHOSTLY_INTEGRATION=0`, `quarantined()` in `tools/vitest.shared.ts`); a plain `npm test` keeps them. `test:affected` names the ones a change reaches and runs them only with `--integration`. Nightly on `dev` too (`e2e-full.yml`) | as the packages' tests | not in a draft; skipped when every change is under `docs/`, or under `apps/website/` outside the site files the packages' tests read |
| CLI on Linux ARM64 | the CLI packed as npm publishes it, installed into an empty folder, starts a daemon with WebRTC and calls, on an arm64 runner (the CLI's whole suite runs there nightly: `cli-arm64-nightly.yml`, below) | as the packages' tests |
| Frontend builds | `npm run build`, `check:desktop-bundle`, `build:extension`, `build:web`, `test:sdk-example` | not in a draft |
| Tauri Backend | `cargo fmt --check`, `clippy -D warnings`, `build`, `test` for `apps/desktop` (+ `native/transports`) | only when something it reads changed (`RUST_INPUTS` in `ci-changes.mjs`: `apps/desktop/`, `native/transports/`, `Cargo.*`, `rust-toolchain.toml` and the few files the crates' tests read; the list is tested against their `include_str!` and `CARGO_MANIFEST_DIR` paths), or, when not a draft, `ci.yml` or `ci-changes.mjs`. A tested push to `dev` runs it only to save the Cargo cache pull requests restore: when that cache is already there for its key (`Cargo.lock` and toolchain), it stops after the lookup |
| Website, Website browser checks (1/4 to 4/4) | `npm run sync:references` (the generated files are not committed), the site's deck check, lint (dashes included), `npm test` (the site's script tests, WISP content has one source among them) and types; its Playwright checks in 4 shards balanced by time (`apps/website/e2e/shard.mjs`, `apps/website/e2e/durations.json`) | only when something the site reads changed (`WEBSITE_INPUTS` in `ci-changes.mjs`); the browser checks not in a draft |
| Desktop media, Desktop on macOS | voice recordings in WKWebView; on a Mac, the specs of `e2e/desktop-macos/` (two apps call and share an app, notifications, links, a 100 MB video from the stored file, …) (`desktop-macos.yml`) | not in a draft; skipped when every change is under `apps/website/` or `docs/` |
| CI Success | the required check: fails if any job failed, or was skipped without the gate saying so. A pull request into `dev` merges only with it green and the branch up to date with `dev` | always; named CI Success (draft) in a draft, which the ruleset does not count |

The gates are tested in `tools/scripts/test/ci-changes.test.ts`. If the file lookup fails, CI Success fails: nothing is skipped by accident.

**The Rust toolchain.** CI, the release and your own `cargo` anywhere in the tree build with the Rust that [`rust-toolchain.toml`](../rust-toolchain.toml) names (rustup installs it on first use), never the newest stable of the day: a new Rust release changes nothing until someone raises it. To raise it, in a pull request of its own: set `channel` to the new version, run `cargo fmt --manifest-path apps/desktop/Cargo.toml -- --check` and `cargo clippy --manifest-path apps/desktop/Cargo.toml -- -D warnings` and fix what the new rustfmt and clippy find, in the same pull request. Rebuild the browser Iroh in that pull request too (`node tools/scripts/build-iroh-web.mjs`, which needs the tools listed at the top of that script): `irohWebBuild.test.ts` fails while `packages/iroh-web/pkg/BUILD.json` names another rustc. A change to the file alone runs Tauri Backend and `irohWebBuild.test.ts`. Once per Rust release (every six weeks) is enough.

Other workflows:

| Workflow | What | When |
|---|---|---|
| Security (`security.yml`) | known advisories in the lock files (OSV, `tools/scripts/security-scan.mjs`) | pull requests, pushes, every morning |
| E2E (`e2e.yml`) | web and extension e2e, the Desktop specs on Linux, compatibility with older releases | before every release (`release.yml` calls it) and by hand |
| E2E (full) (`e2e-full.yml`) | `npm run e2e:full` (gated suites included) and the combination matrix | nightly on `dev` and by hand |
| CLI on Linux ARM64 (nightly) (`cli-arm64-nightly.yml`) | `npm run test -w @ghostlytools/cli` on an arm64 runner, voice calls included, with ffmpeg installed so the voice note tests that need it run (the x64 shards skip them); a red night opens an issue, or comments on the one still open | nightly on `dev` and by hand |
| E2E (perf) (`e2e-perf.yml`) | the `@perf` web tests on one worker; each time budget's value in the run's summary and its `perf.json` artifact | nightly on `dev` and by hand |
| E2E (compatibility) (`e2e-compat.yml`) | the current web app against a real v0.4.0, v1.1.4, v1.1.5 and the newest release | nightly, before every release, by hand |
| Desktop on macOS (`desktop-macos.yml`) | as in CI | also nightly, and by hand with `repeat` |
| Merge queue (`merge-queue.yml`) | the merge train: lands pull requests labelled `queue` on `dev` and `epic/*` in batches ([below](#the-merge-queue)) | when `queue` or `queue:priority` is added or `queue:hold` comes off (not the train's own `queue:conflict` and `queue:failed`), as Queue label's run ends, when CI ends on the head of a queued pull request or of a batch, or on a push to a base with a train when that commit is still its tip (a red batch held while the base's own CI runs goes on then) (not a run that was cancelled, and not CI on a pull request that is not in line: the workflow starts and lists no base, so no train runs), on a person's push to `dev` and `epic/*` (not the train's own), on a 15-minute schedule that GitHub keeps only loosely (5 to 26 hours apart from 2026-12-01), by hand |
| Queue label (`queue-label.yml`) | nothing but end: its end starts the merge queue with the pull request's head (GitHub refuses to start `pull_request_target` on a public repository, since 2026-12-02); no secret, no permission, no checkout | `queue` or `queue:priority` added, `queue:hold` taken off (any other label skips it); never on a pull request that conflicts with its base, which GitHub starts no `pull_request` run for ([below](#the-merge-queue)) |
| Desktop media streaming (`desktop-media.yml`) | a 100 MB video plays and seeks from the stored file in WebKitGTK (Linux) and WebView2 (Windows), `e2e/desktop/video-stream.spec.ts` | pull requests that touch the file stream, the file store or the video bubble (not drafts or merge train batches: leaving draft runs it); nightly; by hand |

### The merge queue

`dev` merges only a branch that is up to date with it and has CI Success green. Pull requests get there through the **merge train** (`merge-queue.yml`, [`tools/scripts/merge-train.mjs`](../tools/scripts/merge-train.mjs)), one train per base (`dev` and each `epic/*`):

- A reviewed, green pull request gets the label `queue`. The line is `queue:priority` first (flake and test fixes, which unblock everyone; alone, without `queue`, it puts a pull request in the line too; while the train holds a red batch for CI Success red on the base itself, one such pull request goes ahead of it alone, as the red batch below says), then the time `queue` was added. A draft, or one whose last commit has neither CI Success nor the draft's fast tier (CI Success (draft)) green, or CI Success red, waits and keeps its place. So does one labelled `queue:hold`, whatever else it has (`queue`, `queue:priority`, green CI): the train never boards or lands it, its position comment says it is on hold, and it boards once the label comes off (taking it off starts a train run, except on a pull request that conflicts with its base: see below). The train never takes `queue:hold` off itself. A re-run keeps it too, but a pushed fix takes it out of the line (`queue` vouches for the reviewed head), and it joins again at the back once it is reviewed and queued; the position comment says which fixes cost the place. CI plans each run from the files the pull request changed against the base it had then, so a second run on the same commit for another base (the pull request retargeted, or a second one from the same branch) can be green without the tests these files need. The train checks a green run's skipped jobs against the plan for the pull request's own files and passes over a run that skipped too much: the run before it counts, and with none the pull request waits for a new run: closing and reopening it starts one and keeps its place (a re-run plans from the same merge commit, and its `ci-changes.mjs`, so it skips the same jobs again). A run that ended cancelled (or skipped, or never started) says nothing about the commit either: the run before it on the same commit counts, so leaving draft's second run, cancelled seconds after it started, never hides a green (or red) one. A newer run still going is waited for. The fast tier is read the same way.
- With no batch open, the train waits for company: a batch leaves once 3 pull requests in line can board, or once the one that has waited longest has waited 15 minutes since it could (since `queue`, or since its CI turned green if that came later), or at once when one has `queue:priority`; until then its log says it is holding, and so does each held pull request's position comment, with the time after which the batch leaves at the train's next run (the workflow starts a run at that time: GitHub keeps its 15-minute schedule only loosely, hours late since 2026-12-01) (the first in line still lands at once if it is green on its own full run at the base's tip: that costs no CI run). Then it takes up to 12 from the front of the line and builds `batch/<base>-<time>` on the base's tip, one squash commit per pull request (`<title> (#n)`). It opens that as a pull request, and CI runs once for all of them: that full run is the gate, so a pull request whose own full CI is still running boards on its fast tier, and the train cancels that run (when its token may cancel workflow runs) to free the runners. It does so before boarding too, while the pull request waits in line, once its head is behind the base and its fast tier is green: such a head never lands on its own run (only a lone pull request at the base's tip does). Its position comment says so: `gh pr checks` lists each cancelled job as "fail", and those are not failures. One that conflicts leaves the line with `queue:conflict` and a comment.
  - One that merges cleanly onto the base by itself but conflicts with a pull request aboard ahead of it does not leave the line: it keeps its place, its position comment names that pull request, and it boards the next batch, after it (merging the base into it would change nothing until then). Only a conflict with the base itself gets `queue:conflict`.
- A green batch lands with one commit per pull request.
  - On `dev` the train merges the batch's pull requests one at a time, in the batch's order, each with GitHub's squash merge. Each one shows as merged, and the batch closes with a comment that lists them. Before the first merge `dev` must still be where the batch was built. After each one, `dev`'s new commit must hold exactly the files of the batch's commit of that pull request, so what CI tested is what landed. If it does not, the landing stops with an error in the run log and a comment on the batch, nothing is reverted, and the rest go back to the line.
  - A pull request of the batch that got new commits, lost `queue`, or got `queue:hold` stops the landing too: the ones ahead of it land, it and the ones after it do not. The train reads every label again at the start of each run, and a batch never lands in the run that built it.
  - A run that stops half way is picked up by the next one, which reads from GitHub what already merged. It goes on only while `dev` still holds what the batch tested up to there. Otherwise the batch closes and the rest go back to the line.
  - For this the queue app must be on the bypass list of `dev`'s ruleset (pull requests only), because a pull request of a batch is seldom up to date with `dev` by itself. Until it is, GitHub refuses the first merge and the batch lands by its own rebase merge, with a warning in the log. Those commits are not signed, and the originals close with "Merged via #<batch>". Only a rule's refusal (or squash merges turned off) does that. If the first pull request left the line in the meantime (turned into a draft, closed, new commits), nothing lands and the batch closes as for any change. "Not mergeable" or "Base branch was modified" is asked twice more, 5 s apart; if GitHub still refuses, nothing lands and the batch closes.
  - On an epic the batch lands by a fast-forward of exactly the tested commits, and the originals close with "Merged via #<batch>".
- One pull request alone gets no batch. If its head already holds the base's tip and CI Success is green on it, the train merges it right away (GitHub's squash merge on `dev`, fast-forward on an epic), with no new CI run. If it is behind, the train rebases its branch onto the tip (a push with `--force-with-lease`, so your own push wins), waits for CI on that commit, and then merges it. Red there gets one more run, then `queue:failed`. A fork, or a head branch named `dev`, `main`, `master`, `epic/*`, `batch/*` or `claude/security-auto-*`, goes the batch way: the train never pushes to a branch whose pushes a workflow acts on (`claude/security-auto-*` is the security routine's). So does one whose branch is also the head of another open pull request (into another base), or whose branch's pull requests the train cannot read in full: the push of its rebase would move that one's head too, and the run on that commit would not count as its own. So does a pull request whose commits do not rebase onto the tip, for example one that resolved a conflict by merging the base in: a rebase skips that merge, and the batch's squash merge takes the branch as it is. If that conflicts too, it gets `queue:conflict`.
- Signatures: GitHub writes and signs the commit of a squash merge, so what the train lands on `dev`, alone or in a batch, shows as **Verified**. The message is the same both ways: `<title> (#n)`, then one `* <subject>` line per commit. The train reads each new commit back and logs a warning if it is not verified. GitHub never signs a rebase merge, and a fast-forward pushes commits as they are, so a batch that fell back to the rebase merge and everything that lands on an epic show as Unverified.
- A red batch is split in halves until the pull request that breaks CI is found. A pull request alone in a red batch gets one more try (flakes), then `queue:failed` and a comment, and the others land. While CI Success is red (or still running) on the base itself, nobody is blamed: the red batch, or the red pull request alone, stays in flight until the base moves or its CI turns green, nothing else boards, and every queued pull request's comment says the train is on hold for it. The train is the only thing that moves the base, so a red that is no flake would hold the line for good. While the base is red (not while its CI still runs), one pull request with `queue:priority` that is not in the held batch therefore goes ahead of it alone, on the tip, as any lone pull request does (merged at once if green at the tip, else rebased and its CI waited for), and the held batch stays open, parked. Once it lands, the base has moved and the held batch is rebuilt on the new tip at the train's next run (a held pull request alone is rebased onto it). If it is red, it is blamed as any lone one (one more run, then `queue:failed`), and the hold goes on. One whose commits do not rebase onto the tip (its branch resolved a conflict in a merge of the base, which a rebase skips) cannot go alone, and no batch goes past the hold: it leaves the line with `queue:conflict` and a comment saying to rebase it onto the base without that merge, and the next pull request with `queue:priority` goes in the same run. One such pull request goes at a time. A red batch or lone pull request that holds a `queue:priority` pull request is not held for the base's red (it is while the base's CI still runs): it is split, or gets its one more run, as on a green base, so a fix that boarded with others, or whose own run flaked once, is not parked for good. After 30 minutes on hold, the comments also say what to do: re-run the failed jobs of CI on the base if its red is a flake, or give the pull request that fixes it `queue:priority`.
- GitHub sometimes makes no `refs/pull/<n>/head` for an open pull request. The train then fetches its head from its own branch, when that is in this repository and still holds the queued head. One it cannot fetch at all gets `queue:failed` and a comment, and the rest of the line goes on without it.
- GitHub may refuse the squash merge of a pull request in a green batch with a 403 (for example "Resource not accessible by integration"), with nothing changed on it. The batch closes and the pull request goes back to the line, and its comment says GitHub refused it. Refused again at the same head in a later green batch, it gets `queue:failed` and a comment, and the rest of the line lands without it: without that, every run would board it again, each time with a full batch CI run.
- The queue app may not push a branch whose commits change `.github/workflows/` (its token has no `workflows` permission), so a pull request that changes a workflow never boards a batch and is never rebased. Up to date with `dev` and green on its own full CI, it lands alone with GitHub's squash merge, which pushes nothing; up to date while that run still goes, it waits in line for it. Behind `dev` (or into an epic, which lands by a push), it leaves the line with `queue:hand-merge` and a comment: a coordinator updates its branch (`gh pr update-branch`, with a token that may) and, once CI Success is green, merges it with `gh pr merge --squash` or adds `queue` again. GitHub also refuses the queue app's merge of a pull request whose branch lacks `dev`'s last workflow change (its diff against `dev` holds that workflow), even one that changes no workflow itself: it leaves the line with `queue:hand-merge` before it boards, and a coordinator updates its branch and adds `queue` again once CI Success is green.
- Each queued pull request has one comment that says its place in line. It also records the head that was queued: `queue` vouches for that reviewed head, so a later push takes the pull request out of the line. What it records counts only while the train wrote the comment last: a pull request whose comment someone else edited counts as if it had none (a head pushed after `queue` was added leaves the line), and the train writes the comment again.
- A label reaches the train only as Queue label's run ends (`queue-label.yml`, on `pull_request`), and GitHub starts no such run on a pull request that conflicts with its base: "Workflows will not run on `pull_request` activity if the pull request has a merge conflict" ([Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)). So `queue` or `queue:priority` added, or `queue:hold` taken off, on such a pull request starts no train run. The train sees it at its next run started by another event: CI ending on the head of a queued pull request or of a batch, a person's push to the base, the time a waiting batch leaves at, the 15-minute schedule (which GitHub keeps only loosely, hours late since 2026-12-01), or a run by hand (`gh workflow run merge-queue.yml`). That run deals with the conflict as with any other: a note in the position comment, or `queue:conflict`. Resolve the conflict before adding the label, and the label wakes the train at once.

So a finished pull request needs `gh pr ready`, a review, and the label. Don't arm auto-merge. After a conflict, a failure or a new push, fix it, get it reviewed, and add `queue` again; it goes to the back of the line, and the train takes its `queue:conflict`, `queue:failed` or `queue:hand-merge` off. To keep a pull request off the train (a feature waiting for the next minor, a change waiting on a decision), add `queue:hold`: it waits in line and keeps its place while it has `queue`, and lands only once the hold comes off. Taking `queue` off works too, but loses the place; a `queue:failed` you add yourself while it still has `queue` is taken off at the train's next run. An epic's umbrella pull request never boards: it merges into `dev` with a merge commit.

The workflow acts as a GitHub App (secrets `QUEUE_APP_ID`, `QUEUE_APP_PRIVATE_KEY`): a batch pushed with the workflow's own token would start no CI. Without the secrets each run ends green with the notice "queue app not configured", and one maintainer machine runs the train instead: `node tools/scripts/merge-train.mjs --run --every 300` (with its gh login). It holds a lock, so only one runs per clone, and it stops by itself once the workflow runs a train or finds the queue app configured. `--dry-run` (or **dry run** when you run the workflow by hand) shows what it would do and changes nothing.

The app's e2e suites do not run on pull requests: they would hold up every merge. See [e2e/README.md](../e2e/README.md#when-they-run).

## Coverage

`npm run coverage` runs each package's unit tests with V8 coverage and writes the table below. There is no threshold in CI yet.

<!-- coverage:start (generated by `npm run coverage`; do not edit by hand) -->

Unit tests only, measured on 2026-09-24 with `npm run coverage` (gated suites skipped).

| Package | Lines | Statements | Functions | Branches |
|---|---:|---:|---:|---:|
| core (`packages/core`) | 99.27% | 97.74% | 96.76% | 96.61% |
| browser (`packages/browser`) (some tests failed) | 75.12% | 70.08% | 64.17% | 64.17% |
| sdk (`packages/sdk`) | n/a | n/a | n/a | n/a |
| ui (`.`) | 2.87% | 2.52% | 1.97% | 2.25% |

n/a: the package only re-exports code that lives (and is counted) elsewhere.

<!-- coverage:end -->

## The map

The map itself (every feature's row per kind of test, the gaps, the test files that declare nothing) is not committed: it changed with every feature, and pull requests open at the same time conflicted in it. Get it when you need it:

- `npm run test:map -- --matrix` prints every feature's row;
- `npm run test:map:write` writes it as Markdown to `docs/test-map.md` (ignored by git);
- every CI run shows it on the run's summary page (Frontend lint and types job).

## Combination matrix

Each feature is tested on its own elsewhere; this section is about the pieces together. `e2e/matrix/` describes the
dimensions (clients, transport, delivery, wallet, rail and source, identity proof, groups, profile, locale, viewport)
and their constraints as data, generates the fewest scenarios that put every pair of values together at least once
(and every client × transport × delivery combination), and runs each one as a whole story: pair, talk both ways,
send a file, share a proof, pay, go offline and back, restore. A scenario whose infrastructure is not up is skipped
with the reason, not failed.

```bash
npm run e2e:matrix                          # every scenario (reads .env.e2e from npm run e2e:infra:up)
npm run e2e:matrix -- --only <id>           # reproduce one
npm run e2e:matrix -- --list                # print the matrix
npm run e2e:matrix -- --docs                # and write the table below
```

In CI, `gh workflow run e2e-full.yml --ref <branch> -f jobs=matrix` runs the four browser shards and the report only.
A step that reads the app's words goes through `either`, `alternatives` or `containing` (e2e/matrix/actors.ts), or
a test id: one person in a scenario may read the app in Portuguese.

What the first full run found (2026-09-24, dev at `8fd41d4`, a local mint and MinIO, the regtest stacks down):

- **Restoring a backup in the extension leads nowhere.** The extension has one profile only, and the restore adds a new profile it cannot switch to, so the restored chats are out of reach (on the web, Ghostly switches to the restored profile). This is all 20 failures: every scenario where B is the extension and restores. Fixed since: the extension keeps several profiles and switches to the restored one (#171, `e2e/extension/profiles.spec.ts`).
- **Leaving DHT-only after the contact reloaded was slow to go live again.** WebRTC came back after about 70 s in one repro, and not within 3 minutes once (`mx-656deae3`, which passed when run again). Fixed since. Each side learned the other's switch only at its next 30 s mailbox read, and the switch itself could wait for that read before it went out. An offer that arrived while one side was still blocked was dropped for good, so the dialler waited out its 90 s connect timeout. Measured with `E2E_DHT_BACK_RUNS=20 npx playwright test e2e/web/dht-back-timing.spec.ts`: 33 to 128 s before, seconds after (see [DHT delivery](DHT-DELIVERY.md)).
- A message sent while the contact's old session is still closing ended "Delivery unconfirmed" with a Retry button, and was not sent again by itself once the link was back. Fixed: it is `queued` and sent again by itself under the same id ([automatic resend](wisps/PAIRED-CHAT-INCREMENT.md#automatic-resend)). The `restore` block now writes at once, and `e2e/web/auto-resend.spec.ts` covers it.
- The harness had to learn a few things the app does on purpose:
  - NIP-07 is never offered in the extension.
  - A DHT chat carries one text at a time until its receipt arrives.
  - The invite card keeps the last delivery choice.
  - An extension peer only goes away through the Offline switch.
  - Nicknames travel with messages.
- Switching the language left `<html lang>` unchanged. Fixed since: `<html lang>` and `<html dir>` follow the language from the first paint.

Blocks not run in that run: every Testnet payment on LND, Core Lightning, NWC, Breez, Arkade, Bark, BDK and USDT, which needed their regtest stacks. The Desktop scenarios needed a pairing adapter for the Linux harness.

What the second full run found (2026-09-24, dev at `145aef7` with the payment blocks of `e2e/matrix/rails.ts`, `e2e/infra` up, 3 workers on a Mac; the table below). Every rail's payment step ran except Breez's, whose regtest `e2e/infra` cannot host (a funded `GHOSTLY_BREEZ_COUNTERPART` turns it on). Per rail, the scenarios whose payment step ran:

| rail | scenarios with Testnet payments | payments passed | where the others stopped |
|---|---|---|---|
| Lightning · LND | `mx-a5a6a591`, `mx-b0ef6dcb` | 2 (one after the harness fix) | |
| Lightning · Core Lightning | `mx-5157e729`, `mx-645445f7`, `mx-81f3e761` | 3 | |
| Lightning · NWC | `mx-1935a65f`, `mx-6f03ddb7` | 2 | |
| Lightning · Breez | 6 scenarios | skipped: Breez's hosted regtest, no counterpart wallet | |
| Ark · Arkade | `mx-3baa1439`, `mx-9acd4293`, `mx-be9c550d`, `mx-c9cc118b`, `mx-d6f3c59a` | 0 | expired coins that cannot be recovered (below) |
| Ark · Bark | `mx-341a13bf`, `mx-d905a954` | 2 (both then stop at the extension restore) | |
| Bitcoin · BDK | `mx-337ad5a9`, `mx-7e9761e0`, `mx-d182760c` | 3 (one then stops at the extension restore) | |
| USDT | `mx-3fdf6123`, `mx-7ce4862a`, `mx-afa22259`, `mx-e5939806` | 4 (one then stops at the extension restore) | |

New failures, each reproducible with `npm run e2e:matrix -- --only <id>` (or `--combo` with the values, since ids change with the table):

- **Arkade: coins past their expiry are shown as recoverable, but cannot be recovered or spent** (`mx-be9c550d`, `mx-c9cc118b`, `mx-d6f3c59a`, `mx-3baa1439`, `mx-9acd4293`; also `--combo client=web-web,transport=webrtc,delivery=live,wallet=testnet,rail=ark-arkade,identity=none,group=none,profile=fresh,locale=en,viewport=desktop`). About three minutes after A is funded (arkd's regtest expiry, `ARKD_VTXO_TREE_EXPIRY: 180`), the wallet says "… test sats expired before they were renewed … recover them", **Recover** answers "No recoverable VTXOs found", and paying says "Insufficient Ark balance". The SDK counts a coin recoverable once its expiry time has passed (`isExpired`), while `recoverVtxos` takes only coins the server has swept, and the sweep waits for the chain's time to pass the expiry, and on an idle regtest chain no block moves it. With blocks mined (the block mines while it recovers) the coins are recovered, but the balance does not come back within two minutes. On a real network the window is shorter, but it is the same gap: a balance the wallet shows, cannot spend and cannot recover. Fixed since (#787): the SDK settled those coins without the forfeit arkd still asks for until its sweep, so the batch failed and arkd banned the coins for a while (the recoverable row only hid while that batch ran). The wallet now shows them as waiting for the sweep and offers Recover once they are swept; swept sats too few for a coin of their own (under arkd's dust limit, which a small payment made from coins about to expire leaves its payee) are shown apart, since `recoverVtxos` cannot take them yet. On e2e/infra the sweep comes about 180 blocks after the batch confirmed (`ARKD_VTXO_TREE_EXPIRY: 180` is in blocks), and the tests mine until it has.
- **USDT (and Ark): after a chat Send, the payer's composer shows a fresh review of the same payment**, status "pending", with **Approve payment** again, once the payee's request turns Paid (`--combo client=web-web,transport=webrtc,delivery=live,wallet=testnet,rail=usdt,identity=none,group=none,profile=fresh,locale=en,viewport=desktop` three runs out of three; `mx-3fdf6123` and `mx-7ce4862a` on a second pass after dev's new Select, though not in the full run: it depends on timing). Approving it again is refused ("This payment was already submitted or could not be saved"), so nothing is paid twice, but the person is asked to pay again. The block records it as a soft failure and goes on.
- **USDT: a second payment approved while the first is unconfirmed fails with "This payment was already submitted or could not be saved"** instead of saying to wait for the first one (one unconfirmed payment per EVM account, `persistence.ts` `pendingNonce`). Fixed since (#757): only a review at a nonce an earlier payment still holds is refused.
- **BDK: a chat Send cannot raise its fee cap.** It is a fixed 2,000 sats (`ONCHAIN_FEE_CAP`); a request's bubble has a "Maximum fee" field, the composer has none. On the shared regtest chain (about 10 sat/vB) a two-input Send is refused with "The fee (2294 sats) is above your limit of 2000" and the person has no way past it.
- **The extension restore gap from the first run is unchanged**: every scenario where B is the extension and restores still ends at "the restored profile is the one in use" (18 of the 27 failures). Their payment steps ran first and passed. Fixed since (#171).
- Intermittent, store-and-forward with a restored web profile: `mx-ece0bc5f` failed in a different place on each run, and `mx-d182760c` (which passed in the full run) failed on a second pass after its payments had passed: "welcome back" not received by the restored profile within 2 min, then A's hold indicator staying after B had picked the held items up.

The harness learned, in this run: the extension's offscreen engine is not covered by a context's `ignoreHTTPSErrors` (it gets Chromium's `--ignore-certificate-errors`); two workers must not pay over one pair of Lightning nodes at once, nor mine next to an Ark payment (`rails.ts` locks); a slow local mint must not fail whatever test is running when the app polls it.

The Desktop scenarios (2026-09-25, the Linux harness in an `ubuntu:22.04` container on the Mac, `--grep @clients:desktop`, one and then two workers). The client dimension gained `desktop-desktop`, so the table was generated again: the ids of the 82 browser scenarios in the table below are those of the run above, and are reproduced with `--combo` and their values. Desktop drives the chat only (pair, talk, go away and back, pick a transport); its files and wallet steps are skipped with that reason.

| id | clients | transport | result |
|---|---|---|---|
| `mx-19d7784b` | desktop-web | webrtc | ❌ never live: "alice is connected over WebRTC" (Linux Desktop has no WebRTC) |
| `mx-41eb51f3` | desktop-web | webrtc-strict | ❌ never live: "alice is connected over WebRTC" |
| `mx-4b821dc6` | desktop-web | native-fallback | ❌ never live: "alice is connected over WebRTC" |
| `mx-7ff28d43` | desktop-web | iroh-only | ✅ once (native refused cleanly, texts over the DHT); ❌ once: the web peer, back after closing its page, did not get Desktop's text within 4 min |
| `mx-7cb6de71` | desktop-web | hyperdht-only | ✅ partial (files and wallet skipped) |
| `mx-cd74c451` | desktop-desktop | webrtc | ❌ never live: "alice is connected over WebRTC" |
| `mx-85475df9` | desktop-desktop | webrtc-strict | ❌ never live: "alice is connected over WebRTC" |
| `mx-435b1b98` | desktop-desktop | native-fallback | ❌ never live: "alice is connected over Iroh" |
| `mx-61e467e5` | desktop-desktop | iroh-only | ❌ never live: "alice is connected over Iroh" |
| `mx-fd30bf3f` | desktop-desktop | hyperdht-only | ❌ never live: "alice is connected over HyperDHT" |

What they found:

- **On Linux, Desktop never had a live link, with anyone, so Iroh and HyperDHT were never used** (superseded: since the one-chat model, #209, #229 and #235, two Linux Desktops go live natively from the DHT; see the next run below). WebKitGTK (Ubuntu 22.04's `libwebkit2gtk-4.1`) has no `RTCPeerConnection` at all, and a first session needs WebRTC on both sides. `GhostLink.dial` says so: "No common available transport. Initial pairing requires WebRTC on both peers." The native transports' addresses are exchanged inside a session WebRTC authenticated first ("Peer native address unavailable; reconnect WebRTC once to exchange endpoints"). Two Linux Desktop apps pair, and they talk, go away and come back, but always over the DHT ("DHT · offline text"). Both offer Iroh and HyperDHT, show no transport error, and never dial either. A Linux Desktop and a browser meet the same way. On macOS (WKWebView) and Windows (WebView2) WebRTC exists, so this is Linux's own. Nothing here exercises Iroh or HyperDHT until a pair can start without WebRTC, or the harness drives Desktop on Windows.
- The harness learned: WebKitGTK draws an emoji as an image, which a text match does not see (Desktop texts have none); Desktop reads the clipboard natively, so its join types the invite in the field an empty clipboard opens; two apps need a home each, or they share one WebKit store.
- Intermittent (`mx-7ff28d43`): after the web peer closed its page and opened it again, the text the Desktop peer wrote meanwhile over the DHT did not arrive within 4 minutes. It arrived in the other run.

The Desktop scenarios again (2026-09-25, #244, the nightly job "Combination matrix (Desktop)" on `ubuntu-22.04`, run by hand with `jobs: desktop`). Since the one-chat model a first contact does not need WebRTC: the pair opens On DHT, each side publishes its native descriptors in its capability record, and the other dials them (`e2e/desktop/native-upgrade.spec.ts`, about 40 s to live). The matrix's `wanted()` (e2e/matrix/desktop.ts) now expects:

| transport | desktop-desktop | desktop-web |
|---|---|---|
| `webrtc` (Automatic, fallback on) | live on Iroh or HyperDHT | not live, texts over the DHT |
| `webrtc-strict` | live on Iroh: a Linux Desktop cannot choose WebRTC (its option is off, with the reason), and Fallback off keeps it to its first transport | not live, texts over the DHT |
| `native-fallback` | live on Iroh | not live, texts over the DHT |
| `iroh-only` | live on Iroh | not live, texts over the DHT |
| `hyperdht-only` | live on HyperDHT | not live, texts over the DHT |

Desktop↔web has no live transport in common: the matrix's browser has WebRTC only (its fixture keeps Iroh off, having no relay to give it, and HyperDHT needs a relay too), and WebKitGTK has none. The Connection options say so: an option is off for what either app lacks, so the Desktop offers its browser contact nothing.

Run [36150795904](https://github.com/MiguelMedeiros/ghostly/actions/runs/36150795904): **10 of 10 passed** in 8.6 min (2 workers), and so did the Desktop specs, `native-upgrade.spec.ts` included. Each desktop-desktop scenario took about 2 min, and each desktop-web one about 1 min. The runs before it found what is below. One was left as a finding: in the third run, `mx-fd30bf3f` (`hyperdht-only`) asked for HyperDHT while the pair was live on Iroh but before the contact's record had named HyperDHT. The switch failed ("no permitted transport connected"), and with Fallback off the chat stayed on "Connection issue" for 3 minutes without trying HyperDHT again. Fixed in #256 (WISP 100, "A chosen transport not reached yet"): the chat waits for it ("On DHT · waiting for HyperDHT"), tries again when the contact's record names it and on the background pace, and lands. The `hyperdht-only` block now asks for HyperDHT before the pair is live, the order that failed, and checks both sides reach it without ever reading "Connection issue"; the other values still act on a pair already live, as a person meets the menu. The same order is proven in-process (`packages/browser/test/transportPending.test.ts`, both key orders) and on the web with Iroh (`e2e/web/transport-wait.spec.ts`).

To run only these, dispatch "E2E (full)" with `jobs: desktop` (the Desktop scenarios and specs, then the matrix report):

```bash
gh workflow run e2e-full.yml --ref <branch> -f jobs=desktop
```

What it found:

- **Turning Fallback off failed on a Linux Desktop in Automatic** with "Transport unavailable". The popover's switch sends the chat's preference back, and Automatic reported WebRTC, which the app does not have. Automatic now reports the app's own first transport (`automaticTransport`: WebRTC where there is one, else Iroh, then HyperDHT), which is also what choosing Automatic asks the link for (before, whichever endpoint had started first).
- The harness learned: the Connection options are `role=radio` buttons (no longer inputs), and the Desktop person must wait for its choice to be drawn before flipping Fallback, which sends the preference the page shows.

<!-- matrix:begin (tools/scripts/matrix-docs.mjs writes this section; edit the text above it) -->

Last full run: 2026-09-24.

**82 scenarios**: 50 passed (5 of them with blocks skipped), 27 failed, 5 skipped · 63 min · seed 20260924; 25 failed after the two reruns marked in the table, once the harness was fixed

| id | clients (A↔B) | transport | delivery | wallet network | rail · source | identity proof | group | B's profile | B's language | B's screen | result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `mx-00812e0d` | web-web | webrtc | dht | testnet | ln-breez | domain | link | restored | en | phone | ✅ partial; payments: needs Breez's hosted regtest, which e2e/infra cannot run offline, with a funded counterpart wallet (GHOSTLY_BREEZ_COUNTERPART; its |
| `mx-01bfacbf` | web-web | webrtc | store-forward | testnet | cashu | ssh | mesh | restored | pt | phone | ✅ |
| `mx-049fe697` | web-web | webrtc-strict | dht | testnet | ln-mint | domain | mesh | fresh | pt | phone | ✅ |
| `mx-04ceb838` | web-web | webrtc-strict | store-forward | mainnet | ln-lnd | nostr | mesh | restored | en | desktop | ✅ |
| `mx-0cbf88d2` | web-web | webrtc-strict | dht | mainnet | usdt | oidc | link | restored | en | desktop | ✅ |
| `mx-117f3606` | web-web | webrtc-strict | live | testnet | ln-breez | oidc | mesh | fresh | pt | desktop | ✅ partial; payments: needs Breez's hosted regtest, which e2e/infra cannot run offline, with a funded counterpart wallet (GHOSTLY_BREEZ_COUNTERPART; its |
| `mx-11cbc491` | web-extension | webrtc | dht | mainnet | ln-nwc | nostr | mesh | fresh | pt | desktop | ✅ |
| `mx-124526e9` | extension-web | webrtc-strict | dht | mainnet | ln-lnd | pgp | none | restored | pt | phone | ✅ |
| `mx-13ebe93c` | web-web | webrtc-strict | live | mainnet | btc-bdk | domain | none | fresh | en | phone | ✅ |
| `mx-184f599d` | web-extension | webrtc-strict | store-forward | mainnet | ln-cln | pgp | link | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-1935a65f` | extension-web | webrtc-strict | live | testnet | ln-nwc | pgp | none | fresh | en | desktop | ✅ |
| `mx-19d7784b` | desktop-web | webrtc | live | mainnet | cashu | none | none | fresh | en | desktop | ⏭️ needs a Desktop peer: the Linux harness drives one app and has no pairing adapter yet (Linux + tauri-driver only) |
| `mx-21e913b7` | extension-extension | webrtc-strict | live | mainnet | ln-lnd | none | mesh | restored | en | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-295308fa` | extension-extension | webrtc | dht | mainnet | ln-breez | bitcoin | none | restored | en | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-301c9017` | extension-web | webrtc | dht | mainnet | ln-mint | ssh | mesh | restored | pt | desktop | ✅ |
| `mx-33159ca5` | extension-web | webrtc-strict | store-forward | mainnet | btc-bdk | none | mesh | fresh | en | phone | ✅ |
| `mx-337ad5a9` | web-extension | webrtc-strict | live | testnet | btc-bdk | ssh | link | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-341a13bf` | extension-extension | webrtc-strict | live | testnet | bark | none | mesh | restored | en | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-3500014e` | web-web | webrtc-strict | dht | mainnet | usdt | domain | none | restored | pt | desktop | ✅ |
| `mx-3baa1439` | extension-web | webrtc | live | testnet | ark-arkade | pgp | mesh | restored | pt | phone | ❌ alice's recovered coins are back: Error: alice's recovered coins are back |
| `mx-3d75786a` | extension-web | webrtc-strict | dht | testnet | cashu | bitcoin | link | restored | pt | phone | ✅ |
| `mx-3f04ec2c` | web-extension | webrtc-strict | store-forward | mainnet | ln-webln | bitcoin | mesh | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-3f9f2686` | extension-web | webrtc-strict | dht | mainnet | bark | pgp | none | restored | pt | phone | ✅ |
| `mx-3fdf6123` | web-extension | webrtc-strict | live | testnet | usdt | pgp | none | fresh | pt | desktop | ✅ |
| `mx-41eb51f3` | desktop-web | webrtc-strict | live | mainnet | cashu | none | none | fresh | en | desktop | ⏭️ needs a Desktop peer: the Linux harness drives one app and has no pairing adapter yet (Linux + tauri-driver only) |
| `mx-4b821dc6` | desktop-web | native-fallback | live | mainnet | cashu | none | none | fresh | en | desktop | ⏭️ needs a Desktop peer: the Linux harness drives one app and has no pairing adapter yet (Linux + tauri-driver only) |
| `mx-5157e729` | web-web | webrtc-strict | store-forward | testnet | ln-cln | domain | mesh | restored | pt | desktop | ✅ |
| `mx-51a33a14` | extension-web | webrtc-strict | dht | testnet | ln-breez | ssh | mesh | restored | pt | desktop | ✅ partial; payments: needs Breez's hosted regtest, which e2e/infra cannot run offline, with a funded counterpart wallet (GHOSTLY_BREEZ_COUNTERPART; its |
| `mx-55192bc3` | extension-web | webrtc-strict | live | mainnet | ln-webln | none | mesh | fresh | pt | desktop | ✅ |
| `mx-58b78852` | web-extension | webrtc | live | mainnet | ln-cln | nostr | mesh | restored | pt | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-5e6df188` | web-web | webrtc-strict | dht | mainnet | cashu | oidc | none | restored | en | phone | ✅ |
| `mx-645445f7` | web-web | webrtc | dht | testnet | ln-cln | oidc | none | fresh | en | desktop | ✅ |
| `mx-656deae3` | web-web | webrtc-strict | dht | mainnet | bark | oidc | mesh | fresh | en | desktop | ✅ |
| `mx-68e19e49` | web-web | webrtc | live | testnet | ln-webln | domain | link | fresh | en | phone | ✅ |
| `mx-6af1a98b` | web-web | webrtc-strict | dht | mainnet | ln-mint | nostr | mesh | fresh | en | desktop | ✅ |
| `mx-6cd04c4c` | extension-extension | webrtc-strict | dht | mainnet | ln-nwc | bitcoin | mesh | restored | pt | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-6d3c4d08` | extension-extension | webrtc-strict | dht | mainnet | ln-cln | bitcoin | none | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-6d4ae5d2` | extension-extension | webrtc | store-forward | mainnet | btc-bdk | bitcoin | link | fresh | pt | phone | ✅ |
| `mx-6f03ddb7` | web-extension | webrtc-strict | dht | testnet | ln-nwc | ssh | none | fresh | pt | desktop | ✅ |
| `mx-6f68cb51` | extension-extension | webrtc-strict | dht | mainnet | ln-webln | pgp | none | restored | en | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-79a3142e` | extension-extension | webrtc | live | testnet | cashu | pgp | none | fresh | pt | desktop | ✅ |
| `mx-7af621a3` | web-web | webrtc-strict | store-forward | mainnet | ln-nwc | domain | none | restored | en | desktop | ✅ |
| `mx-7b7ecf7e` | web-extension | webrtc-strict | store-forward | mainnet | ln-lnd | ssh | mesh | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-7cb6de71` | desktop-web | hyperdht-only | live | mainnet | cashu | none | none | fresh | en | desktop | ⏭️ needs a Desktop peer: the Linux harness drives one app and has no pairing adapter yet (Linux + tauri-driver only) |
| `mx-7ce4862a` | web-extension | webrtc | store-forward | testnet | usdt | nostr | link | fresh | en | phone | ✅ |
| `mx-7e6dfe22` | web-extension | webrtc-strict | store-forward | mainnet | ln-webln | nostr | none | restored | en | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-7e9761e0` | web-web | webrtc | dht | testnet | btc-bdk | pgp | none | fresh | en | desktop | ✅ |
| `mx-7ff28d43` | desktop-web | iroh-only | live | mainnet | cashu | none | none | fresh | en | desktop | ⏭️ needs a Desktop peer: the Linux harness drives one app and has no pairing adapter yet (Linux + tauri-driver only) |
| `mx-80ae853f` | extension-extension | webrtc-strict | store-forward | mainnet | ark-arkade | ssh | none | fresh | en | phone | ✅ |
| `mx-8107c82d` | web-extension | webrtc-strict | dht | testnet | ln-mint | pgp | link | fresh | en | phone | ✅ |
| `mx-81f3e761` | extension-web | webrtc | dht | testnet | ln-cln | ssh | mesh | restored | pt | desktop | ✅ |
| `mx-85249bc1` | extension-extension | webrtc-strict | store-forward | mainnet | ln-nwc | none | link | fresh | en | desktop | ✅ |
| `mx-87b4fede` | web-extension | webrtc-strict | store-forward | testnet | ln-mint | none | none | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-87f6b54a` | extension-web | webrtc | store-forward | mainnet | bark | bitcoin | link | restored | pt | phone | ✅ |
| `mx-9acd4293` | web-extension | webrtc | dht | testnet | ark-arkade | nostr | mesh | restored | en | desktop | ❌ Expect "toHaveCount": Error: bob's expired coins are recovered |
| `mx-9d9c0dda` | extension-extension | webrtc | store-forward | mainnet | ln-mint | pgp | mesh | restored | pt | desktop | ❌ environment: Chromium did not launch within 3 min under load; the rerun failed on `gpgconf --launch gpg-agent` (the known gpg-agent flake on the Mac) |
| `mx-9da39cc9` | extension-extension | webrtc-strict | live | mainnet | ln-cln | none | none | fresh | en | phone | ✅ |
| `mx-a0dc2a7b` | web-web | webrtc | live | testnet | cashu | domain | none | restored | pt | phone | ✅ |
| `mx-a1e06ffb` | web-extension | webrtc | dht | mainnet | btc-bdk | nostr | mesh | fresh | pt | phone | ✅ |
| `mx-a5a6a591` | extension-extension | webrtc | live | testnet | ln-lnd | bitcoin | link | fresh | en | desktop | ✅ rerun. First run: LND refused from the extension (the harness trusted its self-signed certificate in pages only); passed once the extension was launched trusting it too |
| `mx-af79be02` | web-extension | webrtc | store-forward | testnet | ln-breez | none | link | fresh | pt | phone | ✅ partial; payments: needs Breez's hosted regtest, which e2e/infra cannot run offline, with a funded counterpart wallet (GHOSTLY_BREEZ_COUNTERPART; its |
| `mx-afa22259` | web-extension | webrtc | store-forward | testnet | usdt | ssh | none | restored | pt | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-b0ef6dcb` | web-web | webrtc | dht | testnet | ln-lnd | oidc | none | fresh | pt | phone | ✅ |
| `mx-b6684fa6` | web-web | webrtc | live | testnet | ln-mint | bitcoin | none | fresh | pt | desktop | ✅ |
| `mx-b69daf69` | web-web | webrtc-strict | live | mainnet | ln-mint | oidc | mesh | restored | pt | phone | ✅ |
| `mx-b9a59a32` | web-extension | webrtc-strict | live | testnet | ln-breez | nostr | mesh | fresh | pt | desktop | ✅ partial; payments: needs Breez's hosted regtest, which e2e/infra cannot run offline, with a funded counterpart wallet (GHOSTLY_BREEZ_COUNTERPART; its |
| `mx-bc34cb3d` | web-web | webrtc-strict | live | mainnet | ark-arkade | bitcoin | none | restored | pt | phone | ✅ |
| `mx-be9c550d` | web-web | webrtc-strict | live | testnet | ark-arkade | domain | link | fresh | en | phone | ❌ bob's recovered coins are back: Error: bob's recovered coins are back |
| `mx-beb1331c` | web-web | webrtc | dht | mainnet | ln-lnd | domain | none | fresh | en | phone | ✅ |
| `mx-bf57a381` | extension-extension | webrtc-strict | live | mainnet | usdt | bitcoin | mesh | restored | pt | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-c20b65f4` | web-web | webrtc | dht | mainnet | ln-webln | oidc | none | restored | pt | phone | ✅ |
| `mx-c9cc118b` | web-web | webrtc | store-forward | testnet | ark-arkade | oidc | mesh | restored | pt | desktop | ❌ bob's recovered coins are back: Error: bob's recovered coins are back |
| `mx-d0daad6e` | extension-web | webrtc-strict | live | mainnet | ln-webln | ssh | link | restored | pt | desktop | ✅ |
| `mx-d182760c` | web-web | webrtc | store-forward | testnet | btc-bdk | oidc | none | restored | pt | phone | ✅ |
| `mx-d24c674a` | web-web | webrtc-strict | store-forward | mainnet | bark | domain | mesh | restored | pt | phone | ✅ rerun. First run: the hash navigation raced the reload after the restore switched profiles (harness); passed once it waits the reload out |
| `mx-d6f3c59a` | web-web | webrtc | dht | testnet | ark-arkade | none | link | restored | pt | desktop | ❌ bob's recovered coins are back: Error: bob's recovered coins are back |
| `mx-d905a954` | web-extension | webrtc | live | testnet | bark | nostr | none | restored | pt | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-e22ae62d` | extension-extension | webrtc | dht | testnet | ln-breez | pgp | mesh | restored | en | desktop | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-e4f0c268` | web-extension | webrtc-strict | dht | testnet | cashu | nostr | none | restored | pt | phone | ❌ the restored profile is the one in use: Error: the restored profile is the one in use |
| `mx-e5939806` | extension-web | webrtc-strict | live | testnet | usdt | none | mesh | restored | en | desktop | ✅ |
| `mx-ece0bc5f` | web-web | webrtc | store-forward | mainnet | ln-nwc | oidc | link | restored | pt | phone | ❌ intermittent. First run: the restored web profile did not receive "welcome back" within 2 min; rerun: A's hold indicator stayed after B picked the held items up |
| `mx-fab5c587` | web-extension | webrtc | store-forward | mainnet | bark | ssh | none | fresh | en | desktop | ✅ |

Reproduce one: `npm run e2e:matrix -- --only <id>`.

<!-- matrix:end -->
