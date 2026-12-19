// covers: wallet.instances.first-run, app.idle
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORES, openDb, store, transact, wrap } from "../src/shared/idb";
import { ArkWallet } from "../src/engine/paymentAdapters/arkWallet";
import { BarkWallet } from "../src/engine/paymentAdapters/barkWallet";
import { SparkWallet } from "../src/engine/paymentAdapters/sparkWallet";
import { newDeviceKey, sealSeed } from "../src/engine/paymentAdapters/persistence";
import { walletKey } from "../src/engine/paymentAdapters/walletNetworks";

/*
 * Every profile gets default Ark, Bark and Spark wallets (the wallet setup). One that is empty and was never opened
 * (`quiet`) read its server every 10 s for as long as the app ran, and Bark and Spark loaded their WebAssembly at each
 * start for it. Quiet, Ark reads once as it opens, then only while the Wallet page is open, when its SDK's watcher
 * hears a coin, or when a payment needs it; Bark and Spark are not opened at all until the page or a payment asks.
 * Once it held something or its card was shown, it keeps the usual pace.
 */

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const stored = async (key: string) => await wrap<Record<string, unknown> | undefined>((await store(STORES.settings, "readonly")).get(key));
const save = async (key: string, value: object) => { await transact([STORES.settings], (s) => { s[STORES.settings].put(value, key); }); };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => queueMicrotask(resolve)); await vi.advanceTimersByTimeAsync(0); };

beforeEach(async () => {
  await openDb();
  await transact([STORES.settings], (s) => { s[STORES.settings].clear(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => { vi.useRealTimers(); });

/** A saved Mainnet Ark wallet, `quiet` or not, open on a fake adapter that counts its balance reads. */
async function ark(quiet: boolean) {
  const key = walletKey("arkWallet", "mainnet");
  const deviceKey = newDeviceKey();
  await save(key, { config: { network: "bitcoin", provider: "https://ark.example", explorer: "https://esplora.example", serverKey: "02", walletId: "w1" }, seed: await sealSeed(PHRASE, deviceKey), deviceKey, ...(quiet ? { quiet: true } : {}) });
  const wallet = new ArkWallet("mainnet", vi.fn());
  await wallet.start();
  const coins = { balance: 0 };
  const heard: (() => void)[] = [];
  const balances = vi.fn(async () => ({ balance: coins.balance, incoming: 0 }));
  const adapter = {
    config: { network: "bitcoin", provider: "https://ark.example" },
    address: async () => "ark1me", boardingAddress: async () => "bc1me", balances,
    expired: async () => ({ recoverable: 0, sweeping: 0, small: 0 }), expiresAt: async () => undefined,
    requestAddress: async () => "ark1fresh", dispose: async () => {},
    onReceived: async (received: () => void) => { heard.push(received); return () => {}; },
  };
  // As `unlock` leaves it: open, listening, read once.
  Object.assign(wallet, { adapter });
  (wallet as unknown as { hear?(a: unknown): void }).hear?.(adapter);
  await wallet.refresh();
  return { wallet, key, coins, heard, balances };
}

describe("a quiet default Ark wallet", () => {
  it("reads once as it opens, then not every 10 s; a wallet that is not quiet keeps its pace", async () => {
    const quiet = await ark(true);
    expect(quiet.balances).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(quiet.balances).toHaveBeenCalledTimes(1);
    await quiet.wallet.lock();

    const usual = await ark(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(usual.balances.mock.calls.length).toBeGreaterThanOrEqual(6);
    await usual.wallet.lock();
  });

  it("reads at the usual pace while the Wallet page is open, and stops when it closes; it stays quiet", async () => {
    const { wallet, key, balances } = await ark(true);
    wallet.shown(true);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(balances).toHaveBeenCalledTimes(1 + 4);
    wallet.shown(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(balances).toHaveBeenCalledTimes(5);
    expect((await stored(key))?.quiet).toBe(true);
    await wallet.lock();
  });

  it("a coin heard by the SDK's watcher is read; held, the wallet is quiet no more and keeps the usual pace", async () => {
    const { wallet, key, coins, heard, balances } = await ark(true);
    expect(heard).toHaveLength(1);
    coins.balance = 500;
    heard[0]();
    await settle();
    expect(balances).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect((await stored(key))?.quiet).toBeUndefined());
    await vi.advanceTimersByTimeAsync(30_500);
    expect(balances.mock.calls.length).toBeGreaterThanOrEqual(5);
    await wallet.lock();
  });

  it("its card shown on the Wallet page, or a payment target made, ends it for good", async () => {
    const shown = await ark(true);
    shown.wallet.shown(true, true);
    await vi.waitFor(async () => expect((await stored(shown.key))?.quiet).toBeUndefined());
    await shown.wallet.lock();

    const paid = await ark(true);
    expect((await paid.wallet.target()).address).toBe("ark1fresh");
    expect((await stored(paid.key))?.quiet).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_500);
    expect(paid.balances.mock.calls.length).toBeGreaterThanOrEqual(4);
    await paid.wallet.lock();
  });
});

describe.each(["bark", "spark"] as const)("a quiet default %s wallet", (kind) => {
  /**
   * A saved wallet of this kind, `quiet` or not (Bark on Mainnet; Spark on Testnet, where it needs no Breez key); its
   * SDK loader counts the times it is asked for.
   */
  async function quietOne(quiet: boolean) {
    const deviceKey = newDeviceKey();
    const seed = await sealSeed(PHRASE, deviceKey);
    const network = kind === "bark" ? "mainnet" : "testnet";
    const key = walletKey(kind === "bark" ? "barkWallet" : "sparkWallet", network);
    await save(key, kind === "bark"
      ? { config: { network: "bitcoin", provider: "https://ark.second.tech", explorer: "https://mempool.second.tech/api", serverKey: "02", walletId: "b1" }, seed, deviceKey, ...(quiet ? { quiet: true } : {}) }
      : { network: "regtest", seed, deviceKey, createdAt: 1, ...(quiet ? { quiet: true } : {}) });
    // The SDK never answers here: only whether it is asked for counts.
    const sdk = vi.fn(async (): Promise<never> => { throw new Error("no SDK in this test"); });
    const wallet = kind === "bark" ? new BarkWallet(network, vi.fn(), sdk) : new SparkWallet(network, vi.fn(), sdk);
    await wallet.start();
    return { wallet, sdk, key };
  }

  it("is not opened at start: its WebAssembly is not loaded; one that is not quiet is", async () => {
    const quiet = await quietOne(true);
    await quiet.wallet.ensureReady();
    expect(quiet.sdk).not.toHaveBeenCalled();
    expect(quiet.wallet.view).toMatchObject({ configured: true, locked: true, quiet: true });
    await quiet.wallet.stop();

    const usual = await quietOne(false);
    await usual.wallet.ensureReady();
    expect(usual.sdk).toHaveBeenCalled();
    await usual.wallet.stop();
  });

  it("opens while the Wallet page is open, and closes again with it, still quiet", async () => {
    const { wallet, sdk, key } = await quietOne(true);
    wallet.shown(true);
    await vi.waitFor(() => expect(sdk).toHaveBeenCalledTimes(1));
    // Open (as if its SDK had answered), the page closes: it is closed.
    const close = vi.fn(async () => {});
    Object.assign(wallet, { adapter: { dispose: close, close } });
    wallet.shown(false);
    await vi.waitFor(() => expect(wallet.adapter).toBeUndefined());
    expect(close).toHaveBeenCalledTimes(1);
    expect((await stored(key))?.quiet).toBe(true);
    await wallet.stop();
  });

  it("a payment target opens it, and it is quiet no more", async () => {
    const { wallet, sdk, key } = await quietOne(true);
    await expect(kind === "bark" ? (wallet as BarkWallet).target() : (wallet as SparkWallet).target(100)).rejects.toThrow();
    expect(sdk).toHaveBeenCalledTimes(1);
    expect((await stored(key))?.quiet).toBeUndefined();
    expect(wallet.view.quiet).toBeUndefined();
    await wallet.stop();
  });
});
