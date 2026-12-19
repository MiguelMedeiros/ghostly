// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex as toHex, bytesToNumberBE, hexToBytes as fromHex, numberToBytesBE } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLS_MARKET_KIND,
  PlsEscrowError,
  checkStatusCard,
  computeTaprootKeyPathSighash,
  createIdentity,
  decodeTx,
  encodeTx,
  formatPlsMarketBlock,
  identityFromSeed,
  randomBytes,
  signEscrowSettled,
  signPlsMarketListing,
  toBase64Url,
  txHash,
  utf8Encode,
  verifyEscrowCancel,
  verifyEscrowDispute,
  verifyEscrowPayoutBind,
  verifyEscrowSettled,
  type ButtonsCard,
  type EscrowCard,
  type EscrowSettledFrame,
  type EscrowUtxo,
} from "@ghostly/core";
import { snapshotDatabase, restoreDatabase } from "../src/backup/database";
import { messageAttention } from "../src/engine/attention";
import { sealSecret } from "../src/engine/dataKey";
import { db } from "../src/engine/db";
import { newestMarked } from "../src/engine/groups";
import {
  EscrowEsploraClient,
  EscrowExplorerError,
  escrowExplorerTxUrl,
  normalizeEscrowEsploraUrl,
  type EsploraOutspend,
} from "../src/engine/escrowEsplora";
import {
  ESCROW_MARKET_SEED_KEY,
  ESCROW_MASTER_SEED_KEY,
  EscrowOps,
  buildSignedTaprootKeyPathSweepTx,
  deriveTaprootKeyPathPayout,
  formatPlsEscrowBlock,
  parsePlsEscrowBlock,
} from "../src/engine/escrowOps";
import { GhostlyNode, LIMITED_MODE_ERROR } from "../src/engine/node";
import { clearProfileStores, databaseName, STORES, store, transact, wrap } from "../src/shared/idb";
import { withEdit } from "../src/shared/edits";
import { isHiddenPlsEscrowProtocolMessage, isPurePlsEscrowEnvelope, plsEscrowPreviewLine } from "../src/shared/plsEscrowFilter";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

interface MockChainState {
  tipHeight: number;
  utxosByAddress: Map<string, EscrowUtxo[]>;
  outspends: Map<string, EsploraOutspend>;
  txsById?: Map<string, { vin: { txid: string; vout: number }[]; vout?: { value: number }[] }>;
  broadcastedTxs: string[];
  failFirstEndpoint: boolean;
  /** Every `GET /tx/:txid` answers 503 (an explorer that can't show the coins a transaction spends). */
  failTxLookups?: boolean;
  abortedCalls: number;
}

function createMockEsplora(chain: MockChainState): EscrowEsploraClient {
  return new EscrowEsploraClient({
    maxConcurrent: 2,
    timeoutMs: 5_000,
    urlsByNetwork: {
      mutinynet: ["https://primary-esplora.test/api", "https://fallback-esplora.test/api"],
      signet: ["https://signet-esplora.test/api"],
      testnet4: ["https://testnet4-esplora.test/api"],
      regtest: ["http://127.0.0.1:30000/api"],
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) {
        chain.abortedCalls++;
        throw new Error("Aborted");
      }
      const url = String(input);
      if (chain.failFirstEndpoint && url.startsWith("https://primary-esplora.test/")) {
        throw new Error("Primary endpoint temporarily unreachable");
      }
      if (url.endsWith("/blocks/tip/height")) {
        return new Response(String(chain.tipHeight), { status: 200 });
      }
      const utxoMatch = /\/address\/([^/]+)\/utxo$/u.exec(url);
      if (utxoMatch) {
        const addr = decodeURIComponent(utxoMatch[1]);
        const list = chain.utxosByAddress.get(addr.toLowerCase()) ?? [];
        const wire = list.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.sats,
          status: u.confirmations > 0
            ? { confirmed: true, block_height: chain.tipHeight - u.confirmations + 1 }
            : { confirmed: false },
        }));
        return new Response(JSON.stringify(wire), { status: 200 });
      }
      const outspendMatch = /\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/iu.exec(url);
      if (outspendMatch) {
        const key = `${outspendMatch[1].toLowerCase()}:${outspendMatch[2]}`;
        const os = chain.outspends.get(key) ?? { spent: false, confirmations: 0 };
        const wire = os.spent
          ? {
              spent: true,
              txid: os.txid,
              vin: os.vout ?? 0,
              status: os.confirmations > 0
                ? { confirmed: true, block_height: chain.tipHeight - os.confirmations + 1 }
                : { confirmed: false },
            }
          : { spent: false };
        return new Response(JSON.stringify(wire), { status: 200 });
      }
      const txLookupMatch = /\/tx\/([0-9a-f]{64})$/iu.exec(url);
      if (txLookupMatch && (!init?.method || init.method === "GET")) {
        if (chain.failTxLookups) return new Response("Service Unavailable", { status: 503 });
        const lookupTxid = txLookupMatch[1].toLowerCase();
        const found = chain.txsById?.get(lookupTxid) ?? fixturePrevTxs.get(lookupTxid);
        if (!found) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify(found), { status: 200 });
      }
      if (url.endsWith("/tx") && init?.method === "POST") {
        const hex = String(init.body ?? "").trim().toLowerCase();
        const decoded = decodeTx(fromHex(hex));
        const txid = toHex(Uint8Array.from(txHash(decoded)).reverse());
        chain.broadcastedTxs.push(hex);
        // Automatically mark any spent input outpoints in `chain.outspends` so subsequent polls see on-chain spend!
        for (const inp of decoded.inputs) {
          const prevTxid = toHex( Uint8Array.from(inp.txid).reverse() );
          const key = `${prevTxid}:${inp.vout}`;
          chain.outspends.set(key, { spent: true, txid, vout: 0, confirmations: 1 });
          for (const [addr, list] of chain.utxosByAddress.entries()) {
            chain.utxosByAddress.set(
              addr,
              list.filter((u) => !(u.txid === prevTxid && u.vout === inp.vout)),
            );
          }
        }
        return new Response(txid, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
}

/** The coins `buildFundingTxHex` spends, which the mock Esplora shows at `GET /tx/:txid` (a 200-sat miner fee). */
const fixturePrevTxs = new Map<string, { vin: { txid: string; vout: number }[]; vout: { value: number }[] }>();

function buildFundingTxHex(
  scriptPubKeyHex: string,
  sats: number,
  markerByte = 0x41,
  { knownInput = true }: { knownInput?: boolean } = {},
): { txHex: string; txid: string } {
  const fakePrev = new Uint8Array(32).fill(markerByte);
  if (knownInput) fixturePrevTxs.set(toHex(fakePrev), { vin: [], vout: [{ value: sats + 200 }] });
  const tx = {
    version: 2,
    inputs: [
      {
        txid: fakePrev,
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [new Uint8Array(64).fill(0x11)],
      },
    ],
    outputs: [{ value: BigInt(sats), script: fromHex(scriptPubKeyHex) }],
    lockTime: 0,
  };
  const raw = encodeTx(tx);
  return { txHex: toHex(raw), txid: toHex(Uint8Array.from(txHash(tx)).reverse()) };
}

interface SimPeer {
  name: string;
  key: string;
  ownerPeerKey: string;
  settings: Settings;
  ops: EscrowOps;
  messages: Map<string, StoredMessage[]>;
  stateEmits: number;
}

function createFourPeerGroupHarness(chain: MockChainState) {
  const groupId = "grp_market_01";
  const groupLinkId = `group:${groupId}`;
  const peers: Record<"buyer" | "seller" | "arbitrator" | "attacker", SimPeer> = {} as never;
  const keys = {
    buyer: createIdentity().pubKeyZ32,
    seller: createIdentity().pubKeyZ32,
    arbitrator: createIdentity().pubKeyZ32,
    attacker: createIdentity().pubKeyZ32,
  };

  let msgSeq = 0;

  for (const role of ["buyer", "seller", "arbitrator", "attacker"] as const) {
    const myKey = keys[role];
    const ownerPeerKey = createIdentity().pubKeyZ32;
    const ownerChatId = `owner_${role}`;
    const messages = new Map<string, StoredMessage[]>();
    const settings: Settings = {
      online: true,
      nick: role[0].toUpperCase() + role.slice(1),
      relays: [],
      iceServers: [],
      mints: [],
      mintsInitialized: false,
      escrowAutoApproveSats: 1_000_000, // Default generous in protocol tests; overridden to 0 in WISP 406 gate tests
    };

    const groupView = (): GroupView =>
      ({
        id: groupId,
        name: "PLS Trade Desk",
        createdAt: 1_000,
        profile: "mesh",
        status: "active",
        myKey,
        isAdmin: role === "buyer",
        canSend: true,
        lastMessageAt: 1_000,
        invited: [],
        memberLinks: {},
        members: (["buyer", "seller", "arbitrator", "attacker"] as const).map((r) => ({
          key: keys[r],
          role: r === "buyer" ? "admin" : "member",
          me: r === role,
          nick: r[0].toUpperCase() + r.slice(1),
          online: true,
          missing: 0,
        })),
      }) as unknown as GroupView;

    const links = new Map<string, unknown>([
      [
        ownerChatId,
        {
          myPubKeyZ32: myKey,
          stored: {
            id: ownerChatId,
            peerPubKeyZ32: ownerPeerKey,
            label: "Owner",
          },
        },
      ],
    ]);

    const fakeNode = {
      options: {},
      settings,
      networkOn: true,
      links,
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: {
        view: (id: string) => (id === groupId ? groupView() : undefined),
        views: () => [groupView()],
      },
      storage: {
        getMessages: async (scope: string) => [...(messages.get(scope) ?? [])],
        getMessage: async (scope: string, id: string) =>
          (messages.get(scope) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {
        peers[role].stateEmits++;
      },
      sendMessage: async (params: { linkId: string; text: string; card?: unknown; replyTo?: string }) => {
        const messageId = `me_${++msgSeq}`;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const stored: StoredMessage = {
          id: messageId,
          wireId: `w_${msgSeq}`,
          linkId: params.linkId,
          sender: "me",
          text: params.text,
          timestamp: Date.now() + msgSeq,
          ...(checked && "card" in checked ? { card: checked.card } : {}),
        } as StoredMessage;
        const list = messages.get(params.linkId) ?? [];
        list.push(stored);
        messages.set(params.linkId, list);
        await peers[role].ops.onStoredMessage(stored);
        return { error: null, messageId };
      },
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const scope = `group:${params.groupId}`;
        const messageId = `${myKey}:${++msgSeq}`;
        const ts = Date.now() + msgSeq;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;

        for (const targetRole of ["buyer", "seller", "arbitrator", "attacker"] as const) {
          const isAuthor = targetRole === role;
          const row: StoredMessage = {
            id: messageId,
            linkId: scope,
            sender: isAuthor ? "me" : "peer",
            member: myKey,
            nick: settings.nick,
            text: params.text,
            timestamp: ts,
            ...(card ? { card: structuredClone(card) } : {}),
          } as StoredMessage;
          const targetMsgs = peers[targetRole].messages.get(scope) ?? [];
          targetMsgs.push(row);
          peers[targetRole].messages.set(scope, targetMsgs);
        }
        // Deliver synchronously to author first, then to all group members.
        for (const targetRole of [
          role,
          ...(["buyer", "seller", "arbitrator", "attacker"] as const).filter((r) => r !== role),
        ]) {
          const delivered = peers[targetRole].messages.get(scope)!.find((m) => m.id === messageId)!;
          await peers[targetRole].ops.onStoredMessage(delivered);
        }
        return { error: null, messageId };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        if (params.linkId.startsWith("group:")) {
          for (const targetRole of ["buyer", "seller", "arbitrator", "attacker"] as const) {
            const list = peers[targetRole].messages.get(params.linkId) ?? [];
            const idx = list.findIndex((m) => m.id === params.messageId);
            if (idx >= 0) {
              list[idx] = {
                ...list[idx],
                text: params.text,
                ...(card ? { card: structuredClone(card) } : {}),
              };
              if (targetRole !== role && card?.kind === "escrow") {
                await peers[targetRole].ops.onPeerCardObserved(list[idx], card);
              }
            }
          }
        } else {
          const list = messages.get(params.linkId) ?? [];
          const idx = list.findIndex((m) => m.id === params.messageId);
          if (idx >= 0) {
            list[idx] = {
              ...list[idx],
              text: params.text,
              ...(card ? { card: structuredClone(card) } : {}),
            };
          }
        }
        return { error: null, messageId: params.messageId };
      },
    };

    const ops = new EscrowOps(fakeNode as unknown as GhostlyNode);
    ops.setEsploraClient(createMockEsplora(chain));
    peers[role] = {
      name: role,
      key: myKey,
      ownerPeerKey,
      settings,
      ops,
      messages,
      stateEmits: 0,
    };
  }

  const simulateOwnerButtonTap = async (
    role: "buyer" | "seller" | "arbitrator",
    promptMessageId: string,
    buttonId: "approve" | "reject",
  ) => {
    const peer = peers[role];
    const ownerChatId = `owner_${role}`;
    const original = (peer.messages.get(ownerChatId) ?? []).find((m) => m.id === promptMessageId);
    if (!original) throw new Error(`Owner prompt ${promptMessageId} not found`);
    const label = buttonId === "approve" ? "Approve" : "Reject";
    const reply: StoredMessage = {
      id: `peer_tap_${++msgSeq}`,
      linkId: ownerChatId,
      sender: "peer",
      text: label,
      timestamp: Date.now() + msgSeq,
      replyTo: {
        id: original.wireId ?? original.id,
        messageId: original.id,
        snippet: original.text.slice(0, 60),
        from: "me",
        button: buttonId,
      },
      press: {
        messageId: original.id,
        button: buttonId,
        label,
      },
    } as StoredMessage;
    const list = peer.messages.get(ownerChatId) ?? [];
    list.push(reply);
    peer.messages.set(ownerChatId, list);
    await peer.ops.onStoredMessage(reply);
  };

  return { groupId, groupLinkId, peers, keys, simulateOwnerButtonTap };
}

const liveNodes: GhostlyNode[] = [];

beforeEach(async () => {
  await transact([STORES.settings, STORES.links, STORES.messages], (s) => {
    s[STORES.settings].clear();
    s[STORES.links].clear();
    s[STORES.messages].clear();
  });
});

afterEach(async () => {
  for (const n of liveNodes.splice(0)) {
    await n.shutdown();
  }
});

// Each case drives three or four engines through whole escrows: 0.5-1.5 s alone, past the 5 s default on a busy runner.
describe("EscrowOps WISP 208 Engine Manager", { timeout: 30_000 }, () => {
  it("completes 3-party Taproot propose -> join -> auto-contractSig -> Esplora funding -> 2-of-2 release -> outspend settled + in-place card updates", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: true, // Also exercises automatic Esplora endpoint fallback!
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    // 1. Buyer proposes 85,000 test sats escrow in the group.
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mutinynet SVG Icon Pack",
      network: "mutinynet",
      amountSats: 85_000,
      terms: "Deliver 12 crisp SVG icons under MIT license.",
    });
    const escrowId = proposed.escrow.id;
    expect(proposed.escrow.state).toBe("proposed");
    expect(proposed.cardMessageId).toBeDefined();

    // 2. Seller and Arbitrator claim their open group roles; Buyer's `maybeAutoCompleteMyContractSig` completes the 3rd signature!
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });

    // Wait a tick for Buyer's async `maybeAutoCompleteMyContractSig` broadcast to propagate to all 3 peers.
    await vi.waitFor(async () => {
      const bStatus = await peers.buyer.ops.escrowStatus({ id: escrowId });
      const sStatus = await peers.seller.ops.escrowStatus({ id: escrowId });
      const aStatus = await peers.arbitrator.ops.escrowStatus({ id: escrowId });
      expect(bStatus.state).toBe("joined");
      expect(sStatus.state).toBe("joined");
      expect(aStatus.state).toBe("joined");
      expect(bStatus.recomputedAddress).toMatch(/^tb1p[0-9a-z]{58}$/);
      expect(sStatus.recomputedAddress).toBe(bStatus.recomputedAddress);
      expect(aStatus.recomputedAddress).toBe(bStatus.recomputedAddress);
    });

    const joinedView = await peers.buyer.ops.escrowStatus({ id: escrowId });
    const lockboxAddr = joinedView.recomputedAddress!;

    // Verify Buyer's live `kind: "escrow"` status card was edited in-place with `state: "joined"` and `address: lockboxAddr`!
    const cardMsgAfterJoin = peers.seller.messages
      .get(groupLinkId)!
      .find((m) => m.id === proposed.cardMessageId)!;
    expect(cardMsgAfterJoin.card).toMatchObject({
      kind: "escrow",
      id: escrowId,
      state: "joined",
      address: lockboxAddr,
    });

    // 3. Buyer funds the lockbox with a raw signed deposit transaction and Esplora indexes it at 0-conf, then 1-conf.
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex, txid: fundTxid } = buildFundingTxHex(derived.scriptPubKeyHex, 85_000, 0x21);
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 85_000, confirmations: 0 },
    ]);

    const fundedRes = await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
    expect(fundedRes.status).toBe("completed");
    expect(fundedRes.escrow.state).toBe("funded_mempool");

    // Advance confirmation count on Esplora -> `funded_confirmed`.
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 85_000, confirmations: 2 },
    ]);
    await peers.buyer.ops.pollEscrowNow(escrowId);
    await peers.seller.ops.pollEscrowNow(escrowId);
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");

    // 4. Advisory-only `escrow.settled` spoofing test: Seller broadcasts a premature `escrow.settled` BEFORE collateral is spent on Esplora!
    const prematureSettled: EscrowSettledFrame = {
      t: "escrow",
      v: 1,
      op: "escrow.settled",
      id: escrowId,
      ts: Date.now() + 5_000,
      by: "seller",
      resolution: "release",
      settlementTxid: "aa".repeat(32),
    };
    await peers.seller.ops["publishChatOrGroupMessage"](
      groupLinkId,
      formatPlsEscrowBlock(prematureSettled, "Premature settled claim"),
    );
    await peers.buyer.ops.pollEscrowNow(escrowId);
    // MUST remain `funded_confirmed` because Esplora `outspend` says `{ spent: false }`!
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");

    // 5. Buyer proposes 1-of-2 `release` PSBT -> `settling`; Seller co-signs (2-of-2) and broadcasts final Taproot witness tx!
    const releaseStep1 = await peers.buyer.ops.escrowRelease({
      id: escrowId,
      deliveryDigest: "bb".repeat(32),
    });
    expect(releaseStep1.status).toBe("proposed");
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("settling");

    const releaseStep2 = await peers.seller.ops.escrowRelease({ id: escrowId });
    expect(releaseStep2.status).toBe("completed");
    expect(releaseStep2.txid).toMatch(/^[0-9a-f]{64}$/);

    // Both Buyer and Seller verify Esplora `outspend.spent === true` and transition to `settled`!
    await peers.buyer.ops.pollEscrowNow(escrowId);
    const finalBuyer = await peers.buyer.ops.escrowStatus({ id: escrowId });
    const finalSeller = await peers.seller.ops.escrowStatus({ id: escrowId });
    expect(finalBuyer.state).toBe("settled");
    expect(finalSeller.state).toBe("settled");
    expect(finalBuyer.settlementTxid).toBe(releaseStep2.txid);
    expect(finalBuyer.resolution).toBe("release");
    expect(finalSeller.resolution).toBe("release");

    const cardMsgFinal = peers.seller.messages
      .get(groupLinkId)!
      .find((m) => m.id === proposed.cardMessageId)!;
    expect((cardMsgFinal.card as EscrowCard).state).toBe("settled");
    expect((cardMsgFinal.card as EscrowCard).settlementTxid).toBe(releaseStep2.txid);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("refuses a cancel of a funded or already cancelled escrow before posting anything", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const groupMessages = () => peers.seller.messages.get(groupLinkId)!.length;

    const funded = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Funded cancel",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "Deliver the logo",
    });
    const fundedId = funded.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: fundedId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: fundedId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: fundedId })).state).toBe("joined");
    });
    const lockboxAddr = (await peers.buyer.ops.escrowStatus({ id: fundedId })).recomputedAddress!;
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(fundedId)!.machine)!;
    const { txid } = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0x31);
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [{ txid, vout: 0, sats: 40_000, confirmations: 2 }]);
    await peers.seller.ops.pollEscrowNow(fundedId);
    expect((await peers.seller.ops.escrowStatus({ id: fundedId })).state).toBe("funded_confirmed");

    const beforeFundedCancel = groupMessages();
    await expect(peers.seller.ops.escrowCancel({ id: fundedId, reason: "late" })).rejects.toMatchObject({
      code: "invalid_transition",
      message: expect.stringMatching(/funded_confirmed.*escrow refund/),
    });
    expect(groupMessages()).toBe(beforeFundedCancel);
    expect((await peers.seller.ops.escrowStatus({ id: fundedId })).state).toBe("funded_confirmed");

    // A `joined` record that already holds a seen deposit is refused too, as the receivers refuse it.
    const seen = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Joined with a deposit seen",
      network: "mutinynet",
      amountSats: 20_000,
      terms: "Deliver the icon",
    });
    const seenId = seen.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: seenId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: seenId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: seenId })).state).toBe("joined");
    });
    const seenRec = peers.seller.ops["records"].get(seenId)!;
    seenRec.machine = { ...seenRec.machine, verifiedUtxos: [{ txid: "ab".repeat(32), vout: 0, sats: 20_000 }] };
    const beforeSeenCancel = groupMessages();
    await expect(peers.seller.ops.escrowCancel({ id: seenId })).rejects.toMatchObject({
      code: "invalid_transition",
      message: expect.stringMatching(/current state: joined.*escrow refund/),
    });
    expect(groupMessages()).toBe(beforeSeenCancel);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Cancelled twice",
      network: "mutinynet",
      amountSats: 30_000,
      terms: "Deliver the banner",
    });
    const cancelId = proposed.escrow.id;
    await peers.buyer.ops.escrowCancel({ id: cancelId, reason: "first" });
    expect((await peers.buyer.ops.escrowStatus({ id: cancelId })).state).toBe("cancelled");

    const beforeSecondCancel = groupMessages();
    await expect(peers.buyer.ops.escrowCancel({ id: cancelId, reason: "second" })).rejects.toMatchObject({
      code: "invalid_transition",
      message: expect.stringMatching(/already cancelled/),
    });
    expect(groupMessages()).toBe(beforeSecondCancel);
    expect((await peers.buyer.ops.escrowStatus({ id: cancelId })).cancelReason).toBe("first");

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("takes an escrow out of funded when its verified deposit leaves the chain unspent (mempool, confirmed, or one of two)", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const fundAndLose = async (
      title: string,
      deposits: EscrowUtxo[],
      fundedState: "funded_mempool" | "funded_confirmed",
      remaining: EscrowUtxo[],
    ) => {
      const proposed = await peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title,
        network: "mutinynet",
        amountSats: 50_000,
        terms: "Deliver the files.",
      });
      const id = proposed.escrow.id;
      await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id, role: "seller" });
      await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id, role: "arbitrator" });
      await vi.waitFor(async () => {
        expect((await peers.seller.ops.escrowStatus({ id })).state).toBe("joined");
      });
      const addr = (await peers.seller.ops.escrowStatus({ id })).recomputedAddress!.toLowerCase();

      chain.utxosByAddress.set(addr, deposits);
      await peers.seller.ops.pollEscrowNow(id);
      const funded = await peers.seller.ops.escrowStatus({ id });
      expect(funded.state).toBe(fundedState);
      expect(funded.verifiedUtxos).toHaveLength(deposits.length);

      // The deposit is replaced, dropped or reorged out: no UTXO and an unspent outpoint.
      chain.utxosByAddress.set(addr, remaining);
      await peers.seller.ops.pollEscrowNow(id);
      const after = await peers.seller.ops.escrowStatus({ id });
      expect(after.state).toBe("joined");
      expect(after.verifiedUtxos).toEqual([]);
      expect(after.confirmations).toBe(0);

      // A deposit seen again funds it again.
      chain.utxosByAddress.set(addr, deposits);
      await peers.seller.ops.pollEscrowNow(id);
      expect((await peers.seller.ops.escrowStatus({ id })).state).toBe(fundedState);
    };

    await fundAndLose("Mempool deposit", [{ txid: "a1".repeat(32), vout: 0, sats: 50_000, confirmations: 0 }], "funded_mempool", []);
    await fundAndLose("Confirmed deposit", [{ txid: "b2".repeat(32), vout: 0, sats: 50_000, confirmations: 3 }], "funded_confirmed", []);
    const half = { txid: "c3".repeat(32), vout: 1, sats: 25_000, confirmations: 3 };
    await fundAndLose(
      "Two deposits",
      [half, { txid: "d4".repeat(32), vout: 0, sats: 25_000, confirmations: 3 }],
      "funded_confirmed",
      [half],
    );

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("sees coins sent to a mutually cancelled joined escrow's address on a refresh and in the watcher, so a dispute reaches the arbitrator and the coins can be moved; one cancelled before joining is not read", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Cancelled then paid",
      network: "mutinynet",
      amountSats: 50_000,
      terms: "Deliver one logo.",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const lockboxAddr = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;

    await peers.buyer.ops.escrowCancel({ id: escrowId, reason: "Changed plans" });
    await peers.seller.ops.escrowCancel({ id: escrowId, reason: "Agreed" });
    for (const role of ["buyer", "seller", "arbitrator"] as const) {
      expect((await peers[role].ops.escrowStatus({ id: escrowId })).state).toBe("cancelled");
    }

    // An escrow cancelled before anyone joined has no address the reducer would accept funding on: never read.
    const early = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Cancelled at once",
      network: "mutinynet",
      amountSats: 20_000,
      terms: "Nothing.",
    });
    await peers.buyer.ops.escrowCancel({ id: early.escrow.id });
    expect((await peers.buyer.ops.escrowStatus({ id: early.escrow.id })).state).toBe("cancelled");
    expect(peers.buyer.ops["isWatchable"](peers.buyer.ops["records"].get(early.escrow.id)!)).toBe(false);

    // One cancelled with an address but a contract signature missing is not read either: the reducer would refuse it.
    const joinedRec = peers.buyer.ops["records"].get(escrowId)!;
    const unsigned = structuredClone(joinedRec);
    delete unsigned.machine.roles.arbitrator.contractSig;
    expect(unsigned.machine.recomputedAddress).toBe(lockboxAddr);
    expect(peers.buyer.ops["isWatchable"](unsigned)).toBe(false);
    expect(peers.buyer.ops["isWatchable"](joinedRec)).toBe(true);

    // 50,000 sat reach the cancelled escrow's address after the cancel.
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txid: fundTxid } = buildFundingTxHex(derived.scriptPubKeyHex, 50_000, 0x37);
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 50_000, confirmations: 0 },
    ]);

    // `ghostly escrow status <id> --refresh` reads the address and lifts the escrow to funded.
    const refreshed = await peers.buyer.ops.escrowStatus({ id: escrowId, refresh: true });
    expect(refreshed.state).toBe("funded_mempool");
    expect(refreshed.verifiedUtxos).toEqual([expect.objectContaining({ txid: fundTxid, vout: 0, sats: 50_000 })]);

    // The background watcher reads it too, at the slow pace of a cancelled escrow.
    const sellerRec = peers.seller.ops["records"].get(escrowId)!;
    expect(peers.seller.ops["isWatchable"](sellerRec)).toBe(true);
    expect(peers.seller.ops["watchIntervalOf"](sellerRec)).toBe(5 * 60_000);
    sellerRec.nextPollAt = 0;
    await peers.seller.ops["runWatcherCycle"]();
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("funded_mempool");

    // A dispute opened right after the lift reaches the arbitrator, who has not read the address yet: it reads it
    // before applying the frame, instead of refusing it as terminal.
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 50_000, confirmations: 2 },
    ]);
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("cancelled");
    await peers.buyer.ops.pollEscrowNow(escrowId);
    await peers.buyer.ops.escrowDispute({ id: escrowId, reason: "No logo yet" });
    await vi.waitFor(async () => {
      expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("disputed");
    });

    // The coins can be moved: the arbitrator rules for the buyer and the buyer co-signs the refund.
    const ruling = await peers.arbitrator.ops.escrowArbitrate({ id: escrowId, award: "buyer" });
    expect(ruling.status).toBe("proposed");
    const refund = await peers.buyer.ops.escrowRefund({ id: escrowId });
    expect(refund.status).toBe("completed");
    expect(refund.txid).toMatch(/^[0-9a-f]{64}$/);
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("settled");

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("hides a co-signer's escrow.settled that reaches a member after its own Esplora check settled the escrow, and keeps one naming another txid visible", async () => {
    const chain: MockChainState = {
      tipHeight: 850_050,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Late settled frame",
      network: "mutinynet",
      amountSats: 50_000,
      terms: "Ship the adapter",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const lockbox = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    chain.utxosByAddress.set(lockbox.toLowerCase(), [
      { txid: "52".repeat(32), vout: 0, sats: 50_000, confirmations: 1 },
    ]);
    for (const p of [peers.buyer, peers.seller, peers.arbitrator]) await p.ops.pollEscrowNow(escrowId);
    await peers.buyer.ops.escrowRelease({ id: escrowId });

    // The Arbitrator is slow: the Seller's settlement announcement reaches it only after its own Esplora check.
    const held: StoredMessage[] = [];
    const arbitratorStore = vi
      .spyOn(peers.arbitrator.ops, "onStoredMessage")
      .mockImplementation(async (message) => {
        held.push(message);
      });
    const released = await peers.seller.ops.escrowRelease({ id: escrowId });
    arbitratorStore.mockRestore();
    expect(released.status).toBe("completed");
    await peers.arbitrator.ops.pollEscrowNow(escrowId);
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("settled");

    const late = held.find((m) => m.id === released.messageId)!;
    await peers.arbitrator.ops.onStoredMessage(late);
    expect(late.escrowProtocol).toBe(true);
    expect(isHiddenPlsEscrowProtocolMessage(late)).toBe(true);

    // A signed claim of another settlement txid contradicts the chain: it stays visible.
    const sellerSk = await peers.seller.ops["contractSecretKey"](escrowId, "seller");
    const otherClaim = signEscrowSettled(sellerSk, {
      contractId: escrowId,
      ts: Date.now() + 60_000,
      by: "seller",
      proposalId: "",
      resolution: "release",
      settlementTxid: "ee".repeat(32),
    });
    const sent = await peers.seller.ops["publishChatOrGroupMessage"](
      groupLinkId,
      formatPlsEscrowBlock(otherClaim, `✅ Co-signed and broadcast Taproot escrow ${escrowId} settlement (eeeeeeeeeeee...)`),
    );
    const otherRow = peers.arbitrator.messages.get(groupLinkId)!.find((m) => m.id === sent.messageId)!;
    expect(otherRow.escrowProtocol).toBe(false);
    expect(isHiddenPlsEscrowProtocolMessage(otherRow)).toBe(false);

    // The chain's txid with a claim that fails the reducer's checks (signed by the Seller as the Buyer) stays visible.
    const rejectedBefore = (await peers.arbitrator.ops.escrowStatus({ id: escrowId })).rejectedFrames;
    const forged = signEscrowSettled(sellerSk, {
      contractId: escrowId,
      ts: Date.now() + 120_000,
      by: "buyer",
      proposalId: "",
      resolution: "release",
      settlementTxid: (await peers.arbitrator.ops.escrowStatus({ id: escrowId })).settlementTxid!,
    });
    const forgedSent = await peers.seller.ops["publishChatOrGroupMessage"](
      groupLinkId,
      formatPlsEscrowBlock(forged, `✅ Co-signed and broadcast Taproot escrow ${escrowId} settlement (forged...)`),
    );
    const forgedRow = peers.arbitrator.messages.get(groupLinkId)!.find((m) => m.id === forgedSent.messageId)!;
    expect(forgedRow.escrowProtocol).toBe(false);
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).rejectedFrames).toBe(rejectedBefore + 1);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("handles dispute + arbitrator 2-of-3 dispute_award ruling + winner co-sign, and cooperative refund", async () => {
    const chain: MockChainState = {
      tipHeight: 850_100,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "API Integration Milestone",
      network: "signet",
      amountSats: 60_000,
      terms: "Pass all integration tests",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    const lockbox = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    chain.utxosByAddress.set(lockbox.toLowerCase(), [
      { txid: "33".repeat(32), vout: 0, sats: 60_000, confirmations: 1 },
    ]);
    await peers.buyer.ops.pollEscrowNow(escrowId);
    await peers.seller.ops.pollEscrowNow(escrowId);
    await peers.arbitrator.ops.pollEscrowNow(escrowId);

    // Buyer opens a dispute with SHA-256 evidence.
    await peers.buyer.ops.escrowDispute({
      id: escrowId,
      reason: "Tests fail on arm64",
      evidence: [{ fileId: "pf_log1", name: "ci.log", size: 512, sha256: "cc".repeat(32) }],
    });
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("disputed");

    // Non-arbitrator cannot call `escrowArbitrate`.
    await expect(
      peers.buyer.ops.escrowArbitrate({ id: escrowId, award: "buyer" }),
    ).rejects.toThrow(PlsEscrowError);

    // Arbitrator issues 1-of-2 `dispute_award` ruling awarding Buyer!
    const arbRes = await peers.arbitrator.ops.escrowArbitrate({ id: escrowId, award: "buyer" });
    expect(arbRes.status).toBe("proposed");
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).activeProposalIntent).toBe("dispute_award");

    // Buyer co-signs the Arbitrator's `dispute_award` via `escrowRefund` (2-of-2 `buyer_arbitrator` leaf) and broadcasts!
    const finalized = await peers.buyer.ops.escrowRefund({ id: escrowId });
    expect(finalized.status).toBe("completed");
    expect(finalized.txid).toMatch(/^[0-9a-f]{64}$/);
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("settled");
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).resolution).toBe("dispute_award");
    await peers.arbitrator.ops.pollEscrowNow(escrowId);
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).resolution).toBe("dispute_award");

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("records no resolution for a collateral spend that matches no proposal it verified", async () => {
    const chain: MockChainState = {
      tipHeight: 850_150,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Logo redesign",
      network: "signet",
      amountSats: 50_000,
      terms: "Three logo variants",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    const lockbox = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    const fundTxid = "44".repeat(32);
    chain.utxosByAddress.set(lockbox.toLowerCase(), [{ txid: fundTxid, vout: 0, sats: 50_000, confirmations: 3 }]);
    await peers.seller.ops.pollEscrowNow(escrowId);
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");

    // A release proposal sits in the slots, but the collateral is spent by a transaction that is not it.
    const proposal = await peers.buyer.ops.escrowRelease({ id: escrowId, deliveryDigest: "bb".repeat(32) });
    expect(proposal.status).toBe("proposed");
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).activeProposalIntent).toBe("release");

    const unknownSpend = "ab".repeat(32);
    chain.utxosByAddress.set(lockbox.toLowerCase(), []);
    chain.outspends.set(`${fundTxid}:0`, { spent: true, txid: unknownSpend, vout: 0, confirmations: 1 });
    await peers.seller.ops.pollEscrowNow(escrowId);
    await peers.arbitrator.ops.pollEscrowNow(escrowId);

    for (const peer of [peers.seller, peers.arbitrator]) {
      const view = await peer.ops.escrowStatus({ id: escrowId });
      expect(view.state).toBe("settled");
      expect(view.settlementTxid).toBe(unknownSpend);
      expect(view.resolution).toBeUndefined();
    }

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("co-signs on a confirm only the proposal its preview showed: a proposal swapped in before the confirm is shown again", async () => {
    const chain: MockChainState = {
      tipHeight: 850_150,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Confirm what was shown",
      network: "signet",
      amountSats: 60_000,
      terms: "The buyer's confirm co-signs the award it was shown",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const lockbox = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    chain.utxosByAddress.set(lockbox.toLowerCase(), [{ txid: "34".repeat(32), vout: 0, sats: 60_000, confirmations: 1 }]);
    for (const p of [peers.buyer, peers.seller, peers.arbitrator]) await p.ops.pollEscrowNow(escrowId);
    await peers.buyer.ops.escrowDispute({ id: escrowId, reason: "Not delivered" });

    const fullAward = await peers.arbitrator.ops.escrowArbitrate({ id: escrowId, award: "buyer" });
    expect(fullAward.status).toBe("proposed");

    // The buyer is shown the award paying it the whole collateral.
    const shown = await peers.buyer.ops.escrowRefund({ id: escrowId });
    expect(shown.status).toBe("approval_required");
    expect(shown.preview).toMatchObject({ action: "refund", proposalId: fullAward.proposalId });
    const roles = peers.buyer.ops["records"].get(escrowId)!.machine.roles;
    const buyerPayout = roles.buyer.payoutAddress!;
    expect(shown.preview!.outputs).toEqual([{ address: buyerPayout, sats: 60_000 - shown.preview!.feeSats }]);

    // Before the buyer confirms, the arbitrator replaces it with an award paying the buyer 546 sats.
    const swapped = await peers.arbitrator.ops.escrowArbitrate({
      id: escrowId,
      outputs: [{ address: buyerPayout, sats: 546 }],
      restTo: roles.seller.payoutAddress!,
    });
    expect(swapped.status).toBe("proposed");
    expect(peers.buyer.ops["records"].get(escrowId)!.machine.arbitratorProposal?.proposalId).toBe(swapped.proposalId);

    // A confirm that names no proposal co-signs none: the new award is shown instead.
    const reshown = await peers.buyer.ops.escrowRefund({ id: escrowId, confirmedOwner: true });
    expect(reshown.status).toBe("approval_required");
    expect(reshown.preview).toMatchObject({ action: "refund", proposalId: swapped.proposalId });
    expect(reshown.preview!.outputs).toContainEqual({ address: buyerPayout, sats: 546 });
    // A confirm that names the award shown first, now gone, is refused and proposes nothing in its place.
    const messagesBefore = peers.buyer.messages.get(groupLinkId)!.length;
    await expect(
      peers.buyer.ops.escrowRefund({ id: escrowId, proposalId: fullAward.proposalId, confirmedOwner: true }),
    ).rejects.toThrow(PlsEscrowError);
    expect(peers.buyer.messages.get(groupLinkId)!.length).toBe(messagesBefore);
    expect(chain.broadcastedTxs).toEqual([]);

    // A confirm that names the award shown co-signs it.
    const done = await peers.buyer.ops.escrowRefund({
      id: escrowId,
      proposalId: reshown.preview!.proposalId,
      confirmedOwner: true,
    });
    expect(done).toMatchObject({ status: "completed", proposalId: swapped.proposalId });
    expect(chain.broadcastedTxs).toHaveLength(1);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("rejects spoofed group sender frames, latches addressMismatch on tampered cards/joins, and refuses Mainnet & address reuse", async () => {
    const chain: MockChainState = {
      tipHeight: 850_200,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, keys } = createFourPeerGroupHarness(chain);

    // Hard Mainnet block (`ESCROW_MAINNET_ENABLED = false`)
    await expect(
      peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Mainnet forbidden",
        network: "mainnet" as never,
        amountSats: 50_000,
        terms: "nope",
      }),
    ).rejects.toMatchObject({ code: "mainnet_disabled" });

    // Pinned proposal where Seller and Arbitrator are explicitly pinned to `keys.seller` and `keys.arbitrator`.
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Pinned group contract",
      network: "mutinynet",
      amountSats: 50_000,
      terms: "Strict sender auth",
      sellerPeer: keys.seller,
      arbitratorPeer: keys.arbitrator,
    });
    const escrowId = proposed.escrow.id;

    // Attacker in the group tries to forge `join` as seller AND `cancel` as buyer -> rejected!
    await expect(
      peers.attacker.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" }),
    ).rejects.toMatchObject({ code: "invalid_signature" });

    const spoofCancel = {
      t: "escrow" as const,
      v: 1 as const,
      op: "escrow.cancel" as const,
      id: escrowId,
      ts: Date.now() + 1_000,
      by: "buyer" as const,
      reason: "Spoofed by attacker",
    };
    await peers.attacker.ops["publishChatOrGroupMessage"](
      groupLinkId,
      formatPlsEscrowBlock(spoofCancel, "Spoof cancel"),
    );
    const afterSpoof = await peers.buyer.ops.escrowStatus({ id: escrowId });
    expect(afterSpoof.state).toBe("proposed");
    expect(afterSpoof.rejectedFrames).toBeGreaterThan(0);

    // Legitimate Seller and Arbitrator join -> `joined`.
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    // Address reuse guard (`address_in_use`): if Esplora already reports prior UTXOs on the derived address before funding, `escrowFund` refuses unless `allowSharedAddress`!
    const validAddr = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    chain.utxosByAddress.set(validAddr.toLowerCase(), [
      { txid: "99".repeat(32), vout: 0, sats: 1_000, confirmations: 6 },
    ]);
    await expect(peers.buyer.ops.escrowFund({ id: escrowId })).rejects.toMatchObject({
      code: "address_in_use",
    });

    // Now test `addressMismatch` hard block when the proposer publishes a spoofed `kind: "escrow"` card address!
    const bogusTaproot = "tb1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wq74qx9k";
    const fromBuyer = { id: "card_edit", linkId: groupLinkId, sender: "peer", member: keys.buyer, text: "", timestamp: 1 } as StoredMessage;
    await peers.seller.ops.onPeerCardObserved(fromBuyer, {
      kind: "escrow",
      id: escrowId,
      address: bogusTaproot,
    });
    const mismatched = await peers.seller.ops.escrowStatus({ id: escrowId });
    expect(mismatched.addressMismatch).toBe(true);
    // A card's address is what a depositor reads: funding is refused.
    await expect(peers.seller.ops.escrowFund({ id: escrowId })).rejects.toMatchObject({
      code: "address_mismatch",
    });

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("takes the address check only from the proposer's cards: another member's card-shaped text does not freeze a funded escrow", async () => {
    const chain: MockChainState = {
      tipHeight: 850_300,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupId, groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Card sender check",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "Only the proposer's card is checked.",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      for (const role of ["buyer", "seller", "arbitrator"] as const) {
        expect((await peers[role].ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      }
    });
    const lockboxAddr = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex, txid } = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0x31);
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [{ txid, vout: 0, sats: 40_000, confirmations: 2 }]);
    await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
    for (const role of ["buyer", "seller", "arbitrator"] as const) await peers[role].ops.pollEscrowNow(escrowId);
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");

    const cardText = (card: Record<string, unknown>) => `\`\`\`pls-escrow-card\n${JSON.stringify(card)}\n\`\`\``;
    const send = (role: "buyer" | "seller" | "attacker", card: Record<string, unknown>) =>
      (peers[role].ops["node"] as GhostlyNode).sendGroupMessage({ groupId, text: cardText(card) } as never);
    const mismatched = async () =>
      Promise.all((["buyer", "seller", "arbitrator"] as const).map(async (r) => (await peers[r].ops.escrowStatus({ id: escrowId })).addressMismatch));

    // A member with no role, then a party that did not propose: neither card latches the check.
    await send("attacker", { kind: "escrow", id: escrowId, state: "proposed", address: "x" });
    await send("seller", { kind: "escrow", id: escrowId, state: "funded_confirmed", address: "tb1p" + "q".repeat(58) });
    expect(await mismatched()).toEqual([false, false, false]);
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("funded_confirmed");

    // Once funded, not even the proposer's card stops the others: the arbitrator still rules and the seller still takes the award.
    await send("buyer", { kind: "escrow", id: escrowId, state: "proposed", address: "x" });
    expect(await mismatched()).toEqual([false, false, false]);
    await peers.seller.ops.escrowDispute({ id: escrowId, reason: "Paid, nothing released", evidence: [] });
    expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("disputed");
    await send("buyer", { kind: "escrow", id: escrowId, state: "proposed", address: "x" });
    expect(await mismatched()).toEqual([false, false, false]);
    expect((await peers.arbitrator.ops.escrowArbitrate({ id: escrowId, award: "seller" })).status).toBe("proposed");
    const awarded = await peers.seller.ops.escrowRelease({ id: escrowId });
    expect(awarded.status).toBe("completed");
    expect(awarded.txid).toMatch(/^[0-9a-f]{64}$/);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("the proposer's card in the funding window refuses only funding: the coins confirm, and the award and release still go through", async () => {
    const chain: MockChainState = {
      tipHeight: 850_400,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupId, groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Funding window",
      network: "mutinynet",
      amountSats: 45_000,
      terms: "A card posted while the coins are on their way.",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      for (const role of ["buyer", "seller", "arbitrator"] as const) {
        expect((await peers[role].ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      }
    });

    // While every client reads `joined`, the buyer posts a card with another address: funding is refused for the others.
    const node = peers.buyer.ops["node"] as GhostlyNode;
    await node.sendGroupMessage({
      groupId,
      text: `\`\`\`pls-escrow-card\n${JSON.stringify({ kind: "escrow", id: escrowId, state: "joined", address: "x" })}\n\`\`\``,
    } as never);
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).addressMismatch).toBe(true);
    await expect(peers.seller.ops.escrowFund({ id: escrowId })).rejects.toMatchObject({ code: "address_mismatch" });

    // The buyer's coins land at the lockbox anyway.
    const lockboxAddr = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex, txid } = buildFundingTxHex(derived.scriptPubKeyHex, 45_000, 0x41);
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [{ txid, vout: 0, sats: 45_000, confirmations: 0 }]);
    await peers.buyer.ops.escrowFund({ id: escrowId, txHex });

    // The watchers still run: the coins confirm on every client, and the card no longer shows once funded.
    chain.utxosByAddress.set(lockboxAddr.toLowerCase(), [{ txid, vout: 0, sats: 45_000, confirmations: 2 }]);
    for (const role of ["buyer", "seller", "arbitrator"] as const) await peers[role].ops.pollEscrowNow(escrowId);
    for (const role of ["buyer", "seller", "arbitrator"] as const) {
      const view = await peers[role].ops.escrowStatus({ id: escrowId });
      expect(view.state).toBe("funded_confirmed");
      expect(view.addressMismatch).toBe(false);
    }

    await peers.seller.ops.escrowDispute({ id: escrowId, reason: "Delivered, not released", evidence: [] });
    expect((await peers.arbitrator.ops.escrowArbitrate({ id: escrowId, award: "seller" })).status).toBe("proposed");
    const awarded = await peers.seller.ops.escrowRelease({ id: escrowId });
    expect(awarded.status).toBe("completed");
    expect(awarded.txid).toMatch(/^[0-9a-f]{64}$/);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("a join the engine refuses for its address does not freeze the escrow: a member's self-signed join for the open slot with a wrong address leaves it usable", async () => {
    const chain: MockChainState = {
      tipHeight: 850_350,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, keys } = createFourPeerGroupHarness(chain);
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Open seller slot",
      network: "mutinynet",
      amountSats: 30_000,
      terms: "The seller slot is open to the group.",
      arbitratorPeer: keys.arbitrator,
    });
    const escrowId = proposed.escrow.id;
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });

    // The attacker's join is genuine and self-signed, but says another lockbox address.
    const attackerNode = peers.attacker.ops["node"] as unknown as { sendGroupMessage: (p: { text: string }) => Promise<unknown> };
    const realSend = attackerNode.sendGroupMessage;
    // A valid Taproot address that is not this contract's lockbox: the buyer's payout address.
    const otherLockbox = proposed.escrow.roles.buyer.payoutAddress!;
    expect(otherLockbox).toMatch(/^tb1p[0-9a-z]{58}$/);
    let forged = false;
    attackerNode.sendGroupMessage = (p) => {
      const text = p.text.replace(/("recomputedAddress"\s*:\s*")tb1p[0-9a-z]{58}"/, (_m, head: string) => `${head}${otherLockbox}"`);
      forged ||= text !== p.text;
      return realSend({ ...p, text });
    };
    await peers.attacker.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    attackerNode.sendGroupMessage = realSend;
    expect(forged).toBe(true);

    for (const role of ["buyer", "seller", "arbitrator"] as const) {
      const view = await peers[role].ops.escrowStatus({ id: escrowId });
      expect(view.rejectedFrames).toBeGreaterThan(0);
      expect(view.addressMismatch).toBe(false);
      expect(view.state).toBe("proposed");
    }

    // The real seller still joins and the contract completes.
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await vi.waitFor(async () => {
      for (const role of ["buyer", "seller", "arbitrator"] as const) {
        expect((await peers[role].ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      }
    });
    expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).addressMismatch).toBe(false);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("enforces WISP 406 human-in-the-loop owner approval gate (escrowAutoApproveSats = 0, unsafe_owner_chat refusal, Approve/Reject buttons)", async () => {
    const chain: MockChainState = {
      tipHeight: 850_300,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, simulateOwnerButtonTap } = createFourPeerGroupHarness(chain);

    // Configure Buyer with strict default `escrowAutoApproveSats = 0`!
    peers.buyer.settings.escrowAutoApproveSats = 0;

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Owner-gated milestone",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "Owner must tap Approve",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex } = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0x55);

    // 1. Without `ownerChat` or `confirmedOwner`, `escrowFund` returns `approval_required` preview without broadcasting!
    const reqPreview = await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
    expect(reqPreview.status).toBe("approval_required");
    expect(chain.broadcastedTxs).toHaveLength(0);

    // 2. Setting `ownerChat` to the escrow group itself is refused (`unsafe_owner_chat`)!
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: groupLinkId }),
    ).rejects.toThrow(/unsafe_owner_chat/);

    // 3. Configure private `owner_buyer` chat -> posts WISP 406 `Approve` / `Reject` buttons card; Reject refuses!
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";
    const pendingReject = await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
    expect(pendingReject.status).toBe("pending_owner_approval");
    expect(pendingReject.pendingApproval?.approvalId).toMatch(/^esc-ok-/);

    await simulateOwnerButtonTap("buyer", pendingReject.pendingApproval!.messageId, "reject");
    await expect(
      peers.buyer.ops.escrowFund({
        id: escrowId,
        txHex,
        approvalId: pendingReject.pendingApproval!.approvalId,
      }),
    ).rejects.toThrow(/Owner rejected/);

    // Verify the WISP 406 buttons card on `owner_buyer` was closed after the tap!
    const closedPrompt = peers.buyer.messages
      .get("owner_buyer")!
      .find((m) => m.id === pendingReject.pendingApproval!.messageId)!;
    expect((closedPrompt.card as ButtonsCard).closed).toBe(true);

    // 4. Now test `--wait-approval` where Owner taps `Approve` while `escrowFund` awaits!
    chain.utxosByAddress.set(derived.address.toLowerCase(), []);
    const waitPromise = peers.buyer.ops.escrowFund({
      id: escrowId,
      txHex,
      waitForApproval: true,
      approvalTimeoutMs: 5_000,
    });
    await vi.waitFor(() => {
      const ownerMsgs = peers.buyer.messages.get("owner_buyer") ?? [];
      expect(ownerMsgs.filter((m) => m.card?.kind === "buttons")).toHaveLength(2);
    });
    const secondPrompt = peers.buyer.messages
      .get("owner_buyer")!
      .filter((m) => m.card?.kind === "buttons")
      .at(-1)!;
    await simulateOwnerButtonTap("buyer", secondPrompt.id, "approve");

    const approvedFund = await waitPromise;
    expect(approvedFund.status).toBe("completed");
    expect(chain.broadcastedTxs).toHaveLength(1);

    // Reusing a consumed `approvalId` or mutating amountSats fails closed!
    const secondApprovalId = (secondPrompt.card as ButtonsCard).id;
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, approvalId: secondApprovalId }),
    ).rejects.toThrow(/already consumed/);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("states the deposit's real miner fee in its approval: the connected wallet's prepared fee, or a pasted transaction's inputs minus outputs", async () => {
    const chain: MockChainState = {
      tipHeight: 850_350,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Fee shown before the deposit",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "The approval names the miner fee",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;

    // 1. A pasted transaction: the fee is what the coins it spends hold, minus what it pays out.
    const { txHex } = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0x56);
    chain.txsById!.set("56".repeat(32), { vin: [], vout: [{ value: 40_331 }] });
    const rawPreview = await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
    expect(rawPreview.status).toBe("approval_required");
    expect(rawPreview.preview).toMatchObject({ action: "fund", amountSats: 40_000, feeSats: 331 });
    // One whose coins Esplora can't show has an unknown fee, not 0: it is refused, even confirmed with `maxFeeSats: 0`.
    const unknown = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0x57, { knownInput: false });
    await expect(peers.buyer.ops.escrowFund({ id: escrowId, txHex: unknown.txHex })).rejects.toMatchObject({
      code: "invalid_psbt_or_tx",
      message: expect.stringMatching(/fee .*unknown/),
    });
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex: unknown.txHex, confirmedOwner: true, maxFeeSats: 0 }),
    ).rejects.toMatchObject({ code: "invalid_psbt_or_tx" });
    // Nor does an Esplora that fails the lookup (503) price a known transaction at 0.
    chain.failTxLookups = true;
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, confirmedOwner: true, maxFeeSats: 0 }),
    ).rejects.toMatchObject({ code: "invalid_psbt_or_tx" });
    chain.failTxLookups = false;
    expect(chain.broadcastedTxs).toHaveLength(0);

    // 2. The connected wallet: it prepares first, so the approval states its fee; asked-for approval unlocks the coins.
    const fundTxid = "ab".repeat(32);
    const prepare = vi.fn(async (_target: unknown, amount: number, _feeCap: number) => ({
      fee: 187,
      prepared: { txid: fundTxid, address: derived.address, amount, fee: 187 },
    }));
    const execute = vi.fn(async (review: { fee: number }, prepared: { txid: string }) => ({
      txid: prepared.txid,
      settled: false,
      fee: review.fee,
    }));
    const release = vi.fn(async () => {});
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = {
      testnet: { sources: { active: { info: async () => ({ network: "mutinynet" }) } }, adapter: { prepare, execute, release } },
    };
    const walletPreview = await peers.buyer.ops.escrowFund({ id: escrowId });
    expect(walletPreview.status).toBe("approval_required");
    expect(walletPreview.preview).toMatchObject({ action: "fund", amountSats: 40_000, feeSats: 187 });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();

    const done = await peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true });
    expect(done).toMatchObject({ status: "completed", txid: fundTxid });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toMatchObject({ amount: 40_000, fee: 187, address: derived.address });
    expect(release).toHaveBeenCalledTimes(1);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("refuses a Mainnet deposit approved after Mainnet (Beta) was turned off while it waited, and unlocks its coins", async () => {
    const chain: MockChainState = {
      tipHeight: 850_355,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, simulateOwnerButtonTap } = createFourPeerGroupHarness(chain);
    for (const p of Object.values(peers)) p.settings.escrowMainnetBeta = true;
    peers.buyer.settings.escrowAutoApproveSats = 0;
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mainnet deposit",
      network: "bitcoin",
      amountSats: 40_000,
      terms: "Checked again after the approval",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;

    const prepare = vi.fn(async (_target: unknown, amount: number, _feeCap: number) => ({
      fee: 187,
      prepared: { txid: "cd".repeat(32), address: derived.address, amount, fee: 187 },
    }));
    const execute = vi.fn(async (review: { fee: number }, prepared: { txid: string }) => ({
      txid: prepared.txid,
      settled: false,
      fee: review.fee,
    }));
    const release = vi.fn(async () => {});
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = {
      mainnet: { sources: { active: { info: async () => ({ network: "bitcoin" }) } }, adapter: { prepare, execute, release } },
    };

    const waitPromise = peers.buyer.ops.escrowFund({ id: escrowId, waitForApproval: true, approvalTimeoutMs: 5_000 });
    await vi.waitFor(() => {
      expect((peers.buyer.messages.get("owner_buyer") ?? []).filter((m) => m.card?.kind === "buttons")).toHaveLength(1);
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    peers.buyer.settings.escrowMainnetBeta = false;
    const prompt = peers.buyer.messages.get("owner_buyer")!.find((m) => m.card?.kind === "buttons")!;
    await simulateOwnerButtonTap("buyer", prompt.id, "approve");

    await expect(waitPromise).rejects.toMatchObject({ code: "mainnet_disabled" });
    expect(execute).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(chain.broadcastedTxs).toHaveLength(0);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("funds a deposit the owner approved when the wallet prices it again at a fee no higher than the approved one, and refuses a higher one", async () => {
    const chain: MockChainState = {
      tipHeight: 850_360,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, simulateOwnerButtonTap } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Approved, then funded",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "The owner approves the deposit before it goes out",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;

    // The wallet prices each preparation afresh (a new block's fee estimate, another pick of coins): 187 sats when the
    // owner is asked, then whatever `fees` holds next.
    const fees = [187];
    const prepare = vi.fn(async (_target: unknown, amount: number, feeCap: number) => {
      const fee = fees.shift()!;
      if (fee > feeCap) throw new Error(`The fee (${fee} sats) is above your limit of ${feeCap}`);
      return { fee, prepared: { txid: "cd".repeat(32), address: derived.address, amount, fee } };
    });
    const execute = vi.fn(async (review: { fee: number }, prepared: { txid: string }) => ({
      txid: prepared.txid,
      settled: false,
      fee: review.fee,
    }));
    const release = vi.fn(async () => {});
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = {
      testnet: { sources: { active: { info: async () => ({ network: "mutinynet" }) } }, adapter: { prepare, execute, release } },
    };

    const asked = await peers.buyer.ops.escrowFund({ id: escrowId });
    expect(asked.status).toBe("pending_owner_approval");
    expect(asked.pendingApproval).toMatchObject({ amountSats: 40_000, feeSats: 187 });
    expect(release).toHaveBeenCalledTimes(1);
    await simulateOwnerButtonTap("buyer", asked.pendingApproval!.messageId, "approve");
    const approvalId = asked.pendingApproval!.approvalId;

    // 1. Priced higher now: refused before anything is signed, and the approval stays for a later try.
    fees.push(240);
    await expect(peers.buyer.ops.escrowFund({ id: escrowId, approvalId })).rejects.toThrow(
      "The fee (240 sats) is above your limit of 187",
    );
    expect(execute).not.toHaveBeenCalled();

    // 2. Priced lower: the approval holds, and the deposit goes out at the fee it now costs.
    fees.push(176);
    const done = await peers.buyer.ops.escrowFund({ id: escrowId, approvalId });
    expect(done).toMatchObject({ status: "completed", txid: "cd".repeat(32) });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toMatchObject({ amount: 40_000, fee: 176, address: derived.address });

    // 3. An approval the gate refuses keeps its own reason, whatever the wallet prices now: used, for another escrow or
    // action, or past its time. One the owner refused says so.
    fees.push(240);
    await expect(peers.buyer.ops.escrowFund({ id: escrowId, approvalId })).rejects.toThrow(/already consumed/);
    fees.length = 0;
    fees.push(187);
    const again = await peers.buyer.ops.escrowFund({ id: escrowId });
    const open = peers.buyer.ops["approvals"].get(again.pendingApproval!.approvalId)!;
    const tries: [Partial<typeof open>, RegExp][] = [
      [{ escrowId: "esc_other" }, /does not match/],
      [{ action: "release" }, /does not match/],
      [{ expiresAt: Date.now() - 1 }, /expired/],
    ];
    for (const [change, reason] of tries) {
      const kept = { ...open };
      Object.assign(open, change);
      fees.push(240);
      await expect(peers.buyer.ops.escrowFund({ id: escrowId, approvalId: open.approvalId })).rejects.toThrow(reason);
      Object.assign(open, kept);
    }
    // Only the fee is loosened: another amount at a fee under the approved one still does not match.
    fees.push(176);
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, approvalId: open.approvalId, amountSats: 41_000 }),
    ).rejects.toThrow(/does not match/);
    await simulateOwnerButtonTap("buyer", again.pendingApproval!.messageId, "reject");
    fees.push(176);
    await expect(peers.buyer.ops.escrowFund({ id: escrowId, approvalId: open.approvalId })).rejects.toThrow(/Owner rejected/);
    expect(execute).toHaveBeenCalledTimes(1);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("funds a Mutinynet escrow from the source that pays it: the BDK wallet on mutinynet, Bitcoin Core on its signet; another chain is refused", async () => {
    const { BitcoinService } = await import("../src/engine/paymentAdapters/providers/bitcoinService");
    const { FakeOnchainProvider, fakeOnchain } = await import("../src/engine/paymentAdapters/providers/testing");
    const chain: MockChainState = {
      tipHeight: 850_370,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Paid from the wallet on Mutinynet",
      network: "mutinynet",
      amountSats: 30_000,
      terms: "The deposit comes from the in-app wallet",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;

    // The real Bitcoin service sits between the escrow and the source: its `prepare` refuses a target that is not on
    // the network the source reports.
    const services: { stop(): Promise<void> }[] = [];
    const connect = async (id: string, network: "mutinynet" | "signet" | "testnet") => {
      const provider = new FakeOnchainProvider();
      provider.info = (async () => ({ network, alias: id })) as unknown as typeof provider.info;
      const service = new BitcoinService(
        "testnet",
        () => [{ ...fakeOnchain, id, networks: [network], create: async () => provider }],
        () => ({ platform: "web", cashu: {} as never }),
        vi.fn(),
      );
      services.push(service);
      await service.start();
      await service.sources.set(id, { token: "t" });
      (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = { testnet: service };
      return provider;
    };

    // 1. The in-app BDK wallet on Mutinynet says "mutinynet": it prepares the deposit, and the approval states its fee.
    const bdk = await connect("bdk", "mutinynet");
    const viaBdk = await peers.buyer.ops.escrowFund({ id: escrowId });
    expect(viaBdk.status).toBe("approval_required");
    expect(viaBdk.preview).toMatchObject({ action: "fund", amountSats: 30_000, feeSats: 282 });
    expect(bdk.released).toHaveLength(1);

    // 2. Bitcoin Core on a Mutinynet node names that custom signet "signet": it still pays.
    const core = await connect("bitcoind", "signet");
    const viaCore = await peers.buyer.ops.escrowFund({ id: escrowId });
    expect(viaCore.status).toBe("approval_required");
    expect(viaCore.preview).toMatchObject({ action: "fund", amountSats: 30_000, feeSats: 282 });
    expect(core.released).toHaveLength(1);

    // 3. A source on another chain is refused before anything is built: a testnet wallet, or BDK on the public signet.
    const testnet = await connect("bitcoind", "testnet");
    await expect(peers.buyer.ops.escrowFund({ id: escrowId })).rejects.toThrow("Your Bitcoin source is on testnet, not mutinynet");
    const publicSignet = await connect("bdk", "signet");
    await expect(peers.buyer.ops.escrowFund({ id: escrowId })).rejects.toThrow("Your Bitcoin source is on signet, not mutinynet");
    expect([...testnet.released, ...testnet.broadcasts, ...publicSignet.released, ...publicSignet.broadcasts]).toEqual([]);

    // 4. Approved, the BDK wallet on Mutinynet broadcasts the deposit it prepared.
    const paying = await connect("bdk", "mutinynet");
    const done = await peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true });
    expect(done.status).toBe("completed");
    expect(paying.broadcasts).toHaveLength(1);
    expect(done).toMatchObject({ txid: paying.broadcasts[0] });
    expect(paying.txs.get(paying.broadcasts[0]!)?.prepared).toMatchObject({ address: derived.address, amount: 30_000 });

    for (const s of services) await s.stop();
    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("sends a confirmed deposit only at a fee no higher than its preview showed: a higher one is shown and asked again, nothing broadcast", async () => {
    const { BitcoinService } = await import("../src/engine/paymentAdapters/providers/bitcoinService");
    const { FakeOnchainProvider, fakeOnchain } = await import("../src/engine/paymentAdapters/providers/testing");
    const chain: MockChainState = {
      tipHeight: 850_375,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Confirmed at the fee shown",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "The deposit pays no more than the fee its confirm showed",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;

    // The real Bitcoin service over a fake BDK wallet on Mutinynet that prices each preparation at the next fee rate
    // (a new block's estimate): 141 vB at `rates[i]` sat/vB.
    const provider = new FakeOnchainProvider();
    provider.info = (async () => ({ network: "mutinynet", alias: "bdk" })) as unknown as typeof provider.info;
    const rates = [2];
    const prepareSend = provider.prepareSend.bind(provider);
    provider.prepareSend = (request) => prepareSend({ ...request, feeRate: rates.shift() ?? 2 });
    const service = new BitcoinService(
      "testnet",
      () => [{ ...fakeOnchain, id: "bdk", networks: ["mutinynet"], create: async () => provider }],
      () => ({ platform: "web", cashu: {} as never }),
      vi.fn(),
    );
    await service.start();
    await service.sources.set("bdk", { token: "t" });
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = { testnet: service };

    const shown = await peers.buyer.ops.escrowFund({ id: escrowId });
    expect(shown.status).toBe("approval_required");
    expect(shown.preview).toMatchObject({ action: "fund", amountSats: 40_000, feeSats: 282 });

    // 1. Confirmed at 282, the wallet now asks 423: nothing goes out, the coins are unlocked, the new fee is asked.
    rates.push(3);
    const higher = await peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true, maxFeeSats: 282 });
    expect(higher.status).toBe("approval_required");
    expect(higher.preview).toMatchObject({ action: "fund", amountSats: 40_000, feeSats: 423 });
    expect(provider.broadcasts).toEqual([]);
    expect(provider.released).toHaveLength(2);

    // 2. Confirmed at 423, the wallet now asks 141: lower than shown, it goes out at that fee.
    rates.push(1);
    const done = await peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true, maxFeeSats: 423 });
    expect(done.status).toBe("completed");
    expect(provider.broadcasts).toHaveLength(1);
    expect(done).toMatchObject({ txid: provider.broadcasts[0] });
    expect(provider.txs.get(provider.broadcasts[0]!)?.prepared).toMatchObject({ address: derived.address, amount: 40_000, fee: 141 });

    // A cap that is not a whole number of sats is refused before anything is prepared.
    const before = provider.released.length;
    for (const maxFeeSats of [-1, 1.5, Number.NaN]) {
      await expect(peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true, maxFeeSats })).rejects.toThrow(
        "maxFeeSats must be a non-negative integer",
      );
    }
    expect(provider.released).toHaveLength(before);
    expect(provider.broadcasts).toHaveLength(1);

    await service.stop();
    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("keeps a confirm that names no fee as before: the deposit goes out at the fee the wallet asks now", async () => {
    const chain: MockChainState = {
      tipHeight: 850_376,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    peers.buyer.settings.escrowAutoApproveSats = 0;
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Confirmed with no fee named",
      network: "mutinynet",
      amountSats: 40_000,
      terms: "A script's confirm without a fee keeps working",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const fees = [187, 240];
    const prepare = vi.fn(async (_target: unknown, amount: number, _feeCap: number) => {
      const fee = fees.shift()!;
      return { fee, prepared: { txid: "ef".repeat(32), address: derived.address, amount, fee } };
    });
    const execute = vi.fn(async (review: { fee: number }, prepared: { txid: string }) => ({ txid: prepared.txid, settled: false, fee: review.fee }));
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = {
      testnet: { sources: { active: { info: async () => ({ network: "mutinynet" }) } }, adapter: { prepare, execute, release: vi.fn(async () => {}) } },
    };

    expect((await peers.buyer.ops.escrowFund({ id: escrowId })).preview?.feeSats).toBe(187);
    const done = await peers.buyer.ops.escrowFund({ id: escrowId, confirmedOwner: true });
    expect(done.status).toBe("completed");
    expect(execute.mock.calls[0]![0]).toMatchObject({ amount: 40_000, fee: 240 });

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("names the explorer a deposit could not reach, and a refund whose confirmations could not be refreshed says so instead of \"currently 0\"", async () => {
    const chain: MockChainState = {
      tipHeight: 850_390,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Explorer outage",
      network: "mutinynet",
      amountSats: 30_000,
      terms: "An explorer that is down is named",
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex, txid } = buildFundingTxHex(derived.scriptPubKeyHex, 30_000, 0x52);

    // The explorer is stopped: every connection to it is refused, as Node's fetch says it ("fetch failed").
    const down = "http://127.0.0.1:4912";
    const refused = new EscrowEsploraClient({
      urlsByNetwork: { mutinynet: [down] },
      fetch: async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4912"), { code: "ECONNREFUSED" }),
        });
      },
    });
    const working = peers.buyer.ops.esplora;

    peers.buyer.ops.setEsploraClient(refused);
    const funding = await peers.buyer.ops.escrowFund({ id: escrowId, txHex, confirmedOwner: true }).catch((err: unknown) => err);
    expect(funding).toBeInstanceOf(EscrowExplorerError);
    expect(funding).toMatchObject({ code: "explorer_unreachable", explorer: down });
    expect((funding as Error).message).toContain(down);
    expect((funding as Error).message).toContain("ECONNREFUSED");

    // Up again: the deposit goes out and the explorer sees it unconfirmed.
    peers.buyer.ops.setEsploraClient(working);
    chain.utxosByAddress.set(derived.address.toLowerCase(), [{ txid, vout: 0, sats: 30_000, confirmations: 0 }]);
    expect((await peers.buyer.ops.escrowFund({ id: escrowId, txHex })).escrow.state).toBe("funded_mempool");

    // It confirms on chain while the explorer is down again: the refund cannot know it, and says why.
    chain.utxosByAddress.set(derived.address.toLowerCase(), [{ txid, vout: 0, sats: 30_000, confirmations: 1 }]);
    peers.buyer.ops.setEsploraClient(refused);
    const refund = await peers.buyer.ops.escrowRefund({ id: escrowId }).catch((err: unknown) => err);
    expect(refund).toBeInstanceOf(EscrowExplorerError);
    expect(refund).toMatchObject({ code: "explorer_unreachable", explorer: down });
    expect((refund as Error).message).toContain(`could not refresh the confirmation count from ${down}`);
    expect((refund as Error).message).not.toMatch(/currently 0/);

    const stale = await peers.buyer.ops.escrowStatus({ id: escrowId, refresh: true });
    expect(stale).toMatchObject({ state: "funded_mempool", confirmations: 0 });
    expect(stale.refreshError).toMatchObject({ code: "explorer_unreachable", explorer: down, lastRefreshedAt: expect.any(Number) });

    // Back up: the count refreshes, and the status carries no refreshError.
    peers.buyer.ops.setEsploraClient(working);
    const fresh = await peers.buyer.ops.escrowStatus({ id: escrowId, refresh: true });
    expect(fresh).toMatchObject({ state: "funded_confirmed", confirmations: 1 });
    expect(fresh).not.toHaveProperty("refreshError");

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("publishes, filters, and closes BIP-340 signed pls-market/1 listings and wires cleanly into GhostlyNode", async () => {
    const chain: MockChainState = {
      tipHeight: 850_400,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    const arbPost = await peers.arbitrator.ops.escrowMarketPost({
      linkId: groupLinkId,
      id: "pls-arb-sec01",
      listingType: "arbitrator",
      title: "Rust & Bitcoin Tapscript Referee",
      summary: "1% dispute fee, 4h SLA",
      description: "Experienced 2-of-3 PLS arbitrator on Mutinynet.",
      priceSats: 1_500,
    });
    expect(arbPost.listing.status).toBe("active");

    await peers.seller.ops.escrowMarketPost({
      linkId: groupLinkId,
      id: "pls-offer-svg",
      listingType: "offer",
      title: "Brand SVG design",
      priceSats: 25_000,
    });

    // Buyer sees both verified listings in the group and filters by `listingType` and `search`.
    const allListings = await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId });
    expect(allListings).toHaveLength(2);
    const onlyArb = await peers.buyer.ops.escrowMarketList({
      linkId: groupLinkId,
      listingType: "arbitrator",
      search: "tapscript",
    });
    expect(onlyArb).toHaveLength(1);
    expect(onlyArb[0].id).toBe("pls-arb-sec01");

    // Arbitrator closes their listing -> disappears from active marketplace list!
    await peers.arbitrator.ops.escrowMarketClose({ linkId: groupLinkId, id: "pls-arb-sec01" });
    const afterClose = await peers.buyer.ops.escrowMarketList({
      linkId: groupLinkId,
      listingType: "arbitrator",
    });
    expect(afterClose).toHaveLength(0);

    for (const p of Object.values(peers)) p.ops.stop();

    // Also verify full `GhostlyNode` wiring (`updateSettings`, `escrowList`, `shutdown` AbortController cleanup).
    const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() };
    const node = new GhostlyNode(events, { automaticWallets: false, offline: true });
    liveNodes.push(node);
    await node.start();
    await node.updateSettings({
      settings: { escrowAutoApproveSats: 2_500, escrowOwnerChat: "owner-room" },
    });
    expect(node.getSettings().escrowAutoApproveSats).toBe(2_500);
    expect(node.getSettings().escrowOwnerChat).toBe("owner-room");
    expect(await node.escrowList()).toEqual([]);
  });

  it("closes only an active pls-market/1 listing of mine: a typo or another member's id is not found and posts nothing, and a second close answers the first", async () => {
    const chain: MockChainState = {
      tipHeight: 850_450,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    // The harness's peers share one IndexedDB: give each author its own market key, as separate profiles have.
    (peers.seller.ops as unknown as { marketSeedHex: string }).marketSeedHex = "5e".repeat(32);
    (peers.arbitrator.ops as unknown as { marketSeedHex: string }).marketSeedHex = "a7".repeat(32);
    const closingLines = () =>
      (peers.buyer.messages.get(groupLinkId) ?? []).filter((m) => m.text?.startsWith("🔒 Closed marketplace listing"));

    await peers.seller.ops.escrowMarketPost({ linkId: groupLinkId, id: "pls-icons", listingType: "offer", title: "Icons" });
    await peers.arbitrator.ops.escrowMarketPost({
      linkId: groupLinkId,
      id: "pls-referee",
      listingType: "arbitrator",
      title: "Referee",
    });

    // A typo and another member's listing: not found, and nothing reaches the group.
    for (const id of ["pls-icnos", "pls-referee"]) {
      await expect(peers.seller.ops.escrowMarketClose({ linkId: groupLinkId, id }), id).rejects.toMatchObject({
        name: "MarketListingNotFoundError",
        listingId: id,
      });
    }
    expect(closingLines()).toEqual([]);
    expect((await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId })).map((l) => l.id).sort()).toEqual([
      "pls-icons",
      "pls-referee",
    ]);

    // My own listing closes once, with one closing line.
    const closed = await peers.seller.ops.escrowMarketClose({ linkId: groupLinkId, id: "pls-icons" });
    expect(closed.listing).toMatchObject({ id: "pls-icons", title: "Icons", listingType: "offer", status: "closed" });
    expect(closingLines().map((m) => m.id)).toEqual([closed.messageId]);
    expect((await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId })).map((l) => l.id)).toEqual(["pls-referee"]);

    // Again (a retry after a lost answer): the same closed listing and message, and nothing new is posted.
    const again = await peers.seller.ops.escrowMarketClose({ linkId: groupLinkId, id: "pls-icons" });
    expect(again).toEqual(closed);
    expect(closingLines().map((m) => m.id)).toEqual([closed.messageId]);

    // The listing is mine in that group only: another scope has no listing of mine under that id.
    await expect(peers.seller.ops.escrowMarketClose({ linkId: "owner_seller", id: "pls-icons" })).rejects.toMatchObject({
      name: "MarketListingNotFoundError",
    });

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("blocks owner-gate bypasses: autoApproveSats clamping, configured ownerChat lock, peerNick hijack, counterparty 1:1 chat, and group rooms", async () => {
    const chain: MockChainState = {
      tipHeight: 851_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupId, groupLinkId, peers, keys } = createFourPeerGroupHarness(chain);

    // Add a 1:1 contact where `peerNick` is maliciously set to "Miguel", plus a 1:1 contact with Seller (`keys.seller`)!
    const hijackKey = createIdentity().pubKeyZ32;
    const altOwnerKey = createIdentity().pubKeyZ32;
    const buyerLinks = peers.buyer.ops.node.links as Map<string, unknown>;
    buyerLinks.set("chat_hijacker", {
      myPubKeyZ32: keys.buyer,
      stored: {
        id: "chat_hijacker",
        peerPubKeyZ32: hijackKey,
        peerNick: "Miguel", // Peer-controlled nickname; `stored.label` is NOT set!
      },
    });
    buyerLinks.set("chat_seller_dm", {
      myPubKeyZ32: keys.buyer,
      stored: {
        id: "chat_seller_dm",
        peerPubKeyZ32: keys.seller,
        label: "SellerDM",
      },
    });
    buyerLinks.set("chat_alt_owner", {
      myPubKeyZ32: keys.buyer,
      stored: {
        id: "chat_alt_owner",
        peerPubKeyZ32: altOwnerKey,
        label: "BackupOwner",
      },
    });

    peers.buyer.settings.escrowAutoApproveSats = 0;

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Owner gate bypass hardening",
      network: "mutinynet",
      amountSats: 25_000,
      terms: "Strict owner gate",
      sellerPeer: keys.seller,
      arbitratorPeer: keys.arbitrator,
    });
    const escrowId = proposed.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
    const { txHex } = buildFundingTxHex(derived.scriptPubKeyHex, 25_000, 0x61);

    // 1. Per-call `autoApproveSats: 999_999` CANNOT weaken `settings.escrowAutoApproveSats = 0`!
    const clampedRes = await peers.buyer.ops.escrowFund({
      id: escrowId,
      txHex,
      autoApproveSats: 999_999,
    });
    expect(clampedRes.status).toBe("approval_required");
    expect(chain.broadcastedTxs).toHaveLength(0);

    // 2. Peer-controlled `peerNick` ("Miguel"), bare group id, unknown string, and Seller's 1:1 DM are ALL refused!
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: "Miguel" }),
    ).rejects.toThrow(/unsafe_owner_chat/);
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: groupId }),
    ).rejects.toThrow(/unsafe_owner_chat/);
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: "nonexistent_contact" }),
    ).rejects.toThrow(/unsafe_owner_chat/);
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: "chat_seller_dm" }),
    ).rejects.toThrow(/unsafe_owner_chat.*seller/i);

    // 3. Once `settings.escrowOwnerChat` is configured, per-call `ownerLinkId` pointing to a different contact is refused!
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";
    await expect(
      peers.buyer.ops.escrowFund({ id: escrowId, txHex, ownerLinkId: "chat_alt_owner" }),
    ).rejects.toThrow(/cannot override configured settings\.escrowOwnerChat/);

    // 4. Conversely, tightening `autoApproveSats: 0` when `settings.escrowAutoApproveSats = 100_000` DOES require approval!
    peers.buyer.settings.escrowAutoApproveSats = 100_000;
    const tightened = await peers.buyer.ops.escrowFund({
      id: escrowId,
      txHex,
      autoApproveSats: 0,
    });
    expect(tightened.status).toBe("pending_owner_approval");
    expect(chain.broadcastedTxs).toHaveLength(0);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("emits pls-agent wisp208.rs signatures (payoutBindSig, dispute.sig, cancel.sig, settled.sig on co-sign & CSV) and rejects seller-propose", async () => {
    const chain: MockChainState = {
      tipHeight: 851_100,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    // 1. `escrowPropose` rejects non-buyer proposer roles (`arbitrator` and `seller`) for v1.16.0 / pls-agent wire compatibility.
    await expect(
      peers.arbitrator.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Arbitrator propose forbidden",
        role: "arbitrator" as never,
        amountSats: 10_000,
        terms: "nope",
      }),
    ).rejects.toMatchObject({ code: "invalid_frame" });

    await expect(
      peers.seller.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Seller-initiated SVG package",
        role: "seller" as never,
        network: "mutinynet",
        amountSats: 12_000,
        terms: "Seller proposes forbidden on v1.16.0 wire.",
      }),
    ).rejects.toMatchObject({ code: "invalid_frame" });

    // 2. Verify `payoutBindSig` on `propose`, `join`, and `maybeAutoCompleteMyContractSig`, plus `cancel.sig`!
    const propCancel = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Signed cancel & payoutBind check",
      network: "mutinynet",
      amountSats: 15_000,
      terms: "Test wisp208.rs sigs",
    });
    const cancelId = propCancel.escrow.id;

    const proposeMsg = peers.buyer.messages.get(groupLinkId)!.find((m) => m.id === propCancel.messageId)!;
    const parsedPropose = parsePlsEscrowBlock(proposeMsg.text);
    expect(parsedPropose.ok).toBe(true);
    if (parsedPropose.ok && parsedPropose.frame.op === "escrow.propose") {
      expect(parsedPropose.frame.roles.buyer.payoutBindSig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyEscrowPayoutBind({
          xonly: parsedPropose.frame.roles.buyer.xonly!,
          payoutBindSig: parsedPropose.frame.roles.buyer.payoutBindSig!,
          contractId: cancelId,
          role: "buyer",
          payoutAddress: parsedPropose.frame.roles.buyer.payoutAddress!,
          termsHash: parsedPropose.frame.termsHash,
        }),
      ).toBe(true);
    }

    const sellerJoin = await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: cancelId, role: "seller" });
    const joinMsg = peers.seller.messages.get(groupLinkId)!.find((m) => m.id === sellerJoin.messageId)!;
    const parsedJoin = parsePlsEscrowBlock(joinMsg.text);
    expect(parsedJoin.ok).toBe(true);
    if (parsedJoin.ok && parsedJoin.frame.op === "escrow.join") {
      expect(parsedJoin.frame.peer).toBe(peers.seller.key);
      expect(parsedJoin.frame.payoutBindSig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyEscrowPayoutBind({
          xonly: parsedJoin.frame.xonly,
          payoutBindSig: parsedJoin.frame.payoutBindSig!,
          contractId: cancelId,
          role: "seller",
          payoutAddress: parsedJoin.frame.payoutAddress!,
          termsHash: propCancel.escrow.termsHash,
        }),
      ).toBe(true);
    }

    const cancelled = await peers.buyer.ops.escrowCancel({ id: cancelId, reason: "Changed scope" });
    const cancelMsg = peers.buyer.messages.get(groupLinkId)!.find((m) => m.id === cancelled.messageId)!;
    const parsedCancel = parsePlsEscrowBlock(cancelMsg.text);
    expect(parsedCancel.ok).toBe(true);
    if (parsedCancel.ok && parsedCancel.frame.op === "escrow.cancel") {
      expect(parsedCancel.frame.by).toBe("buyer");
      expect(parsedCancel.frame.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyEscrowCancel({
          xonly: propCancel.escrow.roles.buyer.xonly!,
          sig: parsedCancel.frame.sig!,
          contractId: cancelId,
          ts: parsedCancel.frame.ts,
          by: parsedCancel.frame.by!,
          reason: parsedCancel.frame.reason,
        }),
      ).toBe(true);
    }

    // 3. Verify `dispute.sig` AND `settled.sig` on CSV timelock recovery (`taproot-csv-v1`) + pre-gate timelock maturity check!
    const csvProp = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "CSV recovery & dispute sig check",
      network: "mutinynet",
      collateralType: "taproot-csv-v1",
      timelockBlocks: 10,
      amountSats: 30_000,
      terms: "Deliver within 10 blocks",
    });
    const csvId = csvProp.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: csvId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: csvId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: csvId })).state).toBe("joined");
    });

    const csvAddr = (await peers.buyer.ops.escrowStatus({ id: csvId })).recomputedAddress!;
    chain.utxosByAddress.set(csvAddr.toLowerCase(), [
      { txid: "77".repeat(32), vout: 0, sats: 30_000, confirmations: 2 },
    ]);
    await peers.buyer.ops.pollEscrowNow(csvId);

    const disputed = await peers.buyer.ops.escrowDispute({
      id: csvId,
      reason: "Seller offline",
      evidence: [{ fileId: "pf_ping", name: "ping.txt", size: 64, sha256: "dd".repeat(32) }],
    });
    const dispMsg = peers.buyer.messages.get(groupLinkId)!.find((m) => m.id === disputed.messageId)!;
    const parsedDisp = parsePlsEscrowBlock(dispMsg.text);
    expect(parsedDisp.ok).toBe(true);
    if (parsedDisp.ok && parsedDisp.frame.op === "escrow.dispute") {
      expect(parsedDisp.frame.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyEscrowDispute({
          xonly: disputed.escrow.roles.buyer.xonly!,
          sig: parsedDisp.frame.sig!,
          contractId: csvId,
          ts: parsedDisp.frame.ts,
          openedBy: parsedDisp.frame.openedBy,
          reason: parsedDisp.frame.reason,
          evidence: parsedDisp.frame.evidence,
        }),
      ).toBe(true);
    }

    // Tampered `dispute.sig` from Seller is rejected!
    const badDispute = {
      t: "escrow" as const,
      v: 1 as const,
      op: "escrow.dispute" as const,
      id: csvId,
      ts: Date.now() + 9_000,
      openedBy: "seller" as const,
      reason: "Tampered sig",
      evidence: [],
      sig: "11".repeat(64),
    };
    await peers.seller.ops["publishChatOrGroupMessage"](
      groupLinkId,
      formatPlsEscrowBlock(badDispute, "Tampered dispute"),
    );
    expect((await peers.buyer.ops.escrowStatus({ id: csvId })).rejectedFrames).toBeGreaterThan(0);

    // Immature CSV recovery (`2 < 10` confirmations) throws `invalid_timelock` BEFORE touching WISP 406 approval!
    peers.buyer.settings.escrowAutoApproveSats = 0;
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";
    await expect(
      peers.buyer.ops.escrowRefund({ id: csvId, useCsvRecovery: true }),
    ).rejects.toMatchObject({ code: "invalid_timelock" });
    expect(peers.buyer.messages.get("owner_buyer") ?? []).toHaveLength(0);

    // Advance confirmations to 10 -> CSV recovery signs & broadcasts with valid `settled.sig`!
    peers.buyer.settings.escrowAutoApproveSats = 100_000;
    chain.utxosByAddress.set(csvAddr.toLowerCase(), [
      { txid: "77".repeat(32), vout: 0, sats: 30_000, confirmations: 10 },
    ]);
    await peers.buyer.ops.pollEscrowNow(csvId);

    const csvRecovered = await peers.buyer.ops.escrowRefund({ id: csvId, useCsvRecovery: true });
    expect(csvRecovered.status).toBe("completed");
    const csvSettledMsg = peers.buyer.messages
      .get(groupLinkId)!
      .find((m) => m.id === csvRecovered.messageId)!;
    const parsedSettled = parsePlsEscrowBlock(csvSettledMsg.text);
    expect(parsedSettled.ok).toBe(true);
    if (parsedSettled.ok && parsedSettled.frame.op === "escrow.settled") {
      expect(parsedSettled.frame.by).toBe("buyer");
      expect(parsedSettled.frame.sig).toMatch(/^[0-9a-f]{128}$/);
      expect(
        verifyEscrowSettled({
          xonly: disputed.escrow.roles.buyer.xonly!,
          sig: parsedSettled.frame.sig!,
          contractId: csvId,
          ts: parsedSettled.frame.ts,
          by: parsedSettled.frame.by!,
          proposalId: parsedSettled.frame.proposalId,
          resolution: parsedSettled.frame.resolution,
          settlementTxid: parsedSettled.frame.settlementTxid,
        }),
      ).toBe(true);
    }

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("prevents dual-slot clientProposal/arbitratorProposal shadowing and refuses wrong-direction dispute_award co-signing", async () => {
    const chain: MockChainState = {
      tipHeight: 851_200,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    // Case A: Arbitrator awards 100% to Seller; Buyer calling `escrowRefund` WITHOUT `--proposal-id` MUST refuse!
    const propA = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Seller-winning dispute award",
      network: "mutinynet",
      amountSats: 45_000,
      terms: "No accidental buyer refund co-sign",
    });
    const idA = propA.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: idA, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: idA, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: idA })).state).toBe("joined");
    });

    const addrA = (await peers.buyer.ops.escrowStatus({ id: idA })).recomputedAddress!;
    chain.utxosByAddress.set(addrA.toLowerCase(), [
      { txid: "51".repeat(32), vout: 0, sats: 45_000, confirmations: 1 },
    ]);
    await peers.buyer.ops.pollEscrowNow(idA);
    await peers.seller.ops.pollEscrowNow(idA);
    await peers.arbitrator.ops.pollEscrowNow(idA);

    await peers.buyer.ops.escrowDispute({ id: idA, reason: "Quality dispute" });
    await peers.arbitrator.ops.escrowArbitrate({ id: idA, award: "seller" });

    // Buyer calls `escrowRefund` without `--proposal-id`: refused (`mismatched_outputs`) because ruling pays Seller 100%, 0 sats to Buyer!
    await expect(peers.buyer.ops.escrowRefund({ id: idA })).rejects.toMatchObject({
      code: "mismatched_outputs",
    });
    expect(chain.broadcastedTxs).toHaveLength(0);

    // Seller calls `escrowRelease`: co-signs `arbitratorProposal` (`seller_dispute` leaf) and settles!
    const sellerWon = await peers.seller.ops.escrowRelease({ id: idA });
    expect(sellerWon.status).toBe("completed");

    // Case B: Seller proposes cooperative `release` (`clientProposal`), Buyer disputes, Arbitrator awards Buyer (`arbitratorProposal`),
    // then Buyer re-disputes and Seller proposes another `release` (`clientProposal` becomes `activeProposal` while `arbitratorProposal` stays in its slot!).
    const propB = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Unshadowed arbitratorProposal slot",
      network: "mutinynet",
      amountSats: 48_000,
      terms: "Dual-slot inspection",
    });
    const idB = propB.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: idB, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: idB, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: idB })).state).toBe("joined");
    });

    const addrB = (await peers.buyer.ops.escrowStatus({ id: idB })).recomputedAddress!;
    chain.utxosByAddress.set(addrB.toLowerCase(), [
      { txid: "52".repeat(32), vout: 0, sats: 48_000, confirmations: 1 },
    ]);
    await peers.buyer.ops.pollEscrowNow(idB);
    await peers.seller.ops.pollEscrowNow(idB);
    await peers.arbitrator.ops.pollEscrowNow(idB);

    await peers.buyer.ops.escrowDispute({ id: idB, reason: "Broken build" });
    const arbAwardB = await peers.arbitrator.ops.escrowArbitrate({ id: idB, award: "buyer" });
    // Seller re-disputes and posts a competing `release` (`clientProposal`), making `activeProposal` = Seller's `release`!
    await peers.seller.ops.escrowDispute({ id: idB, reason: "Counter-claim" });
    await peers.seller.ops.escrowRelease({ id: idB });

    const viewB = await peers.buyer.ops.escrowStatus({ id: idB });
    expect(viewB.clientProposal?.intent).toBe("release");
    expect(viewB.arbitratorProposal?.proposalId).toBe(arbAwardB.proposalId);
    expect(viewB.activeProposal?.intent).toBe("release");

    // Buyer calling `escrowRefund({ id: idB })` skips `clientProposal` (`release`) and co-signs `arbitratorProposal` (`dispute_award` to Buyer)!
    const buyerRefunded = await peers.buyer.ops.escrowRefund({ id: idB });
    expect(buyerRefunded.status).toBe("completed");
    expect(buyerRefunded.proposalId).toBe(arbAwardB.proposalId);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("advances confirmations across 0-conf disputes, verifies multi-UTXO outspends & /tx/:txid, pre-validates --tx-hex before approval, and enforces strict Esplora URLs & pls-market provenance", async () => {
    // Item 7: Reject `?query` and `#hash` in `normalizeEscrowEsploraUrl` and normalize `escrowExplorerTxUrl`.
    expect(() => normalizeEscrowEsploraUrl("https://mutinynet.com/api?track=1", "mutinynet")).toThrow(
      PlsEscrowError,
    );
    expect(() => normalizeEscrowEsploraUrl("https://mutinynet.com/api#frag", "mutinynet")).toThrow(
      PlsEscrowError,
    );
    expect(
      escrowExplorerTxUrl("mutinynet", "ab".repeat(32), "https://custom-signet.example/api/"),
    ).toBe(`https://custom-signet.example/tx/${"ab".repeat(32)}`);
    expect(
      escrowExplorerTxUrl("mutinynet", "ab".repeat(32), "https://custom-signet.example/api?leak=1"),
    ).toBeUndefined();

    const chain: MockChainState = {
      tipHeight: 851_300,
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, simulateOwnerButtonTap } = createFourPeerGroupHarness(chain);

    // Item 4: Unauthenticated `pls-market/1` messages (unknown/missing group sender or forged `ghostlyPeer`) are dropped!
    const rogueSk = randomBytes(32);
    const forgedListing = signPlsMarketListing(rogueSk, {
      kind: PLS_MARKET_KIND,
      id: "pls-forged-01",
      listingType: "arbitrator",
      title: "Forged Arbitrator",
      summary: "Spoofed peer",
      description: "Spoofed",
      status: "active",
      ghostlyPeer: peers.arbitrator.key,
      createdAt: Math.floor(Date.now() / 1000),
    });
    const unauthMsg: StoredMessage = {
      id: "unauth_mkt_1",
      linkId: groupLinkId,
      sender: "peer",
      member: undefined, // Missing authenticated group member!
      text: formatPlsMarketBlock(forgedListing),
      timestamp: Date.now(),
    } as StoredMessage;
    peers.buyer.messages.set(groupLinkId, [unauthMsg]);
    await peers.buyer.ops.onStoredMessage(unauthMsg);
    expect(await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId })).toEqual([]);

    // Item 6: Pre-validate `--tx-hex` BEFORE consuming a one-time WISP 406 `approvalId`!
    peers.buyer.settings.escrowAutoApproveSats = 0;
    peers.buyer.settings.escrowOwnerChat = "owner_buyer";

    const propBond = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "0-conf dispute & dual-UTXO bond",
      network: "mutinynet",
      amountSats: 20_000,
      sellerBondSats: 5_000,
      terms: "Dual UTXO & 0-conf dispute",
    });
    const bondId = propBond.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: bondId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: bondId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: bondId })).state).toBe("joined");
    });

    const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(bondId)!.machine)!;
    const { txHex: validBuyerFundHex, txid: u1Txid } = buildFundingTxHex(derived.scriptPubKeyHex, 20_000, 0x71);
    const { txHex: wrongAddrHex } = buildFundingTxHex("5120" + "22".repeat(32), 20_000, 0x72);

    const pendingApprovalRes = await peers.buyer.ops.escrowFund({ id: bondId, txHex: validBuyerFundHex });
    expect(pendingApprovalRes.status).toBe("pending_owner_approval");
    const approvalId = pendingApprovalRes.pendingApproval!.approvalId;
    await simulateOwnerButtonTap("buyer", pendingApprovalRes.pendingApproval!.messageId, "approve");

    // Passing malformed hex or wrong-output `txHex` fails BEFORE burning `approvalId`!
    await expect(
      peers.buyer.ops.escrowFund({ id: bondId, txHex: "not-hex!!", approvalId }),
    ).rejects.toMatchObject({ code: "invalid_psbt_or_tx" });
    await expect(
      peers.buyer.ops.escrowFund({ id: bondId, txHex: wrongAddrHex, approvalId }),
    ).rejects.toMatchObject({ code: "mismatched_outputs" });

    // Now the SAME `approvalId` still works when given `validBuyerFundHex`!
    const u2Txid = "88".repeat(32);
    chain.utxosByAddress.set(derived.address.toLowerCase(), [
      { txid: u1Txid, vout: 0, sats: 20_000, confirmations: 0 },
      { txid: u2Txid, vout: 0, sats: 5_000, confirmations: 0 },
    ]);
    const fundedOk = await peers.buyer.ops.escrowFund({
      id: bondId,
      txHex: validBuyerFundHex,
      approvalId,
    });
    expect(fundedOk.status).toBe("completed");
    expect(fundedOk.escrow.state).toBe("funded_mempool");

    // Item 5a: Open dispute at 0 confirmations (`funded_mempool -> disputed`), then confirm on Esplora -> confirmations advance to 1!
    await peers.arbitrator.ops.pollEscrowNow(bondId);
    await peers.buyer.ops.escrowDispute({ id: bondId, reason: "0-conf dispute test" });
    expect((await peers.arbitrator.ops.escrowStatus({ id: bondId })).state).toBe("disputed");
    expect((await peers.arbitrator.ops.escrowStatus({ id: bondId })).confirmations).toBe(0);

    // Mine block so both UTXOs reach 1 confirmation while state is `disputed`!
    chain.utxosByAddress.set(derived.address.toLowerCase(), [
      { txid: u1Txid, vout: 0, sats: 20_000, confirmations: 1 },
      { txid: u2Txid, vout: 0, sats: 5_000, confirmations: 1 },
    ]);
    const afterMine = await peers.arbitrator.ops.pollEscrowNow(bondId);
    expect(afterMine?.state).toBe("disputed");
    expect(afterMine?.confirmations).toBe(1);

    // Arbitrator can now issue `escrowArbitrate` without deadlocking on 0 confirmations!
    const ruling = await peers.arbitrator.ops.escrowArbitrate({ id: bondId, award: "buyer" });
    expect(ruling.status).toBe("proposed");

    // Item 5b: Partial UTXO spend (only 1 of 2 UTXOs spent) OR unverified `peerClaimedTxid` without `outspend.txid` MUST NOT mark `settled`!
    const fakeSpendTxid = "fe".repeat(32);
    const realSpendTxid = "ca".repeat(32);
    peers.buyer.ops["records"].get(bondId)!.machine.peerClaimedTxid = fakeSpendTxid;
    chain.utxosByAddress.set(derived.address.toLowerCase(), [
      { txid: u2Txid, vout: 0, sats: 5_000, confirmations: 1 },
    ]);
    chain.outspends.set(`${u1Txid}:0`, { spent: true, confirmations: 1 }); // No `txid` returned by Esplora outspend!
    chain.outspends.set(`${u2Txid}:0`, { spent: false, confirmations: 0 });
    await peers.buyer.ops.pollEscrowNow(bondId);
    expect((await peers.buyer.ops.escrowStatus({ id: bondId })).state).toBe("settling");

    // Now mark BOTH UTXOs spent, still omitting `outspend.txid`: `fakeSpendTxid` is not in `/tx/:txid`, so still NOT settled!
    chain.utxosByAddress.set(derived.address.toLowerCase(), []);
    chain.outspends.set(`${u2Txid}:0`, { spent: true, confirmations: 1 });
    await peers.buyer.ops.pollEscrowNow(bondId);
    expect((await peers.buyer.ops.escrowStatus({ id: bondId })).state).toBe("settling");

    // Once `/tx/:realSpendTxid` proves `vin` spent `u1Txid:0`, `pollEscrowNow` verifies it and transitions to `settled`!
    peers.buyer.ops["records"].get(bondId)!.machine.peerClaimedTxid = realSpendTxid;
    chain.txsById!.set(realSpendTxid, {
      vin: [
        { txid: u1Txid, vout: 0 },
        { txid: u2Txid, vout: 0 },
      ],
    });
    await peers.buyer.ops.pollEscrowNow(bondId);
    const settledView = await peers.buyer.ops.escrowStatus({ id: bondId });
    expect(settledView.state).toBe("settled");
    expect(settledView.settlementTxid).toBe(realSpendTxid);

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("completes 2-node 1:1 paired chat escrow when participationSeed/pairedPeerKey differ from initial rendezvous keys", async () => {
    const chain: MockChainState = {
      tipHeight: 851_400,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };

    // Simulate Ghostly 1:1 paired link topology:
    // Each side has an initial rendezvous `myPubKeyZ32` AND a distinct `participationSeed` -> `participationKey`,
    // which the remote side stores in `stored.pairedPeerKey`!
    const buyerInitial = createIdentity();
    const buyerPartSeed = randomBytes(32);
    const buyerPartKey = identityFromSeed(buyerPartSeed).pubKeyZ32;

    const sellerInitial = createIdentity();
    const sellerPartSeed = randomBytes(32);
    const sellerPartKey = identityFromSeed(sellerPartSeed).pubKeyZ32;

    const arbIdentity = createIdentity();
    expect(buyerPartKey).not.toBe(buyerInitial.pubKeyZ32);
    expect(sellerPartKey).not.toBe(sellerInitial.pubKeyZ32);

    const dmLinkId = "dm_paired_01";
    const arbBuyerLinkId = "dm_arb_buyer";
    let seq = 0;

    const buyerMsgs = new Map<string, StoredMessage[]>();
    const sellerMsgs = new Map<string, StoredMessage[]>();
    const arbMsgs = new Map<string, StoredMessage[]>();

    const opsRef: { buyer?: EscrowOps; seller?: EscrowOps; arb?: EscrowOps } = {};

    const deliver1to1 = async (
      fromSide: "buyer" | "seller",
      text: string,
      card?: unknown,
    ): Promise<{ error: null; messageId: string }> => {
      const messageId = `dm_${++seq}`;
      const ts = Date.now() + seq;
      const checked = card ? checkStatusCard(card) : undefined;
      const validCard = checked && "card" in checked ? checked.card : undefined;

      const authorStore = fromSide === "buyer" ? buyerMsgs : sellerMsgs;
      const peerStore = fromSide === "buyer" ? sellerMsgs : buyerMsgs;
      const authorOps = fromSide === "buyer" ? opsRef.buyer! : opsRef.seller!;
      const peerOps = fromSide === "buyer" ? opsRef.seller! : opsRef.buyer!;

      const meRow: StoredMessage = {
        id: messageId,
        linkId: dmLinkId,
        sender: "me",
        text,
        timestamp: ts,
        ...(validCard ? { card: structuredClone(validCard) } : {}),
      } as StoredMessage;
      const peerRow: StoredMessage = {
        id: messageId,
        linkId: dmLinkId,
        sender: "peer",
        text,
        timestamp: ts,
        ...(validCard ? { card: structuredClone(validCard) } : {}),
      } as StoredMessage;

      authorStore.set(dmLinkId, [...(authorStore.get(dmLinkId) ?? []), meRow]);
      peerStore.set(dmLinkId, [...(peerStore.get(dmLinkId) ?? []), peerRow]);

      await authorOps.onStoredMessage(meRow);
      await peerOps.onStoredMessage(peerRow);

      // Also relay protocol messages to the pinned Arbitrator's view of the contract scope so Arbitrator can sign `join`.
      const arbRow: StoredMessage = {
        id: messageId,
        linkId: arbBuyerLinkId,
        sender: "peer",
        member: fromSide === "buyer" ? buyerPartKey : sellerPartKey,
        text,
        timestamp: ts,
      } as StoredMessage;
      arbMsgs.set(arbBuyerLinkId, [...(arbMsgs.get(arbBuyerLinkId) ?? []), arbRow]);
      await opsRef.arb!.onStoredMessage(arbRow);

      return { error: null, messageId };
    };

    const baseSettings = (): Settings => ({
      online: true,
      nick: "Peer",
      relays: [],
      iceServers: [],
      mints: [],
      mintsInitialized: false,
      escrowAutoApproveSats: 500_000,
    });

    const buyerNode = {
      options: {},
      settings: { ...baseSettings(), nick: "AliceBuyer" },
      networkOn: true,
      links: new Map([
        [
          dmLinkId,
          {
            myPubKeyZ32: buyerInitial.pubKeyZ32,
            stored: {
              id: dmLinkId,
              peerPubKeyZ32: sellerInitial.pubKeyZ32,
              pairedPeerKey: sellerPartKey,
              participationSeed: toBase64Url(buyerPartSeed),
              label: "BobSeller",
            },
          },
        ],
      ]),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: { view: () => undefined, views: () => [] },
      storage: {
        getMessages: async (s: string) => [...(buyerMsgs.get(s) ?? [])],
        getMessage: async (s: string, id: string) => (buyerMsgs.get(s) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async (p: { linkId: string; text: string; card?: unknown }) =>
        deliver1to1("buyer", p.text, p.card),
      sendGroupMessage: async () => ({ error: "not a group" }),
      editMessage: async (p: { messageId: string }) => ({ error: null, messageId: p.messageId }),
    };

    const sellerNode = {
      options: {},
      settings: { ...baseSettings(), nick: "BobSeller" },
      networkOn: true,
      links: new Map([
        [
          dmLinkId,
          {
            myPubKeyZ32: sellerInitial.pubKeyZ32,
            stored: {
              id: dmLinkId,
              peerPubKeyZ32: buyerInitial.pubKeyZ32,
              pairedPeerKey: buyerPartKey,
              participationSeed: toBase64Url(sellerPartSeed),
              label: "AliceBuyer",
            },
          },
        ],
      ]),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: { view: () => undefined, views: () => [] },
      storage: {
        getMessages: async (s: string) => [...(sellerMsgs.get(s) ?? [])],
        getMessage: async (s: string, id: string) => (sellerMsgs.get(s) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async (p: { linkId: string; text: string; card?: unknown }) =>
        deliver1to1("seller", p.text, p.card),
      sendGroupMessage: async () => ({ error: "not a group" }),
      editMessage: async (p: { messageId: string }) => ({ error: null, messageId: p.messageId }),
    };

    // Arbitrator signs its `escrow.join` frame and relays it into Alice & Bob's 1:1 chat via `pls --via ghostly` / relayed block!
    const arbGroupView = (): GroupView =>
      ({
        id: "arb_scope",
        name: "ArbView",
        createdAt: 1,
        profile: "mesh",
        status: "active",
        myKey: arbIdentity.pubKeyZ32,
        isAdmin: false,
        canSend: true,
        lastMessageAt: 1,
        invited: [],
        memberLinks: {},
        members: [
          { key: buyerPartKey, role: "member", me: false, nick: "Alice", online: true, missing: 0 },
          { key: sellerPartKey, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
          { key: arbIdentity.pubKeyZ32, role: "member", me: true, nick: "Arb", online: true, missing: 0 },
        ],
      }) as unknown as GroupView;

    const arbScope = "group:arb_scope";
    const arbNode = {
      options: {},
      settings: { ...baseSettings(), nick: "Referee" },
      networkOn: true,
      links: new Map(),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: {
        view: (id: string) => (id === "arb_scope" ? arbGroupView() : undefined),
        views: () => [arbGroupView()],
      },
      storage: {
        getMessages: async (s: string) => [...(arbMsgs.get(s) ?? [])],
        getMessage: async (s: string, id: string) => (arbMsgs.get(s) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async () => ({ error: "unused" }),
      sendGroupMessage: async (p: { text: string }) => {
        const messageId = `arb_${++seq}`;
        const row: StoredMessage = {
          id: messageId,
          linkId: arbScope,
          sender: "me",
          member: arbIdentity.pubKeyZ32,
          text: p.text,
          timestamp: Date.now() + seq,
        } as StoredMessage;
        arbMsgs.set(arbScope, [...(arbMsgs.get(arbScope) ?? []), row]);
        await opsRef.arb!.onStoredMessage(row);
        return { error: null, messageId };
      },
      editMessage: async (p: { messageId: string }) => ({ error: null, messageId: p.messageId }),
    };

    const buyerOps = new EscrowOps(buyerNode as unknown as GhostlyNode);
    const sellerOps = new EscrowOps(sellerNode as unknown as GhostlyNode);
    const arbOps = new EscrowOps(arbNode as unknown as GhostlyNode);
    opsRef.buyer = buyerOps;
    opsRef.seller = sellerOps;
    opsRef.arb = arbOps;
    buyerOps.setEsploraClient(createMockEsplora(chain));
    sellerOps.setEsploraClient(createMockEsplora(chain));
    arbOps.setEsploraClient(createMockEsplora(chain));

    // Verify `myPeerKeyIn` on Buyer matches `remotePeerKeyOfLink` on Seller (`buyerPartKey`) and vice versa (`sellerPartKey`)!
    expect(buyerOps.myPeerKeyIn(dmLinkId)).toBe(buyerPartKey);
    expect(sellerOps.myPeerKeyIn(dmLinkId)).toBe(sellerPartKey);

    // 1. Alice (Buyer) proposes in the 1:1 paired DM with Bob (`sellerPeer` auto-resolves to `sellerPartKey`, NOT `sellerInitial.pubKeyZ32`!).
    const proposed = await buyerOps.escrowPropose({
      linkId: dmLinkId,
      title: "1:1 Paired Escrow",
      network: "mutinynet",
      amountSats: 35_000,
      terms: "1:1 paired session keys match",
      arbitratorPeer: arbIdentity.pubKeyZ32,
    });
    const escrowId = proposed.escrow.id;
    expect(proposed.escrow.roles.buyer.peer).toBe(buyerPartKey);
    expect(proposed.escrow.roles.seller.peer).toBe(sellerPartKey);

    // Seller ingested Alice's proposal over the 1:1 paired chat!
    expect((await sellerOps.escrowStatus({ id: escrowId })).state).toBe("proposed");

    // 2. Bob joins as Seller over the 1:1 paired chat!
    const bobJoined = await sellerOps.escrowJoin({ linkId: dmLinkId, id: escrowId, role: "seller" });
    expect(bobJoined.escrow.roles.seller.xonly).toMatch(/^[0-9a-f]{64}$/);

    // Mirror the proposal + Bob's join to Arbitrator, let Arbitrator sign `join`, and apply Arbitrator's signed `join` frame on both 1:1 nodes!
    for (const m of buyerMsgs.get(dmLinkId) ?? []) {
      const senderKey = m.sender === "me" ? buyerPartKey : sellerPartKey;
      const arbCopy: StoredMessage = {
        ...m,
        linkId: arbScope,
        sender: "peer",
        member: senderKey,
      };
      arbMsgs.set(arbScope, [...(arbMsgs.get(arbScope) ?? []), arbCopy]);
      await arbOps.onStoredMessage(arbCopy);
    }
    const arbJoined = await arbOps.escrowJoin({ linkId: arbScope, id: escrowId, role: "arbitrator" });
    const arbJoinMsg = arbMsgs.get(arbScope)!.find((m) => m.id === arbJoined.messageId)!;
    const arbJoinParsed = parsePlsEscrowBlock(arbJoinMsg.text);
    expect(arbJoinParsed.ok).toBe(true);
    if (arbJoinParsed.ok) {
      await buyerOps["applyAuthenticatedFrame"](dmLinkId, arbJoinMsg.id, arbIdentity.pubKeyZ32, arbJoinParsed.frame);
      await sellerOps["applyAuthenticatedFrame"](dmLinkId, arbJoinMsg.id, arbIdentity.pubKeyZ32, arbJoinParsed.frame);
      await buyerOps["maybeAutoCompleteMyContractSig"](escrowId);
      await sellerOps["maybeAutoCompleteMyContractSig"](escrowId);
    }

    await vi.waitFor(async () => {
      expect((await buyerOps.escrowStatus({ id: escrowId })).state).toBe("joined");
      expect((await sellerOps.escrowStatus({ id: escrowId })).state).toBe("joined");
    });

    // 3. Fund, release (Alice -> Bob), co-sign & broadcast over the 1:1 paired DM -> `settled`!
    const derived = buyerOps["buildDerivedTree"](buyerOps["records"].get(escrowId)!.machine)!;
    const { txHex, txid: fundTxid } = buildFundingTxHex(derived.scriptPubKeyHex, 35_000, 0x91);
    chain.utxosByAddress.set(derived.address.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 35_000, confirmations: 1 },
    ]);
    await buyerOps.escrowFund({ id: escrowId, txHex });
    await sellerOps.pollEscrowNow(escrowId);

    const step1 = await buyerOps.escrowRelease({ id: escrowId });
    expect(step1.status).toBe("proposed");
    const step2 = await sellerOps.escrowRelease({ id: escrowId });
    expect(step2.status).toBe("completed");

    await buyerOps.pollEscrowNow(escrowId);
    expect((await buyerOps.escrowStatus({ id: escrowId })).state).toBe("settled");
    expect((await sellerOps.escrowStatus({ id: escrowId })).state).toBe("settled");

    buyerOps.stop();
    sellerOps.stop();
    arbOps.stop();
  });

  it("auto-derives domain-separated BIP-341 P2TR payout addresses for blank/omitted payoutAddress, tracks boundKeysCount/roleSlots, and handles idempotent join + pls-escrow-card edits", async () => {
    const chain: MockChainState = {
      tipHeight: 850_100,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers, keys } = createFourPeerGroupHarness(chain);

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "1-Click Auto Payout Escrow",
      network: "signet",
      amountSats: 42_000,
      terms: "Deliver release candidate tarballs.",
      payoutAddress: "   ",
    });
    const escrowId = proposed.escrow.id;
    expect(proposed.escrow.roles.buyer.payoutAddress).toMatch(/^tb1p[ac-hj-np-z02-9]{58}$/);
    expect(proposed.escrow.roles.buyer.payoutBindSig).toMatch(/^[0-9a-f]{128}$/);
    expect(
      verifyEscrowPayoutBind({
        contractId: escrowId,
        role: "buyer",
        payoutAddress: proposed.escrow.roles.buyer.payoutAddress!,
        xonly: proposed.escrow.roles.buyer.xonly!,
        payoutBindSig: proposed.escrow.roles.buyer.payoutBindSig!,
        termsHash: proposed.escrow.termsHash,
      }),
    ).toBe(true);

    // Summary tracks 1/3 bound keys and open role slots immediately
    const sum1 = peers.seller.ops.summaries().find((s) => s.id === escrowId)!;
    expect(sum1.boundKeysCount).toBe(1);
    expect(sum1.roleSlots?.buyer.bound).toBe(true);
    expect(sum1.roleSlots?.seller).toMatchObject({ bound: false, open: true });
    expect(sum1.roleSlots?.arbitrator).toMatchObject({ bound: false, open: true });

    // Buyer cannot also claim Seller role
    await expect(
      peers.buyer.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" }),
    ).rejects.toThrow(PlsEscrowError);

    // Seller joins in 1 click with empty string payoutAddress -> auto-derives distinct tb1p... address!
    const sellerJoin1 = await peers.seller.ops.escrowJoin({
      linkId: groupLinkId,
      id: escrowId,
      role: "seller",
      payoutAddress: "",
    });
    expect(sellerJoin1.escrow.roles.seller.payoutAddress).toMatch(/^tb1p[ac-hj-np-z02-9]{58}$/);
    expect(sellerJoin1.escrow.roles.seller.payoutAddress).not.toBe(
      proposed.escrow.roles.buyer.payoutAddress,
    );
    expect(
      verifyEscrowPayoutBind({
        contractId: escrowId,
        role: "seller",
        payoutAddress: sellerJoin1.escrow.roles.seller.payoutAddress!,
        xonly: sellerJoin1.escrow.roles.seller.xonly!,
        payoutBindSig: sellerJoin1.escrow.roles.seller.payoutBindSig!,
        termsHash: sellerJoin1.escrow.termsHash,
      }),
    ).toBe(true);

    // Idempotent double-click on same role returns cleanly without throwing
    const sellerJoin2 = await peers.seller.ops.escrowJoin({
      linkId: groupLinkId,
      id: escrowId,
      role: "seller",
    });
    expect(sellerJoin2.escrow.myRole).toBe("seller");

    const sum2 = peers.arbitrator.ops.summaries().find((s) => s.id === escrowId)!;
    expect(sum2.boundKeysCount).toBe(2);
    expect(sum2.roleSlots?.seller.bound).toBe(true);

    // Arbitrator joins in 1 click without payoutAddress -> all 3 contractSigs complete -> `joined`!
    await peers.arbitrator.ops.escrowJoin({
      linkId: groupLinkId,
      id: escrowId,
      role: "arbitrator",
    });
    await vi.waitFor(async () => {
      expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      expect((await peers.seller.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
    });
    const finalStatus = await peers.buyer.ops.escrowStatus({ id: escrowId });
    expect(finalStatus.state).toBe("joined");
    expect(finalStatus.recomputedAddress).toMatch(/^tb1p[ac-hj-np-z02-9]{58}$/);
    // Payout addresses use domain "ghostly-pls-escrow-payout-v1", never colliding with the 2-of-3 vault address!
    expect(finalStatus.roles.buyer.payoutAddress).not.toBe(finalStatus.recomputedAddress);
    expect(finalStatus.roles.seller.payoutAddress).not.toBe(finalStatus.recomputedAddress);

    const sum3 = peers.buyer.ops.summaries().find((s) => s.id === escrowId)!;
    expect(sum3.boundKeysCount).toBe(3);
    expect(sum3.roleSlots?.buyer.signed).toBe(true);
    expect(sum3.roleSlots?.seller.signed).toBe(true);
    expect(sum3.roleSlots?.arbitrator.signed).toBe(true);

    // Also verify regtest auto-derives bcrt1p... Taproot payout address AND `pls-escrow-card` text edits trigger mismatch shield
    const regProposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Regtest Auto Payout",
      network: "regtest",
      amountSats: 15_000,
      terms: "Regtest smoke check.",
    });
    expect(regProposed.escrow.roles.buyer.payoutAddress).toMatch(/^bcrt1p[ac-hj-np-z02-9]{58}$/);

    // Simulate a spoofed `pls-escrow-card` fenced edit observed from a peer
    const spoofedCardJson = JSON.stringify({
      kind: "escrow",
      id: escrowId,
      title: "1-Click Auto Payout Escrow",
      state: "joined",
      network: "signet",
      amountSats: 42_000,
      termsHash: finalStatus.termsHash,
      address: "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c",
      roles: {
        buyer: { label: "Buyer", signed: true },
        seller: { label: "Seller", signed: true },
        arbitrator: { label: "Arbitrator", signed: true },
      },
    });
    await peers.seller.ops.onPeerTextCardEdited({
      id: "card_edit",
      linkId: groupLinkId,
      sender: "peer",
      member: keys.buyer,
      text: `[escrow ${escrowId}]\n\`\`\`pls-escrow-card\n${spoofedCardJson}\n\`\`\``,
      timestamp: 1,
    } as StoredMessage);
    expect((await peers.seller.ops.escrowStatus({ id: escrowId })).addressMismatch).toBe(true);

    peers.buyer.ops.stop();
    peers.seller.ops.stop();
    peers.arbitrator.ops.stop();
    peers.attacker.ops.stop();
  });

  it("verifies even-Y & odd-Y BIP-341 key-path sweeps, prefers connected Bitcoin wallet receiveAddress, recovers deterministic escrowMasterSeed across DB wipe & backup, and silences protocol chimes", async () => {
    // 1. Explicit BIP-341 key-path Schnorr verification for BOTH even-Y and odd-Y internal secret keys!
    let evenSk: Uint8Array | null = null;
    let oddSk: Uint8Array | null = null;
    for (let k = 1n; k < 200n && (!evenSk || !oddSk); k++) {
      const candidate = numberToBytesBE(k, 32);
      const pt = secp256k1.Point.BASE.multiply(k);
      if ((pt.y & 1n) === 0n && !evenSk) evenSk = candidate;
      if ((pt.y & 1n) === 1n && !oddSk) oddSk = candidate;
    }
    expect(evenSk).not.toBeNull();
    expect(oddSk).not.toBeNull();
    expect(bytesToNumberBE(evenSk!)).toBeGreaterThan(0n);

    const destKp = deriveTaprootKeyPathPayout(numberToBytesBE(777n, 32), "signet");
    for (const [label, sk] of [
      ["even-Y", evenSk!],
      ["odd-Y", oddSk!],
    ] as const) {
      const kp = deriveTaprootKeyPathPayout(sk, "signet");
      expect(toHex(schnorr.getPublicKey(kp.tweakedSecretKey)), label).toBe(toHex(kp.tweakedXonly));
      const utxos: EscrowUtxo[] = [
        { txid: "ab".repeat(32), vout: 0, sats: 30_000, confirmations: 2 },
        { txid: "cd".repeat(32), vout: 1, sats: 20_000, confirmations: 1 },
      ];
      const swept = buildSignedTaprootKeyPathSweepTx({
        secretKey: sk,
        network: "signet",
        utxos,
        toAddress: destKp.address,
        feeRate: 1.5,
      });
      const decoded = decodeTx(fromHex(swept.txHex));
      expect(decoded.inputs).toHaveLength(2);
      expect(decoded.outputs).toHaveLength(1);
      expect(Number(decoded.outputs[0]!.value)).toBe(swept.outputSats);
      const prevouts = utxos.map((u) => ({ value: BigInt(u.sats), script: kp.scriptPubKey }));
      decoded.inputs.forEach((inp, idx) => {
        expect(inp.witness, `${label} input ${idx}`).toHaveLength(1);
        const sighash = computeTaprootKeyPathSighash(decoded, prevouts, idx);
        expect(schnorr.verify(inp.witness[0]!, sighash, kp.tweakedXonly), `${label} sig ${idx}`).toBe(true);
      });
    }

    // 2. Connected Bitcoin wallet `receiveAddress()` preference on compatible chain!
    const chain: MockChainState = {
      tipHeight: 852_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const walletExternalKp = deriveTaprootKeyPathPayout(numberToBytesBE(901n, 32), "signet");
    const receiveAddrSpy = vi.fn(async () => walletExternalKp.address);
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = {
      testnet: {
        sources: {
          active: { info: async () => ({ network: "signet" }) },
          activeId: "bdk",
        },
        receiveAddress: receiveAddrSpy,
      },
    };
    const walletProp = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Connected Wallet Payout Escrow",
      network: "signet",
      amountSats: 25_000,
      terms: "Pay directly into connected Bitcoin wallet.",
    });
    expect(receiveAddrSpy).toHaveBeenCalledTimes(1);
    expect(walletProp.escrow.roles.buyer.payoutAddress).toBe(walletExternalKp.address);

    // 3. Lazy random `escrowMasterSeed` (unlinked from `profileDid` & `pls-market/1`), preserved in backups, and `pls-market/1` author rotation on Clear All Data!
    await transact([STORES.settings], (s) => {
      s[STORES.settings].delete(ESCROW_MASTER_SEED_KEY);
      s[STORES.settings].delete(ESCROW_MARKET_SEED_KEY);
      s[STORES.settings].delete("escrowRecords");
    });
    peers.seller.ops["masterSeedHex"] = null;
    peers.seller.ops["marketSeedHex"] = null;

    // Reading/listing without proposing or joining does NOT create `ESCROW_MASTER_SEED_KEY`!
    await peers.seller.ops.escrowList({ linkId: groupLinkId });
    expect(
      await wrap((await store(STORES.settings, "readonly")).get(ESCROW_MASTER_SEED_KEY)),
    ).toBeUndefined();

    // Deriving a fallback payout lazily seals random `ESCROW_MASTER_SEED_KEY` and preserves it across snapshot/restore!
    const addrRun1 = await peers.seller.ops.fallbackPayoutAddress("signet", "esc_detseed0001", "seller");
    const snap = await snapshotDatabase(databaseName());
    expect(snap).not.toBeNull();
    const restoredDbName = `ghostly_escrow_backup_${Date.now()}`;
    await restoreDatabase(restoredDbName, snap!);
    const settingsSnap = snap!.stores.find((st) => st.name === STORES.settings)!;
    expect(settingsSnap.keys).toContain(ESCROW_MASTER_SEED_KEY);

    // `pls-market/1` author key uses separate `ESCROW_MARKET_SEED_KEY` and rotates on `clearProfileStores()` even when a spendable escrow retains `ESCROW_MASTER_SEED_KEY`!
    const marketBefore = await peers.seller.ops.escrowMarketPost({
      linkId: groupLinkId,
      listingType: "offer",
      title: "Pre-wipe listing",
    });
    await transact([STORES.settings], (s) => {
      s[STORES.settings].put(
        [
          {
            id: "esc_activekeep01",
            linkId: groupLinkId,
            machine: {
              id: "esc_activekeep01",
              state: "funded_confirmed",
              roles: {
                buyer: { peer: "b1", label: "BuyerName" },
                seller: { peer: "s1", label: "SellerName" },
                arbitrator: { peer: "a1", label: "ArbName" },
              },
            },
          },
        ],
        "escrowRecords",
      );
    });
    await clearProfileStores();
    peers.seller.ops["masterSeedHex"] = null;
    peers.seller.ops["marketSeedHex"] = null;
    const addrAfterRetainedClear = await peers.seller.ops.fallbackPayoutAddress("signet", "esc_detseed0001", "seller");
    expect(addrAfterRetainedClear).toBe(addrRun1);
    const marketAfter = await peers.seller.ops.escrowMarketPost({
      linkId: groupLinkId,
      listingType: "offer",
      title: "Post-wipe listing",
    });
    expect(marketAfter.listing.authorXonly).not.toBe(marketBefore.listing.authorXonly);

    // When zero spendable escrows remain, `clearProfileStores()` wipes `ESCROW_MASTER_SEED_KEY` too so new profile has zero linkability!
    await transact([STORES.settings], (s) => {
      s[STORES.settings].delete("escrowRecords");
    });
    await clearProfileStores();
    expect(
      await wrap((await store(STORES.settings, "readonly")).get(ESCROW_MASTER_SEED_KEY)),
    ).toBeUndefined();
    peers.seller.ops["masterSeedHex"] = null;
    const addrFreshProfile = await peers.seller.ops.fallbackPayoutAddress("signet", "esc_detseed0001", "seller");
    expect(addrFreshProfile).not.toBe(addrRun1);

    // 4. End-to-end `escrowSweepPayout` (including `LIMITED_MODE_ERROR` and WISP 406 owner approval gate)!
    const sweepProp = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Sweepable Fallback Payout Escrow",
      network: "signet",
      amountSats: 40_000,
      terms: "Settle to fallback payout and sweep via BIP-341 key-path.",
    });
    const sweepEscrowId = sweepProp.escrow.id;
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: sweepEscrowId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: sweepEscrowId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: sweepEscrowId })).state).toBe("joined");
    });

    const derived = peers.buyer.ops["buildDerivedTree"](
      peers.buyer.ops["records"].get(sweepEscrowId)!.machine,
    )!;
    const { txHex: fundHex, txid: fundTxid } = buildFundingTxHex(derived.scriptPubKeyHex, 40_000, 0xa5);
    chain.utxosByAddress.set(derived.address.toLowerCase(), [
      { txid: fundTxid, vout: 0, sats: 40_000, confirmations: 2 },
    ]);
    await peers.buyer.ops.escrowFund({ id: sweepEscrowId, txHex: fundHex });
    await peers.seller.ops.pollEscrowNow(sweepEscrowId);

    // Buyer + Seller co-sign cooperative release -> settles to Seller's fallbackPayoutAddress!
    peers.buyer.settings.escrowAutoApproveSats = 0;
    peers.seller.settings.escrowAutoApproveSats = 0;
    const relProposed = await peers.buyer.ops.escrowRelease({ id: sweepEscrowId, confirmedOwner: true });
    const relDone = await peers.seller.ops.escrowRelease({
      id: sweepEscrowId,
      proposalId: relProposed.proposalId,
      confirmedOwner: true,
    });
    expect(relDone.status).toBe("completed");

    const sellerFallbackAddr = (await peers.seller.ops.escrowStatus({ id: sweepEscrowId })).roles.seller
      .payoutAddress!;
    chain.utxosByAddress.set(derived.address.toLowerCase(), []);
    chain.outspends.set(`${fundTxid}:0`, {
      spent: true,
      txid: relDone.txid!,
      vin: 0,
      confirmations: 1,
    });
    chain.utxosByAddress.set(sellerFallbackAddr.toLowerCase(), [
      { txid: relDone.txid!, vout: 0, sats: 39_750, confirmations: 1 },
    ]);
    const settledSellerView = await peers.seller.ops.escrowStatus({
      id: sweepEscrowId,
      refresh: true,
    });
    expect(settledSellerView.state).toBe("settled");
    expect(settledSellerView.canSweepFallbackPayout).toBe(true);

    // Non-recipient (Buyer on a 100% Seller `release`) does NOT see `canSweepFallbackPayout`, even if using fallback payout!
    (peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = undefined;
    const settledBuyerView = await peers.buyer.ops.escrowStatus({
      id: sweepEscrowId,
      refresh: true,
    });
    expect(settledBuyerView.state).toBe("settled");
    expect(settledBuyerView.canSweepFallbackPayout).toBeUndefined();

    // Limited mode blocks `escrowSweepPayout`!
    (peers.seller.ops.node as { limitedMode?: boolean }).limitedMode = true;
    await expect(
      peers.seller.ops.escrowSweepPayout({
        id: sweepEscrowId,
        toAddress: destKp.address,
        confirmedOwner: true,
      }),
    ).rejects.toThrow(LIMITED_MODE_ERROR);
    (peers.seller.ops.node as { limitedMode?: boolean }).limitedMode = false;

    // WISP 406 gate returns `approval_required` preview when `confirmedOwner` is omitted!
    const prevBroadcastCount = chain.broadcastedTxs.length;
    const sweepGate = await peers.seller.ops.escrowSweepPayout({
      id: sweepEscrowId,
      toAddress: destKp.address,
    });
    expect(sweepGate.status).toBe("approval_required");
    expect(sweepGate.preview?.action).toBe("sweep");
    expect(chain.broadcastedTxs).toHaveLength(prevBroadcastCount);

    // Confirmed owner broadcasts valid BIP-341 key-path sweep tx!
    const sweepDone = await peers.seller.ops.escrowSweepPayout({
      id: sweepEscrowId,
      toAddress: destKp.address,
      confirmedOwner: true,
    });
    expect(sweepDone.status).toBe("completed");
    expect(sweepDone.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(sweepDone.escrow.payoutSweptTxid).toBe(sweepDone.txid);
    expect(sweepDone.escrow.canSweepFallbackPayout).toBeUndefined();
    const broadcastedSweepHex = chain.broadcastedTxs[chain.broadcastedTxs.length - 1]!;
    const decodedSweep = decodeTx(fromHex(broadcastedSweepHex));
    const sellerSk = await peers.seller.ops.payoutSecretKey("signet", sweepEscrowId, "seller");
    const sellerKp = deriveTaprootKeyPathPayout(sellerSk, "signet");
    const sweepSighash = computeTaprootKeyPathSighash(
      decodedSweep,
      [{ value: 39_750n, script: sellerKp.scriptPubKey }],
      0,
    );
    expect(schnorr.verify(decodedSweep.inputs[0]!.witness[0]!, sweepSighash, sellerKp.tweakedXonly)).toBe(
      true,
    );

    // 4b. Backwards-compatible `v1.16.0` untweaked `"ghostly-pls-escrow/1 payout-key"` sweep!
    const legacyProp = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Legacy v1.16.0 Untweaked Payout Escrow",
      network: "signet",
      amountSats: 30_000,
      terms: "Verify legacy untweaked payout-key sweep.",
    });
    const legacyId = legacyProp.escrow.id;
    const legacySellerSk = await peers.seller.ops.legacyPayoutSecretKey("signet", legacyId, "seller");
    const legacySellerKp = deriveTaprootKeyPathPayout(legacySellerSk, "signet", { tweaked: false });
    await peers.seller.ops.escrowJoin({
      linkId: groupLinkId,
      id: legacyId,
      role: "seller",
      payoutAddress: legacySellerKp.address,
    });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: legacyId, role: "arbitrator" });
    await vi.waitFor(async () => {
      expect((await peers.seller.ops.escrowStatus({ id: legacyId })).state).toBe("joined");
    });
    const legacyDerived = peers.buyer.ops["buildDerivedTree"](
      peers.buyer.ops["records"].get(legacyId)!.machine,
    )!;
    const { txHex: legFundHex, txid: legFundTxid } = buildFundingTxHex(
      legacyDerived.scriptPubKeyHex,
      30_000,
      0xb6,
    );
    chain.utxosByAddress.set(legacyDerived.address.toLowerCase(), [
      { txid: legFundTxid, vout: 0, sats: 30_000, confirmations: 2 },
    ]);
    await peers.buyer.ops.escrowFund({ id: legacyId, txHex: legFundHex });
    await peers.seller.ops.pollEscrowNow(legacyId);
    const legProposed = await peers.buyer.ops.escrowRelease({ id: legacyId, confirmedOwner: true });
    const legRelDone = await peers.seller.ops.escrowRelease({
      id: legacyId,
      proposalId: legProposed.proposalId,
      confirmedOwner: true,
    });
    expect(legRelDone.status).toBe("completed");
    chain.utxosByAddress.set(legacyDerived.address.toLowerCase(), []);
    chain.outspends.set(`${legFundTxid}:0`, {
      spent: true,
      txid: legRelDone.txid!,
      vin: 0,
      confirmations: 1,
    });
    chain.utxosByAddress.set(legacySellerKp.address.toLowerCase(), [
      { txid: legRelDone.txid!, vout: 0, sats: 29_750, confirmations: 1 },
    ]);
    const settledLegacyView = await peers.seller.ops.escrowStatus({ id: legacyId, refresh: true });
    expect(settledLegacyView.canSweepFallbackPayout).toBe(true);
    const legSweepDone = await peers.seller.ops.escrowSweepPayout({
      id: legacyId,
      toAddress: destKp.address,
      confirmedOwner: true,
    });
    expect(legSweepDone.status).toBe("completed");
    const legSweepHex = chain.broadcastedTxs[chain.broadcastedTxs.length - 1]!;
    const decodedLegSweep = decodeTx(fromHex(legSweepHex));
    const legSighash = computeTaprootKeyPathSighash(
      decodedLegSweep,
      [{ value: 29_750n, script: legacySellerKp.scriptPubKey }],
      0,
    );
    expect(
      schnorr.verify(decodedLegSweep.inputs[0]!.witness[0]!, legSighash, legacySellerKp.tweakedXonly),
    ).toBe(true);

    // 5. `messageAttention` silences accepted (`escrowProtocol: true`) `pls-escrow` messages while preserving chimes/mentions on rejected or spoofed frames!
    const validFrameText = formatPlsEscrowBlock(
      {
        t: "escrow",
        v: 1,
        op: "escrow.cancel",
        id: "esc_silent00001",
        ts: 1_760_000_000_000,
        by: "buyer",
      },
      "🚫 Cancelled Taproot escrow esc_silent00001",
    );
    expect(
      messageAttention(
        "message",
        {
          id: "m1",
          linkId: groupLinkId,
          text: validFrameText,
          sender: "peer",
          timestamp: 10,
          escrowProtocol: true,
        },
        { startedAt: 1, now: 20 },
      ),
    ).toBeNull();
    // Unaccepted / rejected frame (`escrowProtocol: false` or `undefined`) STILL chimes and does NOT preview as escrow!
    expect(
      messageAttention(
        "message",
        {
          id: "m_unaccepted",
          linkId: groupLinkId,
          text: validFrameText,
          sender: "peer",
          timestamp: 10,
          escrowProtocol: false,
        },
        { startedAt: 1, now: 20 },
      ),
    ).toEqual({ type: "message", mention: false });
    expect(plsEscrowPreviewLine({ text: validFrameText, escrowProtocol: false })).toBeUndefined();
    expect(plsEscrowPreviewLine({ text: validFrameText })).toBeUndefined();
    // Spoofed `@mention` or `https://` phishing link with a fenced block is NOT hidden and DOES chime/mention!
    const spoofedPhish = `🔒 Pay now @victim https://evil.example esc_silent00001\n\`\`\`pls-escrow\n{"t":"escrow","v":1,"op":"escrow.cancel","id":"esc_silent00001"}\n\`\`\``;
    expect(isHiddenPlsEscrowProtocolMessage({ text: spoofedPhish, escrowProtocol: true })).toBe(false);
    expect(
      messageAttention(
        "message",
        {
          id: "m2",
          linkId: groupLinkId,
          text: spoofedPhish,
          sender: "peer",
          timestamp: 11,
          mentioned: true,
        },
        { startedAt: 1, now: 20 },
      ),
    ).toEqual({ type: "message", mention: true });
    // File or payment attachments are NEVER hidden!
    expect(
      isHiddenPlsEscrowProtocolMessage({
        text: validFrameText,
        escrowProtocol: true,
        file: { id: "f1" },
      }),
    ).toBe(false);
    expect(
      isHiddenPlsEscrowProtocolMessage({
        text: validFrameText,
        escrowProtocol: true,
        paymentId: "pay1",
      }),
    ).toBe(false);
    // `plsEscrowPreviewLine` returns fixed safe label on accepted frames without echoing untrusted header prose!
    expect(plsEscrowPreviewLine({ text: validFrameText, escrowProtocol: true })).toBe("🔒 Taproot Escrow");

    peers.buyer.ops.stop();
    peers.seller.ops.stop();
    peers.arbitrator.ops.stop();
    peers.attacker.ops.stop();
  });

  it("covers v1.16.0 market close upgrade + post-wipe rotation, unloaded-seed persist, local nick precedence, peer-edit anti-hiding + dual hooks, and group unread marks", async () => {
    const chain: MockChainState = {
      tipHeight: 853_100,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);

    // 1. Seed a v1.16.0 profile (`ESCROW_MASTER_SEED_KEY` present, `ESCROW_MARKET_SEED_KEY` absent), post a v1.16.0 market listing, upgrade, and close it!
    const legacySeedHex = "99".repeat(32);
    const sealedMaster = await sealSecret(legacySeedHex, {
      store: STORES.settings,
      key: ESCROW_MASTER_SEED_KEY,
      field: "seed",
    });
    await transact([STORES.settings], (s) => {
      s[STORES.settings].put(sealedMaster, ESCROW_MASTER_SEED_KEY);
      s[STORES.settings].delete(ESCROW_MARKET_SEED_KEY);
    });
    (peers.seller.ops as unknown as { masterSeedHex: string | null }).masterSeedHex = null;
    (peers.seller.ops as unknown as { marketSeedHex: string | null }).marketSeedHex = null;

    // Author a true v1.16.0 market listing derived from `ESCROW_MASTER_SEED_KEY` (`ghostly-pls-market/1 author-key`)
    const legacyMarketSk = sha256(
      utf8Encode(`ghostly-pls-market/1 author-key\n${legacySeedHex}\ndefault\n0`),
    );
    const sellerPeerKey = peers.seller.ops.myPeerKeyIn(groupLinkId)!;
    const v116Listing = signPlsMarketListing(legacyMarketSk, {
      kind: PLS_MARKET_KIND,
      id: "pls-v116leg01",
      listingType: "offer",
      title: "Legacy 1.16 offer",
      summary: "Authored before escrowMarketSeed",
      description: "",
      priceSats: 15_000,
      status: "active",
      ghostlyPeer: sellerPeerKey,
      createdAt: Math.floor(Date.now() / 1000) - 30,
    });
    const legacyAuthorXonly = v116Listing.authorXonly;
    await peers.seller.ops["publishChatOrGroupMessage"](
      groupLinkId,
      `📋 [OFFER] ${v116Listing.title}\n${formatPlsMarketBlock(v116Listing)}`,
    );
    expect((await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId })).map((l) => l.id)).toContain(
      "pls-v116leg01",
    );

    // Upgraded `escrowMarketClose` tries `escrowMarketSeed` and falls back to `escrowMasterSeed` so `pls-v116leg01` closes under the exact `legacyAuthorXonly`!
    const closedLegacy = await peers.seller.ops.escrowMarketClose({
      linkId: groupLinkId,
      id: "pls-v116leg01",
    });
    expect(closedLegacy.listing.authorXonly).toBe(legacyAuthorXonly);
    expect((await peers.buyer.ops.escrowMarketList({ linkId: groupLinkId })).map((l) => l.id)).not.toContain(
      "pls-v116leg01",
    );

    // New `escrowMarketPost` uses independent `escrowMarketSeed` (never `legacyAuthorXonly`) both before and after "Clear all data"!
    const postWipeListing = await peers.seller.ops.escrowMarketPost({
      linkId: groupLinkId,
      id: "pls-postwipe02",
      listingType: "offer",
      title: "Rotated offer",
    });
    expect(postWipeListing.listing.authorXonly).not.toBe(legacyAuthorXonly);

    // 2. `persist()` with `masterSeedHex === null` (e.g. unreadable seal) preserves `rec.usesFallbackPayout = true` instead of downgrading to `false`!
    await transact([STORES.settings], (s) => {
      s[STORES.settings].put({ v: 2, iv: "bad", ct: "bad" }, ESCROW_MASTER_SEED_KEY);
    });
    const propForPersist = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Persist unloaded seed check",
      network: "signet",
      amountSats: 20_000,
      terms: "Keep usesFallbackPayout when seed unloaded",
    });
    const internalRec = (
      peers.buyer.ops as unknown as { records: Map<string, { usesFallbackPayout?: boolean }> }
    ).records.get(propForPersist.escrow.id)!;
    internalRec.usesFallbackPayout = true;
    (peers.buyer.ops as unknown as { masterSeedHex: string | null }).masterSeedHex = null;
    await transact([STORES.settings], (s) => {
      s[STORES.settings].put({ v: 2, iv: "bad", ct: "bad" }, ESCROW_MASTER_SEED_KEY);
    });
    await (peers.buyer.ops as unknown as { persist: () => Promise<void> }).persist();
    expect(internalRec.usesFallbackPayout).toBe(true);

    // 3. `labelForPeer` gives precedence to local roster nickname over wire `fallbackLabel` and never emits English "Me"/"Open" sentinels!
    const propSpoofCheck = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Label precedence check",
      network: "signet",
      amountSats: 21_000,
      terms: "Local nick beats wire claim",
    });
    // Unbound slots have `label: ""` and `open: true` (never English "Open")
    const preJoinSummary = peers.buyer.ops.summaries().find((s) => s.id === propSpoofCheck.escrow.id)!;
    expect(preJoinSummary.roleSlots?.seller.open).toBe(true);
    expect(preJoinSummary.roleSlots?.seller.label).toBe("");
    expect(preJoinSummary.roleSlots?.buyer.isMe).toBe(true);

    // Arbitrator's wire frame claims `label: "Alice"`, while buyer's local group roster knows arbitrator as `"Carol Arb"` (from harness)!
    await peers.arbitrator.ops.escrowJoin({
      linkId: groupLinkId,
      id: propSpoofCheck.escrow.id,
      role: "arbitrator",
    });
    const arbRecOnBuyer = (
      peers.buyer.ops as unknown as {
        records: Map<string, { machine: { roles: { arbitrator: { label?: string } } } }>;
      }
    ).records.get(propSpoofCheck.escrow.id)!;
    arbRecOnBuyer.machine.roles.arbitrator.label = "Spoofed Alice";
    const postJoinSummary = peers.buyer.ops.summaries().find((s) => s.id === propSpoofCheck.escrow.id)!;
    expect(postJoinSummary.roleSlots?.arbitrator.label).not.toBe("Spoofed Alice");
    expect(postJoinSummary.roleSlots?.arbitrator.label.length).toBeGreaterThan(0);

    // 4. Peer editing a visible message ("I agree to pay 1 BTC") into a `pls-escrow` fence OR an `escrow` status card keeps edit history and stays VISIBLE!
    const validFrameText = formatPlsEscrowBlock(
      {
        t: "escrow",
        v: 1,
        op: "escrow.cancel",
        id: "esc_silent00001",
        ts: 1_760_000_000_000,
        by: "buyer",
      },
      "🚫 Cancelled Taproot escrow esc_silent00001",
    );
    const baseVisible: StoredMessage = {
      id: "peer_vis_01",
      linkId: "dm_test",
      sender: "peer",
      text: "I agree to pay 1 BTC",
      timestamp: 1_760_000_000_000,
      via: "datalink",
    };
    const editedIntoFence = withEdit(baseVisible, {
      seq: 1,
      at: 1_760_000_005_000,
      text: validFrameText,
    });
    expect(editedIntoFence.edit?.history).toHaveLength(1);
    expect(editedIntoFence.edit?.history[0]?.text).toBe("I agree to pay 1 BTC");
    expect(isPurePlsEscrowEnvelope(editedIntoFence)).toBe(false);
    expect(isHiddenPlsEscrowProtocolMessage(editedIntoFence)).toBe(false);

    const cardCheck = checkStatusCard({
      kind: "escrow",
      id: propSpoofCheck.escrow.id,
      title: "Label precedence check",
      state: "proposed",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 21_000,
      termsHash: "ab".repeat(32),
      roles: {
        buyer: { label: "Buyer", signed: false },
        seller: { label: "*", signed: false },
        arbitrator: { label: "*", signed: false },
      },
    });
    expect("card" in cardCheck).toBe(true);
    const validEscrowCard = "card" in cardCheck ? cardCheck.card : undefined;
    const editedIntoCard = withEdit(baseVisible, {
      seq: 1,
      at: 1_760_000_006_000,
      text: "",
      card: validEscrowCard,
    });
    expect(editedIntoCard.edit?.history).toHaveLength(1);
    expect(editedIntoCard.edit?.history[0]?.text).toBe("I agree to pay 1 BTC");
    expect(isHiddenPlsEscrowProtocolMessage(editedIntoCard, new Set([propSpoofCheck.escrow.id]))).toBe(false);

    // Dual-hook test on `ChatOps.applyPeerEditNow` (`chatOps.ts:1402-1403`): edit with BOTH `edit.sc` AND inline `pls-escrow-card` triggers both observers!
    const dualNode = new GhostlyNode(
      { onState: () => {}, onMessages: () => {}, onConnection: () => {} } as never,
      { offline: true } as never,
    );
    const cardSpy = vi.spyOn(dualNode.escrowOps, "onPeerCardObserved").mockResolvedValue();
    const textSpy = vi.spyOn(dualNode.escrowOps, "onPeerTextCardEdited").mockResolvedValue();
    await dualNode.storage.addMessage(baseVisible);
    await dualNode.chatOps.applyPeerEditNow("dm_test", baseVisible, {
      id: "vis_01",
      e: 1,
      ts: 1_760_000_007_000,
      m: `\`\`\`pls-escrow-card\n${JSON.stringify(validEscrowCard)}\n\`\`\``,
      sc: validEscrowCard,
    });
    expect(cardSpy).toHaveBeenCalledTimes(1);
    expect(textSpy).toHaveBeenCalledTimes(1);

    // 5. Group unread/mention marks (`newestMarked` & `db.getMessageSummary`) skip accepted `escrowProtocol: true` rows while counting normal/rejected rows!
    const humanRow: StoredMessage = {
      id: "g_human_1",
      linkId: "group:unread_check",
      sender: "peer",
      member: "m1",
      text: "Hello team @me",
      mentioned: true,
      timestamp: 100,
      via: "datalink",
    };
    const hiddenProtoRow: StoredMessage = {
      id: "g_proto_2",
      linkId: "group:unread_check",
      sender: "peer",
      member: "m1",
      text: validFrameText,
      timestamp: 200,
      via: "datalink",
      escrowProtocol: true,
    };
    await db.addMessage(humanRow);
    await db.addMessage(hiddenProtoRow);
    const marked = newestMarked([humanRow, hiddenProtoRow]);
    expect(marked.last?.id).toBe("g_human_1");
    expect(marked.peer?.id).toBe("g_human_1");
    expect(marked.mention?.id).toBe("g_human_1");
    const summary = await db.getMessageSummary("group:unread_check");
    expect(summary.newestRow?.id).toBe("g_proto_2");
    expect(summary.lastMessage?.id).toBe("g_human_1");
    expect(summary.lastPeerMessage?.id).toBe("g_human_1");
    expect(summary.lastMentionMessage?.id).toBe("g_human_1");

    peers.buyer.ops.stop();
    peers.seller.ops.stop();
    peers.arbitrator.ops.stop();
    peers.attacker.ops.stop();
  });

  it("checks every command's Esplora URL as propose does before keeping it, so a bad one never blinds the escrow's watcher", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    const bad = ["mutiny.example/api", "http://esplora.example/api", "https://user:pw@esplora.example/api", "https://esplora.example/api?k=1"];
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Checked Esplora",
      network: "mutinynet",
      amountSats: 85_000,
      terms: "Deliver the icons.",
    });
    const id = proposed.escrow.id;

    for (const esploraUrl of bad) {
      await expect(peers.seller.ops.escrowJoin({ linkId: groupLinkId, id, role: "seller", esploraUrl })).rejects.toMatchObject({
        code: "invalid_frame",
      });
    }
    expect(peers.buyer.ops["records"].get(id)!.machine.roles.seller.xonly).toBeUndefined();
    expect(peers.seller.ops["records"].get(id)!.esploraUrl).toBeUndefined();
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id, role: "arbitrator" });
    await vi.waitFor(async () => expect((await peers.seller.ops.escrowStatus({ id })).state).toBe("joined"));

    const seller = peers.seller.ops;
    for (const esploraUrl of bad) {
      await expect(seller.escrowStatus({ id, esploraUrl })).rejects.toMatchObject({ code: "invalid_frame" });
      await expect(seller.escrowFund({ id, esploraUrl, confirmedOwner: true })).rejects.toMatchObject({ code: "invalid_frame" });
      await expect(seller.escrowRelease({ id, esploraUrl, confirmedOwner: true })).rejects.toMatchObject({ code: "invalid_frame" });
      await expect(seller.escrowRefund({ id, esploraUrl, confirmedOwner: true })).rejects.toMatchObject({ code: "invalid_frame" });
      await expect(seller.escrowArbitrate({ id, esploraUrl, award: "seller", confirmedOwner: true })).rejects.toMatchObject({
        code: "invalid_frame",
      });
      await expect(
        seller.escrowSweepPayout({ id, toAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", esploraUrl, confirmedOwner: true }),
      ).rejects.toMatchObject({ code: "invalid_frame" });
    }
    expect(seller["records"].get(id)!.esploraUrl).toBeUndefined();

    // The watcher still reads the network's Esplora: a deposit with 2 confirmations moves the escrow on.
    const addr = (await seller.escrowStatus({ id })).recomputedAddress!;
    chain.utxosByAddress.set(addr.toLowerCase(), [{ txid: "ab".repeat(32), vout: 0, sats: 85_000, confirmations: 2 }]);
    await seller.pollEscrowNow(id);
    expect((await seller.escrowStatus({ id })).state).toBe("funded_confirmed");

    // A URL the check takes is still kept for the watcher.
    await seller.escrowStatus({ id, esploraUrl: "https://fallback-esplora.test/api" });
    expect(seller["records"].get(id)!.esploraUrl).toBe("https://fallback-esplora.test/api");

    for (const p of Object.values(peers)) p.ops.stop();
  });

  it("takes on a Mainnet escrow the same Esplora URL its propose took, and still refuses a bad one", async () => {
    const chain: MockChainState = {
      tipHeight: 850_000,
      utxosByAddress: new Map(),
      outspends: new Map(),
      broadcastedTxs: [],
      failFirstEndpoint: false,
      abortedCalls: 0,
    };
    const { groupLinkId, peers } = createFourPeerGroupHarness(chain);
    for (const p of Object.values(peers)) p.settings.escrowMainnetBeta = true;
    const esploraUrl = "https://my-esplora.example/api";
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mainnet Esplora",
      network: "bitcoin",
      amountSats: 40_000,
      terms: "Deliver the icons.",
      esploraUrl,
    });
    const id = proposed.escrow.id;

    await expect(
      peers.seller.ops.escrowJoin({ linkId: groupLinkId, id, role: "seller", esploraUrl: "http://esplora.example/api" }),
    ).rejects.toMatchObject({ code: "invalid_frame" });
    await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id, role: "seller", esploraUrl });
    expect(peers.seller.ops["records"].get(id)!.esploraUrl).toBe(esploraUrl);
    await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id, role: "arbitrator" });
    await vi.waitFor(async () => expect((await peers.arbitrator.ops.escrowStatus({ id })).state).toBe("joined"));
    await peers.arbitrator.ops.escrowStatus({ id, esploraUrl });
    expect(peers.arbitrator.ops["records"].get(id)!.esploraUrl).toBe(esploraUrl);

    for (const p of Object.values(peers)) p.ops.stop();
  });
});
