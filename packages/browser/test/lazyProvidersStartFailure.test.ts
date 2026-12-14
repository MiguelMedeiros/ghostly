import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { openDb, STORES, transact } from "../src/shared/idb";
import { FakeOnchainProvider, fakeOnchain } from "../src/engine/paymentAdapters/providers/testing";
import { sourceKey } from "../src/engine/paymentAdapters/providers/sources";
// covers: wallet.instances.create

const state = vi.hoisted(() => ({
  attempts: 0,
  failFirst: true,
  provider: null as FakeOnchainProvider | null,
}));

vi.mock("../src/engine/paymentAdapters/providers/providerRegistry", () => ({
  defaultRegistry: () => {
    state.attempts++;
    if (state.failFirst && state.attempts === 1) throw new Error("Failed to fetch dynamically imported module");
    const onchain = state.provider!;
    return {
      lightning: [],
      onchain: [{ ...fakeOnchain, id: "bdk", create: async () => onchain }],
    };
  },
}));

describe("startWallets resilience when providerRegistry fails to load", () => {
  it("still starts wallets when providerRegistry rejects at start, then connects the saved source once loadWalletProviders succeeds", async () => {
    await openDb();
    await transact([STORES.settings, STORES.intents], (s) => {
      s[STORES.settings].clear();
      s[STORES.intents].clear();
      s[STORES.settings].put({ providerId: "bdk", config: {}, savedAt: Date.now() }, sourceKey("onchain", "testnet"));
    });

    state.provider = new FakeOnchainProvider();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { GhostlyNode } = await import("../src/engine/node");
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false });

    try {
      await node["startWallets"]();
      expect(state.attempts).toBe(1);
      expect(warn).toHaveBeenCalledWith("[wallet] wallet providers did not load:", expect.any(Error));
      expect(node["walletsStarted"]).toBe(true);
      expect(node.getState().wallet.networks?.testnet.bitcoin?.status).toBe("error");

      await node.loadWalletProviders();
      expect(state.attempts).toBe(2);
      await vi.waitFor(() => {
        expect(node.getState().wallet.networks?.testnet.bitcoin?.status).toBe("ready");
      });
    } finally {
      warn.mockRestore();
      await node.shutdown();
    }
  });
});
