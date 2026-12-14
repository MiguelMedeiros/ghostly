// covers: headless.wallets
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { GhostlyNode } from "@ghostly/browser/engine/node";
import { db } from "@ghostly/browser/engine/db";
import { STORES, transact } from "@ghostly/browser/shared/idb";
import { callApi, type ApiContext } from "../src/api";

/**
 * A one-shot waits for the federations joined before to open (`federationsOpen`, up to 30 s) before it reads a
 * balance. A read run opens the profile offline, which opens no wallet SDK: its federations stayed "connecting", and
 * `wallet list` and `wallet history` waited the whole 30 s for them, every run.
 */

let node: GhostlyNode | undefined;
afterEach(async () => { await node?.shutdown(); node = undefined; });

it("an offline one-shot reads the wallets at once, a federation's balance not known, rather than waiting for it to open", async () => {
  await db.putSettings({ online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  // A Testnet Fedimint wallet with one federation joined, as a run before this one saved it (its seed is never read here).
  const federation = { id: "ab".repeat(32), name: "Regtest federation", guardians: [], consensusVersion: "2.0", network: "regtest", modules: ["mint", "ln", "wallet"], database: "fedimint-ab", invite: "fed11test", joinedAt: 1 };
  await transact([STORES.settings], (s) => { s[STORES.settings].put({ seed: {}, deviceKey: "", federations: [federation] }, "fedimintWallet-testnet"); });
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false, singleDevice: true, offline: true });
  await node.start();
  const ctx = { runtime: { server: { node }, paths: { name: "offline-federation" } }, mode: "one-shot", version: "t" } as unknown as ApiContext;
  const began = Date.now();
  const list = await callApi(ctx, "wallet.list", { network: "testnet" }) as { wallets: { type: string; balance: unknown; status: unknown }[] };
  await callApi(ctx, "wallet.history", { network: "testnet" });
  // Both waits ran their whole 30 s before: 20 s leaves CI room and still fails on the old code (60 s).
  expect(Date.now() - began).toBeLessThan(20_000);
  expect(list.wallets.find((w) => w.type === "fedimint")).toMatchObject({ balance: null, status: "reading" });
}, 90_000);
