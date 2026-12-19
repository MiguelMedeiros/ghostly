# End-to-end tests

Real Chromium against the shipped build: the web app (`apps/web/dist`, served by `vite preview`) and the extension (`apps/extension/dist`). Two or three people per test, each in a browser profile of their own, chatting, sending files, calling and paying each other. Desktop is [its own thing](#desktop): the bundled Tauri app, driven through WebDriver.

```bash
npm run test:affected -- --port 50310   # only the tests tagged with the features your diff touches (docs/TESTING.md)
npm run test:e2e            # everything (builds the web app and the extension first)
npm run test:e2e:offline    # everything but the tests that need the internet
npm run test:e2e:journeys   # only the 15 golden user journeys (`@journey`), about 10 minutes on 2 workers
npm run test:e2e:ui         # pick, watch and debug tests
npm run test:e2e:report     # the report of the last run: traces, videos, screenshots of failures
HEADED=1 npm run test:e2e -- --project=extension   # watch the extension windows
E2E_WEB_URL=https://app.ghostly.tools npx playwright test -c e2e/playwright.config.ts --project=web   # a deployed app

npm run tauri -- build --debug --no-bundle && npm run test:e2e:desktop   # the Desktop app (Linux, Windows)
```

A deployed app is a release build: it ignores the suite's `ghostly-test-*` storage switches. There each peer's Iroh is
pointed at a closed port in Settings → Network (it stays off n0's public relays), and the specs that need a switch
skip (`deployedBuild` in support/fixtures.ts; a URL on this machine is the suite's own build).

Locally Playwright runs `E2E_WORKERS` workers (default 2, so parallel sessions on one machine leave each other room); CI runs 2.

Chromium runs with its sandbox on (`chromiumSandbox: true`, support/chromiumSandbox.ts; Playwright's default is off). A spec
that sets its own `launchOptions` replaces the config's, so it carries `chromiumSandbox: CHROMIUM_SANDBOX` too. Where the
machine has no sandbox to give (a container running as root, a kernel without unprivileged user namespaces), Chromium
won't start: run with `E2E_CHROMIUM_SANDBOX=0`.

## Everything, gated suites included

```bash
npm run e2e:full                              # up → wait → fund → vitest contracts → web + extension e2e → down
npm run e2e:full -- --keep                    # leave the environment running afterwards
npm run e2e:full -- --no-vitest -- --project=web e2e/web/wallet-lnd.spec.ts   # Playwright arguments after the second --
```

Most suites need nothing but the test process (see [No servers](#no-servers)). The ones that pay over a real
network (Ark, Bark, BDK, Bitcoin Core, Core Lightning, Fedimint, LND, NWC, WebLN, USDT, S3, the Cashu mint) need services,
and `e2e/infra/` is all of them in one Docker Compose project: one regtest bitcoind (with a miner wallet) and its
Esplora, arkd, captaind, two LND nodes for the LND suite, two behind the WebLN wallets, two under Alby Hubs with a
strfry relay for NWC, two Core Lightning nodes, a one-guardian Fedimint federation with an LND gateway and an LND peer,
Anvil with the test USDT contract, an S3 server (RustFS), the Cashu test mint and an Iroh relay.
Worthless coins and throwaway keys only. Containers are `ghostly-e2e-*`, host ports `127.0.0.1:47000-47199`.

`e2e:full` starts from nothing and leaves nothing behind: it removes its own project first, brings it up, waits
until every container is healthy and every endpoint answers, funds and opens channels (each suite's `ready`, in
parallel, idempotent), writes `.env.e2e`, runs the gated provider contracts of `@ghostly/browser` (vitest), builds
the extension, runs the whole Playwright suite with every gate on, and removes the project again, on failure and
on Ctrl-C too. Safe to run twice in a row. It exits non-zero if either the contracts or the browsers failed, and
prints how long each phase took.

The container names are fixed, so one machine runs one stack at a time: while another checkout's stack runs, or
something else holds one of its ports, `e2e:full` waits (up to 20 minutes, `e2e/infra/free.mjs`) rather than
removing that stack or failing on "address already in use". If the room never comes, it ends `NOT RUN` with the
reason, and leaves the other stack alone. A stopped container counts as part of that run while anything of its
checkout still runs (a service booting or restarted, a `down` under way). Containers of a checkout that runs nothing,
stopped but not removed (with their volumes) and the same on two polls in a row, end it after that one poll, `NOT RUN`,
naming that checkout by its folder: no wait clears them, and its own `down -v` would remove them, so only their owner
does, with `npm run e2e:infra:down` from that checkout (or `docker compose -p ghostly-e2e down -v` from any copy of the
repo if that folder is gone).

To work on one suite, keep the environment up and run what you want against it:

```bash
npm run e2e:infra:up        # start, wait, fund; writes .env.e2e (again: only tops up what is missing)
npm run e2e:infra:status    # containers, and whether each endpoint answers
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-cln.spec.ts
npm run e2e:infra:reset     # a fresh chain
npm run e2e:infra:down      # remove everything, volumes and .env.e2e included
```

`e2e/playwright.config.ts` loads `.env.e2e` when it exists (a variable set in the shell wins), so with the
environment up every gated suite runs and without it they are skipped. The variables (gates, endpoints, keys)
are listed with what they mean in [`e2e/infra/env.mjs`](infra/env.mjs); specs and support scripts read every
endpoint from there, never a literal port. Their names are stable: other suites build on them.

| Port | Service | Variable |
|---|---|---|
| 47001 / 47002 | bitcoind RPC (`ghostly` / `regtest`) / Esplora (electrs) | `GHOSTLY_BITCOIND_RPC_URL` / `GHOSTLY_ESPLORA_URL` |
| 47010 (+47011 admin) | arkd | `GHOSTLY_ARK_SERVER_URL` |
| 47020 | captaind (Bark) | `GHOSTLY_BARK_SERVER_URL` |
| 47030 / 47031 | LND REST, Alice / Bob (LND suite) | `GHOSTLY_LND_ALICE_URL` / `_BOB_URL` |
| 47040 / 47041 | LND REST behind the WebLN wallets | `GHOSTLY_WEBLN_ALICE_URL` / `_BOB_URL` |
| 47050 / 47051 | Core Lightning Commando websockets | `GHOSTLY_CLN_ALICE_WS` / `_BOB_WS` |
| 47060 | strfry, the NWC relay | `GHOSTLY_NWC_RELAY_URL` |
| 47061-47064 | LND REST and Alby Hubs under NWC | `GHOSTLY_NWC_{ALICE,BOB}_{LND,HUB}_URL` |
| 47070 | Anvil (chain 31337) | `GHOSTLY_USDT_RPC_URL`, `GHOSTLY_USDT_TOKEN` |
| 47080 | S3 (RustFS; MinIO no longer publishes pullable images) | `GHOSTLY_S3_ENDPOINT`, `_KEY`, `_SECRET` |
| 47085 | Iroh relay (`n0computer/iroh-relay:v1.3.0 --dev`, plain HTTP): the browsers' Iroh (WISP 102) goes through it; specs opt in with `peer(name, { irohRelay })`, every other peer runs without Iroh | `GHOSTLY_IROH_RELAY_URL` |
| 47086 / 47087 | AT Protocol PDS (`@atproto/pds`, as `https://pds.ghostly.test`) / PLC directory in memory (as `https://plc.ghostly.test`), `e2e/infra/atproto`; `support/atproto.ts` routes both names and the handles' DNS, and makes an account per test. The Bluesky spec opens the app at 127.0.0.1 (AT Protocol's development client returns only there) | `E2E_ATPROTO_PDS_URL` / `E2E_ATPROTO_PLC_URL` |
| 47090 | Cashu test mint (`cashubtc/mintd`, fake Lightning) | `E2E_MINT_URL` |
| 47095 / 47096 | Fedimint guardian API (websocket, as the invite code names it) / its gateway's API | `GHOSTLY_FEDIMINT_API_URL` / `_GATEWAY_URL` |
| 47097 | HyperDHT relay for browsers (`infra/services/hyperdht-relay`, on a HyperDHT network of its own) | `GHOSTLY_HYPERDHT_RELAY_URL` (gate `GHOSTLY_HYPERDHT_RELAY`) |
| 47098 | Cashu mint on a real LND node (`cashubtc/mintd`, with a peer: `support/mint-lnd-regtest`) | `GHOSTLY_MINT_LND_URL` (gate `GHOSTLY_MINT_LND_REGTEST`) |
| 47100 | the web build under test (`vite preview`) | `E2E_WEB_PORT` |
| 47110-47119 | Lightning address server, in the test process | `E2E_LNURL_PORT` |
| 47120 (+47121 TCP, 47122 UDP media) | LiveKit SFU (`livekit/livekit-server:v1.13.11 --dev`, key `devkey`): group calls (WISP 602) | `GHOSTLY_LIVEKIT_URL` |
| 47123 | Group-call token mock (`e2e/infra/sfu-token`, WISP 602's checks, roster set by a test with `PUT /test/roster/<g>`), answering for `https://sfu.ghostly.test`; specs start with `test.skip(!process.env.GHOSTLY_SFU_URL, …)` | `GHOSTLY_SFU_URL`, `GHOSTLY_SFU_ORIGIN` |

47100 and 47110-47119 are the suite's own servers: `e2e:full` sets them, and they are left out of `.env.e2e` so that
another runner reading that file (the scenario matrix, 47300-47399) keeps its own defaults. The domain-proof
servers (`support/domain.ts`, DoH and well-known, in the test process) have no port here: each listens on a free one
the system gives it.

On Linux these ports sit inside the ephemeral range (32768-60999), so an outgoing connection can hold one as its
local port just when a server wants it ("Port 47300 is already in use"). The `E2E (full)` jobs reserve 47000-47399
first (`sysctl net.ipv4.ip_local_reserved_ports`); do the same on a Linux host that runs the suites often. macOS
hands out ports from 49152 up, clear of them.

Every Bitcoin service shares the one chain, so Lightning nodes of different implementations can reach each other,
but each suite has its own pair of nodes: the LND, WebLN and NWC tests assert exact channel balances while other
files run in parallel. The Ark, Bark and USDT endpoints are also the web app's own Regtest options
(`ArkWalletPanel`, `BarkWalletPanel`, `UsdtWalletPanel`), so those ports are fixed. The OIDC issuer and the Nostr
relay of the social suite need no port: the test process answers their requests (`support/oidcIssuer.ts`,
`support/nostrRelay.ts`). Breez's regtest is hosted by Breez and Lightspark, not by `e2e/infra`, and its faucet now
asks for a reCAPTCHA: `e2e:full` runs the Breez suites only with a funded counterpart wallet in
`GHOSTLY_BREEZ_COUNTERPART` (or when the shell sets `GHOSTLY_BREEZ_TESTNET=1`), and skips them otherwise.

Nightly on `dev`, and by hand, the `E2E (full)` workflow (`.github/workflows/e2e-full.yml`) runs `npm run e2e:full`
on a GitHub runner and keeps the Playwright report. It needs no secrets. See [When they run](#when-they-run) for
how long it takes.

### On another host (the shared stack on "one")

Every `e2e:infra` command takes `--host <ssh target>` (or `E2E_INFRA_HOST=<ssh target>` in the environment) and
then runs the same Compose project on that machine's Docker instead of this one's. Browsers, the app build and
Playwright stay here; only the containers move. `--host one` is an alias (in `remote.mjs`) for the
maintainer's test server on the tailnet. Without `--host` nothing changes: local mode is the default.

```bash
npm run e2e:infra:status -- --host one   # is the shared stack up? (exit 0 when every service answers)
node e2e/infra/infra.mjs check --host one  # the same answer, read-only: opens no connection, forwards nothing (3: not checked)
npm run e2e:infra:use -- --host one      # join it as it is: forwards its ports here, writes this checkout's .env.e2e
node e2e/infra/infra.mjs add hyperdht-relay --host one   # a service new to docker-compose.yml, started alone on the running stack (no seeding)
npm run e2e:infra:up -- --host one       # bring it up if it is not (joins it, without seeding, if it is)
npx playwright test -c e2e/playwright.config.ts --project=web --workers=2 e2e/web/wallet-lnd.spec.ts
npm run e2e:matrix -- --workers=2 --only <id>
npm run e2e:infra:seed -- --host one     # top up funds and channels again (mines: not while others run tests)
npm run e2e:infra:reset -- --host one    # a fresh chain for everyone; --host must be on the command line
npm run e2e:infra:down -- --host one     # remove it for everyone; likewise
```

Many checkouts share one stack. A session checks `status` first and runs `use` when it answers, `up` only when
it does not; `up` of a stack that already answers is `use`, so a race between two sessions is harmless. Neither
re-seeds: seeding mines blocks, and 100 blocks under an HTLC in flight close a Core Lightning channel in someone
else's test. `npm run test:affected` does the `status` and `use` part by itself when it picks `@gated` tests
(docs/TESTING.md). `e2e:full -- --host one` joins (or brings up) the shared stack and never takes it down. `down` and
`reset` of a remote stack refuse unless `--host` is on the command line itself, so an `E2E_INFRA_HOST` left in a
shell cannot remove it under the others.

How it works (`e2e/infra/remote.mjs`):

- Ports are published on the host's **Tailscale address only** (`tailscale ip -4` over SSH, or `E2E_INFRA_ADDRESS`),
  never `0.0.0.0`: test services with worthless keys, but not for the LAN or the internet.
- One SSH connection in the background (`/tmp/ghostly-e2e-ssh-<host>`, one per Mac, shared by every checkout;
  `use`/`up`/`status` start it) forwards **every published port to the same port of `127.0.0.1` here**. The app
  takes plain HTTP and WS from loopback only (S3, Esplora, the NWC relay, the EVM RPC: "Use an HTTPS endpoint"), and
  its own Regtest options (Ark, Bark, the EVM chain) name `127.0.0.1` in the build. So `.env.e2e` reads exactly as
  in local mode, plus `E2E_INFRA_HOST`, `E2E_INFRA_ADDRESS` and `DOCKER_HOST`. It ends by itself once nothing has
  gone through it for 10 minutes (run `use` again after a longer pause), and `e2e:full -- --host` closes the one it
  started as it ends, Ctrl-C and failures included, unless another checkout joined it meanwhile or `--keep` is given.
- The same connection forwards the host's Docker socket to `/tmp/ghostly-e2e-docker-<host>.sock`, and
  `DOCKER_HOST=unix://…` points Compose and the tests that run `docker` themselves (the provider contracts,
  `lndProvider`, the Rust LND test) at it. `DOCKER_HOST=ssh://` would open a connection per call, and Compose opens
  dozens at once: sshd's `MaxStartups` resets them. The support scripts' `docker exec` (`chain.mjs`) runs on the
  host's own docker CLI over that connection: ~0.15 s a call, where the Mac's CLI took 1 to 4 s with the Mac busy.
- `docker-compose.remote.yml` goes on top of `docker-compose.yml`. A remote daemon cannot bind-mount this checkout,
  so the three files of `config/` travel as Compose configs. The project name and the containers are the same
  (`ghostly-e2e`, `ghostly-e2e-*`).
- A stack here and a stack elsewhere cannot both have 47001-47090 on this Mac: `use`/`up` refuse while a local one
  holds them, and `status` says NOT READY and names the checkout that started the local one. `E2E_INFRA_LOCAL_PORTS=<first free port>` forwards to that port and the next 18 instead (written to
  `.env.e2e`), at the cost of the app's own Regtest options: the Ark, Bark and USDT specs then miss the stack.
- To run the gated vitest contracts by hand: `set -a; . ./.env.e2e; set +a` first.

Measured on 2026-09-24 ("one": 4 cores, 30 GB, shared with other projects). The stack idles at 0.2-0.6 of a core
and ~0.8-1 GB there; under the LND, S3 and matrix specs at two workers it averaged 0.4 of a core, peaked at ~1, and
stayed under 0.8 GB, with the host's load at most 2. That is what the limits leave room for. On the Mac, the SSH
connection used 0.4 s of CPU over those runs. A local stack in use costs the Mac 0.5-2.9 cores plus ~1.2 GB in the
Docker VM. From a clean project with the images pulled, `up` takes ~65 s, seeding included. A `docker exec` from
the seeds takes ~0.15 s over SSH, and 3-4 s locally with the Mac at load 60.
- Every service has a lower CPU weight than the host's other containers and a ceiling of its own
  (`docker-compose.remote.yml`), so the stack never starves the rest of that machine.

## No servers

Peers find each other through Pkarr relays. Here the relay is `support/relay.ts`, inside the test process: requests to the public relays are answered from memory, and the extension, whose peer runs where requests cannot be intercepted, is pointed at its local address in Settings → Advanced → Network. So tests do not wait on the public relays, are never rate limited, and never see each other's packets. WebRTC connects the browsers directly on this machine. GIFCities is stubbed the same way.

GifCities and the Wayback Machine (`GIFCITIES`, `WAYBACK` in `support/fixtures.ts`) are **never** reached. GifCities limits requests per IP, answering with a 200 HTML page that has no CORS header (a browser page sees a failed request, which `route.abort("failed")` plays; `route.fulfill` cannot, since Playwright adds the CORS header itself), and our runs share the IPs Ghostly's own apps use: in September 2026 they were likely part of why it ran out. Each context gets `guardArchive(context)` first and the stubs after it. The guard answers only what gets past the stubs and aborts it, and the automatic `archiveGuard` fixture then fails the test. A spec with answers of its own adds a `context.route(GIFCITIES, handler)` (later routes win) and removes it with `unroute(GIFCITIES, handler)`. A bare `unroute(GIFCITIES)` drops the guard too. The Desktop suites cannot route requests, so they do not open the GIF panel.

The tests tagged `@network` need a service on the Internet that the suite has no stand-in for: a public chain server (Mutinynet's Ark server, Second's signet server, a Sepolia RPC) or Breez's regtest. The release gate (the `E2E` workflow) leaves them out, and `E2E (full)` runs them every night. Everything else passes with every outside name refused in Chromium (checked in #611). WebRTC still asks its default STUN servers, and Chromium its own services, but no test needs them: every peer is on this machine. The extension's browser is told the public Pkarr relays do not exist, since its engine starts on them before the fixture points it at the test's relay.

The wallet tests go out only when `E2E_MINT_URL` is not set: they use the public Cashu test mint (`testnut.cashu.space`, worthless sats whose invoices read paid by themselves: the app never takes that as a payment, and tests get test sats from "Get test coins", see `getTestCoins` in `support/fixtures.ts`). CI does not even do that: it runs a mint of its own and answers the public one's requests from it, the way the relay answers Pkarr's. `e2e/infra` has that mint (`ghostly-e2e-mint`, `E2E_MINT_URL=http://127.0.0.1:47090`), and the `E2E` workflow starts the same container by itself:

```bash
npm run e2e:infra:up && npm run test:e2e      # .env.e2e sets E2E_MINT_URL
```

`E2E_MINT_URL` is all it takes: the app is never told, so it goes on adding and spending `testnut.cashu.space` and the tests assert exactly what they asserted before. They just stop depending on one volunteer's server, which GitHub's runners cannot reach and which was blocking every release. Use the same mint software (`cashubtc/mintd`, which is what the public test mint runs); Nutshell refuses to quote an invoice whose mint quote was already issued, and the tests need that to work. Without `E2E_MINT_URL` the public mint answers for itself, as before.

## What runs where

Some of the specs, not all (`e2e/web/` alone has over 100). To list the tests of one feature:
`npx playwright test -c e2e/playwright.config.ts --list --grep @feature:<id>`.

| | |
|---|---|
| `web/app.spec.ts` | home, one tab per peer, create/join/name/search/delete chats, "Delete all chats" stays deleted, clear all data, tech info |
| `web/settings.spec.ts` | nickname, color theme and mode, language, switches, lock screen (password, lock now, idle timeout), relays |
| `web/chat.spec.ts` | two people: relay then peer to peer, nicknames, read ticks, long messages, offline delivery, emoji, GIFs, files (3 MiB, checksum), images |
| `web/gif-busy.spec.ts` | GifCities' rate-limit page reads as busy: countdown, Try again disabled until the wait is over (the page's clock skips it), no request meanwhile, then GIFs; earlier GIFs while it waits again |
| `web/calls.spec.ts` | video and audio calls, mute, camera, screen share, decline, the movable self view, the small call window, a call that outlives its chat, the lock over one |
| `web/menus.spec.ts` | the chat, group and New menus: one line per row, nothing cut, inside the window, in en, pt, ar, wide and 390px (a sheet) |
| `web/mobile.spec.ts` | the phone layout: tabs, chat screen, composer |
| `web/wallet.spec.ts` | Lightning in, ecash out, requests, history and fees, invoice and token cards, against a real mint (ours in CI) |
| `web/chat-extras.spec.ts` | unread count, naming a chat, links (new tab, no opener/referrer), hostile text never becomes a link, contact pictures only on click and only https, per-message details, overlong text refused (and not kept), file size limit, Tech Info copy |
| `web/invite-link.spec.ts` | an invite link opens its chat (fresh tab or running app) and leaves no key in the address or history; broken, damaged or conflicting links say so and never crash |
| `web/network-settings.spec.ts` | TURN server saved, kept, cleared; relays sanitized; a relay list with none, or a TURN address WebRTC refuses, is refused with the reason |
| `web/call-edges.spec.ts` | hanging up while it rings, a call that rings while you are elsewhere in the app, declining, a call nobody answers (camera and microphone released) |
| `web/pairing-extras.spec.ts` | the connection popover (click, Escape, outside), the verification code on both sides, offline and Reconnect |
| `web/services-web.spec.ts` | a web page says sharing needs the extension or desktop: in the Services page, on a chat's greyed + → Shared services, and in an older chat's Manage dialog |
| `web/profiles.spec.ts` · `profile-lock.spec.ts` | profiles keep chats and settings apart, switching, deleting; the lock screen (change, remove, at startup) goes with new profiles and guards deleting a locked one |
| `web/device-signing-key.spec.ts` | the device signing key (WISP 06) made by the app's own module: non-extractable where the engine keeps such a key, export and wrap refused, signing after a reload, a browser restart and in a worker; the seed form too. Also in WebKit (`npm run test:e2e:webkit`) |
| `web/profile-backup-file.spec.ts` · `profile-backup.spec.ts` | a whole profile backed up to a file (and to S3 with `GHOSTLY_S3_*`), restored as a new profile; passphrase rules |
| `web/chat-payments.spec.ts` | each chat accepts its own ways of paying, chosen on the composer's cards (+ → Payment → Accept); both sides' choices shown; one chat's choice and starting card are its own |
| `web/sdk-plugin.spec.ts` | adapters built outside the app against `@ghostlytools/sdk` (`packages/sdk/examples/adapter`), compiled into this build with `GHOSTLY_PLUGINS`: the plugin's Lightning source in the picker (Testnet only), connected, an invoice seen paid; its identity proof added from a pasted signature |
| `web/store-forward.spec.ts` | held messages (WISP 404): with `GHOSTLY_S3_*`, text, a picture and a request held in Alice's S3 while Bob's page is closed, picked up in order when he is back, a changed object refused, an expired one dropped; a contact without the switch is unaffected (no S3 needed) |
| `web/wallet-cashu.spec.ts` · `wallets-ready.spec.ts` · `wallet-backups.spec.ts` | wallets ready with no setup, Cashu send/mint errors, the Lightning card, test sats; Ark and USDT recovery phrase and encrypted backup files (`@network`) |
| `web/wallet-providers.spec.ts` | every wallet provider sending and receiving, on Testnet wallets made with New: Cashu (in over Lightning, Send and Request in the chat), Lightning (in through an invoice, out paying an invoice the test mint does not own), Ark, Bark and USDT (in, Send from the wallet, Send and Request in the chat; gated, see below) |
| `web/fedimint-wallet.spec.ts` | Fedimint joins nothing on Mainnet and refuses what is not an invite code; the Lightning source form lists joined federations only; gated (`GHOSTLY_FEDIMINT_REGTEST=1`, see below): two peers join e2e/infra's federation, ecash in over the gateway, notes out and back, a Send in the chat in ecash, a request paid over the gateway's Lightning, Lightning out, both balances |
| `web/bark-wallet.spec.ts` | Bark (Second's Ark) on Mainnet: New checks Second's server first (one that does not answer leaves nothing); `@network`: a chain on another network is refused (Second's signet servers answer for its Bitcoin ones), a Testnet wallet on Second's signet server, and a chat offers Bark only when both sides allow it (Arkade stays separate) |
| `web/wallet-bdk.spec.ts` | the BDK wallet as the on-chain source: offered in Testnet only, a new wallet's 12 words shown once, a bad phrase or an unreachable Esplora refused before anything is saved, the chat's Bitcoin card; gated (see below): funded, a Send from the wallet, a Send and a Request paid in the chat on regtest |
| `web/wallet-webln.spec.ts` | the browser wallet (WebLN) as the Lightning source, with `window.webln` injected by the test: no wallet, a refused connection, invoices in and payments out (reviewed in Ghostly first), a refused wallet prompt that spends nothing, a chat request paid between two browser wallets (Lightning only, reviewed in the bubble); with `GHOSTLY_WEBLN_REGTEST=1`, the same against two real regtest LND nodes (see below) |
| `web/wallet-sources.spec.ts` | where Lightning and on-chain Bitcoin come from: a Cashu wallet's Lightning card starts on its mints, New adds another Lightning card beside it (invoices go through the card, the default moves, removing one leaves the other), each network offers only what it can run, and a Bitcoin wallet made with New and a source (Testnet only) pays on-chain. With the fake providers, no network |
| `web/nostr-social.spec.ts` | the Nostr social layer on a shared proof: a contact's profile (with picture), follows (with direction hints against your own list) and notes (one hidden by your mute list) load only when asked, from the relays in your profile, with source and time; a contact without the proof sees nothing and asks no relay; publication off by default, then a note, a profile update and an unfollow/follow signed by a NIP-07 signer injected in the page, against a Nostr relay inside the test process (`support/nostrRelay.ts`, the WebSocket routed by Playwright), no network |
| `web/wallet-nwc.spec.ts` | Lightning through Nostr Wallet Connect: a wallet connected by its URI receives and pays over its relay, and a bad URI or a Mainnet wallet in Testnet is refused, against a fake NWC wallet service on a relay in the test process, no network; gated (`GHOSTLY_NWC_REGTEST=1`, see below): two people on their own Alby Hub, a chat request paid over a regtest channel |
| `web/wallet-cln.spec.ts` | Core Lightning as the Lightning source (gated, `GHOSTLY_CLN_REGTEST=1`): the form with a restricted rune (never back in the page), an invoice of the node paid by the other node, an invoice of the other node paid from the card, a chat request paid from one person's node to the other's, balances on both nodes and both cards |
| `web/wallet-no-amount-invoice.spec.ts` | gated (`GHOSTLY_MINT_LND_REGTEST=1`): an invoice with no amount through Send: a real mint on LND pays the amount typed, the peer's node shows it arrive; a mint on fake Lightning is refused before anything is spent |
| `web/wallet-lnd.spec.ts` | gated (`GHOSTLY_LND_REGTEST=1`): the LND provider against two real regtest nodes, over REST from the page: the form, invoices in and out through the Lightning card, a chat request paid, both nodes' balances |
| `web/payment-extras.spec.ts` | with `E2E_MINT_URL`: memo and "test sats" in both bubbles, a refused payment is taken back, ecash nobody picks up can be taken back, invoice cards |
| `web/external-wallet.spec.ts` | a request paid with another wallet (QR, `lightning:` link, Copy, "I paid"; the payer pays from its own wallet page and both bubbles turn Paid by themselves), and a Lightning address served by `support/lnurl.ts` (a server in the test process on `E2E_LNURL_PORT`, 47110 by default, handing out the test mint's invoices) paid through the Cashu source, in the wallet and from a chat card |
| `extension/wallet-bdk.spec.ts` | gated (`GHOSTLY_BDK_REGTEST=1`): the BDK wallet's WebAssembly in the extension's offscreen document, receiving and sending on regtest |
| `extension/interop.spec.ts` | the extension and the web app: chat, file, video call |
| `extension/services.spec.ts` | a local web app shared by one extension and opened by another over WebRTC, stopped, offline, gone |
| `extension/paired-services.spec.ts` · `services-extras.spec.ts` | sharing from the chat itself; the contact opens it from Services; removed, it is gone everywhere |
| `desktop/smoke.spec.ts` | the bundled Tauri app opens, the peer behind it is the one Rust backs, and `<html lang>`/`<html dir>` follow the language |
| `desktop/composer-rtl.spec.ts` | in Arabic the message field shows no scrollbar after the window narrows to the phone layout with a chat open (WebKitGTK kept a sideways overflow in the empty field) |
| `desktop/select.spec.ts` | the Desktop tests' `choose` waits for a select on a page that is not drawn yet (Settings loads when first opened), with a stand-in page and no app |
| `desktop/private-bus.spec.ts` | the D-Bus session bus each Linux Desktop app under test gets activates only xdg-desktop-portal and its permission store (a call's picture needs them): on a Linux desktop it started the person's portals and their backends once per app |
| `desktop/wayland-clipboard.spec.ts` | Linux: Join → Paste reads text a Wayland app copied, on a headless Sway of its own (the person's clipboard is never touched). Skips without `sway` and `wl-copy` |
| `desktop/dht-direct.spec.ts` | two Desktop apps pair and go live reading the Mainline DHT directly (a DHT of their own, `support/mainlineTestnet.ts`), never reading a relay |
| `desktop/voice.spec.ts` | voice recordings from every client play in the Desktop WebView under its Content-Security-Policy |
| `desktop/calls.spec.ts` | two Linux Desktops (no WebRTC in WebKitGTK) go live, then call through the call window: decline, a video call with sound and pictures both ways (read from Rust and from the window's own `<video>`), mute, camera off and on, screen share off with its reason, hang up. The media runs in Rust with a test picture and tone (`GHOSTLY_FAKE_MEDIA`) |
| `desktop/calls-interop.spec.ts` | a Linux Desktop's native call media against Chromium (fake devices), each side calling once, the descriptions going through the call signal as in a call: sound and pictures both ways |
| `desktop/call-devices.spec.ts` | Linux: the microphone, camera and speaker chosen in Settings (PulseAudio null sources and sinks stand in for named devices) are the ones a call uses, the call's menu switches them live, an unplugged microphone falls back and is offered back, and Settings meters the microphone and plays the test tone through Rust. Skips without PulseAudio |
| `desktop/video-stream.spec.ts` | a 100 MB video plays and seeks from the stored file in WebKitGTK (HTTP on 127.0.0.1) and WebView2 (`http://ghostly-file.localhost/<token>`), each answer a range of at most 4 MiB; video full screen. Run by `desktop-media.yml` |
| `desktop/native-upgrade.spec.ts` | two Desktop apps with no WebRTC (WebKitGTK) pair, text over the DHT, then go live on Iroh or HyperDHT by dialling each other's capability-record descriptors; On DHT before live, never failed, every text shown once |
| `desktop/compat.spec.ts` | the current Desktop with a real v1.1.5 Desktop and one of the newest release with a published package (each the release's own Linux package): a chat from either side's invite, texts both ways over the DHT, then live on Iroh or HyperDHT with texts both ways, each shown once. See [Compatibility with older releases](#compatibility-with-older-releases) |
| `compat/v04.spec.ts` | the current app with a real v0.4.0 built from its tag: a compatibility chat both ways (DHT text, then WebRTC), Continue in a new chat, v0.4 refusing a ghostly1 invite. See [Compatibility with older releases](#compatibility-with-older-releases) |
| `compat/v11.spec.ts` | the current app (mini-apps on) with a real v1.1.4, which has no apps/1: an app card reaches it as its text with the bundle URL a link, the chat goes on both ways, and + → Apps says the contact's app can't run apps. See [Compatibility with older releases](#compatibility-with-older-releases) |
| `compat/chat-and-group.spec.ts` | the current app with a real v1.1.5 and the newest release: a chat from either side's invite, texts delivered both ways; in a private group the old member back after its app was closed catches up from a current member, and a current member from the old one. See [Compatibility with older releases](#compatibility-with-older-releases) |
| `desktop-macos/calls-services.spec.ts` | macOS only: two Desktop apps in the system WKWebView pair (ghostly1 invite), place a video call with media both ways, open a local app one of them shares, and show why calls are off on the DHT. See [Desktop on macOS](#desktop-on-macos) |
| `desktop-macos/services-forget.spec.ts` | macOS only: a bot's shared app opened in the Desktop app keeps localStorage, IndexedDB and Cache Storage; Delete chat and Clear all data empty its folder under `~/Library/WebKit/<bundle id>` at once, and after the next launch no file there names its origin (WebKit's tracking prevention database included) |
| `desktop-macos/external-links.spec.ts` | macOS only: a link in a message and Settings → About → GitHub go to the system browser (`open_web_link`), not to a dropped new window |
| `desktop-macos/headless-call.spec.ts` | macOS only: the Desktop app and a headless bot (`packages/cli`) call each other both ways, tones checked on the bot's audio socket and in the app's stats |
| `desktop-macos/video-stream.spec.ts` | macOS only: a 100 MB video plays and seeks from the `ghostly-file` scheme, read in ranges of at most 4 MiB |
| `desktop-macos/apps-chess.spec.ts` | macOS only, a release check that runs only when asked (`E2E_RELEASE_CHECK=1`): two Desktop apps open the Chess that comes with the build in a 1:1 chat, each in a window of its own, play both ways, and a window closed and opened again shows the game ([RELEASING.md](../docs/RELEASING.md#4-publish), step 3) |
| `desktop-macos/connection-ceiling.spec.ts` · `group-hubs-cost.spec.ts` | macOS only, measurements that run only when asked (`E2E_CONNECTION_CEILING=1`, `E2E_MESH_COST=1`): what a 1:1 chat and a call do at WebKit's ceiling of peer connections, and what a private group of 32 costs the app as a hub, a plain member and in a full mesh |
| `desktop-macos/device-signing-key.spec.ts` | macOS only: the Desktop's WKWebView keeps a non-extractable Ed25519 device signing key (WISP 06), made by the app's own module, which signs after a reload and after the app is opened again |
| `desktop-macos/menu-language.spec.ts` | macOS only: the menu bar (File, Edit, View, Window, Help and their items) takes the language chosen in Settings, keeps it when the app is opened again, and goes back to English with English; the driver reads the titles (`GET /menu`) |
| `desktop-macos/notifications.spec.ts` | macOS only: Settings → System notifications in a Desktop copy in a temporary folder (macOS gives it none) says to move the app; from another folder the switch is offered and a notification call is answered. See [Desktop on macOS](#desktop-on-macos) |

## Desktop

Desktop is not a browser, so it is not a Playwright project: `tauri-driver` launches the bundled binary and hands its WebView to the platform's WebDriver, and `support/desktop.ts` speaks that protocol over HTTP. Playwright is still the runner (only the driving differs), so the test reads like the others. Nothing is added to the app to make this work: what the test drives is what people install.

```bash
cargo install tauri-driver --locked
sudo apt-get install webkit2gtk-driver xvfb libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev pulseaudio gstreamer1.0-pulseaudio   # Linux; Windows uses msedgedriver
npm run tauri -- build --debug --no-bundle       # not `cargo build`: see below
xvfb-run -a npm run test:e2e:desktop
```

| | |
|---|---|
| Linux | yes, through `WebKitWebDriver` (`webkit2gtk-driver`). This is where CI runs it. |
| Windows | should work, through `msedgedriver`; nothing runs it yet |
| macOS | **no.** WKWebView has no WebDriver, so there is nothing for `tauri-driver` to drive. A build with the test driver does run there: [Desktop on macOS](#desktop-on-macos). |

Two things to know:

- Build with `tauri build`, not `cargo build`. A plain cargo debug build points the WebView at `devUrl`, and with no dev server running the window only says "Connection refused". `--debug --no-bundle` keeps the compile short and skips the installers; the test runs the binary from `target/`, newest of `debug` and `release`.
- The app runs under `GHOSTLY_PROFILE=e2e`, so a test never opens your own chats.

The test needs no network either. It asserts what only the Desktop wiring can produce: Settings → Advanced → Network says it reaches Mainline DHT (BEP44) directly over UDP (`data-testid="network-protocol"` with `data-kind="direct"`: Rust reaching the DHT, where a browser has `relays`, Pkarr relays over HTTP), and sharing a local web app is offered. If `ghostlyPlatformModules()` ever swaps `apps/ui/src/desktop/host.ts` for a browser stand-in, this goes red.

### On macOS

`npm run check:desktop-bundle` runs everywhere, in a second, and catches the same class of mistake from the other end: it reads what `apps/ui/src/desktop/` asks of Rust and fails if it is not in `dist/`, and it fails when a module is added to `PLATFORM_MODULES` without someone writing down why Desktop can live with the stand-in. It is a build assertion, not a test, but it is what stands between a Mac and a Desktop feature that silently does nothing. CI runs it on every pull request.

A Mac can still run the Linux harness inside a Linux container: `ubuntu:22.04` (arm64 works) with the packages of
the `Desktop (Tauri)` job, Node 22, Rust, `cargo install tauri-driver` and `xvfb`, the repository copied in (not
mounted over: `node_modules` must be Linux's), then `npm ci`, `npm run tauri -- build --debug --no-bundle` (about
35 minutes the first time) and `xvfb-run -a npm run test:e2e:desktop`.

### Several apps, and their network

`openDesktop({ profile, home, env })` opens one more app: `profile` is its `GHOSTLY_PROFILE`, `home` a directory of
its own for `HOME` and the XDG directories (`desktopHome(name)` makes one; two apps on one machine otherwise
share one WebKit store), and `env` whatever else it should start with. The app reads these variables for its network,
for a private network as much as for tests:

| | |
|---|---|
| `GHOSTLY_PKARR_RELAYS` | comma-separated Pkarr relay URLs used instead of the Mainline DHT and the public relays, with no read budget (`apps/desktop/src/pkarr_network.rs`). The matrix points it at the test's relay (`relay.listen()`), which the browsers reach by request interception |
| `GHOSTLY_PKARR_DHT_BOOTSTRAP` | comma-separated `ip:port` nodes: join a Mainline DHT of one's own instead of the public one (`apps/desktop/src/pkarr_network.rs`). `desktop/dht-direct.spec.ts` points it at `support/mainlineTestnet.ts` |
| `GHOSTLY_DHT` | `0` keeps the headless CLI off the Mainline DHT (relays only); the e2e helpers and the CLI's own tests set it unless a test runs its own DHT testnet (`GHOSTLY_DHT_BOOTSTRAP`) |
| `GHOSTLY_HYPERDHT_BOOTSTRAP` | `host:port,…` bootstrap nodes for the HyperDHT runtime instead of the public ones (`native/transports/hyperdht/sidecar.mjs`); the matrix starts `hyperdht/testnet` in the test process |
| `GHOSTLY_IROH_RELAYS` | comma-separated Iroh relay URLs instead of n0's public ones, unless the profile names its own in Settings (`apps/desktop/src/paired_transport.rs`) |

Every driver (`support/desktop.ts`, `support/desktopMac.ts`, `support/streamCheck.ts`) starts the app on this machine
only: a dead Pkarr relay (and so no Mainline DHT), a dead HyperDHT bootstrap and an Iroh relay that is the e2e infra's
(`GHOSTLY_IROH_RELAY_URL`) or a dead one, each unless the test or the shell names its own on loopback
(`desktopTestNetworkEnv` in `packages/cli/test/support/network.ts`). A public host there is refused;
`GHOSTLY_TEST_PUBLIC_NET=1` allows the app's own networks. The WebView's public STUN servers have no knob on Desktop.

`DesktopApp` clicks, types (`type`, with `\uE007` for Enter), reads text and attributes, and runs a script in the
page (`execute`): enough for `matrix/people.ts` to drive a chat.

## Desktop on macOS

WebKitGTK has no WebRTC, so a Linux Desktop calls with media of its own, in Rust (`desktop/calls.spec.ts`,
`desktop/calls-interop.spec.ts`). `desktop-macos/calls-services.spec.ts` runs calls where most Desktop users are, in
the system WKWebView's own WebRTC: two apps on one Mac.

```bash
npm run desktop:macos:build        # a debug build with the test driver, as tools.ghostly.e2e (about 1.5 min warm)
npm run test:e2e:desktop-macos     # about 15 s once built
```

- **Driving without WebDriver.** `npm run desktop:macos:build` is `tauri build --debug --bundles app --features
  e2e-driver --config apps/desktop/tauri.e2e.conf.json`. The feature compiles in `apps/desktop/src/e2e_driver.rs`: an HTTP
  server on 127.0.0.1 (only when the app starts with `GHOSTLY_E2E_DRIVER=<port>`, and only for requests carrying
  `GHOSTLY_E2E_DRIVER_TOKEN`) that runs a script in a window (`eval_with_callback`) and answers with its value. A
  release build with the feature does not compile. The same build reads an empty clipboard, never the Mac's. It
  bundles the UI without `npm run build`'s `tsc -b`, a minute of CI's Mac job that `npm run typecheck` already does in
  Frontend lint and types.
  `support/desktopMac.ts` (`openMacDesktop`, `MacDriver`) speaks to it and implements `DesktopApp`, so
  `matrix/people.ts`'s `desktopPerson(name, { open })` drives it like the Linux one; `MacDriver.in(label)` reaches
  another window, such as the one a shared app opens in.
- **Two apps.** The bundle is copied once per person with a bundle id of its own (`tools.ghostly.e2e.a`, `.b`;
  never the real app's, nor anyone's `app.ghostly.chattesta/b`) and signed again ad hoc: WebKit keeps a page's
  storage per bundle id, so the copies share nothing. Each starts with its own `GHOSTLY_PROFILE`, stays out of the
  Dock and never takes the focus (the driver sets the accessory activation policy), and is removed with what it
  stored (`~/Library/WebKit/<id>` and the rest) when it stops, and before it starts in case a run stopped halfway.
  The log and the files folder go by the build's identifier and are shared (`forgetSharedData()`, before and after).
  Nobody has to be at the Mac; the windows do show on its screen.
- **Network.** The Pkarr relay, a HyperDHT testnet and the shared app ("Atlas", `apps/extension/test/atlas.mjs`) are in
  the test process on 49701-49703, the drivers on 49710-49711. The call's STUN lookups and the wallets' providers
  go out as the apps always do.
- **Camera and microphone.** None are used. WKWebView has no fake-device flags, so the test answers
  `getUserMedia` with a synthetic stream: an oscillator through Web Audio and a canvas that changes every frame
  (`captureStream`). Replace it on `MediaDevices.prototype`: on the `navigator.mediaDevices` instance, the answering
  app sometimes still reached WebKit's own, which with no camera fails "OverconstrainedError: Invalid constraint".
  Media flowing is read from each side's `RTCPeerConnection` stats (inbound audio and video bytes, decoded frames,
  still growing) and from the remote `<video>`'s size.
- **When it fails** the report has, per app, the page's text and console, the call's local and remote SDP, and the
  app's log.

In CI it is a required check: `ci.yml` calls `desktop-macos.yml` (`macos-15`, about 4 minutes with the build) on
every pull request and push (a pull request that changes only `apps/website/` or `docs/` skips it), and CI Success needs
it. Pushes to `dev` save its compiled dependencies, which pull requests restore. It became one after 20 runs in a row passed on GitHub's
runners. It also runs nightly on `dev`, and by hand with `repeat` (Actions → Desktop on macOS → Run workflow) to run
the test that many times on one build, which is how to measure a suspected flake. A hung run stops after 15 minutes
per repeat and still attaches its report. If the job fails with its steps left unfinished and no report, read the job's
annotations: "The hosted runner lost communication" means GitHub lost the machine and no limit of ours applies.

## The combination matrix

Each spec above tests one feature in one setup. `matrix/` tests them together: two people on a combination of
clients, transport, delivery, wallet network, payment rail and source, identity proof, group, restored profile, language
and screen size: every pair of values at least once, and every client × transport × delivery combination.

```bash
npm run e2e:matrix                                # every scenario, with .env.e2e from npm run e2e:infra:up
npm run e2e:matrix -- --only mx-1a2b3c4d          # reproduce one by the id in the report
npm run e2e:matrix -- --combo client=web-extension,delivery=dht,locale=pt   # any combination (the rest filled in)
npm run e2e:matrix:table                          # after changing dimensions.ts or plan.ts: rewrite the table in matrix.spec.ts
npm run e2e:matrix -- --list                      # print the matrix, run nothing
npm run e2e:matrix -- --shard 1/4 --docs          # a shard; --docs writes the table into docs/TESTING.md
```

| | |
|---|---|
| `matrix/dimensions.ts` | the dimensions and their values, as data; the constraints (what cannot exist, and why); which subset is covered fully |
| `matrix/pairwise.ts` | the generator: all pairs (and the chosen n-wise subset) with the fewest scenarios, greedy and seeded, so a seed is always the same matrix and a scenario id (a hash of its combination) always the same combination |
| `matrix/plan.ts` | the steps of a scenario as data: which apply to a combination, the features of `features.json` each covers, the infrastructure each needs, which are not written yet, and so the scenario's tags |
| `matrix/blocks.ts` | how each step is acted out (pair, talk, away and back over live, DHT and store-and-forward, transport, files, identity proof, payments, group, backup and restore), each asserting what the other person sees |
| `matrix/matrix.spec.ts` | one test per scenario, from the table written into it (`npm run e2e:matrix:table`): the tags are string literals the test map reads, and `table.test.ts` (in `npm test`) fails when the table no longer matches the generator |
| `matrix/actors.ts` | one way to drive a web or extension peer in English or Portuguese, on a laptop or a phone (`either("Join chat")` matches the text in both languages) |
| `matrix/requirements.ts` | what a block needs from outside (a mint, S3, a regtest stack, `gpg`…) and how to tell it is up |
| `matrix/reporter.ts` | the matrix as a table: `test-results/matrix-summary/summary.md` and `results.json`, the job summary in CI |
| `matrix/desktop.ts` · `matrix/people.ts` | the scenarios with a Desktop peer (`desktop-web`, `desktop-desktop`): the same person, whether Playwright drives a browser or WebDriver drives the app; pair, talk, go away and back, pick a transport |
| `matrix/rails.ts` | the Testnet payment blocks of the rails that need `e2e/infra` (LND, Core Lightning, NWC, Breez, Arkade, Bark, BDK, USDT): the source set up through its form or its wallet, funded from the environment, then a request and a direct Send each way in the chat, with the bubbles and both balances checked |

A (the host) is always a laptop in English; B (who joins) carries the scenario's language, screen and restored profile,
so every scenario is also a mixed pair. A block whose infrastructure is not up is skipped with the reason and the
scenario goes on; the report lists what was skipped. In the HTML report (`playwright-report-matrix/`) every scenario
is tagged `@<dimension>:<value>` (`@clients:web-extension` for the pair): filter by one to see every scenario with it.

In Testnet, A is the one the environment funds and B gets its money from A in the chat before paying anything back.
Lightning in a chat only pays requests, so its direct payment goes card to card (an invoice of B's card paid from
A's), and the chat's Send is checked to be refused. The Lightning suites have one pair of nodes each, so a scenario
holds its rail's nodes while it pays (a lock directory per rail in the system's temp directory): two workers never
see each other's payments in the balances. Breez's regtest is hosted by Breez and Lightspark and cannot run
offline; its block runs only with a funded counterpart wallet (`GHOSTLY_BREEZ_COUNTERPART`), and is skipped with
that reason otherwise.

A scenario with a Desktop peer needs Linux (or Windows), `tauri-driver` and a built app; elsewhere it is skipped
with that reason. Desktop only chats in it (it pairs, talks, goes away and back, and picks a transport), so its
files and wallet steps are skipped with the reason, and every other dimension stays at its plainest value. On
Linux, WebKitGTK has no WebRTC at all: two Desktops open on the DHT and go live on Iroh or HyperDHT from each
other's capability record, while a Desktop and a browser (WebRTC only) have no live transport in common and stay on
the DHT (docs/TESTING.md has what each transport value settles on).

The matrix runs every night with the ephemeral environment (`e2e-full.yml`: four shards, the Desktop scenarios in a
job of their own on ubuntu-22.04, then one report with the matrix in the run's summary), not on pull requests. By
hand, `gh workflow run e2e-full.yml --ref <branch> -f jobs=desktop` runs only the Desktop job and the report. It serves its own
build on port 47300 (`MATRIX_WEB_PORT`).

## Compatibility with older releases

A contact still on v0.4.0 can only make the old kind of chat, with a prefix-less invite, and cannot read a `ghostly1`
one (WISP 402). `compat/v04.spec.ts` checks that against v0.4.0 itself rather than a stand-in
(`web/compat-chat.spec.ts` plays the 0.4 side with a prefix-less session in the current app). A contact on v1.1.4, the
last release with no mini-apps, gets an app card as its text and never offers `apps/1` (WISP 1200, WISP 405 § An app):
`compat/v11.spec.ts` checks that, and what + → Apps says about such a contact. A contact on v1.1.5 or on the newest
release pairs from either side's invite with texts delivered both ways, and in a private group each side catches the
other up (WISP 902): `compat/chat-and-group.spec.ts`. `tools/scripts/compat-latest-release.mjs` reads the newest release
from the tags, leaving out the commit under test, so a release's gate tests it against the one before.
`compat/release.ts` opens a peer on a release's build.
The Desktop side, the Rust host and its native transports, which no web build runs: `desktop/compat.spec.ts`
pairs the current Desktop with a real v1.1.5 Desktop, and with one of the newest release, from either side's invite,
over the DHT and then live on Iroh or HyperDHT. The newest release is read from the tags as for the web suite, but it
must have published its package: a tag whose release is still a draft (or still building) has none in public, so the
release before it is taken. It runs with the other Desktop specs (`npm run test:e2e:desktop`, Linux x64);
`E2E_COMPAT_LATEST=v1.7.2` names the newest release there too.

```bash
npm run test:e2e:compat                                        # builds v0.4.0, v1.1.4, v1.1.5 and the newest release the first time (a few minutes)
E2E_WEB_PORT=50310 E2E_COMPAT_PORT=50311 E2E_COMPAT_11_PORT=50312 E2E_COMPAT_115_PORT=50313 E2E_COMPAT_LATEST_PORT=50314 npm run test:e2e:compat  # other ports (defaults 4183-4187)
E2E_COMPAT_LATEST=v1.7.2 npm run test:e2e:compat               # that release as the newest, without asking the remote
```

- **The old builds.** A release attaches no web build, so `tools/scripts/build-compat-web.mjs` exports the tag with
  `git archive` (nothing is checked out here), runs its own `npm ci` and `build:web`, and keeps the built app (from
  `web/dist` or, after the 2026-09-30 layout, `apps/web/dist`) in `~/.cache/ghostly/compat/<tag>/dist`
  (`E2E_COMPAT_CACHE` moves it), shared by every worktree; later runs reuse it, `--force` rebuilds. `--serve <port>`
  serves it with a small static server: the export keeps no `node_modules`.
- **The old Desktop.** A release attaches its Desktop build, so nothing is built: `tools/scripts/fetch-compat-desktop.mjs`
  downloads the release's `Ghostly_<version>_amd64.deb`, checks it against the release's `SHA256SUMS.txt`, unpacks it
  with `dpkg-deb -x` (or, where there is none, as on Arch, with `tar` on the package's `data.tar.*`) into
  `~/.cache/ghostly/compat/desktop-<tag>` (same cache and `E2E_COMPAT_CACHE`) and prints `usr/bin/ghostly`. `--tag newest`
  takes the newest release tag, leaving out the commit under test, whose `SHA256SUMS.txt` is public and lists the
  package (a draft's answers 404). With a GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, else `gh auth token`) it downloads
  through the API's asset endpoint, signed in, since GitHub may answer anonymous release downloads with 504s for hours;
  without one, anonymously. The spec opens that binary (`binary` in `openDesktop` and `desktopPerson`). It needs the same
  system libraries as the current Desktop (WebKitGTK 4.1, GStreamer). A machine where no tool unpacks the package skips
  the spec with the reason.
- **The config.** `playwright.compat.config.ts` starts five servers (the current build, with mini-apps on as in the
  main suite, v0.4.0, v1.1.4, v1.1.5 and the newest release) and hands the old ones' addresses to the specs as `config.metadata.compatURL`
  and `releases` (by version). The apps meet on the test's Pkarr relay, as everywhere.
- **In CI** `e2e-compat.yml` (the old builds cached by tag, so a new release builds them once) runs nightly on `dev`, as a job of the E2E workflow (so
  before every release), and by hand. Not on pull requests, like the rest of the app's e2e: the old releases never
  change, only `dev` can break them, and a night is soon enough to hear about it.

## WebKit

The main suite runs in Chromium. The macOS desktop app, Safari and the iPhone's installed app run WebKit, which keeps
stored Blobs and files differently, so the specs that depend on that also run there: profile backups to a file
(`web/profile-backup-file.spec.ts`: a profile with files backed up, restored byte for byte, cancelled, refused), and
the device signing key (`web/device-signing-key.spec.ts`: a non-extractable Ed25519 key, WISP 06, made by the app's
own module, refuses export and wrap and signs after a reload, a browser restart and in a worker). The Desktop's own
WKWebView, which Playwright's WebKit is not, runs the same check in `desktop-macos/device-signing-key.spec.ts`.
Installing a mini-app in a context that lives in memory, as Safari's Private Browsing, which keeps no Blob in
IndexedDB, says to try a normal window rather than WebKit's own error (`web/apps-private-storage.spec.ts`).

```bash
npx playwright install webkit      # once
npm run test:e2e:webkit
E2E_WEB_PORT=50310 npm run test:e2e:webkit
```

`playwright.webkit.config.ts` is a config of its own: the rest of the suite is written for Chromium (fake media
devices, clipboard permissions) and CI installs Chromium only. Not in CI; run it when you touch backups or file storage.
It runs one test at a time: Playwright's WebKit keeps the origin-private file system of every profile it opens in one
place per origin (`~/Library/WebKit/org.webkit.Playwright` on a Mac), so each test empties it as it starts, and two at
once would delete each other's files.

## Golden journeys

What people do most, one test each, tagged `@journey`: `npm run test:e2e:journeys` runs them alone, web project only.
Each is a test that already ran for its own sake, picked as the steadiest of its journey; a new one only where none
covered it. Retagging one moves the journey: keep this table in step.

| Journey | Test |
|---|---|
| Pair by invite | `paired.spec.ts` › a first connection needs no comparison |
| Send, edit and react | `edits.spec.ts` › an edit shows on the contact's side in place; `reactions.spec.ts` › 1:1 reactions |
| Reconnect after a restart | `restart-relink.spec.ts` › a reloaded page is live again with its contact |
| A message to an away contact (DHT) | `dht-delivery.spec.ts` › DHT published while contact is away |
| Create a group and join by link; a message and a file in a group | `group-files.spec.ts` › a new group, joined through its link |
| A large file | `large-files.spec.ts` › a file over 16 MiB goes through file storage |
| A voice and a video call | `calls.spec.ts` › an audio call grows a camera and a screen |
| Pay and request Cashu in a chat | `wallet-providers.spec.ts` › Cashu: test coins in, a Send in the chat, and a Request paid in the chat |
| Receive and pay Lightning from the wallet | `wallet-providers.spec.ts` › Lightning: Receive only makes an invoice, out by paying someone else's invoice |
| Back up and restore a profile | `profile-backup-file.spec.ts` › a profile goes to a file and comes back |
| Link a new device | `devices-enroll.spec.ts` › a profile adds a second device |
| Switch profile | `profile-switcher.spec.ts` › the account bar switches profiles in one tap |
| Open a mini-app (Chess) | `apps-built-in.spec.ts` › opened from a chat's Apps, Chess runs with the contact |
| Network and privacy settings | `network-settings.spec.ts` › with Hide my IP from contacts on, connections use the TURN server alone |

The two wallet journeys pay through the Cashu test mint: give them a mint of your own with `E2E_MINT_URL` (see
[No servers](#no-servers)), or they reach the public one.

## When they run

The app's e2e suites do not run on pull requests: they would hold up every merge. The table of every workflow is in
[docs/TESTING.md](../docs/TESTING.md#what-ci-runs).

| Suite | When |
|---|---|
| Web and extension (`E2E`, `e2e.yml`) | before every release (`release.yml` runs it first; no draft release and no web image unless it passes), and by hand (Actions → E2E → Run workflow, optionally with the URL of a deployed web app) |
| Desktop specs on Linux (`e2e/desktop/`) | a job of its own in `E2E` (a Rust build never holds up the browser tests), and nightly after the Desktop scenarios of E2E (full) |
| Everything, gated suites included (`E2E (full)`, `npm run e2e:full`) | nightly on `dev`, and by hand |
| Time budgets (`@perf`: milliseconds and frame times, left out of every other run; `E2E (perf)`, `E2E_PERF=1`) | nightly on `dev`, and by hand; each budget's value in the run's summary and its `perf.json` artifact |
| Compatibility with v0.4.0, v1.1.4, v1.1.5 and the newest release | nightly, before every release, and by hand ([Compatibility with older releases](#compatibility-with-older-releases)) |
| Desktop on macOS | on every pull request and push, as part of CI (required), nightly, and by hand ([Desktop on macOS](#desktop-on-macos)) |

`npm run check:desktop-bundle` also runs on every pull request (Frontend builds): it takes seconds.

E2E (full) on `ubuntu-24.04` took about 42 minutes on 2026-09-24: the environment up and funded in 53 s, the vitest
contracts in 37 s, Playwright (2 workers, one retry) in 39 minutes, inside the workflow's 150-minute cap. On a
14-core Mac with 7 workers, about 22 to 28 minutes.

## Writing one

For Desktop, use `test` and `app` from `support/desktop.ts`: `app.text(selector)` returns null until something matches, so wait with `expect.poll`. For the browser clients, use `test` and `peer` from `support/fixtures.ts` (or `extensionPeer` / `webPeer` from `support/extension.ts`), `link(a, b)` to put two people in a chat and `connect(a, b)` to wait for the peer-to-peer link. Look for text in the conversation with `chat(peer)`, since the chat list previews the last message too. Prefer what a person sees (titles, labels, text); add a `data-testid` to the app when there is nothing else to hold on to.
A helper that loads the app again (a `reload` after setting something it reads as it starts) waits with `openApp(page, name, () => page.reload())`, as `openPeer` does for the first load: on a machine whose network changes under Chromium (another e2e's docker containers coming and going), a load it aborted with `net::ERR_NETWORK_CHANGED` before the app drew is done again, at most twice, with a `↻ … reloaded` line in the log (`support/bootReload.ts`). Any other failure still fails at once.

Say what it covers: `{ tag: ["@feature:<id>"] }` with ids from [`features.json`](features.json), plus `"@gated"` when it needs infrastructure that is not always there. `npm run test:map` checks the tags on every pull request; see [docs/TESTING.md](../docs/TESTING.md).

## The gated suites

Each needs `e2e/infra` up (or `npm run e2e:full`); the commands below run one of them alone. The support scripts
under `support/*-regtest/` drive their part of the environment (`node e2e/support/<suite>-regtest/regtest.mjs`
with no argument lists what each can do: mine, pay, show balances) and read credentials (macaroons, runes,
pairing URIs, notes) from the containers into memory, never printing them.

### Held messages on a local S3 server

`profile-backup.spec.ts` and `store-forward.spec.ts` need an S3-compatible server and its keys (`GHOSTLY_S3_*`):
RustFS in `e2e/infra` (MinIO no longer publishes images anyone can pull; any S3 server with open CORS does).

```bash
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/store-forward.spec.ts
```

Each run makes a bucket of its own. `localStorage["ghostly-test-hold-ttl"]` (milliseconds) shortens how long an item is held, so the test can watch one expire; only a development or e2e build reads it (a release build ignores it) and it never lengthens the lifetime.

### Ark payments

arkd on the regtest chain, set up like ArkLabsHQ/arkade-regtest's (`support/ark-regtest/regtest.mjs`: the server
wallet created, unlocked, funded, the intent fees of the earlier stack set).

```bash
npx playwright test e2e/web/ark-wallet.spec.ts -c e2e/playwright.config.ts --project=web
```

The test creates isolated browser profiles, funds a disposable seed with a note from the server
(`support/fund-ark.mjs`), restores through the actual wallet UI, and checks request/review/approval plus receipt
reconciliation after recipient unlock. SDK funding uses a native ESM child process to preserve conditional exports;
the seed is returned through its private pipe, not logged. This does not validate mainnet, unilateral exits or
native/mobile payments.

### First-run Mainnet wallets

The apps make a new profile's Mainnet wallets by themselves (Cashu, USDT), but never in an automated browser
(`navigator.webdriver`), the extension's `--mode e2e` build or the Desktop e2e build (bundle id `tools.ghostly.e2e`):
every spec starts with no wallet, as before. The Linux Desktop e2e runs the real bundle id, so every Desktop launcher
(`support/desktop.ts`, `desktopMac.ts`, `streamCheck.ts`) also sets `GHOSTLY_E2E=1`, which the app reads through Rust
(`under_test`). `openDesktop` also checks that the WebView reports `navigator.webdriver` and fails before any test
when it doesn't. `localStorage["ghostly-test-wallet-setup"] = "on"` (before the app
loads, `beforeOpen` in `openPeer`) turns it on, which `web/wallet-first-run.spec.ts` does against the suite's own
mint (`mockMainnetMints`) and a stubbed Ethereum RPC (`support/ethereum.ts`). Every `peer` also refuses the real
Mainnet mints, Ethereum RPC and Esplora servers that got past a spec's stubs, and the automatic `mainnetGuard`
fixture then fails the test.

### Lightning and on-chain providers

`useFakeProviders(peer)` sets `localStorage["ghostly-test-providers"] = "1"` and reloads: the fake Lightning
and Bitcoin providers (regtest, in memory) then show up in the source pickers, in Testnet only. That is
how `wallet-sources.spec.ts` drives a source with nothing running. The key is read only by a development build
or one made with `VITE_APPS_TEST=1` (every e2e build is; `testBuild` in `packages/browser/src/shared/features.ts`):
a release build ignores it.

A real provider (NWC, WebLN, LND, Core Lightning, Breez, BDK, Bitcoin Core…) gets a gated test of its
own: `GHOSTLY_<NAME>_REGTEST=1` with its services in `e2e/infra`, `test.skip` otherwise. A new one adds its
services to `e2e/infra/docker-compose.yml`, its variables to `e2e/infra/env.mjs` and its `ready` to
`e2e/infra/infra.mjs`. The test does not start or stop infrastructure, uses worthless regtest coins only, and never
prints a secret (macaroons, runes, URIs). See `packages/browser/src/engine/paymentAdapters/PROVIDERS.md`.

### Bitcoin Core on regtest

The Bitcoin Core source (`providers/bitcoind.ts`) is Desktop only: bitcoind's RPC answers no CORS, so the
app reaches it through the `bitcoind_rpc` Tauri command (`apps/desktop/src/bitcoind_rpc.rs`, which has Rust
tests for its method allowlist, URL and wallet-name checks, size limits and redirects). The Desktop e2e
harness runs on Linux only, so the engine side is covered by a gated vitest against the environment's bitcoind
instead, reaching it with `fetch` the way the command does (`GHOSTLY_BITCOIND_RPC_URL`, `_USER`, `_PASSWORD` point
it at another node):

```bash
cd packages/browser && GHOSTLY_BITCOIND_REGTEST=1 npx vitest run test/bitcoind.regtest.test.ts --silent=false
```

Each run creates wallets of its own and mines to one of them (it never stops or unloads anything): the
shared on-chain contract suite runs against a fresh wallet, then Alice's wallet is funded by mining, pays
Bob through the `PaymentCoordinator` (review signed and locked, nothing in the mempool until approval),
is reconciled by txid until it confirms, and both balances and the history are checked; a cancelled review
unlocks its coins, a transaction the node rejects is `NothingSpentError` with its coins unlocked, a wrong
password never runs, and a regtest node is refused by a Mainnet wallet. It prints the txids and balances.

### Every provider, sending and receiving

```bash
NODE_OPTIONS=--experimental-eventsource npx playwright test e2e/web/wallet-providers.spec.ts -c e2e/playwright.config.ts --project=web
```

Without the environment only Cashu and Lightning run. A test mint marks its own invoices paid, so the
Lightning send pays an invoice from `support/bolt11.ts` instead: signed by a key made for the test, it is
a payment the mint has to make, not one it already knows. On regtest an Ark batch expires within minutes,
and coins in it become recoverable: the test takes the Recover action when it shows, and allows for the
few sats that batch costs.

### Breez (Spark) on Breez's regtest

Breez's nodeless SDK is the `breez` Lightning source (Mainnet with an API key; these tests run Testnet). Its regtest is hosted by Breez and
Lightspark: **nothing runs locally, no API key**, worthless sats. The Ghostly side makes fresh wallets each run;
the other side of every payment is a counterpart wallet the test runs from Node with the SDK's Node build
(`support/breez.ts`, wallets under the system temp folder, `ghostly-breez-e2e/`).

The counterpart is funded from Lightspark's public regtest faucet (the one behind
https://app.lightspark.com/regtest-faucet) only when it holds fewer than 3,000 sats. Since 2026-09-24 that faucet
refuses requests without a reCAPTCHA ("Missing reCAPTCHA token") and rate-limits by IP, so a test can no longer
fund a new wallet by itself: fund one counterpart by hand on that page and put its recovery phrase in
`GHOSTLY_BREEZ_COUNTERPART` (never commit or print it).

```bash
export GHOSTLY_BREEZ_COUNTERPART="<twelve words of a funded regtest wallet>"   # optional
GHOSTLY_BREEZ_TESTNET=1 npx vitest run test/breez.testnet.test.ts                # in packages/browser: the provider contract on regtest
GHOSTLY_BREEZ_TESTNET=1 npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/breez-wallet.spec.ts
npm run build:extension && GHOSTLY_BREEZ_TESTNET=1 npx playwright test -c e2e/playwright.config.ts --project=extension e2e/extension/breez.spec.ts
```

The vitest run is the shared `describeLightningProvider` contract against real regtest: an invoice of ours paid by
the counterpart, one of the counterpart's paid by us, one too big refused as nothing spent. The Playwright run
has Alice and Bob each make a Breez wallet in the app (WebAssembly in the page), Alice receive 1,000 sats from the
counterpart and pay it 200 from Send, and Bob's chat request of 150 paid by Alice's Breez wallet into Bob's; both
balances are checked. The extension test makes a wallet in the offscreen document (where the WebAssembly runs
there) and moves sats in and out. The request is paid through the bubble's "Copy invoice" and the Lightning card: the bubble's
own review pays Cashu only for now.

### Spark to Spark on Breez's regtest

Spark is also its own way of paying (`spark`, WISP 206): a Spark wallet per profile and network, the same Breez SDK
as the Breez source. Testnet's wallet is made by itself on Breez's regtest (no API key); Mainnet's needs one.
Nothing runs locally, so nothing of it is in `e2e/infra`.

`e2e/web/spark-wallet.spec.ts` has three parts. The Mainnet one (a Breez API key is asked for) runs anywhere.
`@network` opens a Testnet wallet on Breez's regtest. The gated one needs a funded counterpart
(`support/spark.ts`): Lightspark's faucet asks for a reCAPTCHA, so a person funds it once at
https://app.lightspark.com/regtest-faucet, and the test says which address when it holds too little. The shared
one's phrase is kept outside the repo, in `~/.ghostly-test-identities/spark-regtest-counterpart` (mode 600);
`GHOSTLY_BREEZ_COUNTERPART` works as well.

```bash
export GHOSTLY_SPARK_COUNTERPART="$(cat ~/.ghostly-test-identities/spark-regtest-counterpart)"   # never print it
GHOSTLY_SPARK_REGTEST=1 npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/spark-wallet.spec.ts
```

In the gated run, Alice and Bob each open their Testnet Spark wallet. The counterpart pays 10,000 sats to Alice's
address. Alice sends 3,000 to Bob's address from the wallet page. In the chat, Bob's Send asks Alice's app for a
Spark invoice and pays 1,500 on it, and Bob's Request of 700 is paid by Alice. Every payment is Spark to Spark,
with no Lightning hop and no fee on regtest, so the balances end at exactly 7,800 (Alice) and 2,200 (Bob). The
payee settles a request from its own history only. Both then send everything back to the counterpart, so a run
costs it nothing. Run the counterpart from one place only: two SDK storages of one seed disagree about its leaves
(a leaf can stay out in a swap for a while).

### BDK (on-chain Bitcoin) on regtest

The BDK wallet runs in the page (bitcoindevkit in WebAssembly) and reads the chain from the environment's Esplora
(`GHOSTLY_ESPLORA_URL`, CORS open):

```bash
GHOSTLY_BDK_REGTEST=1 npm test -w @ghostly/browser -- bdk.regtest   # the provider contract on the real chain
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-bdk.spec.ts
npm run build:extension && npx playwright test -c e2e/playwright.config.ts --project=extension e2e/extension/wallet-bdk.spec.ts   # the engine in an offscreen document
```

Both peers make a new BDK wallet on Regtest with the local Esplora; the miner pays Alice's address; Alice sends
to Bob's address from the wallet page (signed at review, broadcast at approval, settled after a block); in the
chat Bob sends (his app asks hers for a fresh address) and then requests, which Alice pays from the bubble. A
request is marked paid only once the payee's own wallet sees the transaction confirmed on its address. The txids
and balances are printed; `regtest.mjs tx <txid>` shows bitcoind's view of one. Funded signet or Mutinynet runs
are not automated: their faucets need a login or a CAPTCHA.

### Nostr Wallet Connect on regtest

Two LND nodes with a channel between them (alice → bob, 1,000,000 sats, 400,000 pushed to bob), each behind its
own Alby Hub, which answers Nostr Wallet Connect (NIP-47) over the environment's strfry relay.

```bash
GHOSTLY_NWC_REGTEST=1 npm test -w @ghostly/browser -- nwc.regtest
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-nwc.spec.ts
```

The vitest file runs the provider contract against alice's hub (bob's node pays and is paid over the channel),
pays through NWC and checks both nodes' channel balances, makes a real lost answer (the provider gives up after
50 ms, the hub pays anyway, `lookup_invoice` finds it paid) and a payment over the app's budget refused before
anything leaves. The Playwright test gives each person a hub of their own and has Alice pay Bob's request in the
chat; balances are checked in both apps and on both nodes. Pairing URIs come from `nwcUri()` in `regtest.mjs`,
in memory, with the relay rewritten to the host's address; the CLI never prints one (it carries a spending key).

### LND on regtest

Two LND nodes (Alice's and Bob's) with a channel from Alice to Bob that pushed half of it to Bob. Their REST APIs
allow any origin (`restcors=*`: throwaway nodes on 127.0.0.1, and every call still needs a macaroon), so the web
build can be served on any port.

```bash
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-lnd.spec.ts
GHOSTLY_LND_REGTEST=1 npm test -w @ghostly/browser -- lndProvider     # the provider contract against Alice's node, Bob paying
GHOSTLY_LND_REGTEST=1 cargo test --manifest-path apps/desktop/Cargo.toml lnd   # the desktop command, the node's certificate pinned
```

Each app is given its own node's address, a macaroon baked with `info:read invoices:read invoices:write
offchain:read offchain:write` (never the admin one: the form refuses it) and the node's `tls.cert`. LND's
certificate is self-signed, which a browser does not trust: the test's contexts are opened with
`ignoreHTTPSErrors`, standing in for a node set up with a real certificate (a reverse proxy, `letsencryptdomain`).
Desktop needs neither CORS nor a trusted certificate: Rust pins `tls.cert`, which the Rust test checks against the
same node. Credentials are read from the containers in memory (`regtest.mjs`'s `credentials()`) and never printed.

### Fedimint on regtest

A federation of one guardian (`fedimint/fedimintd:v0.12.1`, the v1 mint, wallet and Lightning modules the web SDK
speaks, iroh off so the invite code carries `ws://127.0.0.1:47095`), its gateway (`fedimint/gatewayd:v0.12.1` on an
LND node of its own) and an LND peer with a channel to that node. The gateway lives in the guardian's network
namespace, so the invite's address is the guardian for the browser, the gateway and `fedimint-cli` alike (on "one"
too, where the port is forwarded). `e2e/support/fedimint-regtest/regtest.mjs ready` sets the federation up (its
DKG, through the admin API with a test-only password), connects the gateway, pegs 0.05 BTC into the gateway's ecash
(LNv1: the gateway funds incoming payments from it; the federation counts a deposit about ten blocks deep, and
the gateway is asked to look again), and opens the peer's channel. About three minutes the first time, seconds
after.

```bash
GHOSTLY_FEDIMINT_REGTEST=1 npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/fedimint-wallet.spec.ts
```

Both peers join the federation by its invite code after checking its preview; the LND peer pays Alice's invoice
(ecash in through the gateway); notes go from Alice's wallet page to Bob's and are redeemed, others are taken back;
Alice's Send in the chat is reviewed as ecash (they share the federation) and redeemed by Bob; with the Fedimint
Lightning source on both sides Bob's Lightning request is paid inside the federation; Alice pays an invoice of the
LND peer through the gateway. Both balances are checked and the evidence printed. `regtest.mjs pay|invoice|lookup`
drive the peer.

### Bark (Second's Ark) on regtest

Bark is a different Ark server from Arkade and cannot pay it, so it has its own: captaind 0.7.1 (no Lightning) on
the regtest chain and a funder wallet (the bark CLI). captaind is published for amd64 only; on Apple silicon Docker
runs it emulated (`e2e/infra/config/captaind-start.sh` waits for its Postgres instead of giving it two seconds).

```bash
NODE_OPTIONS=--experimental-eventsource npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-providers.spec.ts -g Bark
```

The test switches both peers' Bark wallet from signet to Regtest, has the funder pay Alice's Bark address, sends
coins on-chain to Bob and moves them into Ark (a board: its on-chain fee comes off), then Alice sends from the
wallet page, Bob sends in the chat (his app asks hers for an address) and pays his request; balances are checked
in both apps and the identifiers are printed. Funded signet runs are not automated: Second's faucet
(https://signet.2nd.dev) needs a GitHub login.

### Core Lightning on regtest

Two Core Lightning nodes (v26.06) with a channel from `alice` to `bob` that both sides can spend from. Each node
listens for Commando over a websocket (`bind-addr=ws:…`).

```bash
GHOSTLY_CLN_REGTEST=1 npm test -w @ghostly/browser -- coreLightning.regtest
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-cln.spec.ts
```

The unit-level test runs the provider contract against alice with bob as the counterpart, plus a rune refused a
method, a wrong node id refused at the handshake, balances on both nodes, and an unroutable invoice refused as
`NothingSpentError`. The e2e test drives the source picker's form in the web app. Runes are made fresh by
`regtest.mjs` (restricted to the methods Ghostly calls) and handed to the test, never printed. Node's built-in
`WebSocket` sends lower-case header names, which Core Lightning's listener refuses; browsers send them as it
expects, and the Node tests use the `ws` package.

### WebLN (browser wallets) on regtest

A browser wallet cannot be installed in Playwright's Chromium, so `support/webln.ts` does what one does: it
injects `window.webln` into the page, and every call goes to a wallet in the test process. Without a variable
that wallet is an in-memory fake (`packages/browser/test/helpers/fakeWebln.ts`). With `GHOSTLY_WEBLN_REGTEST=1`
it is a real LND node of the environment (`packages/browser/test/helpers/lndWebln.ts`), one per person: "alice"
and "bob", with a 2M-sat channel between them (half on each side). The tests read each node's TLS certificate and
macaroon from its container into memory and never print them.

```bash
GHOSTLY_WEBLN_REGTEST=1 npm test -w @ghostly/browser -- weblnProvider.regtest
npx playwright test -c e2e/playwright.config.ts --project=web e2e/web/wallet-webln.spec.ts
```

The vitest file runs the provider contract against Alice's node (Bob's pays and is paid) and a payment whose
answer is lost, found paid by looking it up. The e2e connects each person's browser wallet in the app: Alice
receives 1,000 sats from Bob's node, pays 400 from the Lightning card, and pays Bob's 250-sat request in the chat
(Cashu off, so it carries only his wallet's invoice) after reviewing it in the bubble; both nodes' channel
balances move by exactly that, both apps show them, and the balances are printed. What a real Alby adds on top
(its own prompts, its own fee budget) is not exercised here.
