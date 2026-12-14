// covers: payments.escrow.engine, headless.one-shot
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { createIdentity } from "@ghostly/core";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { error, ghostly, home, localRelay, ok } from "./support/cli";
import { profilePaths } from "../src/profiles";

const chat = (id: string, label: string, peer: string) => ({ id, profile: "paired-chat/1", createdAt: 1, label, seedB64: createIdentity().seedB64,
  encKeyB64: createIdentity().seedB64, peerPubKeyZ32: peer, participationSeed: createIdentity().seedB64,
  pairedPeerKey: peer, peerTrust: { version: 1 } }) as StoredLink;

/**
 * A one-shot escrow action given `--chat` (`escrow cancel <escrow> --chat Sam`) starts that chat only (`oneChatOnly`).
 * Once the actions looked their escrow up before any chat started (main.ts `LOOKED_UP_FIRST`), a found one started every
 * saved chat: with nine saved, 22 relay keys instead of 4.
 */
describe("a one-shot escrow action given --chat", { timeout: 120_000 }, () => {
  const dir = home("escrow-action-one-chat");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("starts the chat it names only, its escrow found or not", async () => {
    ok(await ghostly(["--home", dir, "status"]));
    const { openPersistentIndexedDb } = await import("../src/runtime/storage");
    const store = await openPersistentIndexedDb(profilePaths(dir, "default").db);
    const { db } = await import("@ghostly/browser/engine/db");
    const { STORES, store: idbStore, wrap } = await import("@ghostly/browser/shared/idb");
    const sam = createIdentity().pubKeyZ32;
    await db.putLink(chat("chat-sam", "Sam", sam));
    for (let i = 0; i < 8; i++) await db.putLink(chat(`chat-quiet${i}`, `Quiet ${i}`, createIdentity().pubKeyZ32));
    // An escrow with Sam that was cancelled: found, and refused by the escrow engine whoever asks.
    const role = (peer: string) => ({ peer });
    const record = {
      id: "esc_cancelled01", linkId: "chat-sam", cardOwnerIsMe: false, addressMismatch: false, explorerUrls: [], rejectedFrames: 0, pollFailures: 0,
      machine: {
        id: "esc_cancelled01", state: "cancelled", title: "Lamps", network: "signet", collateralType: "btc", amountSats: 1000, sellerBondSats: 0,
        totalCollateralSats: 1000, minConfirmations: 1, timelockBlocks: 144, termsHash: "00".repeat(32), quorum: 1,
        roles: { buyer: role(createIdentity().pubKeyZ32), seller: role(sam), arbitrator: role(createIdentity().pubKeyZ32) },
        verifiedUtxos: [], confirmations: 0, updatedAt: 1,
      },
    };
    await wrap((await idbStore(STORES.settings, "readwrite")).put([record], "escrowRecords"));
    await store.close();

    const relay = await localRelay();
    const keys = new Set<string>();
    relay.server.on("request", (request: { url?: string }) => keys.add(new URL(request.url ?? "/", "http://relay").pathname));
    const keysOf = async (args: string[]) => {
      keys.clear();
      const result = await ghostly(["--home", dir, "escrow", ...args], { env: { GHOSTLY_PKARR_RELAYS: relay.url } });
      return { result, keys: keys.size };
    };
    try {
      const named = await keysOf(["cancel", "esc_cancelled01", "--chat", "Sam"]);
      expect(error(named.result, "refused", 1).message).toContain("cancel");
      // With no chat named, every saved chat starts, as before.
      const every = await keysOf(["cancel", "esc_cancelled01"]);
      expect(error(every.result, "refused", 1).message).toContain("cancel");
      expect(named.keys).toBeLessThan(every.keys / 3);
      // An id it does not hold is still refused, by the handler, with that chat only started.
      const unknown = await keysOf(["release", "nopeNOPEnope", "--chat", "Sam"]);
      expect(error(unknown.result, "not_found", 3).message).toContain("nopeNOPEnope");
      expect(unknown.keys).toBeLessThan(every.keys / 3);
    } finally {
      relay.server.closeAllConnections();
      relay.server.close();
    }
  });
});
