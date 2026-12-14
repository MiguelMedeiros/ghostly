// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import type { StoredMessage } from "../src/shared/types";

// The PLS escrow engine (engine/escrowOps.ts with core's Taproot escrow machine and the Esplora watcher) is a chunk of
// its own on the web: the node loads it for a stored contract, a message carrying an escrow block or an escrow
// command, not on every first load. Each test starts from a fresh module registry, so "loaded" is per test.

type EscrowOpsModule = typeof import("../src/engine/escrowOps");

const engine = { loads: 0, fed: [] as string[] };
/**
 * Counts the engine module's evaluations and the messages its engines are fed: registered again for every test's fresh
 * module registry.
 */
function countEngineLoads(): void {
  engine.loads = 0;
  engine.fed = [];
  vi.doMock("../src/engine/escrowOps", async (importOriginal) => {
    engine.loads++;
    const module = await importOriginal<EscrowOpsModule>();
    const fed = module.EscrowOps.prototype.onStoredMessage;
    vi.spyOn(module.EscrowOps.prototype, "onStoredMessage").mockImplementation(function (this: InstanceType<EscrowOpsModule["EscrowOps"]>, m) {
      engine.fed.push(m.id);
      return fed.call(this, m);
    });
    return module;
  });
}

type Idb = typeof import("../src/shared/idb");
let idb: Idb;
let node: GhostlyNode | undefined;

/** A contract still proposed: no Taproot address yet, so the engine's watcher has nothing to ask Esplora. */
function proposed(id: string): EscrowStoredRecord {
  const role = (peer: string) => ({ peer });
  return {
    id,
    linkId: "chat",
    machine: {
      id,
      state: "proposed",
      title: "Desk",
      network: "signet",
      collateralType: "taproot-v0",
      amountSats: 10_000,
      sellerBondSats: 0,
      totalCollateralSats: 10_000,
      minConfirmations: 1,
      timelockBlocks: 0,
      termsHash: "ab".repeat(32),
      quorum: 1,
      roles: { buyer: role("buyer-peer"), seller: role("seller-peer"), arbitrator: role("arbitrator-peer") },
      verifiedUtxos: [],
      confirmations: 0,
      updatedAt: 1,
    },
    cardOwnerIsMe: false,
    addressMismatch: false,
    explorerUrls: [],
    rejectedFrames: 0,
    pollFailures: 0,
  };
}

async function seed(records: EscrowStoredRecord[]): Promise<void> {
  await idb.transact([idb.STORES.settings], (stores) => stores[idb.STORES.settings].put(records, "escrowRecords"));
}

async function seedApprovals(approvals: unknown[]): Promise<void> {
  await idb.transact([idb.STORES.settings], (stores) => stores[idb.STORES.settings].put(approvals, "escrowApprovals"));
}

async function newNode(): Promise<GhostlyNode> {
  const { GhostlyNode } = await import("../src/engine/node");
  node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false, offline: true });
  return node;
}

function message(text: string): StoredMessage {
  return { id: `m${text.length}`, linkId: "chat", sender: "me", text, timestamp: Date.now() };
}

describe("the node's escrow engine, loaded on first need", () => {
  beforeEach(async () => {
    vi.resetModules();
    countEngineLoads();
    idb = await import("../src/shared/idb");
    await idb.transact([idb.STORES.settings], (stores) => stores[idb.STORES.settings].clear());
  });

  afterEach(() => {
    node?.escrowOps.stop();
    node = undefined;
    vi.restoreAllMocks();
    vi.doUnmock("../src/engine/escrowOps");
  });

  it("starts, stores plain messages and answers for its escrows without loading the engine while none is stored", async () => {
    const n = await newNode();
    await n.escrowOps.start();
    await n.escrowOps.onStoredMessage(message("lunch at noon?"));
    await n.escrowOps.onPeerCardObserved(message("card"), { kind: "escrow", id: "esc_abcdefgh", address: "tb1pexample" });

    expect(engine.loads).toBe(0);
    expect(n.escrowOps.summaries()).toEqual([]);
    expect(n.escrowOps.isAcceptedProtocolMessage("chat", "m14")).toBe(false);
  });

  it("loads the engine at start when a contract is stored, and lists it", async () => {
    await seed([proposed("esc_storedone")]);
    const n = await newNode();
    await n.escrowOps.start();

    expect(engine.loads).toBe(1);
    expect(n.escrowOps.summaries().map((s) => s.id)).toEqual(["esc_storedone"]);
  });

  it("loads the engine at start when an owner approval still waits for its answer", async () => {
    await seedApprovals([{ approvalId: "ap1", status: "pending", ownerLinkId: "owner", messageId: "x" }]);
    const n = await newNode();
    await n.escrowOps.start();

    expect(engine.loads).toBe(1);
  });

  it("does not load the engine at start for an answered approval", async () => {
    await seedApprovals([{ approvalId: "ap1", status: "approved", ownerLinkId: "owner", messageId: "x" }]);
    const n = await newNode();
    await n.escrowOps.start();

    expect(engine.loads).toBe(0);
  });

  it("leaves a frame that came while the engine's code did not load unstamped, and applies it after the next load", async () => {
    const { escrowOpsChunk } = await import("../src/engine/escrowLazy");
    const failed = new TypeError("Failed to fetch dynamically imported module");
    vi.spyOn(escrowOpsChunk, "load").mockRejectedValueOnce(failed).mockRejectedValueOnce(failed);
    const n = await newNode();
    await n.escrowOps.start();
    // A stand-in chat for the engine's history replay: too thin for the state's views, so no state is drawn here.
    vi.spyOn(n, "emitState").mockImplementation(() => {});
    n.links.set("chat", { stored: { id: "chat" } } as never);
    const frame = { ...message('```pls-escrow\n{"t":"escrow"}\n```'), sender: "peer" as const };

    await expect(n.escrowOps.ingestIncomingProtocolBeforeStore(frame)).resolves.toBeUndefined();
    await n.storage.putMessage(frame);
    await expect(n.escrowOps.onStoredMessage(frame)).resolves.toBeUndefined();
    expect(engine.loads).toBe(0);

    n.escrowOps.wake();
    await vi.waitFor(() => expect(engine.fed).toContain(frame.id));
    expect(engine.loads).toBe(1);
  });

  for (const stored of [false, true]) {
    it(`applies a frame that came while the engine's code did not load at the next start after a reload (${stored ? "a contract stored" : "none stored"})`, async () => {
      if (stored) await seed([proposed("esc_storedone")]);
      const { escrowOpsChunk } = await import("../src/engine/escrowLazy");
      const failed = new TypeError("Failed to fetch dynamically imported module");
      vi.spyOn(escrowOpsChunk, "load").mockRejectedValue(failed);
      const first = await newNode();
      await first.escrowOps.start().catch(() => {});
      const frame = { ...message('```pls-escrow\n{"t":"escrow"}\n```'), sender: "peer" as const };
      await expect(first.escrowOps.ingestIncomingProtocolBeforeStore(frame)).resolves.toBeUndefined();
      await first.storage.putMessage(frame);
      await first.escrowOps.onStoredMessage(frame);
      first.escrowOps.stop();
      expect(engine.loads).toBe(0);

      // The reload: a new node on the same store, its chunk loading again.
      vi.mocked(escrowOpsChunk.load).mockRestore();
      const second = await newNode();
      vi.spyOn(second, "emitState").mockImplementation(() => {});
      second.links.set("chat", { stored: { id: "chat" } } as never);
      await second.escrowOps.start();

      expect(engine.loads).toBe(1);
      expect(engine.fed).toContain(frame.id);
      expect(await idb.wrap((await idb.store(idb.STORES.settings, "readonly")).get("escrowReplayOwed"))).toBeUndefined();
    });
  }

  it("loads the engine for a message carrying an escrow block", async () => {
    const n = await newNode();
    await n.escrowOps.start();
    await n.escrowOps.onStoredMessage(message('```pls-escrow\n{"t":"escrow"}\n```'));

    expect(engine.loads).toBe(1);
  });

  it("loads the engine for an escrow command", async () => {
    const n = await newNode();
    await n.escrowOps.start();

    await expect(n.escrowList()).resolves.toEqual([]);
    expect(engine.loads).toBe(1);
  });

  it("refuses a command plainly when the engine's code does not load, and loads it on the next try", async () => {
    const { escrowOpsChunk } = await import("../src/engine/escrowLazy");
    const load = vi.spyOn(escrowOpsChunk, "load").mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    const n = await newNode();

    await expect(n.escrowList()).rejects.toThrow(/escrow code could not be loaded/);
    expect(engine.loads).toBe(0);

    await expect(n.escrowList()).resolves.toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(engine.loads).toBe(1);
  });

  it("starts with a stored contract while the engine's code does not load, then lists it on the app's return", async () => {
    await seed([proposed("esc_storedone")]);
    const { escrowOpsChunk } = await import("../src/engine/escrowLazy");
    vi.spyOn(escrowOpsChunk, "load").mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"));
    const n = await newNode();
    const emitState = vi.spyOn(n, "emitState");

    await expect(n.escrowOps.start()).rejects.toThrow(/could not be loaded/);
    expect(n.escrowOps.summaries()).toEqual([]);

    n.escrowOps.wake();
    await vi.waitFor(() => expect(n.escrowOps.summaries().map((s) => s.id)).toEqual(["esc_storedone"]));
    expect(engine.loads).toBe(1);
    expect(emitState).toHaveBeenCalled();
  });
});
