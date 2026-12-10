import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { openDb, STORES, transact } from "../src/shared/idb";
// covers: wallet.instances.create, proofs.public-profile

// Optional wallet provider descriptors and secondary identity/profile readers must not evaluate on engine load.
const evaluated = vi.hoisted(() => [] as string[]);
vi.mock("../src/engine/paymentAdapters/providers/registry", (original) => { evaluated.push("providers/registry"); return original(); });
vi.mock("../src/profiles/readers", (original) => { evaluated.push("profiles/readers"); return original(); });
vi.mock("../src/profiles/activity", (original) => { evaluated.push("profiles/activity"); return original(); });
vi.mock("../src/engine/nostrSocial", (original) => { evaluated.push("engine/nostrSocial"); return original(); });
vi.mock("../src/profiles/public", (original) => { evaluated.push("profiles/public"); return original(); });

it("loads the engine without optional wallet provider descriptors or secondary identity readers, then loads wallet providers on demand", async () => {
  const { GhostlyNode } = await import("../src/engine/node");
  expect(evaluated).toEqual([]);

  await openDb();
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });

  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false });
  await Promise.all((["mainnet", "testnet"] as const).flatMap((n) => [node["lightnings"][n].start(), node["bitcoins"][n].start()]));
  expect(evaluated).toEqual([]);
  await node.loadWalletProviders();
  expect(evaluated).toContain("providers/registry");

  const offers = node.getState().wallet.offers ?? [];
  const lightning = offers.find((o) => o.type === "lightning" && o.network === "testnet");
  const bitcoin = offers.find((o) => o.type === "bitcoin" && o.network === "testnet");
  expect(lightning?.providers?.map((p) => p.id)).toEqual(expect.arrayContaining(["nwc", "lnd", "core-lightning", "breez", "fedimint"]));
  expect(bitcoin?.providers?.map((p) => p.id)).toEqual(expect.arrayContaining(["bdk"]));
});
