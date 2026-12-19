import { setBrowserHost, type BrowserHost } from "@ghostly/browser/host";
import { engine } from "@ghostly/browser/platform/engine";
import {
  createMockPlatformHost,
  isPlatformHostRegistered,
  registerPlatformHost,
  type UiPlatformAdapter,
} from "../lib/platformHost";
import type { AttachMark, ClientMessage, EngineApi, EngineEvent, EngineMethod, RpcRequest, RpcResponse } from "@ghostly/browser/shared/rpc";
import type { EngineState, GroupView, LinkView, NetworkWalletsView, PaymentView, StoredMessage, WalletOffer, WalletView } from "@ghostly/browser/shared/types";
import { WALLET_TYPES } from "@ghostly/browser/shared/types";
import { walletInstances } from "@ghostly/browser/engine/paymentAdapters/walletInstances";
import { mintNetwork } from "@ghostly/browser/shared/mints";
import { WALLET_NETWORKS, walletNetworkOf, type WalletNetwork } from "@ghostly/core";

type Params<M extends EngineMethod> = Parameters<EngineApi[M]> extends [infer P] ? P : undefined;
type Handler<M extends EngineMethod> = (params: Params<M>) => Awaited<ReturnType<EngineApi[M]>> | Promise<Awaited<ReturnType<EngineApi[M]>>>;

/** A patch one level deep: `settings`, `wallet` and the rest merge into the defaults instead of replacing them. */
export type StatePatch = { [K in keyof EngineState]?: EngineState[K] extends unknown[] | Record<string, PaymentView> ? EngineState[K] : Partial<EngineState[K]> };

/**
 * A wallet as the engine shows it. A test gives the flat fields (the old shape: `mints`, `ark`, `usdt`…); each one
 * lands on its own network, read from its chain (a test mint, Mutinynet, Sepolia…), and the wallets the profile has
 * follow from that, as the engine lists them. A test may give `networks`, `wallets` or `offers` itself instead.
 */
export function walletView(patch: Partial<WalletView> & { mode?: WalletNetwork } = {}): WalletView & { mode: WalletNetwork } {
  // `mode` is the fixture's word: the network a flat view with no chain of its own belongs to (Mainnet by default). It
  // comes back on the view as the network the flat fields are bound to, as `wallet.forNetwork(n).getState()` sets it.
  const { mode = "mainnet", ...rest } = patch;
  const flat: WalletView = { mints: [], balance: 0, history: [], feesPaid: 0, ...rest };
  // What this made before (a state patched again) is made again from the flat fields; what a test gave, kept.
  const given = <T extends object>(value: T | undefined) => value && !derived.has(value) ? value : undefined;
  const networks = given(patch.networks) ?? mark(splitByNetwork(flat, mode));
  const wallets = given(patch.wallets) ?? mark(walletInstances(networks));
  return { ...flat, mode, networks, wallets, offers: given(patch.offers) ?? mark(offersFor(networks, wallets)) };
}
const derived = new WeakSet<object>();
const mark = <T extends object>(value: T): T => { derived.add(value); return value; };

const chainNetwork = (chain: string | undefined, fallback: WalletNetwork): WalletNetwork => chain ? walletNetworkOf(chain) : fallback;
function splitByNetwork(flat: WalletView, fallback: WalletNetwork): Record<WalletNetwork, NetworkWalletsView> {
  // The flat balance is its mints' network's when they are all of one; mints of both split it by what each holds.
  const both = WALLET_NETWORKS.every((n) => flat.mints.some((m) => mintNetwork(m.url) === n));
  const balanceOf = (network: WalletNetwork) => both ? flat.mints.filter((m) => mintNetwork(m.url) === network).reduce((sum, m) => sum + m.balance, 0)
    : flat.mints.some((m) => mintNetwork(m.url) === network) || (!flat.mints.length && network === fallback) ? flat.balance : 0;
  const on = <V,>(view: V | undefined, network: WalletNetwork, networkOfView: (v: V) => WalletNetwork) => view && networkOfView(view) === network ? view : undefined;
  const build = (network: WalletNetwork): NetworkWalletsView => {
    const mints = flat.mints.filter((m) => mintNetwork(m.url) === network);
    return {
      mints, balance: balanceOf(network), history: flat.history, feesPaid: flat.feesPaid,
      ark: on(flat.ark, network, (v) => chainNetwork(v.network, fallback)),
      bark: on(flat.bark, network, (v) => chainNetwork(v.network, "testnet")),
      spark: on(flat.spark, network, (v) => chainNetwork(v.network, fallback)),
      usdt: on(flat.usdt, network, (v) => v.chainId ? (v.chainId === 1 ? "mainnet" : "testnet") : chainNetwork(v.network, fallback)),
      fedimint: on(flat.fedimint, network, (v) => chainNetwork(v.federations[0]?.network, fallback)),
      bitcoin: on(flat.bitcoin, network, (v) => v.mode ?? fallback),
      // The Cashu mints are Lightning's default source, as in the engine: a network with mints has it.
      lightning: on(flat.lightning, network, (v) => v.mode ?? fallback) ?? (mints.length && !flat.lightning ? { mode: network, providerId: "cashu-mint", status: "ready", offered: [], recent: [] } : undefined),
    };
  };
  return { mainnet: build("mainnet"), testnet: build("testnet") };
}
function offersFor(networks: Record<WalletNetwork, NetworkWalletsView>, wallets: WalletView["wallets"] = []): WalletOffer[] {
  return WALLET_TYPES.flatMap((type) => WALLET_NETWORKS.map((network): WalletOffer => {
    const exists = wallets.some((w) => w.type === type && w.network === network);
    if ((type === "spark" || type === "fedimint") && network === "mainnet") return { type, network, exists, available: false, reason: `${type} on Mainnet is not available yet` };
    if (type === "fedimint") return { type, network, exists, available: true, needs: "invite" };
    if (type === "lightning") {
      // As the engine: several Lightning cards per network; `exists` says one of the person's own is there.
      const providers = networks[network].lightning?.offered?.filter((d) => d.id !== "cashu-mint") ?? [];
      const own = (networks[network].lightnings ?? (networks[network].lightning ? [networks[network].lightning!] : [])).some((c) => c.providerId && c.providerId !== "cashu-mint");
      return providers.length ? { type, network, exists: own, several: true, available: true, needs: "provider", providers } : { type, network, exists: own, several: true, available: false, reason: "No source runs here yet" };
    }
    if (type === "bitcoin") {
      const providers = networks[network].bitcoin?.offered ?? [];
      return providers.length ? { type, network, exists, available: true, needs: "provider", providers } : { type, network, exists, available: false, reason: "No source runs here yet" };
    }
    return { type, network, exists, available: true };
  }));
}

/** The state of a peer that has just started: online, no chats, an empty wallet. */
export function engineState(patch: StatePatch = {}): EngineState {
  const base: EngineState = {
    settings: { online: true, nick: "Ghost", relays: [], iceServers: [], mints: [], mintsInitialized: true },
    transport: { protocol: "webrtc/1", relays: [] },
    links: [],
    services: [],
    transfers: {},
    transfersRestored: true,
    groupsLoaded: true,
    wallet: walletView(),
    payments: {},
    identityProofs: [],
    nostr: { own: [], settings: { relays: [], autoLoadProfiles: false, publish: false } },
    groups: [],
  };
  return {
    ...base,
    ...patch,
    settings: { ...base.settings, ...patch.settings },
    transport: { ...base.transport, ...patch.transport },
    wallet: walletView(patch.wallet ?? {}),
    nostr: { ...base.nostr, ...patch.nostr },
  } as EngineState;
}

/** A chat with a contact whose app is connected. */
export function linkView(patch: Partial<LinkView> = {}): LinkView {
  return {
    id: "link-1",
    myPubKeyZ32: "me",
    peerPubKeyZ32: "peer",
    createdAt: 0,
    status: "connected",
    dataLink: "open",
    peerOnline: true,
    peerLastSeenAt: 0,
    peerServices: null,
    lastMessageAt: 0,
    peerAck: 0,
    lastSyncAt: 0,
    poll: { polling: false, nextAt: 0, interval: 0 },
    ...patch,
  } as LinkView;
}

export function paymentView(patch: Partial<PaymentView> = {}): PaymentView {
  return {
    id: "pay-1",
    linkId: "link-1",
    kind: "payment",
    direction: "in",
    amount: 21,
    unit: "sat",
    state: "pending",
    createdAt: 0,
    ...patch,
  } as PaymentView;
}

export function groupView(patch: Partial<GroupView> = {}): GroupView {
  return { id: "group-1", name: "Friends", profile: "mesh", createdAt: 0, isAdmin: false, members: [], invited: [], memberLinks: {}, lastMessageAt: 0, canSend: true, ...patch };
}

/**
 * The browser host the UI talks to in tests: `engine` (packages/browser/src/platform/engine.ts) connects to it
 * as it would to the real peer, and every call it makes is recorded here and answered by a handler the test
 * sets. A call nobody handles fails the way an engine error would, so a test never passes on a silent no-op.
 */
export class FakeEngine implements BrowserHost {
  version = "0.0.0-test";
  features: BrowserHost["features"] = { shareLocalServices: false, openServices: false, profiles: false };
  state: EngineState = engineState();
  /** Every request, in order. */
  readonly calls: { method: EngineMethod; params: unknown }[] = [];
  /** The chats whose whole history a page asked for (`HistoryRequest`), in order. */
  readonly historyAsks: string[] = [];
  /** The mark each connection of the page came with (`AttachMark`), in order. */
  readonly connectedSince: (AttachMark | undefined)[] = [];
  openPaymentLink?: BrowserHost["openPaymentLink"];
  /** The desktop host's window full screen (Linux), when a test gives one. */
  fullscreenWindow?: BrowserHost["fullscreenWindow"];
  /** The desktop host's native clipboard read, when a test gives one; left out, the page's Clipboard API is used. */
  readClipboardText?: BrowserHost["readClipboardText"];
  /** The desktop host's native read of copied files or a picture, when a test gives one. */
  readClipboardFiles?: BrowserHost["readClipboardFiles"];
  /** The Android app's sensitive copy, when a test gives one; left out, a secret is copied by the page. */
  copySecret?: BrowserHost["copySecret"];
  /** The desktop host's "Keep this computer awake", when a test gives one (WISP 06). */
  keepAwake?: BrowserHost["keepAwake"];
  /** Where mini-apps run (the web app's runner page), when a test turns Apps on; left out, no client runs apps. */
  appRunner?: string;
  /** Desktop serves its runner itself (WISP 1200), when a test says so: no header to ask a server for. */
  appRunnerServed?: boolean;
  /** Every web host can sign in to an AT Protocol server; this window never answers unless a test replaces it. */
  atproto?: BrowserHost["atproto"] = { platform: "web", open: () => new Promise(() => {}) };

  private handlers = new Map<EngineMethod, (params: never) => unknown>();
  private send: ((message: EngineEvent | RpcResponse) => void) | null = null;
  private disconnect: (() => void) | null = null;
  /** Set by a test: the page's tries to connect fail with it, as when the peer does not start again. */
  refuse: Error | null = null;

  async connect(onMessage: (message: EngineEvent | RpcResponse) => void, onDisconnect?: () => void, since?: AttachMark) {
    if (this.refuse) throw this.refuse;
    this.connectedSince.push(since);
    this.send = onMessage;
    this.disconnect = onDisconnect ?? null;
    onMessage({ kind: "state", state: this.state });
    return { send: (request: ClientMessage) => (request.kind === "history" ? this.history(request.linkId) : this.handle(request)) };
  }

  /** A page asks for a history: recorded; a group's is answered as the peer does, from the `groupMessages` handler. */
  private history(linkId: string): void {
    this.historyAsks.push(linkId);
    if (!linkId.startsWith("group:")) return;
    // Looked up when it runs, as a call's handler is: a test may set it right after the page asked.
    queueMicrotask(async () => {
      const handler = this.handlers.get("groupMessages") as Handler<"groupMessages"> | undefined;
      if (!handler) return;
      try {
        this.messages(linkId, await handler({ groupId: linkId.slice("group:".length) }));
      } catch {
        // The peer sends nothing for a history it could not read.
      }
    });
  }

  requestLocalAccess = async (_pattern: string, _origin: string) => false;
  /** The extension's: whether an address was allowed in this browser. Left out as on the web app and Desktop. */
  localAccessAllowed?: (origin: string) => Promise<boolean>;
  openService = async () => {};

  /** Answers `method` from now on. */
  on<M extends EngineMethod>(method: M, handler: Handler<M>): this {
    this.handlers.set(method, handler as (params: never) => unknown);
    return this;
  }

  /** The params of every call to `method`. */
  callsTo<M extends EngineMethod>(method: M): Params<M>[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params as Params<M>);
  }

  /** Replaces the state (patching the defaults) and tells the pages, as the peer does after every change. */
  setState(patch: StatePatch): void {
    this.state = engineState(patch);
    this.send?.({ kind: "state", state: this.state });
  }

  /** Patches the current state. */
  update(patch: StatePatch): void {
    this.setState({ ...this.state, ...patch } as StatePatch);
  }

  /** The peer goes away (the extension's restarted): the page loses its connection and tries again by itself. */
  drop(): void {
    const disconnect = this.disconnect;
    this.send = null;
    this.disconnect = null;
    disconnect?.();
  }

  emit(event: EngineEvent): void {
    this.send?.(event);
  }

  messages(linkId: string, messages: StoredMessage[], deleted?: string[]): void {
    this.emit({ kind: "messages", linkId, messages, ...(deleted && { deleted }) });
  }

  /** A chat's newest page only, as the peer sends it to a page attached with `newest`: older rows left out. */
  newestPage(linkId: string, messages: StoredMessage[]): void {
    this.emit({ kind: "messages", linkId, messages, more: true });
  }

  reset(): void {
    // Each test is a page of its own: it holds none of the histories the last one was sent.
    engine.forgetHistories();
    this.calls.length = 0;
    this.historyAsks.length = 0;
    this.connectedSince.length = 0;
    this.handlers.clear();
    this.openPaymentLink = undefined;
    this.fullscreenWindow = undefined;
    this.readClipboardText = undefined;
    this.readClipboardFiles = undefined;
    this.copySecret = undefined;
    this.keepAwake = undefined;
    this.appRunner = undefined;
    this.appRunnerServed = undefined;
    this.setState({});
  }

  private handle(request: RpcRequest): void {
    this.calls.push({ method: request.method, params: request.params });
    const handler = this.handlers.get(request.method);
    const reply = (message: Omit<RpcResponse, "kind" | "id">) => this.send?.({ kind: "response", id: request.id, ...message });
    queueMicrotask(async () => {
      if (!handler) return reply({ error: `FakeEngine: nothing answers "${request.method}"` });
      try {
        reply({ result: await handler(request.params as never) });
      } catch (e) {
        const code = (e as { code?: unknown } | undefined)?.code;
        reply({
          error: e instanceof Error ? e.message : String(e),
          ...(typeof code === "string" && { code }),
        });
      }
    });
  }
}

export const fakeEngine = new FakeEngine();

let resolvedBrowserHost: UiPlatformAdapter | null = null;

/**
 * Lightweight forwarding adapter active between `setup.ts` (or `vi.resetModules()`)
 * and `beforeAll`'s dynamic import of `@ghostly/browser/platform/adapter`, so `setup.ts`
 * never imports `lib/settings`, `lib/profiles`, `@tauri-apps/*`, or `platform/sync`
 * before a test file's `vi.mock` / `vi.unmock` declarations run.
 */
export function registerDeferredTestPlatformHost(): void {
  const host = fakeEngine as BrowserHost;
  const walletFallback = {
    testMintUrl: "",
    testMintUrls: [] as readonly string[],
    getState: () => engine.state?.wallet ?? null,
    forNetwork: (): NonNullable<UiPlatformAdapter["services"]>["wallet"] => walletProxy,
    forLightning: (): NonNullable<UiPlatformAdapter["services"]>["wallet"] => walletProxy,
  };
  const walletProxy = new Proxy(walletFallback as unknown as NonNullable<UiPlatformAdapter["services"]>["wallet"], {
    get(target, prop) {
      const wallet = resolvedBrowserHost?.services?.wallet;
      if (!wallet) return Reflect.get(target, prop, target);
      const value = Reflect.get(wallet, prop, wallet);
      return typeof value === "function" ? value.bind(wallet) : value;
    },
  });
  const servicesFallback = {
    get features() {
      return host.features;
    },
    get notice() {
      return host.notice;
    },
    maxFileBytes: 0,
    wallet: walletProxy,
    subscribe: (listener: () => void) => engine.subscribe(listener),
    isOnline: () => engine.state?.settings.online ?? false,
    getSharedServices: () => engine.state?.services ?? [],
    getPeer: () => null,
    getTransfer: () => null,
    getNetwork: () => null,
    openPaymentLink: () => null,
    shareText: () => null,
    readClipboardText: () => null,
    readClipboardFiles: () => null,
  };
  const servicesProxy = new Proxy(servicesFallback as unknown as NonNullable<UiPlatformAdapter["services"]>, {
    get(target, prop) {
      const services = resolvedBrowserHost?.services;
      if (!services) return Reflect.get(target, prop, target);
      const value = Reflect.get(services, prop, services);
      return typeof value === "function" ? value.bind(services) : value;
    },
  });
  registerPlatformHost(
    createMockPlatformHost({
      name: "test-deferred",
      services: servicesProxy,
      updates: {
        get downloadUrl() {
          return host.updates?.downloadUrl ?? "https://github.com/MiguelMedeiros/ghostly/releases";
        },
        check: () => host.updates?.check() ?? Promise.resolve(null),
        install: (update, onProgress) => {
          if (!host.updates) throw new Error("This client cannot install updates");
          return host.updates.install(update, onProgress);
        },
        onBuildGone: (listener) => host.updates?.onBuildGone?.(listener) ?? (() => {}),
      },
    }),
  );
}

/** Called once per test file by the setup: the UI's engine connects to the fake before anything renders. */
export async function installFakeEngine(): Promise<void> {
  if (!isPlatformHostRegistered()) registerDeferredTestPlatformHost();
  setBrowserHost(fakeEngine);
  const { browserPlatformHost } = await import("@ghostly/browser/platform/adapter");
  resolvedBrowserHost = browserPlatformHost;
  registerPlatformHost(browserPlatformHost);
  await engine.connect();
}
