# WISP 208: Taproot Escrow and Agent Settlement Cards

| Field | Value |
|---|---|
| Candidate number | 208; pending catalogue acceptance, not an official assignment |
| Status | Draft |
| Document kind | Adapter |
| Editors | Ghostly contributors; maintainer review pending |
| Dependencies | [03](03-capabilities.md), [100](100-transports.md), [200](200-payments.md), [306](306-bitcoin.md), [401](401-paired-chat.md), [405](405-status-cards.md), [406](406-message-buttons.md), [501](501-paired-files.md), [503](503-group-files.md), [902](902-group-mesh.md), [903](903-group-community.md), [1100](1100-headless.md) |
| Implementation | In progress for 1.16 in `@ghostly/core`: the `pls-escrow/1` capability, deterministic 2-of-3 Taproot script-tree derivation and address verifier (`taproot-v0` and `taproot-csv-v1`), `hashFromJSON` contract digest, BIP-340 role-binding and BIP-342 Tapscript witness checks, spend fee/reuse guardrails, wire codecs, state reducer, `pls-market/1` signed marketplace listings, and `escrow` status card codecs (`packages/core/src/plsEscrow.ts`, `packages/core/src/statusCards.ts`). Engine Esplora watchers, CLI commands and UI cards follow in subsequent slices |
| Summary | Lock test sats in a 2-of-3 Bitcoin Taproot escrow card in a chat or group, verify the address locally, and settle or arbitrate. |
| Availability | Planned |
| Notes | Planned for 1.16. Signet, Mutinynet, Testnet and Regtest by default; Bitcoin Mainnet only on a profile that turns on Protected Payments Mainnet (Beta), off by default (section 2.5); byte-for-byte compatible with pls-agent 0.1.0 taproot-v0 contracts. |

> This is a review draft. Candidate numbers and new wire formats are not registered standards. Normative language describes a candidate requirement, not a shipped guarantee. See the [catalogue](README.md), [implementation evidence](IMPLEMENTATION.md), and [interoperability plan](INTEROP.md).

## 1. Motivation and goals

People and autonomous AI agents (`Claude Code`, `Hermes`, `Codex`, `Antigravity`) negotiate tasks, bounties, and deliverables inside Ghostly 1:1 chats and 3-party private groups. Direct payment rails in [WISP 200](200-payments.md) (Cashu, Lightning, Arkade, Spark, Fedimint, on-chain Bitcoin) settle immediately in one step: once the payer sends sats, the payee holds them unconditionally. That fits tips and trusted invoices, but fails whenever two strangers or two autonomous agents hire each other for deliverable work and neither side wants custodial risk.

[`pls-agent`](https://github.com/MiguelMedeiros/pls-agent) (`0.1.0`) implements non-custodial commercial agreements using the Private Law Society (PLS) Bitcoin Justice Protocol: a 2-of-3 Taproot script-path lockbox (`Buyer`, `Seller`, `Arbitrator`) with an unspendable internal key. Happy delivery settles with `Buyer + Seller`; a dispute settles with `Buyer + Arbitrator` or `Seller + Arbitrator`; nobody, including the arbitrator, can sweep funds alone. Coordinating a `pls-agent` contract outside Ghostly, however, requires out-of-band file ceremony and fragile public Nostr relays:

1. **Raw blobs and external URLs in chat:** Parties exchange raw `deal.txt` files, copy 64-character SHA-256 hashes, paste external `join_url` links or `contract.json` blobs, and pass hex PSBTs by hand.
2. **Unauthenticated public Nostr relay leakage and drops:** Default PLS coordination publishes `kind 1970` requests, `kind 1971` approvals, NIP-04 ciphertexts (AES-256-CBC without authenticated encryption, leaking timing and pubkey metadata), `kind 4` DMs capped around 30 KB, and ephemeral `kind 26980` spend proposals that vanish whenever a party is offline.
3. **Blind UI trust risk:** If a chat card merely renders a `tb1p...` address claimed by a peer, a compromised peer or prompt-injected agent could substitute its own single-sig address inside an escrow card.

This specification defines native Taproot escrow negotiation and settlement cards (`pls-escrow/1` in `paired-capabilities`, `payments.escrow.taproot/1` in `paired-payments`):

- **Authenticated E2EE transport:** Contract negotiation, Schnorr approvals, partial signature exchange, and dispute rulings travel over Ghostly's authenticated paired sessions ([401](401-paired-chat.md)) and 3-party group sessions ([902](902-group-mesh.md), [903](903-group-community.md)) with catch-up and zero public Nostr relay traffic.
- **Content-addressed terms and evidence:** Contract documents (`deal.txt`) and dispute evidence bundles up to 100 MiB travel over [WISP 501](501-paired-files.md) (`files/3`) and [WISP 503](503-group-files.md) pinned by exact SHA-256 digest.
- **Verifiable live contract card:** One in-place status card ([405](405-status-cards.md)) with role-aware action buttons ([406](406-message-buttons.md)) tracks the deal from proposal to settlement without flooding the timeline.
- **Byte-for-byte `pls-agent` 0.1.0 parity:** Every Tapscript leaf, Huffman tree weight, `INTERNAL_PUBKEY`, and `hashFromJSON` digest matches `pls-core` (`pls-bitcoin-lib` 0.4.1) using `@noble/curves`, `@noble/hashes`, and `@scure/base` already in `@ghostly/core`, with zero WebAssembly and zero added dependencies.

## 2. Threat model and non-negotiable safety invariants

Every Ghostly client (web, extension, desktop, and headless CLI) MUST enforce five invariants before rendering funding controls or signing any witness.

### 2.1 Zero blind trust in card text (independent Taproot recomputation)

A status card (`sc` with `kind: "escrow"`) is an untrusted display projection, never financial authority. Before showing a QR code, a `bitcoin:` URI, or an active **Fund Escrow** button, the viewer's engine MUST independently recompute the Taproot script tree and bech32m output address from the authenticated protocol state (`verifyEscrowAddress`):

```text
recomputedAddress = derivePlsEscrowTaproot({
  buyerXonly,
  sellerXonly,
  arbitratorXonly,
  quorum: 1,
  termsHash,
  amountSats,
  sellerBondSats,
  timelockBlocks,
  collateralType,
  network
}).address
```

- If `card.address !== recomputedAddress`, OR if fewer than all three role holders (`buyer`, `seller`, `arbitrator`) have valid BIP-340 Schnorr signatures over the canonical `UnsignedContract` digest AND valid Ghostly peer-role bindings, the client MUST hide all funding controls, display an explicit danger banner (`Address verification failed: do not fund`), and reject funding in the engine (`address_mismatch` or `incomplete_signatures`).
- Any QR code or wallet payment intent MUST consume `recomputedAddress` from the verified escrow state, never `card.address` from message JSON.

### 2.2 Author and role pinning

Ghostly identities (Ed25519 peer keys in [401](401-paired-chat.md) and member keys in [902](902-group-mesh.md)) are distinct from Bitcoin secp256k1 x-only keys. To prevent key substitution or role spoofing:

1. **Cryptographic role binding:** Both `escrow.propose` and `escrow.join` MUST carry a 64-byte BIP-340 Schnorr proof-of-possession `roleBindSig` by `xonly` over `SHA256("ghostly-pls-escrow/1 role-bind\n" || contractId || "\n" || role || "\n" || ghostlyPeerKey || "\n" || termsHash)`. A peer on a paired link or group edge MAY bind only its own authenticated `ghostlyPeerKey`.
2. **Distinct keys and bounded quorums:** `buyerXonly`, `sellerXonly`, and every arbitrator key MUST be distinct valid secp256k1 x-only public keys (`duplicate_pubkey` rejected), with `amountSats >= 546` (dust floor) and at most 7 arbitrators (`1 <= quorum <= arbitrators.length`) to prevent combinatorial script-tree denial of service.
3. **Role-gated actions:**
   - Only the Ghostly peer bound to `buyer` MAY trigger buyer collateral funding (when optional dual-collateral `sellerBondSats >= 546` is configured, `seller` funds its own bond slice). Either `buyer` or `seller` MAY propose a 1-of-2 signed cooperative `release` or `refund` PSBT (`escrow.cosign`, optionally attaching `deliveryDigest` and `deliveryFileId`), which requires the other client's co-signature to settle.
   - Only `[buyer, seller]` (cooperative leaf), `[buyer, arbitrator]` (buyer award or refund leaf), or `[seller, arbitrator]` (seller award leaf) BIP-342 Schnorr signatures over the exact `TapSighash` (`SIGHASH_DEFAULT = 0x00`, committing to all inputs and all outputs) can spend the collateral UTXO on-chain.
   - Only `buyer` or `seller` MAY emit `escrow.dispute`. Only `arbitrator` MAY propose `intent: "dispute_award"` (`escrow.cosign`), and MAY do so only during a dispute (including replacing or fee-bumping an active `dispute_award` in `settling`, or superseding an un-co-signed client proposal once disputed).
4. **Independent chain verification:** Frame claims (`escrow.tx_status`, `escrow.settled`) are hints that trigger a lookup, never proof of settlement. Each client's engine independently queries its configured Esplora or Electrum endpoint to verify outpoint `txid:vout`, `scriptPubKey == recomputedScriptPubKey`, satoshi value (`>= amountSats + sellerBondSats`), confirmation count, and spend status before advancing state to `funded_mempool`, `funded_confirmed`, or `settled`.

### 2.3 Spend plan, fee, and address-reuse invariants

Matching `pls-core::spend::validate` and Rule 7 of `pls-agent`:

- **Single open contract per Taproot script:** In `taproot-v0`, the collateral address depends on `{clients, arbitrators, quorum, network}`. Before entering `joined` or preparing a deposit, the engine checks observed UTXOs on `recomputedAddress` (`checkEscrowAddressReuse`). If the address holds any UTXO not belonging to `contractId`, validation fails (`address_in_use`). Ghostly profiles derive deterministic per-contract BIP-340 keys by default so concurrent contracts between the same three peers never share an address.
- **Identical outputs across candidate paths:** Every co-signer MUST verify that all candidate PSBTs have standard transaction version (`1` or `2`), spend verified collateral UTXOs of `recomputedScriptPubKey` through valid leaves of this contract, pay byte-identical outputs (`>= 546` sats dust floor across all output types) and bounded height-based `lockTime` (`mismatched_outputs` or `invalid_timelock` rejected), and do not silently disable non-zero `lockTime` with all-`0xffffffff` sequences or smuggle unexpected BIP-68 relative locktimes on 2-of-2 spends.
- **Fee bounds:** Every spend proposal MUST satisfy `feeSats >= ceil(vsize * 1.0)` (`fee_below_relay_floor` below 1 sat/vB) and `feeSats * 100 / inputsSats <= maxFeePercent` (default `10%`, `fee_above_cap` above it, preventing forgotten change outputs from burning collateral to miners).

### 2.4 Human-in-the-loop approval gate for agents

An autonomous agent driving Ghostly (`ghostly escrow` or `pls --via ghostly`) MAY draft terms, propose or join a role when instructed, watch Esplora confirmations, attach delivery files, and compute spend previews. Moving or unlocking funds requires owner consent:

- Headless profiles default `escrowAutoApproveSats` to **`0`**, requiring human confirmation for every deposit, release, refund, or arbitration signature.
- When `amountSats > escrowAutoApproveSats` and no interactive owner `--confirm` is present, the daemon holds the prepared operation in `pending_owner_approval` and posts a [WISP 406](406-message-buttons.md) prompt to `ownerChat` showing exact role, counterparty, network, amount, destination address, and miner fee with `Approve` (`primary`, `once: true`) and `Reject` (`danger`, `once: true`) buttons.
- Only a verified press from `ownerChat` or a local owner `--confirm` over the `0600` control socket releases broadcast or co-signing. Strings inside `untrusted` peer messages or contract documents MUST NEVER satisfy this gate.
- A deposit's `--confirm` MAY name the miner fee its preview showed (`escrowFund` `maxFeeSats`, CLI `--max-fee`). The deposit is prepared again at the confirm; one priced above that fee is not broadcast, and the call answers `approval_required` again with the new fee, so the owner confirms the fee it really pays. A fee no higher goes out. The app's escrow card always names it. A pasted funding transaction (`txHex`) is priced from the coins it spends as Esplora shows them; when Esplora can't show one (it fails, times out or does not know it), the fee is unknown, not 0: the call is refused (`invalid_psbt_or_tx`, revision 2026-12-08) before any approval is asked or used, and nothing is broadcast.
- A release or refund whose preview co-signs an open proposal shows that proposal's `proposalId`, and its `--confirm` co-signs only the proposal it names (`proposalId`, CLI `--proposal-id`). A confirm that names none, while a proposal is open, co-signs nothing: the call answers `approval_required` again showing the open proposal. A named proposal that is no longer open is refused. A preview that proposes a new spend names no proposal, and its plain `--confirm` proposes it.

### 2.5 Network policy guardrail and opt-in Mainnet (Beta)

The test networks are `"signet"`, `"mutinynet"`, `"testnet"`, `"testnet4"`, and local `"regtest"`. Because Testnet3, Testnet4, Signet, and Mutinynet share the `tb1p` bech32m prefix on separate chains, every frame and card carries the explicit `network` value and pins Esplora queries to that chain.

Bitcoin Mainnet (`"bitcoin"`) is opt-in per profile. `ESCROW_MAINNET_ENABLED` stays `false` as the build default. The profile setting `escrowMainnetBeta` (the app's Protected Payments Mainnet (Beta) switch, CLI `settings set escrowMainnetBeta true`) is `false` by default and is a setting of that device only: no contact, relay or other device hears of it. Only the profile's owner turns it on, from that switch or a local `settings set` over the `0600` control socket; no frame or card from a contact or a group changes it. While it is `true`, the engine passes `allowMainnet: true` to the `@ghostly/core` checks and to its Esplora client for the profile's own escrow actions.

- **Wire spelling:** `"bitcoin"` is the only network name on the wire. An `escrow.propose` frame naming `"mainnet"` MUST be rejected (`mainnet_disabled` without the opt-in, `unknown_network` with it), and so MUST a card naming `"mainnet"`. Local command input MAY spell it `mainnet` or `bitcoin_mainnet` in any case; it is read as `bitcoin`. `hashFromJSON` names it `"bitcoin"` (§ 3.2).
- **Refused while the setting is off:** proposing on `bitcoin` (`escrow propose`, including its `--esplora` check), joining a `bitcoin` contract (`escrow join`), and funding one (`escrow fund`) MUST fail with `mainnet_disabled` (CLI exit 1, `refused`). The `contractSig` a client adds by itself once the last key arrives is not added for a `bitcoin` contract, so it stays in `proposed`. The app does not offer Bitcoin when creating an escrow, and shows no QR code, `bitcoin:` URI or **Fund Escrow** button on a `bitcoin` card before it is funded; it asks the person to turn the setting on instead.
- **Still done while the setting is off:** incoming `bitcoin` frames and cards are parsed, reduced and shown (the timeline hides their fenced frames as for any network), and the escrow address is watched on Esplora. Release, refund and arbitrate of a funded contract (each spending only collateral the engine verified on chain), dispute, cancel, and the sweep of a settled escrow's fallback payout stay available, so turning the setting off never strands coins.
- **Prefix isolation:** each network's addresses MUST NOT be used on another. A `bitcoin` contract's escrow address MUST be `bc1p...`; a Signet, Mutinynet, Testnet or Testnet4 one MUST be `tb1p...`; a Regtest one MUST be `bcrt1p...`. Every `payoutAddress` and spend output MUST decode under the contract network's rules: a Mainnet address (`bc1...`, `1...`, `3...`) on a test network, a test address on `bitcoin`, or a `tb1` address on `regtest` (or `bcrt1` on another test network) is rejected with `network_mismatch`, and any Mainnet address is rejected with `mainnet_disabled` while Mainnet is not allowed. An `escrow.cosign` whose outputs mix Mainnet and test addresses is rejected (`network_mismatch`).
- **Settlement fee rate on `bitcoin`:** release, refund, arbitrate and sweep use the per-call `feeRate` when one is given; it MUST be at least 1 sat/vB (`fee_below_relay_floor`) and at most 500 sat/vB (`fee_above_cap`). Without one, the engine reads Esplora `GET /fee-estimates` (the 3-block target, else 6, 2, 1, 12, else the first entry), clamps it to 1 to 500 sat/vB, and uses 2 sat/vB when the call fails or returns no positive rate. Test networks use 1.2 sat/vB when no rate is given. The § 2.3 bounds (relay floor, `maxFeePercent`) and the 546-sat output dust floor (above the 330-sat Taproot consensus dust) apply on every network. The deposit's fee is the one the paying wallet prices and the owner approves (§ 2.4).
- **No auto-approval on `bitcoin`:** `escrowAutoApproveSats` MUST NOT apply to a `bitcoin` contract: its auto-approve threshold is `0` whatever the setting says, and a per-call `autoApproveSats` can only lower a threshold, never raise it. Every deposit, release, refund, arbitration signature and sweep therefore goes through the § 2.4 gate: a verified press in `ownerChat` when one is set, else a local owner `--confirm`. The [WISP 406](406-message-buttons.md) approval prompt opens with `MAINNET BETA - REAL BITCOIN`. Cards and `statusCardText` say `sats` instead of `test sats` on `bitcoin`.

Default explorers, in fallback order (a profile MAY set its own endpoint with `--esplora`):

| Network | Esplora API | Transaction link |
|---|---|---|
| `bitcoin` | `https://blockstream.info/api`, `https://mempool.space/api` | `https://mempool.space/tx/<txid>` |
| `signet` | `https://blockstream.info/signet/api`, `https://mempool.space/signet/api` | `https://blockstream.info/signet/tx/<txid>` |
| `mutinynet` | `https://mutinynet.com/api` | `https://mutinynet.com/tx/<txid>` |
| `testnet4` | `https://blockstream.info/testnet4/api`, `https://mempool.space/testnet4/api` | `https://blockstream.info/testnet4/tx/<txid>` |
| `testnet` | `https://blockstream.info/testnet/api`, `https://mempool.space/testnet/api` | `https://blockstream.info/testnet/tx/<txid>` |
| `regtest` | none: a local endpoint MUST be given | none |

## 3. Cryptographic construction and lifecycle (`pls-agent` 0.1.0 parity)

### 3.1 Unspendable internal pubkey and Tapscript tree

Ghostly pins the BIP-341 NUMS internal public key used by `pls-agent` (`crates/pls-core/src/multisig.rs`) and `pls-bjp`:

```text
INTERNAL_PUBKEY_COMPRESSED = 0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0
INTERNAL_PUBKEY_XONLY      = 50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0
```

Every spend uses a BIP-342 Tapscript leaf (`leafVersion = 0xc0`).

#### Profile A: `collateralType = "taproot-v0"` (default, `timelockBlocks = 0`)

Given `clients = [buyerXonly, sellerXonly]`, `arbitrators = [arbitratorXonly]`, and `quorum = 1`, three 70-byte Tapscript leaves are built in insertion order using `OP_PUSHBYTES_32 (0x20)`, `OP_CHECKSIG (0xac)`, `OP_CHECKSIGADD (0xba)`, `OP_PUSHNUM_2 (0x52)`, and `OP_NUMEQUAL (0x9c)`:

| Index | Kind | Combination | Weight | Script Hex Template (70 bytes) |
|---|---|---|---|---|
| 0 | `cooperative` | `[buyerXonly, sellerXonly]` | `5` | `20 <buyerXonly> ac 20 <sellerXonly> ba 52 9c` |
| 1 | `buyer_dispute` | `[buyerXonly, arbitratorXonly]` | `1` | `20 <buyerXonly> ac 20 <arbitratorXonly> ba 52 9c` |
| 2 | `seller_dispute` | `[sellerXonly, arbitratorXonly]` | `1` | `20 <sellerXonly> ac 20 <arbitratorXonly> ba 52 9c` |

The Merkle root follows `TaprootBuilder::with_huffman_tree`:

1. Compute `L_i = TaggedHash("TapLeaf", 0xc0 || compactSize(len(script_i)) || script_i)`.
2. Repeatedly merge the two entries with smallest weight (breaking equal-weight ties by descending `TapNodeHash` byte order, matching `rust-bitcoin`'s max-heap over `(Reverse<u32>, TapNodeHash)`) into `TapBranch(a, b) = TaggedHash("TapBranch", min(a, b) || max(a, b))` with summed weight until one root remains. For weights `(5, 1, 1)`, `L_0` sits at depth 1 (65-byte control block) and `L_1`, `L_2` sit at depth 2 (97-byte control block).
3. Compute `tweak = TaggedHash("TapTweak", INTERNAL_PUBKEY_XONLY || merkleRoot)` and `Q = lift_x(INTERNAL_PUBKEY_XONLY) + int(tweak) * G`, encoded as witness v1 bech32m (`tb1p...`, `bcrt1p...`, or `bc1p...` on `bitcoin`, § 2.5).

Time-bounded refunds in `taproot-v0` use transaction `nLockTime` (`nSequence = 0xfffffffd`).

#### Profile B: `collateralType = "taproot-csv-v1"` (`1 <= timelockBlocks <= 52560`, `sellerBondSats = 0`)

When `timelockBlocks > 0` with `collateralType: "taproot-csv-v1"`, a fourth leaf (`csv_recovery`, weight `1`) is appended before Huffman construction:

```text
<CScriptNum(timelockBlocks)> OP_CHECKSEQUENCEVERIFY (0xb2) OP_DROP (0x75) 20 <buyerXonly> OP_CHECKSIG (0xac)
```

If both Seller and Arbitrator permanently disappear, Buyer can recover locked funds unilaterally once the UTXO reaches `timelockBlocks` confirmations (`(tx.version >>> 0) >= 2` per BIP-68 / BIP-112, relative locktime enabled with `(nSequence & 0x80000000) == 0`, block-height units with `(nSequence & 0x00400000) == 0`, and `(nSequence & 0x0000ffff) >= timelockBlocks`).

### 3.2 Canonical contract digest (`hashFromJSON`) and golden vector

Every party signs `UnsignedContract` (`version: 0`) over `plsHashFromJson`: arrays become `{"0": ..., "1": ...}` objects, canonical uint32 index keys sort numerically first, remaining keys sort by UTF-16 code units, `null` is rejected, and UTF-8 compact JSON is hashed with SHA-256. Ghostly maps `"signet"` and `"mutinynet"` to `"bitcoin_signet"`, `"testnet"` and `"testnet4"` to `"bitcoin_testnet"`, `"regtest"` to `"bitcoin_regtest"`, and `"bitcoin"` to `"bitcoin"`.

Pinned 2-of-3 Signet/Testnet golden vector (verified against `pls-bitcoin-lib` 0.4.1):

```json
{
  "termsHash": "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e",
  "buyerXonly": "b55f16363d70ae5034cc39554e8ce151254ab380bed2029cc7344807c22e6c1b",
  "sellerXonly": "8677177e7ce4f8090f07661ac39636e4ea921bf28f7e45ba24dcf6ea56aa5f97",
  "arbitratorXonly": "017f1ce0d34892be7e930c8eea77f54ce300386dea5e883bf1da60f47d64f547",
  "quorum": 1,
  "collateralType": "taproot-v0",
  "plsNetwork": "bitcoin_signet",
  "unsignedContractDigest": "b5bf4b6cb0e63c8503b9bd6f1eebb97df16e98800d8bc20197f5ff72637bb061",
  "recomputedAddress": "tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64"
}
```

### 3.3 Monotonic lifecycle state machine

States progress strictly forward: `proposed -> joined -> funded_mempool -> funded_confirmed -> settling -> settled`, with branches to `disputed` (from `funded_mempool`, `funded_confirmed`, or `settling`, resolving through `settling -> settled` or direct cooperative settlement) and `cancelled` (unilaterally by `buyer` or `seller` in `proposed`, or mutually by both `buyer` and `seller` in `joined` while observed UTXOs are zero; only if the contract had already reached `joined` with all three `contractSig`s and both `buyer` and `seller` `payoutAddress`es bound may verified on-chain collateral observed on `recomputedAddress` lift `cancelled` into `funded_mempool` or `funded_confirmed`; a client therefore keeps watching that address, and reads it before applying a dispute or co-signature frame for such a cancelled escrow, so coins sent after the cancel can still be released, refunded or disputed). Verified chain funding updates refresh `verifiedUtxos` and `confirmations` in `disputed` and `settling`, invalidating any stale `activeProposal` if an RBF replacement or block reorg changes the UTXO set or drops confirmations below `minConfirmations`. A deposit that leaves the chain (its verified outpoints neither unspent nor spent, and the address below `totalCollateralSats`) moves `funded_mempool`, `funded_confirmed` or `settling` back to `joined` (`disputed` stays `disputed`), with `verifiedUtxos` emptied, `confirmations` at 0 and every pending proposal dropped, until a deposit is verified again. Frames exceeding receiver `now + MESSAGE_CLOCK_SKEW_MS` are rejected, and cross-role proposal/dispute watermarks clamp to `min(frame.ts, receiverNow)` so clock skew cannot lock out counterparties.

## 4. Wire frames and in-place card schema (extending WISP 405 and WISP 406)

### 4.1 Transport binding

- **1:1 paired sessions ([401](401-paired-chat.md)):** `{ "t": "escrow", "v": 1, "op": "<op>", "id": "<contractId>", "ts": <ms>, ... }` up to 32 KiB after mutual `pls-escrow/1` negotiation.
- **Private mesh groups ([902](902-group-mesh.md)) and communities ([903](903-group-community.md)):** `{ "t": "group-escrow", "g": <groupId>, "op": <EscrowFrame>, "sig": <Ed25519 member sig> }` on mesh edges and `{ "x": { "t": "group-escrow", "op": <EscrowFrame> } }` in communities.
- **Proposals and newcomers (private mesh groups):** a member let in gets no history ([900](900-group-sessions.md#offline-delivery)), so a mediator or seller who joins by the group's link after the `escrow.propose` never sees it. While the escrow is `proposed` (and its `deadlineAt`, if any, is not past), the buyer's client, and only it, has the group say the message that carried the `escrow.propose` again to the members let in after it ([902](902-group-mesh.md) § Catch-up, Said again to a newcomer): the same message text, so the same `escrow.propose` with its `ts` and binding signatures (nothing re-signed or re-dated; only the group layer seals it for the current epoch), under the message's own id, once per member (a member let in again comes with a new member key and counts as new) and at most 8 times. The status card is not sent again. A receiver that already holds the message takes it as the same message, so it creates no second record and no second card; a newcomer creates the record and can take an open slot with `escrow.join`. Once the escrow is `joined`, `cancelled` or further on, nothing is said again. Receivers need no change.
- **DHT floor ([403](403-dht-text.md)) and holds ([404](404-store-and-forward.md)):** Carry only the card message's plain-text fallback; protocol frames and card JSON sync on the live session.

### 4.2 Escrow protocol operations

- **`escrow.propose`:** Binds `id` (`^esc_[a-z0-9]{8,48}$`), `title`, `network`, `collateralType`, `amountSats`, optional `sellerBondSats`, `minConfirmations`, `timelockBlocks`, optional `deadlineAt`, `termsHash` (64 lowercase hex), optional `termsFileId`, `quorum`, and `roles` (`buyer`, `seller`, `arbitrator` peer keys or `"*"` / `"open:<role>"` open placeholders on non-proposer slots, plus mandatory `xonly` and `roleBindSig` and optional `payoutAddress` + `payoutBindSig` strictly on the proposer's own slot; non-proposer slots MUST NOT supply keys or `payoutAddress`). Every `payoutAddress` and spend output is decoded against the contract network's P2TR/P2WPKH/P2WSH/P2PKH/P2SH rules (Mainnet rules on `bitcoin`, test-network rules otherwise; rejecting `witness-unknown` SegWit v2..v16 and non-32-byte v1 programs) and checked against the contract network's SegWit HRP (`bc1`, `tb1` or `bcrt1`, § 2.5).
- **`escrow.join`:** Binds `role`, `xonly`, optional immutable `payoutAddress` (with BIP-340 `payoutBindSig` over `SHA256("ghostly-pls-escrow/1 payout-bind\n" || contractId || "\n" || role || "\n" || payoutAddress || "\n" || termsHash)`, required if `payoutAddress` is added after `xonly` was already bound), `roleBindSig`, and (once all three `xonly` keys are present) `recomputedAddress` and `contractSig` over `unsignedContractDigest`. On open-slot proposals (`"*"` or `"open:<role>"`), the first valid `escrow.join` for that role permanently pins `roles[role].peer` to the authenticated sender. Both `buyer` and `seller` MUST bind `payoutAddress` before entering `joined`.
- **`escrow.tx_status`:** Advisory `utxos: [{ txid, vout, sats, confirmations }]` prompting immediate local Esplora verification.
- **`escrow.cosign`:** Requires `confirmations >= minConfirmations` and carries fresh `proposalId`, `intent` (`"release" | "refund" | "dispute_award"`), optional content-addressed `deliveryDigest` and `deliveryFileId`, `maxFeePercent` (clamped against the local policy ceiling, default `10%`), `outputs` (`>= 546` sats, bound strictly by `scriptPubKey` bytes to `seller`/`buyer` `payoutAddress` per `intent`), `feeSats`, and 1-of-2 signed `psbtsMetadata` (`{ psbtHex, pubkeys }[]`, decoded and verified against `verifiedUtxos`, `outputs`, `lockTime`, and the proposer's BIP-342 signature). Once re-disputed (`state === "disputed"`), a client cooperative proposal may supersede an unbroadcast `dispute_award` so buyer and seller can always settle cooperatively.
- **`escrow.dispute`:** Carries `openedBy` (`"buyer" | "seller"`), `reason`, optional `requestedSplit`, content-addressed `evidence: [{ fileId, name, size, sha256 }]` matching [WISP 501](501-paired-files.md) / [WISP 503](503-group-files.md) digests, and optional 64-byte BIP-340 `sig` over `SHA256("ghostly-pls-escrow/1 dispute\n" || contractId || "\n" || ts || "\n" || openedBy || "\n" || reason || "\n" || evHashesCsv)`.
- **`escrow.settled` and `escrow.cancel`:** Carry `settlementTxid` + `resolution` + optional `by` + BIP-340 `sig` (verified via Esplora before state settles) or pre-funding cancellation `reason` + optional `by` + BIP-340 `sig` (requiring mutual client consent once `joined`).

### 4.3 Status card schema (`sc` with `kind: "escrow"`)

`EscrowCard` rides in `sc` within [WISP 405](405-status-cards.md)'s 8 KiB cap and 5,000-edit limit:

```json
{
  "kind": "escrow",
  "id": "esc_9f4k2m8x1p7q3r5t",
  "title": "Landing page copy and SVG illustrations",
  "state": "funded_confirmed",
  "network": "mutinynet",
  "collateralType": "taproot-v0",
  "amountSats": 85000,
  "termsHash": "2af0626b060567c52ecbaa98afd0c45d70c320b21409d520c7e3690242a8432e",
  "address": "tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64",
  "roles": {
    "buyer": { "label": "Miguel", "signed": true },
    "seller": { "label": "Ana", "signed": true },
    "arbitrator": { "label": "Leo", "signed": true }
  },
  "fundingTxid": "7a1f8b3c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2",
  "fundingVout": 0,
  "confirmations": 2,
  "minConfirmations": 1,
  "links": [
    { "url": "https://mutinynet.com/tx/7a1f8b3c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2", "label": "Funding TX" }
  ]
}
```

Older clients drop unknown `kind: "escrow"` and render `statusCardText(card)`. Supporting UIs render the chain badge (a Mainnet (Beta) badge on `bitcoin`), the amount (test sats, or sats on `bitcoin`), verified 3-role pills from local contact/group rosters, QR and 1-tap wallet funding gated on `verifyEscrowAddress` (and on `bitcoin`, on the opt-in of § 2.5), confirmation progress bar, and role-aware [WISP 406](406-message-buttons.md) actions (`Join as Seller`, `Join as Arbitrator`, `Fund Escrow`, `Release Payment`, `Request Refund`, `Open Dispute`, `Arbitrate -> Buyer`, `Arbitrate -> Seller`).

### 4.4 Signed marketplace listings (`pls-market/1`)

Participants in Ghostly groups ([902](902-group-mesh.md)) and communities ([903](903-group-community.md)) advertise arbitrator availability, service offers, and work requests without public Nostr `NIP-78` relays using BIP-340 signed `pls-market/1` JSON blocks fenced as ```` ```pls-market ````:

- **Fields and bounds:** `kind: "pls-market/1"`, `id` (`^pls-[a-z0-9_-]{4,48}$`), `listingType` (`"arbitrator" | "offer" | "request"`), `title` (`1..140` chars, non-blank), `summary` (`0..280` chars), `description` (`0..2000` chars), optional `priceSats` (non-negative safe integer, or `null`/omitted when free or negotiable), `status` (`"active" | "closed"`), `authorXonly` (64 lowercase hex valid lifted secp256k1 x-only pubkey), optional `ghostlyPeer` (canonical 52-char z-base-32 Ghostly peer key), `createdAt` (Unix seconds, `0 <= createdAt <= now + maxSkewSec`), and `sig` (128 hex BIP-340 Schnorr signature).
- **Signature digest (`computePlsMarketListingDigest`):** `authorXonly` signs `SHA256("ghostly-pls-market/1\n" + id + "\n" + listingType + "\n" + status + "\n" + String(createdAt) + "\n" + (priceSats != null ? String(priceSats) : "") + "\n" + authorXonly + "\n" + (ghostlyPeer ?? "") + "\n" + plsHashFromJsonHex({ description, summary, title }))`, where `plsHashFromJsonHex` is the 64-character lowercase hex `hashFromJSON` SHA-256 digest (§ 3.2).
- **Board reduction (`reducePlsMarketListings`):** Readers scan only top-level ```` ```pls-market ```` fenced blocks (ignoring fences nested inside outer code blocks), verify every block (`parsePlsMarketBlock`, `verifyPlsMarketListing`), enforce `ghostlyPeer === senderPeer` by default whenever `ghostlyPeer` is present, drop entries whose `createdAt` exceeds `now + maxSkewSec`, deduplicate by `${authorXonly}:${id}` keeping the newest `createdAt` (with `"closed"` superseding `"active"` at equal timestamps so same-second cancellations take effect regardless of mesh gossip order), and surface entries with `status === "active"`.

## 5. Headless CLI and `pls --via ghostly` agent integration (WISP 1100)

The headless runtime ([1100](1100-headless.md)) ships `ghostly escrow <propose|join|status|list|fund|release|refund|dispute|arbitrate|cancel|sweep>` and `ghostly escrow market <post|list|close>`, the same `escrow.*` and `escrow.market.*` methods over `<profile>/daemon.sock`, and `pls-agent`'s `--transport ghostly --chat <id>` (`--via ghostly`) adapter invokes those local RPC methods instead of Nostr relays. `escrow propose` takes `--min-confirmations` 1 to 144 and `--timelock-blocks` 0 to 52560 (`ESCROW_LIMITS.maxTimelockBlocks`; 1 or more is `taproot-csv-v1`), the engine's bounds. `ghostly listen` and `ghostly listen --turns` emit `escrow.proposed`, `escrow.joined`, `escrow.funded` (one type for the mempool and the confirmed deposit, told apart by its `state`: `funded_mempool` or `funded_confirmed`), `escrow.cosign_requested`, `escrow.disputed`, `escrow.settled`, and `escrow.cancelled`, with peer-supplied strings (`title`, `reason`, `evidenceNames`, `cancelReason`) isolated under `untrusted`. An owner approval is no event: it is a [WISP 406](406-message-buttons.md) card in `escrowOwnerChat` (`--wait-approval` waits for the tap), or the `confirm` error (exit 5) when no owner chat is set.

## Compatibility and open decisions

- Clients before 1.16 ignore `pls-escrow/1`, `escrow`, and `group-escrow` frames and render `statusCardText` on `kind: "escrow"` messages.
- Clients built before the Mainnet (Beta) opt-in reject every `bitcoin` frame, card and address with `mainnet_disabled`, as § 2.5 required then; a `bitcoin` contract needs all three parties on a client that has the opt-in and has it turned on to join and fund.
- Contracts using `collateralType: "taproot-v0"` export into byte-identical `pls-agent` 0.1.0 `contract.json` (`version: 0`, 4-space indent, no trailing newline).
- Open decisions before Proposed: multi-arbitrator (`quorum > 1`) layouts in compact chat cards versus a dedicated [WISP 1200](1200-marketplace.md) mini-app (`PLS Escrow Studio`), optional Boltz Lightning-to-Taproot funding swaps on Signet, and optional read-only arbitrator reputation badges from [WISP 309](309-nostr-social.md).

## Conformance

An implementation of WISP 208 MUST:

1. recompute `tb1pszsrfeavu5cauef6sfq0e03mykprtyfrd86p2pecpw4jgvwaf4eqdr7v64` and digest `b5bf4b6cb0e63c8503b9bd6f1eebb97df16e98800d8bc20197f5ff72637bb061` for the 2-of-3 Signet golden vector (§ 3.2) and `tb1pyn4575t7s3x4w0g5xzyrd857ty687sdfzy0rkcg4dwtwm2x2mmesttetsu` for the 2-arbitrator Testnet vector;
2. fail closed in `verifyEscrowAddress` on any character mismatch, wrong network prefix, off-curve or duplicate party pubkey, `amountSats < 546`, invalid timelock, a `bc1` address on a test network or a test address on `bitcoin` (`network_mismatch`), or `"bitcoin"` / `"mainnet"` and any `bc1` address unless the profile opted in to Mainnet (Beta) (`mainnet_disabled`, § 2.5);
3. verify BIP-340 `roleBindSig` and `contractSig` across all roles before entering `joined`, and advance `funded_mempool`, `funded_confirmed`, and `settled` only on independent chain verification;
4. reject spends violating the `1 sat/vB` relay floor, exceeding `maxFeePercent` (default `10%`), paying mismatched outputs across candidate leaves, or reusing an already-funded Taproot address;
5. gate agent-initiated deposits and spend signatures on human owner approval whenever `amountSats > escrowAutoApproveSats` (default `0`), and always on `bitcoin` (§ 2.5).

## References

[Payment Negotiation](200-payments.md), [Bitcoin Address Proof](306-bitcoin.md), [Nostr Identity](301-nostr.md), [Nostr Social Layer](309-nostr-social.md), [Paired Chat](401-paired-chat.md), [Status Cards](405-status-cards.md), [Message Buttons](406-message-buttons.md), [Chat Files](501-paired-files.md), [Group Files](503-group-files.md), [Group Mesh](902-group-mesh.md), [Headless Runtime](1100-headless.md), [Apps and Marketplace](1200-marketplace.md), [`pls-agent`](https://github.com/MiguelMedeiros/pls-agent), [Private Law Society PLIPs](https://github.com/PrivateLawSociety/PLIPs), [BIP-340](https://github.com/bitcoin/bips/blob/master/bip-0340.mediawiki), [BIP-341](https://github.com/bitcoin/bips/blob/master/bip-0341.mediawiki), [BIP-342](https://github.com/bitcoin/bips/blob/master/bip-0342.mediawiki).

## Revision log

One file per change in [changes/208-pls-escrow/](changes/208-pls-escrow/) ([how](00-process.md#revisions)). The site lists them here, newest first, and derives the Revision and Updated rows from them.
