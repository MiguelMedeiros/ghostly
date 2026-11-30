// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { EscrowOps } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";

// Every Taproot address made is one bech32m encode, after one or two curve multiplications (~0.3 ms each).
const encodes = vi.hoisted(() => ({ count: 0 }));
vi.mock("@scure/base", async (importOriginal) => {
  const original = await importOriginal<typeof import("@scure/base")>();
  const encode: typeof original.bech32m.encode = (...args) => { encodes.count++; return original.bech32m.encode(...args); };
  return { ...original, bech32m: { ...original.bech32m, encode } };
});

it("builds each escrow's summary without making its fallback payout address again (each engine state asks for them all)", async () => {
  const links = new Map<string, unknown>([
    ["chat", { myPubKeyZ32: createIdentity().pubKeyZ32, stored: { id: "chat", peerPubKeyZ32: createIdentity().pubKeyZ32, label: "Bob" } }],
  ]);
  let seq = 0;
  const node = {
    options: {},
    settings: { online: true, nick: "Me", relays: [], iceServers: [], mints: [], mintsInitialized: false },
    networkOn: false,
    links,
    bitcoins: { testnet: { sources: { active: undefined } } },
    groups: { view: () => undefined, views: () => [] },
    storage: { getMessages: async () => [], getMessage: async () => undefined },
    emitState: () => {},
    sendMessage: async (params: { linkId: string; text: string; card?: unknown }) => {
      const messageId = `m${++seq}`;
      await ops.onStoredMessage({ id: messageId, wireId: `w${seq}`, linkId: params.linkId, sender: "me", text: params.text, timestamp: Date.now() + seq, ...(params.card ? { card: params.card } : {}) } as never);
      return { error: null, messageId };
    },
    editMessage: async (params: { messageId: string }) => ({ error: null, messageId: params.messageId }),
  };
  const ops = new EscrowOps(node as unknown as GhostlyNode);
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
