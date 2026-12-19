import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, type PkarrTransport } from "@ghostly/core";
import { GhostlyNode } from "../src/engine/node";
// covers: devices.enroll

/*
 * The engine's side of adding a device (WISP 06): what it refuses to give up as a standby, and how it stops when
 * another device took the turn while it ran. Nothing leaves the process.
 */

const transport: PkarrTransport = {
  publish: async () => {}, publishPayload: async () => {}, resolve: async () => null, describe: () => ({ protocol: "none", relays: [] }),
  turnRead: async () => [], turnPut: async () => [],
};
const nodes: GhostlyNode[] = [];
function node() {
  const events = { onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onDeviceGate: vi.fn() };
  const made = new GhostlyNode(events, { transport, automaticWallets: false });
  nodes.push(made);
  return { node: made, events, inner: made as unknown as Record<string, unknown> };
}
afterEach(() => { nodes.splice(0); vi.restoreAllMocks(); });

describe("a running active device that another device replaced", () => {
  it("stops without a goodbye to any contact and publishes nothing more", async () => {
    const { node: n, events, inner } = node();
    const link = { depart: vi.fn(), stop: vi.fn(async () => {}) };
    (inner.links as Map<string, unknown>).set("chat-1", { stored: { id: "chat-1" }, link });
    const emit = vi.spyOn(inner as unknown as { emitState(): void }, "emitState");
    await (inner as unknown as { stopReplaced(view: unknown): Promise<void> }).stopReplaced({ state: "superseded", activeDevice: "Phone" });
    expect(events.onDeviceGate).toHaveBeenCalledWith({ state: "superseded", activeDevice: "Phone" });
    expect(link.depart).not.toHaveBeenCalled();
    // Stopped without announcing: no departure in the link's packets either.
    expect(link.stop).toHaveBeenCalledWith(false);
    // The pages hear nothing more of this engine.
    (inner as unknown as { emitState(): void }).emitState();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(events.onState).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalled();
    // A later stop (the page going away) stays quiet too.
    await n.shutdown();
    expect(link.depart).not.toHaveBeenCalled();
  });

  it("an ordinary stop still says goodbye", async () => {
    const { node: n, inner } = node();
    const link = { depart: vi.fn(), stop: vi.fn(async () => {}) };
    (inner.links as Map<string, unknown>).set("chat-1", { stored: { id: "chat-1" }, link });
    await n.shutdown();
    expect(link.depart).toHaveBeenCalled();
    expect(link.stop).toHaveBeenCalledWith(true);
  });
});

describe("joining a profile in place of the one this device runs", () => {
  const refuse = async (setup: (inner: Record<string, unknown>) => void, reason = "in-use") => {
    const { node: n, inner } = node();
    (inner as { settings: { online: boolean } }).settings.online = true;
    inner.walletsStarted = true;
    setup(inner);
    await expect(n.deviceEnrollJoin({ code: "ghostly1zx", name: "Phone" })).rejects.toThrow(new RegExp(`^enroll-${reason}:`));
  };

  it("is refused when that profile holds an identity, money, a payment, or a wallet with keys of its own", async () => {
    const view = (patch: Record<string, unknown>) => (inner: Record<string, unknown>) => { inner.walletView = { mints: [], balance: 0, history: [], feesPaid: 0, ...patch }; };
    await refuse((inner) => { vi.spyOn((inner.identities as { views(): unknown[] }), "views").mockReturnValue([{ id: "x" }]); });
    await refuse(view({ balance: 5 }));
    await refuse(view({ history: [{ id: "p" }] }));
    await refuse(view({ wallets: [{ id: "w", type: "ark", network: "testnet", config: {} }] }));
    // A Lightning card of a source of the person's own (a node, NWC), or the Cashu card of Testnet: not what setup makes.
    await refuse(view({ wallets: [{ id: "lightning:mainnet:nwc", type: "lightning", network: "mainnet", config: { providerId: "nwc" }, card: "nwc" }] }));
    await refuse(view({ wallets: [{ id: "lightning:testnet:cashu", type: "lightning", network: "testnet", config: { providerId: "cashu-mint" }, card: "cashu" }] }));
    await refuse(view({ networks: { mainnet: { balance: 0, history: [{ id: "p" }] }, testnet: { balance: 0, history: [] } } }));
    await refuse((inner) => { (inner.links as Map<string, unknown>).set("chat", { stored: { id: "chat", seedB64: createIdentity().seedB64 } }); });
  });

  it("is refused when the wallets a new profile gets by itself hold or wait for money, or were not read yet", async () => {
    const wallets = [{ id: "c", type: "cashu", network: "mainnet", config: {} }, { id: "u", type: "usdt", network: "mainnet", config: {} }];
    const net = (patch: Record<string, unknown>) => ({ mints: [], balance: 0, history: [], ...patch });
    const mainnet = (patch: Record<string, unknown>) => (inner: Record<string, unknown>) => {
      inner.walletView = { ...net(patch), feesPaid: 0, wallets, networks: { mainnet: net(patch), testnet: net({}) } };
    };
    const usdt = (patch: Record<string, unknown>) => ({ usdt: { configured: true, locked: false, read: true, balance: "0", gasBalance: "0", ...patch } });
    await refuse(mainnet(usdt({ balance: "25.0" })));
    await refuse(mainnet(usdt({ gasBalance: "0.01" })));
    await refuse(mainnet(usdt({ read: undefined })), "loading");
    await refuse(mainnet(usdt({ locked: true, read: undefined })), "loading");
    // Money it holds counts before what it has not read.
    await refuse(mainnet({ ...usdt({ read: undefined }), setAside: 1 }));
    await refuse(mainnet({ setAside: 1000 }));
    await refuse(mainnet({ unconfirmed: 1000 }));
    await refuse(mainnet({ openSwaps: 1, swapsAmount: 1000 }));
    await refuse(mainnet({ awaiting: [{ type: "cashu", kind: "paid", amount: 2100 }] }));
    await refuse((inner) => { inner.walletView = { ...net({}), feesPaid: 0, wallets, intents: [{ id: "r1", state: "unknown" }] }; });
    // Before the wallets were read, the view says nothing about them.
    await refuse((inner) => { inner.walletsStarted = false; inner.walletView = { ...net({}), feesPaid: 0, wallets }; }, "loading");
  });

  it("is refused when the default Ark or Bark wallet holds or waits for money, was not read yet, or is an Ark wallet sealed with a password", async () => {
    const wallets = ["cashu", "usdt", "arkade", "bark"].map((type) => ({ id: `${type}:mainnet`, type, network: "mainnet", config: {} }));
    const empty = { ark: { configured: true, locked: false, read: true, automatic: true, balance: 0 }, bark: { configured: true, locked: false, read: true, balance: 0 } };
    const net = (patch: Record<string, unknown>) => ({ mints: [], balance: 0, history: [], ...empty, ...patch });
    const mainnet = (patch: Record<string, unknown>) => (inner: Record<string, unknown>) => {
      inner.walletView = { ...net(patch), feesPaid: 0, wallets, networks: { mainnet: net(patch), testnet: { mints: [], balance: 0, history: [] } } };
    };
    await refuse(mainnet({ ark: { ...empty.ark, balance: 5000 } }));
    await refuse(mainnet({ ark: { ...empty.ark, incoming: 5000 } }));
    await refuse(mainnet({ ark: { ...empty.ark, recoverable: 330 } }));
    await refuse(mainnet({ ark: { ...empty.ark, automatic: false, locked: true, read: undefined } }));
    await refuse(mainnet({ bark: { ...empty.bark, pending: 2000 } }));
    await refuse(mainnet({ bark: { ...empty.bark, onchain: 2000 } }));
    await refuse(mainnet({ ark: { ...empty.ark, read: undefined } }), "loading");
    await refuse(mainnet({ bark: { ...empty.bark, locked: true, read: undefined } }), "loading");
  });

  it("is not refused for the default Ark and Bark wallets, empty and read; a Spark wallet counts only where the build makes it by itself", async () => {
    const { node: n, inner } = node();
    (inner as { settings: { online: boolean } }).settings.online = true;
    inner.walletsStarted = true;
    const views = { usdt: { configured: true, locked: false, read: true, balance: "0", gasBalance: "0" }, ark: { configured: true, locked: false, read: true, automatic: true, balance: 0 }, bark: { configured: true, locked: false, read: true, balance: 0 }, spark: { configured: true, locked: false, read: true, balance: 0 } };
    const wallets = ["cashu", "usdt", "arkade", "bark"].map((type) => ({ id: `${type}:mainnet`, type, network: "mainnet", config: {} }));
    const cashuCard = { id: "lightning:mainnet:cashu", type: "lightning", network: "mainnet", config: { providerId: "cashu-mint", label: "" }, card: "cashu", name: "Lightning", receive: true };
    const view = (list: object[]) => ({ mints: [], balance: 0, history: [], feesPaid: 0, ...views, networks: { mainnet: { mints: [], balance: 0, history: [], ...views }, testnet: { mints: [], balance: 0, history: [] } }, wallets: list });
    inner.walletView = view([...wallets, cashuCard]);
    // Past the check: the code is what is refused now.
    await expect(n.deviceEnrollJoin({ code: "ghostly1zx", name: "Phone" })).rejects.toThrow(/^enroll-(typo|not-ghostly|damaged):/);
    // This build has no Breez key: a Mainnet Spark wallet here was made by hand, with a key of the person's own.
    inner.walletView = view([...wallets, cashuCard, { id: "spark:mainnet", type: "spark", network: "mainnet", config: {} }]);
    await expect(n.deviceEnrollJoin({ code: "ghostly1zx", name: "Phone" })).rejects.toThrow(/^enroll-in-use:/);
  });

  // An empty default Bark or Spark wallet that was never opened stays locked and unread until it is needed: it holds
  // nothing, so it is no reason to wait.
  it("is not refused for a quiet default Bark or Spark wallet, locked and never read", async () => {
    const quiet = { configured: true, locked: true, quiet: true };
    const views = { usdt: { configured: true, locked: false, read: true, balance: "0", gasBalance: "0" }, ark: { configured: true, locked: false, read: true, automatic: true, balance: 0 }, bark: quiet, spark: quiet };
    const cashuCard = { id: "lightning:mainnet:cashu", type: "lightning", network: "mainnet", config: { providerId: "cashu-mint", label: "" }, card: "cashu", name: "Lightning", receive: true };
    const join = async (Node: typeof GhostlyNode, types: string[]) => {
      const made = new Node({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn(), onDeviceGate: vi.fn() }, { transport, automaticWallets: false });
      nodes.push(made);
      const inner = made as unknown as Record<string, unknown>;
      (inner as { settings: { online: boolean } }).settings.online = true;
      inner.walletsStarted = true;
      const wallets = types.map((type) => ({ id: `${type}:mainnet`, type, network: "mainnet", config: {} }));
      inner.walletView = { mints: [], balance: 0, history: [], feesPaid: 0, ...views, networks: { mainnet: { mints: [], balance: 0, history: [], ...views }, testnet: { mints: [], balance: 0, history: [] } }, wallets: [...wallets, cashuCard] };
      expect(await made.deviceEnrollReady()).toBe("ready");
      // Past the check: the code is what is refused now.
      await expect(made.deviceEnrollJoin({ code: "ghostly1zx", name: "Phone" })).rejects.toThrow(/^enroll-(typo|not-ghostly|damaged):/);
    };
    await join(GhostlyNode, ["cashu", "usdt", "arkade", "bark"]);
    // Official builds (with a Breez key) make the Spark wallet too.
    vi.stubEnv("VITE_BREEZ_API_KEY", "client-key");
    try {
      vi.resetModules();
      const { GhostlyNode: WithSpark } = await import("../src/engine/node");
      await join(WithSpark, ["cashu", "usdt", "spark", "arkade", "bark"]);
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  // What the first-run setup really makes (seen on a new profile of the web app): the Cashu wallet comes with the Cashu
  // mints' Lightning card.
  it("is not refused for the wallets a new profile gets by itself, empty, the Cashu mints' Lightning card with them", async () => {
    const { node: n, inner } = node();
    (inner as { settings: { online: boolean } }).settings.online = true;
    inner.walletsStarted = true;
    const usdt = { configured: true, locked: false, read: true, balance: "0", gasBalance: "0" };
    inner.walletView = { mints: [], balance: 0, history: [], feesPaid: 0, usdt, networks: { mainnet: { mints: [], balance: 0, history: [], usdt }, testnet: { mints: [], balance: 0, history: [] } }, wallets: [{ id: "c", type: "cashu", network: "mainnet", config: {} }, { id: "lightning:mainnet:cashu", type: "lightning", network: "mainnet", config: { providerId: "cashu-mint", label: "" }, card: "cashu", name: "Lightning", receive: true }, { id: "u", type: "usdt", network: "mainnet", config: {} }] };
    // Past the check: the code is what is refused now.
    await expect(n.deviceEnrollJoin({ code: "ghostly1zx", name: "Phone" })).rejects.toThrow(/^enroll-(typo|not-ghostly|damaged):/);
  });
});

describe("asked before the person presses Add", () => {
  it("says ready, in use or loading as the join would decide", async () => {
    const { node: n, inner } = node();
    inner.walletsStarted = false;
    expect(await n.deviceEnrollReady()).toBe("loading");
    inner.walletsStarted = true;
    inner.walletView = { mints: [], balance: 0, history: [], feesPaid: 0 };
    expect(await n.deviceEnrollReady()).toBe("ready");
    inner.walletView = { mints: [], balance: 5, history: [], feesPaid: 0 };
    expect(await n.deviceEnrollReady()).toBe("in-use");
    inner.walletView = { mints: [], balance: 0, history: [], feesPaid: 0 };
    vi.spyOn((inner.groups as { views(): unknown[] }), "views").mockReturnValue([{ id: "g" }]);
    expect(await n.deviceEnrollReady()).toBe("in-use");
  });
});
