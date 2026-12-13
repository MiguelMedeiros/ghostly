import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SignedPacket } from "@ghostly/core";
import { GhostlyNode } from "@ghostly/browser/engine/node";
import { db } from "@ghostly/browser/engine/db";
import { defaultRegistry } from "@ghostly/browser/engine/paymentAdapters/providers/registry";
import { callApi, type ApiContext } from "../src/api";
import { secretValuesWarning } from "../src/secretInput";
import { RelaysAndDht, type Mainline } from "../src/runtime/mainline";
// covers: headless.wallets

const fakeDht = () => ({ get: async (): Promise<SignedPacket | null> => null, put: async () => 8, destroy: async () => {} }) as unknown as Mainline;

describe("CLI wallet.list and wallet.create on a fresh profile with no saved custom source", () => {
  const nodes: GhostlyNode[] = [];

  beforeAll(async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  });

  afterAll(async () => {
    for (const node of nodes) await node.shutdown();
    vi.unstubAllGlobals();
  });

  for (const [label, withProviders] of [
    ["daemon engine (providers: defaultRegistry())", true],
    ["bare engine without preloaded providers", false],
  ] as const) {
    it(`lists built-in Lightning and Bitcoin sources, warns on CLI secret values, and runs provider checks (${label})`, async () => {
      const transport = new RelaysAndDht(fakeDht(), { relays: [], log: () => {} }, true);
      const node = new GhostlyNode({ onState: () => {}, onMessages: () => {}, onCallSignal: () => {} }, {
        transport,
        automaticWallets: false,
        nativeTransports: {},
        singleDevice: true,
        offline: true,
        ...(withProviders ? { providers: defaultRegistry() } : {}),
      });
      nodes.push(node);
      await node.start();
      const ctx = {
        runtime: { server: { node }, paths: { name: "fresh-wallet-list" } },
        hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0 },
        mode: "daemon",
        version: "t",
      } as unknown as ApiContext;

      const list = await callApi(ctx, "wallet.list", { network: "testnet" }) as {
        offers: { type: string; network: string; available: boolean; providers?: { id: string }[] }[];
      };
      const lightning = list.offers.find((o) => o.type === "lightning" && o.network === "testnet");
      const bitcoin = list.offers.find((o) => o.type === "bitcoin" && o.network === "testnet");

      expect(lightning?.available).toBe(true);
      expect(lightning?.providers?.map((p) => p.id)).toEqual(expect.arrayContaining(["fedimint", "breez", "nwc", "core-lightning", "lnd"]));
      expect(bitcoin?.available).toBe(true);
      expect(bitcoin?.providers?.map((p) => p.id)).toEqual(expect.arrayContaining(["bdk"]));

      expect(secretValuesWarning(list, "lightning", "nwc", ["uri"])).toMatch(/uri/);
      await expect(callApi(ctx, "wallet.create", { type: "lightning", network: "testnet" })).rejects.toThrow(/provider/i);
    });
  }
});
