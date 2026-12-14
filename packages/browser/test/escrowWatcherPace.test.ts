// covers: payments.escrow.engine, app.idle
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EscrowMachineState } from "@ghostly/core";
import type { EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { EscrowOps, type EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";

/*
 * The watcher read Esplora every 15 s for every escrow left `joined`, funded or disputed, until it settled or was
 * cancelled: a buyer who never funds kept one address polled ~5,760 times a day, forever. It now polls fast only
 * while an escrow is changing and backs off the longer it stays the same.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function joinedMachine(updatedAt: number): EscrowMachineState {
  const role = (peer: string) => ({ peer });
  return {
    id: "esc_idle",
    state: "joined",
    title: "Idle trade",
    network: "mutinynet",
    collateralType: "buyer_only",
    amountSats: 10_000,
    sellerBondSats: 0,
    totalCollateralSats: 10_000,
    minConfirmations: 1,
    timelockBlocks: 144,
    termsHash: "00".repeat(32),
    quorum: 1,
    roles: { buyer: role("buyer"), seller: role("seller"), arbitrator: role("arbitrator") },
    recomputedAddress: "tb1pidleescrowaddress",
    verifiedUtxos: [],
    confirmations: 0,
    updatedAt,
  } as unknown as EscrowMachineState;
}

let ops: EscrowOps | undefined;
let reads = 0;

async function startWatching(updatedAt: number): Promise<void> {
  const record: EscrowStoredRecord = {
    id: "esc_idle",
    linkId: "chat_1",
    machine: joinedMachine(updatedAt),
    cardOwnerIsMe: false,
    addressMismatch: false,
    explorerUrls: [],
    rejectedFrames: 0,
    pollFailures: 0,
  };
  await transact([STORES.settings], (s) => {
    s[STORES.settings].put([record], "escrowRecords");
  });
  const node = { options: {}, settings: {}, networkOn: true, links: new Map(), metaChanged: () => {} };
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

it("backs off an escrow left joined: fast at first, then minutes, then hourly after a day", async () => {
  await startWatching(Date.now());

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const firstMinutes = reads;
  expect(firstMinutes).toBeGreaterThanOrEqual(30);

  await vi.advanceTimersByTimeAsync(DAY - 10 * 60_000);
  expect(reads).toBeLessThan(500);

  const afterOneDay = reads;
  await vi.advanceTimersByTimeAsync(DAY);
  expect(reads - afterOneDay).toBeLessThanOrEqual(25);
});

it("keeps the quiet time across a restart: an escrow joined days ago polls hourly from the start", async () => {
  await startWatching(Date.now() - 3 * DAY);

  await vi.advanceTimersByTimeAsync(DAY);
  expect(reads).toBeLessThanOrEqual(25);
});

it("does not poll a quiet escrow again on every app return", async () => {
  await startWatching(Date.now() - 3 * DAY);
  await vi.advanceTimersByTimeAsync(60_000);
  const before = reads;

  for (let i = 0; i < 10; i++) {
    ops!.wake();
    await vi.advanceTimersByTimeAsync(60_000);
  }
  expect(reads - before).toBeLessThanOrEqual(1);
});
