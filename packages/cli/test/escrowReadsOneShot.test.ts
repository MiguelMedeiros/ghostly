// covers: payments.escrow.engine, headless.one-shot
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { PLS_MARKET_KIND, createIdentity, formatPlsMarketBlock, randomBytes, signPlsMarketListing } from "@ghostly/core";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { ghostly, home, ok } from "./support/cli";
import { profilePaths } from "../src/profiles";

/**
 * A one-shot `escrow list`, `escrow status` or `escrow market list` leaves the saved chats unstarted (`readsNoHistory`):
 * its start read every 1:1 chat's whole history, and the escrow engine then read each one whole again for its blocks.
 * Unstarted, each chat is still known to the engine (its stored record), so a listing a contact posted in a 1:1 chat
 * is found as before.
 */
const chat = (id: string, label: string, peer: string) => ({ id, profile: "paired-chat/1", createdAt: 1, label, seedB64: createIdentity().seedB64,
  encKeyB64: createIdentity().seedB64, peerPubKeyZ32: peer, participationSeed: createIdentity().seedB64,
  pairedPeerKey: peer, peerTrust: { version: 1 } }) as StoredLink;

describe("one-shot escrow reads", { timeout: 120_000 }, () => {
  const dir = home("escrow-reads");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("finds a contact's listing in a 1:1 chat it leaves unstarted", async () => {
    ok(await ghostly(["--home", dir, "status"]));
    const { openPersistentIndexedDb } = await import("../src/runtime/storage");
    const store = await openPersistentIndexedDb(profilePaths(dir, "default").db);
    const { db } = await import("@ghostly/browser/engine/db");
    const seller = createIdentity().pubKeyZ32;
    await db.putLink(chat("chat-sam", "Sam", seller));
    await db.putLink(chat("chat-quiet", "Quiet", createIdentity().pubKeyZ32));
    const listing = signPlsMarketListing(randomBytes(32), {
      kind: PLS_MARKET_KIND, id: "pls-lamps01", listingType: "offer", title: "Lamps", summary: "Two desk lamps", description: "",
      status: "active", ghostlyPeer: seller, createdAt: Math.floor(Date.now() / 1000) - 60,
    });
    await db.putMessage({ linkId: "chat-sam", id: "peer_listing", sender: "peer", timestamp: 1, via: "datalink", text: `📋 [OFFER] Lamps\n${formatPlsMarketBlock(listing)}` });
    for (let i = 0; i < 20; i++) await db.putMessage({ linkId: "chat-quiet", id: `peer_q${i}`, sender: "peer", timestamp: 10 + i, via: "datalink", text: `text ${i}` });
    await store.close();

    const { listings } = ok(await ghostly(["--home", dir, "escrow", "market", "list"])) as { listings: { id: string; title: string }[] };
    expect(listings.map((l) => [l.id, l.title])).toEqual([["pls-lamps01", "Lamps"]]);
    expect(ok(await ghostly(["--home", dir, "escrow", "list"]))).toEqual({ escrows: [] });
  });
});
