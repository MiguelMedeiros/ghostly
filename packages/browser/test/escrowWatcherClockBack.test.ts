// covers: payments.escrow.engine
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EscrowMachineState } from "@ghostly/core";
import type { EscrowEsploraClient } from "../src/engine/escrowEsplora";
import { EscrowOps, type EscrowStoredRecord } from "../src/engine/escrowOps";
import type { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";

/*
 * The chain watcher keeps each open escrow's next look as a wall-clock time. After the device clock is set back, that
 * time lies the whole step ahead: funding, confirmations and the settlement proof went unread for as long as the step.
 * A next look further off than the wait it was given now counts as due.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function joinedMachine(updatedAt: number): EscrowMachineState {
  const role = (peer: string) => ({ peer });
  return {
    id: "esc_clock",
    state: "joined",
    title: "Clock trade",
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
    recomputedAddress: "tb1pclockescrowaddress",
    verifiedUtxos: [],
    confirmations: 0,
    updatedAt,
  } as unknown as EscrowMachineState;
}

let ops: EscrowOps | undefined;
let reads = 0;

async function startWatching(updatedAt: number, stored: Partial<EscrowStoredRecord> = {}): Promise<void> {
  const record: EscrowStoredRecord = {
    id: "esc_clock",
    linkId: "chat_1",
    machine: joinedMachine(updatedAt),
    cardOwnerIsMe: false,
    addressMismatch: false,
    explorerUrls: [],
    rejectedFrames: 0,
    pollFailures: 0,
    ...stored,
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

function stepClock(byMs: number): void {
  vi.setSystemTime(Date.now() + byMs);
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

it("looks at an open escrow within its interval after the clock is set back an hour", async () => {
  await startWatching(Date.now());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads).toBe(1);

  stepClock(-HOUR);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(reads).toBe(2);

  // Back at its own pace, not a storm: one look per 15 s while the escrow is fresh.
  const before = reads;
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(reads - before).toBeGreaterThanOrEqual(19);
  expect(reads - before).toBeLessThanOrEqual(21);
});

it("arms the watcher's timer within the interval when it is armed after the step", async () => {
  await startWatching(Date.now());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads).toBe(1);

  stepClock(-HOUR);
  (ops as unknown as { scheduleWatcher(): void }).scheduleWatcher();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads).toBe(2);
});

it("counts the quiet time from the step, so the pace still slows down after a step back", async () => {
  await startWatching(Date.now());
  await vi.advanceTimersByTimeAsync(1_000);

  stepClock(-HOUR);
  await vi.advanceTimersByTimeAsync(20 * MINUTE);

  // Quiet for 20 minutes since the step: one look a minute, not one every 15 s for the hour the clock went back.
  const before = reads;
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(reads - before).toBeGreaterThanOrEqual(9);
  expect(reads - before).toBeLessThanOrEqual(11);
});

it("looks at once after a restart when the stored next look lies further off than any wait", async () => {
  // A record stored before the wait was kept with it, its next look three hours ahead (the clock went back).
  await startWatching(Date.now(), { nextPollAt: Date.now() + 3 * HOUR });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads).toBe(1);
});

it("looks at once after a restart when the stored next look lies further off than the wait it was given", async () => {
  await startWatching(Date.now(), { nextPollAt: Date.now() + HOUR, pollWaitMs: 15_000 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads).toBe(1);
});

it("keeps a stored next look that is within the wait it was given", async () => {
  await startWatching(Date.now() - 3 * DAY, { nextPollAt: Date.now() + 30 * MINUTE, pollWaitMs: HOUR });
  await vi.advanceTimersByTimeAsync(29 * MINUTE);
  expect(reads).toBe(0);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(reads).toBe(1);
});

it("looks once after the clock jumps forward, then keeps its pace", async () => {
  await startWatching(Date.now());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reads).toBe(1);

  stepClock(DAY);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(reads).toBe(2);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(reads).toBe(2);
});
