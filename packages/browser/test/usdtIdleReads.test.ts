// covers: wallet.usdt.create, app.idle
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { USDT_IDLE_MS, UsdtWallet } from "../src/engine/paymentAdapters/usdtWallet";

/*
 * Every new profile has a Mainnet USDT wallet, and it read its balance every 8 s for as long as the app ran, whatever
 * page was shown: about 11,000 reads a day per open app against the public RPC every new profile shares, for a zero
 * balance nobody looked at. Now it reads every 8 s only while the Wallet page is open or a USDT receipt waits for the
 * chain; otherwise twice as late after each read, up to 5 minutes. The page opening, or a receipt frame, reads at once.
 */

const HOUR = 3_600_000;
const rpc = { reads: 0 };
const watch = { on: false };

const adapter = () => ({
  config: { network: "sepolia", chainId: 11155111, provider: "http://127.0.0.1:8545", token: "0x1111111111111111111111111111111111111111", decimals: 6 },
  address: async () => "0xme",
  balances: async () => { rpc.reads++; return { balance: "0", gasBalance: "0" }; },
  dispose: async () => {},
});

function usdtWallet() {
  const wallet = new UsdtWallet("testnet", vi.fn(), undefined, () => watch.on);
  Object.assign(wallet, { adapter: adapter() });
  return wallet;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); rpc.reads = 0; watch.on = false; });
afterEach(() => { vi.useRealTimers(); });

it("unwatched, reads twice as late after each read, up to 5 minutes", async () => {
  const wallet = usdtWallet();
  await wallet.refresh();
  await vi.advanceTimersByTimeAsync(HOUR);
  // 8 s, 16 s… 256 s, then every 5 min: 450 reads an hour at the fixed 8 s.
  expect(rpc.reads).toBeLessThanOrEqual(20);
  rpc.reads = 0;
  await vi.advanceTimersByTimeAsync(USDT_IDLE_MS);
  expect(rpc.reads).toBe(1);
  await wallet.lock();
});

it("watched (the Wallet page open, a receipt waiting), reads every 8 s; unwatched again, backs off again", async () => {
  const wallet = usdtWallet();
  watch.on = true;
  await wallet.refresh();
  await vi.advanceTimersByTimeAsync(80_000);
  expect(rpc.reads).toBe(11);
  watch.on = false;
  rpc.reads = 0;
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(rpc.reads).toBeLessThanOrEqual(20);
  await wallet.lock();
});

it("hurried (the page opening, a receipt frame), reads at once, not at the end of its idle wait", async () => {
  const wallet = usdtWallet();
  await wallet.refresh();
  await vi.advanceTimersByTimeAsync(HOUR);
  watch.on = true;
  rpc.reads = 0;
  wallet.hurry();
  await vi.advanceTimersByTimeAsync(0);
  expect(rpc.reads).toBe(1);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(rpc.reads).toBe(2);
  await wallet.lock();
});

it("the engine: the Wallet page or a waiting USDT receipt keeps the 8 s pace; nothing does not", async () => {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { automaticWallets: false });
  const ops = node["walletOps"] as unknown as { walletPage(page: { open: boolean }): void };
  const desk = node["desk"] as unknown as { usdtReceiptWaiting(network: string): boolean };
  const waiting = vi.spyOn(desk, "usdtReceiptWaiting").mockReturnValue(false);
  const wallet = node.usdtWallets.testnet;
  // None saved: its class loads with a first call (lazyWallet.ts), here one it refuses before anything changes.
  await wallet.exportBackup("short").catch(() => {});
  Object.assign(wallet, { adapter: adapter() });
  await wallet.refresh();
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(rpc.reads, "home screen, nothing waiting").toBeLessThanOrEqual(20);

  rpc.reads = 0;
  ops.walletPage({ open: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(rpc.reads, "read as the page opens").toBe(1);
  await vi.advanceTimersByTimeAsync(80_000);
  expect(rpc.reads).toBe(11);

  ops.walletPage({ open: false });
  waiting.mockReturnValue(true);
  rpc.reads = 0;
  await vi.advanceTimersByTimeAsync(80_000);
  expect(rpc.reads, "a receipt waits").toBe(10);
  expect(waiting).toHaveBeenCalledWith("testnet");
  await node.shutdown();
});

it("a USDT receipt waits while one of its network came in and its chain has not said", () => {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { automaticWallets: false });
  const desk = node["desk"] as unknown as { usdtReceiptWaiting(network: string): boolean; payments: Map<string, object> };
  const receipt = { id: "p1", linkId: "l1", kind: "payment", direction: "in", amount: 1, unit: "testusdt", state: "pending", createdAt: 1, txid: `0x${"a".repeat(64)}`, target: { method: "usdt", network: "sepolia" } };
  expect(desk.usdtReceiptWaiting("testnet")).toBe(false);
  desk.payments.set("p1", receipt);
  expect(desk.usdtReceiptWaiting("testnet")).toBe(true);
  expect(desk.usdtReceiptWaiting("mainnet")).toBe(false);
  desk.payments.set("p1", { ...receipt, state: "settled" });
  expect(desk.usdtReceiptWaiting("testnet")).toBe(false);
  desk.payments.set("p1", { ...receipt, direction: "out" });
  expect(desk.usdtReceiptWaiting("testnet")).toBe(false);
});
