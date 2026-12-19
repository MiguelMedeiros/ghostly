import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { decodeBolt11, parsePaymentAmount, type WalletNetwork } from "@ghostly/core";
import type { EngineState, GroupView, NetworkWalletsView, PaymentView, PendingOnchainSwapView, WalletInstanceView, WalletOffer, WalletType } from "@ghostly/browser/shared/types";
import { parsePayLink } from "@ghostly/browser/shared/payLinks";
import { isTerminalOnchainSwapState } from "@ghostly/browser/engine/cashuOnchainRows";
import { bool, chatOf, given, inviteTaken, node, num, oneOf, onlyKeys, ownChatOf, paymentsOf, sentAt, state, str, type ApiContext, type Lookup, type Method, type Params } from "./apiKit";
import { paymentNetwork } from "@ghostly/browser/engine/paymentAdapters/walletInstances";
import { CASHU_MINT_SOURCE } from "@ghostly/browser/engine/paymentAdapters/providers/cashuMint";
import { normalizeMintUrl } from "@ghostly/browser/engine/wallet";
import { CliError, shownValue, type ErrorCode } from "./errors";
import { ADDRESS_TYPES, CHAT_METHODS, PAY_METHODS, WALLET_TYPES } from "./words";
import { checkGuardedSize, findSecret, secretWords } from "./secretGuard";
import { shellWord } from "./shellWord";
import { takesOnly } from "./moneyKeys";
import { isLocalHost } from "../../../apps/ui/src/lib/localHost";

/**
 * Wallets and payments (WISP 1100, phase 2): the app's wallet deck and a chat's payment sheet, as methods. Test
 * networks move nothing real. On Mainnet every spend passes `confirmedReal`, which the engine requires, only when the
 * call says `confirmReal: true` (the CLI's `--confirm-real`): no flag, no spend.
 */

const NETWORKS = ["mainnet", "testnet"] as const;

/**
 * What the app has and a headless Ghostly cannot run yet, and why (WISP 1100 § Wallet SDKs on Node). New offers
 * them as unavailable; creating one is refused before the engine is asked.
 */
export const NODE_GAPS: Partial<Record<WalletType, string>> = {
  bark: "Bark's SDK ships a browser build only: its WebAssembly needs a browser window. Use it from the app.",
};

/** Sources the engine lists that live in a browser page (`window.webln`): a headless Ghostly never offers them. */
const BROWSER_SOURCES = new Set(["webln"]);

/** The sources of an offer a headless Ghostly can connect. */
const nodeSources = (offer: WalletOffer | undefined) => offer?.providers?.filter((p) => !BROWSER_SOURCES.has(p.id));

/**
 * What `wallet create` was given checked against the offer's own form, before the engine is asked: a source, a field
 * or a flag left out, or one the wallet does not take, is the person's value, said naming the flag. Before, the engine
 * refused it in the app's words ("Enter connection uri", "Nothing was saved; try again") as `engine`, or the flag was
 * dropped without a word.
 */
function createChecked(type: WalletType, n: WalletNetwork, offer: WalletOffer | undefined, provider: string | undefined, values: Record<string, string>, params: Params): void {
  if (type !== "lightning" && type !== "bitcoin") {
    if (provider || Object.keys(values).length) throw new CliError("usage", `--provider and --value name a lightning or bitcoin source: not with ${type}`);
    if (offer?.needs === "invite" && !str(params, "invite")?.trim()) throw new CliError("bad_request", `${type} needs --invite <fed11…>`);
    if (offer?.needs === "apiKey" && !str(params, "apiKey")?.trim()) throw new CliError("bad_request", `${type} on ${n} needs --api-key <key> (or api-key=… on --stdin)`);
    return;
  }
  // None offered on this network: the engine says why.
  const sources = nodeSources(offer);
  if (!sources?.length) return;
  if (!provider) throw new CliError("bad_request", `${type} needs --provider: one of ${sources.map((p) => p.id).join(", ")} (ghostly wallet list)`);
  const source = sources.find((p) => p.id === provider);
  // A value that names no source is said as `shownValue` says it: a connection link typed here carries its secret.
  if (!source) throw new CliError("bad_request", `No ${type} source ${shownValue(provider)} on ${n} (ghostly wallet list)`);
  const unknown = Object.keys(values).find((name) => !source.fields.some((f) => f.name === name));
  // Never the name itself: a secret given with no name= but with a base64 `=` (a macaroon, a rune) reads as one (`pairs`).
  if (unknown) throw new CliError("bad_request", `one --value names no field of ${provider}: ${source.fields.length ? `its fields are ${source.fields.map((f) => f.name).join(", ")}` : "it has no fields"}`);
  const missing = source.fields.find((f) => !f.optional && !f.defaults?.[n] && !values[f.name]?.trim());
  if (missing) throw new CliError("bad_request", `${provider} needs --value ${missing.name}=<${missing.options?.map((o) => o.value).join("|") ?? missing.placeholder ?? missing.label.toLowerCase()}>`);
}

const network = (params: Params, fallback: WalletNetwork = "testnet") => oneOf(params, "network", NETWORKS, fallback);

/** `confirmedReal` for the engine: only when the caller confirmed real money, and only then. */
const real = (params: Params): { confirmedReal?: true } => (bool(params, "confirmReal") ? { confirmedReal: true } : {});

function netView(s: EngineState, n: WalletNetwork): NetworkWalletsView | undefined {
  return s.wallet.networks?.[n];
}

/** A Lightning card named by `card` on the network asked: one that is not there is not_found, before the engine is asked. */
function lightningCard(ctx: ApiContext, params: Params): void {
  const n = network(params), card = str(params, "card", true);
  if (!netView(state(ctx), n)?.lightnings?.some((c) => c.card === card)) throw new CliError("not_found", `No Lightning card ${shownValue(card)} on ${n} (ghostly wallet list)`);
}

/**
 * The card a payment, a request or a wallet command names. "" (an unset variable in a script: `--card "$CARD"`) is a
 * usage error: taken as not given, it moved money through, or removed, the network's default card or the whole wallet.
 */
function cardParam(params: Params): string | undefined {
  if (params.card === "") throw new CliError("usage", "--card needs a Lightning card id (ghostly wallet list)");
  return str(params, "card");
}

/**
 * The Lightning card `card` names, checked before the engine is asked: given with another type of wallet it is a usage
 * error, and one not on the network is not_found. Before, the engine dropped it for every type but Lightning, so a card
 * that named nothing removed the whole wallet of that type and the answer echoed the card as removed.
 */
function cardOf(ctx: ApiContext, params: Params, type: WalletType): string | undefined {
  const card = cardParam(params);
  if (card === undefined) return undefined;
  if (type !== "lightning") throw new CliError("usage", `--card names a Lightning card: not with ${type}`);
  lightningCard(ctx, params);
  return card;
}

/**
 * The engine opens the federations joined before in the background as it starts. A daemon has long done so when a call
 * comes; a one-shot command waits for them (at most 30 s) before its balances are read or money moves through one.
 * A read run opens the profile offline, which opens none (`NodeOptions.offline`): it waited the whole 30 s for them.
 * Each look reads the engine's wallets alone (`walletView`, what `state(ctx).wallet` is): it built every chat's and
 * group's view twice, 8 times a second for up to 30 s, on the thread the federations open on.
 */
async function federationsOpen(ctx: ApiContext, ms = 30_000): Promise<void> {
  if (ctx.mode !== "one-shot" || node(ctx).options?.offline) return;
  const until = Date.now() + ms;
  const connecting = () => NETWORKS.some((n) => (node(ctx).walletView.networks?.[n]?.fedimint?.federations ?? []).some((f) => f.status === "connecting"));
  while (connecting() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 250));
}

/**
 * An Arkade, Bark, Spark or USDT balance, known only once the wallet is open and read it: until then the view holds 0
 * (USDT "0", also offline for good), which the app's total shows as "?" (walletTotals). `null` with `status` `locked` or
 * `reading`, never a 0 a script takes for the balance.
 */
function readBalance<T extends number | string>(view: { locked: boolean; read?: true; balance: T } | undefined): { balance: T | null; status: string | null } {
  if (!view) return { balance: null, status: null };
  if (view.locked) return { balance: null, status: "locked" };
  return view.read ? { balance: view.balance, status: null } : { balance: null, status: "reading" };
}

/**
 * A Lightning card's or an on-chain wallet's balance, as the app's total counts it (walletTotals `source`): read,
 * connected and fresh. Before its first read, the view holds the last balance read (`balanceAt`), even one a daemon
 * read days ago, while it is `connecting`; a read that failed keeps the last one with an `error`. Neither is the
 * balance now: `null`, with that `status` (`reading` for one connected but not read yet), never an old amount. A
 * source read that shares no balance (NWC without `get_balance`) is `null` as `ready`: it will never say one.
 */
function sourceBalance(view: { status: string; read?: true; balance?: number; balanceAt?: number; error?: string } | undefined): { balance: number | null; status: string | null } {
  if (!view) return { balance: null, status: null };
  if (view.status === "ready" && view.read && view.balanceAt === undefined && !view.error) return { balance: view.balance ?? null, status: view.status };
  return { balance: null, status: view.status === "ready" ? (view.error ? "error" : "reading") : view.status };
}

/**
 * One wallet of the deck with its balance, in its own unit. Never a key, a phrase or a token. A balance not read yet
 * is `null`, with `status` saying why (`locked`, `reading`, `connecting`, `error`). The Cashu wallet also says its
 * `setAside`: sats held for a payment or a swap the mints have not settled yet, in no balance and not gone, as the app's
 * card says ("12 test sats set aside"); `wallet remove` counts them.
 */
export function walletJson(instance: WalletInstanceView, s: EngineState) {
  const view = netView(s, instance.network);
  let balance: number | string | null = null, unit = "sat", address: string | null = null, status: string | null = null, error: string | null = null;
  switch (instance.type) {
    case "cashu": balance = view?.balance ?? null; break;
    case "lightning": {
      const card = view?.lightnings?.find((c) => c.card === instance.card);
      // Through the mints, the card pays from and into the Cashu balance, which the app's card shows (walletCardData):
      // its own copy is read again only every 15 s, so after a payment it answered the balance from before it.
      if (card?.providerId === CASHU_MINT_SOURCE) { balance = view?.balance ?? null; status = card.status; } else ({ balance, status } = sourceBalance(card));
      error = card?.error ?? null;
      break;
    }
    case "arkade": ({ balance, status } = readBalance(view?.ark)); address = view?.ark?.address ?? null; error = view?.ark?.error ?? null; break;
    case "bark": ({ balance, status } = readBalance(view?.bark)); error = view?.bark?.error ?? null; break;
    case "spark": ({ balance, status } = readBalance(view?.spark)); address = view?.spark?.address ?? null; error = view?.spark?.error ?? null; break;
    case "bitcoin": ({ balance, status } = sourceBalance(view?.bitcoin)); address = view?.bitcoin?.address ?? null; error = view?.bitcoin?.error ?? null; break;
    case "fedimint": {
      // Every federation read, or the balance is not known (the app's total says "?"): one that did not answer could hold the most.
      const federations = view?.fedimint?.federations ?? [];
      const known = federations.every((f) => f.read && f.status === "ready");
      balance = known ? view?.fedimint?.balance ?? null : null;
      status = known ? null : federations.some((f) => f.status === "error") ? "error" : "reading";
      error = view?.fedimint?.error ?? federations.find((f) => f.error)?.error ?? null;
      break;
    }
    case "usdt": ({ balance, status } = readBalance(view?.usdt)); unit = "token-base"; address = view?.usdt?.address ?? null; error = view?.usdt?.error ?? null; break;
  }
  return {
    id: instance.id, type: instance.type, network: instance.network,
    ...(instance.card ? { card: instance.card, name: instance.name ?? null, receive: !!instance.receive } : {}),
    balance, ...(instance.type === "cashu" && { setAside: view?.setAside ?? 0 }), unit, address, status, error, config: instance.config,
  };
}

/** A token amount (USDT) is in base units: its `decimals` say how many make one. Sats carry none. */
const tokenDecimals = (p: PaymentView): { decimals?: number } => (p.target?.method === "usdt" ? { decimals: p.target.decimals ?? 6 } : {});

/** USDT typed as the app's composer takes it ("5", "0.25") in base units: more decimals than the token has is refused. */
function tokenUnits(text: string, decimals: number): number {
  try {
    const units = parsePaymentAmount(text.trim(), decimals);
    if (units > 0) return units;
  } catch (error) {
    throw new CliError("bad_request", `amount: ${(error as Error).message}`);
  }
  throw new CliError("bad_request", "amount must be above 0");
}

/**
 * The group a payment is of, whichever link it went over: only a request to the whole group names its group itself
 * (`p.group`). A member paying it over their edge, a member's request that came to me over it, and a community member's
 * payment on `cpay:<group>:<key>` carry the edge's or the `cpay:` link as their chat, which `chat show` does not know.
 * `payment list` and the `payment.*` events read it alike. The edges' map is built once, on the first payment it is
 * asked for.
 */
export function paymentGroupOf(groups: readonly Pick<GroupView, "id" | "members">[]): (p: Pick<PaymentView, "group" | "linkId">) => string | undefined {
  let edges: Map<string, string> | undefined;
  return (p) => p.group
    ?? (edges ??= new Map(groups.flatMap((g) => g.members.flatMap((m) => (m.edge ? [[m.edge.linkId, g.id] as const] : []))))).get(p.linkId)
    ?? parsePayLink(p.linkId)?.groupId;
}

/** A payment as the CLI gives it. `group`: the group it is of (`paymentGroupOf`), by default only the one it names. */
export function paymentJson(p: PaymentView, group = p.group) {
  // First the way `chat pay-request` pays it: Cashu ecash before the invoice, but a Fedimint request's invoice before its
  // federation (its ecash goes through a review); a request lists every way. A request's ecash is the `mints` it offers:
  // its `mint` is the Lightning card's, written when it is paid over Lightning. A request with no ecash keeps `mints: []`.
  const cashu = p.kind === "request" ? !!p.mints?.length : !!(p.mint || p.mints?.length);
  const ecash = p.federation || p.federations ? ["fedimint"] : cashu ? ["cashu"] : [];
  const lightning = p.invoice ? ["lightning"] : [];
  const methods = p.target ? [p.target.method] : p.kind === "request" && ecash[0] === "fedimint" ? [...lightning, ...ecash] : [...ecash, ...lightning];
  return {
    id: p.id, chat: p.linkId, kind: p.kind, direction: p.direction, amount: p.amount, unit: p.unit, ...tokenDecimals(p), memo: p.memo ?? null,
    state: p.state, error: p.error ?? null, network: paymentNetwork(p), method: methods[0] ?? null, ...(p.kind === "request" ? { methods } : {}),
    createdAt: p.createdAt, ...(group ? { group } : {}), ...(p.closed ? { closed: true } : {}), ...(p.txid ? { txid: p.txid } : {}),
  };
}

const isInvoice = (text: string) => /^(lightning:)?ln(bc|tb|tbs|sb|bcrt)[0-9a-z]+$/i.test(text.trim());
const isLnurl = (text: string) => /^(lightning:)?lnurl[0-9a-z]+$/i.test(text.trim()) || /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(text.trim());

/**
 * The engine refusing the mint URL the person typed (not a URL, or not https): their value, so `bad_request`, as
 * `service add` says; before, it was `engine` (exit 1), which a bot reads as the engine failing and may retry. Read by
 * its shape: the engine's `EngineError` carries `engineCode`.
 */
/** A payment's memo: the contact reads it as a message's text, so the secret guard of `send` holds (docs/CLI.md § Safety). */
function memoOf(params: Params, verb: string, field: "memo" | "comment" = "memo"): string | undefined {
  const memo = str(params, field);
  if (memo && !bool(params, "force")) {
    checkGuardedSize(memo, `The ${field}`);
    const secret = findSecret(memo);
    if (secret) throw new CliError("confirm", `The ${field} looks like ${secretWords(secret)}; ${verb} with --force if you mean to`, { kind: secret.kind });
  }
  return memo || undefined;
}

/**
 * What `pay` reads of its own words, the target's shape among them: checked again before a one-shot opens the profile
 * (`refuseBeforeStart`), where a target that is no invoice, address or LNURL started every saved chat to be refused.
 */
export function payShape(params: Params): { comment?: string; text: string; card?: string } {
  // A Lightning address's comment reaches its owner as a memo reaches a contact (agents#1624).
  const comment = memoOf(params, "pay", "comment");
  const text = str(params, "target", true).trim();
  const card = cardParam(params);
  // The chat the invoice was found in: on Testnet its contact is told it was paid, as a chat card's Pay tells it. A test
  // mint says every invoice is paid, so one from `wallet receive` is credited only on its payer's word.
  if (given(params, "chat") && !isInvoice(text)) throw new CliError("usage", "--chat names the chat an invoice came from: an address's or LNURL's invoice is its server's");
  if (!isInvoice(text) && !isLnurl(text)) throw new CliError("bad_request", "Not a Lightning invoice, Lightning address or LNURL");
  return { comment, text, card };
}

/** The token `wallet redeem` takes, refused as the engine refuses one Cashu's library cannot read (`refuseBeforeStart`). */
export async function tokenShape(params: Params): Promise<string> {
  const token = str(params, "token", true).trim();
  const { getTokenMetadata } = await import("@cashu/cashu-ts");
  try { getTokenMetadata(token); } catch { throw new CliError("bad_request", "That is not a valid ecash token"); }
  return token;
}

/** The mint URL `wallet add-mint` takes, refused in the engine's words when it is no URL or not https (`refuseBeforeStart`). */
export function mintUrlShape(params: Params): string {
  const url = str(params, "url", true);
  try { normalizeMintUrl(url); } catch (error) { throw badMintUrl(error) ? new CliError("bad_request", (error as Error).message) : error; }
  return url;
}

/** A count of sats in a refusal: "1 sat", "2 sats". */
const satsText = (n: number) => `${n} sat${n === 1 ? "" : "s"}`;

/**
 * What `pay` says with `paid: false`: the payment is not known paid yet. The mint (or the card's source) holds it
 * pending, or its answer was lost; the engine keeps asking and never pays it twice. Before, the answer said `paid:
 * false` and nothing else, and no read showed the sats the Cashu wallet set aside for it. Said in the
 * words of the app's Cashu card ("set aside", `wallet.cashu.setAsideInfo`).
 */
function notPaidYet(ctx: ApiContext, n: WalletNetwork, source: string, amount: number, feeReserve: number): string {
  const running = ctx.mode === "one-shot" ? " while this profile runs (`ghostly daemon --detach`)" : "";
  if (source !== CASHU_MINT_SOURCE) {
    return `Not paid yet: your Lightning source has not confirmed this payment (it is pending, or its answer was lost). It is asked again${running} and never paid twice: \`ghostly wallet history\` lists it under \`recent\` by its \`paymentHash\`, pending until it settles, then paid or failed.`;
  }
  const total = amount + feeReserve, one = total === 1;
  const sats = `${total} ${n === "testnet" ? "test sat" : "sat"}${one ? " is" : "s are"}`;
  return `Not paid yet: the mint has not settled this payment (it is pending, or its answer was lost). ${sats} set aside for it, out of the balance: ${one ? "it leaves with the payment, or comes back" : "they leave with the payment, or come back"} to the balance if the mint says it failed. It settles by itself: the wallet keeps asking the mint${running} and never pays it twice. \`ghostly wallet list\` shows ${one ? "it" : "them"} as the Cashu wallet's \`setAside\`, and \`ghostly wallet history\` lists the payment under \`recent\` by its \`paymentHash\`: pending now, then paid or failed.`;
}

/**
 * The same invoice paid again while its first payment is not settled: never paid twice, so `refused` (don't send the
 * same again), naming the payment and where it shows. It was `engine` (exit 1), which a bot reads as the engine failing
 * and may retry.
 */
function beingPaid(error: unknown, paymentHash: string | null): unknown {
  if (!(error instanceof Error) || !/^This invoice is already being paid$/.test(error.message)) return error;
  return new CliError("refused", "This invoice is already being paid: it is not settled yet, and is never paid twice (ghostly wallet history)", { reason: "pending", paymentHash });
}

/**
 * The network's Lightning cards' latest operations, newest first: what the app's card lists as Recent (`recent` of the
 * engine's view), each by its payment hash with its state. A payment left pending shows here until it settles, then
 * as paid or failed; `history` holds only the Cashu movements that settled.
 */
function lightningRecent(s: EngineState, n: WalletNetwork) {
  return (netView(s, n)?.lightnings ?? []).flatMap((c) => (c.recent ?? []).map((op) => ({
    card: c.card, direction: op.direction, paymentHash: op.paymentHash, amount: op.amount, fee: op.fee ?? null, state: op.state,
    error: op.error ?? null, createdAt: op.createdAt, settledAt: op.settledAt ?? null,
  }))).sort((a, b) => b.createdAt - a.createdAt);
}

function badMintUrl(error: unknown): boolean {
  const code = error instanceof Error ? (error as { engineCode?: unknown }).engineCode : undefined;
  return code === "invalidMintUrl" || code === "mintNotHttps";
}

/** What the engine's faucet says with no test mint to ask. */
const NO_TEST_MINT = /^The faucet did not pay: This wallet has no test mint\b/;

/**
 * The engine's wallet refusals about what the person asked, by the words it writes (they carry no `engineCode`): a
 * wallet or card that is not there, a token or invoice that is not one, a wallet already made, no mint or source to do
 * it with. Before, each was `engine` (exit 1), which a bot reads as the engine failing and may retry. With no wallet of
 * the type at all, `wallet faucet`, `wallet receive` and `wallet address` say which to make first (`noWalletOf`).
 */
const WALLET_REFUSALS: [RegExp, ErrorCode][] = [
  [/^There is no .+ to remove$/, "not_found"],
  [/^That Lightning card is gone\b/, "not_found"],
  [/^That is not a (valid ecash token|Lightning invoice)$/, "bad_request"],
  [/^You already have a .+ wallet$/, "refused"],
  [/^No mint could create an invoice: No mint configured$/, "unavailable"],
  [/^No Bitcoin source is set up$/, "unavailable"],
  [NO_TEST_MINT, "unavailable"],
  [/^Ghostly cannot ask this wallet's faucet by itself\b/, "unavailable"],
  // What a payment's state refuses: a payment the contact took (or a request) has nothing to take back, a request or an
  // invoice already paid is not paid again.
  [/^Nothing to (reclaim|take back)$/, "refused"],
  [/^This request is no longer open$/, "refused"],
  [/^This invoice is already paid$/, "refused"],
  // A request with a payment of mine on its way (ecash waiting on the contact's answer, Lightning at the mint) is not
  // paid twice, and `payment check` of one with no invoice or address another wallet could pay has nothing to look at.
  [/^You already paid this request$/, "refused"],
  [/^A Lightning payment for this request is still pending$/, "refused"],
  [/^This request cannot be paid from another wallet$/, "refused"],
  // Paid again while its first payment is pending: never paid twice. Before, `engine`, which a bot may retry.
  [/^This invoice is already being paid$/, "refused"],
];

/** The engine's names of the ways of paying (payments.ts `METHOD_NAME`), as a person reads them. */
const METHOD_NAMES: Record<string, string> = { cashu: "Cashu", lightning: "Lightning", arkade: "Ark", usdt: "USDT", bark: "Bark", bitcoin: "on-chain Bitcoin", fedimint: "Fedimint", spark: "Spark" };
/** What the engine's payment desk says to a request that names where to pay (`target`): only its review pays it. */
const REVIEW_FIRST = "Review and explicitly approve this payment before sending";

/**
 * A request paid only through a review the person approves (Ark, Spark, on-chain, USDT...): `chat pay-request` makes
 * no review, so it is `unavailable`, naming the way of paying from the CLI's copy of the request and where to pay it.
 * Before, `engine` in the app's words, which a bot may retry.
 */
function reviewOnly(request: PaymentView, error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof CliError || error.message !== REVIEW_FIRST) return error;
  const name = request.target ? METHOD_NAMES[request.target.method] : undefined;
  return new CliError("unavailable", `${name ? `This request is paid with ${name}` : "This request is paid through a review"}: chat pay-request cannot approve that payment, pay it in the app`);
}

const WALLET_NAMES: Record<WalletType, string> = { cashu: "Cashu", lightning: "Lightning", arkade: "Arkade", bark: "Bark", spark: "Spark", bitcoin: "Bitcoin", fedimint: "Fedimint", usdt: "USDT" };

/**
 * A request refused for want of a wallet of that type and network at all: `chat pay`, `chat request`, `wallet receive`
 * and the Cashu or USDT faucet with no wallet of its type, an address with no wallet of its type. The engine says the
 * wallet is short of sats, that it has no mint or source, and names nothing to do. `refused` with the command that makes
 * one, as a contact with no wallet is told; `details.reason` `no_wallet`. With a wallet, the engine's own words.
 */
function noWalletOf(ctx: ApiContext, n: WalletNetwork, error: unknown, type: WalletType = "cashu"): unknown {
  if ((state(ctx).wallet.wallets ?? []).some((w) => w.type === type && w.network === n)) return error;
  const name = n === "mainnet" ? "Mainnet" : "Testnet";
  return new CliError("refused", `You have no ${name} ${WALLET_NAMES[type]} wallet: ghostly wallet create ${type}${n === "mainnet" ? " --network mainnet" : ""}`, { reason: "no_wallet" });
}
/**
 * `wallet withdraw-onchain`'s refusals in the CLI's words, each with its code: the swap engine says the app's ("switch
 * the wallets to Mainnet", the Wallet toggle; "No Bitcoin source is set up"; "No Testnet Cashu mint is configured") and
 * names no command. The way on here: `--network`, an `<address>`, `ghostly wallet create`. Any other refusal as
 * `walletRefusal` says it.
 */
function withdrawalWayOn(ctx: ApiContext, n: WalletNetwork, error: unknown): unknown {
  if (!(error instanceof Error) || error.name !== "CashuOnchainSwapError") return error;
  const code = (error as { code?: unknown }).code;
  const other: WalletNetwork = n === "mainnet" ? "testnet" : "mainnet";
  const networkFlag = other === "mainnet" ? "--network mainnet --confirm-real" : "--network testnet";
  const name = (net: WalletNetwork) => net === "mainnet" ? "Mainnet" : "Testnet";
  const create = (type: WalletType) => `ghostly wallet create ${type}${n === "mainnet" ? " --network mainnet" : ""}`;
  const has = (type: WalletType) => (state(ctx).wallet.wallets ?? []).some((w) => w.type === type && w.network === n);
  if (code === "network_mismatch" && /switch the wallets to (Testnet|Mainnet)/.test(error.message)) {
    return new CliError("refused", `This is ${other === "mainnet" ? "a Mainnet" : "a test-network"} address: withdraw to it with ${networkFlag}, or give a ${name(n)} one`);
  }
  if (code === "network_mismatch" && /^Cashu mint \S+ belongs to \w+, not \w+$/.test(error.message)) {
    return new CliError("refused", `${error.message}: withdraw from it with ${networkFlag}`);
  }
  // Only without an <address>: the engine asks the Bitcoin wallet for one.
  if (code === "no_bitcoin_wallet") {
    return new CliError("unavailable", has("bitcoin")
      ? `${error.message}: give the <address> to withdraw to`
      : `You have no ${name(n)} Bitcoin wallet to give the address: give the <address> to withdraw to, or make one (${create("bitcoin")})`);
  }
  if (code === "no_mint" && !has("cashu")) {
    return new CliError("unavailable", `You have no ${name(n)} Cashu wallet to withdraw from: ${create("cashu")}`);
  }
  return error;
}
const engineCode = (error: unknown) => error instanceof Error ? (error as { engineCode?: unknown }).engineCode : undefined;
/** What the engine says to a Cashu request it has no mint for: no mint for the invoice, or none to name for ecash. */
const NO_MINT = /^(No mint could create an invoice: No mint configured|You have no (Mainnet|Testnet) Cashu wallet: create one in Wallet → New)$/;
function walletRefusal(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof CliError) return error;
  if (error.name === "CashuOnchainSwapError") {
    const swapCode = (error as { code?: unknown }).code;
    if (swapCode === "unconfirmed_real_money") return new CliError("confirm", error.message);
    if (swapCode === "network_unreachable" || swapCode === "no_mint" || swapCode === "no_bitcoin_wallet") {
      return new CliError("unavailable", error.message);
    }
    if (
      swapCode === "network_mismatch" ||
      swapCode === "insufficient_funds" ||
      swapCode === "fee_above_cap" ||
      swapCode === "unsupported_onchain_melt"
    ) {
      return new CliError("refused", error.message);
    }
    if (
      swapCode === "invalid_input" ||
      swapCode === "invalid_address" ||
      swapCode === "unsupported_address_type" ||
      swapCode === "dust_amount" ||
      swapCode === "amount_below_minimum" ||
      swapCode === "amount_above_maximum" ||
      swapCode === "fee_below_relay_floor"
    ) {
      return new CliError("bad_request", error.message);
    }
    return new CliError("engine", error.message);
  }
  // A mint asked for a swap that has not answered (the engine's `SwapUnsettledError`, by its name, or a chat payment's
  // error that carries it as `unsettled`): nothing is known to have failed, try again later, as a mint that cannot be
  // reached at all is `unavailable`.
  if (error.name === "SwapUnsettledError" || (error as { unsettled?: unknown }).unsettled === true) return new CliError("unavailable", error.message);
  const code = WALLET_REFUSALS.find(([pattern]) => pattern.test(error.message))?.[1];
  return code ? new CliError(code, error.message) : error;
}

/**
 * `wallet redeem` of ecash from a mint that is not one of the wallet's: the engine names the mint's host only and no
 * way on. Its words, then the command that adds the whole mint URL (the token's), for one who trusts that mint: a mint
 * holds the sats, so it is offered, never done. Shell-quoted as any hint's word; a URL no quoting survives is not printed.
 * `refused` (sending it again changes nothing), `details.reason` `mint_not_added` and the URL in `details.mint`.
 */
function mintNotAdded(error: unknown): CliError | undefined {
  if (!(error instanceof Error) || !/^Ecash from \S+ is not accepted$/.test(error.message)) return undefined;
  const mint = (error as { mint?: unknown }).mint;
  if (typeof mint !== "string") return undefined;
  return new CliError("refused", `${error.message}: its mint is not one of yours (if you trust it to hold your sats: ghostly wallet add-mint ${shellWord(mint, "<the token's mint URL>")})`, { reason: "mint_not_added", mint });
}

/**
 * The mints `mintNotAdded` offers no `add-mint` for. A token is what a contact sends, and the way out reads as the
 * app's advice: never a command `wallet add-mint` refuses (plain http off this machine), nor one that makes a server
 * on this machine or the local network a mint the wallet then talks to. One who runs such a mint types its URL.
 */
function mintNotOffered(error: unknown): CliError | undefined {
  const mint = error instanceof Error && /^Ecash from \S+ is not accepted$/.test(error.message) ? (error as { mint?: unknown }).mint : undefined;
  if (typeof mint !== "string") return undefined;
  const words = (error as Error).message;
  try { normalizeMintUrl(mint); } catch (refusal) {
    return new CliError("engine", `${words}: its mint is not one of yours, and not one a wallet can add (${(refusal as Error).message})`);
  }
  if (!isLocalHost(new URL(mint).hostname)) return undefined;
  return new CliError("engine", `${words}: its mint is not one of yours, and it is on this machine or a local network (add a mint there only if you run it yourself)`);
}

/** The payment `payment reclaim` names, one this profile keeps. */
function paymentToReclaim(ctx: ApiContext, params: Params): void {
  const id = str(params, "payment", true);
  if (!Object.hasOwn(paymentsOf(ctx), id)) throw new CliError("not_found", `No payment ${shownValue(id)} (ghostly payment list)`);
}

/** What a one-shot looks up before any chat starts (api.ts `startOnceFound`). */
export const PAYMENT_LOOKUPS: Record<string, Lookup> = { "payment.reclaim": paymentToReclaim };

/**
 * A Cashu to Bitcoin Layer 1 withdrawal as `wallet withdraw-onchain` answers it and `wallet list` lists it: the engine's
 * view, field by field (a withdrawal the engine left open is answered as it stored it, with more in it). `pending`: it
 * has not ended (`state` is not `claimed`, `refunded` or `failed`), and the wallet goes on with it while the profile
 * runs. The view's `expectedOnchainAmountSats` is the payout on the NUT-05 route but Boltz's lockup (the payout plus
 * the claim's miner fee) on the Boltz route: here it is the payout on both (on Boltz the amount asked, then the claim's
 * own; null in a list before the claim is built, which is when Boltz's is known), and Boltz's lockup is `lockupSats`.
 * The view's own `note` (the person's words for it) is `memo`, as a payment's: `note` is what the CLI says of it.
 */
export function withdrawalJson(view: PendingOnchainSwapView, asked?: number) {
  const boltz = view.route === "boltz_reverse_swap";
  return {
    id: view.id, route: view.route, state: view.state, pending: !isTerminalOnchainSwapState(view.state),
    network: view.network, bitcoinNetwork: view.bitcoinNetwork, mint: view.mint,
    destinationAddress: view.destinationAddress, destinationSource: view.destinationSource, invoiceAmountSats: view.invoiceAmountSats,
    expectedOnchainAmountSats: boltz ? view.payoutSats ?? asked ?? null : view.expectedOnchainAmountSats,
    ...(boltz ? { lockupSats: view.expectedOnchainAmountSats } : {}),
    ...(view.payoutSats !== undefined ? { payoutSats: view.payoutSats } : {}),
    totalCashuSats: view.totalCashuSats, ...(view.totalFeeSats !== undefined ? { totalFeeSats: view.totalFeeSats } : {}),
    feeRateSatPerVb: view.feeRateSatPerVb, meltQuoteId: view.meltQuoteId,
    ...(view.lockupAddress !== undefined ? { lockupAddress: view.lockupAddress } : {}),
    ...(view.timeoutBlockHeight !== undefined ? { timeoutBlockHeight: view.timeoutBlockHeight } : {}),
    ...(view.lockupTxid !== undefined ? { lockupTxid: view.lockupTxid, lockupVout: view.lockupVout ?? null } : {}),
    ...(view.txid !== undefined ? { txid: view.txid } : {}),
    ...(view.note !== undefined ? { memo: view.note } : {}),
    ...(view.error !== undefined ? { error: view.error } : {}),
    createdAt: view.createdAt, updatedAt: view.updatedAt, ...(view.settledAt !== undefined ? { settledAt: view.settledAt } : {}),
  };
}

/**
 * What `wallet withdraw-onchain` says with `pending: true`, as `pay` says `paid: false` (`notPaidYet`): the withdrawal
 * has not ended. The engine answers so when the mint or Boltz has not said it paid (no answer, an answer it cannot read,
 * a claim that did not go out, a watch that ran out of time) and keeps on with it while the profile runs: a one-shot's
 * ends with the process, so the next start (a daemon) resumes it. Before, the command answered the bare view, exit 0,
 * and nothing listed it afterwards.
 */
function notSettledYet(ctx: ApiContext, w: ReturnType<typeof withdrawalJson>): string {
  const running = ctx.mode === "one-shot" ? " while this profile runs (`ghostly daemon --detach` keeps it running)" : "";
  const unit = w.network === "testnet" ? "test sat" : "sat";
  const sats = (n: number) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const listed = "`ghostly wallet list` shows it under `withdrawals` until it ends.";
  const why = w.error ? ` (${w.error})` : "";
  if (w.state === "claim_pending" && w.txid) {
    return `Not confirmed yet: the transaction ${w.txid} pays it to ${w.destinationAddress}, and waits for its first confirmation. The wallet watches it${running}. ${listed}`;
  }
  if (w.state === "lockup_seen" || w.state === "claiming") {
    return `Not settled yet: Boltz has locked up the coins for this withdrawal, and the transaction that claims them to your address has not gone out${why}. The wallet tries again${running}. ${listed}`;
  }
  const one = w.totalCashuSats === 1;
  return `Not settled yet: ${w.route === "nut05_onchain" ? "the mint" : "the swap"} has not paid this withdrawal out (it is pending, or its answer was lost)${why}. ${sats(w.totalCashuSats)} ${one ? "is" : "are"} set aside for it, out of the balance: ${one ? "it leaves with the withdrawal, or comes back" : "they leave with the withdrawal, or come back"} to the balance if it fails. It settles by itself: the wallet keeps asking${running} and never pays it twice. ${listed}`;
}

/** What `wallet.withdrawOnchain` takes: the keys `ghostly wallet withdraw-onchain` sends, and no other. */
const WITHDRAW_ONCHAIN_KEYS = ["amount", "address", "mint", "network", "feeRate", "quoteOnly", "confirmReal"] as const;

const WALLETS: Record<string, Method> = {
  async "wallet.list"(ctx, params) {
    await node(ctx).loadWalletProviders?.();
    await federationsOpen(ctx);
    const s = state(ctx);
    const only = !given(params, "network") ? null : network(params);
    const wallets = (s.wallet.wallets ?? []).filter((w) => !only || w.network === only).map((w) => walletJson(w, s));
    const offers = (s.wallet.offers ?? []).filter((o) => !only || o.network === only).map((o) => {
      const gap = NODE_GAPS[o.type];
      return { type: o.type, network: o.network, available: o.available && !gap, reason: gap ?? o.reason ?? null, exists: !!o.exists, several: !!o.several, needs: o.needs ?? null,
        ...(o.providers ? { providers: nodeSources(o)!.map((p) => ({ id: p.id, label: p.label, fields: p.fields.map((f) => ({ name: f.name, label: f.label, kind: f.kind, optional: !!f.optional })) })) } : {}) };
    });
    // The on-chain withdrawals not ended yet, newest first (the view's `pendingOnchainSwaps`): before, no command listed them.
    const withdrawals = NETWORKS.filter((n) => !only || n === only)
      .flatMap((n) => netView(s, n)?.pendingOnchainSwaps ?? [])
      .filter((w) => !isTerminalOnchainSwapState(w.state))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((w) => withdrawalJson(w));
    return { wallets, offers, withdrawals };
  },

  async "wallet.create"(ctx, params) {
    const type = oneOf(params, "type", WALLET_TYPES, "cashu");
    const n = network(params);
    const gap = NODE_GAPS[type];
    if (gap) throw new CliError("unavailable", gap);
    // A Fedimint Lightning card needs its federation open, and source validation needs the provider descriptors.
    await node(ctx).loadWalletProviders?.();
    await federationsOpen(ctx);
    const values: Record<string, string> = {};
    const raw = params.values ?? {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.values(raw).some((v) => typeof v !== "string")) throw new CliError("bad_request", "values must be an object of strings");
    Object.assign(values, raw);
    // On-chain is BDK unless another source is named.
    const provider = str(params, "provider") ?? (type === "bitcoin" ? "bdk" : undefined);
    // BDK asks for a recovery phrase and makes a new wallet from one the app draws: here, one drawn now.
    if (type === "bitcoin" && provider === "bdk" && !values.mnemonic) values.mnemonic = generateMnemonic(wordlist, 128);
    createChecked(type, n, state(ctx).wallet.offers?.find((o) => o.type === type && o.network === n), provider, values, params);
    const made = await node(ctx).walletCreate({ type, network: n, ...(provider ? { providerId: provider } : {}), ...(Object.keys(values).length ? { values } : {}), ...(str(params, "invite") ? { invite: str(params, "invite") } : {}), ...(str(params, "apiKey") ? { apiKey: str(params, "apiKey") } : {}) });
    return walletJson(made, state(ctx));
  },

  async "wallet.remove"(ctx, params) {
    takesOnly(params, "wallet.remove");
    const type = oneOf(params, "type", WALLET_TYPES, "cashu");
    const n = network(params);
    const card = cardOf(ctx, params, type);
    try {
      await node(ctx).walletRemove({ type, network: n, ...(card ? { card } : {}), ...(bool(params, "acceptLoss") ? { acceptLoss: true } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The engine keeps a wallet that holds money here, or that someone still pays into (#303): only the person decides.
      if (!bool(params, "acceptLoss") && /hold|still|awaiting|lose|backup/i.test(message)) throw new CliError("confirm", `${message} (pass acceptLoss, --accept-loss, only if that is intended)`);
      throw error;
    }
    return { removed: { type, network: n, card: card ?? null } };
  },

  async "wallet.faucet"(ctx, params) {
    takesOnly(params, "wallet.faucet");
    const type = oneOf(params, "type", WALLET_TYPES, "cashu");
    if (network(params) !== "testnet") throw new CliError("refused", "Test coins are for Testnet wallets only");
    const card = cardOf(ctx, params, type);
    // USDT's faucet with no Testnet USDT wallet at all: the engine says to unlock it or wait for it to connect, which
    // never helps, as `engine`. Told from the profile's wallets before the faucet is asked; a USDT wallet that is there
    // but locked or connecting keeps the engine's words, which are then the way on.
    if (type === "usdt" && !(state(ctx).wallet.wallets ?? []).some((w) => w.type === "usdt" && w.network === "testnet")) {
      throw noWalletOf(ctx, "testnet", undefined, "usdt");
    }
    // No test mint: the faucet of Cashu and of a Lightning card through the mints, which a Cashu wallet brings.
    return node(ctx).walletTestCoins({ type, network: "testnet", ...(card ? { card } : {}) })
      .catch((error: unknown) => { throw error instanceof Error && NO_TEST_MINT.test(error.message) ? noWalletOf(ctx, "testnet", error) : error; });
  },

  async "wallet.history"(ctx, params) {
    const n = network(params);
    const limit = num(params, "limit", 50, { min: 1, max: 10_000, whole: true });
    await federationsOpen(ctx);
    // Read from the store: the wallet view keeps only the newest 100.
    const history = await node(ctx).walletHistory({ network: n, limit });
    return { network: n, history, recent: lightningRecent(state(ctx), n) };
  },

  async "wallet.receive"(ctx, params) {
    takesOnly(params, "wallet.receive");
    const amount = num(params, "amount", 0, { min: 1, whole: true });
    if (!amount) throw new CliError("bad_request", "amount is required");
    const n = network(params);
    await federationsOpen(ctx);
    const card = cardOf(ctx, params, "lightning");
    const invoice = await node(ctx).walletReceiveLightning({ amount, network: n, ...(card ? { card } : {}) })
      .catch((error: unknown) => { throw error instanceof Error && NO_MINT.test(error.message) ? noWalletOf(ctx, n, error) : error; });
    return { network: n, amount, invoice: invoice.invoice, expiresAt: invoice.expiresAt, paymentHash: invoice.paymentHash ?? null, source: invoice.source };
  },

  async "wallet.address"(ctx, params) {
    const type = oneOf(params, "type", ADDRESS_TYPES, "bitcoin");
    const n = network(params);
    if (type === "bitcoin") {
      const address = await node(ctx).bitcoinReceiveAddress({ network: n })
        .catch((error: unknown) => { throw error instanceof Error && /^No Bitcoin source is set up$/.test(error.message) ? noWalletOf(ctx, n, error, "bitcoin") : error; });
      return { type, network: n, address };
    }
    const view = netView(state(ctx), n);
    const address = type === "arkade" ? view?.ark?.address : type === "spark" ? view?.spark?.address : view?.usdt?.address;
    if (!address) throw noWalletOf(ctx, n, new CliError("unavailable", `No ${type} wallet with an address on ${n}`), type);
    return { type, network: n, address };
  },

  async "wallet.redeem"(ctx, params) {
    takesOnly(params, "wallet.redeem");
    return node(ctx).walletReceiveToken({ token: await tokenShape(params) }).catch((error: unknown) => { throw mintNotOffered(error) ?? mintNotAdded(error) ?? error; });
  },

  async "wallet.withdrawOnchain"(ctx, params) {
    // A key it does not take is refused, naming it: a misspelt `quoteOnly` (`quote_only`, `quoteonly`) was read as left
    // out, and the call withdrew instead of quoting; a misspelt `feeRate` or `mint` went out with the defaults.
    onlyKeys(params, "wallet.withdrawOnchain", WITHDRAW_ONCHAIN_KEYS);
    const amount = num(params, "amount", 0, { min: 1, whole: true });
    if (!amount) throw new CliError("bad_request", "amount is required");
    const n = network(params);
    const quoteOnly = bool(params, "quoteOnly");
    // Only the real-money word confirms Mainnet, as for every other spend: a plain `confirm` is the CLI's generic yes.
    const confirmed = bool(params, "confirmReal");
    if (!quoteOnly && n === "mainnet" && !confirmed) {
      throw new CliError("confirm", "This withdraws real money (Mainnet): pass --confirm-real to confirm this withdrawal");
    }
    const rawMint = str(params, "mint");
    const mint = rawMint !== undefined ? mintUrlShape({ url: rawMint }) : undefined;
    const address = str(params, "address")?.trim() || undefined;
    const feeRate = !given(params, "feeRate") ? undefined : num(params, "feeRate", 0, { min: 1, max: 5000 });
    await federationsOpen(ctx);
    const base = {
      amountSats: amount,
      network: n,
      ...(address ? { destination: address } : { destination: "bdk" }),
      ...(mint ? { mint } : {}),
      ...(feeRate !== undefined ? { feeRateSatPerVb: feeRate } : {}),
    };
    const wayOn = (error: unknown) => { throw withdrawalWayOn(ctx, n, error); };
    if (quoteOnly) {
      return node(ctx).quoteCashuToOnchain(base).catch(wayOn);
    }
    const swap = await node(ctx).withdrawCashuToOnchain({
      ...base,
      ...(confirmed ? { confirmedReal: true } : {}),
    }).catch(wayOn);
    const withdrawal = withdrawalJson(swap, amount);
    return withdrawal.pending ? { ...withdrawal, note: notSettledYet(ctx, withdrawal) } : withdrawal;
  },

  async "wallet.mint.add"(ctx, params) {
    takesOnly(params, "wallet.mint.add");
    return node(ctx).walletAddMint({ url: mintUrlShape(params), ...(bool(params, "primary") ? { primary: true } : {}) }).catch((error: unknown) => {
      throw badMintUrl(error) ? new CliError("bad_request", (error as Error).message) : error;
    });
  },

  async "lightning.default"(ctx, params) {
    takesOnly(params, "lightning.default");
    lightningCard(ctx, params);
    await node(ctx).lightningSetReceive({ network: network(params), card: str(params, "card", true) });
    return { network: network(params), receive: str(params, "card", true) };
  },

  async "lightning.rename"(ctx, params) {
    lightningCard(ctx, params);
    await node(ctx).lightningRename({ network: network(params), card: str(params, "card", true), name: str(params, "name", true) });
    return { network: network(params), card: str(params, "card", true), name: str(params, "name", true) };
  },

  /** An invoice, a Lightning address or an LNURL, from the network's Lightning (a card of it, or its default). */
  async "pay"(ctx, params) {
    // A misspelt key (`max_fee`, `maxfee`) is refused, naming it: dropped, it paid with no fee cap (or from the default card).
    takesOnly(params, "pay");
    const { comment, text, card } = payShape(params);
    let invoice = text.replace(/^lightning:/i, "");
    let note: string | undefined;
    // Its contact is told it was paid: a contact's own name or a prefix of its id never names the chat.
    const chat = !given(params, "chat") ? undefined : ownChatOf(ctx, params);
    if (chat) inviteTaken(chat);
    // Which wallet pays is named, never guessed from the invoice: test mints issue `lnbc` invoices too, and a guess
    // must never be what makes real money move. Testnet unless `network` says mainnet.
    const n = network(params);
    // Whole sats, read before the mint or the address's server hears of the payment.
    const amount = num(params, "amount", 0, { min: 1, whole: true });
    const maxFee = !given(params, "maxFee") ? null : num(params, "maxFee", 0, { whole: true });
    if (!isInvoice(text)) {
      // A Lightning address or an LNURL (`payShape`).
      if (!amount) throw new CliError("bad_request", "amount is required to pay a Lightning address or LNURL");
      // Asked before the address's server hears of the payment (and its comment).
      if (n === "mainnet" && !bool(params, "confirmReal")) throw new CliError("confirm", "This pays real money (Mainnet): pass --confirm-real to confirm this payment");
      const view = await node(ctx).lnurlResolve({ text, network: n });
      if (amount < view.minSat || amount > view.maxSat) throw new CliError("refused", `${view.domain} takes from ${view.minSat} to ${satsText(view.maxSat)}`);
      const got = await node(ctx).lnurlInvoice({ id: view.id, amount, ...(comment ? { comment } : {}), network: n });
      invoice = got.invoice; note = got.note;
    }
    if (n === "mainnet" && !bool(params, "confirmReal")) throw new CliError("confirm", "This pays real money (Mainnet): pass --confirm-real to confirm this payment");
    await federationsOpen(ctx);
    const quote =await node(ctx).walletQuoteInvoice({ invoice, network: n, ...(card ? { card } : {}) });
    // With an invoice, --amount is what the payer expects it to ask: the invoice's writer never decides past it.
    const expected = isInvoice(text) ? amount : 0;
    if (expected && quote.amount !== expected) throw new CliError("refused", `The invoice asks ${satsText(quote.amount)}, not the ${expected} given with --amount`);
    if (maxFee !== null && quote.feeReserve > maxFee) throw new CliError("refused", `The fee may reach ${satsText(quote.feeReserve)}, more than the ${maxFee} allowed`);
    const paymentHash = decodeBolt11(invoice)?.paymentHash ?? null;
    const paid = await node(ctx).walletPayQuote({ quote: quote.quote, mint: quote.mint, ...(note ? { note } : {}), ...real(params), ...(chat ? { linkId: chat.id, invoice } : {}) })
      .catch((error: unknown) => { throw beingPaid(error, paymentHash); });
    const source = (quote as { source?: string }).source ?? quote.mint;
    if (paid.paid) return { network: n, amount: quote.amount, feeReserve: quote.feeReserve, source, paid: true };
    // Not settled yet: the payment by its hash, and through the mints the sats set aside (the network's, as `wallet list`
    // says them), from the wallets' view the engine made after the payment.
    return {
      network: n, amount: quote.amount, feeReserve: quote.feeReserve, source, paid: false, pending: true, paymentHash,
      ...(source === CASHU_MINT_SOURCE && { setAside: netView(state(ctx), n)?.setAside ?? 0 }), note: notPaidYet(ctx, n, source, quote.amount, quote.feeReserve),
    };
  },

  /** Ecash to a contact in a chat (the payment sheet's Pay). */
  async "chat.pay"(ctx, params) {
    takesOnly(params, "chat.pay");
    const memo = memoOf(params, "pay");
    // Money moves: a contact's own name or a prefix of its id never names the chat.
    const link = ownChatOf(ctx, params);
    inviteTaken(link);
    const amount = num(params, "amount", 0, { min: 1, whole: true });
    if (!amount) throw new CliError("bad_request", "amount is required");
    const n = network(params);
    if (n === "mainnet" && !bool(params, "confirmReal")) throw new CliError("confirm", "This pays real money (Mainnet): pass --confirm-real to confirm this payment");
    await federationsOpen(ctx);
    const { paymentId } = await node(ctx).sendPayment({ linkId: link.id, amount, timestamp: sentAt(), network: n, ...(memo ? { memo } : {}), ...real(params) })
      .catch((error: unknown) => { throw engineCode(error) === "notEnoughSats" ? noWalletOf(ctx, n, error) : error; });
    return { chat: link.id, paymentId };
  },

  /**
   * A request in a chat (the payment sheet's Request): the contact's app pays it. A USDT amount given as text ("5",
   * "0.25") is USDT, turned into base units with the wallet's decimals as the app's composer does; a number is base units.
   * The answer says the amount asked: USDT's carries the engine's tag of a few base units, and its decimals.
   */
  async "chat.request"(ctx, params) {
    // A misspelt `network` asked the contact for test coins: refused, naming it.
    takesOnly(params, "chat.request");
    const memo = memoOf(params, "request");
    const card = cardParam(params);
    const link = chatOf(ctx, params);
    const method = !given(params, "method") ? undefined : oneOf(params, "method", PAY_METHODS, "cashu");
    const n = network(params);
    // The wallet's decimals without every chat's view: `state(ctx).wallet` is the engine's `walletView`.
    const amount = method === "usdt" && typeof params.amount === "string" ? tokenUnits(params.amount, node(ctx).walletView.networks?.[n]?.usdt?.decimals ?? 6) : num(params, "amount", 0, { min: 1, whole: true });
    if (!amount) throw new CliError("bad_request", "amount is required");
    const rail = !given(params, "rail") ? undefined : oneOf(params, "rail", ["cashu", "lightning"] as const, "cashu");
    await federationsOpen(ctx);
    const { paymentId } = await node(ctx).requestPayment({
      linkId: link.id, amount, timestamp: sentAt(), network: n,
      ...(memo ? { memo } : {}), ...(method ? { method } : {}), ...(rail ? { rail } : {}), ...(card ? { card } : {}),
    }).catch((error: unknown) => { throw (!method || method === "cashu") && error instanceof Error && NO_MINT.test(error.message) ? noWalletOf(ctx, n, error) : error; });
    const asked = paymentsOf(ctx)[paymentId];
    return { chat: link.id, paymentId, ...(asked ? { amount: asked.amount, unit: asked.unit, ...tokenDecimals(asked) } : {}) };
  },

  /** Pays a request the contact made in a chat. */
  async "chat.payRequest"(ctx, params) {
    takesOnly(params, "chat.payRequest");
    // Money moves: a contact's own name or a prefix of its id never names the chat. The chat named by its id, and the
    // payment, are read alone (`paymentsOf`): every chat's view was built for them, twice when it paid.
    const link = ownChatOf(ctx, params);
    const paymentId = str(params, "payment", true);
    const card = cardParam(params);
    const request = paymentsOf(ctx)[paymentId];
    // Said as `payment check` says it: the id quoted, where this chat's payments are listed, and a payment of this chat
    // that is no request named as what it is (it read "No request", as if nothing had that id).
    const listed = `(ghostly payment list --chat ${link.id})`;
    if (request?.linkId === link.id && request.kind !== "request") {
      throw new CliError("not_found", `${JSON.stringify(paymentId)} is ${request.direction === "out" ? "a payment you sent" : "a payment you received"}, not a request: chat pay-request pays a request the contact made of you ${listed}`);
    }
    if (!request || request.linkId !== link.id) throw new CliError("not_found", `No request ${shownValue(paymentId)} in this chat ${listed}`);
    // One I made is the contact's to pay: the engine knew it only as "Unknown payment request" (engine, exit 1).
    if (request.direction !== "in") throw new CliError("bad_request", `${JSON.stringify(paymentId)} is your own request: the contact pays it`);
    // The request says which network it is paid on: real money or test coins, never the choice of the payer.
    const n = paymentNetwork(request);
    if (n === "mainnet" && !bool(params, "confirmReal")) throw new CliError("confirm", "This request is for real money (Mainnet): pass --confirm-real to confirm this payment", { network: n });
    const via = !given(params, "via") ? undefined : oneOf(params, "via", ["lightning"] as const, "lightning");
    await federationsOpen(ctx);
    await node(ctx).payRequest({ linkId: link.id, paymentId, network: n, ...(via ? { via } : {}), ...(given(params, "maxFee") ? { maxFee: num(params, "maxFee", 0, { whole: true }) } : {}), ...(card ? { card } : {}), ...real(params) })
      .catch((error: unknown) => { throw reviewOnly(request, error); });
    return paymentJson(paymentsOf(ctx)[paymentId] ?? request);
  },

  /** Which ways of paying this chat takes, per network (the chat's Accept switches). */
  async "chat.accept"(ctx, params) {
    takesOnly(params, "chat.accept");
    const link = chatOf(ctx, params);
    // No method: what it takes now, with nothing changed.
    if (!given(params, "method")) {
      if (given(params, "on") || given(params, "networks")) throw new CliError("bad_request", "on and networks change one method: name it");
      return { chat: link.id, methods: link.paymentMethods ?? null, networks: link.paymentNetworks ?? null };
    }
    const method = oneOf(params, "method", CHAT_METHODS, "cashu");
    // On unless `on` says otherwise, as `chat accept <chat> <method>` does; an `on` that is no boolean is refused.
    const on = params.on === undefined || bool(params, "on");
    const nets = !given(params, "networks") ? undefined : (() => {
      const value = params.networks;
      if (!Array.isArray(value) || !value.every((v) => v === "mainnet" || v === "testnet")) throw new CliError("bad_request", "networks must list mainnet and/or testnet");
      // An empty list names no network: the method would stay on while it is taken nowhere.
      if (value.length === 0) throw new CliError("bad_request", "networks must list mainnet and/or testnet: to stop taking it, --off");
      return value as WalletNetwork[];
    })();
    await node(ctx).setChatPaymentMethods({ linkId: link.id, methods: { [method]: on }, ...(nets ? { networks: { [method]: nets } } : {}) });
    const now = node(ctx).chatView(link.id);
    return { chat: link.id, methods: now?.paymentMethods ?? null, networks: now?.paymentNetworks ?? null };
  },

  /**
   * Every payment, newest first, or one chat's. The payments alone (`paymentsOf`), and a chat named by its id read
   * alone (`chatOf`): it built every chat's view for them, 30-80 ms at 2,000 chats.
   */
  async "payment.list"(ctx, params) {
    const chat = !given(params, "chat") ? null : chatOf(ctx, params).id;
    // A chat named is a 1:1 chat: its payments name a group only themselves. The whole list reads the groups' edges
    // (every chat's view with them) once, for the first payment that does not name its own group.
    let groupOf: ReturnType<typeof paymentGroupOf> | undefined;
    const group = (p: PaymentView) => p.group ?? (chat ? undefined : (groupOf ??= paymentGroupOf(state(ctx).groups ?? []))(p));
    const payments = Object.values(paymentsOf(ctx)).filter((p) => !chat || p.linkId === chat).sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => paymentJson(p, group(p)));
    return { payments };
  },

  /** The chat named by its id and the payment read alone, as `payment list` reads them. */
  async "payment.check"(ctx, params) {
    const link = chatOf(ctx, params);
    const p = paymentsOf(ctx)[str(params, "payment", true)];
    if (p?.linkId !== link.id) throw new CliError("not_found", `No payment ${shownValue(str(params, "payment", true))} in this chat (ghostly payment list --chat ${link.id})`);
    // The contact's app is asked to look for a request it made: one of mine, or a payment, has nothing to look for.
    if (p.kind !== "request" || p.direction !== "in") throw new CliError("bad_request", `${JSON.stringify(p.id)} is ${p.kind === "request" ? "your own request" : p.direction === "out" ? "a payment you sent" : "a payment you received"}: payment check is for a request the contact made of you`);
    await node(ctx).checkPayment({ linkId: link.id, paymentId: str(params, "payment", true) });
    return { chat: link.id, paymentId: str(params, "payment", true) };
  },

  async "payment.reclaim"(ctx, params) {
    takesOnly(params, "payment.reclaim");
    paymentToReclaim(ctx, params);
    await node(ctx).reclaimPayment({ paymentId: str(params, "payment", true) });
    const p = paymentsOf(ctx)[str(params, "payment", true)];
    return p ? paymentJson(p) : { paymentId: str(params, "payment", true) };
  },
};

export const WALLET_METHODS: Record<string, Method> = Object.fromEntries(Object.entries(WALLETS).map(([name, method]) => [name,
  (ctx: ApiContext, params: Params) => method(ctx, params).catch((error: unknown) => { throw walletRefusal(error); })]));

export type { ApiContext };
