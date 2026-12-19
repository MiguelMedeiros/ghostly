import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INVITE_TAKEN } from "@ghostly/core";
import type { EngineState } from "@ghostly/browser/shared/types";
import { normalizeMintUrl } from "@ghostly/browser/engine/wallet";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, idSlot, positionals } from "../src/commands";
import { pairs } from "../src/commands/shared";
import { asCliError, EXIT } from "../src/errors";
import { payShape, paymentJson } from "../src/wallets";
import { chatViewOf, deskOf } from "./support/chatView";
// covers: headless.wallets, headless.payments, headless.engine-passthrough

/** The wallet and payment methods over a fake engine: what they refuse before the engine is asked. */
function fake() {
  const node = {
    chatView: chatViewOf, getState: () => ({
      links: [
        { id: "chat-one", label: "Alice", peerPubKeyZ32: "p", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1" },
        // An invite nobody took yet.
        { id: "chat-two", label: "Bob", peerPubKeyZ32: "q", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", inviteCode: "ghostly1code", pairing: { status: "waiting" }, pairingProgress: { stage: "waiting", role: "inviter", startedAt: 1 } },
        // An invite someone else used first: its inviter seals everything to them.
        { id: "chat-three", label: "Carol", peerPubKeyZ32: "r", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", pairing: { status: "connecting" }, pairingProgress: { stage: "failed", role: "joiner", reason: "taken", retryable: false, startedAt: 1 }, dhtDelivery: { inviteTaken: true }, textDelivery: "dht" },
      ],
      groups: [],
      payments: {
        req: { id: "req", linkId: "chat-one", kind: "request", direction: "in", amount: 5, unit: "sat", state: "pending", createdAt: 2, network: "mainnet" },
        test: { id: "test", linkId: "chat-one", kind: "request", direction: "in", amount: 5, unit: "sat", state: "pending", createdAt: 1, network: "testnet" },
      },
      settings: {},
      wallet: {
        wallets: [{ id: "cashu:testnet", type: "cashu", network: "testnet", config: {} }, { id: "lightning:testnet:cashu", type: "lightning", network: "testnet", config: {}, card: "cashu", name: "Cashu", receive: true }],
        offers: [{ type: "bark", network: "testnet", available: true }, { type: "cashu", network: "testnet", available: true },
          { type: "bitcoin", network: "testnet", available: true, needs: "provider", providers: [{ id: "bdk", label: "BDK", fields: [
            { name: "network", label: "Network", kind: "select", options: [{ value: "signet", label: "Signet" }, { value: "regtest", label: "Regtest" }], defaults: { testnet: "signet" } },
            { name: "esplora", label: "Esplora server", kind: "url", optional: true },
            { name: "script", label: "Addresses", kind: "select", options: [{ value: "bip84", label: "Native SegWit" }, { value: "bip86", label: "Taproot" }] },
            { name: "mnemonic", label: "Recovery phrase", kind: "secret" }] }] },
          { type: "lightning", network: "testnet", available: true, several: true, needs: "provider", providers: [
            { id: "nwc", label: "Nostr Wallet Connect", fields: [{ name: "uri", label: "Connection URI", kind: "secret", placeholder: "nostr+walletconnect://…" }] },
            { id: "webln", label: "Browser wallet (WebLN)", fields: [] }] },
          { type: "fedimint", network: "testnet", available: true, needs: "invite" },
          { type: "spark", network: "mainnet", available: true, needs: "apiKey" }],
        networks: { testnet: { mints: [], balance: 42, history: [{ id: "h" }], feesPaid: 0, lightnings: [{ card: "cashu", providerId: "cashu-mint", balance: 42, status: "ready" }] }, mainnet: { mints: [], balance: 0, history: [], feesPaid: 0 } },
      },
    }) as unknown as EngineState,
    walletCreate: vi.fn(async (p: { type: string; network: string }) => ({ id: `${p.type}:${p.network}`, type: p.type, network: p.network, config: {} })),
    walletRemove: vi.fn(async (_: unknown): Promise<void> => { throw new Error("This wallet still holds 42 sats on this device"); }),
    walletTestCoins: vi.fn(async () => ({ amount: 10000, unit: "test sats" })),
    // As the engine reads the store: the newest `limit` of a long history (here, 1,000 movements).
    walletHistory: vi.fn(async ({ limit }: { network: string; limit: number }) => Array.from({ length: Math.min(limit, 1_000) }, (_, i) => (i ? { id: `tx-${i}` } : { id: "h" }))),
    walletQuoteInvoice: vi.fn(async () => ({ quote: "q", mint: "m", amount: 10, feeReserve: 3 })),
    walletPayQuote: vi.fn(async (_: unknown) => ({ paid: true })),
    sendPayment: vi.fn(async (_: { timestamp: number }) => ({ paymentId: "p1" })),
    requestPayment: vi.fn(async (_: { timestamp: number }) => ({ paymentId: "r1" })),
    payRequest: vi.fn(async (_: unknown) => undefined),
    // As the engine checks a mint's URL before it reaches for the mint.
    walletAddMint: vi.fn(async (p: { url: string }) => ({ url: normalizeMintUrl(p.url) })),
    walletReceiveLightning: vi.fn(async (_: unknown) => ({ invoice: "lntbs1x", expiresAt: 1, source: "m" })),
    walletReceiveToken: vi.fn(async (_: unknown) => ({ amount: 1 })),
    bitcoinReceiveAddress: vi.fn(async (_: unknown) => "tb1q"),
    connect: vi.fn(async (_: unknown) => undefined),
    setChatPaymentMethods: vi.fn(async (_: unknown) => undefined),
    // The payments and the wallet as the state lists them, read without it (`node.desk`, `node.walletView`).
    get desk() { return deskOf(this); },
    get walletView(): EngineState["wallet"] { return this.getState().wallet; },
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} }, mode: "daemon", version: "t" } as unknown as ApiContext;
  return { ctx, node };
}

describe("wallets", () => {
  it("list with balances, and mark what Node cannot run", async () => {
    const { ctx } = fake();
    const listed = await callApi(ctx, "wallet.list", {}) as { wallets: { type: string; balance: number }[]; offers: { type: string; available: boolean; reason: string | null }[] };
    expect(listed.wallets.map((w) => [w.type, w.balance])).toEqual([["cashu", 42], ["lightning", 42]]);
    expect(listed.offers.find((o) => o.type === "bark")).toMatchObject({ available: false, reason: expect.stringMatching(/browser/) });
  });

  it("the Lightning card through the mints answers the Cashu balance, not its copy read up to 15 s before", async () => {
    // Found in a bug hunt: right after `chat pay bob 100` or a `pay` through that card, `wallet list` answered the card's
    // balance from before the payment (10000 next to Cashu's 9900) until its next 15 s read.
    const { ctx, node } = fake();
    const engine = node.getState;
    node.getState = () => {
      const s = engine();
      s.wallet.wallets = [...s.wallet.wallets!, { id: "lightning:testnet:nwc1", type: "lightning", network: "testnet", config: {}, card: "nwc1", name: "Hub", receive: false }];
      const networks = s.wallet.networks!;
      networks.testnet = { ...networks.testnet, balance: 30, lightnings: [{ card: "cashu", providerId: "cashu-mint", balance: 42, status: "ready" }, { card: "nwc1", providerId: "nwc", balance: 500, status: "ready", read: true }] } as typeof networks.testnet;
      return s;
    };
    const listed = await callApi(ctx, "wallet.list", {}) as { wallets: { id: string; balance: number }[] };
    expect(listed.wallets.map((w) => [w.id, w.balance])).toEqual([["cashu:testnet", 30], ["lightning:testnet:cashu", 30], ["lightning:testnet:nwc1", 500]]);
  });

  it("a Spark, Arkade, Bark or Fedimint balance not read yet (or locked) is null with a status, never 0", async () => {
    // Found in a bug hunt: those views hold 0 until the wallet read its balance, and `wallet list` answered that 0 with
    // no status, where the app's total says "?".
    const { ctx, node } = fake();
    const engine = node.getState;
    const federation = (read: boolean, status: string, error?: string) => ({ federationId: "f", balance: 7, status, lightning: true, invite: "fed1", ...(read ? { read: true } : {}), ...(error ? { error } : {}) });
    let fedimint = [federation(true, "ready"), federation(false, "connecting")];
    node.getState = () => {
      const s = engine();
      s.wallet.wallets = (["spark", "arkade", "bark", "fedimint"] as const).map((type) => ({ id: `${type}:testnet`, type, network: "testnet", config: {} }));
      s.wallet.networks!.testnet = { ...s.wallet.networks!.testnet, spark: { configured: true, locked: true, balance: 0 }, ark: { configured: true, locked: false, balance: 0 },
        bark: { configured: true, locked: false, read: true, balance: 9 }, fedimint: { balance: 7, federations: fedimint, history: [] } } as unknown as NonNullable<typeof s.wallet.networks>["testnet"];
      return s;
    };
    const list = async () => (await callApi(ctx, "wallet.list", {}) as { wallets: { type: string; balance: number | null; status: string | null; error: string | null }[] }).wallets.map((w) => [w.type, w.balance, w.status, w.error]);
    expect(await list()).toEqual([["spark", null, "locked", null], ["arkade", null, "reading", null], ["bark", 9, null, null], ["fedimint", null, "reading", null]]);
    fedimint = [federation(true, "ready"), federation(false, "error", "unreachable")];
    expect((await list())[3]).toEqual(["fedimint", null, "error", "unreachable"]);
    fedimint = [federation(true, "ready")];
    expect((await list())[3]).toEqual(["fedimint", 7, null, null]);
  });

  it("a USDT balance not read yet (or locked) is null with a status, never \"0\"", async () => {
    // Found in a bug hunt: a USDT wallet's view holds "0" until its RPC answered (a slow one takes a minute, one that is
    // down never does), and `wallet list` answered that "0" with no status, where the app's total says "?".
    const { ctx, node } = fake();
    const engine = node.getState;
    let usdt: Record<string, unknown> = { configured: true, locked: true, balance: "0", gasBalance: "0" };
    node.getState = () => {
      const s = engine();
      s.wallet.wallets = [{ id: "usdt:testnet", type: "usdt", network: "testnet", config: {} }];
      s.wallet.networks!.testnet = { ...s.wallet.networks!.testnet, usdt } as unknown as NonNullable<typeof s.wallet.networks>["testnet"];
      return s;
    };
    const list = async () => (await callApi(ctx, "wallet.list", {}) as { wallets: { balance: string | null; status: string | null }[] }).wallets.map((w) => [w.balance, w.status]);
    expect(await list()).toEqual([[null, "locked"]]);
    usdt = { configured: true, locked: false, balance: "0", gasBalance: "0" };
    expect(await list()).toEqual([[null, "reading"]]);
    usdt = { configured: true, locked: false, read: true, balance: "1500000", gasBalance: "0" };
    expect(await list()).toEqual([["1500000", null]]);
  });

  it("a Lightning card's or a Bitcoin wallet's balance not read now is null with its status, never the last one read", async () => {
    // Found in a bug hunt: a one-shot `wallet list` on a profile a daemon had run answered the balance that daemon last
    // read (the view's `balanceAt` copy) as `connecting`, and a source connected but not read yet its 0, where the
    // app's total says "?".
    const { ctx, node } = fake();
    const engine = node.getState;
    type Source = { status: string; balance?: number; read?: true; balanceAt?: number; error?: string };
    let source: Source = { status: "connecting", balance: 500, balanceAt: 1 };
    node.getState = () => {
      const s = engine();
      s.wallet.wallets = [{ id: "bitcoin:testnet", type: "bitcoin", network: "testnet", config: {} }, { id: "lightning:testnet:nwc1", type: "lightning", network: "testnet", config: {}, card: "nwc1", name: "Hub", receive: false }];
      const networks = s.wallet.networks!;
      networks.testnet = { ...networks.testnet, bitcoin: { ...source }, lightnings: [{ card: "nwc1", providerId: "nwc", ...source }] } as unknown as typeof networks.testnet;
      return s;
    };
    const list = async () => (await callApi(ctx, "wallet.list", {}) as { wallets: { balance: number | null; status: string | null }[] }).wallets.map((w) => [w.balance, w.status]);
    expect(await list()).toEqual([[null, "connecting"], [null, "connecting"]]);
    source = { status: "ready", balance: 0 };
    expect(await list()).toEqual([[null, "reading"], [null, "reading"]]);
    source = { status: "ready", balance: 500, read: true, error: "no answer" };
    expect(await list()).toEqual([[null, "error"], [null, "error"]]);
    source = { status: "ready", balance: 500, read: true };
    expect(await list()).toEqual([[500, "ready"], [500, "ready"]]);
    // A source read that shares no balance (NWC without get_balance) never will: ready, not reading for good.
    source = { status: "ready", read: true };
    expect(await list()).toEqual([[null, "ready"], [null, "ready"]]);
  });

  it("refuse Bark before the engine, pass Fedimint's invite on, and draw a BDK phrase that is never answered", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "wallet.create", { type: "bark" })).rejects.toMatchObject({ code: "unavailable" });
    expect(node.walletCreate).not.toHaveBeenCalled();
    await callApi(ctx, "wallet.create", { type: "fedimint", invite: "fed1x" });
    expect(node.walletCreate.mock.calls.at(-1)![0]).toMatchObject({ type: "fedimint", network: "testnet", invite: "fed1x" });
    const made = await callApi(ctx, "wallet.create", { type: "bitcoin", values: { network: "signet", script: "bip84" } });
    const asked = node.walletCreate.mock.calls.at(-1)![0] as unknown as { providerId: string; values: { mnemonic: string } };
    expect(asked.providerId).toBe("bdk");
    expect(validateMnemonic(asked.values.mnemonic, wordlist)).toBe(true);
    expect(JSON.stringify(made)).not.toContain(asked.values.mnemonic);
  });

  it("an empty type or network (an unset variable in a script) is refused before the engine, never read as the default", async () => {
    const { ctx, node } = fake();
    for (const method of ["wallet.create", "wallet.remove", "wallet.faucet", "wallet.address"]) {
      await expect(callApi(ctx, method, { type: "" }), method).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/^type must be one of /) });
    }
    await expect(callApi(ctx, "wallet.list", { network: "" })).rejects.toMatchObject({ code: "bad_request", message: "network must be one of mainnet, testnet" });
    expect(node.walletCreate).not.toHaveBeenCalled();
    expect(node.walletRemove).not.toHaveBeenCalled();
  });

  it("chat.accept refuses networks that name no network, as it refuses a bogus one, before the engine", async () => {
    // Found in a bug hunt: `chat accept bob cashu --networks ""` exited 0 and left cashu on no network while methods still said it was on.
    const { ctx, node } = fake();
    for (const networks of [[], ["bogus"]]) {
      await expect(callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", on: true, networks }), JSON.stringify(networks)).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/^networks must list mainnet and\/or testnet/) });
    }
    await expect(callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", on: true, networks: [] })).rejects.toThrow(/--off/);
    expect(node.setChatPaymentMethods).not.toHaveBeenCalled();
    await callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", on: true, networks: ["testnet"] });
    expect(node.setChatPaymentMethods.mock.calls.at(-1)![0]).toEqual({ linkId: "chat-one", methods: { cashu: true }, networks: { cashu: ["testnet"] } });
  });

  it("chat.accept with a method and no on turns it on, as `chat accept <chat> <method>` does; only on: false turns it off", async () => {
    // Found in a bug hunt: over the socket a missing `on` read as false and the chat silently stopped taking the method.
    const { ctx, node } = fake();
    await callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu" });
    expect(node.setChatPaymentMethods.mock.calls.at(-1)![0]).toEqual({ linkId: "chat-one", methods: { cashu: true } });
    await callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", networks: ["testnet"] });
    expect(node.setChatPaymentMethods.mock.calls.at(-1)![0]).toEqual({ linkId: "chat-one", methods: { cashu: true }, networks: { cashu: ["testnet"] } });
    await callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", on: false });
    expect(node.setChatPaymentMethods.mock.calls.at(-1)![0]).toEqual({ linkId: "chat-one", methods: { cashu: false } });
    // An `on` that is no boolean is refused, never read as on.
    await expect(callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", on: "false" })).rejects.toMatchObject({ code: "bad_request" });
    expect(node.setChatPaymentMethods).toHaveBeenCalledTimes(3);
  });

  it("chat.accept with no method answers what the chat takes now and changes nothing", async () => {
    // Found in a bug hunt: no command showed which ways of paying a chat takes; `chat accept bob` was a usage error.
    const { ctx, node } = fake();
    const engine = node.getState;
    const methods = { cashu: false, lightning: true }, networks = { cashu: [], lightning: ["testnet"] };
    node.getState = () => { const s = engine(); s.links[0] = { ...s.links[0], paymentMethods: methods, paymentNetworks: networks } as unknown as typeof s.links[0]; return s; };
    expect(await callApi(ctx, "chat.accept", { chat: "Alice" })).toEqual({ chat: "chat-one", methods, networks });
    await expect(callApi(ctx, "chat.accept", { chat: "Alice", on: false })).rejects.toMatchObject({ code: "bad_request" });
    expect(node.setChatPaymentMethods).not.toHaveBeenCalled();
  });

  it("removal holding money needs the person's acceptLoss", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "wallet.remove", { type: "cashu" })).rejects.toMatchObject({ code: "confirm" });
    await expect(callApi(ctx, "wallet.remove", { type: "cashu", acceptLoss: true })).rejects.toThrow(/still holds/);
    expect(node.walletRemove.mock.calls.at(-1)![0]).toMatchObject({ acceptLoss: true });
  });

  it("a --card is a Lightning card on the network: with another type it is usage, unknown it is not_found, before the engine", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "wallet.remove", { type: "cashu", card: "no-such-card", acceptLoss: true })).rejects.toMatchObject({ code: "usage", message: "--card names a Lightning card: not with cashu" });
    await expect(callApi(ctx, "wallet.remove", { type: "lightning", card: "no-such-card", acceptLoss: true })).rejects.toMatchObject({ code: "not_found" });
    await expect(callApi(ctx, "wallet.remove", { type: "lightning", card: "cashu", network: "mainnet", acceptLoss: true })).rejects.toMatchObject({ code: "not_found" });
    await expect(callApi(ctx, "wallet.faucet", { type: "cashu", card: "cashu" })).rejects.toMatchObject({ code: "usage" });
    await expect(callApi(ctx, "wallet.faucet", { type: "lightning", card: "no-such-card" })).rejects.toMatchObject({ code: "not_found" });
    await expect(callApi(ctx, "wallet.receive", { amount: 10, card: "no-such-card" })).rejects.toMatchObject({ code: "not_found" });
    expect(node.walletRemove).not.toHaveBeenCalled();
    expect(node.walletTestCoins).not.toHaveBeenCalled();
    node.walletRemove.mockResolvedValueOnce(undefined);
    expect(await callApi(ctx, "wallet.remove", { type: "lightning", card: "cashu" })).toEqual({ removed: { type: "lightning", network: "testnet", card: "cashu" } });
    expect(node.walletRemove.mock.calls.at(-1)![0]).toMatchObject({ type: "lightning", card: "cashu" });
    expect(await callApi(ctx, "wallet.faucet", { type: "lightning", card: "cashu" })).toEqual({ amount: 10000, unit: "test sats" });
  });

  it("an empty --card is a usage error, not the network's default card or the whole wallet", async () => {
    // Found in a bug hunt: `wallet remove cashu --card "$CARD"` with CARD unset removed the whole Cashu wallet (exit 0),
    // and `pay … --card ""` paid from the default card, as if no card had been named.
    const { ctx, node } = fake();
    for (const [method, params] of [
      ["wallet.remove", { type: "cashu", card: "" }],
      ["wallet.remove", { type: "lightning", card: "" }],
      ["wallet.faucet", { type: "lightning", card: "" }],
      ["wallet.receive", { amount: 10, card: "" }],
      ["pay", { target: "lnbc1", card: "" }],
      ["chat.request", { chat: "Alice", amount: 10, card: "" }],
      ["chat.payRequest", { chat: "Alice", payment: "test", card: "" }],
    ] as const) {
      await expect(callApi(ctx, method, params), method).rejects.toMatchObject({ code: "usage", message: "--card needs a Lightning card id (ghostly wallet list)" });
    }
    for (const fn of [node.walletRemove, node.walletTestCoins, node.walletReceiveLightning, node.walletQuoteInvoice, node.requestPayment, node.payRequest]) expect(fn).not.toHaveBeenCalled();
  });

  it("the faucet is Testnet's only", async () => {
    const { ctx } = fake();
    await expect(callApi(ctx, "wallet.faucet", { type: "cashu", network: "mainnet" })).rejects.toMatchObject({ code: "refused" });
    expect(await callApi(ctx, "wallet.faucet", { type: "cashu" })).toEqual({ amount: 10000, unit: "test sats" });
  });

  it("a mint URL the engine refuses is the person's value: bad_request, with the engine's words", async () => {
    const { ctx } = fake();
    await expect(callApi(ctx, "wallet.mint.add", { url: "notaurl" })).rejects.toMatchObject({ code: "bad_request", message: "That is not a valid mint URL" });
    await expect(callApi(ctx, "wallet.mint.add", { url: "ftp://mint.example" })).rejects.toMatchObject({ code: "bad_request", message: "Mints must use https" });
    await expect(callApi(ctx, "wallet.mint.add", { url: "http://mint.example" })).rejects.toMatchObject({ code: "bad_request", message: "Mints must use https" });
    expect(await callApi(ctx, "wallet.mint.add", { url: "https://mint.example/" })).toEqual({ url: "https://mint.example" });
  });

  it("what the person asked for that is not there, not valid or already made is said with its code, not as the engine failing", async () => {
    // Found in a bug hunt: each of these was `engine` (exit 1), which a bot reads as the engine failing and may retry.
    const { ctx, node } = fake();
    const refused = (message: string) => new Error(message);
    const cases: [() => void, string, Record<string, unknown>, string][] = [
      [() => node.walletRemove.mockRejectedValueOnce(refused("There is no Testnet Cashu wallet to remove")), "wallet.remove", { type: "cashu" }, "not_found"],
      [() => node.walletRemove.mockRejectedValueOnce(refused("There is no Testnet Lightning wallet to remove")), "wallet.remove", { type: "lightning" }, "not_found"],
      // A card there when the CLI looked, gone when the engine did (one that is not there is refused before the engine).
      [() => node.walletReceiveLightning.mockRejectedValueOnce(refused("That Lightning card is gone: pick another")), "wallet.receive", { amount: 10, card: "cashu" }, "not_found"],
      [() => node.walletReceiveToken.mockRejectedValueOnce(refused("That is not a valid ecash token")), "wallet.redeem", { token: "hello" }, "bad_request"],
      [() => node.walletQuoteInvoice.mockRejectedValueOnce(refused("That is not a Lightning invoice")), "pay", { target: "lnbc1notaninvoice" }, "bad_request"],
      [() => node.walletCreate.mockRejectedValueOnce(refused("You already have a Testnet Cashu wallet")), "wallet.create", { type: "cashu" }, "refused"],
      [() => node.walletReceiveLightning.mockRejectedValueOnce(refused("No mint could create an invoice: No mint configured")), "wallet.receive", { amount: 10 }, "unavailable"],
      [() => node.requestPayment.mockRejectedValueOnce(refused("No mint could create an invoice: No mint configured")), "chat.request", { chat: "Alice", amount: 10 }, "unavailable"],
      [() => node.bitcoinReceiveAddress.mockRejectedValueOnce(refused("No Bitcoin source is set up")), "wallet.address", { type: "bitcoin" }, "refused"],
      [() => node.walletTestCoins.mockRejectedValueOnce(refused("The faucet did not pay: This wallet has no test mint to ask for test coins")), "wallet.faucet", { type: "cashu" }, "unavailable"],
      [() => node.walletTestCoins.mockRejectedValueOnce(refused("Ghostly cannot ask this wallet's faucet by itself: open it instead")), "wallet.faucet", { type: "bitcoin" }, "unavailable"],
    ];
    for (const [arrange, method, params, code] of cases) {
      arrange();
      // As the daemon answers it.
      const error = asCliError(await callApi(ctx, method, params).catch((e: unknown) => e));
      expect({ method, code: error.code, message: error.message }).toEqual({ method, code, message: expect.any(String) });
    }
    // A mint that did not answer stays the engine's.
    node.walletReceiveLightning.mockRejectedValueOnce(refused("No mint could create an invoice: mint.example did not answer"));
    expect(asCliError(await callApi(ctx, "wallet.receive", { amount: 10 }).catch((e: unknown) => e)).code).toBe("engine");
  });

  it("a payment's state that refuses what was asked is said with its code, not as the engine failing", async () => {
    // Found in a bug hunt: each of these was `engine` (exit 1), on two real daemons with a local test mint.
    const { ctx, node } = fake();
    const engine = node.getState;
    node.getState = () => {
      const s = engine();
      s.payments.sent = { id: "sent", linkId: "chat-one", kind: "payment", direction: "out", amount: 3, unit: "sat", state: "settled", createdAt: 3, network: "testnet" } as unknown as typeof s.payments[string];
      s.payments.asked = { id: "asked", linkId: "chat-one", kind: "request", direction: "out", amount: 3, unit: "sat", state: "pending", createdAt: 4, network: "testnet" } as unknown as typeof s.payments[string];
      return s;
    };
    Object.assign(node, {
      reclaimPayment: vi.fn(async (_: unknown): Promise<void> => { throw new Error("Nothing to reclaim"); }),
      checkPayment: vi.fn(async (_: unknown): Promise<void> => { throw new Error("Unknown payment request"); }),
    });
    // The mint asked for the swap of a payment and did not answer: the engine's `SwapUnsettledError`, read by its name.
    const unsettled = Object.assign(new Error("testnut.cashu.space has not answered yet. The payment was not made. The sats set aside for it return to your wallet a few minutes after the mint answers."), { name: "SwapUnsettledError" });
    const cases: [() => void, string, Record<string, unknown>, string, RegExp?][] = [
      [() => {}, "payment.reclaim", { payment: "sent" }, "refused", /^Nothing to reclaim$/],
      [() => {}, "payment.reclaim", { payment: "asked" }, "refused"],
      [() => {}, "payment.check", { chat: "Alice", payment: "sent" }, "bad_request", /^"sent" is a payment you sent: payment check is for a request the contact made of you$/],
      [() => {}, "payment.check", { chat: "Alice", payment: "asked" }, "bad_request", /^"asked" is your own request: /],
      [() => node.payRequest.mockRejectedValueOnce(new Error("This request is no longer open")), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused"],
      [() => {}, "chat.payRequest", { chat: "Alice", payment: "asked" }, "bad_request", /^"asked" is your own request: the contact pays it$/],
      [() => node.walletPayQuote.mockRejectedValueOnce(new Error("This invoice is already paid")), "pay", { target: "lntbs10u1pxyz" }, "refused"],
      [() => node.sendPayment.mockRejectedValueOnce(unsettled), "chat.pay", { chat: "Alice", amount: 3 }, "unavailable", /^testnut\.cashu\.space has not answered yet\. The payment was not made\./],
      // As the engine's payment desk throws it: its NoEcashError, a plain Error that says so with `unsettled`.
      [() => node.sendPayment.mockRejectedValueOnce(Object.assign(new Error(unsettled.message), { unsettled: true })), "chat.pay", { chat: "Alice", amount: 3 }, "unavailable", /^testnut\.cashu\.space has not answered yet\./],
    ];
    const answered = [], wanted = [];
    for (const [arrange, method, params, code, message] of cases) {
      arrange();
      const error = asCliError(await callApi(ctx, method, params).catch((e: unknown) => e));
      answered.push({ method, params, code: error.code, message: error.message });
      wanted.push({ method, params, code, message: message ? expect.stringMatching(message) : expect.any(String) });
    }
    expect(answered).toEqual(wanted);
    // A check of the contact's own request still reaches the engine.
    (node as unknown as { checkPayment: ReturnType<typeof vi.fn> }).checkPayment.mockResolvedValueOnce(undefined);
    expect(await callApi(ctx, "payment.check", { chat: "Alice", payment: "test" })).toEqual({ chat: "chat-one", paymentId: "test" });
  });

  it("a request already paid, with a payment on its way, or paid only through the app's review: not the engine failing", async () => {
    // Found in a bug hunt: each of these was `engine` (exit 1), which a bot may read as "the engine broke, retry".
    const { ctx, node } = fake();
    const engine = node.getState;
    node.getState = () => {
      const s = engine();
      // Requests that name where to pay (`target`): the engine pays them only through a review the person approves.
      s.payments.ark = { id: "ark", linkId: "chat-one", kind: "request", direction: "in", amount: 5, unit: "sat", state: "pending", createdAt: 5, network: "testnet", target: { method: "arkade", network: "testnet", address: "tark1x" } } as unknown as typeof s.payments[string];
      s.payments.chain = { id: "chain", linkId: "chat-one", kind: "request", direction: "in", amount: 5, unit: "sat", state: "pending", createdAt: 6, network: "testnet", target: { method: "bitcoin", network: "testnet", address: "tb1q" } } as unknown as typeof s.payments[string];
      return s;
    };
    Object.assign(node, { checkPayment: vi.fn(async (_: unknown) => undefined) });
    const check = (node as unknown as { checkPayment: ReturnType<typeof vi.fn> }).checkPayment;
    // As the engine throws them: the payment desk's words (payments.ts), and node.ts's `engineError`s.
    const said = (message: string) => () => node.payRequest.mockRejectedValueOnce(new Error(message));
    const known = (engineCode: string, message: string) => () => node.payRequest.mockRejectedValueOnce(Object.assign(new Error(message), { engineCode }));
    const reviewFirst = "Review and explicitly approve this payment before sending";
    const cases: [() => void, string, Record<string, unknown>, string, RegExp][] = [
      [said("You already paid this request"), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused", /^You already paid this request$/],
      [said("A Lightning payment for this request is still pending"), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused", /^A Lightning payment for this request is still pending$/],
      [known("requestHasPayment", "This request already has a payment. Reconcile it before trying again."), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused", /^This request already has a payment\. Reconcile it/],
      [known("requestPaymentInFlight", "This request already has a payment; reconcile it instead"), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused", /^This request already has a payment; reconcile it instead$/],
      // A request the CLI cannot pay: which way of paying it is, and where it is paid.
      [said(reviewFirst), "chat.payRequest", { chat: "Alice", payment: "ark" }, "unavailable", /^This request is paid with Ark: chat pay-request cannot approve that payment, pay it in the app$/],
      [said(reviewFirst), "chat.payRequest", { chat: "Alice", payment: "chain" }, "unavailable", /^This request is paid with on-chain Bitcoin: chat pay-request cannot approve that payment, pay it in the app$/],
      // The CLI's copy of the request knows no way of paying yet (its state not caught up): said without one.
      [said(reviewFirst), "chat.payRequest", { chat: "Alice", payment: "test" }, "unavailable", /^This request is paid through a review: chat pay-request cannot approve that payment, pay it in the app$/],
      [() => check.mockRejectedValueOnce(new Error("This request cannot be paid from another wallet")), "payment.check", { chat: "Alice", payment: "test" }, "refused", /^This request cannot be paid from another wallet$/],
      // Its sibling stays as it was, and an error nobody knows stays the engine's.
      [said("This request is no longer open"), "chat.payRequest", { chat: "Alice", payment: "test" }, "refused", /^This request is no longer open$/],
      [said("Something else broke"), "chat.payRequest", { chat: "Alice", payment: "test" }, "engine", /^Something else broke$/],
      [() => check.mockRejectedValueOnce(new Error("Something else broke")), "payment.check", { chat: "Alice", payment: "test" }, "engine", /^Something else broke$/],
    ];
    const answered = [], wanted = [];
    for (const [arrange, method, params, code, message] of cases) {
      arrange();
      const error = asCliError(await callApi(ctx, method, params).catch((e: unknown) => e));
      answered.push({ method, params, code: error.code, exit: EXIT[error.code], message: error.message });
      wanted.push({ method, params, code, exit: 1, message: expect.stringMatching(message) });
    }
    expect(answered).toEqual(wanted);
  });

  it("pay or ask from a profile with no wallet of the network: refused, naming the wallet to make", async () => {
    // Found in a bug hunt: `chat pay` answered `engine` "Not enough sats in your wallet" (a code a bot may retry) and
    // `chat request` `unavailable` "No mint configured", from a profile that had no wallet at all.
    const { ctx, node } = fake();
    const answer = async (method: string, params: Record<string, unknown>) => asCliError(await callApi(ctx, method, params).catch((e: unknown) => e)).toJSON();
    const short = () => Object.assign(new Error("Not enough sats in your wallet"), { engineCode: "notEnoughSats" });
    // With the wallet, the engine's words, and its code says why.
    node.sendPayment.mockRejectedValueOnce(short());
    expect(await answer("chat.pay", { chat: "Alice", amount: 100 })).toEqual({ code: "refused", message: "Not enough sats in your wallet" });
    const engine = node.getState;
    node.getState = () => { const s = engine(); s.wallet.wallets = []; return s; };
    const none = { code: "refused", message: "You have no Testnet Cashu wallet: ghostly wallet create cashu", details: { reason: "no_wallet" } };
    node.sendPayment.mockRejectedValueOnce(short());
    expect(await answer("chat.pay", { chat: "Alice", amount: 100 })).toEqual(none);
    node.requestPayment.mockRejectedValueOnce(new Error("No mint could create an invoice: No mint configured"));
    expect(await answer("chat.request", { chat: "Alice", amount: 100 })).toEqual(none);
    node.requestPayment.mockRejectedValueOnce(new Error("You have no Testnet Cashu wallet: create one in Wallet → New"));
    expect(await answer("chat.request", { chat: "Alice", amount: 100, rail: "cashu" })).toEqual(none);
    node.sendPayment.mockRejectedValueOnce(short());
    expect(await answer("chat.pay", { chat: "Alice", amount: 100, network: "mainnet", confirmReal: true })).toEqual({ ...none, message: "You have no Mainnet Cashu wallet: ghostly wallet create cashu --network mainnet" });
    // A contact with no wallet is still said first: that is the engine's answer before any of these.
    node.sendPayment.mockRejectedValueOnce(Object.assign(new Error("Your contact has no wallet yet: they need one to pay or be paid"), { engineCode: "contactNoWallet" }));
    expect(await answer("chat.pay", { chat: "Alice", amount: 100 })).toMatchObject({ code: "refused", details: { reason: "contact_no_wallet" } });
  });

  it("faucet, receive or an address from a profile with no wallet of the type: refused, naming the wallet to make", async () => {
    // Found in a bug hunt: each was `unavailable` (try again later) "This wallet has no test mint", "No mint configured"
    // or "No Bitcoin source is set up", on a profile that had no wallet at all.
    const { ctx, node } = fake();
    const answer = async (method: string, params: Record<string, unknown>) => asCliError(await callApi(ctx, method, params).catch((e: unknown) => e)).toJSON();
    const noMint = () => new Error("The faucet did not pay: This wallet has no test mint to ask for test coins");
    // With the wallet, the engine's words stay `unavailable`: its mint or source did not answer.
    node.walletTestCoins.mockRejectedValueOnce(noMint());
    expect(await answer("wallet.faucet", { type: "cashu" })).toMatchObject({ code: "unavailable" });
    const engine = node.getState;
    node.getState = () => { const s = engine(); s.wallet.wallets!.push(...[{ id: "arkade:testnet", type: "arkade", network: "testnet", config: {} }, { id: "bitcoin:testnet", type: "bitcoin", network: "testnet", config: {} }, { id: "usdt:testnet", type: "usdt", network: "testnet", config: {} }] as never[]); return s; };
    // A USDT wallet there but locked, or not connected yet: the engine's words are the way on (unlock it, or wait).
    const locked = "The faucet did not pay: Unlock your USDT wallet or wait for it to connect";
    node.walletTestCoins.mockRejectedValueOnce(new Error(locked));
    expect(await answer("wallet.faucet", { type: "usdt" })).toEqual({ code: "engine", message: locked });
    expect(await answer("wallet.address", { type: "arkade" })).toEqual({ code: "unavailable", message: "No arkade wallet with an address on testnet" });
    node.bitcoinReceiveAddress.mockRejectedValueOnce(new Error("No Bitcoin source is set up"));
    expect(await answer("wallet.address", { type: "bitcoin" })).toEqual({ code: "unavailable", message: "No Bitcoin source is set up" });
    node.getState = () => { const s = engine(); s.wallet.wallets = []; return s; };
    const none = (type: string, name: string) => ({ code: "refused", message: `You have no Testnet ${name} wallet: ghostly wallet create ${type}`, details: { reason: "no_wallet" } });
    node.walletTestCoins.mockRejectedValueOnce(noMint());
    expect(await answer("wallet.faucet", { type: "cashu" })).toEqual(none("cashu", "Cashu"));
    // The faucet of a Lightning card with no source of its own is the test mint's.
    node.walletTestCoins.mockRejectedValueOnce(noMint());
    expect(await answer("wallet.faucet", { type: "lightning" })).toEqual(none("cashu", "Cashu"));
    // Found in a bug hunt: USDT's faucet with no USDT wallet said "Unlock your USDT wallet or wait for it to connect" as
    // `engine`. Told before the faucet is asked.
    node.walletTestCoins.mockClear().mockRejectedValue(new Error(locked));
    expect(await answer("wallet.faucet", { type: "usdt" })).toEqual(none("usdt", "USDT"));
    expect(node.walletTestCoins).not.toHaveBeenCalled();
    node.walletReceiveLightning.mockRejectedValueOnce(new Error("No mint could create an invoice: No mint configured"));
    expect(await answer("wallet.receive", { amount: 100 })).toEqual(none("cashu", "Cashu"));
    node.bitcoinReceiveAddress.mockRejectedValueOnce(new Error("No Bitcoin source is set up"));
    expect(await answer("wallet.address", { type: "bitcoin" })).toEqual(none("bitcoin", "Bitcoin"));
    expect(await answer("wallet.address", { type: "arkade" })).toEqual(none("arkade", "Arkade"));
    node.bitcoinReceiveAddress.mockRejectedValueOnce(new Error("No Bitcoin source is set up"));
    expect(await answer("wallet.address", { type: "bitcoin", network: "mainnet" })).toEqual({ ...none("bitcoin", "Bitcoin"), message: "You have no Mainnet Bitcoin wallet: ghostly wallet create bitcoin --network mainnet" });
  });

  it("a wallet source that is not offered is the person's value, refused before the engine is asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "wallet.create", { type: "bitcoin", provider: "nope" })).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("ghostly wallet list") });
    expect(node.walletCreate).not.toHaveBeenCalled();
    await callApi(ctx, "wallet.create", { type: "bitcoin", provider: "bdk", values: { script: "bip84" } });
    expect(node.walletCreate).toHaveBeenCalledOnce();
  });

  it("a wallet connection link given as --provider is refused without its secret", async () => {
    // Found in a bug hunt: the refusal quoted the value whole, so a NWC link typed in the wrong place printed its secret.
    const { ctx, node } = fake();
    const secret = "b".repeat(64);
    const link = `nostr+walletconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${secret}`;
    const error = asCliError(await callApi(ctx, "wallet.create", { type: "lightning", provider: link }).catch((e: unknown) => e));
    expect({ code: error.code, message: error.message }).toEqual({ code: "bad_request", message: "No lightning source (a wallet connection link) on testnet (ghostly wallet list)" });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(node.walletCreate).not.toHaveBeenCalled();
  });

  it("a source or a field left out, or one the wallet does not take, is refused naming the flag, before the engine is asked", async () => {
    // Found in a bug hunt: each was `engine` (exit 1) in the app's words ("Enter connection uri", "try again"), naming
    // no flag, or the flag was dropped without a word.
    const { ctx, node } = fake();
    const refusal = async (params: Record<string, unknown>) => {
      const error = asCliError(await callApi(ctx, "wallet.create", params).catch((e: unknown) => e));
      return { code: error.code, message: error.message };
    };
    expect(await refusal({ type: "lightning" })).toEqual({ code: "bad_request", message: "lightning needs --provider: one of nwc (ghostly wallet list)" });
    expect(await refusal({ type: "lightning", provider: "nwc" })).toEqual({ code: "bad_request", message: "nwc needs --value uri=<nostr+walletconnect://…>" });
    // A secret given with no name= but with a base64 `=` (a macaroon, a rune, an API key) reads as its own name: never said.
    const macaroon = "AgEDbG5kAvgBAwoQ3b7x9QnQyZk6Y2l8m1Z0aBIBMBoWCgdhZGRyZXNzEgRyZWFkEgV3cml0ZRoTCgRpbmZvEgRyZWFk";
    expect(await refusal({ type: "lightning", provider: "nwc", values: pairs([`${macaroon}==`]) })).toEqual({ code: "bad_request", message: "one --value names no field of nwc: its fields are uri" });
    expect(await refusal({ type: "lightning", provider: "nwc", values: { bogus: "1" } })).toEqual({ code: "bad_request", message: "one --value names no field of nwc: its fields are uri" });
    expect(await refusal({ type: "bitcoin", values: { network: "signet" } })).toEqual({ code: "bad_request", message: "bdk needs --value script=<bip84|bip86>" });
    expect(await refusal({ type: "fedimint" })).toEqual({ code: "bad_request", message: "fedimint needs --invite <fed11…>" });
    expect(await refusal({ type: "spark", network: "mainnet" })).toEqual({ code: "bad_request", message: "spark on mainnet needs --api-key <key> (or api-key=… on --stdin)" });
    expect(await refusal({ type: "cashu", provider: "nwc" })).toEqual({ code: "usage", message: "--provider and --value name a lightning or bitcoin source: not with cashu" });
    expect(await refusal({ type: "cashu", values: { uri: "x" } })).toEqual({ code: "usage", message: "--provider and --value name a lightning or bitcoin source: not with cashu" });
    // WebLN lives in a browser page: never offered to a headless Ghostly, and refused as one it does not have.
    expect(await refusal({ type: "lightning", provider: "webln" })).toMatchObject({ code: "bad_request", message: expect.stringContaining("ghostly wallet list") });
    expect(node.walletCreate).not.toHaveBeenCalled();
    const listed = await callApi(ctx, "wallet.list", {}) as { offers: { type: string; providers?: { id: string }[] }[] };
    expect(listed.offers.find((o) => o.type === "lightning")?.providers?.map((p) => p.id)).toEqual(["nwc"]);
    // Given in full, it reaches the engine.
    await callApi(ctx, "wallet.create", { type: "lightning", provider: "nwc", values: { uri: "nostr+walletconnect://x" } });
    expect(node.walletCreate.mock.calls.at(-1)![0]).toMatchObject({ type: "lightning", providerId: "nwc", values: { uri: "nostr+walletconnect://x" } });
  });

  it("history takes a whole number of entries", async () => {
    const { ctx } = fake();
    await expect(callApi(ctx, "wallet.history", { limit: 1.5 })).rejects.toMatchObject({ code: "bad_request", message: "limit must be a whole number from 1 to 10000" });
    expect(await callApi(ctx, "wallet.history", { limit: 1 })).toEqual({ network: "testnet", history: [{ id: "h" }], recent: [] });
  });

  it("history answers as many entries as --limit asks, past the wallet view's newest 100", async () => {
    // Found in a performance hunt: --limit 500 sliced the view's 100 movements and printed 100, saying nothing.
    const { ctx, node } = fake();
    const answer = await callApi(ctx, "wallet.history", { limit: 500 }) as { network: string; history: { id: string }[] };
    expect(node.walletHistory).toHaveBeenCalledWith({ network: "testnet", limit: 500 });
    expect(answer.network).toBe("testnet");
    expect(answer.history).toHaveLength(500);
    expect(answer.history[499]).toEqual({ id: "tx-499" });
  });

  it("chat request --method usdt reads the amount in USDT, as the app's composer does, and answers the amount asked", async () => {
    // Found in a bug hunt: "5" reached the engine as 5 base units (0.000005 USDT, plus the engine's 1-999 unit tag), and
    // the answer was only {chat, paymentId}: nothing said the request asked about 0.0005 USDT.
    const { ctx, node } = fake();
    const engine = node.getState;
    const saved: EngineState["payments"] = {};
    node.getState = () => {
      const s = engine();
      s.wallet.networks!.testnet = { ...s.wallet.networks!.testnet, usdt: { configured: true, locked: false, read: true, balance: "0", gasBalance: "0", decimals: 6 } } as unknown as NonNullable<typeof s.wallet.networks>["testnet"];
      return { ...s, payments: { ...s.payments, ...saved } };
    };
    // As the engine does: the amount plus a tag of 1-999 base units, saved with the wallet's target.
    node.requestPayment.mockImplementation(async (p) => {
      const { amount, method } = p as unknown as { amount: number; method?: string };
      saved.r1 = method !== "usdt" ? { id: "r1", linkId: "chat-one", kind: "request", direction: "out", amount, unit: "sat", state: "pending", createdAt: 3, network: "testnet" }
        : { id: "r1", linkId: "chat-one", kind: "request", direction: "out", amount: amount + 417, unit: "testusdt", state: "pending", createdAt: 3, network: "testnet",
          target: { method: "usdt", network: "sepolia", provider: "p", asset: "TEST-USDT", unit: "token-base", address: "0x1", chainId: 11155111, token: "0x2", decimals: 6, expiresAt: 9 } } as EngineState["payments"][string];
      return { paymentId: "r1" };
    });
    const request = (argv: string[]) => {
      const command = COMMANDS["chat request"];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command));
      return callApi(ctx, "chat.request", command.params!(parsed, positionals(command, parsed.positionals)));
    };
    expect(await request(["Alice", "5", "--method", "usdt"])).toEqual({ chat: "chat-one", paymentId: "r1", amount: 5_000_417, unit: "testusdt", decimals: 6 });
    expect(node.requestPayment.mock.calls.at(-1)![0]).toMatchObject({ amount: 5_000_000, method: "usdt" });
    await request(["Alice", "0.25", "--method", "usdt"]);
    expect(node.requestPayment.mock.calls.at(-1)![0]).toMatchObject({ amount: 250_000 });
    // More decimals than the token has is the person's value, refused before the engine, as the composer refuses it.
    const calls = node.requestPayment.mock.calls.length;
    await expect(request(["Alice", "0.0000001", "--method", "usdt"])).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/6 decimal places/) });
    // Named as the usage line names it (`chat request <chat> <sats>`): before, "<amount> with --method usdt …".
    for (const typed of ["0", "0.0", "x", "1e3", ".5"]) expect(() => request(["Alice", typed, "--method", "usdt"]), typed).toThrow(/^<sats> with --method usdt is USDT above 0/);
    expect(node.requestPayment).toHaveBeenCalledTimes(calls);
    // `payment list` says the decimals of a token amount; a sats one carries none.
    const listed = await callApi(ctx, "payment.list", {}) as { payments: { id: string; amount: number; unit: string; decimals?: number }[] };
    expect(listed.payments.find((p) => p.id === "r1")).toMatchObject({ amount: 250_417, unit: "testusdt", decimals: 6 });
    expect(listed.payments.find((p) => p.id === "req")).not.toHaveProperty("decimals");
    // Sats stay whole sats, and the answer says them too.
    expect(await request(["Alice", "5"])).toEqual({ chat: "chat-one", paymentId: "r1", amount: 5, unit: "sat" });
    expect(node.requestPayment.mock.calls.at(-1)![0]).toMatchObject({ amount: 5 });
  });
});

describe("real money", () => {

  it("a received Fedimint payment says its network and fedimint as its method", () => {
    const received = { id: "p", linkId: "l", kind: "payment", direction: "in", amount: 1_200, unit: "sat", state: "settled", createdAt: 1, federation: "f" } as const;
    expect(paymentJson({ ...received, network: "testnet" })).toMatchObject({ network: "testnet", method: "fedimint" });
    expect(paymentJson({ ...received, network: "mainnet" })).toMatchObject({ network: "mainnet", method: "fedimint" });
    expect(paymentJson({ id: "r", linkId: "l", kind: "request", direction: "out", amount: 5, unit: "sat", state: "pending", createdAt: 1, federations: ["f"], network: "testnet" }).method).toBe("fedimint");
  });

  // A request with no --rail, which carries mints and an invoice and is paid in ecash by a plain `chat pay-request`,
  // was listed as `lightning`, even once paid in ecash.
  it("a request names every way it can be paid, first the one chat pay-request uses", () => {
    const request = { id: "r", linkId: "l", kind: "request", direction: "in", amount: 50, unit: "sat", state: "settled", createdAt: 1, network: "testnet" } as const;
    expect(paymentJson({ ...request, mints: ["https://mint.test"], invoice: "lntbs1x" })).toMatchObject({ method: "cashu", methods: ["cashu", "lightning"] });
    expect(paymentJson({ ...request, mints: ["https://mint.test"] })).toMatchObject({ method: "cashu", methods: ["cashu"] });
    expect(paymentJson({ ...request, invoice: "lntbs1x" })).toMatchObject({ method: "lightning", methods: ["lightning"] });
    // Paid over Lightning, a request carries the card's mint: that is not a way to pay it in ecash.
    expect(paymentJson({ ...request, invoice: "lntbs1x", mint: "https://mint.test" })).toMatchObject({ method: "lightning", methods: ["lightning"] });
    // A Lightning-only request (`--rail lightning`, or a received invoice-only one) is stored with no mints: `mints: []`.
    expect(paymentJson({ ...request, invoice: "lntbs1x", mints: [] })).toMatchObject({ method: "lightning", methods: ["lightning"] });
    expect(paymentJson({ ...request, invoice: "lntbs1x", mints: [], mint: "https://mint.test" })).toMatchObject({ method: "lightning", methods: ["lightning"] });
    expect(paymentJson({ ...request, kind: "payment", invoice: "lntbs1x", mints: [] })).toMatchObject({ method: "lightning" });
    // A Fedimint request names no mint: a plain `chat pay-request` pays its invoice, its federation's ecash only through a review.
    expect(paymentJson({ ...request, federations: ["f"], invoice: "lntbs1x" })).toMatchObject({ method: "lightning", methods: ["lightning", "fedimint"] });
    // A payment row is paid one way: it has no list.
    expect(paymentJson({ ...request, kind: "payment", mint: "https://mint.test" })).not.toHaveProperty("methods");
  });

  it("no spend on Mainnet without confirmReal, and confirmedReal only with it", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "pay", { target: "lnbc10u1pxyz", network: "mainnet" })).rejects.toMatchObject({ code: "confirm" });
    await expect(callApi(ctx, "chat.pay", { chat: "Alice", amount: 5, network: "mainnet" })).rejects.toMatchObject({ code: "confirm" });
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "req" })).rejects.toMatchObject({ code: "confirm" });
    expect(node.walletPayQuote).not.toHaveBeenCalled();
    expect(node.sendPayment).not.toHaveBeenCalled();
    expect(node.payRequest).not.toHaveBeenCalled();

    await callApi(ctx, "pay", { target: "lnbc10u1pxyz", network: "mainnet", confirmReal: true });
    expect(node.walletPayQuote).toHaveBeenCalledWith({ quote: "q", mint: "m", confirmedReal: true });
    await callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "req", confirmReal: true });
    expect(node.payRequest.mock.calls.at(-1)![0]).toMatchObject({ network: "mainnet", confirmedReal: true });

    // Test coins (the default, whatever the invoice's prefix): nothing to confirm, and no confirmedReal passed.
    await callApi(ctx, "pay", { target: "lnbc10u1pxyz" });
    expect(node.walletPayQuote.mock.calls.at(-1)![0]).toEqual({ quote: "q", mint: "m" });
    await callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "test" });
    expect(node.payRequest.mock.calls.at(-1)![0]).not.toHaveProperty("confirmedReal");
  });

  it("pay --chat names the chat the invoice came from, so a Testnet one is said paid to its contact, as a chat card's Pay does", async () => {
    const { ctx, node } = fake();
    await callApi(ctx, "pay", { target: "lightning:lntbs10u1pxyz", chat: "Alice" });
    expect(node.walletPayQuote.mock.calls.at(-1)![0]).toEqual({ quote: "q", mint: "m", linkId: "chat-one", invoice: "lntbs10u1pxyz" });
    // An address's invoice is its server's, never one of the contact's; a chat nobody joined has nobody to tell.
    await expect(callApi(ctx, "pay", { target: "alice@example.com", amount: 5, chat: "Alice" })).rejects.toMatchObject({ code: "usage" });
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", chat: "Bob" })).rejects.toMatchObject({ code: "unavailable" });
    expect(node.walletPayQuote).toHaveBeenCalledTimes(1);
  });

  it("a fee above --max-fee is refused before paying", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", maxFee: 2 })).rejects.toMatchObject({ code: "refused" });
    expect(node.walletPayQuote).not.toHaveBeenCalled();
  });

  it("an invoice for another amount than --amount is refused before paying", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", amount: 5 })).rejects.toMatchObject({ code: "refused", message: expect.stringMatching(/10 sats.*5/) });
    expect(node.walletPayQuote).not.toHaveBeenCalled();
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", amount: 10 })).resolves.toMatchObject({ amount: 10, paid: true });
    expect(node.walletPayQuote).toHaveBeenCalledTimes(1);
  });

  it("pay's refusals say 1 sat, not 1 sats", async () => {
    // Found in a bug hunt: "takes from 1 to 1 sats", "The invoice asks 1 sats" and "The fee may reach 1 sats" (a 1-sat
    // fee reserve with --max-fee 0 is common).
    const { ctx, node } = fake();
    node.walletQuoteInvoice.mockResolvedValue({ quote: "q", mint: "m", amount: 1, feeReserve: 1 });
    await expect(callApi(ctx, "pay", { target: "lntbs10n1pxyz", maxFee: 0 })).rejects.toMatchObject({ code: "refused", message: "The fee may reach 1 sat, more than the 0 allowed" });
    await expect(callApi(ctx, "pay", { target: "lntbs10n1pxyz", amount: 2 })).rejects.toMatchObject({ code: "refused", message: "The invoice asks 1 sat, not the 2 given with --amount" });
    Object.assign(node, { lnurlResolve: vi.fn(async () => ({ id: "l", domain: "example.com", minSat: 1, maxSat: 1 })) });
    await expect(callApi(ctx, "pay", { target: "alice@example.com", amount: 2 })).rejects.toMatchObject({ code: "refused", message: "example.com takes from 1 to 1 sat" });
    node.walletQuoteInvoice.mockResolvedValue({ quote: "q", mint: "m", amount: 10, feeReserve: 3 });
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", maxFee: 2 })).rejects.toMatchObject({ message: "The fee may reach 3 sats, more than the 2 allowed" });
    expect(node.walletPayQuote).not.toHaveBeenCalled();
  });

  it("a fraction of a sat is refused as a bad request, as the CLI's flags refuse it", async () => {
    // Found in a bug hunt: over the socket `chat.pay {amount: 1.5}` reached the engine with the fraction (refused there
    // as an engine error), and `pay {maxFee: 0.5}` was taken as a cap.
    const { ctx, node } = fake();
    node.walletQuoteInvoice.mockResolvedValue({ quote: "q", mint: "m", amount: 10, feeReserve: 0 });
    Object.assign(node, { lnurlResolve: vi.fn(async () => ({ id: "l", domain: "example.com", minSat: 1, maxSat: 1000 })), lnurlInvoice: vi.fn(async () => ({ invoice: "lntbs10u1pxyz" })) });
    const whole = (name: string, min: number) => ({ code: "bad_request", message: `${name} must be a whole number from ${min} to ${Number.MAX_SAFE_INTEGER}` });
    await expect(callApi(ctx, "chat.pay", { chat: "Alice", amount: 1.5 })).rejects.toMatchObject(whole("amount", 1));
    await expect(callApi(ctx, "chat.request", { chat: "Alice", amount: 2.5 })).rejects.toMatchObject(whole("amount", 1));
    await expect(callApi(ctx, "wallet.receive", { amount: 100.5 })).rejects.toMatchObject(whole("amount", 1));
    await expect(callApi(ctx, "pay", { target: "alice@example.com", amount: 10.5 })).rejects.toMatchObject(whole("amount", 1));
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", amount: 10.5 })).rejects.toMatchObject(whole("amount", 1));
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", maxFee: 0.5 })).rejects.toMatchObject(whole("maxFee", 0));
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "test", maxFee: 0.5 })).rejects.toMatchObject(whole("maxFee", 0));
    for (const spy of [node.sendPayment, node.requestPayment, node.walletReceiveLightning, node.walletPayQuote, node.payRequest]) expect(spy).not.toHaveBeenCalled();
    // A USDT amount given as text is still USDT, turned into base units.
    await expect(callApi(ctx, "chat.request", { chat: "Alice", amount: "0.25", method: "usdt" })).resolves.toMatchObject({ paymentId: "r1" });
    expect(node.requestPayment.mock.calls.at(-1)![0]).toMatchObject({ amount: 250_000 });
  });

  it("pay over the socket refuses a fraction of a sat, and a bad --amount before the mint is asked", async () => {
    const { ctx, node } = fake();
    const lnurlResolve = vi.fn(async () => ({ id: "l", domain: "example.com", minSat: 1, maxSat: 100 }));
    Object.assign(node, { lnurlResolve });
    await expect(callApi(ctx, "pay", { target: "alice@example.com", amount: 1.5 })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/^amount must be a whole number/) });
    expect(lnurlResolve).not.toHaveBeenCalled();
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", amount: 0 })).rejects.toMatchObject({ code: "bad_request" });
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", maxFee: 0.5 })).rejects.toMatchObject({ code: "bad_request", message: expect.stringMatching(/^maxFee must be a whole number/) });
    expect(node.walletQuoteInvoice).not.toHaveBeenCalled();
  });
});

describe("a chat whose invite nobody took", () => {
  it("pay and connect say so at once, before the engine dials a contact that is not there", async () => {
    // Found in a bug hunt: `chat pay` waited 15 s and `chat connect` 25 s, then answered `engine` "Could not connect to the peer".
    const { ctx, node } = fake();
    await expect(callApi(ctx, "chat.pay", { chat: "Bob", amount: 10 })).rejects.toMatchObject({ code: "unavailable", message: expect.stringMatching(/invite/) });
    await expect(callApi(ctx, "chat.connect", { chat: "Bob" })).rejects.toMatchObject({ code: "unavailable", message: expect.stringMatching(/invite/) });
    expect(node.sendPayment).not.toHaveBeenCalled();
    expect(node.connect).not.toHaveBeenCalled();
    expect(await callApi(ctx, "chat.pay", { chat: "Alice", amount: 10 })).toEqual({ chat: "chat-one", paymentId: "p1" });
  });

  it("someone else used first: pay and connect refuse at once with the taken sentence, as send does", async () => {
    // Found in a bug hunt: `chat connect` dialed for 120 s, then answered `timeout`, a code a bot retries.
    const { ctx, node } = fake();
    const taken = { code: "refused", message: INVITE_TAKEN };
    await expect(callApi(ctx, "chat.connect", { chat: "Carol" })).rejects.toMatchObject(taken);
    await expect(callApi(ctx, "chat.pay", { chat: "Carol", amount: 10 })).rejects.toMatchObject(taken);
    expect(node.connect).not.toHaveBeenCalled();
    expect(node.sendPayment).not.toHaveBeenCalled();
  });
});

describe("payments in one millisecond", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // The engine names a sent payment's or request's row after its time (`me_<timestamp>`): each needs its own, or the
  // chat keeps only one of them.
  it("give each payment and request its own time, never going back", async () => {
    const { ctx, node } = fake();
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await Promise.all([
      callApi(ctx, "chat.pay", { chat: "Alice", amount: 1 }),
      callApi(ctx, "chat.pay", { chat: "Alice", amount: 2 }),
      callApi(ctx, "chat.request", { chat: "Alice", amount: 3 }),
    ]);
    await callApi(ctx, "chat.pay", { chat: "Alice", amount: 4 });
    const times = [...node.sendPayment.mock.calls.slice(0, 2), node.requestPayment.mock.calls[0]!, node.sendPayment.mock.calls[2]!].map(([p]) => p.timestamp);
    expect(new Set(times).size).toBe(4);
    expect(times[3]).toBeGreaterThan(Math.max(...times.slice(0, 3)));
  });
});

describe("a wallet or payment param sent as null", () => {
  // A null went past an `undefined` check to `oneOf` and `num`, read as Testnet, Cashu, Lightning or 0: a null network
  // listed Testnet only, a null maxFee refused any fee, a null via paid over Lightning.
  it("is left out, as on the command line", async () => {
    const { ctx, node } = fake();
    const listed = await callApi(ctx, "wallet.list", { network: null }) as { offers: { type: string; network: string }[] };
    expect(listed.offers).toContainEqual(expect.objectContaining({ type: "spark", network: "mainnet" }));
    expect((await callApi(ctx, "payment.list", { chat: null }) as { payments: { id: string }[] }).payments.map((p) => p.id)).toEqual(["req", "test"]);

    await callApi(ctx, "chat.accept", { chat: "Alice", method: "cashu", networks: null });
    expect(node.setChatPaymentMethods).toHaveBeenLastCalledWith({ linkId: "chat-one", methods: { cashu: true } });
    // No method is what the chat takes, nothing changed: it turned Cashu on (or off with on: false).
    expect(await callApi(ctx, "chat.accept", { chat: "Alice", method: null })).toMatchObject({ chat: "chat-one" });
    await expect(callApi(ctx, "chat.accept", { chat: "Alice", method: null, on: false })).rejects.toThrow("on and networks change one method: name it");
    // A null on or networks next to no method is left out too: a read, not refused.
    expect(await callApi(ctx, "chat.accept", { chat: "Alice", on: null })).toMatchObject({ chat: "chat-one" });
    expect(await callApi(ctx, "chat.accept", { chat: "Alice", networks: null })).toMatchObject({ chat: "chat-one" });
    expect(node.setChatPaymentMethods).toHaveBeenCalledTimes(1);

    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", maxFee: null })).resolves.toMatchObject({ feeReserve: 3, paid: true });
    // A null chat names none: it was looked up as a chat (refused), and next to an address refused as an invoice's chat.
    await expect(callApi(ctx, "pay", { target: "lntbs10u1pxyz", chat: null })).resolves.toMatchObject({ paid: true });
    expect(payShape({ target: "bob@example.com", chat: null })).toMatchObject({ text: "bob@example.com" });

    await callApi(ctx, "chat.request", { chat: "Alice", amount: 10, method: null, rail: null });
    expect(node.requestPayment.mock.lastCall![0]).not.toHaveProperty("method");
    expect(node.requestPayment.mock.lastCall![0]).not.toHaveProperty("rail");

    await callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "test", via: null, maxFee: null });
    expect(node.payRequest.mock.lastCall![0]).not.toHaveProperty("via");
    expect(node.payRequest.mock.lastCall![0]).not.toHaveProperty("maxFee");
  });
});
