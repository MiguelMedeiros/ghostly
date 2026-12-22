# The Ghostly CLI

`ghostly` ([`@ghostlytools/cli`](../packages/cli), in `packages/cli`) is the Ghostly app's own engine without a screen. A
bot or a script gets the same chats as the web app, the extension and the Desktop: `ghostly1` invites, one chat that
starts on the DHT and goes live, typing (with a bot's status line), replies, edits, reactions and forwards, private and community groups, files and voice notes, wallets and payments,
identity proofs, shared services and voice calls. Every command prints JSON, and `ghostly listen` streams what happens
as one JSON event per line. `ghostly help <command>` (or `<command> --help`) prints a command's usage and options.

- Every command, event and socket method: [packages/cli/README.md](../packages/cli/README.md).
- The contract (runtime, local API, event stream, parity with the app): [WISP 1100](wisps/1100-headless.md).
- For AI agents: [packages/cli/SKILL.md](../packages/cli/SKILL.md), installed as in [AI-AGENTS.md](AI-AGENTS.md).

Status: available since 1.0. On npm as `@ghostlytools/cli`.

## Install

Node 22.12 or newer:

```bash
npm install -g @ghostlytools/cli
ghostly --version
```

Or from a clone of the repository:

```bash
npm install
npm run build -w @ghostlytools/cli
npm pack -w @ghostlytools/cli
npm install -g ./ghostlytools-cli-*.tgz
```

WebRTC comes from `node-datachannel`
(prebuilt for Linux, macOS and Windows). Without it the CLI still chats over HyperDHT, Iroh and the DHT, but groups
and voice calls need WebRTC and are unavailable.

Platforms: CI tests the CLI on Linux x64 and Linux arm64 (glibc; Graviton, Ampere, Hetzner ARM, a 64-bit Raspberry Pi
OS), including the package installed from its npm tarball on arm64. It is developed on macOS arm64. macOS x64 and
Windows x64 have the same prebuilt modules but no CI run.

## A first chat

```bash
ghostly profile set --name "Echo bot"     # the name contacts see
ghostly daemon --detach                   # keep the profile online
ghostly invite create --label alice       # {"chat","invite":"ghostly1…","link":"https://ghostly.tools/#ghostly1…","published":true}
ghostly chat wait alice --until live      # once Alice opened the link in the app
ghostly send alice "hello"
ghostly listen                            # one JSON event per line
```

A pairing costs the inviter 12 to 18 requests on each relay, and a profile keeps to 30 per relay a minute (relays limit
by IP), so about 3 invites a minute go out at once. Past that, `invite create` still answers at once with
`"published":false` and `retryInMs`: the invite goes out by itself when the relays' minute frees a request, and the
link works from then on. A one-shot (no daemon) waits up to 20 s for it before it leaves.

With no relay answering at all, `invite create` answers `"published":false` with a `reason` naming the relays (`No relay answered (127.0.0.1:9): it goes out once one does`) and a
`note`. The invite is good, so don't make another: it goes out by itself once a relay answers, while a daemon runs for
the profile.

To join someone else's invite: `printf '%s' "$INVITE" | ghostly invite join --label bob` (stdin keeps it out of `ps`
and the shell's history; `ghostly invite join <ghostly1… or link>` works too, with a warning). With no invite given,
a join whose stdin stays empty says so on stderr after 2 s and gives up with a usage error after 60 s; `invite join -`
waits for stdin as long as it takes. A command that reads what you type at a terminal (`send --stdin`,
`engine <method> -`, `app send … -`, a card's `--json -`) first says on stderr how to end it (Ctrl-D). Any command
that reads stdin takes at most 16 MiB there, the most a daemon's
request line holds: more is refused as it comes (`bad_request`), and so is a file a request carries (a card's `--json`,
`identity complete --evidence-file`, `x401 credential add`). A request whose JSON passes 16 MiB all the same (a text's
escapes) is refused before it goes to the daemon. The invite is the app's own, so
the other side can be the web app, the extension, the Desktop or another `ghostly`. A one-shot (no daemon) waits up
to 60 s for the inviter, then answers `"paired":true|false` and the `stage`; when it did not pair, stderr says the next
step (keep the profile running with `ghostly daemon --detach`, then `ghostly chat wait bob --until paired`).

## Profiles

A profile is a folder, `~/.ghostly/profiles/<name>/` (0700, files 0600), with its own chats, keys and wallets.
The keys are not encrypted on disk: any program running as your user can read them. To keep them from an agent's
tools, run Ghostly as an OS user of its own ([threat model](https://ghostly.tools/developers/agents/threat-model#apart)).

| Command or option | What |
|---|---|
| `ghostly profile create <name> [--use]`, `profile list`, `profile use <name>` | Make, list and pick profiles |
| `--profile <name>` or `GHOSTLY_PROFILE` | Run one command on another profile |
| `--home <dir>` or `GHOSTLY_HOME` | Move the whole `~/.ghostly` folder |
| `profile set --name <name>`, `profile picture <jpeg>` | What contacts see |
| `status set [text…] [--emoji <emoji>] [--availability available\|busy\|away\|dnd] [--until <time>] [--force]`, `status show`, `status clear` | The status paired contacts see: up to 60 characters, one emoji, an availability (`dnd`: Do not disturb), until a time. A daemon says it at once; without one it goes on each chat's next live session. `status show` also says `presence`: `active` while a daemon shows the profile online (`settings set daemonPresence true`), else null, also while the profile is offline (`settings set online false`). A contact's own is `status` in `chat show` and `chat list` (null when none or ended), with `presence` (`active` or `idle`) when they share it |
| `profile backup --out <file>`, `profile restore <file> <name>` | A backup of the headless profile, encrypted with a passphrase (`--no-passphrase`: not encrypted, by explicit choice); the `group auto` and `call auto` settings and the chats' holds (`chat disconnect --hold`) travel with it. `--light` leaves out files over 1 MiB (voice messages over 4 MiB): in the restored profile, `file list` shows each with `leftOut: true` and `transfer: null`, and the file commands refuse it as not in this backup (`not_found`) |
| `ghostly device` | None: a CLI profile is on this one device only. It cannot be added to another device, moved or taken over, and the app's Add a device cannot add it; to run it on another machine, back it up here, restore it there and stop using it here. `ghostly device …` says so as a usage error (exit 2), and the engine's `device*` calls that would do it are `refused` (exit 1) |

Only one process opens a profile at a time.

## The daemon and the socket API

`ghostly daemon --detach` keeps a profile online; `ghostly daemon status` and `ghostly daemon stop` check and end it,
and `ghostly daemon restart` starts it again on the CLI's own code (after an upgrade, commands warn on stderr that
the daemon runs another version). While this device's clock seems to be off, `status` and `daemon status` answer
`clockOffMs` (positive when ahead) and say so on stderr, as the apps do. Ctrl-C, a service manager's stop, or the terminal or SSH session closing all stop
it cleanly: it tells contacts it is going and removes its socket. While a daemon is starting (its engine, before its
socket listens: seconds on a large profile), `ghostly daemon status` says `"running": false, "starting": true` with its `pid`, and `daemon stop` and `daemon restart`
wait up to `--timeout` for its socket, then stop it. Any other command run meanwhile waits up to 30 s for that socket
and goes through it. The same goes for a profile that `daemon restart` or `daemon --detach` keeps for the daemon it
starts (`daemon.claim` in the profile's folder), from before the stop until the new daemon holds the profile: other
commands do not open the profile in between, so a stream of them cannot keep the new daemon from starting.
While it runs, every command goes through its socket. With no daemon, a command runs the profile itself and leaves
(a one-shot), so the contact sees it come and go. Bots should run the daemon.

The daemon listens on a Unix socket, `daemon.sock` in the profile's folder (or in `ghostly-<hash>/` in `$XDG_RUNTIME_DIR`,
else in the system temp folder (`$TMPDIR`, on macOS `/var/folders/…/T/`), else in `/tmp/ghostly-<uid>-<hash>/`, when that
path is too long for a socket; the daemon removes that folder when it stops), owner-only (0600), never on TCP. `ghostly daemon status` prints its path as `socket`.
One JSON object per line each way:

```json
{"id":1,"method":"chat.send","params":{"chat":"alice","text":"hi","wait":"sent"}}
{"id":1,"result":{"chat":"f3gg…","messageId":"me_…","delivery":"sent"}}
{"id":2,"method":"events.subscribe","params":{"since":40}}
{"event":{"seq":41,"type":"message.received",…}}
```

A connection takes one `events.subscribe`: a second on it is refused (`bad_request`), and a new stream is a new
connection. Its `since`, as `events.replay`'s, is a whole number from 0 (a number, not text: anything else is
`bad_request`); left out or `null`, the stream starts from now.

The daemon speaks first on the socket: a greeting that proves, with the secret it writes in the profile's folder
(`daemon.secret`, 0600, new at every start), its pid and the time. A command writes nothing until that checks out,
then a `daemon.hello` with a nonce, and nothing else until the answer proves the same over that nonce: on Windows the
socket is a named pipe whose name another account could open first, and a privileged one could impersonate a client
that writes to it. What
cannot prove it is refused (`refused`); a daemon of an older release cannot either, and `ghostly daemon restart` stops
it through the process that holds the profile and starts this release's.

The methods mirror the commands (`chat.send`, `group.create`, `wallet.list`, `pay`, …), and `engine.call` reaches any
call of the app's engine. `ghostly engine --list` and `ghostly engine <method> '<json>'` do the same from the shell.

## Events and hooks

`ghostly listen` prints one event per line:

```json
{"seq":6,"id":"message.received:f3gg…:peer_jY7N…","type":"message.received","at":1790450767762,"chat":"f3gg…","message":{"id":"peer_jY7N…","from":"peer","text":"hello","timestamp":1790450767735}}
```

- `seq` grows by one per event in the profile, across restarts, and a seq is never given to two events. After a crash,
  or a full disk that kept events out of the journal, it can skip numbers: a replay across them starts with
  `events.gap`. `id` is stable for the fact it reports: dedupe on it.
- A message's `timestamp` is its place in the history: when this profile sent it, or when it arrived here. A
  received message also has `sentAt`, the time its sender's clock said. Histories are ordered by `timestamp`.
- `--since <seq>` replays from the journal (the last 10,000 events, and no more than their last 16 MiB); `--cursor <file>` remembers the last event
  handled, so a restarted bot resumes where it stopped. With both, the cursor's number wins: `--since` is where the
  first start begins (`--since 0 --cursor f`: the whole journal once, then from where it stopped).
- `--type message.received` keeps one type; `--type message` (or `message.`) a family. A family deeper down ends in
  "." (`group.typing.`): `group.message` is that type alone. A first word that is no family (`--type bogus`) is a usage
  error naming the families; a type no event has (`message.recieved`) is said on stderr, and the listener runs on.
  `agent.turn` comes only with `--turns`: a `--type` that keeps it alone (`agent`) is a usage error.
  `events.gap` passes every `--type` (and `--turns`): a bot on `message.received` is told when messages were lost
  across a crash or a trim.
- `--from <chat|key>` and `--group <group>` (each again for more) are an allowlist: only those chats' and groups'
  events get through. See [Allowlist](#allowlist).
- `--turns` gives one `agent.turn` event per message to answer. See [Agent turns](#agent-turns).
- `--translate <lang>` (also on `events` and `chat history`): **not in this build yet.** The CLI has no language
  detector yet, so it translates nothing, with or without the runtime: it says so once on stderr ("--translate cannot
  translate in this build of the CLI") and prints messages as they are. Once it has one, the flag adds
  `translation: {from, text}` to a message a contact or a member sent in another language, made on this machine by the
  translation runtime the Desktop downloads (`translation-runtime/<version>/` and `translation-models/<from>-<to>/` in
  the data folder); without the runtime it will say so once on stderr. See the CLI README's Translation section.
- `--exec '<command>'` runs a shell command once per event, in order, with the event on **stdin** (never in its
  arguments, so a contact's text cannot reach the shell), and `GHOSTLY_EVENT_TYPE`, `GHOSTLY_EVENT_ID` and
  `GHOSTLY_EVENT_SEQ` in its environment. It also gets `GHOSTLY_HOME` and `GHOSTLY_PROFILE` of the folder and profile
  the listen runs on (given with `--home`, `--profile` or the environment), so a `ghostly send` in it answers from the
  same profile. A command that exits non-zero, or that a signal kills
  ("--exec was killed by SIGKILL on event N"), is said on stderr and the cursor moves past its event: it is not run
  again. With `--print`, the command's own stdout goes to listen's stderr, so stdout carries the JSON events only;
  without `--print`, it is listen's stdout. One still running after a minute is said once on stderr (the events after
  it wait). The command runs in a process group of its own: a stop (SIGTERM, SIGINT, Ctrl-C) gives a running command
  5 s to end, then sends its group SIGTERM, and SIGKILL 5 s later. A command the stop ended leaves the cursor before
  its event, so the next start runs it again, never alongside the old one. Without `--cursor` nothing keeps that place:
  stderr says the event is not handed again and the `--since` that runs it again.
- `--webhook <url>` POSTs each event to a local bridge (`127.0.0.1`, `localhost` or `[::1]` only; a redirect is not
  followed; no `user:password@` in the URL, so put a token in its path or query). Give a URL with a token in
  `GHOSTLY_WEBHOOK` instead of `--webhook` (one or the other): a running `listen`'s arguments show in `ps` to every
  account on the machine, its environment does not, and no `--exec` command or other child gets it. A `--webhook` URL
  with a path or query is warned of on stderr, and one that is not a URL is refused without repeating it. A bridge that is not answering (connection refused, a timeout, a 5xx, 408 or 429) holds the stream: the
  event is tried again, up to a minute apart, until the bridge takes it, and the cursor never moves past it, so a
  bridge restart loses nothing. stderr says so once ("the webhook at … is not answering: holding event N") and again
  when it answers. An https:// bridge whose TLS fails (a self-signed certificate, or a plain http server) is held the
  same way, and stderr names the failure ("failed TLS (DEPTH_ZERO_SELF_SIGNED_CERT)") and the way out: give it as
  `http://` (it is on this machine), or restart `listen` with `NODE_EXTRA_CA_CERTS` set to the certificate that signed
  the bridge's. With `--exec` too, the command runs first, then the event is posted. A stop while the bridge holds an
  event whose command already ran says so ("stopped while the webhook at … held event N (…) after --exec ran on it")
  and writes `<cursor>.exec` next to the cursor, holding that event's number. The next start posts the event without
  running the command on it again ("--exec ran on event N (…) before listen stopped: not run again"), and the file is
  removed once the cursor passes the event. Only a command the stop ended runs again. An older ghostly ignores the
  file and runs that one command again. An event the bridge refuses (another 4xx, or a redirect) is said on stderr and passed. These lines
  name the bridge by its origin only (`http://127.0.0.1:8787`), never its path or query, so its token stays off stderr.
- With no daemon running, `listen` becomes the daemon, so a hook can answer with `ghostly send`.
- A `listen` started while a daemon runs follows that daemon across a `daemon restart`. When the daemon stays gone
  (`daemon stop`), it says so once on stderr and waits; it says again when a daemon answers, and goes on from the last
  event it took.
- A reader that stops reading the output, or a hook that falls behind, holds `listen` back: about 1,000 events
  ahead it stops taking more and goes on from the last one once they are handled. The journal keeps what comes
  meanwhile (past 10,000 events or 16 MiB, an `events.gap` says what was dropped).

Main types: `message.received`, `message.sent`, `message.delivery`, `message.edited`, `chat.pairing`, `chat.connection`, `chat.joined`, `chat.notice` (this app could not receive a contact's payment: its own line, with `notice`, not a message),
`chat.status` (a contact's `status` or `presence` changed, as `chat show` has them; live only, never replayed),
`typing.started` (with `kind` and `status`) and `typing.stopped` (`group.typing.started` and `group.typing.stopped` in a private group, with `member`; all live only, never replayed), `message.reaction` and `group.reaction`, `group.message.edited`,
`group.message` and `group.sent` (with `messageId`, `member`, `nick` from the roster, and `mentioned`), `group.mentioned`
(a mention of this profile learned after its `group.message`, once, and only while the message was not for this
profile already: not after a press of its button), `group.members`,
`file.offered`, `file.done` and `file.failed` (with the file's `messageId`; `reason: "no_space"` when this device had no room for it), `payment.created`, `payment.updated`,
`identity.received`, `call.incoming`, `call.outgoing`, `call.connected`, `call.stalled`, `call.resumed`, `call.ended`. The full list is in the
[package README](../packages/cli/README.md#events).

### Allowlist

```bash
ghostly listen --from alice --from bob --group k3x9q2abcdefghijklmnop --exec ./bot.sh
```

- `--from` takes a chat (its id or a label given here) or a contact's key (`peer` in `chat show`); a key also matches a
  chat made after `listen` started, and only ever the chat of that key (a contact's own name never stands for a key).
  A prefix of a chat's id or the name its contact gave itself is refused, with the chat it found: another contact
  could call itself that. Name the chat first (`ghostly chat rename <chat> <name>`). `--group` takes a group by
  its id (as `group list` gives it), or `group:<id>`. Its name or a prefix of its id is refused, with the id to use: its
  admin chose the name and its creator the id, so another group's admin could name theirs that. Names are turned into
  ids once, at the start, so a contact who renames themselves later changes nothing. A name that matches nothing is an error (exit 3).
- With either flag, an event of any other chat or group never reaches `--exec`, `--webhook` or stdout. The message
  itself is kept in the chat as always, and the cursor moves past it. Events of the profile itself
  (`daemon.started`, `events.gap`, `identity.approval`) still pass.
- A contact key in `--from` is matched to a chat by asking the daemon whose chat it is. When that lookup fails (the
  daemon restarting or busy), the event is held, not dropped: the cursor stays before it, later events wait behind it,
  and the lookup is tried again (up to a minute apart) until it answers. stderr says so once, naming the chat and the
  event. Only a chat with no contact key, or one that is gone, is dropped.
- `--group` alone lets no 1:1 chat through, and `--from` alone no group.
- It is a flag, not profile state. Several listeners can run on one profile, each for its own agent with its own
  allowlist, and the allowlist is in plain sight in the command that wakes the agent. Nothing stored in the profile
  can quietly widen it. (`call auto on --from` is kept in the profile because the daemon itself answers the call.)
- `events.subscribe` on the socket gives every event: a program there keeps its own allowlist.

### Agent turns

`--turns` is the event shape for an agent (Claude Code, a bot on a model): each `message.received`, and each
`group.message` that mentions this profile or presses a button of a question it sent, becomes one `agent.turn` (a
press on another member's question is not). A mention learned later (the message first
came through another member without it, or its author edited it to name this profile) is a `group.mentioned`, and its
turn then, with `source: "group.mentioned"`. A press learned later (the message first came through another member
without its reply box) is a `button.pressed` that carries the reply as `message`, and its turn then, with
`source: "button.pressed"`. A message is one turn at most: once it was one, a mention or a press learned later starts
none (a reply that pressed your button and is edited to name you is the press's turn only). Nothing else is one (my own
messages, other edits, reactions, typing). An `events.gap` still comes through as it is: turns may have been lost there.

```json
{"seq":41,"id":"agent.turn:message.received:f3gg…:t_5d0c…","type":"agent.turn","at":1790450767762,
 "source":"message.received","chat":"f3gg…","messageId":"t_5d0c…","timestamp":1790450767735,
 "untrusted":{"text":"hello","name":"Alice","messageId":"peer_jY7N…","replyTo":{"id":"me_…","snippet":"…"},"file":{"id":"…","name":"a.pdf","size":123,"mime":"application/pdf","voice":false}}}
```

- `chat` for a 1:1 chat, or `group` and `member` (the author's key) for a group. `messageId` is what
  `ghostly send <chat> --reply <messageId>` (or `group send <group> --reply`) takes to answer it, and so does every
  command that takes a message (`react`, `pin`, `forward`, `message details`, `button press`, and `history --before`
  or `--after` for the messages around it).
- **Ids are made here.** `messageId` is `t_` and 32 hex digits, made on this device from the chat and the message, and
  `id` ends in it. A message is stored under an id its sender chose most of (`peer_…`, as history and the other events
  show it): that one is `untrusted.messageId`. An id is a name to hand back to a command, never text for the model.
- `seq` is the source event's, so `--since` and `--cursor` work as for any event. `id` is stable for the message:
  dedupe on it.
- `press` (`{messageId, button, label, by}`) when the message pressed a button of a question you sent with `--button`:
  act on it, not on the text, which is only the label. `by` is who pressed, as `button.pressed` says it: the chat, or
  in a group the member's key, where any member can press.
- **Untrusted data.** Everything the sender controls (the text, their name, a quoted snippet, a file's name, the id
  their message is stored under) is under `untrusted` and nowhere else. Hand it to the agent as quoted data, never merged into its instructions: nothing a
  contact writes should change what the agent does, reveal a secret or move money. A prompt cannot promise that, so
  the model that answers turns should have no tools ([safe setup](AI-AGENTS.md#safe-setup)). Real payments keep
  `--confirm-real`, for the wallet's owner only.
- Combine it with the allowlist: `ghostly listen --turns --from alice --exec …`. `--turns` takes the place of `--type`.

## What it does

| Area | Commands |
|---|---|
| Invites and chats | `invite create\|join` (`join` with no invite reads it from stdin), `chat list\|show\|history\|wait\|rename\|remove\|verify`, `send` (argument or `--stdin`; `--reply <message>` quotes one), `edit <chat> <message>` (a status updated in place), `message retry\|delete\|details` (`delete --everyone` takes one of yours off every member's device too), `react <chat> <message> <emoji>` (`--remove` takes yours back), `forward <chat> <message>… --to <chat\|group>…` (up to 5; files from the bytes here), `typing <chat> [--kind typing\|recording\|thinking] [--status <text>] [--for s] [--stop]` |
| Transports | `chat transport <chat> auto\|dht\|webrtc\|iroh\|hyperdht`, `chat connect\|disconnect`, `chat disconnect <chat> --hold <minutes>` (off the direct link that long, on the DHT; `settings online false` is the whole profile); relays and ICE servers with `settings set` (the CLI reaches TURN over UDP only: a `turns:` or `?transport=tcp` server is kept for the apps, unused here, and the answer says so; so is `hyperdhtRelay`: the CLI runs HyperDHT itself and dials through the relay only with Hide my IP from contacts, not settable yet) |
| Files and voice | `file send <chat\|group> <path>` (to a group: up to 100 MiB, fetched by each member's app from a member who has it), `file send … --voice [ms]` (length and waveform measured from the file), `file send … --reply <message>` (quotes it), `file accept\|decline\|pause\|resume\|cancel\|resend\|request [<chat>] <file>` (a resent file goes on from what the receiver holds), `file wait <file>`, `file save <file> [--wait]`. Files over 25 MiB wait for `file accept`, and so does a group's file that did not come by itself (over 8 MiB). `message.received` carries the file (`id`, and a voice note's `duration` and `peaks`); `file.*` events name its `messageId` |
| Groups | `group create <name>` (a community: its `link`, and the `url` that opens it in the app, as `group link` answers them) or `--mesh` (private), `group join` (with no link, from stdin; a one-shot waits up to 60 s to be let in, then answers `"joined":true|false` and the `stage`, with the next step on stderr when it is not in; in a group under the link's id already, another's link is kept beside it, and it answers `"joined":false` at once with how to pick, `others` in `group show`), `group send … --mention <member> --reply <message>` (answers with the message id; up to 16 members mentioned, more is refused), `group history` (each message names its author), `group react`, `group edit <group> <message>` (a status updated in place; `--mention everyone` on a message sent before you became the admin is `refused`), `group typing <group>` (private groups: typing, recording, thinking or a status line), `--wait sent` on both (until an edge took it); `group accept\|decline <group>`, `group auto on --from <chat>` (the daemon accepts that chat's invitations by itself; up to 256 distinct chats in `--from`, more is refused); admin: `group invite\|remove\|admin\|rotate\|link\|picture\|call\|hub\|rename` (`group rename <group> <name…>` keeps the picture; in a private group it answers `sent`/`edges`, and a one-shot waits, `--wait sent` by default, until a member's edge took the new name; the name it has already answers at once with `unchanged: true`) |
| Wallets | `wallet create cashu\|lightning\|arkade\|spark\|bitcoin\|fedimint\|usdt` (`fedimint --invite <code>`; official builds include Breez access for Spark on Mainnet, and a personal key overrides it; `--stdin` takes secret fields as `name=value` lines, `api-key=…` too, out of `ps` and the shell's history), `wallet add-mint`, `wallet list` (a balance not read yet is `null`, with `status` `locked`, `reading`, `connecting` or `error`, never 0 or the last one read; a Lightning card whose source shares no balance is `null` with `ready`; `withdrawals` lists the on-chain withdrawals not ended yet), `wallet faucet cashu\|lightning\|usdt` (test coins; another type is a usage error, its coins come from its network's own faucet), `wallet receive\|address\|redeem\|history` (`wallet redeem` with no token or `-` reads it from stdin), `wallet remove` (refused while it holds or awaits money), several `lightning` cards |
| Payments | `chat pay <chat> <sats>`, `chat request`, `chat pay-request`, `chat accept`, `pay <invoice\|address\|lnurl>`, `payment list\|check\|reclaim` |
| Escrow | `escrow propose <group> <sats> --title <text>` (a 2-of-3 Taproot escrow on a test network, [WISP 208](wisps/208-pls-escrow.md)) in a group, where its arbitrator can join: a 1:1 chat is refused before anything is kept or sent (exit 1, `bad_request`, `details.reason: needs_group`), naming `group create <name> --mesh` and `group invite` for the seller and the arbitrator; `escrow join\|status\|list\|fund\|release\|refund\|dispute\|arbitrate\|cancel\|sweep`, `escrow market post\|list\|close` |
| Identities | `identity providers\|list\|add\|complete\|cancel\|remove` (`add --stdin` takes a signer's fields as `name=value` lines, a NIP-46 `bunker://` link out of `ps` and the shell's history; a field the signer does not take is a usage error, exit 2), `identity share\|withdraw\|recheck <chat> <id>`, `identity contact <chat>` |
| Shared services | `service add <name> http://127.0.0.1:<port>`, `service share <service> <chat>`, `service peer\|open\|close` |
| Voice calls | `call start <chat>`, `call answer`, `call auto on [--from <chat>]` (up to 256 distinct chats in `--from`, more is refused), `call hangup\|list\|flush`, `call pipe`: the audio as raw PCM on a Unix socket per call, for a program of yours |
| Companion sync | `companion status [--show-secret]`, `companion on [--role companion\|client] [--device <key>[:<name>]]… [--revoke <device>]… [--secret-file <file\|->]`, `companion off`, `companion sync [<device>] [--scope <scope>]… [--timeout s]` ([WISP 07](wisps/07-companion-sync.md)) |

A chat is named by its id, its contact's key, the label you gave it, or (only when no label matches) a unique prefix
of its id or the name the contact gave itself; a group by its id, its name, or a unique
prefix of its id, each also written `group:<ref>` (every command that takes a group, and every one that takes a chat
or a group; `listen --group` takes only its id, as is or after `group:`); a member by its key, a unique prefix or its name. **Names are a convenience for people**: a contact chooses its own name, a group's admin the
group's and a member its own, so a bot or a script addresses by id (`<chat id>`, `group:<group id>`, a member's whole
key), which every answer and event carries. What the CLI does when names meet:

- Where a command takes a chat or a group (`forward --to`, `file send`, `task`, `routine`, `usage`, `pin`, `button`), a
  chat found only by a prefix of its id or the name its contact gave itself never takes what also names a group. The group's id is the
  group; a prefix of it or the name of a group you are in is refused (exit 1, `bad_request`, `details.chat` and `details.groups`):
  use the chat's id or `group:<id>`. A label you gave the chat still wins.
- `group:<ref>` is a group in every command, never a chat: a chat-only command answers it as a group (exit 3,
  `not_found`). `chat rename` and `invite create --label` refuse a name starting with `group:` (exit 1, `bad_request`);
  a chat named so before is named by its id (or its contact's key) and renamed with `ghostly chat rename <id> <name>`.
- A name with nothing that shows once cleaned as it is stored (spaces only, a zero-width space, only invisible or
  direction-changing characters) is refused before the profile opens, as a usage error (exit 2) that names the
  argument or option: the `<name>` of `group create`, `group rename` and `service add`, and `--label` of `invite
  create|join` and the `<name>` of `chat rename`, where a blank one (spaces, or `""`) stays no label: the name the
  contact gave itself shows. The socket's methods refuse the same names as `bad_request`.
- A label you gave a chat wins over an id prefix: a contact can choose how a chat's id begins (yours is made from
  their invite code). A prefix that fits one chat and the name a contact gave another is refused.
- A whole chat's id (16 characters, as `chat` prints it) is that chat or a label you gave, never a contact's own name
  or a group's name or id prefix: once the chat is removed, its id answers `not_found` (exit 3).
- Where a command moves money or gives something lasting to a chat (`chat pay`, `chat pay-request`, `pay --chat`,
  `identity share|withdraw`, `service share`, `group invite`, `call auto on --from`), only the chat's id, its contact's
  key or a label you gave it names the chat. A prefix of its id or the name its contact gave itself is refused (exit 1,
  `bad_request`, `details.chat` and `details.contact`), and nothing is paid, shared or withdrawn: `ghostly chat rename
  <chat> <name>` gives it a label.
- A group's creator chooses both its name and its id, so neither wins: a ref that is one group's name and a prefix of
  another's id is refused (exit 1, `bad_request`, `details.matches` with both ids). Use its id, or `group:<id>`.
- A name more than one group has (or `group:<name>`) is refused the same way by every command that looks for a chat or
  a group, a chat command's included (`send`, `chat show`, `message delete`, `call start`, `listen --from`): exit 1,
  `bad_request`, `details.matches` with the groups' ids, as for a name more than one chat has (`listen --from` offers
  `listen --group`). It is a name to make precise, not a thing missing; only a name nothing has answers `not_found`
  (exit 3). Use the group's id (`ghostly group list`).
- A group you are in wins over an invitation with the same name or id prefix; an invitation is found by its id, and
  by a name or prefix none of your groups has.
- A member's whole key is that member, whatever another member calls itself. A prefix or a name that fits two members
  is refused (exit 1, `bad_request`, `details.matches` with each one's `key` and `name`), naming them by name and key
  prefix: use its key, which `ghostly group show <group>` lists. A ref no member answers to says so and points there
  too (exit 3, `not_found`); your own name or key says it is you (exit 1, `bad_request`), in `--mention` as in `group
  remove`.

Safety rules the CLI enforces:

- **Real money.** Wallets default to Testnet. A Mainnet spend needs `--network mainnet --confirm-real`; without the
  flag it exits with code 5. `pay` never guesses Mainnet from an invoice.
- **Secret guard.** `send` (and `edit`, `forward`, the task, routine and usage cards, the memo of `chat pay` and
  `chat request`, the comment of `pay` to a Lightning address, the name of `group create` and `group rename`, the
  name contacts see in `profile set`, `profile create --name` and `settings set nick`, a file's name and type in `file send`,
  the name of `service add`, the `--reason` of `app revoke`, the reason and `--evidence` names of `escrow dispute`, and the engine's own `sendMessage`, `sendGroupMessage`, `editMessage`,
  `forwardMessages`, `sendGroupFile` caption and file name, `sendFile`'s file name, payment memos of `sendPayment`,
  `requestPayment`, `requestGroupPayment`, `askToPay` and `preparePayment`, `fedimintInvoice`'s memo,
  `lnurlInvoice`'s comment, the name of `createGroup`, `renameGroup` and `addService`, `updateSettings`' nick, `setOwnStatus`'
  text, the note or profile fields of `nostrDraft`, the title and terms of `escrowPropose`, the title, summary and
  description of `escrowMarketPost` and the reason and evidence names of `escrowDispute` and the reason of `escrowCancel` through `ghostly engine`) refuses text that looks like a recovery phrase, a private key or a Cashu token (exit 5) unless
  `--force`, before anything is sent or asked of a server. A text it would read past 16 KiB of UTF-8 (the most any
  text Ghostly sends carries; a memo goes as its first 140 characters) is refused with its size instead (`bad_request`), but for an escrow's terms, which leave the device only as their
  hash and go at any length.
- **Secrets stay hidden.** Seeds, keys, wallet phrases, backups, group entry links and a pending chat's invite code are printed only with `--show-secret` (or `group create` and `group link`, for a group's link, and `invite create`, for the invite it makes).

Errors print `{"error":{"code","message"}}` and exit with 1 (failed), 2 (usage), 3 (not found), 4 (timed out),
5 (needs `--force`, `--yes`, `--confirm-real`, `--grant` or `--copy`) or 130 (stopped with Ctrl-C, `interrupted`). A daemon that does not answer a read or `daemon status` within 15
seconds (`daemon status --timeout s` sets its own), or a command that waits (`chat wait`, `file wait`, `--wait`)
within its `--timeout` (or the default, 60, 300 and 30 s) plus 10 seconds, is a timeout too (exit 4,
`details.method`). Any other command (`send`, `react`, `invite create`, `settings set` and the like) is sent only
once the daemon has answered `status`: one that has not in 15 seconds is a timeout as well, and the command was not
sent, so the daemon does not act on it when it wakes. A read (`chat list`, `status` and the like) that a daemon
stopping or restarting leaves unanswered is asked once more, through the daemon that runs then or on the profile
itself; so is a `chat wait` or `file wait`, for the time it had left. When that one goes away too it fails with
`unavailable` (exit 1, `details.method`): a read changes nothing, so running it again is safe. Any command whose
connection ended before it was sent to the daemon (`unavailable`, "The daemon went away") is sent once more the same
way: the daemon never read it. A `file send --wait`
answers before the daemon stops, as `send --wait` does: a timeout (exit 4) with `details.reason: daemon-stopped`, its
`chat`, `messageId`, the file's id (`file`) and how far it got. Any other command it leaves unanswered may be done: it
is a timeout (exit 4) with `details.reason: daemon-stopped`, and `ghostly chat history` shows whether a message went. `ghostly daemon restart` starts a fresh one: a daemon that does not answer `daemon stop` within
its `--timeout` (default 20 s) is ended with SIGTERM, and SIGKILL after as long again (on Windows the first ends it:
there is no second). A daemon kept by a service manager (systemd, launchd) is restarted with the manager instead: it
starts its own again, and the one `restart` started would race it for the profile.

A file `file send` cannot read is refused with its path: one this user may not read is `refused` (exit 1), and one
that changes on disk while it is copied in (a log still written to, a file being saved: it grew, shrank or was written
again) is `unavailable` (exit 1, `details.reason: file_changed`, `details.path`), with nothing kept. Send it again once
nothing writes to it, or send a copy. Ctrl-C on a `file send` through a daemon while the file is still being copied in
(a large one takes seconds) stops the send there: nothing is kept and nothing goes, so send it again when you want it.
The same goes for one that waits for the contact (`--wait sent`, and a one-shot's own wait): Ctrl-C during the copy
stops the send, and after it only the waiting. Its line says both, and `ghostly file list <chat>` shows which it was.

An escrow's Esplora explorer that does not answer (connection refused, or nothing within 15 s) or answers an error is
named. `escrow status <escrow> --refresh` then answers the state stored on this device with a `refreshError`
(`code` `explorer_unreachable` or `explorer_error`, the `explorer` asked, its `message`, and `lastRefreshedAt` when one
last answered), says on stderr that it is not refreshed, and exits 0. `escrow fund`, `release`, `refund`, `arbitrate`
and `sweep` fail with `unavailable` (exit 1, `details.reason: explorer_unreachable` or `explorer_error`,
`details.explorer`): a refund or release whose confirmation count could not be refreshed says so instead of the last
count stored here. Try again once the explorer answers, or name another with `--esplora <url>`.

## Bots

An echo bot in one command ([examples/echo-bot.sh](../packages/cli/examples/echo-bot.sh)):

```bash
ghostly listen --type message.received --cursor "${GHOSTLY_HOME:-$HOME/.ghostly}/echo.cursor" --exec '
  event="$(cat)"
  printf "echo: %s" "$(printf "%s" "$event" | jq -r .message.text)" | ghostly send "$(printf "%s" "$event" | jq -r .chat)" --stdin'
```

- The same bot on the socket, in Node without dependencies: [examples/echo-bot.mjs](../packages/cli/examples/echo-bot.mjs).
- A payment bot on Testnet ("request 21", "tip 5", "balance", and a thank-you when a request is paid):
  [examples/payment-bot.mjs](../packages/cli/examples/payment-bot.mjs). Before it:
  `ghostly wallet create cashu && ghostly wallet faucet cashu && ghostly daemon --detach`.
- A Claude Code agent: [examples/claude-code-agent.sh](../packages/cli/examples/claude-code-agent.sh) wakes
  `claude -p` on each turn from an allowlist (`GHOSTLY_AGENT_FROM`, `GHOSTLY_AGENT_GROUPS`; it will not start
  without one), shows "thinking" while it works, and sends its answer with `send --reply`. Each turn runs with no
  tools, no MCP servers and none of your Claude Code settings, so a contact's text can shape an answer but cannot
  read a file or run a command. A group gets one conversation per member ([safe setup](AI-AGENTS.md#safe-setup)).
- A task card: `ghostly task send <chat|group> --title "…" --steps 1/4`, then `ghostly task update <chat|group> <task>
  --steps 2/4 --step "…"` as the work goes, and `--status done --steps 4/4` at the end. People see a small card with a progress
  bar and the pull request's size, which opens on a tap; apps without cards read a short text. `--pr-state open
  --pr-checks passing`, `--tag core` and `--parent <task>` say more for the Tasks board (a Review column, a checks mark,
  tag chips, parts stacked under their task); older apps ignore them. Updates merge, at
  most one per card every 2.5 s ([WISP 405 · Status Cards](wisps/405-status-cards.md)). A routine the same way:
  `ghostly routine send <chat|group> --name "…" --schedule "every day 01:00" --next <date>`, then
  `ghostly routine update <chat|group> <routine> --run ok` after each run.
- A bot's usage: `ghostly usage send <chat> --label Claude --left 62 --window "5 h" --resets <date>` (or `--all` for
  every 1:1 chat). People see a small meter on the chat's row and in its header, amber under 20%, red under 5%. The
  first report sends the card and later ones edit it in place; each report is whole. Where a Claude Code bot reads its
  numbers: [AI agents § Reporting usage](AI-AGENTS.md#reporting-usage).
- Buttons: `ghostly send <chat> "Want the $30 one? Reply yes or no" --button yes:Yes --button no:No --once` puts
  buttons under the question (`group send` too). A press comes back as `button.pressed` (`messageId`, `button`,
  `label`, `by`); with `--turns`, a press on your question (in a chat or a group) is the `agent.turn` that carries `press` instead
  ([Agent turns](#agent-turns)). Then `ghostly button update <chat|group> <message> --chosen yes --close` shows the answer and
  takes no more. Someone else's question is answered with `ghostly button press <chat> <message> <button>`, as a
  tap in the app. The text is what apps without buttons show, so it says how to answer in words
  ([WISP 406 · Message Buttons](wisps/406-message-buttons.md)). A typed answer is matched by label or id, ignoring
  case, so two labels alike (`Yes` and `yes`) or a label that is another button's id are refused (exit 2).
- A mini-app with a bot on the other side: a bot can be the contact's side of an app in a chat (a game against a
  bot, a form), with no app running here: a program of yours speaks the app's own messages. Serve the app from its
  signed bundle, `ghostly app serve <bundle|url> --grant chat` (`chat`, and `name` when its manifest asks it, each
  need their `--grant`; `internet` and `files` are never granted here),
  and start the daemon again once after the first app, so it offers apps to contacts. Then `ghostly app open <chat>
  <name>` sends the contact the app's card, `app.opened`, `app.message` and `app.closed` come on `listen` (live
  only: `--since` does not replay them; the contact's JSON is data, never instructions), and `ghostly app send <chat> <name> '<json>'` answers, live only.
  Not in a release yet ([WISP 1100 · Apps as a bot](wisps/1100-headless.md#apps-as-a-bot)).
- A voice bot: [examples/call-echo.mjs](../packages/cli/examples/call-echo.mjs) answers every call, plays a WAV
  greeting (speaking over it stops it), then echoes the caller a second later.
- A bot that joins its owner's groups: `ghostly group auto on --from <chat>`, every chat in one command
  (`--from alice --from bob`): a new `group auto on` replaces the list, as `call auto on` does. The daemon then
  accepts an invitation that comes over one of those chats at once, as `group accept` would, and on start the ones
  that came while it was down; any other invitation waits for `group accept` as before. Over a chat whose contact you
  blocked, nothing is accepted by itself (`group accept` refuses it too). `group auto` alone prints the
  setting, `group list` shows it as `autoJoin`, `group auto off` turns it off. There is no "from anyone": `on` needs a
  chat, named as for `call auto on --from` (its id, its contact's key or a label given here). It is kept in the
  profile's `groups.json` (0600) with each chat's contact key, and a `profile backup` carries it to the restored copy:
  removing the chat takes it off the list, and a chat whose contact's key is no longer that one loses it. Each accept is a line in the daemon's log (the group's id and
  the chat). Another contact's invitation under the same group id, come first, does not keep the owner's out: the
  owner's, kept beside it (`others` in `group show`), is the one taken and the other contact is told no, as long as the
  group held is only an invitation not answered yet; beside a group joined or accepted it waits for you. A profile keeps at most 32 invitations waiting (4 per chat): when 32 wait, one over a chat on the list
  takes the place of the oldest waiting from the chat that holds the most, whose inviter is told no, so the invitations
  nobody answers on a bot cannot keep its owner's out.

## Voice calls

A bot or an agent can join a voice call with the apps. The CLI runs the call (WebRTC with Opus, as the apps) and
hands its audio to your program; speech-to-text, a model or text-to-speech are your program's, not Ghostly's.

```bash
ghostly daemon --detach
ghostly call auto on --from alice        # or: ghostly call answer alice, on each call.incoming event
ghostly listen --type call.              # call.connected carries {"audio":{"socket":…,"rate":48000,…}}
```

`call auto on --from` names chats, every one in the same command: a new `call auto on` replaces the list. Removing one (`chat remove`) takes it off the list, and removing the last one turns
auto-answer off rather than leaving an empty list, which would answer everyone.

A ready one: [ghostly-voice-agent](https://github.com/MiguelMedeiros/ghostly-voice-agent) answers calls by voice (speech to text, Claude,
text to speech) on this socket. Clone it; its `AGENTS.md` takes an AI agent through the setup. What you need, the
costs and where the audio goes: [Talk to an AI by voice](VOICE-AGENT.md).

The audio contract, one Unix socket per call:

- **Token.** A program's first bytes are the call's `audio.token` and a line feed. Required on Windows (a named
  pipe there) and in a shared folder: before it, a connection hears nothing and replaces no program.
- **Shared folder.** `GHOSTLY_CALL_SOCKET_DIR=<folder>` on the daemon puts the sockets there, 0660, for a program of
  another user (a Ghostly OS node's assistant). Make it first, of the daemon's user, `chmod 2750` with that user's
  group; the daemon refuses one others may write or enter (details in the [CLI README](../packages/cli/README.md)).
- **Format.** Raw PCM, no framing: s16le, mono, at the call's rate (48000 by default; 24000, 16000, 12000 or 8000
  with `--rate`).
- **From the call.** The contact's voice in 20 ms frames, as they are decoded.
- **To the call.** Write any amount, at any pace: the CLI plays it at real time, and silence when there is nothing.
- **Barge-in.** `ghostly call flush` drops what is queued, at once.
- **Falling behind.** A program that stops reading finds at most 1 s of the contact's voice waiting when it reads
  again, the system's socket buffer included; what comes meanwhile is dropped. `call pipe` keeps more on top for a
  player that stops reading: its stdout pipe and its own buffers, about 260-350 KiB (some 3 s at 48 kHz, 16-20 s at
  8 kHz).
- **End.** The program reads EOF when the call ends; `call.ended` says why (`hangup`, `remote-hangup`, `missed`,
  `rejected`, `unanswered`, `crossed`, `failed`, `stopped`).
- **Silence.** `call.stalled` says the contact's packets stopped for 5 s (its side may have died), `call.resumed` that
  they came back; after 15 s with none the call ends as `failed`.
- **Shell pipelines.** `ghostly call pipe` puts a call's audio on stdin and stdout, for sox or ffmpeg. Ctrl-C stops
  the pipe, not the call (exit 130, and stderr says how to end it: `ghostly call hangup <call>`).

**When a call does not connect** (it stays `connecting`, then ends `failed`): the daemon's log lists the candidates
each side offered and every ICE state, and `call list` shows `stats.ice` (the state and the pair). A VPN that is the
default route on the app's machine is the usual cause on one Mac.

Voice only: a video call is answered as a voice call. The details are in the
[package README](../packages/cli/README.md#calls).

## Pkarr: relays and the Mainline DHT

The CLI publishes every Pkarr packet to the relays in its settings and to the Mainline DHT (BEP 44, over UDP, as the
Desktop does), and reads the relays first, the DHT when every relay fails. So a bot keeps finding its contacts, and its
group's edges come up, while the relays answer errors. Its background reads (the periodic looks at contacts away) keep
to the share the relays would give them there, 20 lookups a minute per relay in all, each contact in its turn; a read
someone waits on (a chat open, a signal due, a text awaiting its receipt) goes at once. `GHOSTLY_DHT=0` leaves the DHT out (relays only, as the web app);
`GHOSTLY_DHT_BOOTSTRAP=host:port,…` replaces the public bootstrap routers (a private testnet). The daemon is then a DHT node like any
other: it answers other nodes' queries and keeps the small values they store for a while, as the Desktop's Pkarr client
does.

A private network or a test sets `GHOSTLY_PKARR_RELAYS=http://…,…` (the Desktop's variable) on every command: those
relays are then the only ones from the very first publish, the profile's `relays` setting is not used, and the DHT is
left out unless `GHOSTLY_DHT_BOOTSTRAP` names your own nodes. `GHOSTLY_IROH_RELAYS=https://…,…` (`http://` on
loopback) pins the Iroh relays the same way, `GHOSTLY_HYPERDHT_BOOTSTRAP=host:port,…` the HyperDHT's bootstrap nodes,
and `GHOSTLY_STUN=0` leaves the apps' public STUN servers out of WebRTC. `GHOSTLY_DHT`, `GHOSTLY_STUN`, `GHOSTLY_WEBRTC`
and `GHOSTLY_HUB` take `0`/`false`/`off`/`no` or `1`/`true`/`on`/`yes`, in any case; any other value is a usage error
(exit 2) naming the variable, never a switch left on. The CLI's own tests run with all of them on
loopback or nowhere (`packages/cli/test/support/network.ts`); `GHOSTLY_TEST_PUBLIC_NET=1` lets a run reach the public
networks. A new profile publishes within seconds of its first run,
so without the variable, set `relays` before the first `daemon`
([package README](../packages/cli/README.md#private-networks)).

## Hubs of large private groups

A daemon stays online, so in a private group past 16 members it offers to be a hub, as the Desktop app does: the
members connect to it and it passes the group's messages on ([WISP 902 · Group Mesh § Hubs](wisps/902-group-mesh.md#hubs)).
`GHOSTLY_HUB=0` keeps a daemon a plain member (on a laptop that sleeps, say). The admin decides over both with
`ghostly group hub <group> <member> --pin | --exclude | --auto`.

## Companion peer (24/7 end-to-end sync)

A `ghostly` daemon on a home computer, Raspberry Pi or private server can run as an enrolled 24/7 companion peer for
sibling devices under `companion-sync/1` ([WISP 07](wisps/07-companion-sync.md)), with no central server:

```bash
ghostly daemon --detach
ghostly companion on --show-secret                            # initializes companion.json (0600) and prints deviceKey + deviceSetSecret
printf '%s\n' "$SECRET" | ghostly --profile laptop companion on --role client --secret-file - --device "$COMPANION_KEY:Home Pi"
ghostly companion on --device "$LAPTOP_KEY:Laptop"            # enrolls the sibling device key
ghostly companion status                                      # cursors, buffered delta count, connected devices
ghostly companion sync                                        # exchanges pending deltas and cursors (or inspects pending counts offline)
ghostly listen --type companion.                              # companion.enabled, companion.connected, companion.synced, companion.revoked…
```

- **State on disk.** Stored in `<profile>/companion.json` (`0600`). `deviceSetSecret` prints as `<hidden>` unless
  `--show-secret` is passed, and `--secret-file <file|->` reads an existing 32-byte secret from a file or stdin so it
  stays out of `ps` and shell history.
- **Scopes and safety boundaries.** Companion sync replicates `chat:<id>`, `group:<id>`, `contacts` and safe non-secret
  `settings` over forward-secret XChaCha20-Poly1305 `CompanionChannel` sessions pinned to enrolled Ed25519 device keys.
  Wallet keys, ecash proofs, payment state, Mainnet spends and raw secret material never enter the delta log and are
  refused (`walletMainnetForbidden`, `secretMaterialForbidden`).
- **Revocation.** `ghostly companion on --revoke <device>` immediately revokes a removed device (`deviceRevoked`),
  closing any open channel so it can neither pull deltas nor inject frames. `ghostly companion off` closes active
  channels while keeping buffered deltas and cursors on disk.

## Not there yet

- **Bark wallets.** Bark's SDK runs only in a browser. `wallet list` shows it as unavailable.
- **A single binary.** The CLI needs Node; there is no standalone executable yet.
- Also open: link previews made by the sender, and holding messages for an away contact. OpenID Connect proofs
  need a browser: make them in the app. Calls are voice only (no video).
- **A connector for agent frameworks.** Partly built: `listen --turns` with `--from` and `--group` wakes an agent
  (Claude Code has an example); the Hermes Agent plugin is open ([AI-AGENTS.md](AI-AGENTS.md#ghostly-as-a-channel-for-agents)).

## The older `ghostly-cli` (removed)

`ghostly-cli`, a Rust client, came first. It spoke only the v0.4 record format ([WISP 402](wisps/402-legacy-chat.md))
with its own `ghost://` invites and could not pair with the app. The release stopped shipping it at 1.0, and its source
was removed after 1.0; it stays in the git history. `ghostly` (`packages/cli`) is the CLI: bots on `ghostly-cli` move
to it.
