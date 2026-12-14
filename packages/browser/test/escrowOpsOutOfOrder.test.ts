// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { bytesToHex as toHex, hexToBytes as fromHex } from "@noble/curves/utils.js";
import { describe, expect, it, vi } from "vitest";
import {
  checkStatusCard,
  createIdentity,
  decodeTx,
  encodeTx,
  signEscrowCancel,
  txHash,
  type EscrowUtxo,
} from "@ghostly/core";
import { EscrowEsploraClient, type EsploraOutspend } from "../src/engine/escrowEsplora";
import { EscrowOps, formatPlsEscrowBlock } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { isHiddenPlsEscrowProtocolMessage, isPurePlsEscrowEnvelope } from "../src/shared/plsEscrowFilter";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";

interface MockChain {
  tipHeight: number;
  utxosByAddress: Map<string, EscrowUtxo[]>;
  outspends: Map<string, EsploraOutspend>;
}

function createEsplora(chain: MockChain): EscrowEsploraClient {
  return new EscrowEsploraClient({
    urlsByNetwork: {
      mutinynet: ["https://esplora.test/api"],
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/blocks/tip/height")) {
        return new Response(String(chain.tipHeight), { status: 200 });
      }
      const utxoMatch = /\/address\/([^/]+)\/utxo$/u.exec(url);
      if (utxoMatch) {
        const addr = decodeURIComponent(utxoMatch[1]).toLowerCase();
        const list = chain.utxosByAddress.get(addr) ?? [];
        return new Response(
          JSON.stringify(
            list.map((u) => ({
              txid: u.txid,
              vout: u.vout,
              value: u.sats,
              status:
                u.confirmations > 0
                  ? { confirmed: true, block_height: chain.tipHeight - u.confirmations + 1 }
                  : { confirmed: false },
            })),
          ),
          { status: 200 },
        );
      }
      const outspendMatch = /\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/iu.exec(url);
      if (outspendMatch) {
        const os = chain.outspends.get(`${outspendMatch[1].toLowerCase()}:${outspendMatch[2]}`) ?? {
          spent: false,
          confirmations: 0,
        };
        return new Response(
          JSON.stringify(
            os.spent
              ? {
                  spent: true,
                  txid: os.txid,
                  vin: 0,
                  status:
                    os.confirmations > 0
                      ? { confirmed: true, block_height: chain.tipHeight - os.confirmations + 1 }
                      : { confirmed: false },
                }
              : { spent: false },
          ),
          { status: 200 },
        );
      }
      const txLookupMatch = /\/tx\/([0-9a-f]{64})$/iu.exec(url);
      if (txLookupMatch && (!init?.method || init.method === "GET")) {
        const found = fixturePrevTxs.get(txLookupMatch[1].toLowerCase());
        if (!found) return new Response("Not found", { status: 404 });
        return new Response(JSON.stringify(found), { status: 200 });
      }
      if (url.endsWith("/tx") && init?.method === "POST") {
        const hex = String(init.body ?? "").trim().toLowerCase();
        const decoded = decodeTx(fromHex(hex));
        const txid = toHex(Uint8Array.from(txHash(decoded)).reverse());
        return new Response(txid, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
}

const fixturePrevTxs = new Map<string, { vin: never[]; vout: { value: number }[] }>();

function buildFundingTxHex(scriptPubKeyHex: string, sats: number): { txHex: string; txid: string } {
  const prev = new Uint8Array(32).fill(0x33);
  fixturePrevTxs.set(toHex(prev), { vin: [], vout: [{ value: sats + 200 }] });
  const tx = {
    version: 2,
    inputs: [
      {
        txid: prev,
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [new Uint8Array(64).fill(0x22)],
      },
    ],
    outputs: [{ value: BigInt(sats), script: fromHex(scriptPubKeyHex) }],
    lockTime: 0,
  };
  return {
    txHex: toHex(encodeTx(tx)),
    txid: toHex(Uint8Array.from(txHash(tx)).reverse()),
  };
}

type RoleName = "buyer" | "seller" | "arbitrator" | "observer" | "attacker";
const ALL_ROLES: readonly RoleName[] = ["buyer", "seller", "arbitrator", "observer", "attacker"];

function createMeshHarness(chain: MockChain) {
  const groupId = "grp_mesh_ooo";
  const groupLinkId = `group:${groupId}`;
  const keys: Record<RoleName, string> = {
    buyer: createIdentity().pubKeyZ32,
    seller: createIdentity().pubKeyZ32,
    arbitrator: createIdentity().pubKeyZ32,
    observer: createIdentity().pubKeyZ32,
    attacker: createIdentity().pubKeyZ32,
  };

  let msgSeq = 0;
  /** Pairwise hold rules `(from -> to)` returning `true` when delivery should be queued instead of immediate. */
  let shouldHold: (from: RoleName, to: RoleName, row: StoredMessage) => boolean = () => false;
  const heldQueue: { from: RoleName; to: RoleName; row: StoredMessage }[] = [];

  const peers: Record<
    RoleName,
    {
      key: string;
      ops: EscrowOps;
      messages: Map<string, StoredMessage[]>;
      deliverRow: (row: StoredMessage) => Promise<StoredMessage>;
    }
  > = {} as never;

  for (const role of ALL_ROLES) {
    const myKey = keys[role];
    const messages = new Map<string, StoredMessage[]>();
    const settings: Settings = {
      online: true,
      nick: role[0].toUpperCase() + role.slice(1),
      relays: [],
      iceServers: [],
      mints: [],
      mintsInitialized: false,
      escrowAutoApproveSats: 1_000_000,
    };

    const groupView = (): GroupView =>
      ({
        id: groupId,
        name: "Discord PLS Live Room",
        createdAt: 1_000,
        profile: "mesh",
        status: "active",
        myKey,
        isAdmin: role === "buyer",
        canSend: true,
        lastMessageAt: 1_000,
        invited: [],
        memberLinks: {},
        members: ALL_ROLES.map((r) => ({
          key: keys[r],
          role: r === "buyer" ? "admin" : "member",
          me: r === role,
          nick: r[0].toUpperCase() + r.slice(1),
          online: true,
          missing: 0,
        })),
      }) as unknown as GroupView;

    const deliverRow = async (incoming: StoredMessage): Promise<StoredMessage> => {
      let row = structuredClone(incoming);
      // Mirror real ChatOps.storeNewMessage (`chatOps.ts:2978-2985`): stamp before storing, then notify onStoredMessage.
      if (isPurePlsEscrowEnvelope(row)) {
        const accepted = await peers[role].ops.ingestIncomingProtocolBeforeStore(row);
        if (accepted !== undefined) {
          row = { ...row, escrowProtocol: accepted };
        }
      }
      const list = messages.get(row.linkId) ?? [];
      list.push(row);
      messages.set(row.linkId, list);
      await peers[role].ops.onStoredMessage(row);
      return messages.get(row.linkId)!.find((m) => m.id === row.id)!;
    };

    const fakeNode = {
      options: {},
      settings,
      networkOn: true,
      links: new Map(),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: {
        view: (id: string) => (id === groupId ? groupView() : undefined),
        views: () => [groupView()],
        unmark: async () => {},
      },
      groupChanged: () => {},
      messagesChanged: async () => {},
      storage: {
        getMessages: async (scope: string) => [...(messages.get(scope) ?? [])],
        getMessage: async (scope: string, id: string) => (messages.get(scope) ?? []).find((m) => m.id === id),
        patchMessage: async (
          scope: string,
          id: string,
          patcher: (cur: StoredMessage) => Partial<StoredMessage> | null,
        ) => {
          const list = messages.get(scope);
          if (!list) return undefined;
          const idx = list.findIndex((m) => m.id === id);
          if (idx < 0) return undefined;
          const patch = patcher(list[idx]!);
          if (!patch) return list[idx];
          list[idx] = { ...list[idx]!, ...patch };
          return list[idx];
        },
      },
      metaChanged: () => {},
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const scope = `group:${params.groupId}`;
        const messageId = `${myKey}:${++msgSeq}`;
        const ts = Date.now() + msgSeq;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;

        const authorRow: StoredMessage = {
          id: messageId,
          linkId: scope,
          sender: "me",
          member: myKey,
          nick: settings.nick,
          text: params.text,
          timestamp: ts,
          ...(card ? { card: structuredClone(card) } : {}),
        } as StoredMessage;
        await deliverRow(authorRow);

        for (const targetRole of ALL_ROLES) {
          if (targetRole === role) continue;
          const peerRow: StoredMessage = {
            id: messageId,
            linkId: scope,
            sender: "peer",
            member: myKey,
            nick: settings.nick,
            text: params.text,
            timestamp: ts,
            ...(card ? { card: structuredClone(card) } : {}),
          } as StoredMessage;
          if (shouldHold(role, targetRole, peerRow)) {
            heldQueue.push({ from: role, to: targetRole, row: peerRow });
          } else {
            await peers[targetRole].deliverRow(peerRow);
          }
        }
        return { error: null, messageId };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        for (const targetRole of ALL_ROLES) {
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
        return { error: null, messageId: params.messageId };
      },
    };

    const ops = new EscrowOps(fakeNode as unknown as GhostlyNode);
    ops.setEsploraClient(createEsplora(chain));
    peers[role] = { key: myKey, ops, messages, deliverRow };
  }

  return {
    groupLinkId,
    peers,
    heldQueue,
    setHoldRule: (fn: (from: RoleName, to: RoleName, row: StoredMessage) => boolean) => {
      shouldHold = fn;
    },
    stopAll: () => {
      for (const p of Object.values(peers)) p.ops.stop();
    },
  };
}

describe("EscrowOps out-of-order P2P and offline store-and-forward convergence", () => {
  it("converges all 3 peers to joined when Seller's auto-signed contractSig arrives at Buyer ahead of Arbitrator's join", async () => {
    const chain: MockChain = { tipHeight: 900_000, utxosByAddress: new Map(), outspends: new Map() };
    const { groupLinkId, peers, heldQueue, setHoldRule, stopAll } = createMeshHarness(chain);
    try {
      const proposed = await peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Discord Live Mutinynet Demo",
        network: "mutinynet",
        amountSats: 50_000,
        terms: "Test 3-peer mesh contract signature race.",
      });
      const escrowId = proposed.escrow.id;

      // Seller joins first (2/3 keys bound, no contractSig yet).
      await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });

      // Hold Arbitrator -> Buyer temporarily while Arbitrator -> Seller stays fast (direct WebRTC).
      setHoldRule((from, to) => from === "arbitrator" && to === "buyer");

      // Arbitrator joins (3/3 keys + Arbitrator contractSig). Seller receives it at once and auto-broadcasts
      // Seller's 2nd escrow.join (with contractSig + recomputedAddress) to Buyer BEFORE Arbitrator's join arrives!
      await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });

      await vi.waitFor(async () => {
        const buyerRows = peers.buyer.messages.get(groupLinkId) ?? [];
        expect(buyerRows.some((m) => m.member === peers.seller.key && m.text.includes('"contractSig"'))).toBe(true);
      });
      expect(heldQueue.length).toBeGreaterThan(0);

      // Now deliver Arbitrator's delayed join to Buyer.
      setHoldRule(() => false);
      while (heldQueue.length > 0) {
        const item = heldQueue.shift()!;
        await peers[item.to].deliverRow(item.row);
      }

      // All 3 participants MUST converge to `joined` with 0 rejected frames and all pure protocol rows hidden!
      await vi.waitFor(async () => {
        const b = await peers.buyer.ops.escrowStatus({ id: escrowId });
        const s = await peers.seller.ops.escrowStatus({ id: escrowId });
        const a = await peers.arbitrator.ops.escrowStatus({ id: escrowId });
        expect(b.state).toBe("joined");
        expect(s.state).toBe("joined");
        expect(a.state).toBe("joined");
        expect(b.recomputedAddress).toBe(s.recomputedAddress);
        expect(b.rejectedFrames).toBe(0);
      });

      for (const row of peers.buyer.messages.get(groupLinkId) ?? []) {
        if (row.text.includes("```pls-escrow")) {
          expect(row.escrowProtocol).toBe(true);
          expect(isHiddenPlsEscrowProtocolMessage(row)).toBe(true);
        }
      }
    } finally {
      stopAll();
    }
  });

  it("replays offline store-and-forward frames arriving in reverse sender order (before escrow.propose) up to settling", async () => {
    const chain: MockChain = { tipHeight: 900_100, utxosByAddress: new Map(), outspends: new Map() };
    const { groupLinkId, peers, heldQueue, setHoldRule, stopAll } = createMeshHarness(chain);
    try {
      // `observer` is offline during proposal, join, funding, dispute, and arbitrator ruling.
      setHoldRule((_from, to) => to === "observer");

      const proposed = await peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Offline Catch-Up Contract",
        network: "mutinynet",
        amountSats: 60_000,
        terms: "Deliver package before Thursday meeting.",
      });
      const escrowId = proposed.escrow.id;

      await peers.seller.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "seller" });
      await peers.arbitrator.ops.escrowJoin({ linkId: groupLinkId, id: escrowId, role: "arbitrator" });

      await vi.waitFor(async () => {
        expect((await peers.buyer.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
        expect((await peers.arbitrator.ops.escrowStatus({ id: escrowId })).state).toBe("joined");
      });

      const lockbox = (await peers.buyer.ops.escrowStatus({ id: escrowId })).recomputedAddress!;
      const derived = peers.buyer.ops["buildDerivedTree"](peers.buyer.ops["records"].get(escrowId)!.machine)!;
      const { txHex, txid: fundTxid } = buildFundingTxHex(derived.scriptPubKeyHex, 60_000);
      chain.utxosByAddress.set(lockbox.toLowerCase(), [
        { txid: fundTxid, vout: 0, sats: 60_000, confirmations: 2 },
      ]);
      await peers.buyer.ops.escrowFund({ id: escrowId, txHex });
      await peers.buyer.ops.pollEscrowNow(escrowId);
      await peers.arbitrator.ops.pollEscrowNow(escrowId);

      await peers.buyer.ops.escrowDispute({
        id: escrowId,
        reason: "Seller missed milestone deadline",
      });
      const ruled = await peers.arbitrator.ops.escrowArbitrate({
        id: escrowId,
        award: "buyer",
      });
      expect(ruled.status).toBe("proposed");

      // Offline `observer` reconnects and receives per-sender relay buckets in reverse order:
      // 1) Arbitrator's join + dispute_award cosign, 2) Seller's joins, 3) Buyer's frames in reverse (propose LAST).
      setHoldRule(() => false);
      const forObserver = heldQueue.splice(0, heldQueue.length);
      const arbMsgs = forObserver.filter((x) => x.from === "arbitrator");
      const sellerMsgs = forObserver.filter((x) => x.from === "seller");
      const buyerMsgs = forObserver.filter((x) => x.from === "buyer").reverse();

      for (const item of [...arbMsgs, ...sellerMsgs]) {
        const stored = await peers.observer.deliverRow(item.row);
        // Before `escrow.propose` arrives, deferred frames must NOT be prematurely hidden (`escrowProtocol !== true`).
        if (stored.text.includes("```pls-escrow")) {
          expect(stored.escrowProtocol).toBeUndefined();
        }
      }

      for (const item of buyerMsgs) {
        await peers.observer.deliverRow(item.row);
      }

      await vi.waitFor(async () => {
        const obs = await peers.observer.ops.escrowStatus({ id: escrowId });
        expect(obs.state).toBe("settling");
        expect(obs.activeProposal?.intent).toBe("dispute_award");
        expect(obs.recomputedAddress).toBe(lockbox);
        expect(obs.rejectedFrames).toBe(0);
      });

      for (const row of peers.observer.messages.get(groupLinkId) ?? []) {
        if (row.text.includes("```pls-escrow")) {
          expect(row.escrowProtocol).toBe(true);
          expect(isHiddenPlsEscrowProtocolMessage(row)).toBe(true);
        }
      }
    } finally {
      stopAll();
    }
  });

  it("keeps forged out-of-order frames visible (escrowProtocol: false) and counts rejectedFrames once propose arrives", async () => {
    const chain: MockChain = { tipHeight: 900_200, utxosByAddress: new Map(), outspends: new Map() };
    const { groupLinkId, peers, heldQueue, setHoldRule, stopAll } = createMeshHarness(chain);
    try {
      setHoldRule((from, to) => from === "buyer" && to === "observer");

      const proposed = await peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Forged Early Cancel Check",
        network: "mutinynet",
        amountSats: 25_000,
        terms: "Reject forged early cancel after propose arrives.",
      });
      const escrowId = proposed.escrow.id;

      // Attacker (not a party) sends a signed `escrow.cancel` claiming to be buyer BEFORE `observer` gets `propose`.
      const attackerSk = new Uint8Array(32).fill(0x77);
      const forgedCancel = signEscrowCancel(attackerSk, {
        contractId: escrowId,
        ts: Date.now() + 1_000,
        by: "buyer",
        reason: "forged",
      });
      const forgedRow: StoredMessage = {
        id: "forged_early_1",
        linkId: groupLinkId,
        sender: "peer",
        member: peers.attacker.key,
        nick: "Attacker",
        text: formatPlsEscrowBlock(forgedCancel, `🚫 Cancelled Taproot escrow ${escrowId}`),
        timestamp: Date.now() + 1_000,
      } as StoredMessage;

      const beforePropose = await peers.observer.deliverRow(forgedRow);
      expect(isHiddenPlsEscrowProtocolMessage(beforePropose)).toBe(false);

      // Now deliver Buyer's propose to `observer`.
      setHoldRule(() => false);
      while (heldQueue.length > 0) {
        const item = heldQueue.shift()!;
        await peers[item.to].deliverRow(item.row);
      }

      const obs = await peers.observer.ops.escrowStatus({ id: escrowId });
      expect(obs.state).toBe("proposed");
      expect(obs.rejectedFrames).toBe(1);

      const storedForged = peers.observer.messages.get(groupLinkId)!.find((m) => m.id === "forged_early_1")!;
      expect(storedForged.escrowProtocol).toBe(false);
      expect(isHiddenPlsEscrowProtocolMessage(storedForged)).toBe(false);
    } finally {
      stopAll();
    }
  });

  it("keeps at most 20 new proposals a minute and 50 still proposed from one member of a chat; others' proposals still land", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const chain: MockChain = { tipHeight: 900_300, utxosByAddress: new Map(), outspends: new Map() };
    const { groupLinkId, peers, stopAll } = createMeshHarness(chain);
    const fromAttacker = async () =>
      (await peers.observer.ops.escrowList({ linkId: groupLinkId })).filter((e) => e.roles.buyer.peer === peers.attacker.key).length;
    try {
      for (let minute = 0; minute < 3; minute++) {
        for (let i = 0; i < 25; i++) {
          await peers.attacker.ops.escrowPropose({
            linkId: groupLinkId,
            title: `Flood ${minute}-${i}`,
            network: "mutinynet",
            amountSats: 10_000,
            terms: "Never joined.",
          });
        }
        expect(await fromAttacker()).toBe(Math.min(50, 20 * (minute + 1)));
        vi.setSystemTime(Date.now() + 61_000);
      }
      await peers.attacker.ops.escrowPropose({ linkId: groupLinkId, title: "Past the cap", network: "mutinynet", amountSats: 10_000, terms: "Never joined." });
      expect(await fromAttacker()).toBe(50);
      // The proposer's own device keeps all of them.
      expect((await peers.attacker.ops.escrowList({ linkId: groupLinkId })).length).toBe(76);

      const proposed = await peers.buyer.ops.escrowPropose({
        linkId: groupLinkId,
        title: "Real contract",
        network: "mutinynet",
        amountSats: 25_000,
        terms: "Another member's proposal is kept.",
      });
      expect((await peers.observer.ops.escrowStatus({ id: proposed.escrow.id })).state).toBe("proposed");
    } finally {
      stopAll();
      vi.useRealTimers();
    }
  }, 120_000);

  it("counts a member's cancelled never-joined proposals toward the 50: proposing and cancelling 20 a minute stops at 50", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const chain: MockChain = { tipHeight: 900_400, utxosByAddress: new Map(), outspends: new Map() };
    const { groupLinkId, peers, stopAll } = createMeshHarness(chain);
    const fromAttacker = async () =>
      (await peers.observer.ops.escrowList({ linkId: groupLinkId })).filter((e) => e.roles.buyer.peer === peers.attacker.key).length;
    try {
      for (let minute = 0; minute < 5; minute++) {
        for (let i = 0; i < 20; i++) {
          const proposed = await peers.attacker.ops.escrowPropose({
            linkId: groupLinkId,
            title: `Churn ${minute}-${i}`,
            network: "mutinynet",
            amountSats: 10_000,
            terms: "Cancelled at once.",
          });
          await peers.attacker.ops.escrowCancel({ id: proposed.escrow.id, linkId: groupLinkId });
        }
        expect(await fromAttacker()).toBe(Math.min(50, 20 * (minute + 1)));
        vi.setSystemTime(Date.now() + 61_000);
      }
      const kept = (await peers.observer.ops.escrowList({ linkId: groupLinkId })).filter((e) => e.roles.buyer.peer === peers.attacker.key);
      expect(kept.every((e) => e.state === "cancelled")).toBe(true);
    } finally {
      stopAll();
      vi.useRealTimers();
    }
  }, 120_000);
});
