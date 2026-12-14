// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { bytesToHex as toHex, hexToBytes as fromHex } from "@noble/curves/utils.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkStatusCard,
  createIdentity,
  decodeBitcoinAddress,
  decodeTx,
  encodeTx,
  txHash,
  type EscrowUtxo,
} from "@ghostly/core";
import { EscrowEsploraClient, type EsploraOutspend } from "../src/engine/escrowEsplora";
import {
  EscrowOps,
  MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB,
  MAINNET_MAX_SETTLEMENT_SAT_PER_VB,
  MAINNET_MIN_SETTLEMENT_SAT_PER_VB,
  TAPROOT_CONSENSUS_DUST_SATS,
  clampMainnetSettlementFeeRate,
  deriveTaprootKeyPathPayout,
  escrowWalletNetwork,
} from "../src/engine/escrowOps";
import { STORES, transact } from "../src/shared/idb";
import { isHiddenPlsEscrowProtocolMessage } from "../src/shared/plsEscrowFilter";
import { settingsPatchProblem } from "../src/shared/settingsPatch";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

interface MockMainnetChain {
  tipHeight: number;
  feeEstimates: Record<string, number> | "error";
  utxosByAddress: Map<string, EscrowUtxo[]>;
  outspends: Map<string, EsploraOutspend>;
  txsById: Map<string, { vin: { txid: string; vout: number }[]; vout: { value: number; scriptpubkey: string }[] }>;
  broadcastedTxs: string[];
}

function createMockMainnetEsplora(chain: MockMainnetChain): EscrowEsploraClient {
  return new EscrowEsploraClient({
    maxConcurrent: 2,
    timeoutMs: 5_000,
    urlsByNetwork: {
      bitcoin: ["https://mainnet-esplora.test/api"],
      mutinynet: ["https://mutinynet-esplora.test/api"],
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/blocks/tip/height")) {
        return new Response(String(chain.tipHeight), { status: 200 });
      }
      if (url.endsWith("/fee-estimates")) {
        if (chain.feeEstimates === "error") {
          return new Response("upstream error", { status: 503 });
        }
        return new Response(JSON.stringify(chain.feeEstimates), { status: 200 });
      }
      const utxoMatch = /\/address\/([^/]+)\/utxo$/u.exec(url);
      if (utxoMatch) {
        const addr = decodeURIComponent(utxoMatch[1]!).toLowerCase();
        const list = chain.utxosByAddress.get(addr) ?? [];
        const wire = list.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.sats,
          status:
            (u.confirmations ?? 0) > 0
              ? { confirmed: true, block_height: chain.tipHeight - (u.confirmations ?? 1) + 1 }
              : { confirmed: false },
        }));
        return new Response(JSON.stringify(wire), { status: 200 });
      }
      const outspendMatch = /\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/iu.exec(url);
      if (outspendMatch) {
        const key = `${outspendMatch[1]!.toLowerCase()}:${outspendMatch[2]}`;
        const os = chain.outspends.get(key) ?? { spent: false, confirmations: 0 };
        const wire = os.spent
          ? {
              spent: true,
              txid: os.txid,
              vin: os.vout ?? 0,
              status:
                os.confirmations > 0
                  ? { confirmed: true, block_height: chain.tipHeight - os.confirmations + 1 }
                  : { confirmed: false },
            }
          : { spent: false };
        return new Response(JSON.stringify(wire), { status: 200 });
      }
      const txLookupMatch = /\/tx\/([0-9a-f]{64})$/iu.exec(url);
      if (txLookupMatch && (!init?.method || init.method === "GET")) {
        const found = chain.txsById.get(txLookupMatch[1]!.toLowerCase());
        if (!found) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify(found), { status: 200 });
      }
      if (url.endsWith("/tx") && init?.method === "POST") {
        const hex = String(init.body ?? "").trim().toLowerCase();
        const decoded = decodeTx(fromHex(hex));
        const txid = toHex(Uint8Array.from(txHash(decoded)).reverse());
        chain.broadcastedTxs.push(hex);
        for (const inp of decoded.inputs) {
          const prevTxid = toHex(Uint8Array.from(inp.txid).reverse());
          chain.outspends.set(`${prevTxid}:${inp.vout}`, {
            spent: true,
            txid,
            vout: 0,
            confirmations: 1,
          });
          for (const [addr, list] of chain.utxosByAddress.entries()) {
            chain.utxosByAddress.set(
              addr,
              list.filter((u) => !(u.txid === prevTxid && u.vout === inp.vout)),
            );
          }
        }
        // Credit outputs to any bc1p/tb1p address whose scriptPubKey matches
        decoded.outputs.forEach((out, vout) => {
          const spkHex = toHex(out.script);
          for (const [addr, existing] of chain.utxosByAddress.entries()) {
            const net = addr.startsWith("bc1") ? "mainnet" : "testnet";
            try {
              if (
                toHex(decodeBitcoinAddress(addr, net).scriptPubKey) === spkHex &&
                !existing.some((u) => u.txid === txid && u.vout === vout)
              ) {
                existing.push({ txid, vout, sats: Number(out.value), confirmations: 1 });
              }
            } catch {
              // Ignore
            }
          }
        });
        return new Response(txid, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
}

function buildMockFundingTx(
  address: string,
  sats: number,
  markerByte = 0x51,
): { txHex: string; txid: string; prevTxid: string } {
  const net = address.startsWith("bc1") ? "mainnet" : "testnet";
  const spk = decodeBitcoinAddress(address, net).scriptPubKey;
  const fakePrevInternal = new Uint8Array(32).fill(markerByte);
  const prevTxid = toHex(Uint8Array.from(fakePrevInternal).reverse());
  const tx = {
    version: 2,
    inputs: [
      {
        txid: fakePrevInternal,
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [new Uint8Array(64).fill(0x22)],
      },
    ],
    outputs: [{ value: BigInt(sats), script: spk }],
    lockTime: 0,
  };
  const raw = encodeTx(tx);
  return {
    txHex: toHex(raw),
    txid: toHex(Uint8Array.from(txHash(tx)).reverse()),
    prevTxid,
  };
}

interface SimMainnetPeer {
  key: string;
  settings: Settings;
  ops: EscrowOps;
  messages: Map<string, StoredMessage[]>;
}

function createThreePeerMainnetHarness(chain: MockMainnetChain) {
  const groupId = "grp_mainnet_beta";
  const groupLinkId = `group:${groupId}`;
  const peers: Record<"buyer" | "seller" | "arbitrator", SimMainnetPeer> = {} as never;
  const keys = {
    buyer: createIdentity().pubKeyZ32,
    seller: createIdentity().pubKeyZ32,
    arbitrator: createIdentity().pubKeyZ32,
  };
  let msgSeq = 0;

  for (const role of ["buyer", "seller", "arbitrator"] as const) {
    const myKey = keys[role];
    const messages = new Map<string, StoredMessage[]>();
    const settings: Settings = {
      online: true,
      nick: role[0]!.toUpperCase() + role.slice(1),
      relays: [],
      iceServers: [],
      mints: [],
      mintsInitialized: false,
      // Deliberately generous test-sats auto-approve threshold to prove Mainnet STILL requires confirmedOwner!
      escrowAutoApproveSats: 1_000_000,
    };

    const groupView = (): GroupView =>
      ({
        id: groupId,
        name: "Mainnet Beta Desk",
        createdAt: 1_000,
        profile: "mesh",
        status: "active",
        myKey,
        isAdmin: role === "buyer",
        canSend: true,
        lastMessageAt: 1_000,
        invited: [],
        memberLinks: {},
        members: (["buyer", "seller", "arbitrator"] as const).map((r) => ({
          key: keys[r],
          role: r === "buyer" ? "admin" : "member",
          me: r === role,
          nick: r[0]!.toUpperCase() + r.slice(1),
          online: true,
          onlineAt: 1_000,
          missing: 0,
        })),
      }) as unknown as GroupView;

    const fakeNode = {
      options: {},
      settings,
      networkOn: true,
      links: new Map(),
      bitcoins: {
        mainnet: { sources: { active: undefined } },
        testnet: { sources: { active: undefined } },
      },
      groups: {
        view: (id: string) => (id === groupId ? groupView() : undefined),
        views: () => [groupView()],
      },
      storage: {
        getMessages: async (scope: string) => [...(messages.get(scope) ?? [])],
        getMessage: async (scope: string, id: string) => (messages.get(scope) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async () => ({ error: "unexpected 1:1 send", messageId: undefined }),
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const scope = `group:${params.groupId}`;
        const messageId = `${myKey}:${++msgSeq}`;
        const ts = Date.now() + msgSeq;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;

        for (const targetRole of ["buyer", "seller", "arbitrator"] as const) {
          const row: StoredMessage = {
            id: messageId,
            linkId: scope,
            sender: targetRole === role ? "me" : "peer",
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
        for (const targetRole of [
          role,
          ...(["buyer", "seller", "arbitrator"] as const).filter((r) => r !== role),
        ]) {
          const delivered = peers[targetRole].messages.get(scope)!.find((m) => m.id === messageId)!;
          await peers[targetRole].ops.onStoredMessage(delivered);
        }
        return { error: null, messageId };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        for (const targetRole of ["buyer", "seller", "arbitrator"] as const) {
          const list = peers[targetRole].messages.get(params.linkId) ?? [];
          const idx = list.findIndex((m) => m.id === params.messageId);
          if (idx >= 0) {
            list[idx] = {
              ...list[idx]!,
              text: params.text,
              ...(card ? { card: structuredClone(card) } : {}),
            };
            if (targetRole !== role && card?.kind === "escrow") {
              await peers[targetRole].ops.onPeerCardObserved(params.linkId, card);
            }
          }
        }
        return { error: null };
      },
    };

    const ops = new EscrowOps(fakeNode as never);
    ops.setEsploraClient(createMockMainnetEsplora(chain));
    peers[role] = { key: myKey, settings, ops, messages };
  }

  return { groupLinkId, peers };
}

beforeEach(async () => {
  await transact([STORES.settings, STORES.links, STORES.messages], (s) => {
    s[STORES.settings].clear();
    s[STORES.links].clear();
    s[STORES.messages].clear();
  });
});

async function waitForJoined(ops: EscrowOps, id: string, linkId: string) {
  let latest = await ops.escrowStatus({ id, linkId });
  await vi.waitFor(async () => {
    latest = await ops.escrowStatus({ id, linkId });
    expect(latest.state).toBe("joined");
  });
  return latest;
}

describe("Protected Payments Mainnet (Beta) engine toggle, non-bricking safety, and dynamic fee guards", { timeout: 30_000 }, () => {
  it("validates escrowMainnetBeta in settingsPatch, derives bc1p key-path addresses, and isolates wallet chains", () => {
    expect(settingsPatchProblem({ escrowMainnetBeta: true })).toBeNull();
    expect(settingsPatchProblem({ escrowMainnetBeta: false })).toBeNull();
    expect(settingsPatchProblem({ escrowMainnetBeta: "yes" })).toBe(
      "escrowMainnetBeta is on or off (true or false)",
    );

    const sk = new Uint8Array(32);
    sk[31] = 7;
    expect(deriveTaprootKeyPathPayout(sk, "bitcoin").address.startsWith("bc1p")).toBe(true);
    expect(deriveTaprootKeyPathPayout(sk, "mutinynet").address.startsWith("tb1p")).toBe(true);
    expect(deriveTaprootKeyPathPayout(sk, "regtest").address.startsWith("bcrt1p")).toBe(true);

    expect(escrowWalletNetwork("bitcoin", "bitcoin", "bdk")).toBe("bitcoin");
    expect(escrowWalletNetwork("mainnet", "bitcoin", "nwc")).toBe("mainnet");
    expect(escrowWalletNetwork("mutinynet", "bitcoin", "bdk")).toBeUndefined();
    expect(escrowWalletNetwork("signet", "bitcoin", "bdk")).toBeUndefined();
    expect(escrowWalletNetwork("bitcoin", "mutinynet", "bdk")).toBeUndefined();
  });

  it("renders incoming Mainnet proposals when toggle is off while refusing create, join, and fund with mainnet_disabled", async () => {
    const chain: MockMainnetChain = {
      tipHeight: 890_000,
      feeEstimates: { "3": 8.5 },
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
    };
    const { groupLinkId, peers } = createThreePeerMainnetHarness(chain);

    // 1. Propose refused when buyer toggle is off (default)
    await expect(
      peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Mainnet Beta off test",
        network: "bitcoin",
        amountSats: 75_000,
        terms: "Deliver vector logo package",
      }),
    ).rejects.toMatchObject({ code: "mainnet_disabled" });

    // 2. Buyer enables Mainnet Beta and proposes; Seller & Arbitrator still have Mainnet Beta OFF
    peers.buyer.settings.escrowMainnetBeta = true;
    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mainnet Beta incoming visibility",
      network: "bitcoin",
      amountSats: 75_000,
      terms: "Deliver vector logo package",
    });
    expect(proposed.escrow.network).toBe("bitcoin");

    // Seller (toggle OFF) receives the clean EscrowCard and hidden protocol frame without addressMismatch poisoning
    const sellerMsgs = peers.seller.messages.get(groupLinkId) ?? [];
    const cardMsg = sellerMsgs.find((m) => m.card?.kind === "escrow");
    const wireMsg = sellerMsgs.find((m) => m.text.includes("```pls-escrow"));
    expect(cardMsg?.card).toMatchObject({ kind: "escrow", network: "bitcoin", amountSats: 75_000 });
    expect(wireMsg && isHiddenPlsEscrowProtocolMessage(wireMsg)).toBe(true);

    const sellerView = await peers.seller.ops.escrowStatus({ id: proposed.escrow.id, linkId: groupLinkId });
    expect(sellerView.network).toBe("bitcoin");
    expect(sellerView.addressMismatch).toBe(false);

    // Seller cannot join while Mainnet Beta is OFF
    await expect(
      peers.seller.ops.escrowJoin({ id: proposed.escrow.id, linkId: groupLinkId, role: "seller" }),
    ).rejects.toMatchObject({ code: "mainnet_disabled" });

    // Seller & Arbitrator enable Mainnet Beta and join -> bc1p address derived cleanly
    peers.seller.settings.escrowMainnetBeta = true;
    peers.arbitrator.settings.escrowMainnetBeta = true;
    await peers.seller.ops.escrowJoin({ id: proposed.escrow.id, linkId: groupLinkId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      role: "arbitrator",
    });
    const joinedView = await waitForJoined(peers.buyer.ops, proposed.escrow.id, groupLinkId);
    expect(joinedView.recomputedAddress?.startsWith("bc1p")).toBe(true);
    expect(joinedView.addressMismatch).toBe(false);

    // If Buyer turns Mainnet Beta OFF before funding, escrowFund refuses with mainnet_disabled
    peers.buyer.settings.escrowMainnetBeta = false;
    const { txHex } = buildMockFundingTx(joinedView.recomputedAddress!, 75_000);
    await expect(
      peers.buyer.ops.escrowFund({
        id: proposed.escrow.id,
        linkId: groupLinkId,
        txHex,
        confirmedOwner: true,
      }),
    ).rejects.toMatchObject({ code: "mainnet_disabled" });
  });

  it("completes full mocked-Esplora Mainnet bc1p create -> join -> fund -> cooperative release & sweep even if toggled off after funding", async () => {
    const chain: MockMainnetChain = {
      tipHeight: 890_100,
      feeEstimates: { "1": 22.0, "3": 12.0, "6": 8.0 },
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
    };
    const { groupLinkId, peers } = createThreePeerMainnetHarness(chain);
    peers.buyer.settings.escrowMainnetBeta = true;
    peers.seller.settings.escrowMainnetBeta = true;
    peers.arbitrator.settings.escrowMainnetBeta = true;

    const proposed = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mainnet cooperative milestone",
      network: "bitcoin",
      amountSats: 100_000,
      terms: "Ship audited Taproot release",
    });
    const sellerJoined = await peers.seller.ops.escrowJoin({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      role: "seller",
    });
    const sellerFallbackAddr = sellerJoined.escrow.roles.seller.payoutAddress!;
    expect(sellerFallbackAddr.startsWith("bc1p")).toBe(true);
    chain.utxosByAddress.set(sellerFallbackAddr.toLowerCase(), []);

    await peers.arbitrator.ops.escrowJoin({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      role: "arbitrator",
    });
    const joinedView = await waitForJoined(peers.buyer.ops, proposed.escrow.id, groupLinkId);
    const escrowAddr = joinedView.recomputedAddress!;
    expect(escrowAddr.startsWith("bc1p")).toBe(true);

    // Prepare mocked funding tx and its input lookup so rawFundingFeeSats computes exact fee
    const funding = buildMockFundingTx(escrowAddr, 100_000, 0x61);
    chain.txsById.set(funding.prevTxid, {
      vin: [],
      vout: [{ value: 100_350, scriptpubkey: "" }],
    });
    chain.utxosByAddress.set(escrowAddr.toLowerCase(), []);

    // Even with escrowAutoApproveSats = 1_000_000, Mainnet MUST require confirmedOwner
    const unconfirmedFund = await peers.buyer.ops.escrowFund({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      txHex: funding.txHex,
    });
    expect(unconfirmedFund.status).toBe("approval_required");
    expect(unconfirmedFund.preview?.feeSats).toBe(350);

    const funded = await peers.buyer.ops.escrowFund({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      txHex: funding.txHex,
      confirmedOwner: true,
      maxFeeSats: 350,
    });
    expect(funded.status).toBe("completed");
    expect(funded.escrow.state).toBe("funded_confirmed");

    await peers.seller.ops.pollEscrowNow(proposed.escrow.id);

    // Turn Mainnet Beta OFF on BOTH Buyer and Seller after funding: contract must NOT be bricked!
    peers.buyer.settings.escrowMainnetBeta = false;
    peers.seller.settings.escrowMainnetBeta = false;

    // Buyer proposes release: queries live /fee-estimates ("3": 12.0 sat/vB, much higher than 1.2 sat/vB testnet default)
    const releasePreview = await peers.buyer.ops.escrowRelease({
      id: proposed.escrow.id,
      linkId: groupLinkId,
    });
    expect(releasePreview.status).toBe("approval_required");
    expect(releasePreview.preview!.feeSats).toBeGreaterThan(1_500);

    const releaseProposed = await peers.buyer.ops.escrowRelease({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      confirmedOwner: true,
    });
    expect(releaseProposed.status).toBe("proposed");

    // Seller previews open release proposal and co-signs it even with escrowMainnetBeta = false
    const sellerReleasePreview = await peers.seller.ops.escrowRelease({
      id: proposed.escrow.id,
      linkId: groupLinkId,
    });
    expect(sellerReleasePreview.status).toBe("approval_required");
    const releaseDone = await peers.seller.ops.escrowRelease({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      proposalId: sellerReleasePreview.preview!.proposalId,
      confirmedOwner: true,
    });
    expect(releaseDone.status).toBe("completed");
    expect(releaseDone.escrow.state).toBe("settled");

    // Seller sweeps settled bc1p fallback payout to external bc1p wallet even with escrowMainnetBeta = false
    const externalSellerDest = deriveTaprootKeyPathPayout(new Uint8Array(32).fill(9), "bitcoin").address;
    const sweepRes = await peers.seller.ops.escrowSweepPayout({
      id: proposed.escrow.id,
      linkId: groupLinkId,
      toAddress: externalSellerDest,
      confirmedOwner: true,
    });
    expect(sweepRes.status).toBe("completed");
    expect(sweepRes.txid).toMatch(/^[0-9a-f]{64}$/);
  });

  it("completes Mainnet arbiter dispute refund and enforces fee-estimate clamping and Taproot dust floors", async () => {
    expect(TAPROOT_CONSENSUS_DUST_SATS).toBe(330);
    expect(clampMainnetSettlementFeeRate(0.1)).toBe(MAINNET_MIN_SETTLEMENT_SAT_PER_VB);
    expect(clampMainnetSettlementFeeRate(99_999)).toBe(MAINNET_MAX_SETTLEMENT_SAT_PER_VB);
    expect(clampMainnetSettlementFeeRate(undefined)).toBe(MAINNET_FALLBACK_SETTLEMENT_SAT_PER_VB);

    const chain: MockMainnetChain = {
      tipHeight: 890_200,
      // Rogue explorer reporting 50,000 sat/vB gets clamped to MAINNET_MAX_SETTLEMENT_SAT_PER_VB (500 sat/vB)
      feeEstimates: { "3": 50_000 },
      utxosByAddress: new Map(),
      outspends: new Map(),
      txsById: new Map(),
      broadcastedTxs: [],
    };
    const { groupLinkId, peers } = createThreePeerMainnetHarness(chain);
    peers.buyer.settings.escrowMainnetBeta = true;
    peers.seller.settings.escrowMainnetBeta = true;
    peers.arbitrator.settings.escrowMainnetBeta = true;

    // 1. Small 2,000-sat Mainnet contract: at clamped 500 sat/vB (or 50 sat/vB), miner fee leaves < 546 sats -> dust_amount!
    const tiny = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Dust guard Mainnet contract",
      network: "bitcoin",
      amountSats: 2_000,
      terms: "Tiny dust check",
    });
    await peers.seller.ops.escrowJoin({ id: tiny.escrow.id, linkId: groupLinkId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({
      id: tiny.escrow.id,
      linkId: groupLinkId,
      role: "arbitrator",
    });
    const tinyJoinedView = await waitForJoined(peers.buyer.ops, tiny.escrow.id, groupLinkId);
    const tinyFund = buildMockFundingTx(tinyJoinedView.recomputedAddress!, 2_000, 0x71);
    chain.utxosByAddress.set(tinyJoinedView.recomputedAddress!.toLowerCase(), [
      { txid: tinyFund.txid, vout: 0, sats: 2_000, confirmations: 2 },
    ]);
    await peers.buyer.ops.pollEscrowNow(tiny.escrow.id);

    // Explicit feeRate above 500 sat/vB ceiling fails closed with fee_above_cap
    await expect(
      peers.buyer.ops.escrowRelease({
        id: tiny.escrow.id,
        linkId: groupLinkId,
        feeRate: 501,
        confirmedOwner: true,
      }),
    ).rejects.toMatchObject({ code: "fee_above_cap" });

    // Fee rate of 10 sat/vB (~1,750+ sat fee on 2,000-sat UTXO) leaves < 330/546 Taproot dust -> fails closed with dust_amount!
    await expect(
      peers.buyer.ops.escrowRelease({
        id: tiny.escrow.id,
        linkId: groupLinkId,
        feeRate: 10,
        maxFeePercent: 99,
        confirmedOwner: true,
      }),
    ).rejects.toMatchObject({ code: "dust_amount" });

    // 2. Full Mainnet Dispute -> Arbiter Award to Buyer -> Buyer Co-sign Refund
    chain.feeEstimates = { "3": 6.0 };
    const disputedContract = await peers.buyer.ops.escrowPropose({
      linkId: groupLinkId,
      title: "Mainnet dispute refund test",
      network: "bitcoin",
      amountSats: 150_000,
      terms: "Deliver mobile build",
    });
    await peers.seller.ops.escrowJoin({ id: disputedContract.escrow.id, linkId: groupLinkId, role: "seller" });
    await peers.arbitrator.ops.escrowJoin({
      id: disputedContract.escrow.id,
      linkId: groupLinkId,
      role: "arbitrator",
    });
    const dispJoinedView = await waitForJoined(peers.buyer.ops, disputedContract.escrow.id, groupLinkId);
    await waitForJoined(peers.arbitrator.ops, disputedContract.escrow.id, groupLinkId);
    const dispAddr = dispJoinedView.recomputedAddress!;
    const dispFund = buildMockFundingTx(dispAddr, 150_000, 0x72);
    chain.utxosByAddress.set(dispAddr.toLowerCase(), [
      { txid: dispFund.txid, vout: 0, sats: 150_000, confirmations: 3 },
    ]);
    await peers.buyer.ops.pollEscrowNow(disputedContract.escrow.id);
    await peers.arbitrator.ops.pollEscrowNow(disputedContract.escrow.id);

    await peers.buyer.ops.escrowDispute({
      id: disputedContract.escrow.id,
      linkId: groupLinkId,
      reason: "Seller missed milestone deadline",
    });

    // Arbitrator awards refund to buyer (even if arbitrator later toggled Mainnet Beta off!)
    peers.arbitrator.settings.escrowMainnetBeta = false;
    const ruling = await peers.arbitrator.ops.escrowArbitrate({
      id: disputedContract.escrow.id,
      linkId: groupLinkId,
      award: "buyer",
      confirmedOwner: true,
    });
    expect(ruling.status).toBe("proposed");

    const buyerRefundPreview = await peers.buyer.ops.escrowRefund({
      id: disputedContract.escrow.id,
      linkId: groupLinkId,
    });
    expect(buyerRefundPreview.status).toBe("approval_required");
    const refunded = await peers.buyer.ops.escrowRefund({
      id: disputedContract.escrow.id,
      linkId: groupLinkId,
      proposalId: buyerRefundPreview.preview!.proposalId,
      confirmedOwner: true,
    });
    expect(refunded.status).toBe("completed");
    expect(refunded.escrow.state).toBe("settled");
    expect(refunded.escrow.resolution).toBe("dispute_award");
  });
});
