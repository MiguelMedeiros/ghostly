// covers: headless.payments, payments.escrow.cli
import { describe, expect, it, vi } from "vitest";
import type { EngineState } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, idSlot, numberSlot, positionals, takesText } from "../src/commands";
import { asCliError, type CliError } from "../src/errors";

/**
 * The socket methods that move money (or choose where it may come from) refuse a key they do not take, naming it,
 * before the engine is asked anything. Before, a misspelt key was dropped and the call went ahead with the default: a
 * misspelt `maxFee` on `pay` paid with no fee cap, a misspelt `card` paid from the default card, a misspelt `feeRate`
 * or `waitApproval` on an escrow call signed with the defaults. The methods that ask for money, split a disputed escrow,
 * price a listing or choose where money is received or kept refuse one too: a misspelt `split` opened a dispute asking for
 * no split, a misspelt `network` asked a contact for test coins.
 */

const INVOICE = "lntbs10n1qqqqqq";
const STATE = { links: [], groups: [], payments: {}, settings: {}, wallet: { wallets: [], offers: [], networks: {} } } as unknown as EngineState;
const GATE = ["ownerChat", "autoApproveSats", "approvalId", "confirm", "confirmReal", "waitApproval", "timeout"];

/** What each method takes, in the order its command sends it: the contract, pinned here. */
const TAKES: Record<string, string[]> = {
  "pay": ["target", "amount", "network", "maxFee", "card", "comment", "chat", "confirmReal", "force"],
  "chat.pay": ["chat", "amount", "memo", "network", "confirmReal", "force"],
  "chat.payRequest": ["chat", "payment", "via", "maxFee", "card", "confirmReal"],
  "chat.accept": ["chat", "method", "on", "networks"],
  "payment.reclaim": ["payment"],
  "wallet.receive": ["amount", "network", "card"],
  "wallet.faucet": ["type", "network", "card"],
  "wallet.remove": ["type", "network", "card", "acceptLoss"],
  "wallet.redeem": ["token"],
  "escrow.propose": [
    "chat", "amount", "title", "id", "network", "collateralType", "sellerBond", "minConfirmations", "timelockBlocks", "deadlineAt",
    "terms", "termsHash", "termsFileId", "role", "seller", "arbitrator", "payoutAddress", "allowSharedAddress", "esplora", "force",
  ],
  "escrow.join": ["escrow", "chat", "role", "payoutAddress", "allowSharedAddress", "esplora"],
  "escrow.fund": ["escrow", "chat", "amount", "txHex", "feeRate", "maxFee", "allowSharedAddress", "esplora", ...GATE],
  "escrow.release": ["escrow", "chat", "proposalId", "deliveryDigest", "deliveryFileId", "feeRate", "maxFeePercent", "esplora", ...GATE],
  "escrow.refund": ["escrow", "chat", "proposalId", "feeRate", "maxFeePercent", "csvRecovery", "esplora", ...GATE],
  "escrow.arbitrate": ["escrow", "chat", "award", "output", "restTo", "proposalId", "feeRate", "maxFeePercent", "esplora", ...GATE],
  "escrow.cancel": ["escrow", "chat", "reason", "force"],
  "escrow.sweep": ["escrow", "toAddress", "chat", "feeRate", "maxFeePercent", "esplora", ...GATE],
  "escrow.dispute": ["escrow", "chat", "reason", "evidence", "split", "force"],
  "escrow.market.post": ["chat", "type", "title", "id", "summary", "description", "priceSats", "force"],
  "chat.request": ["chat", "amount", "memo", "method", "rail", "network", "card", "force"],
  "wallet.mint.add": ["url", "primary"],
  "lightning.default": ["card", "network"],
};

const ADDR = "tb1p0nhum0qksu4ryzq7z03vgvf3hth0j4r8yhtgpcmma8ms704f97wq74qx9k";
const HEX64 = "ab".repeat(32);
const GATE_FLAGS = ["--owner-chat", "owner", "--auto-approve-sats", "1000", "--approval-id", "ap_1", "--confirm", "--confirm-real", "--wait-approval", "--timeout", "30"];

/** Each method's command with every flag it has (the `--stdin` and `--terms-file` forms are read into a key it takes before the call: escrowCli.test.ts). */
const FULL: Record<string, [command: string, argv: string[]]> = {
  "pay": ["pay", [INVOICE, "--amount", "1", "--network", "testnet", "--max-fee", "5", "--card", "card1", "--comment", "hi", "--chat", "alice", "--confirm-real", "--force"]],
  "chat.pay": ["chat pay", ["alice", "21", "--memo", "tip", "--network", "testnet", "--confirm-real", "--force"]],
  "chat.payRequest": ["chat pay-request", ["alice", "pay1", "--via", "lightning", "--max-fee", "5", "--card", "card1", "--confirm-real"]],
  "chat.accept": ["chat accept", ["alice", "cashu", "--off", "--networks", "mainnet,testnet"]],
  "payment.reclaim": ["payment reclaim", ["pay1"]],
  "wallet.receive": ["wallet receive", ["1000", "--network", "testnet", "--card", "card1"]],
  "wallet.faucet": ["wallet faucet", ["lightning", "--card", "card1"]],
  "wallet.remove": ["wallet remove", ["lightning", "--network", "testnet", "--card", "card1", "--accept-loss"]],
  "wallet.redeem": ["wallet redeem", ["cashuBnotatoken"]],
  "escrow.propose": ["escrow propose", [
    "alice", "50000", "--title", "Logo", "--id", "esc_full00001", "--network", "signet", "--collateral-type", "taproot-csv-v1", "--seller-bond", "0",
    "--min-confirmations", "2", "--timelock-blocks", "144", "--deadline-at", "1800000000000", "--terms", "Deliver it", "--terms-hash", HEX64,
    "--terms-file-id", "file1", "--role", "buyer", "--seller", "*", "--arbitrator", "*", "--payout-address", ADDR, "--allow-shared-address",
    "--esplora", "https://mutinynet.com/api", "--force",
  ]],
  "escrow.join": ["escrow join", ["esc_full00001", "--chat", "alice", "--role", "seller", "--payout-address", ADDR, "--allow-shared-address", "--esplora", "https://mutinynet.com/api"]],
  "escrow.fund": ["escrow fund", ["esc_full00001", "--chat", "alice", "--amount", "50000", "--tx-hex", "00", "--fee-rate", "2", "--max-fee", "300", "--allow-shared-address", "--esplora", "https://mutinynet.com/api", ...GATE_FLAGS]],
  "escrow.release": ["escrow release", ["esc_full00001", "--chat", "alice", "--proposal-id", "sp_1", "--delivery-digest", HEX64, "--delivery-file-id", "file1", "--fee-rate", "2", "--max-fee-percent", "5", "--esplora", "https://mutinynet.com/api", ...GATE_FLAGS]],
  "escrow.refund": ["escrow refund", ["esc_full00001", "--chat", "alice", "--proposal-id", "sp_1", "--fee-rate", "2", "--max-fee-percent", "5", "--csv-recovery", "--esplora", "https://mutinynet.com/api", ...GATE_FLAGS]],
  "escrow.arbitrate": ["escrow arbitrate", ["esc_full00001", "--chat", "alice", "--award", "seller", "--output", `${ADDR}:1000`, "--rest-to", ADDR, "--proposal-id", "sp_1", "--fee-rate", "2", "--max-fee-percent", "5", "--esplora", "https://mutinynet.com/api", ...GATE_FLAGS]],
  "escrow.cancel": ["escrow cancel", ["esc_full00001", "--chat", "alice", "--reason", "changed my mind", "--force"]],
  "escrow.sweep": ["escrow sweep", ["esc_full00001", ADDR, "--chat", "alice", "--fee-rate", "2", "--max-fee-percent", "5", "--esplora", "https://mutinynet.com/api", ...GATE_FLAGS]],
  "escrow.dispute": ["escrow dispute", ["esc_full00001", "--chat", "alice", "--reason", "Not delivered", "--evidence", `proof.png:${HEX64}:10`, "--split", "buyer:1000", "--force"]],
  "escrow.market.post": ["escrow market post", ["alice", "--type", "offer", "--title", "Logo", "--id", "pls-full1", "--summary", "A logo", "--description", "Two drafts", "--price-sats", "5000", "--force"]],
  "chat.request": ["chat request", ["alice", "21", "--memo", "lunch", "--method", "cashu", "--rail", "lightning", "--network", "testnet", "--card", "card1", "--force"]],
  "wallet.mint.add": ["wallet add-mint", ["https://mint.example.com", "--primary"]],
  "lightning.default": ["lightning default", ["card1", "--network", "testnet"]],
};

/** A key each method's caller could well have meant (a misspelling, or a near word), and its other keys valid. */
const MISSPELT: Record<string, Record<string, unknown>> = {
  "pay": { target: INVOICE, max_fee: 1 },
  "chat.pay": { chat: "alice", amount: 21, confirm_real: true },
  "chat.payRequest": { chat: "alice", payment: "pay1", maxfee: 1 },
  "chat.accept": { chat: "alice", method: "cashu", network: ["testnet"] },
  "payment.reclaim": { paymentId: "pay1" },
  "wallet.receive": { amount: 1000, cardId: "card1" },
  "wallet.faucet": { type: "lightning", card_id: "card1" },
  "wallet.remove": { type: "cashu", accept_loss: false },
  "wallet.redeem": { cashu: "cashuBnotatoken" },
  "escrow.propose": { chat: "alice", amount: 50_000, title: "Logo", seller_bond: 1000 },
  "escrow.join": { escrow: "esc_1", chat: "alice", role: "seller", payout_address: ADDR },
  "escrow.fund": { escrow: "esc_1", fee_rate: 50 },
  "escrow.release": { escrow: "esc_1", max_fee_percent: 1 },
  "escrow.refund": { escrow: "esc_1", maxFee: 100 },
  "escrow.arbitrate": { escrow: "esc_1", outputs: [`${ADDR}:1000`] },
  "escrow.cancel": { escrow: "esc_1", why: "changed my mind" },
  "escrow.sweep": { escrow: "esc_1", toAddress: ADDR, wait_approval: true, autoApproveSats: 0 },
  // A dispute that asked for no split, a request on Testnet, a listing with no price, a mint not made the primary, the
  // Testnet card made the default: each went out with exit 0.
  "escrow.dispute": { escrow: "esc_1", reason: "Not delivered", splits: ["buyer:1000"] },
  "escrow.market.post": { chat: "alice", type: "offer", title: "Logo", price: 5000 },
  "chat.request": { chat: "alice", amount: 21, net: "mainnet" },
  "wallet.mint.add": { url: "https://mint.example.com", isPrimary: true },
  "lightning.default": { card: "card1", net: "mainnet" },
};

/** The params a command's flags make, as `ghostly <command>` sends them (main.ts `tableCommand`). */
function commandParams(name: string, argv: string[]): Record<string, unknown> {
  const command = COMMANDS[name];
  const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, text: takesText(command), number: numberSlot(command) });
  const params = command.params!(parsed, positionals(command, parsed.positionals));
  for (const key of Object.keys(params)) if (params[key] === undefined) delete params[key];
  return params;
}

/** An engine every call of which is recorded: none may come before a refused key. */
function spyEngine() {
  const calls: string[] = [];
  const fns = new Map<string, (...args: unknown[]) => unknown>();
  const node = new Proxy({}, {
    get(_, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (!fns.has(prop)) fns.set(prop, vi.fn(() => { calls.push(prop); return prop === "getState" ? STATE : undefined; }));
      return fns.get(prop);
    },
  });
  const ctx = { mode: "daemon", runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} } } as unknown as ApiContext;
  return { ctx, calls };
}

function payEngine() {
  const node = {
    getState: () => STATE,
    walletQuoteInvoice: vi.fn(async () => ({ quote: "q1", mint: "https://mint.example.com", amount: 1, feeReserve: 5 })),
    walletPayQuote: vi.fn(async () => ({ paid: true })),
  };
  const ctx = { mode: "daemon", runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} } } as unknown as ApiContext;
  return { ctx, node };
}

const refusal = (method: string, keys: string[]) => ({
  code: "bad_request",
  message: `${method} takes no ${keys.map((k) => JSON.stringify(k)).join(", ")}: it takes ${TAKES[method].join(", ")}`,
  details: { unknown: keys, takes: TAKES[method] },
});

describe("socket methods that move money refuse a key they do not take", () => {
  it("pay: a misspelt maxFee is refused naming it, and nothing is quoted or paid; spelt right, it caps the fee", async () => {
    const { ctx, node } = payEngine();
    for (const key of ["max_fee", "maxfee", "MaxFee", "max-fee"]) {
      const err = await callApi(ctx, "pay", { target: INVOICE, [key]: 1 }).catch((e: unknown) => asCliError(e));
      expect(err, key).toMatchObject(refusal("pay", [key]));
    }
    // A misspelt card: before, it paid from the network's default card.
    await expect(callApi(ctx, "pay", { target: INVOICE, cardId: "card1" })).rejects.toMatchObject(refusal("pay", ["cardId"]));
    expect(node.walletQuoteInvoice).not.toHaveBeenCalled();
    expect(node.walletPayQuote).not.toHaveBeenCalled();

    // Spelt right, the cap holds: a fee that may reach 5 sats is refused under 1, and paid under 10.
    await expect(callApi(ctx, "pay", { target: INVOICE, maxFee: 1 })).rejects.toMatchObject({ code: "refused", message: "The fee may reach 5 sats, more than the 1 allowed" });
    expect(node.walletPayQuote).not.toHaveBeenCalled();
    await expect(callApi(ctx, "pay", { target: INVOICE, maxFee: 10 })).resolves.toMatchObject({ paid: true, feeReserve: 5 });
    expect(node.walletPayQuote).toHaveBeenCalledTimes(1);
  });

  it("names every key it does not take at once", async () => {
    const { ctx, calls } = spyEngine();
    await expect(callApi(ctx, "escrow.fund", { escrow: "esc_1", fee_rate: 50, wait_approval: true })).rejects.toMatchObject(refusal("escrow.fund", ["fee_rate", "wait_approval"]));
    expect(calls).toEqual([]);
  });

  it.each(Object.keys(MISSPELT))("%s: a misspelt key is refused naming it, before the engine is asked anything", async (method) => {
    const { ctx, calls } = spyEngine();
    const params = MISSPELT[method];
    const unknown = Object.keys(params).filter((key) => !TAKES[method].includes(key));
    expect(unknown, "the row has one key the method does not take").toHaveLength(1);
    const err = await callApi(ctx, method, params).catch((e: unknown) => asCliError(e));
    expect(err).toMatchObject(refusal(method, unknown));
    expect(calls).toEqual([]);
  });

  it("each table covers the same methods", () => {
    expect(Object.keys(MISSPELT).sort()).toEqual(Object.keys(TAKES).sort());
    expect(Object.keys(FULL).sort()).toEqual(Object.keys(TAKES).sort());
  });

  it.each(Object.keys(FULL))("%s: its command's every flag at once sends exactly the keys it takes, and none is refused", async (method) => {
    const [name, argv] = FULL[method];
    expect(COMMANDS[name].method).toBe(method);
    const params = commandParams(name, argv);
    expect(Object.keys(params).sort()).toEqual([...TAKES[method]].sort());
    // Past the key check, the call goes on to what it does with them (here, with no such chat or escrow, a refusal of another kind).
    const { ctx } = spyEngine();
    const err = await callApi(ctx, method, params).then(() => undefined, (e: unknown) => e as CliError);
    expect((err as CliError | undefined)?.details?.unknown).toBeUndefined();
    expect(String((err as Error | undefined)?.message ?? "")).not.toMatch(/ takes no /);
  });
});
