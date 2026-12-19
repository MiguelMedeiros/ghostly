import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WALLETS, WALLET_SETUP_VERSION, WalletSetup, upgraded, type WalletSetupHost } from "../src/engine/walletSetup";
import { WALLET_SETUP_TEST_KEY, defaultWalletsAllowed } from "../src/platform/walletSetupSwitch";
import type { WalletOffer, WalletSetupRecord, WalletType } from "../src/shared/types";
// covers: wallet.instances.first-run

/**
 * A profile's wallets as the setup sees them: offers per kind on Mainnet, creation that may fail, a stored record.
 * `made`: the wallets it has already (by hand, or from an earlier setup).
 */
function profile({ record, made = [], broken = [], unavailable = ["bitcoin"] }: { record?: WalletSetupRecord; made?: WalletType[]; broken?: WalletType[]; unavailable?: WalletType[] } = {}) {
  const state = { record, made: new Set<WalletType>(made), broken: new Set(broken), saves: 0 };
  const host: WalletSetupHost = {
    record: () => state.record,
    save: async (next) => { state.record = next; state.saves++; },
    offer: async (type): Promise<WalletOffer> => ({ type, network: "mainnet", available: !unavailable.includes(type), exists: state.made.has(type), ...(type === "bitcoin" ? { needs: "provider" as const } : {}) }),
    create: vi.fn(async (type: WalletType) => {
      if (state.broken.has(type)) throw new Error(`Could not create the Mainnet ${type} wallet: the server did not answer. Nothing was saved; try again.`);
      state.made.add(type);
      await setup.made(type, "mainnet");
    }),
    changed: vi.fn(),
  };
  const setup = new WalletSetup(host);
  return { setup, host, state };
}
const created = (host: WalletSetupHost) => (host.create as ReturnType<typeof vi.fn>).mock.calls.map(([type]) => type);

it("the default list is the one-click kinds; Spark only in builds with Breez access; never on-chain", async () => {
  expect(DEFAULT_WALLETS).toEqual(["cashu", "usdt", "arkade", "bark"]);
  vi.stubEnv("VITE_BREEZ_API_KEY", "client-key");
  try {
    vi.resetModules();
    const { WalletSetup: Setup, DEFAULT_WALLETS: withKey } = await import("../src/engine/walletSetup");
    expect(withKey).toEqual(["cashu", "usdt", "spark", "arkade", "bark"]);
    const fresh = profile(), existing = profile({ made: ["cashu"] });
    await new Setup(fresh.host).begin();
    await new Setup(existing.host).begin();
    expect(fresh.state.made.has("spark")).toBe(true);
    expect(created(existing.host)).toEqual(["usdt", "spark", "arkade", "bark"]);
  } finally { vi.unstubAllEnvs(); vi.resetModules(); }
});

describe("a profile's default Mainnet wallets", () => {
  it("a new profile gets Cashu, USDT, Ark and Bark on Mainnet, once; a second start makes and saves nothing", async () => {
    const { setup, host, state } = profile();
    await setup.begin();
    expect(created(host)).toEqual(["cashu", "usdt", "arkade", "bark"]);
    expect([...state.made]).toEqual(["cashu", "usdt", "arkade", "bark"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
    expect(setup.view()).toBeUndefined();
    const saves = state.saves;
    await setup.begin();
    expect(host.create).toHaveBeenCalledTimes(4);
    expect(state.saves).toBe(saves);
  });

  it("an existing profile (no record) with only Cashu gets the missing ones once, its Cashu left as it is", async () => {
    const { setup, host, state } = profile({ made: ["cashu"] });
    await setup.begin();
    expect(created(host)).toEqual(["usdt", "arkade", "bark"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
    await setup.begin();
    expect(host.create).toHaveBeenCalledTimes(3);
  });

  it("a profile set up before (no version) gets only what the list gained, Ark and Bark: never a kind it made or removed; on-chain leaves its list", async () => {
    // Set up under the first list: Cashu made, USDT made and removed since, on-chain waiting.
    const { setup, host, state } = profile({ record: { left: ["bitcoin"] }, made: ["cashu"] });
    await setup.begin();
    expect(created(host)).toEqual(["arkade", "bark"]);
    expect(state.made.has("usdt")).toBe(false);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
  });

  it("a profile set up before keeps what it still had to make and why it failed, and gets the new kinds after it", async () => {
    const reason = "Could not create the Mainnet usdt wallet: the server did not answer. Nothing was saved; try again.";
    const { setup, host, state } = profile({ record: { left: ["usdt", "bitcoin"], failed: { usdt: reason } }, made: ["cashu"], broken: ["usdt"] });
    await setup.begin();
    expect(created(host)).toEqual(["usdt", "arkade", "bark"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: ["usdt"], failed: { usdt: reason } });
    expect(setup.view()).toEqual({ running: false, failed: [{ type: "usdt", network: "mainnet", reason }] });
  });

  it("a removed Bark is not made again, at any later start", async () => {
    const { setup, host, state } = profile();
    await setup.begin();
    state.made.delete("bark"); // the person removed it
    await setup.begin();
    await setup.begin();
    expect(host.create).toHaveBeenCalledTimes(4);
    expect(state.made.has("bark")).toBe(false);
  });

  it("a record of this version or a newer one is not brought anywhere: nothing is added to it", async () => {
    for (const version of [WALLET_SETUP_VERSION, WALLET_SETUP_VERSION + 1]) {
      const { setup, host, state } = profile({ record: { version, left: [] } });
      await setup.begin();
      expect(host.create).not.toHaveBeenCalled();
      expect(state.saves).toBe(0);
    }
  });

  it("the record is written, at this version, before anything is tried, so a reload mid-setup does not start over", async () => {
    const { setup, host, state } = profile();
    (host.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => { expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [...DEFAULT_WALLETS] }); throw new Error("reload"); });
    await setup.begin();
    expect(state.record?.left).toContain("cashu");
    expect(state.record?.version).toBe(WALLET_SETUP_VERSION);
  });

  it("the app closed after making some: the next start goes on with the rest, and makes none twice", async () => {
    const { host, state } = profile({ made: ["cashu"] });
    // USDT is made; Ark is made too, but the app closes before the setup hears so.
    (host.create as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async (type: WalletType) => { state.made.add(type); await first.made(type, "mainnet"); })
      .mockImplementationOnce(async (type: WalletType) => { state.made.add(type); await new Promise(() => {}); });
    const first = new WalletSetup(host);
    void first.begin();
    await vi.waitFor(() => expect(created(host)).toEqual(["usdt", "arkade"]));
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: ["arkade", "bark"] });

    // The next start: a new setup on what was stored.
    (host.create as ReturnType<typeof vi.fn>).mockClear();
    (host.create as ReturnType<typeof vi.fn>).mockImplementation(async (type: WalletType) => { state.made.add(type); await again.made(type, "mainnet"); });
    const again = new WalletSetup(host);
    await again.begin();
    expect(created(host)).toEqual(["bark"]);
    expect([...state.made].sort()).toEqual(["arkade", "bark", "cashu", "usdt"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
  });

  it("a kind that fails keeps its reason for the Wallet page, does not stop the others, is retried quietly at the next start, and on request", async () => {
    const { setup, host, state } = profile({ broken: ["usdt"] });
    await setup.begin();
    expect([...state.made]).toEqual(["cashu", "arkade", "bark"]);
    expect(setup.view()).toEqual({ running: false, failed: [{ type: "usdt", network: "mainnet", reason: expect.stringContaining("did not answer") }] });
    // Next start, the server still down: tried once more, the others not again.
    await setup.begin();
    expect(created(host)).toEqual(["cashu", "usdt", "arkade", "bark", "usdt"]);
    // Back up: Try again makes it, and the failure is gone.
    state.broken.clear();
    await setup.run("usdt");
    expect(state.made.has("usdt")).toBe(true);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
    expect(setup.view()).toBeUndefined();
  });

  it("while it runs the page hears so; a second run joins the first", async () => {
    const { setup, host } = profile();
    let release!: () => void;
    (host.create as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = setup.begin();
    await vi.waitFor(() => expect(setup.view()?.running).toBe(true));
    const second = setup.run();
    release();
    await Promise.all([first, second]);
    expect(host.create).toHaveBeenCalledTimes(4);
    expect(setup.view()).toBeUndefined();
  });

  it("a kind made by hand, or skipped, is not made by the setup", async () => {
    const { setup, host, state } = profile({ broken: ["cashu", "usdt", "arkade", "bark"] });
    await setup.begin();
    await setup.made("cashu", "mainnet");
    await setup.made("usdt", "testnet"); // another network: still left
    await setup.dismiss("usdt");
    await setup.dismiss("arkade");
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: ["bark"], failed: { bark: expect.stringContaining("did not answer") } });
    state.broken.clear();
    await setup.begin();
    expect(created(host).slice(4)).toEqual(["bark"]);
  });

  it("a kind already there (made in the meantime) is dropped without a second one", async () => {
    const { setup, host, state } = profile();
    state.made.add("cashu");
    await setup.begin();
    expect(created(host)).toEqual(["usdt", "arkade", "bark"]);
  });

  it("on-chain is never made by itself, even where Mainnet makes one in one click", async () => {
    const { setup, host, state } = profile({ unavailable: [] });
    host.offer = async (type) => ({ type, network: "mainnet", available: true, exists: state.made.has(type) });
    await setup.begin();
    expect(state.made.has("bitcoin")).toBe(false);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
  });
});

describe("a default wallet the person removes is remembered, and never made again", () => {
  it("no record (a profile from before the setup, or a CLI one): its Mainnet Cashu removed, USDT kept, gets Ark and Bark, never Cashu", async () => {
    const { setup, host, state } = profile({ made: ["usdt"] });
    await setup.removed("cashu", "mainnet");
    expect(state.record).toEqual({ version: 0, left: [], removed: ["cashu"] });
    await setup.begin();
    expect(created(host)).toEqual(["arkade", "bark"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [], removed: ["cashu"] });
    await setup.begin();
    expect(host.create).toHaveBeenCalledTimes(2);
  });

  it("a record from the first list (no version) whose hand-made Mainnet Bark was removed gets Ark only", async () => {
    const { setup, host, state } = profile({ record: { left: [] }, made: ["cashu", "usdt"] });
    await setup.removed("bark", "mainnet");
    expect(state.record).toEqual({ left: [], removed: ["bark"] });
    await setup.begin();
    expect(created(host)).toEqual(["arkade"]);
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [], removed: ["bark"] });
  });

  it("a Bark removed now is not made at the next start, nor by a later list that adds Bark again", async () => {
    const { setup, host, state } = profile();
    await setup.begin();
    state.made.delete("bark");
    await setup.removed("bark", "mainnet");
    await setup.begin();
    expect(host.create).toHaveBeenCalledTimes(4);
    const later = upgraded(state.record, WALLET_SETUP_VERSION + 1, { [WALLET_SETUP_VERSION + 1]: ["bark", "usdt"] });
    expect(later).toEqual({ version: WALLET_SETUP_VERSION + 1, left: ["usdt"], removed: ["bark"] });
  });

  it("a kind left to make (it failed) and then removed by hand leaves the list, its reason too; a run makes nothing of it", async () => {
    const { setup, host, state } = profile({ record: { version: WALLET_SETUP_VERSION, left: ["bark", "arkade"], failed: { bark: "down", arkade: "down" } } });
    await setup.removed("bark", "mainnet");
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: ["arkade"], removed: ["bark"], failed: { arkade: "down" } });
    await setup.run("bark");
    expect(host.create).not.toHaveBeenCalled();
    // A list that names a removed kind anyway: skipped all the same.
    state.record = { version: WALLET_SETUP_VERSION, left: ["bark"], removed: ["bark"] };
    await setup.run();
    expect(host.create).not.toHaveBeenCalled();
  });

  it("a Testnet wallet, a Lightning card or an on-chain wallet removed writes nothing; a second removal adds nothing", async () => {
    const { setup, state } = profile();
    await setup.removed("cashu", "testnet");
    await setup.removed("lightning", "mainnet");
    await setup.removed("bitcoin", "mainnet");
    expect(state.record).toBeUndefined();
    await setup.removed("usdt", "mainnet");
    const saves = state.saves;
    await setup.removed("usdt", "mainnet");
    expect(state.saves).toBe(saves);
    expect(state.record).toEqual({ version: 0, left: [], removed: ["usdt"] });
  });
});

describe("the kind being made now, for the Wallet page's rows", () => {
  /** What the page had heard last when each `create` began, and the view then. */
  function watched(options: Parameters<typeof profile>[0] = {}) {
    const p = profile(options);
    const heard: (WalletType | undefined)[] = [];
    const atCreate: (WalletType | undefined)[] = [];
    const views: ReturnType<WalletSetup["view"]>[] = [];
    (p.host.changed as ReturnType<typeof vi.fn>).mockImplementation(() => { heard.push(p.setup.view()?.making); });
    const make = p.host.create;
    p.host.create = async (type: WalletType) => { atCreate.push(heard.at(-1)); views.push(p.setup.view()); return make(type); };
    return { ...p, heard, atCreate, views };
  }

  it("names each kind while it is made, in turn, the page hearing of it first; none at the end", async () => {
    const { setup, state, heard, atCreate } = watched();
    await setup.begin();
    expect(atCreate).toEqual(["cashu", "usdt", "arkade", "bark"]);
    expect(heard.at(-1)).toBeUndefined();
    expect(setup.view()).toBeUndefined();
    expect(state.record).toEqual({ version: WALLET_SETUP_VERSION, left: [] });
  });

  it("a kind that failed is not named any more while the run makes the next ones, nor once it has ended", async () => {
    const { setup, views } = watched({ broken: ["cashu", "bark"] });
    await setup.begin();
    // While Bark is made, Cashu's row is there with its reason, and Bark is the kind named.
    expect(views.at(-1)).toMatchObject({ running: true, making: "bark", failed: [{ type: "cashu" }] });
    expect(views.map((view) => view?.making)).toEqual(["cashu", "usdt", "arkade", "bark"]);
    const after = setup.view();
    expect(after?.running).toBe(false);
    expect(after?.failed.map((f) => f.type)).toEqual(["cashu", "bark"]);
    expect(after).not.toHaveProperty("making");
  });

  it("a Try again names its kind while it is made, and not after it fails again", async () => {
    const { setup, atCreate } = watched({ record: { version: WALLET_SETUP_VERSION, left: ["cashu"], failed: { cashu: "Could not reach mint.example" } }, broken: ["cashu"] });
    await setup.run("cashu");
    expect(atCreate).toEqual(["cashu"]);
    expect(setup.view()).toEqual({ running: false, failed: [{ type: "cashu", network: "mainnet", reason: expect.stringContaining("Could not create") }] });
  });

  it("is never stored: no save holds it, and a restart in the middle of a run names no kind", async () => {
    const p = profile({ record: { version: WALLET_SETUP_VERSION, left: ["cashu", "usdt"], failed: { usdt: "Could not reach rpc.example" } } });
    const saved: WalletSetupRecord[] = [];
    const save = p.host.save;
    p.host.save = async (next) => { saved.push(structuredClone(next)); await save(next); };
    let release: () => void = () => {};
    const make = p.host.create;
    let held = false;
    p.host.create = async (type: WalletType) => {
      if (!held) { held = true; await new Promise<void>((resolve) => { release = resolve; }); }
      return make(type);
    };
    const run = p.setup.begin();
    await vi.waitFor(() => expect(p.setup.view()?.making).toBe("cashu"));
    // The app restarts here: a new setup over the same stored record.
    const restarted = new WalletSetup(p.host);
    expect(restarted.view()).toEqual({ running: false, failed: [{ type: "usdt", network: "mainnet", reason: "Could not reach rpc.example" }] });
    release();
    await run;
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.every((record) => !("making" in record))).toBe(true);
    expect(JSON.stringify(p.state.record)).not.toContain("making");
  });
});

describe("where the setup runs", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const webdriver = (on: boolean) => vi.stubGlobal("navigator", { webdriver: on });

  it("in the apps, not in an automated browser or a test build; the test switch wins", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
    webdriver(false);
    expect(await defaultWalletsAllowed()()).toBe(true);
    expect(await defaultWalletsAllowed(() => true)()).toBe(false);
    expect(await defaultWalletsAllowed(async () => { throw new Error("no Tauri"); })()).toBe(false);
    webdriver(true);
    expect(await defaultWalletsAllowed()()).toBe(false);
    localStorage.setItem(WALLET_SETUP_TEST_KEY, "on");
    expect(await defaultWalletsAllowed(() => true)()).toBe(true);
    webdriver(false);
    localStorage.setItem(WALLET_SETUP_TEST_KEY, "off");
    expect(await defaultWalletsAllowed()()).toBe(false);
  });
});
