import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PkarrTransport } from "@ghostly/core";
import { STORES, transact } from "../src/shared/idb";
import { awayFrom, setAwayWallets, setSingleWriterGate } from "../src/engine/paymentAdapters/away";
import type { DeviceSlot } from "../src/devices/state";
import { dropDevicesDatabase as dropDevices, putDeviceRecord } from "./helpers/deviceRecord";
// covers: devices.handoff.wallets

/*
 * A wallet at home on another device (WISP 06 § Wallets that stay home) is never opened here. When the read of the home
 * marks or of this device's record fails (a storage error), that is not "no marks": the marks of the last good read
 * stay, and before any good read (at start, at the end of limited mode) no wallet that may be away opens. The read is
 * tried again; the first good one opens the wallets at home here, and the away ones stay closed.
 */

const fail = vi.hoisted(() => ({ homes: 0, record: 0 }));
vi.mock("../src/devices/store", async (original) => {
  const real = await original<typeof import("../src/devices/store")>();
  return { ...real, readDeviceRecord: (...args: Parameters<typeof real.readDeviceRecord>) => (fail.record > 0 && fail.record-- ? Promise.reject(new Error("storage error")) : real.readDeviceRecord(...args)) };
});
vi.mock("../src/devices/walletHomes", async (original) => {
  const real = await original<typeof import("../src/devices/walletHomes")>();
  return { ...real, readWalletHomes: (...args: Parameters<typeof real.readWalletHomes>) => (fail.homes > 0 && fail.homes-- ? Promise.reject(new Error("storage error")) : real.readWalletHomes(...args)) };
});
const { GhostlyNode } = await import("../src/engine/node");
const { closeDevicesDb } = await import("../src/devices/store");

const transport: PkarrTransport = { publish: async () => {}, publishPayload: async () => {}, resolve: async () => null, describe: () => ({ protocol: "none", relays: [] }) };
const nodes: InstanceType<typeof GhostlyNode>[] = [];
const PHONE = "P".repeat(43), DESKTOP = "D".repeat(43);
const record = (deviceSet: DeviceSlot[]) => ({ v: 1 as const, profile: "ghostly", state: "active" as const, saved: 1, turn: 3, rev: 0, takeovers: 0, earlierSets: [], deviceSet, ownSlot: 0, activeSlot: 0 });
const put = (key: string, value: unknown) => transact([STORES.settings], (s) => { s[STORES.settings].put(value, key); });

interface Inside {
  settings: { online?: boolean };
  starting: Promise<boolean> | null;
  rotateWake(): Promise<void>;
}

beforeEach(async () => {
  fail.homes = fail.record = 0;
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });
  setAwayWallets(new Map());
  // This device is the Desktop; the set also lists the Phone.
  await putDeviceRecord(record([{ key: DESKTOP, name: "Desktop" }, { key: PHONE, name: "Phone" }]));
  // Bark (Testnet) is at home on the Phone; Ark (Testnet) here, on the Desktop.
  await put("barkWallet-mode-testnet", { config: { walletId: "b1" }, seed: {}, deviceKey: "k", home: { key: PHONE } });
  await put("arkWallet-mode-testnet", { config: { network: "mutinynet", provider: "https://ark.test", explorer: "https://esplora.test", serverKey: `02${"ab".repeat(32)}`, walletId: "a1" }, seed: { iv: "x", data: "y" }, deviceKey: "k", home: { key: DESKTOP } });
});
afterEach(async () => {
  for (const node of nodes.splice(0)) await node.shutdown().catch(() => {});
  setSingleWriterGate(null);
  setAwayWallets(new Map());
  vi.restoreAllMocks();
  await closeDevicesDb();
  await dropDevices();
});

/** An engine whose wallet SDKs are not reached: the Bark open and the Ark unlock are counted instead. */
function engine(options: { limited?: boolean } = {}) {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, ...(options.limited ? { limited: true } : {}) });
  nodes.push(node);
  const inside = node as unknown as Inside;
  inside.settings = { ...inside.settings, online: false };
  // Set before each wallet's class loads (lazyWallet.ts keeps them for it): the wallet itself calls these.
  const barkOpen = vi.fn(async () => {}), arkUnlock = vi.fn(async () => {});
  (node.barkWallets.testnet as unknown as { open: unknown }).open = barkOpen;
  (node.arkWallets.testnet as unknown as { unlock: unknown }).unlock = arkUnlock;
  return { node, inside, barkOpen, arkUnlock };
}

/** What `start()` does for the wallets (node.ts): their stored state loaded, then opened. */
async function start(node: InstanceType<typeof GhostlyNode>) {
  await node.startWallets();
  node.openStartedWallets(false);
}

/** A few turns of the event loop: whatever the open started has run. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5)); };

describe("a failed read of the wallets' homes", () => {
  it("at start, the home marks unread: nothing that may be away opens; the read again opens the wallet here, not the away one", async () => {
    const { node, barkOpen, arkUnlock } = engine();
    fail.homes = 1;
    await start(node);
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
    expect(arkUnlock).not.toHaveBeenCalled();
    expect(node.walletOps.awayWallets.size).toBe(0);
    // Read again a second later: Ark opens here, Bark stays on the Phone.
    await vi.waitFor(() => expect(arkUnlock).toHaveBeenCalled(), { timeout: 4_000 });
    expect(awayFrom("bark:testnet")).toBe("Phone");
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
  });

  it("at start, this device's record unread (which device is this one): the same", async () => {
    const { node, barkOpen, arkUnlock } = engine();
    fail.record = 1;
    await start(node);
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
    expect(arkUnlock).not.toHaveBeenCalled();
    // No wallet is said to be at home on a device it is not (nor on any device) before a good read.
    expect(awayFrom("arkade:testnet")).toBeUndefined();
    expect(node.walletOps.awayWallets.size).toBe(0);
    await vi.waitFor(() => expect(arkUnlock).toHaveBeenCalled(), { timeout: 4_000 });
    expect(awayFrom("bark:testnet")).toBe("Phone");
    expect(awayFrom("arkade:testnet")).toBeUndefined();
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
  });

  it("after a takeover (the end of limited mode), the same", async () => {
    const { node, inside, barkOpen, arkUnlock } = engine({ limited: true });
    inside.starting = Promise.resolve(true);
    fail.homes = 1;
    await node.leaveLimited();
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
    expect(arkUnlock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(arkUnlock).toHaveBeenCalled(), { timeout: 4_000 });
    expect(awayFrom("bark:testnet")).toBe("Phone");
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
  });

  it("after a device is removed, the marks of the last good read stay until a read succeeds", async () => {
    const { node, inside, barkOpen } = engine();
    vi.spyOn(inside, "rotateWake").mockResolvedValue();
    await start(node);
    expect(awayFrom("bark:testnet")).toBe("Phone");
    fail.homes = 1;
    await node.afterDeviceRemoved(PHONE);
    expect(awayFrom("bark:testnet")).toBe("Phone");
    expect(node.walletOps.awayWallets.get("bark:testnet")?.device).toBe("Phone");
    await settle();
    expect(barkOpen).not.toHaveBeenCalled();
    // The read again sees the mark gone with the Phone: Bark is here now.
    await vi.waitFor(() => expect(awayFrom("bark:testnet")).toBeUndefined(), { timeout: 4_000 });
    expect(node.walletOps.awayWallets.size).toBe(0);
  });
});
