import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PkarrTransport } from "@ghostly/core";
import { STORES, transact } from "../src/shared/idb";
import { awayFrom, setAwayWallets } from "../src/engine/paymentAdapters/away";
import type { DeviceSlot } from "../src/devices/state";
import { closeDevicesDb } from "../src/devices/store";
import { dropDevicesDatabase as dropDevices, putDeviceRecord } from "./helpers/deviceRecord";
// covers: devices.remove, devices.handoff.wallets

/*
 * A wallet at home on another device (WISP 06 § Wallets that stay home) is never opened here. Removing that device takes
 * its marks with it, and the Remove dialog says the wallets at home there "open here instead": they open then, as at
 * start, not only after the app is opened again.
 */

const connect = vi.fn(async (config: { provider: string }) => ({ config, address: async () => "ark1fixture", balance: async () => 0, boardingAddress: async () => "tb1qfixture", balances: async () => ({ balance: 0, incoming: 0 }), expired: async () => ({ recoverable: 0, sweeping: 0, small: 0 }), expiresAt: async () => undefined, dispose: vi.fn() }));
vi.mock("@arkade-os/sdk", async (original) => ({ ...await original<object>(), RestArkProvider: class { getInfo = async () => ({ network: "mutinynet", signerPubkey: `02${"ab".repeat(32)}` }); } }));
vi.mock("../src/engine/paymentAdapters/arkade", () => ({ ARK_NETWORKS: ["bitcoin", "mutinynet", "signet", "regtest"], ArkadeAdapter: { connect } }));
vi.mock("../src/engine/paymentAdapters/persistence", async (original) => ({ ...await original<object>(), unsealSeed: async () => "00".repeat(32) }));
// A read of the device record that fails, once, when a test asks for it.
const failRead = { next: false };
vi.mock("../src/devices/store", async (original) => {
  const real = await original<typeof import("../src/devices/store")>();
  return { ...real, readDeviceRecord: (...args: Parameters<typeof real.readDeviceRecord>) => (failRead.next ? (failRead.next = false, Promise.reject(new Error("read failed"))) : real.readDeviceRecord(...args)) };
});
const { GhostlyNode } = await import("../src/engine/node");

const transport: PkarrTransport = { publish: async () => {}, publishPayload: async () => {}, resolve: async () => null, describe: () => ({ protocol: "none", relays: [] }) };
const nodes: InstanceType<typeof GhostlyNode>[] = [];
const PHONE = "P".repeat(43), DESKTOP = "D".repeat(43), TABLET = "T".repeat(43);
const SET: DeviceSlot[] = [{ key: DESKTOP, name: "Desktop" }, { key: PHONE, name: "Phone" }];
const ark = (provider: string, home: string) => ({ config: { network: "mutinynet", provider, explorer: "https://esplora.test", serverKey: `02${"ab".repeat(32)}`, walletId: "a1" }, seed: { iv: "x", data: "y" }, deviceKey: "k", home: { key: home } });
const record = (deviceSet: DeviceSlot[], saved: number) => ({ v: 1 as const, profile: "ghostly", state: "active" as const, saved, turn: 3, rev: 0, takeovers: 0, earlierSets: [], deviceSet, ownSlot: 0, activeSlot: 0 });

interface Inside { ownDeviceKey: string | null; afterDeviceRemoved(key: string): Promise<void> }

beforeEach(async () => {
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });
  setAwayWallets(new Map());
  connect.mockClear();
  failRead.next = false;
  await putDeviceRecord(record(SET, 1));
  await transact([STORES.settings], (s) => { s[STORES.settings].put(ark("https://ark.test", PHONE), "arkWallet-mode-testnet"); });
});
afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); await closeDevicesDb(); await dropDevices(); });

describe("removing a wallet's home device", () => {
  it("the wallet at home there opens here", async () => {
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: true });
    nodes.push(node);
    const inside = node as unknown as Inside;
    inside.ownDeviceKey = DESKTOP;
    // As `startWallets` leaves them: the homes read, each wallet's stored state loaded; the Ark one away, so not opened.
    await node.walletOps.loadWalletHomes();
    await node.walletOps.arkWallets.testnet.start();
    node.walletsStarted = true;
    await node.walletOps.arkWallets.testnet.ensureReady();
    expect(awayFrom("arkade:testnet")).toBe("Phone");
    expect(connect).not.toHaveBeenCalled();

    // The Phone is removed: the set no longer lists it, and what the removal left is cleared.
    await putDeviceRecord(record([SET[0]!], 2));
    await inside.afterDeviceRemoved(PHONE);
    expect(awayFrom("arkade:testnet")).toBeUndefined();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled(), { timeout: 2_000 });
  });

  it("a wallet at home on a device that stays never opens here, even when the homes cannot be read again", async () => {
    await putDeviceRecord(record([...SET, { key: TABLET, name: "Tablet" }], 1));
    await transact([STORES.settings], (s) => { s[STORES.settings].put(ark("https://ark-main.test", PHONE), "arkWallet-mode-mainnet"); s[STORES.settings].put(ark("https://ark.test", TABLET), "arkWallet-mode-testnet"); });
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: true });
    nodes.push(node);
    const inside = node as unknown as Inside;
    inside.ownDeviceKey = DESKTOP;
    await node.walletOps.loadWalletHomes();
    for (const network of ["mainnet", "testnet"] as const) await node.walletOps.arkWallets[network].start();
    node.walletsStarted = true;
    expect(awayFrom("arkade:testnet")).toBe("Tablet");

    // The Phone is removed, and the read of the record after it fails: the last marks stay, and nothing opens yet.
    await putDeviceRecord(record([SET[0]!, { key: TABLET, name: "Tablet" }], 2));
    failRead.next = true;
    await inside.afterDeviceRemoved(PHONE);
    expect(connect).not.toHaveBeenCalled();
    // The read again (after 1 s) is good: the Phone's wallet opens, never the Tablet's.
    await vi.waitFor(() => expect(connect).toHaveBeenCalled(), { timeout: 4_000 });
    expect(connect.mock.calls.map(([config]) => config.provider), "only the wallet at home on the Phone").toEqual(["https://ark-main.test"]);
    expect(awayFrom("arkade:testnet")).toBe("Tablet");
  });

  it("with automatic wallets off, only the wallets start opens then open", async () => {
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { transport, automaticWallets: false });
    nodes.push(node);
    const inside = node as unknown as Inside;
    inside.ownDeviceKey = DESKTOP;
    await node.walletOps.loadWalletHomes();
    await node.walletOps.arkWallets.testnet.start();
    node.walletsStarted = true;
    const opened = vi.spyOn(node.walletOps, "openCameHome");

    await putDeviceRecord(record([SET[0]!], 2));
    await inside.afterDeviceRemoved(PHONE);
    expect(opened).toHaveBeenCalledWith(["arkade:testnet"]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(connect, "an Ark wallet start does not open").not.toHaveBeenCalled();

    // The Bitcoin source, a Lightning card and Fedimint open at start without automatic wallets: here too.
    const ops = node.walletOps;
    const spies = [vi.spyOn(ops.bitcoins.mainnet, "ensureReady").mockResolvedValue(undefined as never), vi.spyOn(ops.lightnings.mainnet, "recover").mockResolvedValue(undefined as never), vi.spyOn(ops.lightnings.mainnet, "ensureReady").mockResolvedValue(undefined as never), vi.spyOn(ops.fedimintWallets.mainnet, "ensureReady").mockResolvedValue(undefined as never)];
    const usdt = vi.spyOn(ops.usdtWallets.mainnet, "ensureReady").mockResolvedValue(undefined as never);
    ops.openCameHome(["bitcoin:mainnet", "lightning:mainnet", "fedimint:mainnet", "usdt:mainnet"]);
    await vi.waitFor(() => { for (const spy of spies) expect(spy).toHaveBeenCalled(); });
    expect(usdt).not.toHaveBeenCalled();
  });
});
