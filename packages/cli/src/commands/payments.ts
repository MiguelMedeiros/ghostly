import { type Command, net, card, memo, confirmReal, force, sats, inRange, pageLimit, pairs } from "./shared";
import { ADDRESS_TYPES, CHAT_METHODS, FAUCET_TYPES, PAY_METHODS, WALLET_TYPES } from "../words";
import { CliError, shownValue } from "../errors";

/**
 * What `wallet faucet` says to do instead for a wallet whose faucet Ghostly does not ask (the network's own, often
 * behind a login or a CAPTCHA): a usage error before the profile opens. Before, it opened the profile and answered
 * `unavailable` (exit 1) in the app's words, "open it instead", which names nothing a terminal can open.
 */
function noFaucet(type: string): string | undefined {
  if ((ADDRESS_TYPES as readonly string[]).includes(type)) return `a Testnet ${type} wallet gets test coins from its network's own faucet, paid to ghostly wallet address ${type}`;
  if (type === "fedimint") return "a Testnet fedimint wallet gets test coins from its federation, which has no faucet Ghostly asks";
  if (type === "bark") return "a bark wallet is made in the app, which links to its network's faucet";
  return undefined;
}

/**
 * `chat accept`'s --networks: mainnet and/or testnet, comma-separated; any other word, or none (an unset variable), is a
 * usage error before the profile opens, as a word --network does not take is. Before, the API refused it after a
 * one-shot had opened the profile: bad_request, exit 1.
 */
function networkList(value: string): string[] {
  const networks = value.split(",").map((n) => n.trim()).filter(Boolean);
  if (!networks.length) throw new CliError("usage", `--networks takes mainnet, testnet or mainnet,testnet (to stop taking it: --off), not ${shownValue(value)}`);
  if (!networks.every((n) => n === "mainnet" || n === "testnet")) throw new CliError("usage", `--networks takes mainnet, testnet or mainnet,testnet, not ${shownValue(value)}`);
  return networks;
}

/**
 * `chat request`'s amount: whole sats, or with --method usdt USDT as the app's composer reads it (5 is 5 USDT, 0.25 a
 * quarter), passed on as its text for the API to turn into base units with the wallet's decimals.
 */
function requestAmount(value: string | undefined, method: unknown): number | string {
  if (method !== "usdt") return sats(value);
  if (!/^\d+(\.\d+)?$/.test(value ?? "") || !/[1-9]/.test(value!)) throw new CliError("usage", `<sats> with --method usdt is USDT above 0 (5 or 0.25), not ${shownValue(value)}`);
  return value!;
}

/**
 * `pay --amount` and `--max-fee`: whole sats from `min` up, a usage error before the profile opens. Before, the API
 * refused them once it had opened ("amount must be a number from 1 to 9007199254740991", exit 1), with an invoice only
 * after its mint had quoted it, while --max-fee 0.5 was taken as a cap.
 */
function satsFlag(options: Record<string, unknown>, flag: string, min: number): number | undefined {
  const value = options[flag];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new CliError("usage", `--${flag} takes a whole number of sats from ${min} up, not ${shownValue(value)}`);
  return value;
}

/** Wallets and payments: one entry per command, in alphabetical order (test/commands.test.ts checks). */
export const commands: Record<string, Command> = {
  "chat accept": {
    method: "chat.accept", usage: "chat accept <chat> [<method> [--off] [--networks mainnet,testnet]]", summary: "Which ways of paying a chat takes (no method: the ones it takes now)",
    args: ["chat", "method?"], words: { method: CHAT_METHODS }, options: { off: { type: "boolean", description: "Stop taking it" }, networks: { type: "string", description: "Comma-separated networks it is taken on" } },
    params: ({ options }, a) => {
      // Without a method it only answers what the chat takes: --off or --networks would be dropped without a word.
      if (a.method === undefined && (options.off !== undefined || options.networks !== undefined)) throw new CliError("usage", "--off and --networks change one method: ghostly chat accept <chat> <method> [--off] [--networks mainnet,testnet]");
      if (a.method === undefined) return { chat: a.chat };
      return { chat: a.chat, method: a.method, on: options.off !== true, networks: typeof options.networks === "string" ? networkList(options.networks) : undefined };
    },
  },
  "chat pay": {
    method: "chat.pay", usage: "chat pay <chat> <sats> [--memo t] [--network testnet] [--confirm-real] [--force]", summary: "Send ecash to a contact (Mainnet needs --confirm-real)",
    args: ["chat", "amount"], options: { memo, network: net, "confirm-real": confirmReal, force },
    params: ({ options }, a) => ({ chat: a.chat, amount: sats(a.amount), memo: options.memo, network: options.network, confirmReal: options["confirm-real"] === true, force: options.force === true }),
  },
  "chat pay-request": {
    method: "chat.payRequest", usage: "chat pay-request <chat> <payment> [--via lightning] [--max-fee sats] [--card <id>] [--confirm-real]", summary: "Pay a contact's request",
    args: ["chat", "payment"], options: { via: { type: "string", choices: ["lightning"], description: "lightning: pay its invoice instead of ecash" }, "max-fee": { type: "number", description: "Refuse a fee above this" }, card, "confirm-real": confirmReal },
    params: ({ options }, a) => ({ chat: a.chat, payment: a.payment, via: options.via, maxFee: satsFlag(options, "max-fee", 0), card: options.card, confirmReal: options["confirm-real"] === true }),
  },
  "chat request": {
    method: "chat.request", usage: "chat request <chat> <sats> [--memo t] [--method m] [--rail cashu|lightning] [--network testnet] [--card <id>] [--force]", summary: "Ask a contact to pay (with --method usdt the amount is in USDT: 5 is 5 USDT)",
    args: ["chat", "amount"], options: { memo, method: { type: "string", choices: PAY_METHODS, description: "cashu, arkade, usdt (amount in USDT), bitcoin, spark, …" }, rail: { type: "string", choices: ["cashu", "lightning"], description: "cashu or lightning" }, network: net, card, force },
    params: ({ options }, a) => ({ chat: a.chat, amount: requestAmount(a.amount, options.method), memo: options.memo, method: options.method, rail: options.rail, network: options.network, card: options.card, force: options.force === true }),
  },
  "lightning default": { method: "lightning.default", usage: "lightning default <card> [--network testnet]", summary: "The Lightning card that receives by default", args: ["card"], options: { network: net }, params: ({ options }, { card: c }) => ({ card: c, network: options.network }) },
  "lightning rename": { method: "lightning.rename", usage: "lightning rename <card> <name...> [--network testnet]", summary: "Name a Lightning card", args: ["card", "name..."], options: { network: net }, params: ({ options }, a) => ({ card: a.card, name: a.name, network: options.network }) },
  "pay": {
    method: "pay", usage: "pay <invoice|lightning-address|lnurl> [--amount sats] [--network n] [--max-fee sats] [--card <id>] [--comment t] [--chat <chat>] [--confirm-real] [--force]", summary: "Pay over Lightning from Testnet, or --network mainnet with --confirm-real. paid false: not settled yet (pending at the mint or the card's source, or its answer lost); it settles by itself, is never paid twice, and it answers pending, its paymentHash, the sats set aside (setAside) and a note saying where to look",
    args: ["target"], options: { amount: { type: "number", description: "Sats, for an address or LNURL; with an invoice, refuse it unless it asks exactly this" }, network: net, "max-fee": { type: "number", description: "Refuse a fee above this" }, card, comment: { type: "string", description: "For the address's owner" }, chat: { type: "string", description: "The chat the invoice came from: on Testnet its contact is told it was paid" }, "confirm-real": confirmReal, force },
    params: ({ options }, { target }) => ({ target, amount: satsFlag(options, "amount", 1), network: options.network, maxFee: satsFlag(options, "max-fee", 0), card: options.card, comment: options.comment, chat: options.chat, confirmReal: options["confirm-real"] === true, force: options.force === true }),
  },
  "payment check": { method: "payment.check", usage: "payment check <chat> <payment>", summary: "Paid from another wallet: the contact's app looks now", args: ["chat", "payment"], params: (_, a) => ({ chat: a.chat, payment: a.payment }) },
  "payment list": {
    method: "payment.list", usage: "payment list [--chat <chat>]", summary: "Payments and requests, newest first",
    options: { chat: { type: "string", description: "Only this chat's" } },
    // `--chat "$CHAT"` with CHAT unset: before, `bad_request` (exit 1), a one-shot online first.
    params: ({ options }) => {
      if (options.chat === "") throw new CliError("usage", "--chat needs a chat");
      return { chat: options.chat };
    },
  },
  "payment reclaim": { method: "payment.reclaim", usage: "payment reclaim <payment>", summary: "Take back ecash the contact has not taken", args: ["payment"], params: (_, a) => ({ payment: a.payment }) },
  "wallet add-mint": {
    method: "wallet.mint.add", usage: "wallet add-mint <url> [--primary]", summary: "Add a Cashu mint (a local or test mint is Testnet's)",
    args: ["url"], options: { primary: { type: "boolean", description: "Make it the one invoices are created at" } }, params: ({ options }, { url }) => ({ url, primary: options.primary === true }),
  },
  "wallet address": {
    method: "wallet.address", usage: "wallet address <bitcoin|arkade|spark|usdt> [--network testnet]", summary: "An address to be paid on",
    args: ["type"], words: { type: ADDRESS_TYPES }, options: { network: net }, params: ({ options }, { type }) => ({ type, network: options.network }),
  },
  "wallet create": {
    method: "wallet.create", usage: "wallet create <type> [--network testnet] [--provider <id>] [--value name=value]... [--stdin] [--invite <code>] [--api-key <key>]", summary: "A wallet: cashu, lightning, arkade, spark, bitcoin, fedimint, usdt (bark: app only)",
    args: ["type"], words: { type: WALLET_TYPES }, options: { network: net, provider: { type: "string", description: "Lightning or on-chain source (wallet list shows them)" }, value: { type: "list", description: "A field of the source's form, name=value" }, stdin: { type: "boolean", description: "Secret fields as name=value lines on stdin (api-key=… for the API key), kept out of ps" }, invite: { type: "string", description: "Fedimint: the federation's invite" }, "api-key": { type: "string", description: "Spark on Mainnet: override the built-in Breez API key or supply one if missing (prefer --stdin)" } },
    params: ({ options }, { type }) => ({ type, network: options.network, provider: options.provider, invite: options.invite, apiKey: options["api-key"], values: pairs(options.value), stdin: options.stdin === true ? true : undefined }),
  },
  "wallet faucet": {
    method: "wallet.faucet", usage: "wallet faucet <cashu|lightning|usdt> [--card <id>]", summary: "Test coins from the test mint (Cashu, Lightning through the mints) or Aave's Sepolia faucet (USDT)",
    args: ["type"], words: { type: FAUCET_TYPES }, wordHints: { type: noFaucet }, options: { card }, params: ({ options }, { type }) => ({ type, network: "testnet", card: options.card }),
  },
  "wallet history": {
    method: "wallet.history", usage: "wallet history [--network testnet] [--limit n]", summary: "A network's wallet history, newest first; recent: its Lightning cards' latest payments by paymentHash, pending until they settle, then paid or failed",
    options: { network: net, limit: { type: "number", description: "Entries (default 50)" } }, params: ({ options }) => ({ network: options.network, limit: pageLimit(options) }),
  },
  "wallet list": {
    method: "wallet.list", usage: "wallet list [--network mainnet|testnet]", summary: "Wallets with their balances (Cashu's setAside: sats held for a payment the mint has not settled), what New can make, and on-chain withdrawals not ended yet",
    options: { network: net }, params: ({ options }) => ({ network: options.network }),
  },
  "wallet receive": {
    method: "wallet.receive", usage: "wallet receive <sats> [--network testnet] [--card <id>]", summary: "A Lightning invoice to be paid",
    args: ["amount"], options: { network: net, card }, params: ({ options }, { amount }) => ({ amount: sats(amount), network: options.network, card: options.card }),
  },
  "wallet redeem": { method: "wallet.redeem", usage: "wallet redeem [<cashu-token> | -]", summary: "Take the ecash of a Cashu token (its mint must be one of yours: wallet add-mint <url>); the token on stdin keeps it out of ps", args: ["token?"], params: (_, { token }) => ({ token }) },
  "wallet remove": {
    method: "wallet.remove", usage: "wallet remove <type> [--network testnet] [--card <id>] [--accept-loss]", summary: "Remove a wallet; refused while it holds money or waits for some, unless --accept-loss",
    args: ["type"], words: { type: WALLET_TYPES }, options: { network: net, card: card, "accept-loss": { type: "boolean", description: "What it holds on this device is lost without its backup" } },
    params: ({ options }, { type }) => ({ type, network: options.network, card: options.card, acceptLoss: options["accept-loss"] === true }),
  },
  "wallet withdraw-onchain": {
    method: "wallet.withdrawOnchain",
    usage: "wallet withdraw-onchain <sats> [<address>] [--mint <url>] [--network testnet|mainnet] [--fee-rate n] [--quote-only] [--confirm-real]",
    summary: "Withdraw Cashu ecash to Bitcoin Layer 1 (NUT-05 onchain melt when supported, else Boltz v2 Taproot Reverse Swap); defaults <address> to your BDK wallet",
    args: ["amount", "address?"],
    options: {
      mint: { type: "string", description: "Cashu mint URL to spend from" },
      network: net,
      "fee-rate": { type: "number", description: "Target Bitcoin Layer 1 fee rate in sat/vB" },
      "quote-only": { type: "boolean", description: "Quote fees and route without spending proofs" },
      "confirm-real": confirmReal,
    },
    params: ({ options }, a) => ({
      amount: sats(a.amount),
      address: a.address,
      mint: options.mint,
      network: options.network,
      feeRate: inRange(options, "fee-rate", "a fee rate in sat/vB", 1, 5000),
      quoteOnly: options["quote-only"] === true,
      confirmReal: options["confirm-real"] === true,
    }),
  },
};
