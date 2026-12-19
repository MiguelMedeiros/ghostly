// covers: app.offline-switch, app.idle, wallet.ark.create, wallet.bark.create, wallet.spark.create, wallet.usdt.create
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { ArkWallet } from "../src/engine/paymentAdapters/arkWallet";
import { BarkWallet } from "../src/engine/paymentAdapters/barkWallet";
import { SparkWallet } from "../src/engine/paymentAdapters/sparkWallet";
import { UsdtWallet } from "../src/engine/paymentAdapters/usdtWallet";
import { lazyArkWallet, lazyBarkWallet, lazySparkWallet, lazyUsdtWallet } from "../src/engine/paymentAdapters/lazyWallet";
import { WalletPace } from "../src/engine/paymentAdapters/walletPace";

/*
 * Every profile has its Ark, Bark, Spark and USDT wallets, each reading its server every 8-10 s. They did so with
 * Ghostly's network switch off and with the window hidden too. Now a timer that comes due then asks nothing and waits
 * for the app to be back: the engine's `wake` (the window shown again) and the switch turned on read each such wallet
 * once, then the usual pace goes on. A read under way when the window goes away ends as usual.
 */

const HOUR = 3_600_000;
const server = { reads: 0, balance: 1_000, up: true, hold: undefined as Promise<void> | undefined };
const read = async <T>(value: () => T) => { server.reads++; if (server.hold) await server.hold; if (!server.up) throw new Error("server unavailable"); return value(); };
const answer = async <T>(value: T) => value;

type Wallet = ArkWallet | BarkWallet | SparkWallet | UsdtWallet;
interface Kind { name: string; pace: number; wallet: (pace: WalletPace) => Wallet; balance: (wallet: Wallet) => number; connect: (wallet: Wallet) => string }

const kinds: Kind[] = [
  {
    name: "Ark", pace: 10_000,
    wallet: (pace) => Object.assign(new ArkWallet("testnet", vi.fn(), pace), { adapter: {
      config: { network: "mutinynet", provider: "http://127.0.0.1:7070" },
      address: async () => "tark1me", boardingAddress: async () => "tb1me",
      balances: () => read(() => ({ balance: server.balance, incoming: 0 })),
      expired: () => answer({ recoverable: 0, sweeping: 0, small: 0 }),
      dispose: async () => {},
    } }),
    balance: (wallet) => (wallet as ArkWallet).view.balance,
    connect: (wallet) => { Object.assign(wallet, { adapter: undefined, saved: { deviceKey: "key", config: {}, seed: {} } }); return "unlock"; },
  },
  {
    name: "Bark", pace: 10_000,
    wallet: (pace) => Object.assign(new BarkWallet("testnet", vi.fn(), undefined, pace), { lastMaintenance: Infinity, adapter: {
      config: { network: "signet", provider: "http://127.0.0.1:3535" },
      address: async () => "tark1me", onchainAddress: async () => "tb1me",
      sync: () => answer(undefined),
      balance: () => read(() => ({ spendableSats: server.balance, pendingInRoundSats: 0, pendingBoardSats: 0, pendingLightningSendSats: 0, claimableLightningReceiveSats: 0, pendingExitSats: 0 })),
      onchainBalance: () => answer({ totalSats: 0 }), expiry: () => answer(undefined),
      dispose: async () => {},
    } }),
    balance: (wallet) => (wallet as BarkWallet).view.balance,
    connect: (wallet) => { Object.assign(wallet, { adapter: undefined, saved: { config: {} } }); return "open"; },
  },
  {
    name: "Spark", pace: 10_000,
    wallet: (pace) => Object.assign(new SparkWallet("testnet", vi.fn(), undefined, pace), { adapter: {
      address: async () => "sparkrt1me",
      balance: () => read(() => server.balance), history: () => answer([]),
      close: async () => {},
    } }),
    balance: (wallet) => (wallet as SparkWallet).view.balance,
    connect: (wallet) => { Object.assign(wallet, { adapter: undefined, saved: { network: "regtest" } }); return "open"; },
  },
  {
    name: "USDT", pace: 8_000,
    wallet: (pace) => Object.assign(new UsdtWallet("testnet", vi.fn(), pace), { adapter: {
      config: { network: "sepolia", chainId: 11155111, provider: "http://127.0.0.1:8545", token: "0x1111111111111111111111111111111111111111", decimals: 6 },
      address: async () => "0xme",
      balances: () => read(() => ({ balance: String(server.balance), gasBalance: "0" })),
      dispose: async () => {},
    } }),
    balance: (wallet) => Number((wallet as UsdtWallet).view.balance),
    connect: (wallet) => { Object.assign(wallet, { adapter: undefined, saved: { deviceKey: "key", config: {}, seed: {} } }); return "unlock"; },
  },
];

/** The engine's two conditions: the network switch, and the window shown. */
const app = { online: true, hidden: false };
const newPace = () => new WalletPace(() => app.online && !app.hidden);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  Object.assign(server, { reads: 0, balance: 1_000, up: true, hold: undefined });
  Object.assign(app, { online: true, hidden: false });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe.each(kinds)("$name", ({ wallet: make, pace: every, balance, connect }) => {
  it("reads nothing while the network switch is off, then once when it is on again, then at its pace", async () => {
    const pace = newPace();
    const wallet = make(pace);
    await wallet.refresh();
    expect(server.reads).toBe(1);
    app.online = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.reads, "an hour off").toBe(1);
    // A wake with the switch still off (the window shown, the device online) asks nothing either.
    wallet.wake();
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads).toBe(1);
    app.online = true;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads, "one catch-up read").toBe(2);
    await vi.advanceTimersByTimeAsync(every * 3);
    expect(server.reads, "back at its pace").toBe(5);
    await wallet.lock();
  });

  it("ends the read under way when the window goes away, then reads nothing until it is back", async () => {
    const pace = newPace();
    const wallet = make(pace);
    let release!: () => void;
    server.hold = new Promise((resolve) => { release = resolve; });
    const first = wallet.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads).toBe(1);
    app.hidden = true;
    server.balance = 1_500;
    release(); server.hold = undefined;
    await first;
    expect(balance(wallet), "the read under way ended as usual").toBe(1_500);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.reads, "an hour hidden").toBe(1);
    app.hidden = false;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads).toBe(2);
    await vi.advanceTimersByTimeAsync(every * 2);
    expect(server.reads).toBe(4);
    await wallet.lock();
  });

  it("sees a payment that came in while the window was hidden at the catch-up read", async () => {
    const pace = newPace();
    const wallet = make(pace);
    await wallet.refresh();
    app.hidden = true;
    await vi.advanceTimersByTimeAsync(every * 5);
    server.balance += 21_000;
    await vi.advanceTimersByTimeAsync(every * 5);
    expect(balance(wallet)).toBe(1_000);
    app.hidden = false;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(balance(wallet)).toBe(22_000);
    await wallet.lock();
  });

  it("keeps one timer after five hide-and-show rounds", async () => {
    const pace = newPace();
    const wallet = make(pace);
    await wallet.refresh();
    for (let round = 0; round < 5; round++) {
      app.hidden = true;
      await vi.advanceTimersByTimeAsync(every * 3);
      app.hidden = false;
      pace.catchUp();
      // A wake again at once (focus right after the tab came back) reads nothing more.
      pace.catchUp();
      wallet.wake();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(server.reads, "the first read and one per return").toBe(6);
    server.reads = 0;
    await vi.advanceTimersByTimeAsync(every * 10);
    expect(server.reads, "one timer: ten reads in ten paces").toBe(10);
    await wallet.lock();
  });

  it("a read asked for while hidden (the wallet page's refresh) still reads, and leaves one timer", async () => {
    const pace = newPace();
    const wallet = make(pace);
    await wallet.refresh();
    app.hidden = true;
    await vi.advanceTimersByTimeAsync(every * 2);
    await wallet.refresh();
    expect(server.reads).toBe(2);
    await vi.advanceTimersByTimeAsync(every * 2);
    expect(server.reads).toBe(2);
    app.hidden = false;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(every * 3);
    expect(server.reads, "one catch-up read, then one per pace").toBe(6);
    await wallet.lock();
  });

  it("does not read after it is closed, even with a read owed from while hidden", async () => {
    const pace = newPace();
    const wallet = make(pace);
    await wallet.refresh();
    app.hidden = true;
    await vi.advanceTimersByTimeAsync(every * 2);
    await wallet.lock();
    app.hidden = false;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.reads).toBe(1);
  });

  it("does not try to connect again while the switch is off, and once when it is on; a stopped wallet never", async () => {
    const pace = newPace();
    const wallet = make(pace);
    const opens = vi.spyOn(wallet as unknown as Record<string, () => Promise<void>>, connect(wallet)).mockRejectedValue(new Error("server unavailable"));
    await wallet.ensureReady();
    expect(opens).toHaveBeenCalledTimes(1);
    app.online = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(opens).toHaveBeenCalledTimes(1);
    app.online = true;
    wallet.wake();
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(opens, "one try, not one from the wake and one from the catch-up").toHaveBeenCalledTimes(2);
    app.online = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    await wallet.stop();
    app.online = true;
    pace.catchUp();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(opens).toHaveBeenCalledTimes(2);
  });
});

it("a wallet made outside an engine (the CLI's tools, tests) keeps its pace: no window to be hidden", async () => {
  const wallet = kinds[0].wallet(new WalletPace());
  await wallet.refresh();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(server.reads).toBe(11);
  await wallet.lock();
});

describe("the engine", () => {
  const nodes: GhostlyNode[] = [];
  afterEach(async () => { for (const node of nodes.splice(0)) await node.shutdown().catch(() => {}); });
  const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
  const engine = (options: ConstructorParameters<typeof GhostlyNode>[1] = {}) => {
    const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onAttention: vi.fn() }, { transport: fixture, automaticWallets: false, enableAppCompanion: false, ...options });
    nodes.push(node);
    return node;
  };

  it("lets the wallets ask with the network switch on and the window shown; the CLI has no window", () => {
    const page = { hidden: false };
    const node = engine({ pageHidden: () => page.hidden });
    const pace = node.walletOps.walletPace;
    node.settings = { ...node.settings, online: true };
    expect(pace.allowed()).toBe(true);
    page.hidden = true;
    expect(pace.allowed()).toBe(false);
    page.hidden = false;
    node.settings = { ...node.settings, online: false };
    expect(pace.allowed()).toBe(false);
    const cli = engine();
    cli.settings = { ...cli.settings, online: true };
    expect(cli.walletOps.walletPace.allowed()).toBe(true);
  });

  it("hands its pace to each wallet it makes", async () => {
    const pace = new WalletPace();
    for (const lazy of [lazyArkWallet("testnet", vi.fn(), pace), lazyBarkWallet("testnet", vi.fn(), pace), lazySparkWallet("testnet", vi.fn(), pace), lazyUsdtWallet("testnet", vi.fn(), pace)]) {
      // None saved: its class loads with a first call, here one it refuses before anything changes.
      await (lazy as unknown as { exportBackup(password: string): Promise<string> }).exportBackup("short").catch(() => {});
      expect((lazy as unknown as { pace: WalletPace }).pace).toBe(pace);
    }
  });

  it("reads each wallet once when the window is shown again (wake), and when the switch goes on", async () => {
    const page = { hidden: false };
    const node = engine({ pageHidden: () => page.hidden });
    node.settings = { ...node.settings, online: true };
    const pace = node.walletOps.walletPace;
    const wallets = kinds.map((kind) => kind.wallet(pace));
    for (const wallet of wallets) await wallet.refresh();
    expect(server.reads).toBe(4);
    page.hidden = true;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.reads, "an hour hidden").toBe(4);
    page.hidden = false;
    node.wake({ returned: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads, "one read per wallet").toBe(8);
    node.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads, "a second wake right after: nothing owed").toBe(8);

    node.settings = { ...node.settings, online: false };
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.reads, "an hour with the switch off").toBe(8);
    const catchUp = vi.spyOn(pace, "catchUp");
    // Turned on: the settings path catches up (here as `updateSettings` does once `online` changed).
    await node.updateSettings({ settings: { online: true } }).catch(() => {});
    expect(catchUp).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.reads, "one read per wallet").toBe(12);
    for (const wallet of wallets) await wallet.lock();
  });
});
