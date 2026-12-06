# Experimental native transport increment

> **Revision 0.2 of the chat family (2026-09-25).** The transports here are layer 1 of the one chat ([400](400-chat.md)); the DHT underneath is its rendezvous and floor ([100](100-transports.md#the-dht-floor-upgrade-and-downgrade-revision-02)). "No DHT message fallback" below is about the **Allow fallback** toggle between adapters: that toggle never picks the DHT. When no adapter connects, the chat falls to DHT text regardless of the toggle, as it already does after a drop, unless the contact refuses DHT text.

> **State on `dev` (2026-09-26):**
>
> - Web app and extension: Iroh relay-only, on by default through n0's relays (#225); HyperDHT only through a HyperDHT relay the person sets (#231). A web chat reaches a Desktop over relayed Iroh (#270).
> - First contact: native descriptors travel in the layer-0 capability record, so two Desktop apps go live on Iroh or HyperDHT with no WebRTC first (#209, #229, #235, #244).
> - Desktop reads the Mainline DHT directly (#289).
> - Files, payments and shared services run on every transport; calls signal on the session and carry media on a WebRTC connection of their own (#207).
>
> The sections below describe the 2026-09-20 increment; where they say otherwise, this note wins.

Implemented locally on 2026-09-20, after the [paired-chat base](PAIRED-CHAT-INCREMENT.md). All WISPs remain Draft. This is the exact bounded implementation profile, not full conformance to every candidate requirement in WISPs 100 to 103.

## What runs

The same `GhostLink`, participation proofs, chat framing, IndexedDB history, receipt handling and outbox now run over `webrtc/1`, `iroh/1` and `hyperdht/1`. Native adapters are injected by the desktop host. In this increment, browser and extension hosts injected neither native adapter and advertised only available WebRTC; relay-only browser adapters came later (note above).

In this increment, the product's **initial pairing used WebRTC**. Once both people confirm, native descriptors are exchanged inside the authenticated session and saved locally. Later native reconnects use those descriptors; they do not need a fresh WebRTC connection or new invite. Headless integration tests explicitly provision initial native descriptors as fixtures rather than claiming a new public invite format.

Each adapter gets a separate random, persistent seed per conversation, distinct from the participation seed and the other transport's seed. Switching adapters leaves the conversation ID, participation pins, message IDs and history untouched. There is a controlled close/reconnect and fresh authentication, not seamless migration of an in-flight stream.

## Real transport bindings

- **Iroh 1.2.0:** native Rust endpoint, ALPN `ghostly/paired-chat/1`, one bidirectional QUIC application stream. The adapter obtains both actual endpoint IDs and a 32-byte TLS exporter using label `EXPORTER-Ghostly-paired-chat-v1` and the ALPN bytes as context. Endpoint IDs are sorted in the transcript. The exporter differs on reconnect and agrees on both sides of one connection. [Upstream Connection API](https://docs.rs/iroh/1.2.0/iroh/endpoint/struct.Connection.html).
- **HyperDHT 6.36.0:** native UDP discovery/hole punching and NoiseSecretStream. The adapter obtains the stream's actual local/remote public keys and its 64-byte `handshakeHash`; it does not accept a hash supplied by an application message. [Upstream HyperDHT API](https://github.com/holepunchto/hyperdht#serveronconnection-socket).
- Existing WebRTC continues to bind the actual DTLS fingerprints. Native adapters do not fabricate DTLS fingerprints or reuse them as native channel bindings.

For native sessions the canonical signed transcript uses `[transportId, sortedEndpointIds, connectionContextHex]` in the binding slot, and the actual selected transport in the selection tuple. Both ordered offers, fresh nonces, rendezvous keys and `chat/1` remain signed. Participation pins are checked before application messages. A proof from another channel, endpoint, transport or rendezvous does not verify.

Both native streams use a 4-byte big-endian length and a nonempty UTF-8 frame of at most 60 KiB. HyperDHT exchanges the fixed application preface in both directions; the Iroh initiator writes that preface to make its stream visible to the accepter. Application text retains the existing 16 KiB limit. Native bridge queues and unfinished connections are bounded; closing a channel leaves unacknowledged messages uncertain.

## Agreement and fallback

Available adapters are ordered by local preference, then the fixed fallback order. Disabling **Allow fallback** offers only the selected available adapter. The intersection is ranked symmetrically by the sum of its positions in both offers, breaking ties in `iroh/1`, `hyperdht/1`, `webrtc/1` order. This differs from the coordinator proposal still under review in WISP 100; it is the implemented experimental rule.

An empty intersection fails explicitly. Both sessions recompute the ranking. A lower-ranked active transport needs both peers' authenticated `transport-fallback/1` capability; there is no DHT message fallback. The selected adapter can differ from one person's preference, and the panel reports the actual connection separately from the preference control. A control-plane acknowledgement on the established authenticated session coordinates an intentional reconnect; the replacement session independently authenticates its channel and offers.

Iroh uses its N0 preset and HyperDHT its upstream default discovery. **The fallback toggle controls the choice of adapter, not relay-versus-direct routing inside an adapter.** This increment has no separate relay prohibition, address-class policy, anonymity mode or external identity requirement. Those broader draft policies are not claimed as implemented.

## Live switch and the chat's transport lines

A switch on an open session (`transport-switch/1`) moves the conversation without reconnecting it:

- **Choosing per chat.** The chat's Connection menu (the panel of the header's one connection control, beside the contact's key) sets the chat's preference, which is kept for the next reconnect. It offers only transports this app runs and the contact's app announced on this link, and shows the rest disabled with the reason. "Automatic" clears the chat's preference and drops this side's switch intent to 0. The contact's explicit choice then wins; without one, the current transport is kept while both policies allow it. No preference can add an adapter this runtime lacks, and nothing bridges.
- **Nothing lost or doubled.** Once the replacement session is ready, the old channel stays open for `SWITCH_RETIRE_MS` (3 s) before it closes. The contact swaps a round trip later, and seeing its current channel close first would make it drop the whole session. Meanwhile only the contact's texts (`paired-message`), reactions (`paired-reaction`), pins (`paired-pin`) and edits (`paired-edit`, a deletion for everyone included) are read on it, with the receipts of each (`paired-received`, `paired-reacted`, `paired-pinned`, `paired-edited`), and the `files/3` frames (WISP 501: a cancel, a pause, a file's check), and every `group-*` frame (WISP 900) while both said groups (a group edge's or a contact's: a message, a reaction, an edit, a pin, a commit, a sync...; the group's own checks take each once, whichever session it came on), and the receipt of one read there goes on the new channel (a file's answer too): the contact sends on the old one until it swaps too. Until revision 2026-11-10 nothing was read on it, and a text or a receipt sent within some 100 ms of the move was lost (two web apps on Automatic, which since 2026-11-08 move from Iroh to WebRTC right after each return: 1 or 2 texts each way in 160). Until revision 2026-11-11 only texts and their receipts were: a reaction or a pin sent then came again only after its 30 s resend. Until a second revision that day, no `files/3` frame was: a file's cancel said then reached the receiver only when its 30 s idle `accept` was answered. Until revision 2026-12-06 no `group-*` frame was: a member's message, reaction, edit or pin sent on a group's edge as it moved showed only once a later catch-up brought it. Frames cut short on the old channel are healed at once: unconfirmed messages go again over the new channel under the same ids (the receiver acknowledges a repeated id without showing it twice), payments are replayed, and a file in flight carries on. `PairedFiles.rebind` sends again the one frame awaiting its acknowledgement, and a receiver acknowledges a repeated start, last chunk or end without applying it twice.
- **A newer choice before the dial.** A move back to WebRTC waits for the WebRTC session it left to retire (`SWITCH_RETIRE_MS`) before its offer goes. A choice made by either side in that wait replaces the move: the coordinator drops the plan, tells the contact with `paired-switch-keep` (the contact, whose policies no longer name that target, says nothing about it), and plans what the newer policies call for, or nothing when that is where the chat is. Before, the move ran and the chat then moved again: two needless switches. A move already dialling still goes on, and the newer choice is planned once it ended. So does a move with a contact whose `paired-policy` frame does not carry `replaces: true` (beside `policy`, which older apps parse alone): an app before 1.1.5 reads any `paired-switch-keep` as a target missed and would say the chat was kept on its transport (or, with Fallback off, hold the dropped plan until it timed out). 1.1.5 reads it right but does not say so, and gets the move then the newer choice.
- **A switch that cannot connect.** With fallback allowed on both sides, the session stays on its transport. Both sides are told (`onTransportSwitchFailed`); the side that dialled also knows why. Without fallback, the existing `paired-switch-failed` path applies.
- **DHT only** is one of the menu's choices, on every app (WISP 400). It travels as the DHT envelope's `mode`, not in `paired-policy`: either side choosing it keeps both off the live link, and both must leave it to go live again. Choosing any other entry while on DHT only leaves it first.
- **After a drop.** A plan cut short by a drop ends with the session it meant to move; its dial does not go on. The redial tries first the transport a standing explicit choice names (`TransportSwitch.chosenTarget`), and the new session agrees again from scratch (`begin(context, actual, migrated)`: only a session a plan dialled settles that plan). Both sides end on the same transport whoever dials ([WISP 100](100-transports.md#background-retry-and-upgrade)).
- **Who chose.** A contact's explicit choice is read from a rise in the switch intent of the `paired-policy` frame it already sends. Nothing new goes on the wire.
- **How often.** A receiver reads at most 30 `paired-policy` frames a minute from the contact (one it ignores is not counted); past that it keeps only the newest and reads it once the minute has room. A choice, a retry or a session's start each send one, so a person switching is never held back, and every policy read may plan a move the coordinator dials. Moving back and forth as fast as the chat goes is one policy per move, about 20 a minute (a move back to the transport just left waits for its old session to retire, 3 s); before revision 2026-11-17 the limit was 10, and the 11th move in a minute waited for it, 50 s when the side that chose coordinates (4 of 50 back-to-back moves between two CLIs). The coordinator has one native dial for a switch in flight per transport: a dial cannot be stopped once it started, so a plan cancelled while it runs leaves it to end at its own timeout, and the next plan's dial on that transport waits for it (revision 2026-10-20). Before, a contact proposing a move and failing it, over and over, had the coordinator start one dial per plan, to addresses the contact named, with no wait between. It reads at most 60 `paired-rtc` frames (the WebRTC signals of a move, on the session) a minute from the contact, counted before their signature is checked, and drops the rest (revision 2026-11-06): each offer taken builds a new WebRTC connection, and a move takes one or two, so a person's busiest minute stays under half of it.

Each side derives the chat's transport rows from its own engine events (`packages/browser/src/engine/transportLog.ts`), by the rules of WISP 400 § Transport rows:

- the first connection, and afterwards only a change of transport (an app restart or a drop under 5 minutes on the same transport adds nothing);
- a switch and why: you, the contact, the old transport dropped, or the apps on their own. Only a live session moving without a drop is credited to someone's choice. Coming back after a drop is the app reconnecting ("Switched to Iroh: WebRTC dropped", or "Reconnected over Iroh after 6 min" after a long outage), even when it lands on a transport someone chose;
- every choice: a transport ("You chose Iroh", which becomes "You switched to Iroh" when the session moves), back to automatic, DHT only by you or the contact, and the way out ("Left DHT only · connecting live");
- a failed switch, and the transport it stayed on.

The UI shows rows with no message between them as one row, the latest, listing the others in its details. Every event, drops, app starts, failed attempts and the round trip included, goes to the connection history (`StoredLink.transportHistory`, the last 200), shown in the connection panel. The round trip comes from the existing liveness ping, with one extra ping at the open, not counted as missed. The rows live on the link (`StoredLink.transportLog`, the last 50), not among the messages. So they are never sent, never counted as unread and never the chat's preview, and they go when the chat goes. Rows stored by older rules are compacted on load. The app has no disappearing-message timer; if one comes, the rows follow it.

## Native packaging and lifecycle

Iroh is linked into the Rust app. HyperDHT runs in a fixed packaged Node process, reached through private stdin/stdout pipes, with no localhost administration server. The main window alone can invoke the transport commands; contact service windows remain denied. No arbitrary executable/module/path is accepted from a peer or UI command. Node options/module-path injection is removed from the child's environment; seeds travel through stdin rather than process arguments.

`node tools/scripts/prepare-native-runtime.mjs` installs the separate locked dependency graph, copies the build host's Node executable and packages the runtime. Generated files are ignored under `apps/desktop/native-runtime`; dependency versions remain in the checked-in lockfile. The local tested bundle is macOS arm64. Cross-architecture packaging and signed release distribution need their own platform validation; a successful local app is not evidence for Windows/Linux/mobile release support. The bundled runtime adds approximately 137 MiB before app packaging in this environment.

Each runtime limits native endpoints to eight per adapter and two admitted channels per endpoint. Iroh descriptors keep at most eight addresses, prioritizing IPv4 so temporary IPv6 addresses cannot displace every LAN route. Startup/dial timeouts surface failure. A lost native runtime closes its channels and is removed from runtime availability; uncertain messages are queued and sent again once a channel is back ([automatic resend](PAIRED-CHAT-INCREMENT.md#automatic-resend)).

## Reproducible validation

```sh
cargo build -p ghostly-transports --example iroh-peer
cargo test -p ghostly -p ghostly-transports
TEST_NATIVE=1 npm run test -w @ghostly/browser -- irohInterop nativeMigration
npm test
npm run typecheck
npm run lint
```

The native integration tests use real QUIC endpoints in separate Rust processes, real HyperDHT/Noise endpoints with a three-node local UDP testnet, the shared `GhostLink`, and IndexedDB transactions through fake-indexeddb. They exercise confirmation, lost receipts, reconnect, retry with the same message ID, receiver deduplication and Iroh → HyperDHT → Iroh switching. These are real transport tests with controlled discovery/storage, not independent implementations of the application authentication profile.

Manual validation in two separate Tauri bundles used the public default infrastructure: WebRTC pairing, Iroh without fallback, bidirectional messages/receipts, app restart, HyperDHT without fallback and bidirectional messages/receipts, all within the same conversation.

## Deliberate limits

This increment exposed only paired text chat on these adapters; files, payments, shared services and call signals followed (note above). External proofs and groups are not part of this profile. Existing legacy features remain separate. Bootstrap credentials are still retained; signed discovery and pinned participation prevent invite reuse from impersonating the paired participant but do not prevent DHT suppression or erase old records. Receipts mean remote local persistence; device loss and deleted history limit deduplication. No distributed exactly-once, global revocation, erasure, independent crypto audit or uninterrupted hot migration is claimed.
