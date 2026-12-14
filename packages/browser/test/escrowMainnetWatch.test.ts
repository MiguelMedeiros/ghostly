// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EscrowMachineState, EscrowNetwork } from "@ghostly/core";
import type { EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { EscrowOps, type EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";

/*
 * The background watcher reads an escrow's address from public explorers. A Mainnet (Beta) escrow is read only by
 * its parties: a group member who is not one of them never looks its address up, with the setting on or off. A
 * party keeps watching a contract it joined even after turning the setting off, so a funded escrow can still settle.
 */

function joinedMachine(network: EscrowNetwork): EscrowMachineState {
  const role = (peer: string) => ({ peer });
  return {
    id: "esc_watch",
    state: "joined",
    title: "Trade",
    network,
    collateralType: "buyer_only",
    amountSats: 10_000,
    sellerBondSats: 0,
    totalCollateralSats: 10_000,
    minConfirmations: 1,
    timelockBlocks: 144,
    termsHash: "00".repeat(32),
    quorum: 1,
    roles: { buyer: role("buyer"), seller: role("seller"), arbitrator: role("arbitrator") },
    recomputedAddress: network === "bitcoin" ? "bc1pwatchescrowaddress" : "tb1pwatchescrowaddress",
    verifiedUtxos: [],
    confirmations: 0,
    updatedAt: Date.now(),
  } as unknown as EscrowMachineState;
}

let ops: EscrowOps | undefined;
let reads = 0;

async function startWatching(opts: { network: EscrowNetwork; me: string; mainnetBeta: boolean }): Promise<void> {
  const record: EscrowStoredRecord = {
    id: "esc_watch",
    linkId: "group:g1",
    machine: joinedMachine(opts.network),
    cardOwnerIsMe: false,
    addressMismatch: false,
    explorerUrls: [],
    rejectedFrames: 0,
    pollFailures: 0,
  };
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put([record], "escrowRecords");
  });
  const members = ["buyer", "seller", "arbitrator", "bystander"].map((key) => ({ key, me: key === opts.me }));
  const node = {
    options: {},
    settings: opts.mainnetBeta ? { escrowMainnetBeta: true } : {},
    networkOn: true,
    links: new Map(),
    groups: { view: (id: string) => (id === "g1" ? { members } : undefined) },
    metaChanged: () => {},
  };
  ops = new EscrowOps(node as unknown as GhostlyNode);
  ops.setEsploraClient({
    fetchAddressUtxos: async () => {
      reads++;
      return { utxos: [], baseUrl: "https://esplora.test/api" };
    },
  } as unknown as EscrowEsploraClient);
  await ops.start();
}

beforeEach(async () => {
  reads = 0;
  await transact([STORES.settings], (s) => s[STORES.settings].clear());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  ops?.stop();
  ops = undefined;
  vi.useRealTimers();
});

it("a group member who is not a party never looks a Mainnet escrow up, with the setting off or on", async () => {
  for (const mainnetBeta of [false, true]) {
    await startWatching({ network: "bitcoin", me: "bystander", mainnetBeta });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await ops!.pollEscrowNow("esc_watch");
    expect(reads).toBe(0);
    ops!.stop();
  }
});

it("a party keeps watching a Mainnet escrow it joined, also with the setting turned off", async () => {
  await startWatching({ network: "bitcoin", me: "seller", mainnetBeta: false });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads).toBeGreaterThan(0);
});

it("test networks are watched by every member as before", async () => {
  await startWatching({ network: "mutinynet", me: "bystander", mainnetBeta: false });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads).toBeGreaterThan(0);
});
