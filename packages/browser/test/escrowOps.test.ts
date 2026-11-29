// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { bytesToHex as toHex, hexToBytes as fromHex } from "@noble/curves/utils.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PlsEscrowError,
  checkStatusCard,
  createIdentity,
  decodeTx,
  encodeTx,
  txHash,
  type ButtonsCard,
  type EscrowCard,
  type EscrowSettledFrame,
  type EscrowUtxo,
} from "@ghostly/core";
import { EscrowEsploraClient, type EsploraOutspend } from "../src/engine/escrowEsplora";
import { EscrowOps, formatPlsEscrowBlock } from "../src/engine/escrowOps";
import { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

interface MockChainState {
  tipHeight: number;
  utxosByAddress: Map<string, EscrowUtxo[]>;
  outspends: Map<string, EsploraOutspend>;
  broadcastedTxs: string[];
  failFirstEndpoint: boolean;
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

function buildFundingTxHex(scriptPubKeyHex: string, sats: number, markerByte = 0x41): { txHex: string; txid: string } {
  const fakePrev = new Uint8Array(32).fill(markerByte);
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
      emitState: () => {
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
                await peers[targetRole].ops.onPeerCardObserved(params.linkId, card);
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

describe("EscrowOps WISP 208 Engine Manager", () => {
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

    const cardMsgFinal = peers.seller.messages
      .get(groupLinkId)!
      .find((m) => m.id === proposed.cardMessageId)!;
    expect((cardMsgFinal.card as EscrowCard).state).toBe("settled");
    expect((cardMsgFinal.card as EscrowCard).settlementTxid).toBe(releaseStep2.txid);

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

    // Now test `addressMismatch` hard block when a peer publishes a spoofed `kind: "escrow"` card address!
    const bogusTaproot = "tb1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wq74qx9k";
    await peers.seller.ops.onPeerCardObserved(groupLinkId, {
      kind: "escrow",
      id: escrowId,
      address: bogusTaproot,
    });
    const mismatched = await peers.seller.ops.escrowStatus({ id: escrowId });
    expect(mismatched.addressMismatch).toBe(true);
    await expect(peers.seller.ops.escrowRelease({ id: escrowId })).rejects.toMatchObject({
      code: "address_mismatch",
    });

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
});
