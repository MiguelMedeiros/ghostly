# WISP 07: Companion Peer Sync

| Field | Value |
|---|---|
| Candidate number | 07; pending catalogue acceptance, not an official assignment |
| Status | Draft |
| Document kind | Contract |
| Editors | Ghostly contributors; maintainer review pending |
| Dependencies | [01](01-ghost-core.md), [02](02-peer-keys.md), [03](03-capabilities.md), [04](04-profiles.md), [06](06-devices.md), [200](200-payments.md), [400](400-chat.md), [401](401-paired-chat.md), [4xx-ratchet](4xx-ratchet.md), [900](900-group-sessions.md), [1000](1000-storage.md), [1100](1100-headless.md) |
| Implementation | Since 1.15: the `companion-sync/1` channel, mutual authentication, XChaCha20-Poly1305 framing, monotonic per-scope delta log, cursor catch-up, revocation check and Mainnet wallet refusal in core (`packages/core/src/companionSync.ts`); the CLI daemon's companion mode, `ghostly companion on/off/status/sync` (`packages/cli/src/companion.ts`); the app's pairing and catch-up, Profile, Companion sync (`packages/browser/src/engine/companionPeer.ts`, `apps/ui/src/components/devices/CompanionSyncSection.tsx`) |
| Summary | Run your own headless Ghostly on a home computer, Pi or server as an always-on encrypted companion for your desktop and phone, with no central server. |
| Availability | Available |
| Notes | The companion is a CLI daemon; the apps pair with it from Profile, Companion sync, and catch up chats, groups, edits, deletions, reactions, pins, contacts and read marks when they reconnect. Mainnet wallet keys and spends never sync or auto-authorize. |

> This is a review draft. Candidate numbers and new wire formats are not registered standards. Normative language describes a candidate requirement, not a shipped guarantee. See the [catalogue](README.md), [implementation evidence](IMPLEMENTATION.md), and [interoperability plan](INTEROP.md).

Number note: legacy reader paths once used `07` for Iroh (now [102](102-iroh.md)). Per the [numbering map](NUMBERING.md), the current number takes precedence, as for [04](04-profiles.md), [05](05-backups.md) and [06](06-devices.md).

## Purpose

A profile enrolled across a desktop and a phone ([06](06-devices.md)) has one active device at a time and moves state only while both devices are online together, with a settle pause of about 30 seconds on each switch. While every interactive device is asleep or offline, delivery without S3 hold ([404](404-store-and-forward.md)) falls back to the DHT floor (256 bytes, 5-minute TTL). Many users already run the headless CLI ([1100](1100-headless.md)) on a home Mac, Raspberry Pi or private server. This contract, `companion-sync/1`, lets that user-owned CLI daemon act as an enrolled 24/7 end-to-end companion peer for the same profile: receiving encrypted 1:1 and group traffic while interactive devices are away, and converging chat, group, contact and setting deltas with Desktop and Mobile on reconnect without any central Ghostly server.

## Composition with WISP 06 and single-writer boundaries

`companion-sync/1` composes directly on top of the device set and derived device links of [06](06-devices.md) rather than introducing server accounts or uncoordinated multi-writer keys:

1. **Enrolled identity under `D`.** Every client device and the companion peer hold their own non-exported 32-byte Ed25519 device signing key (`Signer`) and the profile's 32-byte device-set secret `D` (up to 5 total entries in a companion-enabled roster: up to 4 interactive devices from [06](06-devices.md) plus 1 companion peer, or a companion occupying an enrolled slot). Any pair of enrolled peers derives its rendezvous and sealing keys through `deviceLinkParams(D, ownKey, peerKey)` with `trustOnFirstUse: false`.
2. **Single-writer state stays turn-governed.** State whose wire counters or proofs forbid two concurrent writers is never split across two live writers:
   - **1:1 stored-path ratchets ([4xx-ratchet](4xx-ratchet.md)) and live participation sessions:** only the peer holding the active turn lease advances sending chains or signs floor packets. What `companion-sync/1` replicates across devices is the decrypted, canonicalized logical history and read/reaction/edit metadata (`chat:<linkId>`), never raw `RatchetState` or participation seeds.
   - **Group admin commits and door duty ([902](902-group-mesh.md), [903](903-group-community.md)):** signing group membership commits requires holding the active turn lease (`singleWriterProtected`), preventing epoch forks. Group messages, reactions, reads, metadata and verified checkpoints replicate as `group:<groupId>` deltas.
   - **Wallets ([200](200-payments.md)):** wallet seeds, ecash proofs, channel states and Mainnet keys never enter the delta log, and a companion never auto-authorizes a Mainnet or unattended spend.

## Authenticated companion channel (`companion-sync/1`)

Peers negotiate capability `companion-sync/1` over an authenticated device link whose transport session provides a 32-byte `transcriptHash` (64 lowercase hex digits). All signed tuples and AEAD headers are UTF-8 bytes of RFC 8785 canonical JSON ([1200](1200-marketplace.md)).

### Mutual handshake and session key agreement

1. **Initiator -> Responder (`companion-auth-init`):**
   `{"t":"companion-auth-init","v":1,"sid":"<16 random bytes, b64url>","from":"<init Ed25519 pub, b64url>","to":"<resp Ed25519 pub, b64url>","role":"client"|"companion","eph":"<init X25519 ephemeral pub, b64url>","sx":"<optional static X25519 pub, b64url>","sig":"<Ed25519 sig, b64url>"}`
   `sig` signs `["ghostly-companion-auth-init/1", transcriptHash, sid, from, to, role, eph, sx ?? null]`.
2. **Responder verification and `companion-auth-resp`:**
   The responder MUST reject any frame over 4,096 bytes (`frameTooLarge`), any `v !== 1` (`unsupportedVersion`), any `from` marked revoked (`deviceRevoked`) or absent from the enrolled roster (`untrustedDevice`), any `to` not equal to its own public key (`authFailed`), any mismatch with a roster-pinned static X25519 key (`authFailed`), and any invalid RFC 8032 Ed25519 signature (`authFailed`).
   The responder generates a fresh 32-byte X25519 ephemeral keypair, computes `ephShared = X25519(respEphSecret, initEphPub)` (rejecting an all-zero shared secret), optionally computes `staticShared = X25519(respStaticSecret, initStaticPub)` when static X25519 keys are configured, and computes `linkSecret = deviceLinkSecret(D, initPub, respPub)`.
3. **Key derivation and forward secrecy:**
   `material = HKDF-SHA256(ikm = ephShared || [staticShared] || linkSecret, salt = hexToBytes(transcriptHash), info = canonicalJson(["ghostly-companion-keys/1", sid, initPub, respPub, initEph, respEph]), 94)`
   - `initToRespKey = material[0..32]`
   - `respToInitKey = material[32..64]`
   - `initNoncePrefix = material[64..79]` (15 bytes)
   - `respNoncePrefix = material[79..94]` (15 bytes)
   Both sides MUST zero ephemeral secret keys, Diffie-Hellman shared secrets and `ikm` immediately after derivation. Compromising `D` and both device signing keys later cannot decrypt recorded `companion-sync/1` sessions.
4. **Key confirmation:**
   The responder computes `kc = HMAC-SHA256(respToInitKey, "ghostly-companion-kc-resp/1:" || sid)` and sends `companion-auth-resp` with `sig` over `["ghostly-companion-auth-resp/1", transcriptHash, sid, initPub, respPub, respRole, initEph, respEph, respSx ?? null, kc]`. The initiator verifies the responder's roster membership, signature and `kc` before opening the channel.

### Encrypted AEAD frames and anti-replay

Every post-handshake message travels in a `companion-frame`:

`{"t":"companion-frame","sid":"<sid>","seq":<uint53>,"ct":"<b64url XChaCha20-Poly1305 ciphertext+tag>"}`

- **Cipher:** XChaCha20-Poly1305, plaintext canonical JSON at most 131,072 bytes (`maxFrameBytes`).
- **24-byte nonce:** `noncePrefix (15 bytes) || direction (1 byte: 1 for init->resp, 2 for resp->init) || uint64_be(seq) (8 bytes)`.
- **AAD:** `canonicalJson(["ghostly-companion-aead/1", sid, direction, seq])`.
- **Strict monotonic counter:** Each direction starts at `seq = 0` and increments by 1 per sealed frame. A receiver MUST reject `seq < recvSeq` with `frameReplay` and `seq > recvSeq` with `frameOutOfOrder` without advancing `recvSeq`. `recvSeq` advances only after the AEAD tag verifies, so an injected forgery at `seq === recvSeq` cannot desynchronize the channel.

## Monotonic delta log and cursor catch-up

### Scopes and allowed delta kinds

| Scope pattern | Allowed `kind` values |
|---|---|
| `chat:<linkId>` (`1..64` URL-safe characters) | `chat.message`, `chat.edit`, `chat.delete`, `chat.reaction`, `chat.read`, `chat.pin` |
| `group:<groupId>` (`1..64` URL-safe characters) | `group.message`, `group.edit`, `group.delete`, `group.reaction`, `group.read`, `group.meta`, `group.checkpoint` |
| `contacts` | `contact.upsert`, `contact.remove`, `contact.verify` |
| `settings` | `setting.set`, `setting.delete` |

Every delta record carries:
`{ scope, seq, itemId, revision, kind, timestamp, authorDevice, deleted?, payload, digest }`
where `digest` is `base64url(SHA-256(canonicalJson({ authorDevice, deleted, itemId, kind, payload, revision, scope, timestamp })))`.

### Delete items

A `chat.delete` or `group.delete` record (`deleted: true`) says a message left the author device. Its payload carries `id` (the message's row id, when `itemId` is not it) and `everyone` (revision 2026-12-03):

- `everyone: true`: the message was deleted for everyone there ([400](400-chat.md) § Delete for everyone): a removal of mine, or its author's removal received there. A receiver deletes the row and, as for a removal it receives itself, marks the message removed: a pin of it goes for good (also when the same pin is said again) and replies that quote it lose its line.
- `everyone: false`: the message was deleted on that device only (Delete for me). A receiver deletes the row and keeps its id so a copy that comes again is not stored, and leaves the chat's or group's pin and the quotes of it as they are: the contact still has the message.
- No `everyone` (a record from an app before the flag): taken as `true`, so a delete for everyone is never lost between versions. A receiver MUST treat only the boolean `false` as a delete here.

Senders MUST write `everyone` on every delete record. When they do not know why a row went (a reconcile that finds it gone), they write `true`. A removal of a message the sender's log already holds as `everyone: false` (deleted here, then removed by its author) is written again at a higher revision with `everyone: true`. A sender MUST NOT tombstone the chat's `pin` item for an `everyone: false` delete. The apps send no `everyone: false` group delete today (a group's message is deleted for everyone only); a receiver applies one as above, without marking it removed.

### Catch-up flow (`sync.hello` -> `sync.delta` -> `sync.ack`)

1. **`sync.hello`:** Carries `version: 1`, `deviceId` (z-base-32 of the authenticated sender), `role`, `cursors` (map of `scope -> lastAppliedPeerSeq`, up to 1,024 scopes per frame), optional `scopes` filter (up to 1,024 scopes per frame), optional `appendCursors` and `moreCursors` booleans for multi-frame handshakes, and optional `maxBatchBytes` (clamped to `1,024..65,536`) and `maxBatchItems` (clamped to `1..128`). Every `sync.hello` MUST fit within `maxFrameBytes` (131,072 canonical UTF-8 bytes). When a reconnecting peer holds more scopes than fit in one frame (or > 1,024 scopes), `CompanionSyncSession` automatically splits the cursor/scope set into bounded `sync.hello` segments (`moreCursors: true` on non-final segments, `appendCursors: true` after the first segment); the responder stages each non-final segment and replies with `{"type":"sync.ack","batchId":"hello-more","cursors":{}}` until the final segment arrives and starts catch-up across the full merged set.
2. **`sync.delta`:** The responder records the peer's known cursor map for the catch-up session and scans its append-only per-scope logs strictly past `knownCursors[scope]`, packing entries in scope order until adding another entry or scope cursor would exceed `maxBatchBytes`, `maxBatchItems`, or 512 cursor entries (`maxCursorsPerBatch`), and sets `hasMore: true` when unread entries or unadvanced scopes remain. `delta.cursors` (and `compactedFrom`, when present) is a partial map carrying only the scopes whose cursor advanced in that batch (up to 512 entries). Items within each scope MUST carry strictly increasing `seq`, and `cursors[scope]` MUST be at least the highest `seq` sent in that scope.
3. **`sync.ack`:** The receiver validates and applies the batch atomically, merges `delta.cursors` monotonically (`max`) into its durable cursor map for that peer, and replies with `{"type":"sync.ack","batchId":batch.batchId,"cursors":batchAckCursors}` carrying only the scopes present in `delta.cursors` (up to 512 entries). On receiving `sync.ack`, the sender merges `ack.cursors` monotonically into both its durable acknowledged-cursor map and the active catch-up cursor map, and while unread entries or unadvanced scopes remain, builds the next bounded `sync.delta` batch from that merged map. Only the acknowledgement of the most recently sent batch for that peer builds the next batch; acknowledgements of earlier batches only merge cursors.

### Idempotent deduplication, convergence and compaction

- Each node deduplicates items by `(scope, itemId)`. Higher `revision` always wins.
- An incoming record with the same `(scope, itemId, revision)` and identical `digest` is an idempotent no-op (`duplicate`).
- Concurrent writes at equal `(scope, itemId, revision)` with distinct digests resolve deterministically across all peers by comparing `(revision, timestamp, authorDevice, digest)` in ascending lexicographic/numeric order and keeping the greater record. Arrival order never affects the converged state.
- When a newer record supersedes an earlier record for `(scope, itemId)`, the older log slot is compacted in place while the new record appends at `++headSeq`. Each scope retains at most 4,096 log entries (`defaultMaxEntriesPerScope`) by default. Evicting an entry at the retention bound or compacting an acknowledged tombstone drops only the log slot and keeps every winning record (live items and deleted tombstones) in materialized `items`, so an older revision from a lagging peer stays stale and never resurrects a deleted item. When a peer's cursor precedes the bounded log's first entry, `buildNextBatch` serves every winning record in `items` with `seq > since` (excluding tombstones compacted by `compactScope`) in ascending `seq` order ahead of the log so fresh and lagging peers converge to exact snapshot equality across paginated batches, reporting `minRetainedSeq` in `compactedFrom` as informational metadata. `compactScope` drops a tombstone's log slot only once every other active device in `CompanionRoster` (or every explicitly named peer in a non-empty list) has acknowledged its sequence.

## Safety boundaries: wallets, secrets and revocation

1. **Mainnet wallets and spends (`walletMainnetForbidden`):**
   - Any scope or delta `kind` naming wallets or payment rails (`wallet*`, `payment*`, `cashu*`, `lightning*`, `breez*`, `spark*`, `ark*`, `bark*`, `fedimint*`, `bdk*`, `bitcoind*`, `lnd*`, `cln*`, `nwc*`, `usdt*`, `mainnet*`), and any `settings` `itemId` starting with a long wallet prefix (`wallet*`, `payment*`, `cashu*`, `lightning*`, `breez*`, `fedimint*`, `bitcoind*`, `mainnet*`) or a short rail prefix (`spark`, `ark`, `bark`, `bdk`, `lnd`, `cln`, `nwc`, `usdt`) at a separator/end or paired with a wallet token, is refused immediately.
   - Keys are split across camelCase, PascalCase and separators (`-`, `_`, `.`, `:`) into lowercase word tokens. Any key carrying Mainnet or spend tokens (`mainnet`, `confirmedReal`, `confirmReal`, `spendAuthorization*`, `autoApproveMainnet`, `walletSeed*`, `walletMnemonic*`, `walletKey`, `spendKey`, `cashuProof*`, `ecashProof*`, `arkVtxo*`, `barkVtxo*`, `fedimintNote*`, `sparkLeaf*`), or any value carrying `network: "mainnet"`, ecash tokens (`cashuA...`, `cashuB...`) or extended private keys (`xprv...`), is refused at both `appendDelta` and `validateCompanionSyncMessage`.
   - `checkCompanionActionPolicy` refuses all wallet key sync and all Mainnet or unconfirmed wallet spends on a companion.
2. **Secret material (`secretMaterialForbidden`):**
   - Any setting `itemId` or payload key carrying discrete secret tokens (`seed`, `seeds`, `mnemonic`, `mnemonics`, `xprv`, `zprv`, `nsec`, `wif`, `ratchet`), secret key combinations (`privateKey*`, `secretKey*`, `masterKey`, `adminSeed`, `adminSecret`, `deviceSigningKey`, `deviceSetSecret`, `lockVerifier`, `passwordHash`, `storageCredential*`), or any Nostr secret key value (`nsec1...`), is refused while ordinary public-key and transport fields (`publicSigningKey`, `signingKey`, `adminKey`, `allowInsecure`, `reseed`) remain allowed.
3. **Instant device revocation (`deviceRevoked`):**
   - Removing a device ([06](06-devices.md#removing-a-device)) rotates `D -> D'` and marks the removed device signing key revoked in `CompanionRoster`.
   - Every handshake (`initiate`, `respond`), every `seal` and `open` on `CompanionChannel`, and every `appendDelta`, `createHello` and `handleMessage` on `CompanionSyncEngine` checks both local and peer keys against `CompanionRoster`. A revoked peer is rejected immediately with `deviceRevoked`, active channels close and zero their keys, and no further deltas can be pulled or injected.
4. **Payload schema and size caps:**
   - Handshake frames: 4,096 bytes max; AEAD plaintext frames: 131,072 bytes max; `sync.hello` cursor and scope lists: 1,024 entries and 131,072 canonical UTF-8 bytes max per frame (up to 65,536 total scopes across segmented `moreCursors` handshakes); `sync.delta` batches: 65,536 bytes, 128 items, and 512 partial cursor/`compactedFrom` entries max; `sync.ack` partial cursor maps: 512 entries max; single delta payload: 32,768 canonical UTF-8 bytes max, nesting depth 6 max, 64 keys/elements max; `__proto__`, `constructor` and `prototype` keys are refused.

## Compatibility, downgrade and open decisions

- Clients that do not advertise `companion-sync/1` ignore it ([03](03-capabilities.md)) and continue using [06](06-devices.md) Active/Standby handoffs unchanged.
- Unknown protocol versions (`v !== 1` or `version !== 1`) fail closed with `unsupportedVersion`; unknown message types or delta kinds fail closed with `invalidPayload`.
- **Open for maintainer sign-off before shipping CLI and UI slices:** whether a companion occupies one of the 4 binary slots in the [06](06-devices.md) turn record or a dedicated companion extension record under `D`, and how the Desktop/Mobile status bar surfaces a connected companion peer.

## Conformance

An implementation of `companion-sync/1` MUST:

- authenticate both peers with enrolled Ed25519 device signing keys under the current `D`, bind ephemeral X25519 keys and `transcriptHash` into HKDF-SHA256 session keys, verify responder key confirmation, and zero ephemeral secrets immediately;
- seal post-handshake messages with XChaCha20-Poly1305 using unique directional nonces and AAD, enforce strict `seq === recvSeq` ordering (`frameReplay` below, `frameOutOfOrder` above), and advance `recvSeq` only after AEAD verification;
- restrict scopes to `chat:<linkId>`, `group:<groupId>`, `contacts` and `settings`, deduplicate by `(scope, itemId, revision)` with the canonical `(revision, timestamp, authorDevice, digest)` tie-breaker, and bound `sync.delta` batches to at most 65,536 bytes and 128 items;
- reject revoked devices immediately with `deviceRevoked` at handshake and on open sessions, and reject all Mainnet wallet keys, proofs, settings and spends with `walletMainnetForbidden`.

## References

[One Profile on Several Devices](06-devices.md), [Headless Runtime and Local Control API](1100-headless.md), [Forward Secrecy for a Chat's Stored Paths](4xx-ratchet.md), [Payment Negotiation](200-payments.md), [Group Session Negotiation](900-group-sessions.md), [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JSON Canonicalization Scheme).

## Revision log

One file per change in [changes/07-companion-sync/](changes/07-companion-sync/) ([how](00-process.md#revisions)). The site lists them here, newest first, and derives the Revision and Updated rows from them.
