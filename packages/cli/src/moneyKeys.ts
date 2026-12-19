import { onlyKeys, type Params } from "./apiKit";

/**
 * The escrow gate's keys (WISP 208 § Owner approval, WISP 406): who approves, up to what, and how long a call waits for
 * the owner's tap. Sent by every escrow command that signs or broadcasts.
 */
const OWNER_GATE = ["ownerChat", "autoApproveSats", "approvalId", "confirm", "confirmReal", "waitApproval", "timeout"] as const;

/**
 * What each socket method that moves money (or decides where it may come from) takes: the keys its command sends, which
 * are the keys the method reads, and no other. A key not listed is refused (`bad_request`, naming it, with
 * `details.unknown` and `details.takes`) before anything is asked of the engine: dropped, a misspelt limit or choice
 * (`max_fee`, `maxfee`, `fee_rate`, `wait_approval`) left the call to go ahead with the default, with no fee cap or
 * from the default card. `wallet.withdrawOnchain` keeps its own list beside it (wallets.ts).
 */
export const MONEY_METHOD_KEYS = {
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
  "escrow.fund": ["escrow", "chat", "amount", "txHex", "feeRate", "maxFee", "allowSharedAddress", "esplora", ...OWNER_GATE],
  "escrow.release": ["escrow", "chat", "proposalId", "deliveryDigest", "deliveryFileId", "feeRate", "maxFeePercent", "esplora", ...OWNER_GATE],
  "escrow.refund": ["escrow", "chat", "proposalId", "feeRate", "maxFeePercent", "csvRecovery", "esplora", ...OWNER_GATE],
  "escrow.arbitrate": ["escrow", "chat", "award", "output", "restTo", "proposalId", "feeRate", "maxFeePercent", "esplora", ...OWNER_GATE],
  "escrow.cancel": ["escrow", "chat", "reason", "force"],
  "escrow.sweep": ["escrow", "toAddress", "chat", "feeRate", "maxFeePercent", "esplora", ...OWNER_GATE],
  // What asks for money, splits a disputed escrow, prices a listing, or says where money is received or kept: a misspelt
  // `split` opened a dispute asking for no split, a misspelt `network` asked the contact for test coins.
  "escrow.dispute": ["escrow", "chat", "reason", "evidence", "split", "force"],
  "escrow.market.post": ["chat", "type", "title", "id", "summary", "description", "priceSats", "force"],
  "chat.request": ["chat", "amount", "memo", "method", "rail", "network", "card", "force"],
  "wallet.mint.add": ["url", "primary"],
  "lightning.default": ["card", "network"],
} as const satisfies Record<string, readonly string[]>;

export type MoneyMethod = keyof typeof MONEY_METHOD_KEYS;

/** Refuses a key `method` does not take, naming it: the first thing each of these methods does. */
export function takesOnly(params: Params, method: MoneyMethod): void {
  onlyKeys(params, method, MONEY_METHOD_KEYS[method]);
}
