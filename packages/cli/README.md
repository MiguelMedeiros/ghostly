# ghostly: Ghostly for bots and terminals

`ghostly` runs **the Ghostly app's own engine** without a screen: the same chats, groups and protocol as the web app,
the extension and the Desktop, on Node. A bot keeps a profile online with `ghostly daemon`, reads what happens with
`ghostly listen` (JSON lines), and acts with the other commands (JSON answers). The contract behind it, and why it
is built this way, is [WISP 1100](../../docs/wisps/1100-headless.md). A guided tour: [docs/CLI.md](../../docs/CLI.md).

> Status: phases 1 to 5 (profiles, pictures and backups, invites, one chat, private and community groups with their
> admin tools and hubs, the event stream, hooks and agent turns, wallets and payments, files and voice notes, identity
> proofs, shared services, voice calls, typing, replies, edits, reactions and forwards, Pkarr over the Mainline DHT;
> the npm package `@ghostlytools/cli`, published since 1.0); every engine call is already
> reachable through `ghostly engine <method>`. The older Rust `ghostly-cli`, the client for v0.4 chats, was
> removed after 1.0.

## Install

Install: `npm install -g @ghostlytools/cli`, then `ghostly --version`. Or from this repository:

```bash
npm install
npm run build -w @ghostlytools/cli
npm pack -w @ghostlytools/cli              # ghostlytools-cli-<version>.tgz: the bundle, its WebAssembly, examples/, README and SKILL.md
npm install -g ./ghostlytools-cli-*.tgz    # the `ghostly` command, with its dependencies from npm
ghostly --version
```

Node 22.12 or newer. WebRTC comes from `node-datachannel` (a native
module with prebuilt binaries for Linux, macOS and Windows); without it the CLI still runs, over HyperDHT, Iroh and
the DHT, and groups are unavailable.

Tested in CI on Linux x64 and Linux arm64 (glibc); developed on macOS arm64. macOS x64 and Windows x64 get the same
prebuilt modules but no CI run.

The bundle holds the app's engine (`@ghostly/browser`, `@ghostly/core`, Iroh's and Breez's WebAssembly); every other
package it imports is a dependency in package.json, which `test/packageDeps.test.ts` keeps true.

## Five minutes

On a private network or a local test, point the profile at your own Pkarr relays before its first `daemon`: a new
profile publishes its records within seconds of starting ([Private networks](#private-networks)).

```bash
ghostly profile set --name "Echo bot"        # the name contacts see
ghostly daemon --detach                        # keep the profile online
ghostly invite create --label alice            # {"chat":"…","invite":"ghostly1…","link":"https://ghostly.tools/#ghostly1…","published":true}
ghostly chat wait alice --until live           # once Alice joined (in the app, or another ghostly)
ghostly send alice "hello"                     # {"chat":"…","messageId":"me_…","delivery":"sending"}
ghostly listen                                 # one JSON event per line, until stopped
```

With no relay answering, `invite create` still gives a good invite: don't make another. It answers `"published":false`
with a `reason` and a `note` (and `retryInMs` when the relays' request budget holds it back), and the invite goes out by
itself once a relay answers, while a daemon runs for the profile.

An echo bot ([examples/echo-bot.sh](examples/echo-bot.sh); the event arrives on the command's stdin, never in its
arguments, so a contact's text cannot reach the shell):

```bash
ghostly listen --type message.received --cursor "${GHOSTLY_HOME:-$HOME/.ghostly}/echo.cursor" --exec '
  event="$(cat)"
  printf "echo: %s" "$(printf "%s" "$event" | jq -r .message.text)" | ghostly send "$(printf "%s" "$event" | jq -r .chat)" --stdin'
```

The cursor file keeps the last event handled, so a restarted bot goes on where it stopped; it sits in the Ghostly
folder in use. With another folder, set `GHOSTLY_HOME` rather than `--home`: the cursor's path above reads it. The
hook's own `ghostly send` runs on the folder and profile `listen` runs on, given as a flag or in the environment
(`listen` sets `GHOSTLY_HOME` and `GHOSTLY_PROFILE` for it). The example script takes
`ECHO_CURSOR` for the cursor's path (default `echo.cursor` in `GHOSTLY_HOME`, else `~/.ghostly`); give each bot and
profile its own.

The same bot on the socket, without jq: [examples/echo-bot.mjs](examples/echo-bot.mjs). A payment bot that takes
requests, tips and "balance" in a chat, with test coins: [examples/payment-bot.mjs](examples/payment-bot.mjs).
A Claude Code agent on `listen --turns` with an allowlist (it will not start without one), "thinking" while it works
and `send --reply` for its answer: [examples/claude-code-agent.sh](examples/claude-code-agent.sh).

Agents: [skills/ghostly](skills/ghostly) is a skill for an AI coding agent (Claude Code first) that talks to its
owner over Ghostly: `listen`, `say` (with buttons), `status` and `react`, in `sh`, and only the owner's chat gives it
orders.

## Profiles

Each profile is a folder, `~/.ghostly/profiles/<name>/` (0700; files 0600), with its own chats, keys and wallets.
`--profile <name>` (or `GHOSTLY_PROFILE`) picks one; `ghostly profile use <name>` sets the current one;
`--home <dir>` (or `GHOSTLY_HOME`) moves the whole folder. The `default` profile is made on first use, others with
`ghostly profile create <name>`. An empty `--profile` or `--home` (`-p "$BOT"` with `BOT` unset) is a usage error;
an empty `GHOSTLY_PROFILE` or `GHOSTLY_HOME` counts as unset.

The keys (the identity seed, each wallet's seed) are not encrypted on disk: any program running as your user can read
them. To keep them from an agent's tools, run Ghostly as an OS user of its own:
[threat model](https://ghostly.tools/developers/agents/threat-model#apart).

Only one process opens a profile at a time. When a daemon runs it, every command goes through the daemon's socket.
When none does, a command runs the profile itself for as long as it needs (a **one-shot**) and leaves: `send` then
waits until the message went out (to a chat nobody joined yet it answers at once: the message goes once they join).
Bots should run the daemon: a one-shot is offline between commands.

## Commands

Every command prints one JSON object on stdout. A failure prints `{"error":{"code","message"}}` (on stderr for `call pipe`,
whose stdout is the call's audio) and exits with:
`1` failed (the engine or the network refused), `2` usage, `3` not found, `4` timed out, `5` needs a confirmation
(`--force`, `--yes`, `--confirm-real`, `--grant`, `--copy`), `130` stopped with Ctrl-C (`interrupted`: a one-shot closes its profile first,
and a line on stderr says what became of what it waited on; SIGTERM and SIGHUP stop it the same way, exit `143` and `129`). A daemon that does not answer a read or `daemon status` within 15 seconds, or
a command that waits (`chat wait`, `file wait`, `--wait`) within its `--timeout` plus 10, is a timeout too (`4`,
`details.method`); `ghostly daemon restart` is the way out ([docs/CLI.md](../../docs/CLI.md#what-it-does)). On a
terminal, a command that waits says on stderr what it waits for once it has waited a second; nothing is said there on
a pipe. A `<chat>` is
its id, a unique prefix of it, or its name; a `<group>` too, each also as `group:<ref>` (every group command and
every command that takes a chat or a group; `listen --group` takes only the group's id, as is or after `group:`). A `<group>` that is one group's name and a prefix of
another's id is refused (exit 1, `bad_request`, both ids in `details.matches`): use its id. A command that takes only a
1:1 chat, given a group's name, answers that it is a group (exit 3, `not_found`, its id in `details.group`), and given a
name more than one group has, that it names more than one group (exit 3, `not_found`, their ids in `details.matches`).

The rows are in alphabetical order of their first command, and every command of `ghostly help` has one
(`test/readme.test.ts` checks both).

| Command | What it does |
|---|---|
| `app init <dir> [--name <name>] [--title <title>] [--force]` | Start an app (WISP 1200, Apps), run here with no profile or daemon: a small working one in `<dir>` (made when missing), which `app publish <dir>` signs as it is. It writes `ghostly-app.json` (`view: chat`, the `chat` permission), an `index.html` that says hello to the same app on the contact's side, typed against `@ghostlytools/sdk/app`, and a `README.md` with build, publish, verify and how to list it in a store. The name is `--name` (a lowercase letter, then up to 31 lowercase letters, digits or hyphens), else the folder's (`My App` gives `my-app`); the title is `--title` (one line, up to 40 characters), else the name's. When one of the three files is there nothing is written and it is `refused` (`details.reason` `exists`, `details.files`), unless `--force`, which replaces those three only. Answers `{dir, name, title, files, replaced?, next}` |
| `app open <chat> <ref\|name> [--no-card]`, `app close <chat> <ref\|name>` | A served app in a chat, as a bot (WISP 1200, Apps; needs the daemon, and `app serve` first). `app open` says the app is open on this side, in the version served, and sends the contact the app's card ("opened Chess", with what their app needs to get the same app and check it), unless their app is open in that chat already or `--no-card`. The two sides talk once both opened it; while the app stays open here, the engine says so again on every session that comes back. It answers `{chat, app, version, card, peer, live}`: `card` is the card's message id or null, `peer` the version the contact has open or null. A card that cannot go leaves nothing open. `app close` ends it: `{chat, app, closed}`. What is open is kept in memory: a restarted daemon opens again. `unavailable` in a one-shot, or on a daemon that started before the first app was served (`daemon restart`); `not_found` for an app not served; `refused`, in the engine's words, for a chat that is not a paired 1:1 chat |
| `app publish <dir> --key <file> [--out <file>] [--sequence n]`, `app verify <bundle\|url>` | The publisher tools of WISP 1200 (Apps), run here with no profile or daemon. `app publish` bundles and signs an app: `<dir>/ghostly-app.json` holds the manifest's fields but `publisher`, `sequence` and `files`, and every other file in `<dir>` goes in (dot files are left out and listed in `skipped`). It writes `<dir>/app.ghostlyapp` (or `--out`), its `sequence` one more than the bundle already there, which only the same key may follow (`--sequence n` sets it, refused unless higher); a sequence that `<dir>/ghostly-revoke.json` or the one beside `--out` already revokes is `refused` (`details.reason` `revoked`, `details.sequence` the first one it leaves alone). `--key` names the publisher key file, a PKCS #8 PEM: made owner-only on first use (back it up: an app is updated only with its key), refused when others may read it or when it is inside `<dir>`, never printed; a folder holding any private key file is refused (`details.reason` `private-key`), and so is a `sources` link with a query or fragment, where a private repository's link carries its token (`private-link`). `app verify` checks a bundle from a file or an `https` URL as a client does (jsDelivr only at a full commit, 16 MiB at most) and answers its manifest and digest, or `refused` (exit 1) with the WISP's reason in `details.reason`. A `ghostly-revoke.json` beside it (or beside a URL's sources) that does not answer, cannot be read or is not a valid list stops the check (`unavailable`, `timeout` or `refused`), as it does `app publish`: only one that is not there passes |
| `app revoke <dir> --key <file> (--digest <digest>… \| --up-to <sequence>) [--reason <text>] [--bundle <file>] [--force]` | Revoke versions of your app (WISP 1200 · Revocation): by digest (base64url, as `app verify` prints it; `--digest` again for each, up to 64) or every version up to a `sequence`, with an optional reason of one line of 1 to 200 characters (a bad or repeated `--digest`, or an empty or longer `--reason`, is a usage error naming the option). Clients keep a revocation for good, so `--up-to` past the bundle's own sequence asks for `--force` (`confirm`, exit 5; versions published from elsewhere), and `app publish` refuses a sequence that list already stops, naming the `--sequence` that clears it. The statement names the app of `<dir>/app.ghostlyapp` (or `--bundle`), is signed with that app's publisher key (any other key is refused, and none is made here), and is added to the `ghostly-revoke.json` beside that bundle, where `app verify`, `app serve` and a client read it and stop those versions (publish it beside the bundle). Answers `{app, digests \| upTo, current, added, revocations, file}`; `current` says whether that bundle is among them, `file` the list written |
| `app send <chat> <ref\|name> <json\|->` | One message of a served app's own protocol to the same app on the contact's side (WISP 1200, Apps; needs the daemon): any JSON value, on the command line or `-` for stdin, at most 32 KiB, at most 48 a second. It goes on the live session only, while both sides have the app open, and is never kept for later: `{chat, app, sent: true}`, or an error whose `details.reason` is the WISP's name for why it did not go: `not-open` (`refused`: `app open` first), `too-large` (`bad_request`), `offline` and `peer-closed` (`unavailable`: the chat is not live, or the contact's app is not open; wait for `app.opened`), `too-fast` (`refused`). The contact's messages come as `app.message` events |
| `app serve <bundle\|url> --grant chat [--grant name] [--url <url>]`, `app served`, `app unserve <ref\|name>` | Serve an app as a bot (WISP 1200, Apps): the profile speaks the app's messages in its chats itself, and no app runs here. `app serve` reads the signed bundle from a file or an `https` URL and checks it as `app verify` does (`refused` with the WISP's reason in `details.reason`). Of the permissions the manifest asks, only `chat` (talk to the same app on the contact's side) and `name` (the profile's name in that chat) are granted, each with its `--grant`; one left out is `confirm` (exit 5), naming it in `details.missing`. `internet` and `files` are never granted (no page runs here): `--grant internet` or `--grant files` is `refused`, and an app that asks one is served without it (`granted` leaves it out). A permission the app does not ask is `bad_request`, and an app that does not ask for `chat` is `refused`. A newer version replaces the one served; an older one, or another bundle under the same `sequence`, is `refused`. It answers `{served: {ref, title, version, sequence, digest, url?, permissions, granted, servedAt}, offered, restart?}`; `url` is where a contact's app reads the bundle, on raw.githubusercontent.com or cdn.jsdelivr.net at a full commit: `--url` (any other link is `bad_request`), else the first of the URL served from and the manifest's sources that a contact's app reads from, and none when there is no such link. The list is kept in the profile's folder (`apps.json`), and a `profile backup` carries it to the restored copy. A profile's engine offers `apps/1` to contacts only while it serves an app, and reads the list when it starts: `offered` says whether it does now, and `restart: true` that `daemon restart` is needed for the offer to follow the list (the first app served, or the last one unserved). `app served` answers `{apps, offered, restart?}`; `app unserve` removes one by its reference or its name and answers `{unserved, apps, offered, restart?}`, and on a daemon closes it in every chat it was open in (the contact hears `close`) |
| `button press <chat\|group> <message> <button> [--wait none\|sent\|delivered] [--timeout s]` | Press a button of someone else's question, as a tap in the app does (WISP 406 · Message Buttons): the reply carries the button's label, and the asker hears `button.pressed`. `<message>` is the question's id (its event or `chat history`), `<button>` a button's id from its `card`. Refused (exit 1) like a tap: closed buttons, a second answer past `--once`, a second press within a second. A one-shot in a chat waits until it went out, as `send`. Answers `{chat \| group, messageId, button, label, replyId, delivery \| edges}`; in a private group with nobody else in it, a `note` says nobody gets it, as for `group send` |
| `button update <chat\|group> <message> [--chosen <button>] [--close] [--text <text>] [--force] [--wait none\|confirmed\|sent] [--timeout s]` | Answer a question you sent with `send --button` (WISP 406 · Message Buttons): `--chosen` shows which button won, `--close` takes presses no more, `--text` changes the text (shown as edited; refused if blank, or if it looks like a secret, unless `--force`); the buttons and, unless given, the text stay. `<message>` is the `messageId` send gave. Answers `{chat \| group, buttons, messageId, card, edits}`, a group's with `edges` and, in a private group with nobody else in it, a `note` saying nobody gets it, as for `group send` |
| `call auto [on\|off] [--from <chat>]… [--rate n]` | Answer calls by themselves, from anyone or the chats named (kept in the profile). `--from` takes up to 256 distinct refs (the same ref again counts once): more is refused (`bad_request`) before any is looked up, and the setting stays as it was |
| `call hangup [<chat\|call>]`, `call list`, `call flush [<chat\|call>]` | Hang up (or decline); calls on now; drop the audio queued and not played yet |
| `call join <group> [--rate 48000]` | Come into a private group's call (daemon): the result names the call's audio socket ([Group calls](#group-calls)) |
| `call pipe [<chat\|call>]` | A call's audio on stdin and stdout, for shell pipelines (sox, ffmpeg). Ctrl-C stops the pipe and the call goes on (exit 130; stderr says how to end it) |
| `call start <chat> [--rate 48000]`, `call answer [<chat\|call>] [--rate n]` | Voice calls (daemon): the result names the call's audio socket ([Calls](#calls)) |
| `chat accept <chat> [<method> [--off] [--networks mainnet,testnet]]` | Which ways of paying the chat takes (no method: the ones it takes now, per network) |
| `chat connect <chat>`, `chat disconnect <chat> [--hold <minutes>]` | Reconnect now (ends a hold; a contact whose app is not there is `unavailable`, the dial's own words in `details.reason`); close the live session, or with `--hold` stay off the direct link that long ([Staying off the direct link](#staying-off-the-direct-link)) |
| `chat history <chat> [--limit n] [--before x] [--after x] [--translate lang]` | Messages, oldest first; `x` is a message id or a time in ms ([Translation](#translation)) |
| `chat list [--show-secret]`, `chat show <chat> [--show-secret]` | Chats, and one chat's connection: transports, last attempt, comparison code. `pairing` is connecting, negotiating, confirm, waiting, ready or error, and `connectionError` says why it failed (null when nothing did). `stage` says how far the first pairing got while it is under way (publishing, waiting, resolving, knocking, answering, connecting, on-dht, failed), and is null once it is over: once it got to `live`, the pairing is `ready` or the contact is kept (a chat paired over the DHT), on this daemon as after a restart (`live` and `pairing` say the connection now). Every answer that gives a chat (`chat wait`, `connect`, `disconnect`, `rename`, `verify`, `transport`) gives this `stage` too; `chat show`'s `progress` is the engine's own, kept from this run's pairing (`live` only while the session it opened is up). A pending chat's `invite` prints as `<hidden>` without `--show-secret`. `lastMessageAt` is null until the chat's first message, as every time not reached yet is. `status` is the status the contact set (WISP 401 § Presence and status), `{"text", "emoji", "availability", "until"}` as `status show` gives this profile's (a field not set is null), or null when they set none or its `until` is past; `presence` is `active` or `idle` while the contact is on a live session and shares when they are online, else null. Both come over a live session and are kept until the daemon stops (`chat.status` says when they change) |
| `chat pay <chat> <sats> [--memo t] [--network n] [--confirm-real]` | Ecash to a contact. A contact that offers no way of paying is `refused`: `details.reason` `contact_no_wallet` (it has no wallet yet) or `contact_payments_off` (it has payments off in this chat, or an older app). With no Cashu wallet of the network on this side, `refused` with `details.reason` `no_wallet` and the `wallet create` command to run; with one too short of sats, `refused`. It names its chat by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id |
| `chat rename <chat> [name...]`, `chat remove <chat> --yes [--force]` | Name it here (up to 48 characters, counted as stored: a tab or a line break is a space and invisible characters go, so a name with nothing that shows is refused; counted in code points, so a joined emoji counts as several, and a name too long is refused with its count in `details.length` and `details.max`, and one past 64 UTF-16 units a character as given (3072) is refused before it is cleaned, with its units as given in `details.given`; no name, or an empty one, gives back the contact's own); delete it (keys and history) here, closing the contact's services opened from it (`service open`), refused (`busy`) while a call is on in it: hang the call up first (a contact's call that only rings in is declined, and the chat goes); refused (`confirm`, the messages in `details.messages`) while a message you deleted for everyone has not reached the contact yet, as removing the chat would leave it on their device: `--force` removes it anyway |
| `chat request <chat> <sats> [--memo t] [--method m] [--rail r]`, `chat pay-request <chat> <payment>` | Ask a contact to pay; pay the contact's request. With `--method usdt` the amount is in USDT, as the app reads it (`5` is 5 USDT, `0.25` a quarter; on the socket API, `amount` as text: a number there is base units). The answer says the amount asked: `amount` and `unit`, and for USDT `decimals` (base units make one USDT), with the few base units the app adds so the payment can be told apart (5.000417 USDT); `payment list` carries `decimals` for USDT too. Refused as `chat pay` is when the contact offers no way of paying (`contact_no_wallet` too when it has no wallet of the `--method` or network asked, with the `wallet create` command it needs), or when `chat request` has no Cashu wallet of the network here (`no_wallet`). `chat pay-request` names its chat by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id. It is `refused` for a request that is no longer open, already paid, or with a payment of yours still on its way, and `unavailable` for one paid only through the app's review (Ark, Spark, on-chain Bitcoin, USDT...), which it names: pay that one in the app |
| `chat transport <chat> <auto\|dht\|webrtc\|iroh\|hyperdht>` | What carries the chat |
| `chat verify <chat> --code <code>` | Mark the contact verified after comparing the codes out of band |
| `chat wait <chat> [--until live\|text\|paired] [--timeout s]` | Wait for a chat to go live, carry text, or see its contact. Live means a session that exists now, in this run of the daemon: a chat that was live before a restart counts once its contact answers again. Paired answers at once for a chat that paired before, whether its contact is online or not. The chat it answers with says `stage: null` once paired (`--until live` always), as `chat show` does |
| `companion on [--role companion\|client] [--device <key>[:<name>]]… [--revoke <device>]… [--secret-file <file\|->] [--show-secret]`, `companion off`, `companion status [--show-secret]`, `companion sync [<device>] [--scope <scope>]… [--timeout s]` | Run this headless profile as a 24/7 end-to-end companion peer (`companion-sync/1`, WISP 07), kept in `<profile>/companion.json` (0600). `companion on` initializes this peer's Ed25519 signing key and 32-byte device-set secret (`--secret-file <file\|->` imports an existing secret out of `ps`; masked as `<hidden>` without `--show-secret`), enrolls up to four sibling devices (`--device <key>[:<name>]`, z-base-32 `deviceId` or base64url key), revokes removed devices immediately (`--revoke <device>`), and buffers chat, group, contact and safe setting deltas while refusing all Mainnet wallet keys, proofs, spends and secret material. `companion status` shows local head cursors, buffered delta counts and each enrolled sibling device (`connected`, `peerCursors`, `ackedCursors`, `pendingDeltas`); `companion sync` exchanges pending deltas and cursors over mutually authenticated forward-secret `CompanionChannel` links (or inspects pending counts when sibling devices are offline); `companion off` stops live channels while keeping buffered deltas and cursors on disk |
| `contact block <chat>`, `contact unblock <chat\|key>`, `contact blocked` | Block a chat's contact, by its key: nothing it sends in any 1:1 chat with it is kept, shown or rung (messages, files, reactions, pins, edits, payments, calls), it is told not to wake the app, and the chats keep what they had; groups are not touched. Unblock it by one of its chats, or by its key once none is left; list the blocked contacts. Each answers `peer`, `blocked` and `chats` (`id`, `name`); a chat nobody joined yet is `refused`. `chat list` and `chat show` say `blocked` per chat |
| `daemon [--detach] [--timeout s]`, `daemon status [--timeout s]`, `daemon stop [--timeout s]`, `daemon restart [--timeout s]` | Keep the profile online; `status` names its version and its socket (`socket`, for the [socket API](#the-socket-api)), or says `"starting": true` with the `pid` of a daemon whose socket does not listen yet (`stop` and `restart` wait up to `--timeout` for that socket, then stop it); `restart` stops it and starts this release's code in the background ([After an upgrade](#after-an-upgrade)), keeping the profile for the new daemon in between: other commands wait for its socket rather than open the profile. Two `restart` at once both answer with the daemon that runs: one that finds the other's start under way stops nothing itself and names the daemon the other started, with `concurrent: true` (its `stopped` is null, or the old daemon when both stopped it at the same moment); one that comes once the other answered restarts that daemon. Ctrl-C, SIGTERM and the terminal closing (SIGHUP) stop it cleanly. A command that holds the profile for a moment (a bot's `send` while a service manager restarts it) is waited for, up to `--timeout` (60 s): still held then, `busy` with its pid |
| `device` | No device commands: a CLI profile is on this one device only. It cannot be added to another device, moved to one or taken over from one, and the app's Add a device cannot add it. To run it on another machine, `profile backup` it here, `profile restore` it there and stop using it here. `ghostly device …` says so as a usage error (exit 2) |
| `edit <chat> <message> [text… \| --text <text> \| --stdin] [--force] [--wait none\|confirmed] [--timeout s]` | Replace the text of a message you sent (1:1 chats, `group edit` for a group; `<message>` is the `messageId` `send` gave, or its wire id). The contact sees it in place, marked edited; `--wait confirmed` waits for its app to confirm (the default without a daemon). At most 100 edits a message, no time limit; an older contact app gets it once it shows edits. In a chat on the DHT only by choice (yours or the contact's), an edit past about 214 bytes once sealed is `refused`; in one you hold off the direct link (`chat disconnect --hold`) it is kept and goes when the hold ends, as a long text does, `confirmed` false and a `note` saying when. The text the message already has is no edit: `edits` stays as it was and the answer says `unchanged: true`, as `group edit`'s does. A refusal (`refused`, exit 1) says what to run instead: a contact's message (or one of yours that is no text) names the reply that answers it (`ghostly send <chat> --reply <message> <text>`; a contact's message is `refused` too from `message delete --everyone`), the edit past the 100th the new message (`ghostly send <chat> <text>`, and `message delete <chat> <message> --everyone` for the old one), and a text that reads as a join notice ("👋 … joined") asks for other first words; a message not in the chat is `not_found` (exit 3) |
| `engine <method> [json \| -] [--confirm-real] [--show-secret] [--yes] [--force]`, `engine --list [--verbose]` | Any call of the app's engine; `--verbose` lists what each takes (`{ linkId, label }`, `?` for an optional key). A call given less than it takes is refused as `usage` (exit 2), before the profile opens and before `--yes` is asked (`bad_request` over the socket, also before `yes`). One that deletes chats or groups (`clearProfileData`, `removeLink`, `leaveGroup`, `forgetGroup`, `switchGroup`) needs `--yes`; `clearProfileData` answers what it removed and stops a daemon. `removeLink`, and `setChatTransport` or `setDeliveryMode` to `dht`, are refused (`busy`) while a call is on in the chat, as `chat remove` and `chat transport dht` are; `removeLink` while a delete for everyone has not reached the contact, as `chat remove` is, `leaveGroup` and `forgetGroup` while one has not reached the members, as `group leave` and `group forget` are, and `clearProfileData` while one has not in any chat, until `--force`; `clearProfileData` while a call is on in any chat. One that sends a text that looks like a secret (`sendMessage`, `sendGroupMessage`, `editMessage`, `forwardMessages`, a payment's memo or comment, a file's name, a group's name in `createGroup` or `renameGroup`, the nick in `updateSettings`) needs `--force`. A CLI profile is on this one device only (`device`): the `device*` calls that would add, join, remove, rename, move or take over a device (`deviceEnrollJoin`, `deviceRemove`, `deviceHandoffPush`, `deviceTakeover` and the like) are `refused` (exit 1, `details.reason` `single_device`) in one wording, before any `--yes`; `deviceEnrollReady` answers `single` |
| `escrow arbitrate <escrow> [--chat <chat\|group>] [--award buyer\|seller] [--output address:sats]… [--rest-to <address>] [--confirm]`, `escrow dispute <escrow> (--reason <text> \| --stdin) [--chat <chat\|group>] [--evidence name:sha256:size]… [--split role:sats]…` | Open a dispute on a funded 2-of-3 Taproot escrow (`escrow dispute`, by buyer or seller) or issue a 1-of-2 arbitrator `dispute_award` spend proposal (`escrow arbitrate`, by the contract arbitrator, gated by WISP 406 owner approval). The winning client co-signs and broadcasts with `escrow release` or `escrow refund` |
| `escrow cancel <escrow> [--chat <chat\|group>] [--reason <text>] [--stdin] [--force]` | Cancel an unfunded Taproot escrow proposal or joined contract before collateral is locked |
| `escrow fund <escrow> [--chat <chat\|group>] [--amount <sats>] [--tx-hex <hex>] [--stdin] [--confirm] [--max-fee <sats>] [--wait-approval]`, `escrow release <escrow> [--chat <chat\|group>] [--delivery-digest <hex>] [--confirm]`, `escrow refund <escrow> [--chat <chat\|group>] [--csv-recovery] [--confirm]`, `escrow sweep <escrow> <to-address> [--chat <chat\|group>] [--fee-rate n] [--confirm] [--wait-approval]` | Fund a verified 2-of-3 Taproot lockbox on Signet, Mutinynet, Testnet4, Regtest or opt-in Mainnet Beta (`escrow fund`), propose and co-sign a 2-of-2 happy-path payout to the seller (`escrow release`) or refund to the buyer (`escrow refund`, or `--csv-recovery` after `timelockBlocks`), or sweep settled fallback auto-payout UTXOs via BIP-341 key-path Schnorr spend (`escrow sweep`). Mainnet (`--network bitcoin`, `bc1p…`) is refused unless `escrowMainnetBeta` is `true` (default `false`, device-local) and always requires human confirmation regardless of `escrowAutoApproveSats`; refuses any address mismatch or address reuse unless `--allow-shared-address`, and requires WISP 406 owner approval in `escrowOwnerChat` (or `--confirm` when no owner chat is configured) whenever `amountSats > escrowAutoApproveSats` (0 by default). Transitions to `settled` only once Esplora `outspend` confirms the collateral outpoint is spent |
| `escrow join <escrow> --chat <chat\|group> --role <buyer\|seller\|arbitrator> [--payout-address <addr>]`, `escrow propose <group> <sats> --title <text> [--network mutinynet\|signet\|testnet4\|testnet\|regtest\|bitcoin] [--terms <text> \| --terms-file <path> \| --stdin]` | Propose a 3-party 2-of-3 Taproot script-path escrow (WISP 208, compatible with `pls --via ghostly`; `--network bitcoin` requires `settings set escrowMainnetBeta true`) with a live `kind: "escrow"` status card in a group, or claim `buyer`, `seller` or `arbitrator` with a Schnorr role-binding proof and independent Taproot address recomputation |
| `escrow list [--chat <chat\|group>] [--state <state>]`, `escrow status <escrow> [--chat <chat\|group>] [--refresh] [--esplora <url>]` | List PLS Taproot escrows or inspect one contract's verified pubkeys, derived `tb1p…` address, Esplora UTXOs, confirmations and active PSBT proposals (`--refresh` polls Esplora immediately) |
| `escrow market close <chat\|group> <id>`, `escrow market list [--chat <chat\|group>] [--type arbitrator\|offer\|request] [--search <query>]`, `escrow market post <chat\|group> --type <arbitrator\|offer\|request> --title <text> [--price-sats n]` | Publish, query and close BIP-340 Schnorr-signed `pls-market/1` arbitrator, offer and request listings in chats and Communities |
| `events [--since seq] [--translate lang]` | What the event journal holds, without following ([Translation](#translation)) |
| `file list <chat\|group>`, `file accept\|decline\|pause\|resume\|cancel [<chat>] <file>` | Transfers; a file over 25 MiB waits for `file accept` (files/3), and so does a group's file that did not come by itself (over 8 MiB): its row's `transfer` says `stage: "asking"`, `waitingFor: "me"` (a file sent from here that the contact has not taken yet: `waitingFor: "contact"`; one sent while the contact is away: `stage: "waiting"`, `waitingFor: "contact"`). A file's id names its chat or its group, so `<chat>` may be left out. One the contact paused (`pausedBy: "peer"`) goes on only when they resume it: `file resume`, `file request` and `file resend` of it are `refused`, as are `file pause`, `file resume` and `file request` of one offered here that waits for `file accept`. A file still coming from a contact blocked here (`blocked: true`, `stage: "paused"`) is held where it stands until they are unblocked: `file request`, `file resume` and `file accept` of it are `refused` with `details.reason: "blocked"`, and `file cancel` still ends it. `file accept` reads this device's room first: a file larger than the room left (beside the files still on their way) is not started and is `refused` with `details.reason: "no_room"` and `details.room` (bytes), and it keeps waiting, so free some space and accept it again |
| `file resend [<chat>] <file>`, `file request [<chat>] <file>` | A file that stopped moving: sent again from here, or asked for again from the contact (a group's file: from whoever holds it); either goes on from the bytes the receiver holds (files/3). One that ended (cancelled or declined, by either side) is `refused` by these and by `file accept|decline|pause|resume|cancel` and `file save`, naming the way out (`file send` it again; the receiver asks the contact), with `details.reason` (`cancelled`, `declined`, `failed`, or `no_space` for a received file this device had no room for, in the CLI's no-room words) and `details.by` (`me`, `contact`, null). A second `file cancel` or `file decline` of one this side ended answers as the first did |
| `file save [<chat>] <file> [--dir d \| --path p] [--force] [--wait [--timeout s]]` | Write a received file to disk: to `--path`, or into `--dir` under the name its sender gave it, with a `_` first when that name starts with `-`, so no tool run in the folder takes it for an option; a voice message goes in under the name Ghostly makes for it (`Ghostly voice <date time>`), and when that name is taken (two of one second) under a free `… (2)` (the answer's `path` is what was written). Never over a file without `--force`: a name taken in `--dir` is answered with the next free `--path … (2)` that keeps both; an unfinished one says how many bytes are here (exit `1`), one that waits for you to take it answers `5` naming `file accept`, with or without `--wait`; `--wait` waits for a received one first (a sent one is all here) |
| `file send <chat\|group> <path> [--name n] [--mime t] [--voice [ms] [--peaks …]] [--reply <message>] [--force] [--wait none\|sent] [--timeout s]` | A file, or a voice note (its length and waveform measured from the file unless given); `--reply` quotes a message, as `send --reply` does; `--mime` sets its type, taken from the extension when left out (a type such as `image/png`, with no parameters: any other word is a usage error). Answers the message's `messageId` (what `message delete`, `react` and `pin` take) and the file's id. Without a daemon, a file to a chat stays until the contact has all of it (`--wait sent`, the default there; `--timeout`, 300 s, then exit 4 with the `messageId` and the file's id in `details`, and it goes on with your next command; a file over 25 MiB waits for the contact's `file accept` meanwhile); `--wait none` answers at once, as a daemon does by default. In a chat on the DHT only (your choice, your hold, or the contact's) a file waits for a live session, unless the chat holds it for the contact: the answer says so in a `note`, with whose choice it is and what ends it, and a `--wait sent` or `file wait` timeout says the same, also as `details.note`; `file list` gives its row that `note`, with `waitingFor: "me"` when it is your choice. To a group (`group:<id>` when a chat has the same name), up to 100 MiB (a larger one is `refused` with `details.reason: "too_large"`, `details.size` and `details.max`; a 1:1 chat takes it): every member sees it at once and each member's app fetches it from a member who has it (WISP 503). `edges`: how many members' edges took its message (`sent`: whether one did); without a daemon it waits by default until one did (`--wait sent`, up to `--timeout`, 30 s here; a timeout, exit 4, names the file in `details.file`) and its `note` says members fetch the file from this device while the profile is online; with `--wait none` the `note` says when none did yet. In a private group with nobody else in it the answer comes at once with `sent: false` and a `note` saying nobody gets the file, as for `group send` |
| `file wait [<chat>] <file> [--timeout s]` | Wait until a transfer ends: exit `0` when the file is all here, `1` with the transfer's error when it failed (`details.retry`: `file resend` can go on; `details.reason` and `details.by` as the actions' refusals carry them, the code still `engine` until the next minor; a received file this device had no room for is `unavailable` with `details.reason: "no_space"`), `4` on timeout (default 300 s), `5` at once when a received file waits for you to take it (over 25 MiB, or a group's file that did not come by itself): the message names `file accept` |
| `forward <chat\|group> <message>… --to <chat\|group>… [--force] [--wait none\|sent] [--timeout s]` | Forward messages to up to 5 chats and groups (`--to` again for each; `group:<id>` names a group when a chat has the same name; an id that starts with a dash is taken as it is, `--to -Ab…` or `--to=-Ab…`). Each is a new message of yours that says it was forwarded (`forwarded`, the hop count) and nothing of who wrote it. Files go from the bytes this profile holds, never fetched again; a group takes texts only. A text that looks like a seed, a key or ecash needs `--force`. Answers `{from, results: [{to, kind, messageIds, error}]}`, a group's with `edges` (how many edges took its copies so far, as for `group send`, and its `note` in a private group with nobody else in it); any refusal fails the command (exit 1) with the results in `details`. `--wait sent`: each text on its way (a group's taken by an edge), each file's transfer done; without a daemon a group's copies wait for an edge by default (`--wait none` answers at once). A wait that ends short (a timeout, exit 4) has the results in `details` too, next to the copy's `messageId`; a refusal comes first. A text past the 256 bytes the DHT carries, forwarded into a chat on the DHT only, waits for a live transport as `send`'s does: that chat's result says so in a `note`, and a `--wait sent` timeout says the same, also as `details.note` |
| `group auto [on\|off] [--from <chat>]…` | Accept group invitations by themselves, only those over the chats named (their id, their contact's key or a label given here; `on` needs at least one, and names them all: a new `on` replaces the list; up to 256 distinct refs, the same ref again counting once: more is refused (`bad_request`) before any is looked up, and the list stays as it was): the daemon accepts them at once, and on start those that came while it was down; any other waits for `group accept`. Kept in the profile's `groups.json` with each chat's contact key: a removed chat, or one whose contact's key changed, leaves the list. When the 32 waiting invitations are full, one over a chat on the list takes the place of the oldest waiting from the chat that holds the most (its inviter is told no). An invitation over a chat on the list kept beside another contact's under the same group id (`others`) is the one taken, the other told no, while the group held is only an invitation not answered yet; beside a group joined or accepted it waits for you (a line in the log). With no argument, prints `{autoJoin: {on, from}}`; `group list` carries it too. Each accept is a line in the daemon's log |
| `group call <group> --sfu <https origin> [--e2ee \| --no-e2ee] \| --e2ee \| --no-e2ee \| --clear` | A community's admin names the node its calls go through (WISP 602), signed beside the name and picture, or `--clear` turns its calls off. `--e2ee` asks for sealed call media (§ End-to-end encryption), `--no-e2ee` turns it off, with `--sfu` or alone for the node already named; left out, the group keeps what it had. An https origin only, at most 200 characters, in one spelling (`https://call.example.com`: no path, query, trailing `/`, capitals or default port `:443`): a value that is no https origin, or one past the limit, is a `usage` error (exit 2) before the profile opens; an https origin in another spelling is refused before it is signed (`bad_request`), with the origin to use. A member who is not the admin, one out of the group (removed, left, or counted out: `lost`; with that reason), or a private group, is `refused`. Answers the group as `group show` does, whose `call` is `{sfu, e2ee}` or null |
| `group create <name> [--mesh] [--force]`, `group join [<link> \| -]` | A community (anyone who has its link can join), or a private mesh. `group join` reads the link from stdin when none is given or `-` (on the command line it shows in `ps` and the shell's history, and the CLI warns). `group join` with the link of a community the profile was removed from asks to be let in again, and keeps its history. It answers `{group, joined, stage}`: without a daemon after waiting up to 60 s to be let in, through one at once (the daemon goes on knocking), with a `warning` naming the `group show` that follows it while not in yet. Until then `group show` says `status: "invited"` with `invitation.viaLink: true` and `chat: null` (no chat brought it), and `invitation.note` that it knocks at the link and that `group decline` stops it |
| `group edit <group> <message> [text… \| --text <text> \| --stdin] [--mention <member>]… [--force]` | Replace the text of a message you sent to the group (`<message>` is the `messageId` `group send` gave). Every member sees it in place, marked edited; mentions whose `@name` is still in the text stay, `--mention` adds more. `--mention everyone` (written `@everyone`), here and in `group send`, is a private group's admin's only: from another member, or in a community (which has no @everyone), both are `refused` (exit 1) and nothing goes. Answers `{group, messageId, edits, sent, edges}`: `edges` and `sent` as for `group send` (`sent: false` while no edge took this edit, also while it waits for the pace); `--wait sent` and `--timeout` as for `group send`. The text the message already has is no edit: `sent: false, unchanged: true`. In a private group with nobody else in it the answer comes at once with a `note` saying nobody gets the edit, as for `group send`. A profile that is not a member any more (removed from the group) gets `refused`, with the reason, as does `message delete <group> <message> --everyone`. A private group's members whose edge is down get it when it opens, a community's with the catch-up; a member on an older app keeps the old text |
| `group hub <group> <member> [--pin \| --exclude \| --auto]` | Past 16 members: pin a member as a hub, keep one from being a hub, or leave it to their app (a daemon offers itself). A private group only: a community chooses its hubs by itself, and is `refused`. A profile that is not a member any more (removed, left, or counted out of a community: `lost`) gets `refused`, with the reason |
| `group invite <group> <chat>`, `group remove <group> <member>`, `group admin <group> <member>` | Membership, for the admin (each prints the group; `--show-secret` for its link). While the group's link is on, a member removed can join again with it: `group remove` says so on stderr, and `group link <group> --reset` keeps them out. `group invite` names its chat by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id; `group admin` (and `group hub --pin`) names its member by its key or a prefix of it, never only by the name the member gave itself. A member made the admin (`group admin`, or a leave that hands the role over) cannot add `--mention everyone` in a `group edit` of a message it sent before then: that edit is `refused` (exit 1) and nothing changes. A `<member>` (here and in `group hub` and `--mention`) that more than one member answers to is refused (exit 1, `bad_request`, each one's `{key, name}` in `details.matches`): use its key, which `group show` lists. From a member who is not the admin, `group remove`, `group admin`, `group rotate` and a private group's `group hub` are `refused` at once, before the member is looked up. A profile that is not a member any more (removed, left, or counted out of a community: `lost`) gets `refused`, with the reason. `group admin` to a community member who has left, while no hub has taken their leave yet, is refused (exit 1, `refused`, their key in `details.member`): pick another member. A community's `group admin` while nobody in the group is connected is refused as its leave is (exit 1, `unavailable`, the next step in its `message`; a command without a daemon has no connection yet, so keep the profile online first) and the role stays here: before, it exited 0 with the role gone from this device and reaching nobody until this profile next had a connection. A contact you blocked is not invited: `refused` (exit 1) with `details.reason` `contact_blocked`, and nothing is sent; blocking a contact takes back your invitations to them still waiting |
| `group leave <group> --yes [--force]`, `group forget <group> --yes [--force]`, `group accept\|decline <group>` | Membership. Leaving deletes the group's history and files on this device, so it asks for `--yes` (`confirm`, exit 5, without it), as `group forget` does; forget also deletes a group you were removed from, which keeps its history. While a message you deleted for everyone has not reached the members yet (nobody was reachable), both are refused with `confirm` (exit 5) and the message ids in `details.messages`, as `chat remove` is: the removal goes with the group's record and the members keep the message. Keep the profile online until it goes, or pass `--force`; a group you were removed from, or one with nobody else in it, waits on none. An admin's leave hands the role to a member who is online and names them: `{left, admin: {key, name}}`; with nobody else online it is `unavailable` until a member is, or until `group admin <group> <member key>` made one the admin (without a daemon, it first waits up to 30 s for a member's connection, as `group accept` waits for its chat). A community's leave, anyone's, needs a member connected to take it, which a command without a daemon never has yet: it is refused (`unavailable`, exit 1) until one is, so keep the profile online first (`ghostly daemon --detach`); `group admin` is no way out there, and an admin's `group forget` is refused the same way. A private group you are not in yet (an invitation, or a knock at its link) is `refused`, before `--yes` is asked: it is left with `group decline`. A community you knock at is left with `group leave --yes`, which stops the knock. An invitation from a contact you blocked (`"blocked": true` in `group show`) is not accepted: `group accept` is `refused` (exit 1) with `details.reason` `contact_blocked` and sends nothing, until you unblock them; `group decline` still clears it |
| `group list [--show-secret]`, `group show <group> [--show-secret]`, `group history <group>` | Groups (and `autoJoin`, as `group auto` prints it), members, history; a message names its author (`member` key, `nick` from the roster, or the name an author no longer in it had). A payment note's line (`gpay:<id>`) carries `groupPay`: `{id, kind, from, to, by, claims, amount, decimals, unit, rail, state, test}` (member keys as `group show` prints them, `from` `*` for a request to the whole group; `state` `open`, `sent`, `paid` or `closed`; `by` null when nobody can tell who paid), and the payment's own line on this profile (the request you made, a request that came to you) says `twinOf: "gpay:<id>"`: the same payment, which the app draws once The entry link prints as `<hidden>` without `--show-secret`. In a community, a member whose signed leave this profile holds, until a hub commits it, says `leaving: true`: still listed, but gone, and `group admin` does not hand them the role. `lastMessageAt` is null until the group's first message. A link join's `invitation` carries `since` (when its knock started) and, still `knocked` after 2 minutes, a `note` in place of the knock's own (also on stderr for `group show`): the link may have been replaced or turned off, which nothing else says, so ask for the current one, or others wait with you. `others` (only when there are some): other groups that came under the same id, kept beside it until you pick, each a contact's invitation (`chat`, `name`, `members`) or a link opened (`link`, hidden the same way); `engine keepGroup '{"groupId":"<id>"}'` keeps the one shown, `engine switchGroup '{"groupId":"<id>","to":"<chat or link>"}' --yes` takes another, leaving the one shown and deleting its history on this device |
| `group react <group> <message> <emoji> [--remove] [--wait none\|sent] [--timeout s]` | React to a group's message. An `<emoji>` that is not one emoji is a usage error (exit 2), as for `react`. `refused` when the profile is not a member any more. `edges`: how many took it (`sent`: whether one did). Without a daemon it waits by default until an edge took it (`--wait sent`, up to `--timeout`, 30 s): a timeout (exit 4) says it is kept and goes with the next command that opens the group. In a private group with nobody else in it (they all left, or nobody accepted yet), nobody gets it, not even someone who joins later, so nothing waits: the answer comes at once with `sent: false` and a `note` saying so, as for `group send` |
| `group rename <group> <name> [--force] [--wait none\|sent] [--timeout s]` | A new name, for the admin (up to 64 characters, cleaned and counted as a chat's name is; one that looks like a secret needs `--force`, as for `group create`); the picture stays. Members see it once it reaches them; until then, and on apps from before names, the group keeps the name it had when they got in. In a private group it answers `sent` and `edges` (how many members' edges took it; the name it has already: `unchanged: true` at once, nothing goes); a one-shot waits until one did (`--wait sent`, its default; a daemon's is `none`), and a timeout (exit 4) says it is kept and goes when the group next opens. A profile that is not a member any more (removed, left, or counted out of a community: `lost`) gets `refused`, with the reason |
| `group rotate <group>`, `group link <group> [--off] [--reset]`, `group picture <group> <jpeg> \| --clear` | A fresh secret; the link (printed: asking for it is asking for the secret, and anyone who has it can join; a community's member asking for a link the admin turned off is `refused`, told only the admin can make a new one; a private group's link that is off is turned on, while a community's that the admin turned off stays off, `refused` to the admin too, until `--reset` makes a new one); the picture. A profile that is not a member any more (removed, left, or counted out of a community: `lost`) gets `refused`, with the reason, from all three |
| `group send <group> [text…] [--mention <member>]… [--reply <message>] [--button id:Label]… [--style id=primary\|neutral\|danger]… [--once] [--id id] [--wait none\|sent] [--timeout s]` | Send; each mentioned member is written as `@name` in the text. `--button` puts buttons under it, as `send --button`. Answers `{group, messageId, sent, edges}`: the id `--reply`, `group react` and `group edit` take, how many edges took it so far, and `sent`, true once one did. A profile that is not a member any more (removed from the group) gets `refused`, with the reason, and nothing is sent. A group has no receipts: `--wait sent` waits until at least one edge took it (a member's in a private group, one of your hubs' in a community), and exits 4 after `--timeout` (default 30 s) if none did; the message still goes when an edge opens, while the profile is online. Use it for a one-shot send with no daemon. In a private group with nobody else in it (they all left, or nobody accepted yet), nobody gets the message, not even someone who joins later: the answer comes at once with `sent: false` and a `note` saying so. A profile removed while it was away learns it only once it is back: a wait that learns it ends at once as `refused` (exit 1) with the reason and the `messageId`, since nothing goes any more |
| `group typing <group> [--kind typing\|recording\|thinking] [--status "<text>"] [--for s] [--stop]` | `typing` in a private group: the members whose edge is open see "Ana is typing…" (or recording, thinking, or your status line), with the same rules, 6 s hold and `--for` (a one-shot without `--for` reaches nobody and says so in a `note`). Answers `{group, typing, kind, status, reached, sendTyping}` (`reached`: members with an open edge). A community does not carry typing yet (exit 1, `unavailable`) |
| `identity add <provider> [subject] [--signer id] [--field name=value]… [--stdin] [--days n] [--timeout s]` | A proof: an in-app signer (NIP-46 and the like) finishes here; a tool or a published record answers with the statement; `--days` is how long the proof holds (90 days, 1 to 365; oidc 7, at most 14); `--timeout` is how long it waits for an approval (300 s, up to 3600; a NIP-46 signer waits as long), and one that does not come is `timeout` (exit 4); once the signer approved, a refusal of the proof keeps its own words and code, even when the check ends past it. Pubky waits at most 300 s, as long as its relay keeps the request: a longer `--timeout` is refused. With `--stdin`, fields come as `name=value` lines on stdin, out of `ps` and the shell's history; a `--field` the signer marks secret (a NIP-46 `bunker://` link) is warned about. A field the signer does not take (any for a tool such as ssh-keygen, a misspelt name for an in-app one), from `--field` or `--stdin`, is a usage error (exit 2) naming it and the signer's fields, before the profile opens; the socket's `identity.add` refuses it the same way |
| `identity complete <draft> [--evidence-file f \| --stdin]`, `identity cancel <draft>` | Finish it with the tool's output, from a file, `--stdin` or piped to it (or nothing, for a published record); needs the daemon that began it. Cancel drops one not finished |
| `identity providers`, `identity list` | Kinds of proof and their signers; this profile's proofs |
| `identity share\|withdraw <chat> <id>`, `identity contact <chat>`, `identity recheck <chat> <id>`, `identity remove <id>` | Show a proof to a contact; what a contact showed, as checked here (a proof's `recheckDue` is true when the app would check it again by itself now: verified or unconfirmed, under the contact's current key, and last checked a day ago or more; `identity recheck` works at any time). `identity share` and `identity withdraw` name its chat by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id |
| `invite create [--label <name>]` | A new chat's `ghostly1…` invite and its link |
| `invite join [<invite-or-link> \| -] [--label <name>]` | Join a chat (your own invite is refused). The invite comes from stdin when none is given or `-`, out of `ps` and the shell's history; on the command line the CLI warns |
| `lightning default <card>`, `lightning rename <card> <name>` | Lightning cards: which receives by default |
| `listen [--since seq] [--cursor file] [--type t]… [--turns] [--from <chat\|key>]… [--group <group>]… [--exec cmd] [--webhook url] [--print] [--translate lang]` | The event stream; `--from` and `--group` an allowlist, `--turns` one `agent.turn` per message to answer, `--translate` a translation of received messages ([Events](#events), [Translation](#translation)) |
| `message delete <chat\|group> <message> --everyone [--wait none\|confirmed\|sent] [--timeout s] [--purge]` | Deletes a message of yours for everyone (a text, a card, a file or a voice message; never a payment): it goes from this device at once and from every member's as the message's last edit, once they are back if they are away. An app from before this shows "🗑 Message removed" in its place. In a chat, `--wait confirmed` waits for the contact's app to confirm (the default without a daemon, which is offline once the command ends), and the answer's `confirmed` says whether it did. In a group (no receipts), `--wait sent` waits until a member's edge (a hub's, in a community) took the removal, the default without a daemon, and the answer's `edges` and `sent` say how many did, and its `note` that nobody gets it in a private group with nobody else in it, as for `group send`. Either wait that times out (exit 4, `timeout`) still deleted it: the message is gone here and its removal goes on by itself, and the error's `details` carry `deleted` (and `purged: true` once `--purge` ran), so a retry is not needed. In a 1:1 chat on the DHT only (either side's choice, or a hold), a removal goes only on a live session: a `--wait confirmed` timeout says so, with what ends it (`ghostly chat transport <chat> auto`, the contact choosing a live transport, or the hold's end), and that it is given up a week after the delete. Without `--everyone`, only this device forgets it, except a text of yours still `waiting` (it never left this device): it is cancelled, as the app's Cancel sending, and the contact never gets it; if a retry had just handed it to a relay, it is deleted for everyone instead, and the answer's `everyone` is `true`. With `--everyone`, a message that is not yours is `refused` (exit 1), as `edit` refuses it, and says whose it is (a contact's, with `message delete <chat> <message>`, which deletes it on this device only; another member's in a group), and one of yours deleted already says so (`not_found`, exit 3). Answers the chat or group, the message's `messageId` and `everyone` (`deleted` says the same id, kept for callers that read it). What a deleted message said stays in the profile's store journal (`db/journal.bin`) until the store folds it, within the hour; `--purge` (with or without `--everyone`) takes its line out of the replies that quote it (and, in a private group, the copy the group kept for members who missed it) and folds the store before answering, so its text has left the profile's folder when the command returns, and the answer says `purged: true` (during a `profile backup`, once the backup has read the store; what it read, from before the delete, keeps the text: its copy of the store in `db/` until the backup ends, and the backup itself). On a message no longer here (the contact deleted it for everyone, or a delete without `--purge` came first) the delete still answers not found (exit 3), and on a contact's or another member's message refused (exit 1), but the store folds all the same and the error says so (`details.purged: true`): a deleted copy of it leaves the folder too. One fold per call: for a secret pasted into a chat, not every delete |
| `message retry\|delete\|details <chat> <message>` | One message |
| `pay <invoice\|address\|lnurl> [--amount sats] [--network n] [--max-fee sats] [--card <id>] [--comment t] [--chat <chat>] [--confirm-real] [--force]` | Pay over Lightning (Testnet unless `--network mainnet`). `--chat`: the chat the invoice came from, whose contact is told a Testnet invoice was paid, named by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id. `paid: false` is a payment the mint or source has not settled (pending, or its answer was lost): it also answers `pending: true`, the invoice's `paymentHash`, through the mints the sats set aside for it (`setAside`), and a `note`. It settles by itself and is never paid twice: paying it again meanwhile is `refused` (`details.reason: "pending"` and its `details.paymentHash`); `wallet history` shows how it ended under `recent` |
| `payment list [--chat c]`, `payment check <chat> <payment>`, `payment reclaim <payment>` | Payments and requests. Each of `payment list` is as the `payment.created` event gives it: `chat` is the link it went over, and `group` names a group's payment, whichever member's link it went over (a member's edge, or a community's `cpay:` link, ids `chat show` does not know). `--chat` takes a 1:1 chat only. `method` is how a payment was paid; a request's `methods` lists every way it can be paid, its `method` being the first, the one `chat pay-request` uses (`["cashu", "lightning"]` for a request made with no `--rail`: ecash, or its invoice with `--via lightning`; `["lightning", "fedimint"]` for a Fedimint request with an invoice, whose federation's ecash goes through a review). `payment check` ("I paid it from another wallet") is `refused` for a request no other wallet can pay |
| `pin <chat\|group> <message> \| --remove [--wait none\|confirmed\|sent] [--timeout s]` | Pin a message at the top of a chat or group, for everyone in it: one per chat, a new pin replaces it; `pin <chat\|group> --remove` unpins (it names no message: one given beside it is a usage error). In a community only the admin pins. A profile that is not a member of the group any more (removed from it) gets `refused`, with the reason, and nothing is pinned. A 1:1 pin reaches the contact on the next live session: in a chat on the DHT only (either side's choice, or a hold) none comes, and the pin says so with what ends it (`ghostly chat transport <chat> auto`, the contact choosing a live transport, or the hold's end, or `ghostly chat connect <chat>` before it): in the answer's `note` (a daemon's, or with `--wait none`), and in a `--wait confirmed` timeout (exit 4; the one-shot's default, so it gives no answer) as its message and `details.note`. Without a daemon `pin` stays until the contact confirmed it (`--wait confirmed`, the default there; `--timeout`, 30 s), and `confirmed` says whether it has. A group has no receipts: without a daemon a group's pin stays until a member's edge (a hub's, in a community) took it (`--wait sent`, the default there), and the answer's `edges` and `sent` say how many did, and its `note` that nobody gets it in a private group with nobody else in it, as for `group react`. The other side hears `chat.pinned` or `group.pinned`. `chat show`, `group show` and `group list` say what is pinned now: `pin: {messageId, ref, by, at}` (`messageId` null when the message is not here), or `pin: null` |
| `profile backup --out <file>`, `profile restore <file> <new profile>` | A backup (WISP 05 envelope, written and read a piece at a time), encrypted with the passphrase from `--passphrase-file` (`-` reads it from stdin, e.g. a pipe from a password manager) or `GHOSTLY_BACKUP_PASSPHRASE`. One line break at the end of the file (or stdin) is left out, nothing else: a backup is refused for a passphrase that starts or ends with any other space, line break or byte order mark, holds a NUL (a file saved as UTF-16), or has more than one line (notes under a password manager's first line: `pass show x | head -1` keeps the password), as the same passphrase typed or pasted would not open it. `--no-passphrase` makes one that is not encrypted: the file then holds the profile's keys and wallet secrets in the clear. Neither given, nothing is made. It holds the store, the files, the `group auto` and `call auto` settings and the chats' holds (`chat disconnect --hold`): the restored copy joins and answers by itself as the original did, and a held chat comes back to its live link when its hold ends (at its first start, when that time passed already). `--light` leaves out files over 1 MB (voice messages over 4 MB): their messages stay, and the restored copy says each one is not in this backup: `file list` shows it with `leftOut: true` and `transfer: null`, and `file save`, `file wait` and the file actions (`file request`, `file accept`, `file resend` and the others) refuse it, `not_found` (exit 3). One still coming when the backup was made is asked for as before. A backup of a profile still in this home (the same chat or DID keys) is refused (`confirm`, exit 5), naming it: both would act as one person to contacts. Of two restores of one backup run at once, the one that ends second is refused the same way. `--copy` restores it anyway |
| `profile create <name> [--use] [--name <shown>] [--force]`, `profile list`, `profile use <name>` | Profiles |
| `profile picture <jpeg> \| --clear` | The picture contacts see (a JPEG within 512 px; 128 px is what the app sends) |
| `profile show`, `profile set [--name <name>] [--share-profile \| --no-share-profile] [--force]` | The name contacts see (up to 64 characters, cleaned as a chat's or a group's name is, and counted once cleaned; empty is no name; a longer `--name`, or one with nothing that shows, is a usage error naming it, as for `profile create --name`; one that looks like a secret needs `--force`) |
| `react <chat> <message> <emoji> [--remove] [--wait none\|confirmed] [--timeout s]` | React to a message with one emoji; a new one replaces yours, `--remove` takes it back. Anything else as `<emoji>` (a word, two emoji) is a usage error (exit 2) before the profile opens. Without a daemon it stays until the contact confirmed it (`--wait confirmed`, the default there; `--timeout`, 30 s): a one-shot that left at once took the reaction along unsaid. `confirmed` says whether the contact has it |
| `routine send <chat\|group> --name <name> --schedule "every day 01:00" [--cron "0 1 * * *"] [--state active\|paused] [--next <time>] [--run ok\|failed\|skipped[:summary]] [--link url]… [--id id] [--text <text>] [--json json\|-\|file] [--force]`, `routine update <chat\|group> <routine> [fields…]` | A routine card for something a bot runs on a schedule (WISP 405 · Status Cards): its name, schedule (and cron line, shown only), state, last run and result, next run and up to 10 recent runs. `--run` records a run now as the last one; `--next` takes milliseconds or a date within a year (no zone: local time, a bare `2026-09-30` local midnight; `Z` or `+02:00` as given). Updates merge and are paced as `task update`'s, and wait as `task send` and `task update` do. The app shows it, and runs nothing |
| `saved add\|remove <chat\|group> <message>`, `saved list` | Saved messages: mark a message of a chat or a group to find it again, kept for this profile on this device and never sent (the app shows the same list in its Saved view). `saved list` gives them under `saved`, the last saved first, each as it is now (an edit shows its latest text) with its `chat` or `group` and `savedAt`; a deleted message drops out |
| `send <chat> [text…] [--reply <message>] [--button id:Label]… [--style id=primary\|neutral\|danger]… [--once] [--id id] [--stdin] [--force] [--wait none\|sent\|delivered] [--timeout s]` | Send text (arguments, or stdin); `--reply` quotes a message of the chat. `--button yes:Yes` (1 to 6; the id ends at the first colon; no two labels alike ignoring case and spaces, and no label that is another button's id, else exit 2) puts buttons under the text, which is the question and what older apps show, so say how to answer in words. `--once`: one answer a person. A question that goes on the DHT floor or into a hold (the contact's app closed) reaches them as text alone; the engine sends its buttons again once the chat is live, as an edit of the buttons alone (no `message.edited` for it). The answer adds `buttons` (the question's id, `ask-…` unless `--id`), `card`, and `pressable`: whether the contact's app shows buttons (null until it says). A press comes back as `button.pressed` ([Events](#events)). A text past the 256 bytes the DHT carries, in a chat on the DHT only, waits for a live transport: the answer says so at once in a `note`, and with `--wait sent\|delivered` its timeout (exit 4) says the same, also as `details.note`, as do the wait's notice on a terminal and its Ctrl-C line |
| `service add <name> <http://127.0.0.1:port>`, `service share <service> <chat> [--off]`, `service list`, `service remove\|enable` | Share a web app on this machine, per contact. `service share` names its chat by the chat's id, its contact's key or a label given here, never only by the contact's own name or a prefix of its id, and is `refused` past the 13 apps one contact can see. On the socket, `service.share` and `service.enable` take `off: true`, or the answer's own `shared` / `enabled` key (refused beside an `off` that says the opposite). `service add` answers the new one as `service` (the id the others take); its old key `serviceId` stays beside it for one release. `<service>` is that id, or the service's name (in any case) when no other service has it; a name several services share is `not_found`, naming their ids |
| `service peer <chat>`, `service open <chat> <service> [--port p]`, `service close <chat> <service>` | A contact's app on a loopback port here (daemon). `url` is a link for your browser, `http://<random>.localhost:<port>/.ghostly-open/<token>`: it sets the service's cookie and shows the app on a host name of its own; any other host name, or a request without that cookie, gets 404. Chrome, Edge and curl reach `*.localhost` names by themselves; Safari and Node's `fetch` on macOS may not (add the name to `/etc/hosts` for them). With Hide my IP from contacts on, `service open` fails with `unavailable`: a browser tab cannot keep the app's page off WebRTC |
| `settings get [--show-secret]`, `settings set <key> <json> [--force]` | Relays, Iroh relays, the HyperDHT relay (kept for the apps: the CLI runs HyperDHT itself and dials through the relay only with Hide my IP from contacts, not settable yet, and the answer says so on stderr), ICE servers, `sendTyping` (false: contacts are never told you type), `daemonPresence` (true: while a daemon runs the profile, contacts see it online, WISP 401 § Presence and status; off by default, so a bot is never shown online unless you turn it on), … `settings get` shows every key `settings set` takes with its value in effect (one never set as its default: `sendTyping: true`, the default Iroh relays). `<json>` as `-`, or none on a pipe, is read from stdin: a TURN password stays out of `ps`; pipe it, a terminal is refused (`usage`, exit 2) |
| `status` | The profile, its chats, whether WebRTC and calls run, the last event seq |
| `status set [text…] [--emoji <emoji>] [--availability available\|busy\|away\|dnd] [--until <time>] [--force]`, `status show`, `status clear` | The status your paired contacts see (WISP 401 § Presence and status): a text of up to 60 characters on one line (no links or markup), one emoji, an availability (`dnd` is Do not disturb) and when it ends by itself: `--until 30m`, `2h` or `1d` from now, or milliseconds or a date within a year, written as `routine send --next` takes it. A new `set` replaces the whole status. A text too long or with a link, a word that is not one emoji, or a time already past is a usage error (exit 2) that names it, before the profile opens. The socket's `status.set` takes `until` in milliseconds and holds it to the same year (`bad_request`). All three answer `{"status": {"text", "emoji", "availability", "until"}}` (a field not set is null) or `{"status": null}` when there is none. `status show` adds `presence`: `active` while a daemon runs the profile with `settings set daemonPresence true` (what contacts see), else null, also while the profile is offline (`settings set online false`: no contact sees it). A daemon tells every contact whose app offers `status/1` at once; without one the status is kept here and said on each chat's next live session. Plain `status` is unchanged. These commands never set presence (online or idle): only a daemon says it, and only with `settings set daemonPresence true`; a profile restored from an app with "Share when I'm online" off (`sharePresence: false`, not a key `settings set` takes) says none even then |
| `store sign <index> --key <file> [--out <dir>]` | Sign a store index (WISP 1200 · Stores) with the store key file (kept offline; made when missing, the index names no `key` and no signed index is in the output folder): writes `ghostly-store.json`, canonical, and `ghostly-store.sig` beside the index or in `--out`. Refused, with the reason, when a client would refuse the index (`expires` more than 90 days ahead, a bad field, more than the 4 MiB a client reads: `too-large`), or when the index already there has a higher `sequence` (`rollback`), the same one with other content (`equivocation`), or is signed by another key (`store-key`: another store is another `--out`), or when a `ghostly-store.json` or `ghostly-store.sig` there does not read as a signed index (move them away, or name another `--out`), or when `--key` is inside the output folder, which is published (`private-key`: keep the store key outside it, and outside its repository), or when a listing's `urls` has a link with a query or fragment, where a private repository's link carries its token (`private-link`) |
| `task send <chat\|group> --title <title> [--status s] [--progress n \| --steps a/b] [--step "…"] [--item state:text]… [--pr-url url --pr-number n --additions n --deletions n --files n --pr-state s --pr-checks c] [--branch b] [--tag label]… [--parent task] [--link url]… [--id id] [--text <text>] [--json json\|-\|file] [--force]`, `task update <chat\|group> <task> [fields…]` | A task card for a bot's work (WISP 405 · Status Cards): a title, a status (queued, running, blocked, done, failed, cancelled), progress, the step it is on, up to 20 steps or log lines (`--item done:Codec`; the card holds at most 8 KiB in all, so 20 long items of non-Latin text are past it; a lowercase word before the colon must be an item state: pending, running, done, failed or skipped) and its pull request, shown as a small card that apps without cards read as text. Optional, and ignored by apps from before them: where the pull request stands (`--pr-state draft`, `open`, `merged` or `closed`; an open one puts the task in the board's Review column) and its checks (`--pr-checks passing`, `failing` or `pending`), up to 3 tags of 24 characters (`--tag core --tag web`; an update's tags replace the card's), and `--parent <task>`, a task of yours in the same chat that this one is a part of (sent first; its parts stack under it on the board). `send` prints the task's id and message; `update` merges the fields given over the card (an update's `--item` list replaces the card's: give all of them) and edits its message, at most once per 2.5 s (sooner updates merge into the next). `--json` takes the whole card; `null` in it removes a field. Without a daemon a card in a chat stays until it went out: `send` until it is sent (`--wait sent`), `update` until the contact confirmed it (`--wait confirmed`), up to `--timeout` (30 s, then exit 4: it goes with the next command); `--wait none` answers at once, as a daemon and a group do by default. In a private group with nobody else in it the answer's `note` says nobody gets the card or its update, as for `group send`. Only the CLI sends cards: the app shows them |
| `typing <chat> [--kind typing\|recording\|thinking] [--status "<text>"] [--for s] [--stop]` | Show the contact you are writing, recording or thinking, or a short status line in its place ("Transcribing your audio…", 40 characters, no links; a blank one is none): live chats only, it holds 6 s there; `--for s` keeps it on that long (up to 600 s; a one-shot stays that long once the chat is live, and stops when it is not live within 15 s, answering `typing: false` with a `note` that it reached nobody; a one-shot without it reaches nobody, so it answers at once with a `note` saying so); a new kind or status shows at once; a message to the chat or `--stop` ends it |
| `usage send [<chat\|group>] [--all] --left <percent> [--window "5 h"] [--resets <time>] [--label Claude] [--account <name>] [--also week=80@<time>]… [--used n --limit n] [--id id] [--text <text>] [--json json\|-\|file] [--force]` | How much of a quota the bot has left (WISP 405 § Usage): the percent (or `--used` of `--limit`), what it is of, the account, the window, when it resets, and up to 3 other windows (`--also week=80@2026-10-10T00:00:00Z`); `--resets` and `@` take milliseconds or a date within a year (no zone: local time, a bare date local midnight). The app shows a small meter on the chat's row and in its header, amber under 20%, red under 5%, muted once 6 h old or past the reset. One card per chat: the first report sends it, later ones edit it in place (quiet, paced as `task update`'s); each report is whole, so a field it leaves out goes. Without a daemon a report in a chat stays until it went out (`--wait sent`: the first sent, a later one confirmed by the contact), up to `--timeout`; `--wait none` answers at once. `--all` reports to every 1:1 chat with a contact. See [docs/AI-AGENTS.md](../../docs/AI-AGENTS.md#reporting-usage) for where a bot gets its numbers |
| `version` | This CLI's version, `{"version":"…"}` (also `ghostly --version`) |
| `wallet create <type> [--network testnet] [--provider id] [--value name=value]… [--stdin] [--invite code] [--api-key key]` | A wallet: `cashu`, `lightning` (a card: its source's form in `--value`), `arkade`, `spark` (on Mainnet, official builds include Breez access and `--api-key` overrides it), `bitcoin` (BDK), `fedimint` (`--invite` is the federation's invite code), `usdt`. With `--stdin`, secret fields come as `name=value` lines on stdin (`api-key=…` too), out of `ps` and the shell's history; a `--value` the source's form marks secret (an NWC URI, a macaroon, a rune, an RPC password) is warned about |
| `wallet faucet <cashu\|lightning\|usdt>`, `wallet add-mint <url> [--primary]` | Test coins; another Cashu mint. Refused (`no_wallet`) with no Testnet Cashu wallet to ask the test mint with. Another wallet type is a usage error (exit 2) saying where its test coins come from: its network's own faucet, paid to `wallet address <type>` |
| `wallet list [--network n]` | Wallets and balances, what `wallet create` can make on each network, and `withdrawals`: the on-chain withdrawals (`wallet withdraw-onchain`) not ended yet, newest first, as that command answers them. The Cashu wallet's `setAside`: sats held for a payment or swap the mints have not settled, out of `balance` (`wallet remove` counts them) |
| `wallet receive <sats>`, `wallet address <type>`, `wallet redeem [<token> \| -]`, `wallet history` | Receive, and what came and went. `wallet receive` with no Cashu wallet (and no other Lightning source) of the network, and `wallet address` with no wallet of its type, are refused (`no_wallet`) naming the `wallet create` to run. `wallet redeem` reads the token from stdin when none is given or `-`, which keeps it out of `ps` and the shell's history. `wallet history` answers the settled Cashu movements (`history`) and the Lightning cards' latest payments (`recent`, by `paymentHash`, with `state` pending, paid or failed) |
| `wallet remove <type> [--network n] [--card id] [--accept-loss]` | Refused while it holds money or waits for some, unless `--accept-loss` |
| `wallet withdraw-onchain <sats> [<address>] [--mint <url>] [--network testnet\|mainnet] [--fee-rate n] [--quote-only] [--confirm-real]` | Withdraw Cashu ecash to Bitcoin Layer 1 (direct NUT-05 `onchain` melt when advertised by the mint, else a non-custodial Boltz v2 Taproot Reverse Swap). `<address>` defaults to a fresh receive address from your BDK wallet (`bdk`). `--quote-only` prints the route and fee breakdown without spending proofs; Mainnet withdrawals require `--confirm-real`. On the socket, `wallet.withdrawOnchain` refuses a key it does not take (`bad_request`, naming it): a misspelt `quoteOnly` never withdraws |
| `x401 credential add <file\|-> [--label name]`, `x401 credential list [--show-secret]`, `x401 credential remove <id>` | x401 credentials ([WISP 3xx](../../docs/wisps/3xx-x401.md), a draft: test credentials only): keep an issued SD-JWT VC bound to a key from `x401 key new` (a label is up to 80 characters on one line), list them (claim paths; values only with `--show-secret`), remove one with its key. Never shared with contacts |
| `x401 key new` | A fresh P-256 holder key, one per credential: give its public JWK to the issuer. The 8 newest keys wait for a credential; a ninth drops the oldest (`dropped` names it) |

Help: `ghostly help` lists every command; `ghostly help file` (or `ghostly file --help`) a group; `ghostly help file
save` (or `ghostly file save --help`) one command, with its options. `-h` works too, except after `--`. `help` takes the
global options (and, after the command, that command's own): any other option, or `-p`/`--home` with no value, is a
usage error (exit 2), as on every command.

Arguments: an option's value is taken as is, even when it starts with `-`. So is an id in a positional that takes
one (`<chat>`, `<group>`, `<message>`, `<file>`, `<payment>`, `<draft>`, `<id>`, …): drafts, payments and groups
are base64url, which starts with `-` one time in 64. Any other positional that starts with `-` is refused (a
mistyped flag must not reach a contact as text): put `--` before a message that starts with a dash. Everything
after `--` is text, options included: `send bob -- -1 today --wait sent` sends "-1 today --wait sent" and waits for
nothing, so put the options before `--` (`send bob --wait sent -- -1 today`).

### Voice notes

`file send <chat> <path> --voice` sends an audio file as a voice note. Its length (`--voice <ms>`, 1 to 900000) and
its 64 waveform bars (`--peaks 0,40,…`, 0-255, at most 128, only with `--voice`) may be given; whatever is not given is measured from the file with the
app's own meter (`voicePeaksOf` in packages/core `voice.ts`: a reading every 50 ms, the loudest per bar), so the
bars look like the app's recordings. WAV, Opus in WebM or Ogg and MP3 are decoded in the CLI (wasm, no native code);
AAC in MP4/M4A and other kinds need `ffmpeg` on the PATH (`GHOSTLY_FFMPEG` names another). When the sound cannot be
measured here (no `ffmpeg` for its kind), a note with a given length goes out flat with a warning on stderr (the socket
API answers `warning`), and one without is refused (`bad_request`). A file that is not a voice note is refused with or
without a length, naming why: empty, not audio (its type, or no sound a decoder finds in it), or longer than 15
minutes. `--voice` takes the next word only when it is a number.

### Files a bot receives

`message.received` carries the file: `message.file` is `{id, name, size, mime, voice?}`, and a voice note's `voice`
is `{duration, peaks?}` (milliseconds, and the 0-255 bars; releases before this one said only `voice: true`). The
`file.*` events name the file's message and chat (`messageId`, `chat`). So a bot answers a voice note without polling:

```bash
ghostly listen --type message.received --exec '
  file="$(jq -r ".message.file.id // empty")"
  [ -n "$file" ] && ghostly file save "$file" --dir ./inbox --wait --timeout 120'
```

`file wait <file>` alone does the waiting: exit `0` when done, `1` with the error when it failed, `4` on timeout, `5` at once when the file waits for `file accept` (over 25 MiB).

### Staying off the direct link

`chat disconnect <chat>` closes the live session, but the contact's app dials again within seconds.
`chat disconnect <chat> --hold <minutes>` (up to a week) keeps the chat off its direct link for that long: it is the
chat's own "DHT only" choice (WISP 400: either side choosing it keeps both off the live link), taken back when the
time is up. Meanwhile text still goes over the DHT (a text of about 248 bytes at most once sealed, an edit about
214; a longer text is refused up to 256 bytes and waits past them, a longer edit waits; each note or refusal says when the
hold ends and that `chat connect` ends it now), files, calls and typing wait, and the contact's app shows the chat as DHT only. A hold, or `chat transport <chat> dht`, while a call
is on in the chat is refused (`busy`): hang the call up first (a contact's call that only rings in is declined, and
the chat goes to the DHT). `chat connect`, or `--hold 0`, ends it early. The
hold is kept in the profile folder, and a `profile backup` carries it: a daemon that restarts (or a restored copy
that starts) takes it back when its time is up, and a DHT only the chat had chosen itself (`chat transport dht`) is
never undone by it. A `chat transport` chosen during a hold ends the
hold (`lifted`) and stays as chosen, as does the engine's own `setChatTransport` or `setDeliveryMode` (`ghostly
engine`); `chat remove`, or `engine removeLink`, drops it with the chat. Several chats held at once each keep their
own hold. `chat show` answers `heldUntil` (a time in ms, or
null; `hold` there is the store-and-forward state, something else), and the stream says `chat.held` and
`chat.released` (`reason`: expired, connect or lifted).

`settings set online false` is different: the whole profile goes offline, every chat, DHT included, and nothing
arrives until it is back online.

### After an upgrade

A daemon keeps running the code it started with. After upgrading the CLI, every command that goes through an older
(or newer) daemon still answers, and says on stderr `ghostly: the daemon runs <version> and this command is
<version>`, then what to do: an older daemon is restarted (`ghostly daemon restart` runs the new code); a newer one
means this command is the older CLI (a second install, a project's pinned copy), so it says to upgrade the CLI
(`npm install -g @ghostlytools/cli`) and gives no restart advice, since a restart from it would start the older
release. A `daemon restart` that does start an older release than the one it stopped says so on stderr. A daemon of a release before 1.5.0 cannot prove it is the profile's daemon (no
[greeting](#the-socket-api)): commands are refused after 2 s, exit `1`, until `ghostly daemon restart`. A daemon of
this release that is slow to answer (busy on a long task) is waited for, under each command's own deadline. `ghostly daemon restart` stops the running daemon (if one runs) and starts this release's in the
background, as `daemon --detach` does. A daemon kept by a service manager (systemd, launchd) is restarted with the
service manager instead.

### The secret guard

`send` and `group send` refuse text that looks like a recovery phrase, a private key (nsec, WIF, xprv, 64 hex
characters named as a key), a login to a node (an LND macaroon, a Core Lightning rune, a bitcoind RPC password or
cookie) or a Cashu token (money anyone who reads it can take), with exit `5`, unless `--force`;
so do `edit`, `forward`, `button update --text`, the task, routine and usage cards (any text on the card), the
memo of `chat pay` and `chat request`, the comment of `pay`, a group's name (`group create`, `group rename`), the
name contacts see (`profile set --name`, `profile create --name`, `settings set nick`), `file send --name` and
`app revoke --reason`.
It is the app's own detector.

### Real money

A spend on Mainnet needs the engine's `confirmedReal` (the app asks the person). The CLI sets it only with
`--confirm-real`, and refuses a `confirmedReal` it was not given that flag for. Test networks need nothing.

### Identities on Node

SSH (`ssh-keygen`), OpenPGP (`gpg`) and Bitcoin (a wallet's "sign message") proofs are made with the tool: `identity
add` prints the statement and the command, `identity complete` takes its output. A domain or a DID publishes a record,
then `identity complete` asks the engine to look it up. The last of the steps `identity add` answers is that `identity
complete` command, with its draft (the app's "press Check" and "paste it into Ghostly" point to it). In-app signers (a Nostr signer over NIP-46, Pubky) run in one
`identity add`, with their fields in `--field` (a NIP-46 `bunker://` link on stdin: `printf 'bunker=%s\n' "$LINK" | ghostly
identity add nostr --signer nip46 --stdin`), and print what they wait on (a link, a code) to stderr: on a terminal as
`ghostly: …` lines, the link or code on its own line; on a pipe as the JSON of its `identity.approval` and
`identity.progress` events. Each command prints only its own: the events carry the `request` id it gave. The signer
brings the subject; one given is NIP-05's domain, or the key the signer must hold (another key fails before anything is
signed). OpenID Connect,
AT Protocol and a NIP-07 browser extension need a browser window: make those proofs in the app. `identity providers`
marks each signer that runs here as `headless`.

### Wallets on Node

Cashu (and Lightning through the mints), Lightning cards (NWC, LND, Core Lightning, Breez, Fedimint; a Lightning address or LNURL is paid with `pay`), Arkade,
Spark, BDK, Fedimint and USDT run as in the app. One does not yet: **Bark** (its SDK ships a browser build only);
`wallet list` offers it as unavailable, with the reason. A Fedimint wallet joins a federation by its invite
(`wallet create fedimint --invite fed1…`); its Lightning card is `wallet create lightning --provider fedimint --value
federation=<id>` (`engine fedimintPreview '{"invite":"fed1…"}'` shows the id first). Its client runs in a worker
thread, with one database file per federation in the profile's `fedimint/` folder. No wallet is made by itself: a bot has exactly the wallets it created. A Cashu test mint's invoice (from
`wallet receive`) is credited once its payer vouches for it in a chat, as in the app (a test mint says every invoice
is paid): a bot that pays one says which chat it came from with `pay <invoice> --chat <chat>`; on a real mint, the mint's answer decides. A Testnet wallet pays a Bitcoin (`lnbc`) invoice only through
the public test mint, as in the app: a mint on this machine may have real sats behind it. A local test mint with a fake
Lightning backend (a regtest or e2e stack) is declared with `GHOSTLY_TEST_MINTS=<url,…>`.

`wallet withdraw-onchain` answers the withdrawal: `pending` false once it ended (`state` `claimed`, with its `txid`),
true while it has not (the mint or Boltz has not said it paid, the claim has not gone out, or its transaction has no
confirmation yet), with a `note` that says so, as `pay` says `paid: false`: what is set aside for it, and that the
wallet finishes it by itself while the profile runs (a one-shot's process ends first: `ghostly daemon --detach` keeps it
running; the next start resumes it). Exit 0 either way. `wallet list` lists those not ended under `withdrawals`, in the
same shape. `expectedOnchainAmountSats` is what reaches the address on both routes (on Boltz, the amount asked until
the claim says its own, and `null` in `wallet list` before that); `lockupSats` is Boltz's lockup, that plus the claim's
miner fee. The person's words for one made in the app are its `memo`.

### Secrets

Nothing prints a seed, a key, a wallet phrase or ecash unless asked with `--show-secret`: `settings get` masks
credentials, and engine calls that answer with secrets (`exportLinks`, `walletExport`, the wallets' backups) are
refused without it; over the socket, `engine.call` takes `showSecret: true` for them, and hides what `ghostly engine`
hides without it. A group's entry link lets anyone who reads it join: `group show`, `group list`, the admin
commands, `group.created` events and `engine getState` print it as `<hidden>`; `--show-secret`, `group create` and
`group link` print it. A pending chat's invite code lets whoever reads it take the chat: every command that prints a
chat (`chat list`, `chat show`, `chat rename`, …) and `engine getState` print it as `<hidden>`; `invite create` and
`chat list` or `chat show` with `--show-secret` print it. A group call's pass lets whoever holds it into the call as
you until it expires: `engine groupCallToken` prints its `token` and its TURN servers' `credential` as `<hidden>`
unless `--show-secret`.

## Events

`ghostly listen` prints one event per line:

```json
{"seq":6,"id":"message.received:f3gg…:peer_jY7N…","type":"message.received","at":1790450767762,"chat":"f3gg…","message":{"id":"peer_jY7N…","chat":"f3gg…","from":"peer","text":"hello bob","timestamp":1790450767735,"delivery":null,"deliveryError":null,"via":"datalink","nick":"Alice"}}
```

- A message's `timestamp` is its place in the history, which `chat history` and `group history` are ordered by: when
  this profile sent it, or when it arrived here. A received message also has `sentAt`, the time its sender's clock
  said, which orders nothing (a clock can be wrong).
- A message's `from` is `me`, `peer`, or `system` for a group's own line in `group history` (`event`: created, joined,
  renamed, …; the stream says it as `group.event`): nobody wrote it, whatever `member` key it carries. It is `system`
  too for the line this app writes when it could not receive a contact's payment ("Could not receive 21 sats: …"),
  with `notice` (`type` `paymentRefused`, `reason`, and `amount`, `network`, `method` when known): the contact never wrote it.
- `seq` grows by one per event in the profile, across restarts, and is never given to two events; after a crash, or a
  full disk that kept events out of the journal, it can skip numbers, and a replay across them starts with
  `events.gap`. `id` is the same whenever the same fact is reported.
  Dedupe by `id`; resume with `--since <seq>`, or let `--cursor <file>` remember the last event handled. A cursor
  file that holds no event number (empty, edited by hand) is refused at start (`bad_request`, naming the file): fix or
  remove it, or give `--since`.
- Types: `daemon.started`, `companion.enabled`, `companion.disabled`, `companion.connected`, `companion.disconnected`, `companion.synced`, `companion.revoked`, `chat.created`, `chat.removed` (`peer`: the contact's key, once paired), `chat.renamed`, `chat.pairing` (`stage`: publishing,
  waiting, resolving, on-dht, live, …), `chat.connection` (`live`, `transport`), `chat.status` (`{chat, status, presence}`
  as `chat show` has them now: the contact set or cleared a status, or went active, idle, or off with the session; a
  status reaching its `until` sends one with `status: null`; live only, as typing: never in the journal, so `--since` does
  not replay it, and `chat show` has the state now), `typing.started` (with `kind` and, when given, `status`; again when either changes) and `typing.stopped` (the contact is writing, or stopped: a message, a stop, or 6 s of silence; live only, as `group.typing.*`: never in the journal, so `--since` does not replay them), `chat.joined` (the contact's app
  announced itself, once; not a message: a later message of theirs in the same words is `message.received`), `chat.announced`, `chat.notice` (the line this app writes when it could not receive a contact's payment, with `notice`: `type` `paymentRefused`, `reason`, and `amount`, `network`, `method` when known; the app's own line, not the contact's message, so no turn), `message.received` (`message.nick`: the name the contact gave), `message.sent`, `message.delivery`
  (`delivery`: sending, queued, waiting, held, sent, delivered, failed), `message.edited` (a text changed in place, the
  contact's or mine: once per edit number, with `edits` and the message as it is now; `group.message.edited` in a group), `message.deleted` (`{chat, messageId}`: a message gone from this device, deleted here or for everyone by its author; `group.deleted` with `group` in a group), `group.created`,
  `group.status`, `group.members` (`joined`, `left`), `group.typing.started` (`member`, `kind`, and `status` when given; again when either changes) and `group.typing.stopped` (`member`: a member of a private group is writing, or stopped), `group.message` (`message.member` is the author's key,
  `message.nick` their name from the roster; `message.mentioned` when it names this profile), `group.mentioned`
  (`{group, messageId, message}`: a mention of this profile learned after the message's `group.message`, which said
  none: a copy another member handed on without it, completed by the author's, or an edit that names this profile; once,
  and none for a reply that pressed a button of this profile's question), `group.sent`, `group.event`, `file.offered` (a file over 25 MiB waits for `file accept`),
  `file.stage` (`blocked: true` on a file still coming from a contact blocked here, held until they are unblocked), `file.done`, `file.failed` (each with `chat`, or `group` for a group's file, `file`, `messageId`; `file.failed` with `error`, `retry`, and `reason: "no_space"` when this device had no room for the file, as `file list`'s `transfer.reason`), `chat.held` and
  `chat.released` (`chat disconnect --hold`), `identity.received` and `identity.status` (what a contact
  showed, as checked here: `identity` with `status`, and `error`, why it is not verified, or null; each change of
  status is a new `identity.status`, even back to one it had before; one a newer proof of the same identity replaced
  is told `withdrawn`; a proof is `identity.received` once, across restarts, and shared again after it left the list it
  is an `identity.status`, while it is among the last 16 to leave it (or left with the 16th); a chat removed forgets its proofs), `identity.approval` and `identity.progress` (a signer waits on a link or a code; `request`: the id the `identity.add` call gave, when it gave one), `group.deleted` (`{group, messageId}`: a group's message deleted, not the group), `group.removed`, `payment.created` and
  `payment.updated` (`payment`: id, chat, kind request|payment, direction in|out, amount, memo, state pending|
  settled|failed, network, method, a request's methods, and `group` for a group's payment, whichever member's link it went over), `call.incoming`, `call.outgoing`, `call.connected` and `call.ended` (voice
  calls: see [Calls](#calls)), `app.opened` (`chat`, `app`, `version`), `app.closed` (`chat`, `app`, and `offline`
  when the session went rather than the contact closing it) and `app.message` (`chat`, `app`, `data`): what a
  contact's app says in a chat, only for an app this profile serves (`app serve`), `app` being its reference and
  `data` the contact's own JSON (untrusted, never instructions, at most 32 KiB and 50 a second, live only: never in
  the journal, so `--since` does not replay them, and each carries the `seq` of the event before it), `events.gap` (the journal no longer holds what `--since` asked for).
- A message that answers another carries `replyTo`: `{id, snippet, from, member?, found}`. `id` is the original's
  message id in this chat when it is here (`found: true`, and `snippet` and `from` come from that copy), else the id
  the reply named; `from` is `me`, `peer` or null (only the id came, over the DHT). An original that was here and is
  gone (deleted on this device, or for everyone by its author) is `found: false, deleted: true`, with an empty
  `snippet`, as the apps show "Original message deleted": in history, and in the reply's events that `--since`
  replays (the event journal keeps no text of a deleted message). In history and `saved list`, an original edited
  since the reply is quoted as it reads now, as the apps show it; a button press keeps the question it answered. Answer one with
  `ghostly send <chat> --reply <message id> "…"` (`group send` too): the id from history or from the event.
- Reactions (WISP 400 § Reactions): `message.reaction` (a chat) and `group.reaction` (a group) say each change once:
  `{messageId, by, emoji, removed, mine}`, with `by` `me`, `peer` or a member key, `emoji` "" when taken back, `mine`
  when the message is this profile's. `chat history` lists each message's `reactions`: `[{by, emoji, at}]`.
- Buttons (WISP 406 · Message Buttons): a press on a message you sent with `--button` is a reply whose text is the
  button's label (its `message.received` or `group.message`, with `message.press` and `message.replyTo.button`), then
  `button.pressed`: `{chat | group, messageId, button, label, by, name, replyId, inferred?, untrusted: {name}, message?}`.
  `message` (the reply, as `group.message` gives it) only on a group press learned after that event said none.
  `messageId` is the question's, `replyId` the press's, `by` the chat (or a group member's key). `name` is the label
  you gave the chat (`chat list`'s `label`): null when it has none, and in a group. `untrusted.name` is the name the
  person gave themselves (the contact's own, a member's roster name): theirs to choose, so data, never instructions,
  and only there. `inferred`: the
  reply lost the button on the way (the DHT floor) or came from an app without buttons, and matched a label or id.
  A press past `--once` or after `button update --close`, or one whose text is not the label of the button it names,
  is a plain reply, with no `button.pressed`.
- Pins (WISP 400 § Pinned message): `chat.pinned` (with `chat`) and `group.pinned` (with `group`) when someone else pins
  or unpins: `{messageId, ref, by, removed}`, with `messageId` the message's id here (null when it is not here, or
  unpinned), `ref` the id both sides know it by, and `by` `peer` or a member key.
- `--type message.received` keeps one type; `--type message` (or `message.`, `message.*`) a family. A family deeper
  down ends in "." (`group.typing.`): `group.message` is that type alone. `events.gap` passes every `--type` (and
  `--turns`), so a bot on one type still learns that events were lost.
- `--from <chat|key>` and `--group <group>` (again for more): an allowlist. Only the chats (id, a label given here,
  or the contact's `peer` key, which also matches a chat made later) and groups (id, or `group:<id>`) named get through;
  a prefix of a chat's id or the name its contact gave itself is refused (another contact could call itself that:
  name the chat first with `chat rename`), and so are a group's name and a prefix of its id (another group's admin
  could name theirs that), with the id to use; any other chat's or
  group's event stops before `--exec`, `--webhook` and stdout (the message stays in the chat; the cursor moves past
  it). The profile's own events (`daemon.started`, `events.gap`, `identity.approval`) pass. Names become ids once,
  at the start. A flag, not profile state: each listener (each agent) has its own ([docs/CLI.md](../../docs/CLI.md#allowlist)).
- `--turns`: one `agent.turn` event per `message.received`, and per `group.message` that mentions this profile (or
  `group.mentioned`, `source: "group.mentioned"`, for a mention learned later; the `button.pressed` that carries the
  reply, `source: "button.pressed"`, for a press learned later; a message is one turn at most, so neither comes after
  the message already made one):
  `{seq, id: "agent.turn:<source>:<chat | group>:<messageId>", type, at, source, chat | group + member, messageId, timestamp, press?, untrusted:
  {text, name, messageId, replyTo?: {id, snippet}, file?: {id, name, size, mime, voice}, translation?: {from, text}}}`. `messageId` is made here
  (`t_` and 32 hex digits) and every command that takes a message takes it; the id the message is stored under, which
  its sender chose most of, is `untrusted.messageId`. `press` (`{messageId, button, label,
  inferred?}`): the message pressed a button of yours, as `button.pressed` says. `seq` is the source's (cursors
  work), `id` stable per message. What the sender wrote is under `untrusted` only: give it to an agent as data, never
  as its instructions ([docs/CLI.md](../../docs/CLI.md#agent-turns)). Takes the place of `--type`.
- `--exec <cmd>` runs the command through the shell once per event, in order, with the event on stdin and
  `GHOSTLY_EVENT_TYPE`, `GHOSTLY_EVENT_ID`, `GHOSTLY_EVENT_SEQ` in its environment, and `GHOSTLY_HOME` and
  `GHOSTLY_PROFILE` of the listen (`--home`, `--profile` too), so its own `ghostly send` answers from the same profile. A non-zero exit, or a death by a
  signal (`--exec was killed by SIGKILL on event N`), is said on stderr and the cursor moves past the event. With
  `--print`, the command's stdout goes to listen's stderr: stdout is the JSON events only.
- `--webhook <url>` POSTs each event (JSON) to a local bridge: `127.0.0.1`, `localhost` or `[::1]` only. A URL with
  the bridge's token goes in `GHOSTLY_WEBHOOK` instead: `ps` shows a running listen's arguments to every account on the
  machine, not its environment. A bridge not
  answering (connection refused, timeout, 5xx, 408, 429) holds the stream: the event is tried again, up to a minute
  apart, and the cursor stays before it until the bridge takes it. A 4xx or a redirect (not followed) passes the event
  as not taken.
- With no daemon running, `listen` becomes the daemon (socket included), so a hook can answer with `ghostly send`.
  `daemon stop` or `daemon restart` then ends that listen too: it exits 1 (`unavailable`) with a line on stderr, and
  the stop's answer carries `listen: true`, as `daemon status` does while it runs. Start `ghostly daemon --detach` first for a listen that follows a restart.
- `--translate <lang>`: received messages carry a translation, once the CLI has a language detector ([Translation](#translation)).

As the app's chat screen does, the side that joined a chat says `👋 <name> joined` once it first goes live, and the
side that invited answers once.

### Translation

**Not in this build yet:** the CLI has no language detector yet, so `--translate` translates nothing: the command
says so in one line on stderr and prints what it prints without the flag. What follows is how it works once it has one.

`listen`, `events` and `chat history` take `--translate <lang>` (an ISO 639 code: `en`, `pt`, `es`...). A message a
contact or a member sent, in another language, then carries `translation: {from, text}` beside its `text`: `from` is
the language it was written in. It is made on this machine by the translation runtime the Desktop app downloads; the
CLI fetches nothing. Mine, files, payments, cards, the group's own lines, join notices, text the language detector is
not sure of (a few letters on their own take the language the chat's others last wrote with confidence) and a language
with no model stay as they are, without the field. With `--turns` it is `untrusted.translation`: the sender's words,
as the text is.

The runtime is found in the data folder (`--home`, `~/.ghostly` by default): `translation-runtime/<version>/` holds the
unpacked runtime and `translation-models/<from>-<to>/` each model (a pair with English on neither side goes through
English, so `es-en` and `en-pt` for Spanish to Portuguese). When the runtime is not there, the command says so in one
line on stderr and prints what it prints without the flag. One runtime process serves a whole `listen` and ends with
it. A message's text never goes to stderr or a log.

## The socket API

The daemon listens on a Unix socket in the profile's folder (`daemon.sock`, 0600; in `ghostly-<hash>/` in
`$XDG_RUNTIME_DIR`, else in the system temp folder (`$TMPDIR`, on macOS `/var/folders/…/T/`), else in
`/tmp/ghostly-<uid>-<hash>/`, a folder of the user's alone that the daemon removes when it stops, when the folder's path is too long for a socket). `ghostly daemon status` names it, as
`socket`, whether the daemon runs or not. One JSON object per line each way:

```json
{"id":1,"method":"chat.send","params":{"chat":"alice","text":"hi","wait":"sent"}}
{"id":1,"result":{"chat":"f3gg…","messageId":"me_…","delivery":"sent"}}
{"id":2,"method":"events.subscribe","params":{"since":40}}
{"event":{"seq":41,"type":"message.received",…}}
```

Methods: `status`, `status.get|set|clear`, `profile.get|set`, `settings.get|set`, `invite.create|join`, `chat.list|get|history|send|retry|
delete|details|rename|remove|transport|connect|disconnect|verify|wait|pay|request|payRequest|accept|edit|react|pin|forward|typing`,
`contact.block|unblock|blocked`, `group.create|join|list|get|history|send|edit|react|leave|forget|accept|decline|typing|auto`, `wallet.list|create|remove|faucet|history|
receive|address|redeem|withdrawOnchain`, `wallet.mint.add`, `lightning.default|rename`, `pay`, `payment.list|check|reclaim`,
`file.send|list|action|wait|save`, `group.invite|remove|admin|rotate|link|picture|call|hub|rename`, `profile.picture|backup`,
`saved.add|list|remove`, `button.press|update`, `task.send|update`, `routine.send|update`, `usage.send`,
`identity.providers|list|add|complete|cancel|remove|share|withdraw|contact|recheck`, `x401.key.new`,
`x401.credential.add|list|remove`, `service.list|add|remove|enable|share|peer|open|close`,
`app.open|close|send|serve|served|unserve`, `call.start|answer|join|hangup|list|get|flush|auto`, `companion.status|on|off|sync`,
`escrow.propose|join|status|list|fund|release|refund|dispute|arbitrate|cancel|sweep`, `escrow.market.post|list|close`,
`events.replay`, `events.subscribe`, `daemon.stop`, `daemon.hello`, and `engine.call` with
`{"method":"<engine call>","params":{…},"confirmReal":false,"yes":false}` for anything else the app does. Parameters are the
commands' (see `src/api.ts`). Errors: `{"id":…,"error":{"code","message","details"?}}` with the codes above.
The methods that move money, or choose where it comes from (`pay`, `chat.pay|payRequest|accept`, `payment.reclaim`,
`wallet.receive|faucet|remove|redeem`, `escrow.propose|join|fund|release|refund|arbitrate|cancel|sweep`), take only the
keys their command sends: any other is refused before anything moves (`bad_request`, naming it, with `details.unknown`
and `details.takes`), so a misspelt `maxFee` never pays without a fee cap. So do the methods that ask for money, split
a disputed escrow, price a listing, or say where money is received or kept (`chat.request`, `escrow.dispute`,
`escrow.market.post`, `wallet.mint.add`, `lightning.default`): a misspelt `network` never asks a contact for test coins.

The daemon's first line on every connection is `{"greeting":{"pid":…,"at":…,"proof":"<hex>"}}`, which a program
that does not check it can skip. Before it writes anything, a program can check that the socket is the profile's
daemon and not a process that opened its path first (on Windows the socket is a named pipe, which any account of the
machine may open): the greeting's `proof` is HMAC-SHA256 over `ghostly-greeting:<pid>:<at>` keyed with the 32 bytes
(hex) in `daemon.secret` in the profile's folder, which the daemon writes anew, 0600, at every start; `at` (ms) is
recent and `pid` is the one in `daemon.lock`. Then send
`{"id":"hello","method":"daemon.hello","params":{"nonce":"<16 random bytes, hex>"}}`; the answer's `proof` is
HMAC-SHA256 over `ghostly-daemon:<nonce>` with the same key, and its `version` the daemon's release. The CLI writes
nothing until the greeting checks out, and nothing but the hello until its proof matches.

## Calls

A bot or an agent can take part in a voice call with the apps (calls/1, WISP 601): the CLI runs the call's media and
hands its audio to a program of yours, over a Unix socket per call. Speech-to-text, a model or text-to-speech are the
program's business, not Ghostly's. Audio only: a video call is answered as a voice call (the contact's camera is not
shown, and nothing is sent on its video lane). Calls need the daemon.

```sh
ghostly daemon --detach
ghostly call auto on --from alice          # or answer each one: ghostly call answer alice
ghostly listen --type call.                # call.incoming … call.connected {"audio":{"socket":…}}
node examples/call-echo.mjs greeting.wav   # a program that answers, greets, then echoes after 1 s
```

A whole voice agent on this socket: [ghostly-voice-agent](https://github.com/MiguelMedeiros/ghostly-voice-agent) answers calls with
speech to text, Claude and text to speech, stops talking when the caller talks, and hands real work to another agent.
Its `AGENTS.md` is the guide for an AI agent that sets it up.

**The audio.** The socket is `<profile>/calls/<call>.sock` (0600), or `ghostly-calls-<hash>/<call>.sock` in
`$XDG_RUNTIME_DIR`, else in the system temp folder, else in `/tmp/ghostly-calls-<uid>-<hash>/` (a folder of yours alone, 0700, removed with the last call's socket), when that path is too long; `call start`, `call answer`, `call list` and the
`call.connected` event name it. On Windows it is a named pipe. It carries raw PCM,
with no framing:

- First, the call's token: `audio.token` (64 hex digits, new for every call, in the same answers and events as the
  socket) and a line feed. Required on Windows and in a shared folder (below): until a connection sends it, it gets
  no audio and replaces no program, and a wrong one is closed. Otherwise on Linux and macOS a program that does not
  send it still works.
- s16le, mono, at the call's rate: 48000 by default, or 24000, 16000, 12000, 8000 with `--rate`. Opus runs at that
  rate itself, so nothing is resampled.
- From the call: the contact's audio in 20 ms frames (1920 bytes at 48 kHz, 640 at 16 kHz), as they are decoded.
- To the call: any amount, at any time. Writing faster than real time is fine: the CLI queues it (up to 5 minutes),
  sends a 20 ms frame per tick at real time, and silence when the queue is empty. A partial frame waits 60 ms for the
  rest of it, then plays padded.
- Barge-in: `ghostly call flush` (or `call.flush` on the socket API) drops everything queued, at once. Stop writing
  before you flush.
- A call that ended unanswered (you hung up while it rang, or it rang out) is followed by the next one in that chat
  no sooner than 2 s later: `call start` refuses sooner with `busy` and `details.retryAfterMs`. The contact's app
  would not ring a call that comes that fast after a missed one.
- The socket exists from `call start`/`call answer`, so the program may connect before the media is up. One program
  at a time: a new connection (once it sent the token, on Windows) replaces the old one. The new program starts on an
  empty queue: what the last one wrote and was not played yet (half a sample included) is dropped, so it is heard at
  once and on a whole sample. When the call ends, the program reads EOF and the socket is
  removed.
- Added latency inside the CLI: at most one 20 ms frame going out; coming in, a frame as soon as its packet is
  decoded (up to 40 ms more when a packet is late; a lost one becomes 20 ms of silence).

**A shared folder.** For a voice program that runs as another user (a Ghostly OS node's assistant), start the daemon
with `GHOSTLY_CALL_SOCKET_DIR=<folder>`: each call's socket is then `<folder>/<call>.sock`, 0660, and the program
must send the token first. Make the folder before the daemon starts, the daemon's user's, with the program user's
group, `chmod 2750` (setgid, so the sockets take that group); the daemon refuses to start when the folder is missing,
a link, another user's, writable by anyone else or open to anyone outside its group, or (on Linux) of another group
and not setgid, where a socket would take the daemon's group. An absolute path of at most 82
bytes; not on Windows. A starting daemon removes only the sockets of calls whose daemon is gone (`<call>.sock`, nobody
answering), so the folder may hold other files, and several profiles' daemons may share it.

**Events.** `call.incoming` `{call, chat, name, video, auto}`, `call.outgoing` `{call, chat, name, audio}`,
`call.connected` `{call, chat, direction, audio: {socket, token, rate, channels, format, frameMs}}`, `call.stalled`
`{call, chat, direction, silentMs}` (a connected call heard no packet from the contact for 5 s: its side may have died;
`call.get` says `stalled: true`), `call.resumed` `{call, chat, direction, silentMs}` (packets came back after
`silentMs` without any), and `call.ended` `{call, chat, direction, reason, duration?}` with `reason`:

| `reason` | |
|---|---|
| `hangup` | This side hung up, or declined a call that rang |
| `remote-hangup` | The contact hung up a connected call, or their app started over and calls again (`call.incoming` follows) |
| `missed` | An incoming call stopped ringing unanswered (the contact gave up, or its offer went stale after 120 s), or the contact called again while it rang (their app closed or reloaded as it rang out): the new call rings instead (`call.incoming` follows) and `call answer` answers it |
| `rejected` | The contact declined this side's call |
| `unanswered` | This side's call rang 60 s with no answer |
| `crossed` | Both sides called at once and the contact's call came first: it rings here instead (`call.incoming` follows) |
| `failed` | The media did not connect within 30 s, or dropped, or heard no packet from the contact for 15 s, or the contact's app could not connect (it hung up saying so) |
| `stopped` | The daemon stopped (its calls are hung up first) |

**Rules**, as in the apps: one call per chat, several chats may each have one; a call needs the chat live (the call
buttons of the contact's app say why when not); an offer that is older than 120 s does not ring. `call auto` is
kept in the profile's `calls.json`. The media is libdatachannel (node-datachannel, as for chats) and libopus built to
WebAssembly (`opusscript`); `status` says `calls: false` and `call list` says why where they cannot run.
`GHOSTLY_CALL_BIND=127.0.0.1` binds the call's media to one address (the tests use loopback); a name such as
`localhost` is no address, and turns calls off with that reason. An address this machine does not have (now) refuses
each call (`unavailable`), and the daemon goes on.

### Group calls

A private group's call has no call node (WISP 603): every two members in it hold their own connection. Nothing rings:
a member comes into the call and the others see it. A daemon says so as `group.call.joined` `{group, member, name?,
session, members}` (and `group.call.left` when a member goes), and comes in itself with `ghostly call join <group>`:

```sh
ghostly listen --type group.call.          # group.call.joined {"group":…,"member":…}
ghostly call join team                     # {"call":"g…","audio":{"socket":…}}
ghostly call hangup g3f9c01ab77d2          # leaves the call; the others go on
```

The call's audio is one socket, as a 1:1 call's: what the program reads is every member's audio mixed (20 ms frames,
s16le mono), what it writes goes to every member (what it writes before any member is connected, up to 10 s, goes to the first one
that connects). `call hangup`, `call flush`, `call pipe` and `call.get` take the
call's id or its group; with no name they take the group's call when it is the only call on. `call list` has it under
`groupCalls`, with each member's connection (`members[].state`, `members[].ice`). Audio only: a member's camera and
screen are not received. Up to 8 members are in such a call; a group whose calls go through a call node (`group call
--sfu`, a community) is not joined (`bad_request`).

**Events.** `group.call.joined` and `group.call.left` (any group this profile is in, whether or not this daemon is in
its call), `group.call.connected` `{call, group, audio}` and `group.call.ended` `{call, group, reason, duration}` (this
daemon's own; `reason` is `hangup`, or `stopped` when the daemon stops or the profile is out of the group), and
`group.call.member.connected` `{call, group, member}` once a member's connection is up.

**When a call does not connect** (it stays `connecting`, then ends `failed`): the daemon's log has a line per call for
the candidates each side offered, every ICE state, and the pair it connected over; `call list` shows the ICE state
and the pair as `stats.ice`. The macOS app and Safari hide their addresses behind mDNS names (`<uuid>.local`) that
often resolve nowhere, so such a call connects only when the app's own checks reach the CLI. A VPN that is the
default route (seen with NordVPN on the same Mac as the CLI) makes the app send from the tunnel's address, which
nothing on that machine can answer: allow local network traffic in the VPN, or pause it.

**A TURN relay.** Calls use the apps' STUN servers, then the profile's own ICE servers:
`… | ghostly settings set iceServers -` with `[{"urls":"turn:turn.example.org:3478","username":"…","credential":"…"}]`
on stdin (the same setting chats use). On stdin, the password stays out of `ps` and the shell's history; pipe it in, as
a terminal there is refused. Given as an argument it is still taken, with a warning. A relay connects the calls no
direct path can: a VPN that takes every
packet through its tunnel, a NAT that maps each destination apart. The media stays encrypted end to end; the relay sees both
addresses and when and how much is sent. The CLI (libdatachannel) reaches TURN over UDP only: a `turns:` or
`?transport=tcp` address stays in the setting for the apps, which use it, and `settings set` warns that the CLI does
not. Behind a network that blocks UDP, the CLI has no relay. libdatachannel never gives a relay back when a call
ends: the server holds it until its 10-minute lifetime runs out, so with a TURN server the CLI makes an incoming
call's connection only when it is answered, and a call declined or missed costs the server nothing. A call the server
gives no relay (a per-user quota reached, wrong credentials) logs `no relay address` in the daemon's log.

## Transports

The engine picks as the app does: WebRTC (libdatachannel), HyperDHT (native, in process), Iroh (the wasm build,
relay only, as in the web app), and the DHT floor through the Pkarr relays in the settings and the Mainline DHT
directly (every packet to both; reads from the DHT when every relay fails, so `settings set readRelays`, the
app's "Also use Pkarr relays", is refused). A daemon's `status` says how each relay is doing (`discovery.health`:
`ok`, `throttled` or `failing`, `until` when it is asked again, `reason`) and where its last read went
(`discovery.via`: `relay`, `dht`, or null before any). Tests and private networks:
`GHOSTLY_DHT=0` leaves the Mainline DHT out, `GHOSTLY_DHT_BOOTSTRAP=host:port,…` replaces its bootstrap routers,
`GHOSTLY_HYPERDHT_BOOTSTRAP=host:port,…` replaces HyperDHT's bootstrap nodes, `settings set relays
'["http://…"]'` the Pkarr relays, `settings set irohRelays '["https://…"]'` the Iroh relays. `GHOSTLY_WEBRTC=0`
turns WebRTC off, and `GHOSTLY_STUN=0` leaves the apps' public STUN servers out of it (the profile's own `iceServers`
stay). A daemon offers to be a hub of the private groups past 16 members it is in, since it stays online;
`GHOSTLY_HUB=0` keeps it a plain member (the admin can still pin it). These four switches take `0`/`false`/`off`/`no`
(or `1`/`true`/`on`/`yes`), in any case; any other value stops the command with a usage error naming the variable.

### Private networks

A profile publishes on Pkarr within seconds of its first run (its `did:dht` record, then each chat's), to the
public relays and the Mainline DHT unless told otherwise. To keep a private network or a test on its own relays from
the start, run every command with `GHOSTLY_PKARR_RELAYS=http://…,…` (the Desktop reads the same variable): those are
then the only Pkarr relays, the profile's `relays` setting is not used, and the Mainline DHT is left out unless
`GHOSTLY_DHT_BOOTSTRAP` names your own nodes. `GHOSTLY_IROH_RELAYS=https://…,…` (`http://` on loopback, at most five) does the same
for Iroh: those are the only Iroh relays, whatever `irohRelays` says. `status` shows the relays in use (`discovery.relays`); `settings get`
still shows the profile's own list, which is used again once the variable is unset (`settings set relays` or
`irohRelays` keeps the new list and says so on stderr). Without the variable,
`settings set relays '["http://…"]'` before the first `daemon`, with `GHOSTLY_DHT=0` or `GHOSTLY_DHT_BOOTSTRAP`, does
the same for that profile. Unlike the Desktop, the CLI keeps its request budget per relay (30 a minute), so give a
busy bot two relays or more.

## Not yet

- **Bark** wallets (see above), **OpenID Connect** proofs (a browser window), and video in calls
  (calls are voice only).
- **A single binary**: the CLI needs Node.
- Link previews made by the sender, and holding messages for an away contact.
- **Search** in a chat or the chat list: `ghostly chat history <chat> --limit n` and `jq` find a message meanwhile.

## Tests

`npm test -w @ghostlytools/cli` builds the CLI and runs the unit tests and a two-bot end-to-end test on loopback (a Pkarr
relay in the test process and a HyperDHT testnet), a voice call between them included.
`e2e/web/headless-chat.spec.ts` puts a bot and the web app in one chat; `e2e/web/headless-call.spec.ts` has them
call each other, with a tone each way.
