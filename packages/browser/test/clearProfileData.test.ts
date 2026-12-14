import { HANDOFF_VERIFIER } from "../src/engine/nodeTypes";
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createIdentity, createLink } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { db } from "../src/engine/db";
import {
  ESCROW_MARKET_SEED_KEY,
  ESCROW_MASTER_SEED_KEY,
  PROFILE_SETTINGS_KEYS,
  STORES,
  clearProfileStores,
  setDatabaseName,
  store,
  transact,
  wrap,
} from "../src/shared/idb";
// covers: app.clear-data

/**
 * The peer's part of "Clear all data" (WISP 04): a running node stops and empties its database but for the wallets,
 * and what it still held in memory (its settings, its DID, its chats) is not written back afterwards.
 */
it("a running peer stops, then keeps only the wallets in its database", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_1`);
  const invitation = createLink();
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  await db.putLink({ ...invitation.mine, id: "l1", profile: "paired-chat/1", participationSeed: createIdentity().seedB64, createdAt: 1 });
  const transport = { publish: vi.fn(async () => {}), resolve: vi.fn(async () => null), describe: () => ({ protocol: "in-process", relays: [] }) };
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
  await node.start();
  expect(node.getState().did, "the DID was made").toBeDefined();
  expect(node.getState().links).toHaveLength(1);
  expect(await wrap((await store(STORES.settings, "readonly")).get("profileDid"))).toBeDefined();

  await node.clearProfileData();
  // Whatever the stopped peer still had queued has had its chance to write.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const settings = await store(STORES.settings, "readonly");
  const keys = await wrap(settings.getAllKeys());
  expect(keys.filter((key) => (PROFILE_SETTINGS_KEYS as readonly IDBValidKey[]).includes(key))).toEqual([]);
  // What is left is a wallet's (here the Lightning cards each network keeps).
  expect(keys.filter((key) => key !== "settings" && !String(key).startsWith("lightningCards-"))).toEqual([]);
  expect(await wrap(settings.get("settings"))).toEqual({ mints: ["https://mint.test"], mintsInitialized: true });
  expect(await wrap((await store(STORES.links, "readonly")).count())).toBe(0);
});

it("wipes escrowMasterSeed, escrowMarketSeed, approvals, processedMsgs, and non-spendable escrowRecords when no spendable escrow exists", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_2`);
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put({ ct: "sealed-master" }, ESCROW_MASTER_SEED_KEY);
    s[STORES.settings].put({ ct: "sealed-market" }, ESCROW_MARKET_SEED_KEY);
    s[STORES.settings].put([{ approvalId: "ap_1" }], "escrowApprovals");
    s[STORES.settings].put(["group:g1\nmsg_1"], "escrowProcessedMsgs");
    s[STORES.settings].put({ tb1ptest: "esc_prop0001" }, "escrowUsedAddresses");
    s[STORES.settings].put(
      [
        {
          id: "esc_prop0001",
          linkId: "group:g1",
          cardMessageId: "msg_card_1",
          machine: {
            id: "esc_prop0001",
            state: "proposed",
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "*:seller" },
              arbitrator: { peer: "*:arbitrator" },
            },
          },
        },
        {
          id: "esc_canc0002",
          linkId: "group:g1",
          machine: {
            id: "esc_canc0002",
            state: "cancelled",
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "p2", label: "Bob" },
              arbitrator: { peer: "p3", label: "Carol" },
            },
          },
        },
        {
          id: "esc_swept0003",
          linkId: "group:g1",
          usesFallbackPayout: true,
          payoutSweptTxid: "ab".repeat(32),
          machine: {
            id: "esc_swept0003",
            state: "settled",
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "p2", label: "Bob" },
              arbitrator: { peer: "p3", label: "Carol" },
            },
          },
        },
        {
          id: "esc_extwallet04",
          linkId: "group:g1",
          usesFallbackPayout: false,
          machine: {
            id: "esc_extwallet04",
            state: "settled",
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "p2", label: "Bob" },
              arbitrator: { peer: "p3", label: "Carol" },
            },
          },
        },
        {
          id: "esc_arbsettled05",
          linkId: "group:g1",
          usesFallbackPayout: false,
          machine: {
            id: "esc_arbsettled05",
            state: "settled",
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "p2", label: "Bob" },
              arbitrator: { peer: "me_arb", label: "Me Arb" },
            },
          },
        },
      ],
      "escrowRecords",
    );
  });

  await clearProfileStores();

  const settings = await store(STORES.settings, "readonly");
  const keys = await wrap(settings.getAllKeys());
  expect(keys.filter((key) => key !== "settings" && !String(key).startsWith("lightningCards-"))).toEqual([]);
});

it("retains funded and un-swept settled escrows with scrubbed labels while wiping market/approval/processed metadata", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_3`);
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put({ ct: "sealed-master" }, ESCROW_MASTER_SEED_KEY);
    s[STORES.settings].put({ ct: "sealed-market" }, ESCROW_MARKET_SEED_KEY);
    s[STORES.settings].put([{ approvalId: "ap_2" }], "escrowApprovals");
    s[STORES.settings].put(["group:g1\nmsg_2"], "escrowProcessedMsgs");
    s[STORES.settings].put([{ linkId: "group:g1", messageId: "msg_3", heldAt: 1 }], "escrowHeldMsgs");
    s[STORES.settings].put(
      { tb1pfunded: "esc_fund0001", tb1pcancelled: "esc_canc0002" },
      "escrowUsedAddresses",
    );
    s[STORES.settings].put(
      [
        {
          id: "esc_fund0001",
          linkId: "group:g1",
          cardMessageId: "msg_card_fund",
          machine: {
            id: "esc_fund0001",
            state: "funded_confirmed",
            roles: {
              buyer: { peer: "p1", label: "Alice Secret Nick" },
              seller: { peer: "p2", label: "Bob Secret Nick" },
              arbitrator: { peer: "p3", label: "Carol Secret Nick" },
            },
          },
        },
        {
          id: "esc_unswept03",
          linkId: "group:g1",
          usesFallbackPayout: true,
          machine: {
            id: "esc_unswept03",
            state: "settled",
            roles: {
              buyer: { peer: "p1", label: "Alice Secret Nick" },
              seller: { peer: "p2", label: "Bob Secret Nick" },
              arbitrator: { peer: "p3", label: "Carol Secret Nick" },
            },
          },
        },
        {
          id: "esc_v116legacy06",
          linkId: "group:g1",
          machine: {
            id: "esc_v116legacy06",
            state: "settled",
            roles: {
              buyer: { peer: "p1", label: "Alice Secret Nick" },
              seller: {
                peer: "me",
                label: "Bob Secret Nick",
                payoutAddress: "tb1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq4m8s9r",
              },
              arbitrator: { peer: "p3", label: "Carol Secret Nick" },
            },
          },
        },
        {
          id: "esc_canc0002",
          linkId: "group:g1",
          machine: {
            id: "esc_canc0002",
            state: "cancelled",
            roles: {
              buyer: { peer: "p1", label: "Alice Secret Nick" },
              seller: { peer: "p2", label: "Bob Secret Nick" },
              arbitrator: { peer: "p3", label: "Carol Secret Nick" },
            },
          },
        },
      ],
      "escrowRecords",
    );
  });

  await clearProfileStores();

  const settings = await store(STORES.settings, "readonly");
  expect(await wrap(settings.get(ESCROW_MASTER_SEED_KEY))).toEqual({ ct: "sealed-master" });
  expect(await wrap(settings.get(ESCROW_MARKET_SEED_KEY))).toBeUndefined();
  expect(await wrap(settings.get("escrowApprovals"))).toBeUndefined();
  expect(await wrap(settings.get("escrowProcessedMsgs"))).toBeUndefined();
  expect(await wrap(settings.get("escrowHeldMsgs"))).toBeUndefined();
  expect(await wrap(settings.get("escrowUsedAddresses"))).toEqual({ tb1pfunded: "esc_fund0001" });

  const retained = (await wrap(settings.get("escrowRecords"))) as Array<{
    id: string;
    cardMessageId?: string;
    machine: { roles: Record<string, { peer: string; label?: string }> };
  }>;
  expect(retained.map((r) => r.id)).toEqual([
    "esc_fund0001",
    "esc_unswept03",
    "esc_v116legacy06",
  ]);
  expect(retained[0]!.cardMessageId).toBeUndefined();
  expect(retained[0]!.machine.roles.buyer!.label).toBeUndefined();
  expect(retained[0]!.machine.roles.seller!.label).toBeUndefined();
  expect(retained[0]!.machine.roles.arbitrator!.label).toBeUndefined();
  expect(retained[1]!.machine.roles.seller!.label).toBeUndefined();
  expect(retained[2]!.machine.roles.seller!.label).toBeUndefined();
});

it("keeps the escrow seed for a cancelled escrow whose 2-of-3 address was already live", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_4`);
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  // A joined escrow both clients cancelled: its address exists, coins sent there late still need this device's key.
  const address = "tb1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq4m8s9r";
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put({ ct: "sealed-master" }, ESCROW_MASTER_SEED_KEY);
    s[STORES.settings].put({ [address]: "esc_live0007", tb1pother: "esc_canc0008" }, "escrowUsedAddresses");
    s[STORES.settings].put(
      [
        {
          id: "esc_live0007",
          linkId: "group:g1",
          machine: {
            id: "esc_live0007",
            state: "cancelled",
            recomputedAddress: address,
            roles: {
              buyer: { peer: "p1", label: "Alice" },
              seller: { peer: "p2", label: "Bob" },
              arbitrator: { peer: "p3", label: "Carol" },
            },
          },
        },
        {
          id: "esc_canc0008",
          linkId: "group:g1",
          machine: { id: "esc_canc0008", state: "cancelled", roles: { buyer: { peer: "p1" }, seller: { peer: "*:seller" }, arbitrator: { peer: "*:arbitrator" } } },
        },
      ],
      "escrowRecords",
    );
  });

  await clearProfileStores();

  const settings = await store(STORES.settings, "readonly");
  expect(await wrap(settings.get(ESCROW_MASTER_SEED_KEY))).toEqual({ ct: "sealed-master" });
  expect(await wrap(settings.get("escrowUsedAddresses"))).toEqual({ [address]: "esc_live0007" });
  const retained = (await wrap(settings.get("escrowRecords"))) as Array<{ id: string }>;
  expect(retained.map((r) => r.id)).toEqual(["esc_live0007"]);
});

it("a kept escrow keeps what a spend and its counterparts' frames need, but not its title or any reason written in it", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_5`);
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  const address = "tb1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq4m8s9r";
  const utxo = { txid: "cd".repeat(32), vout: 0, sats: 50_000 };
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put({ ct: "sealed-master" }, ESCROW_MASTER_SEED_KEY);
    s[STORES.settings].put(
      [
        {
          id: "esc_disp0009",
          linkId: "group:g1",
          esploraUrl: "https://esplora.test/api",
          machine: {
            id: "esc_disp0009",
            state: "disputed",
            title: "Rent of the flat on Rua Augusta",
            recomputedAddress: address,
            verifiedUtxos: [utxo],
            roles: {
              buyer: { peer: "p1", label: "Ana", xonly: "11".repeat(32) },
              seller: { peer: "p2", label: "Bruno", xonly: "22".repeat(32) },
              arbitrator: { peer: "p3", label: "Carla", xonly: "33".repeat(32) },
            },
            dispute: {
              t: "escrow", v: 1, op: "escrow.dispute", id: "esc_disp0009", ts: 5, openedBy: "buyer",
              reason: "She never handed the keys over",
              evidence: [{ fileId: "f1", name: "keys-photo-ana.jpg", size: 10, sha256: "ee".repeat(32) }],
            },
          },
        },
        {
          id: "esc_live0010",
          linkId: "group:g1",
          machine: {
            id: "esc_live0010",
            state: "cancelled",
            title: "Bike for Dora",
            recomputedAddress: address,
            cancelReason: "Dora moved to Lisbon",
            cancelApprovals: { buyer: { ts: 3, reason: "Dora moved to Lisbon" }, seller: { ts: 4 } },
            roles: { buyer: { peer: "p1" }, seller: { peer: "p4" }, arbitrator: { peer: "p3" } },
          },
        },
      ],
      "escrowRecords",
    );
  });

  await clearProfileStores();

  const retained = (await wrap((await store(STORES.settings, "readonly")).get("escrowRecords"))) as Array<{
    id: string;
    linkId?: string;
    esploraUrl?: string;
    machine: {
      title: string;
      recomputedAddress?: string;
      roles: { seller: unknown };
      verifiedUtxos: unknown[];
      dispute?: unknown;
      cancelApprovals?: unknown;
    };
  }>;
  expect(retained.map((r) => r.id)).toEqual(["esc_disp0009", "esc_live0010"]);
  const text = JSON.stringify(retained);
  for (const words of ["Rua Augusta", "Bike for Dora", "keys over", "keys-photo", "Lisbon", "Ana", "Bruno", "Carla"]) {
    expect(text, words).not.toContain(words);
  }
  const [disputed, cancelled] = retained;
  // What a spend reads, and what the counterparts' frames are checked against, stays.
  expect(disputed!.machine.roles.seller).toEqual({ peer: "p2", xonly: "22".repeat(32) });
  expect(disputed!.machine.verifiedUtxos).toEqual([utxo]);
  expect(disputed!.machine.recomputedAddress).toBe(address);
  expect(disputed!.machine.dispute).toMatchObject({ openedBy: "buyer", ts: 5, evidence: [{ fileId: "f1", sha256: "ee".repeat(32) }] });
  expect(disputed!).toMatchObject({ linkId: "group:g1", esploraUrl: "https://esplora.test/api" });
  expect(cancelled!.machine.cancelApprovals).toEqual({ buyer: { ts: 3 }, seller: { ts: 4 } });
  expect(cancelled!.machine.title).toBe("");
});

it("drops the paid invoices it still had to tell a chat about, the groups it stopped managing, a replay it owed and the lock password's handoff verifier", async () => {
  setDatabaseName(`ghostly_clear_${Date.now()}_6`);
  await db.putSettings({ online: true, nick: "Alice", relays: [], iceServers: [], mints: ["https://mint.test"], mintsInitialized: true });
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put([{ linkId: "l1", invoice: "lnbc10n1test", expiresAt: Date.now() + 60_000 }], "invoicePaidClaims");
    s[STORES.settings].put({ at: 1, groups: ["g1"] }, "groupAdminOff");
    s[STORES.settings].put(true, "escrowReplayOwed");
    s[STORES.settings].put({ v: 1, record: "opaque-registration" }, HANDOFF_VERIFIER);
    s[STORES.settings].put({ ct: "a wallet's" }, "walletRecord");
  });

  await clearProfileStores();

  const settings = await store(STORES.settings, "readonly");
  expect(await wrap(settings.get("invoicePaidClaims"))).toBeUndefined();
  expect(await wrap(settings.get("groupAdminOff"))).toBeUndefined();
  expect(await wrap(settings.get("escrowReplayOwed"))).toBeUndefined();
  expect(await wrap(settings.get(HANDOFF_VERIFIER))).toBeUndefined();
  expect(await wrap(settings.get("walletRecord")), "a wallet's record stays").toEqual({ ct: "a wallet's" });
});
