// covers: payments.escrow.engine, headless.one-shot
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PLS_MARKET_KIND, createIdentity, formatPlsMarketBlock, randomBytes, signPlsMarketListing } from "@ghostly/core";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { error, ghostly, home, localRelay, ok } from "./support/cli";
import { startOnceFound, type ApiContext } from "../src/api";
import { looksUpFirst } from "../src/main";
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

  /**
   * `escrow release|refund|cancel|dispute|fund|arbitrate|sweep` given an id it does not hold looks it up first
   * (main.ts `LOOKED_UP_FIRST`): it started every saved chat and group, then said not_found (with 500 chats, 1.5 s and
   * 31 relay requests). The chats seeded above stay unstarted: no relay is asked about anything.
   */
  it("refuses an escrow action on an unknown id with no chat started", async () => {
    const relay = await localRelay();
    const requests: string[] = [];
    relay.server.on("request", (request: { method?: string; url?: string }) => requests.push(`${request.method} ${request.url}`));
    try {
      const env = { GHOSTLY_PKARR_RELAYS: relay.url };
      const calls = [
        ["escrow", "release", "nopeNOPEnope"], ["escrow", "refund", "nopeNOPEnope"], ["escrow", "cancel", "nopeNOPEnope"],
        ["escrow", "dispute", "nopeNOPEnope", "--reason", "late"], ["escrow", "fund", "nopeNOPEnope"],
        ["escrow", "arbitrate", "nopeNOPEnope", "--award", "buyer"], ["escrow", "sweep", "nopeNOPEnope", "tb1qnowhere"],
      ];
      for (const args of calls) {
        expect(error(await ghostly(["--home", dir, ...args], { env }), "not_found", 3).message, args.join(" ")).toContain("nopeNOPEnope");
      }
      expect(requests).toEqual([]);
    } finally {
      relay.server.closeAllConnections();
      relay.server.close();
    }
  });

  it("starts the saved chats and groups once the escrow is found, as before", async () => {
    const escrowStatus = vi.fn(async ({ id }: { id: string }) => {
      if (id !== "pls-found01") throw new Error(`Escrow ${id} not found`);
      return { id };
    });
    const startDeferredChats = vi.fn(async () => {});
    const ctx = { runtime: { server: { node: { escrowStatus, startDeferredChats } } } } as unknown as ApiContext;
    for (const method of ["escrow.fund", "escrow.release", "escrow.refund", "escrow.dispute", "escrow.arbitrate", "escrow.cancel", "escrow.sweep"]) {
      expect(looksUpFirst(method), method).toBe(true);
      await expect(startOnceFound(ctx, method, { escrow: "nope" }), method).rejects.toMatchObject({ code: "not_found" });
    }
    // A key the method does not take is refused first, as its handler refuses it.
    await expect(startOnceFound(ctx, "escrow.cancel", { escrow: "pls-found01", feeRate: 2 })).rejects.toMatchObject({ code: "bad_request" });
    await expect(startOnceFound(ctx, "escrow.dispute", { escrow: "pls-found01", reason: "x", splits: ["buyer:1"] })).rejects.toMatchObject({ code: "bad_request" });
    expect(startDeferredChats).not.toHaveBeenCalled();
    await startOnceFound(ctx, "escrow.release", { escrow: "pls-found01" });
    expect(startDeferredChats).toHaveBeenCalledTimes(1);
  });
});
