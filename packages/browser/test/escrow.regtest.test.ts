import "fake-indexeddb/auto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkStatusCard, createIdentity, type EscrowCard } from "@ghostly/core";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { BdkOnchain } from "../src/engine/paymentAdapters/providers/bdk";
import { BitcoinService } from "../src/engine/paymentAdapters/providers/bitcoinService";
import { fakeOnchain } from "../src/engine/paymentAdapters/providers/testing";
import { nodeBdk } from "./helpers/bdkNode";
import { EscrowOps } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import type { GroupView, Settings, StoredMessage } from "../src/shared/types";
import { endpoints } from "../../../e2e/infra/env.mjs";
// covers-gated: payments.escrow.engine

/**
 * WISP 208 escrows (2-of-3 Taproot + CSV) against a real regtest chain: bitcoind and its Esplora (electrs) from
 * e2e/infra (npm run e2e:infra:up), or any other through GHOSTLY_BITCOIND_RPC_URL / _USER / _PASSWORD and
 * GHOSTLY_ESPLORA_URL. Worthless coins; skipped unless GHOSTLY_BITCOIND_REGTEST=1.
 *
 * Three engines (buyer, seller, arbitrator) share a group whose messages are delivered in memory, as in
 * escrowOps.test.ts; everything on chain is real: the deposit goes out through Esplora's POST /tx, bitcoind accepts
 * or refuses each spend (its script-path witness, the CSV sequence, the fee), and every state the engines reach is read
 * back from Esplora. Each spend is checked in bitcoind too: confirmed, paying the address the escrow named.
 */
const enabled = process.env.GHOSTLY_BITCOIND_REGTEST === "1";
const { url: RPC, user: USER, password: PASSWORD } = endpoints.bitcoind;
const ESPLORA = endpoints.esplora;
const run = crypto.randomUUID().slice(0, 8);
const minerWallet = `ghostly-escrow-${run}`;

async function rpc<T = unknown>(method: string, params: unknown[] = [], wallet = ""): Promise<T> {
  const response = await fetch(wallet ? `${RPC}/wallet/${wallet}` : RPC, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Basic ${btoa(`${USER}:${PASSWORD}`)}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "1.0", id: "ghostly", method, params }),
  });
  const reply = (await response.json()) as { result: T; error: { code: number; message: string } | null };
  if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
  return reply.result;
}

const mine = async (blocks = 1) => rpc("generatetoaddress", [blocks, await rpc<string>("getnewaddress", [], minerWallet)]);

/** Resolves once Esplora has indexed bitcoind's tip (other suites may mine on the same chain: at least that height). */
async function esploraSynced(): Promise<void> {
  const target = await rpc<number>("getblockcount");
  await vi.waitFor(async () => {
    const tip = Number(await (await fetch(`${ESPLORA}/blocks/tip/height`)).text());
    if (!(tip >= target)) throw new Error(`Esplora at ${tip}, bitcoind at ${target}`);
  }, { timeout: 60_000, interval: 250 });
}

/** A transaction from the miner's wallet paying `sats` to `address`, signed and not broadcast: the hex a user pastes. */
async function fundingTxHex(address: string, sats: number): Promise<string> {
  const raw = await rpc<string>("createrawtransaction", [[], [{ [address]: (sats / 1e8).toFixed(8) }]]);
  const funded = await rpc<{ hex: string }>("fundrawtransaction", [raw, { fee_rate: 2 }], minerWallet);
  const signed = await rpc<{ hex: string; complete: boolean }>("signrawtransactionwithwallet", [funded.hex], minerWallet);
  expect(signed.complete).toBe(true);
  return signed.hex;
}

interface ChainTx {
  confirmations?: number;
  vin: { txid: string; vout: number; sequence: number; txinwitness?: string[] }[];
  vout: { value: number; scriptPubKey: { address?: string } }[];
}
const chainTx = (txid: string) => rpc<ChainTx>("getrawtransaction", [txid, true]);
const sats = (btc: number) => Math.round(btc * 1e8);

type Role = "buyer" | "seller" | "arbitrator";
const ROLES: readonly Role[] = ["buyer", "seller", "arbitrator"];

/** Three engines in one group, its messages delivered at once to every member, each reading the regtest Esplora. */
function group() {
  const groupId = `grp_regtest_${crypto.randomUUID().slice(0, 8)}`;
  const linkId = `group:${groupId}`;
  const keys = Object.fromEntries(ROLES.map((r) => [r, createIdentity().pubKeyZ32])) as Record<Role, string>;
  const peers = {} as Record<Role, { ops: EscrowOps; messages: Map<string, StoredMessage[]> }>;
  let seq = 0;
  for (const role of ROLES) {
    const messages = new Map<string, StoredMessage[]>();
    const settings = { online: true, nick: role, relays: [], iceServers: [], mints: [], mintsInitialized: false, escrowAutoApproveSats: 10_000_000 } as Settings;
    const view = (): GroupView => ({
      id: groupId, name: "Regtest desk", createdAt: 1_000, profile: "mesh", status: "active", myKey: keys[role],
      isAdmin: role === "buyer", canSend: true, lastMessageAt: 1_000, invited: [], memberLinks: {},
      members: ROLES.map((r) => ({ key: keys[r], role: r === "buyer" ? "admin" : "member", me: r === role, nick: r, online: true, missing: 0 })),
    }) as unknown as GroupView;
    const node = {
      options: {}, settings, networkOn: true,
      links: new Map([[`owner_${role}`, { myPubKeyZ32: keys[role], stored: { id: `owner_${role}`, peerPubKeyZ32: createIdentity().pubKeyZ32, label: "Owner" } }]]),
      bitcoins: { testnet: { sources: { active: undefined } } },
      groups: { view: (id: string) => (id === groupId ? view() : undefined), views: () => [view()] },
      storage: {
        getMessages: async (scope: string) => [...(messages.get(scope) ?? [])],
        getMessage: async (scope: string, id: string) => (messages.get(scope) ?? []).find((m) => m.id === id),
      },
      metaChanged: () => {},
      sendMessage: async () => ({ error: null, messageId: `me_${++seq}` }),
      sendGroupMessage: async (params: { groupId: string; text: string; card?: unknown }) => {
        const messageId = `${keys[role]}:${++seq}`;
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        const ts = Date.now() + seq;
        for (const to of ROLES) {
          const row = { id: messageId, linkId, sender: to === role ? "me" : "peer", member: keys[role], nick: role, text: params.text, timestamp: ts, ...(card ? { card: structuredClone(card) } : {}) } as StoredMessage;
          peers[to].messages.set(linkId, [...(peers[to].messages.get(linkId) ?? []), row]);
        }
        for (const to of [role, ...ROLES.filter((r) => r !== role)]) {
          await peers[to].ops.onStoredMessage(peers[to].messages.get(linkId)!.find((m) => m.id === messageId)!);
        }
        return { error: null, messageId };
      },
      editMessage: async (params: { linkId: string; messageId: string; text: string; card?: unknown }) => {
        const checked = params.card ? checkStatusCard(params.card) : undefined;
        const card = checked && "card" in checked ? checked.card : undefined;
        for (const to of ROLES) {
          const list = peers[to].messages.get(params.linkId) ?? [];
          const i = list.findIndex((m) => m.id === params.messageId);
          if (i < 0) continue;
          list[i] = { ...list[i]!, text: params.text, ...(card ? { card: structuredClone(card) } : {}) };
          if (to !== role && card?.kind === "escrow") await peers[to].ops.onPeerCardObserved(list[i], card);
        }
        return { error: null, messageId: params.messageId };
      },
    };
    const ops = new EscrowOps(node as unknown as GhostlyNode);
    ops.setEsploraClient(new EscrowEsploraClient({ urlsByNetwork: { regtest: [ESPLORA] } }));
    peers[role] = { ops, messages };
  }
  const all = Object.values(peers);
  const stop = () => { for (const p of all) p.ops.stop(); };
  return { linkId, peers, stop };
}

type Group = ReturnType<typeof group>;

/** Proposed by the buyer, joined by the seller and the arbitrator (payouts left to the escrow's own addresses). */
async function joined(g: Group, amountSats: number, extra: { timelockBlocks?: number } = {}) {
  const { escrow } = await g.peers.buyer.ops.escrowPropose({
    linkId: g.linkId, title: `Regtest ${run}`, network: "regtest", amountSats, terms: "Deliver the regtest milestone.", esploraUrl: ESPLORA, ...extra,
  });
  await g.peers.seller.ops.escrowJoin({ linkId: g.linkId, id: escrow.id, role: "seller" });
  await g.peers.arbitrator.ops.escrowJoin({ linkId: g.linkId, id: escrow.id, role: "arbitrator" });
  await vi.waitFor(async () => {
    for (const role of ROLES) expect((await g.peers[role].ops.escrowStatus({ id: escrow.id })).state).toBe("joined");
  });
  const view = await g.peers.buyer.ops.escrowStatus({ id: escrow.id });
  expect(view.recomputedAddress).toMatch(/^bcrt1p[0-9a-z]{58}$/u);
  for (const role of ROLES) expect((await g.peers[role].ops.escrowStatus({ id: escrow.id })).recomputedAddress).toBe(view.recomputedAddress);
  return { id: escrow.id, lockbox: view.recomputedAddress! };
}

/** Every engine reads Esplora until it reaches `state`. */
async function allReach(g: Group, id: string, state: string) {
  await esploraSynced();
  await vi.waitFor(async () => {
    for (const role of ROLES) expect((await g.peers[role].ops.escrowStatus({ id, refresh: true })).state).toBe(state);
  }, { timeout: 30_000, interval: 500 });
}

/** The buyer pastes a deposit from the miner's wallet: broadcast through Esplora, then one block confirms it. */
async function fund(g: Group, id: string, lockbox: string, amountSats: number) {
  const funded = await g.peers.buyer.ops.escrowFund({ id, txHex: await fundingTxHex(lockbox, amountSats) });
  expect(funded.status).toBe("completed");
  expect(funded.escrow.state).toBe("funded_mempool");
  expect(await rpc<{ vsize: number }>("getmempoolentry", [funded.txid])).toHaveProperty("vsize");
  await mine(1);
  await allReach(g, id, "funded_confirmed");
  return funded.txid!;
}

/** A spend bitcoind accepted and confirmed: it spends the deposit and pays its whole value, less a small fee, to one address. */
async function settledOnChain(txid: string, deposit: string, amountSats: number) {
  await mine(1);
  const tx = await chainTx(txid);
  expect(tx.confirmations).toBeGreaterThan(0);
  expect(tx.vin.map((i) => i.txid)).toEqual([deposit]);
  // A script-path spend: two signatures, the leaf script and its control block.
  expect(tx.vin[0]!.txinwitness!.length).toBeGreaterThanOrEqual(3);
  expect(tx.vout).toHaveLength(1);
  const paid = sats(tx.vout[0]!.value);
  expect(paid).toBeLessThan(amountSats);
  expect(amountSats - paid).toBeLessThan(2_000);
  return { tx, address: tx.vout[0]!.scriptPubKey.address!, paid };
}

it("delivers the buyer's edited escrow card to both peers before funding", async () => {
  const g = group();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  try {
    const { id, lockbox } = await joined(g, 85_000);
    await vi.waitFor(() => {
      for (const role of ["seller", "arbitrator"] as const) {
        const card = g.peers[role].messages.get(g.linkId)?.find((m) => m.card?.kind === "escrow")?.card;
        expect(card).toMatchObject({ id, state: "joined", address: lockbox });
      }
    });
  } finally {
    g.stop();
    vi.unstubAllGlobals();
  }
});

if (enabled) {
  describe("WISP 208 escrow on regtest", { timeout: 180_000 }, () => {
    let open: Group | undefined;
    afterEach(() => { open?.stop(); open = undefined; });
    // A miner wallet of this run's own, with a mature coinbase to pay the deposits (describe's timeout is for tests
    // only, not hooks: createwallet and 101 blocks pass Vitest's 10 s hook limit on a loaded runner).
    beforeAll(async () => { await rpc("createwallet", [minerWallet]); await mine(101); }, 60_000);

    it("a release the buyer proposes and the seller co-signs is accepted by bitcoind, and the seller sweeps the payout", async () => {
      const g = (open = group());
      const { id, lockbox } = await joined(g, 85_000);
      const deposit = await fund(g, id, lockbox, 85_000);

      expect((await g.peers.buyer.ops.escrowRelease({ id, deliveryDigest: "bb".repeat(32) })).status).toBe("proposed");
      const released = await g.peers.seller.ops.escrowRelease({ id });
      expect(released.status).toBe("completed");
      const { address, paid } = await settledOnChain(released.txid!, deposit, 85_000);
      await allReach(g, id, "settled");
      const seller = await g.peers.seller.ops.escrowStatus({ id });
      expect(seller.settlementTxid).toBe(released.txid);
      expect(seller.resolution).toBe("release");
      // Paid to the seller's own payout address, the one its join bound.
      expect(seller.roles.seller.payoutAddress).toBe(address);
      const card = g.peers.arbitrator.messages.get(g.linkId)!.map((m) => m.card).find((c) => (c as EscrowCard | undefined)?.kind === "escrow") as EscrowCard;
      expect(card).toMatchObject({ id, state: "settled", settlementTxid: released.txid });

      // That address is a key-path P2TR only the seller's app holds: its sweep is accepted too.
      const to = await rpc<string>("getnewaddress", [], minerWallet);
      const swept = await g.peers.seller.ops.escrowSweepPayout({ id, toAddress: to });
      expect(swept.status).toBe("completed");
      await mine(1);
      const sweep = await chainTx(swept.txid!);
      expect(sweep.confirmations).toBeGreaterThan(0);
      expect(sweep.vin[0]!.txinwitness).toHaveLength(1);
      expect(sweep.vout[0]!.scriptPubKey.address).toBe(to);
      expect(sats(sweep.vout[0]!.value)).toBeGreaterThan(paid - 2_000);
    });

    it("a refund the seller proposes and the buyer co-signs is accepted by bitcoind and pays the buyer", async () => {
      const g = (open = group());
      const { id, lockbox } = await joined(g, 60_000);
      const deposit = await fund(g, id, lockbox, 60_000);

      expect((await g.peers.seller.ops.escrowRefund({ id })).status).toBe("proposed");
      const refunded = await g.peers.buyer.ops.escrowRefund({ id });
      expect(refunded.status).toBe("completed");
      const { address } = await settledOnChain(refunded.txid!, deposit, 60_000);
      await allReach(g, id, "settled");
      const buyer = await g.peers.buyer.ops.escrowStatus({ id });
      expect(buyer.resolution).toBe("refund");
      expect(buyer.roles.buyer.payoutAddress).toBe(address);
    });

    it("a dispute the arbitrator awards to the seller, co-signed by the seller, is accepted by bitcoind", async () => {
      const g = (open = group());
      const { id, lockbox } = await joined(g, 70_000);
      const deposit = await fund(g, id, lockbox, 70_000);

      await g.peers.buyer.ops.escrowDispute({ id, reason: "Milestone incomplete", evidence: [{ fileId: "pf_log", name: "ci.log", size: 512, sha256: "cc".repeat(32) }] });
      await vi.waitFor(async () => expect((await g.peers.arbitrator.ops.escrowStatus({ id })).state).toBe("disputed"));
      expect((await g.peers.arbitrator.ops.escrowArbitrate({ id, award: "seller" })).status).toBe("proposed");
      const awarded = await g.peers.seller.ops.escrowRelease({ id });
      expect(awarded.status).toBe("completed");
      const { address } = await settledOnChain(awarded.txid!, deposit, 70_000);
      await allReach(g, id, "settled");
      expect((await g.peers.arbitrator.ops.escrowStatus({ id })).resolution).toBe("dispute_award");
      expect((await g.peers.seller.ops.escrowStatus({ id })).roles.seller.payoutAddress).toBe(address);
    });

    it("the buyer's CSV recovery is refused before its timelock, and once it has passed bitcoind accepts the timelocked spend", async () => {
      const g = (open = group());
      const { id, lockbox } = await joined(g, 50_000, { timelockBlocks: 10 });
      const deposit = await fund(g, id, lockbox, 50_000);

      // The app itself refuses before the timelock (one confirmation of ten).
      await expect(g.peers.buyer.ops.escrowRefund({ id, useCsvRecovery: true })).rejects.toThrow(/CSV recovery requires >= 10 confirmations/);
      await mine(9);
      await allReach(g, id, "funded_confirmed");
      const recovered = await g.peers.buyer.ops.escrowRefund({ id, useCsvRecovery: true });
      expect(recovered.status).toBe("completed");
      const { tx, address } = await settledOnChain(recovered.txid!, deposit, 50_000);
      // A relative timelock of ten blocks on the input (BIP 68).
      expect(tx.vin[0]!.sequence).toBe(10);
      await allReach(g, id, "settled");
      expect((await g.peers.buyer.ops.escrowStatus({ id })).roles.buyer.payoutAddress).toBe(address);
    });

    it("the buyer's in-app BDK wallet on regtest pays the deposit at the fee its approval showed, refused above that cap", async () => {
      const g = (open = group());
      const { id, lockbox } = await joined(g, 40_000);
      // The real Bitcoin service between the escrow and a BDK wallet (bitcoindevkit, WebAssembly) on this chain.
      const wallet = await BdkOnchain.open({ config: { network: "regtest", esplora: ESPLORA, script: "bip84" }, secrets: { mnemonic: generateMnemonic(wordlist) } }, { signal: new AbortController().signal }, { bdk: nodeBdk });
      const service = new BitcoinService("testnet", () => [{ ...fakeOnchain, id: "bdk", networks: ["regtest"], create: async () => wallet }], () => ({ platform: "web", cashu: {} as never }), vi.fn());
      await service.start();
      await service.sources.set("bdk", { token: "t" });
      (g.peers.buyer.ops.node as unknown as { bitcoins: unknown }).bitcoins = { testnet: service };
      try {
        await rpc("sendtoaddress", [await wallet.receiveAddress(), "0.001"], minerWallet);
        await mine(1);
        await esploraSynced();
        await vi.waitFor(async () => { await wallet.sync(true); expect((await wallet.balance()).confirmed).toBe(100_000); }, { timeout: 20_000, interval: 500 });

        // Asked with no limit for an owner to approve: the deposit and the fee this wallet would pay for it.
        const asked = await g.peers.buyer.ops.escrowFund({ id, autoApproveSats: 0 });
        expect(asked.status).toBe("approval_required");
        const fee = asked.preview!.feeSats;
        expect(asked.preview).toMatchObject({ action: "fund", amountSats: 40_000 });
        expect(fee).toBeGreaterThan(0);
        expect(fee).toBeLessThan(2_000);
        // Confirmed with a cap below that fee: asked again, nothing sent.
        const capped = await g.peers.buyer.ops.escrowFund({ id, autoApproveSats: 0, confirmedOwner: true, maxFeeSats: fee - 1 });
        expect(capped.status).toBe("approval_required");
        for (const txid of await rpc<string[]>("getrawmempool")) {
          expect((await chainTx(txid)).vout.map((o) => o.scriptPubKey.address)).not.toContain(lockbox);
        }
        // Confirmed at that fee: the wallet broadcasts the deposit, which pays the lockbox.
        const paid = await g.peers.buyer.ops.escrowFund({ id, autoApproveSats: 0, confirmedOwner: true, maxFeeSats: fee });
        expect(paid.status).toBe("completed");
        await mine(1);
        const deposit = await chainTx(paid.txid!);
        expect(deposit.confirmations).toBeGreaterThan(0);
        expect(deposit.vout).toContainEqual(expect.objectContaining({ value: 0.0004, scriptPubKey: expect.objectContaining({ address: lockbox }) }));
        await allReach(g, id, "funded_confirmed");
      } finally {
        await service.stop();
      }
    });
  });
} else it.skip("WISP 208 escrow on regtest: set GHOSTLY_BITCOIND_REGTEST=1 with e2e/infra up", () => {});
