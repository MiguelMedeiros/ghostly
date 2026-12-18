import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
import { STORES, transact } from "../src/shared/idb";
import { awayFrom, setAwayWallets } from "../src/engine/paymentAdapters/away";
import type { DeviceSlot } from "../src/devices/state";
import { closeDevicesDb } from "../src/devices/store";
import { dropDevicesDatabase as dropDevices, putDeviceRecord } from "./helpers/deviceRecord";

// A read of the device record that fails, once, when a test asks for it.
const failRead = { next: false };
vi.mock("../src/devices/store", async (original) => {
  const real = await original<typeof import("../src/devices/store")>();
  return { ...real, readDeviceRecord: (...args: Parameters<typeof real.readDeviceRecord>) => (failRead.next ? (failRead.next = false, Promise.reject(new Error("read failed"))) : real.readDeviceRecord(...args)) };
});
// covers: devices.screens, devices.handoff.wallets

/*
 * A wallet at home on another device (WISP 06 § Wallets that stay home) says which device that is: "Use it on <device>".
 * Renaming that device on the active one (WISP 06 § User experience, the row menu) renames it there too, at once, not
 * at the next start.
 */

const transport: PkarrTransport = { publish: async () => {}, publishPayload: async () => {}, resolve: async () => null, describe: () => ({ protocol: "none", relays: [] }) };
const nodes: GhostlyNode[] = [];
const PHONE = "P".repeat(43), DESKTOP = "D".repeat(43);
const record = (deviceSet: DeviceSlot[], saved: number) => ({ v: 1 as const, profile: "ghostly", state: "active" as const, saved, turn: 3, rev: 0, takeovers: 0, earlierSets: [], deviceSet, ownSlot: 0, activeSlot: 0 });

interface Inside {
  ownDeviceKey: string | null;
  settings: { online?: boolean };
  deviceLinks: unknown;
}

beforeEach(async () => {
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });
  setAwayWallets(new Map());
  await putDeviceRecord(record([{ key: DESKTOP, name: "Desktop" }, { key: PHONE, name: "Phone" }], 1));
  await transact([STORES.settings], (s) => { s[STORES.settings].put({ config: { walletId: "b1" }, seed: {}, deviceKey: "k", home: { key: PHONE } }, "barkWallet-mode-testnet"); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); await closeDevicesDb(); await dropDevices(); });

let failAfterWrite = false;

function desktop() {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
  nodes.push(node);
  const inside = node as unknown as Inside;
  inside.ownDeviceKey = DESKTOP;
  inside.settings = { ...inside.settings, online: true };
  // The turn is this device's; the next record is written as the keeper would store it.
  inside.deviceLinks = {
    turnKeeper: async () => ({
      read: async () => ({ good: true, result: "mine", conditions: {} }),
      check: async () => null,
      write: async (_conditions: unknown, { slots }: { slots: (DeviceSlot | null)[] }) => { await putDeviceRecord(record(slots.filter((slot): slot is DeviceSlot => !!slot), 2)); failRead.next = failAfterWrite; },
    }),
    hintTurn: () => {},
    views: () => [],
  };
  return node;
}
describe("renaming a wallet's home device", () => {
  beforeEach(() => { failRead.next = false; failAfterWrite = false; });

  it("the wallet at home there says its new name", async () => {
    const node = desktop();
    await node.walletOps.loadWalletHomes();
    expect(awayFrom("bark:testnet")).toBe("Phone");

    await node.deviceRename({ key: PHONE, name: "Work phone" });
    expect(awayFrom("bark:testnet")).toBe("Work phone");
    expect(node.walletOps.awayWallets.get("bark:testnet")?.device).toBe("Work phone");
  });

  it("stays away, under the new name, when the record cannot be read right after the rename", async () => {
    const node = desktop();
    await node.walletOps.loadWalletHomes();
    failAfterWrite = true;
    // The rename's own answer (the device set, read again) may fail with it: the rename is written all the same.
    await node.deviceRename({ key: PHONE, name: "Work phone" }).catch(() => {});
    expect(awayFrom("bark:testnet")).toBe("Work phone");
  });
});
