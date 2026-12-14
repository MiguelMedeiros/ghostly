// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { deriveTaprootKeyPathPayout, EscrowOps, type EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";

// Every Taproot address made is one bech32m encode, after one or two curve multiplications (~0.3 ms each).
const encodes = vi.hoisted(() => ({ count: 0 }));
vi.mock("@scure/base", async (importOriginal) => {
  const original = await importOriginal<typeof import("@scure/base")>();
  const encode: typeof original.bech32m.encode = (...args) => { encodes.count++; return original.bech32m.encode(...args); };
  return { ...original, bech32m: { ...original.bech32m, encode } };
});

// Every escrow key (contract, payout, fallback payout) is derived by sha256 of the seed.
const hashes = vi.hoisted(() => ({ count: 0 }));
vi.mock("@noble/hashes/sha2.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("@noble/hashes/sha2.js")>();
  const sha256 = Object.assign((...args: Parameters<typeof original.sha256>) => { hashes.count++; return original.sha256(...args); }, original.sha256);
  return { ...original, sha256 };
});

interface Member { key: string; me?: boolean; nick?: string }

/** A node with one 1:1 chat ("chat") and the given groups; `groups.view` builds its member list again on each call, as the engine's does. */
function stubNode(groups: Map<string, Member[]> = new Map()) {
  const links = new Map<string, unknown>([
    ["chat", { myPubKeyZ32: createIdentity().pubKeyZ32, stored: { id: "chat", peerPubKeyZ32: createIdentity().pubKeyZ32, label: "Bob" } }],
  ]);
  const counts = { views: 0 };
  let seq = 0;
  const node = {
    options: {},
    settings: { online: true, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: false },
    networkOn: false,
    links,
    bitcoins: { testnet: { sources: { active: undefined } } },
    groups: {
      view: (id: string) => {
        counts.views++;
        const members = groups.get(id);
        return members && { id, members: members.map((m) => ({ ...m })) };
      },
      views: () => [],
    },
    storage: { getMessages: async () => [], getMessage: async () => undefined },
    metaChanged: () => {},
    sendMessage: async (params: { linkId: string; text: string; card?: unknown }) => {
      const messageId = `m${++seq}`;
      await ops.onStoredMessage({ id: messageId, wireId: `w${seq}`, linkId: params.linkId, sender: "me", text: params.text, timestamp: Date.now() + seq, ...(params.card ? { card: params.card } : {}) } as never);
      return { error: null, messageId };
    },
    editMessage: async (params: { messageId: string }) => ({ error: null, messageId: params.messageId }),
  };
  const ops = new EscrowOps(node as unknown as GhostlyNode);
  return { ops, counts };
}

function recordsOf(ops: EscrowOps): Map<string, EscrowStoredRecord> {
  return (ops as unknown as { records: Map<string, EscrowStoredRecord> }).records;
}

/** A copy of `base` as escrow `id` in `linkId`, with the roles' peers (and my bound payout) set. */
function copyAs(base: EscrowStoredRecord, id: string, linkId: string, peers: { buyer: string; seller: string; arbitrator: string }, payout?: { role: "buyer" | "seller"; address: string }): EscrowStoredRecord {
  const rec = structuredClone(base);
  rec.id = id;
  rec.linkId = linkId;
  rec.machine.id = id;
  for (const role of ["buyer", "seller", "arbitrator"] as const) {
    rec.machine.roles[role].peer = peers[role];
    delete rec.machine.roles[role].payoutAddress;
  }
  if (payout) rec.machine.roles[payout.role].payoutAddress = payout.address;
  return rec;
}

it("builds each escrow's summary without making its fallback payout address again (each engine state asks for them all)", async () => {
  const { ops } = stubNode();
  for (let i = 0; i < 4; i++) {
    await ops.escrowPropose({ linkId: "chat", title: `Escrow ${i}`, network: "signet", amountSats: 10_000, terms: "Ship it.", payoutAddress: "" });
  }
  const first = ops.summaries();
  expect(first).toHaveLength(4);
  for (const summary of first) {
    expect(summary.myRole).toBe("buyer");
    expect(summary.fallbackPayoutAddress).toBe(await ops.fallbackPayoutAddress("signet", summary.id, "buyer"));
  }

  encodes.count = 0;
  expect(ops.summaries()).toEqual(first);
  expect(encodes.count).toBe(0);
  ops.stop();
});

it("reads each group's roster once per summaries() call and hashes no key once the fallback payout addresses are known", async () => {
  const groups = new Map<string, Member[]>();
  const { ops, counts } = stubNode(groups);
  await ops.escrowPropose({ linkId: "chat", title: "Base", network: "signet", amountSats: 10_000, terms: "Ship it.", payoutAddress: "" });
  const [base] = [...recordsOf(ops).values()];
  // 3 groups of 32 members; 4 escrows in each, where I am the buyer, the seller, the arbitrator or no one.
  for (let g = 0; g < 3; g++) {
    const members: Member[] = Array.from({ length: 32 }, (_, i) => ({ key: `g${g}k${i}`, nick: `Member ${i}`, ...(i === 0 && { me: true }) }));
    groups.set(`g${g}`, members);
    const layouts = [["g0", "k1", "k2"], ["k1", "g0", "k2"], ["k1", "k2", "g0"], ["k1", "k2", "k3"]];
    layouts.forEach(([b, s, a], n) => {
      const key = (k: string) => (k === "g0" ? `g${g}k0` : `g${g}${k}`);
      const rec = copyAs(base!, `esc_g${g}_${n}`, `group:g${g}`, { buyer: key(b!), seller: key(s!), arbitrator: key(a!) });
      recordsOf(ops).set(rec.id, rec);
    });
  }

  counts.views = 0;
  const first = ops.summaries();
  expect(first).toHaveLength(13);
  expect(counts.views).toBe(3);
  expect(first.filter((s) => s.linkId.startsWith("group:")).map((s) => s.myRole ?? "none").sort()).toEqual(
    ["arbitrator", "arbitrator", "arbitrator", "buyer", "buyer", "buyer", "none", "none", "none", "seller", "seller", "seller"],
  );

  counts.views = 0;
  hashes.count = 0;
  expect(ops.summaries()).toEqual(first);
  expect(counts.views).toBe(3);
  expect(hashes.count).toBe(0);
  ops.stop();
});

it("gives the same summaries as each role's keys do, and makes the addresses again from a new seed", async () => {
  const groups = new Map<string, Member[]>([
    ["g", [{ key: "me", me: true }, { key: "ana", nick: "Ana" }, { key: "bruno", nick: " Bruno " }, { key: "carla" }]],
  ]);
  const { ops } = stubNode(groups);
  await ops.escrowPropose({ linkId: "chat", title: "Base", network: "signet", amountSats: 10_000, terms: "Ship it.", payoutAddress: "" });
  const [base] = [...recordsOf(ops).values()];
  const legacyOf = async (id: string, role: "buyer" | "seller") =>
    deriveTaprootKeyPathPayout(await ops.legacyPayoutSecretKey("signet", id, role), "signet", { tweaked: false }).address;
  const external = await ops.fallbackPayoutAddress("signet", "someone-else", "buyer");
  const fixtures = [
    copyAs(base!, "esc_buyer_unbound", "group:g", { buyer: "me", seller: "ana", arbitrator: "bruno" }),
    copyAs(base!, "esc_buyer_v1", "group:g", { buyer: "me", seller: "ana", arbitrator: "bruno" }, { role: "buyer", address: (await ops.fallbackPayoutAddress("signet", "esc_buyer_v1", "buyer")).toUpperCase() }),
    copyAs(base!, "esc_buyer_legacy", "group:g", { buyer: "me", seller: "ana", arbitrator: "bruno" }, { role: "buyer", address: await legacyOf("esc_buyer_legacy", "buyer") }),
    copyAs(base!, "esc_buyer_external", "group:g", { buyer: "me", seller: "ana", arbitrator: "bruno" }, { role: "buyer", address: external }),
    copyAs(base!, "esc_seller_legacy", "group:g", { buyer: "ana", seller: "me", arbitrator: "carla" }, { role: "seller", address: await legacyOf("esc_seller_legacy", "seller") }),
    copyAs(base!, "esc_arbitrator", "group:g", { buyer: "ana", seller: "gone", arbitrator: "me" }),
  ];
  for (const rec of fixtures) recordsOf(ops).set(rec.id, rec);

  const expected = async () => ({
    esc_buyer_unbound: await ops.fallbackPayoutAddress("signet", "esc_buyer_unbound", "buyer"),
    esc_buyer_v1: await ops.fallbackPayoutAddress("signet", "esc_buyer_v1", "buyer"),
    esc_buyer_legacy: await legacyOf("esc_buyer_legacy", "buyer"),
    esc_buyer_external: await ops.fallbackPayoutAddress("signet", "esc_buyer_external", "buyer"),
    esc_seller_legacy: await legacyOf("esc_seller_legacy", "seller"),
    esc_arbitrator: undefined,
  });
  const shown = () => Object.fromEntries(ops.summaries().filter((s) => s.linkId === "group:g").map((s) => [s.id, s.fallbackPayoutAddress]));
  const before = await expected();
  expect(shown()).toEqual(before);

  const byId = new Map(ops.summaries().map((s) => [s.id, s]));
  expect(byId.get("esc_seller_legacy")!.myRole).toBe("seller");
  expect(byId.get("esc_seller_legacy")!.roleSlots!.buyer.label).toBe("Ana");
  expect(byId.get("esc_seller_legacy")!.roleSlots!.seller).toMatchObject({ label: "Me", isMe: true });
  expect(byId.get("esc_seller_legacy")!.roleSlots!.arbitrator.label).toBe(base!.machine.roles.arbitrator.label?.trim() || "carla");
  expect(byId.get("esc_buyer_v1")!.roleSlots!.arbitrator.label).toBe("Bruno");
  expect(byId.get("esc_arbitrator")!.myRole).toBe("arbitrator");
  expect(byId.get("esc_arbitrator")!.roleSlots!.seller.label).toBe(base!.machine.roles.seller.label?.trim() || "gone");

  // Another seed (as after a profile's data is cleared and a new one made): the bound addresses are the old seed's,
  // so each buyer or seller is shown the new seed's own address, none of the old ones.
  (ops as unknown as { masterSeedHex: string }).masterSeedHex = "ab".repeat(32);
  const after = {
    esc_buyer_unbound: await ops.fallbackPayoutAddress("signet", "esc_buyer_unbound", "buyer"),
    esc_buyer_v1: await ops.fallbackPayoutAddress("signet", "esc_buyer_v1", "buyer"),
    esc_buyer_legacy: await ops.fallbackPayoutAddress("signet", "esc_buyer_legacy", "buyer"),
    esc_buyer_external: await ops.fallbackPayoutAddress("signet", "esc_buyer_external", "buyer"),
    esc_seller_legacy: await ops.fallbackPayoutAddress("signet", "esc_seller_legacy", "seller"),
    esc_arbitrator: undefined,
  };
  expect(shown()).toEqual(after);
  for (const address of Object.values(before)) {
    if (address) expect(Object.values(after)).not.toContain(address);
  }

  // The seed dropped (Clear all data, a lock): no address is shown, and none is kept.
  ops.stop();
  expect(shown()).toEqual({ ...Object.fromEntries(Object.keys(after).map((id) => [id, undefined])) });
  expect((ops as unknown as { fallbackPayoutAddresses: Map<string, string> }).fallbackPayoutAddresses.size).toBe(0);
});

it("carries the escrow's own explorer in its summary and view, only once it validates", async () => {
  const { ops } = stubNode();
  await ops.escrowPropose({ linkId: "chat", title: "Own", network: "signet", amountSats: 10_000, terms: "Ship it.", payoutAddress: "", esploraUrl: " https://explorer.example/signet/api/ " });
  await ops.escrowPropose({ linkId: "chat", title: "Default", network: "signet", amountSats: 10_000, terms: "Ship it.", payoutAddress: "" });
  const byTitle = () => new Map(ops.summaries().map((s) => [s.title, s]));
  expect(byTitle().get("Own")!.esploraUrl).toBe("https://explorer.example/signet/api");
  expect("esploraUrl" in byTitle().get("Default")!).toBe(false);
  const views = await ops.escrowList({ linkId: "chat" });
  expect(views.find((v) => v.title === "Own")!.esploraUrl).toBe("https://explorer.example/signet/api");

  // A stored URL that does not validate (credentials, a script, plain http off localhost) is never shown.
  const own = [...recordsOf(ops).values()].find((r) => r.machine.title === "Own")!;
  for (const bad of ["javascript:alert(1)", "https://user:pass@explorer.example/api", "http://explorer.example/api"]) {
    own.esploraUrl = bad;
    expect("esploraUrl" in byTitle().get("Own")!).toBe(false);
  }
  ops.stop();
});
