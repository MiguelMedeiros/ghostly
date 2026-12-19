import { ESCROW_STATES } from "@ghostly/core";
import { CliError } from "../errors";
import { PROPOSE_LIMITS } from "../escrowLimits";
import { type Command, confirmReal, force, here, inRange, sats, timeout } from "./shared";
import type { OptionSpec, Parsed } from "../args";

const chatOpt: OptionSpec = { type: "string", description: "Chat or group (id, prefix, name, or group:<id>)" };
const esploraOpt: OptionSpec = { type: "string", description: "Custom Esplora base URL for the contract's network (https://..., or http://127.0.0.1 for regtest)" };
const ownerGateOptions: Record<string, OptionSpec> = {
  "owner-chat": { type: "string", description: "Private 1:1 owner chat for WISP 406 Approve/Reject buttons (must match escrowOwnerChat when set)" },
  "auto-approve-sats": { type: "number", description: "Stricter per-call auto-approve cap in sats on test networks (clamped to <= escrowAutoApproveSats; Mainnet always asks the owner)" },
  "approval-id": { type: "string", description: "Approved WISP 406 approval id to consume" },
  confirm: { type: "boolean", description: "Confirm interactive owner approval when no ownerChat is configured" },
  "confirm-real": { ...confirmReal, description: "With --confirm, on a Mainnet (real bitcoin) escrow: confirm it spends real money" },
  "wait-approval": { type: "boolean", description: "Wait in-place for the owner's WISP 406 Approve/Reject tap" },
  timeout: { type: "number", description: "Seconds --wait-approval waits (default 60)" },
};
const JOIN = "escrow join <escrow> --chat <chat|group> --role <buyer|seller|arbitrator> [--payout-address <addr>] [--allow-shared-address] [--esplora <url>]";
const MARKET_POST = "escrow market post <chat|group> --type <arbitrator|offer|request> --title <text> [--id <id>] [--summary <text>] [--description <text>] [--stdin] [--price-sats n] [--force]";
const PROPOSE = "escrow propose <group> <sats> --title <text> [--id <id>] [--network mutinynet|signet|testnet4|testnet|regtest|bitcoin] [--collateral-type taproot-v0|taproot-csv-v1] [--seller-bond <sats>] [--min-confirmations n] [--timelock-blocks n] [--deadline-at ms] [--terms <text>] [--terms-file <path>] [--terms-hash <hex>] [--terms-file-id <id>] [--stdin] [--role buyer] [--seller <peer>] [--arbitrator <peer>] [--payout-address <addr>] [--allow-shared-address] [--esplora <url>] [--force]";

function nonEmptyFlag(options: Record<string, unknown>, flag: string, label: string): string | undefined {
  const v = options[flag];
  if (v === "") throw new CliError("usage", `--${flag} needs ${label}`);
  return typeof v === "string" ? v : undefined;
}

/**
 * The number flags in the API's own ranges, as usage errors that name the flag before the profile opens. Before, the
 * API answered once it had opened, exit 1, in its parameter's words ("feeRate must be a number from 1 to
 * 9007199254740991" for `--fee-rate 0.5`).
 */
const UP = Number.MAX_SAFE_INTEGER;
const feeRate = (options: Parsed["options"]) => inRange(options, "fee-rate", "a fee rate in sat/vB", 1, UP);
const maxFeePercent = (options: Parsed["options"]) => inRange(options, "max-fee-percent", "a percent", 0.1, 10);
const satsFlag = (options: Parsed["options"], flag: string, min: number) => inRange(options, flag, "a whole number of sats", min, UP, true);
const missingReason = (): never => {
  throw new CliError("usage", "Missing --reason: ghostly escrow dispute <escrow> --reason <text> (or the reason on stdin with --stdin)");
};

/** WISP 208 2-of-3 Taproot escrow and signed pls-market/1 commands, in strict alphabetical order. */
export const commands: Record<string, Command> = {
  "escrow arbitrate": {
    method: "escrow.arbitrate",
    args: ["escrow"],
    usage: "escrow arbitrate <escrow> [--chat <chat|group>] [--award buyer|seller] [--output address:sats]... [--rest-to <address>] [--proposal-id <id>] [--fee-rate n] [--max-fee-percent n] [--esplora <url>] [--owner-chat <chat>] [--auto-approve-sats n] [--approval-id <id>] [--confirm] [--confirm-real] [--wait-approval] [--timeout s]",
    summary: "Propose a 1-of-2 arbitrator dispute ruling (full award or custom split outputs) on a test network or opt-in Mainnet Beta",
    options: {
      chat: chatOpt,
      award: { type: "string", choices: ["buyer", "seller"], description: "Award full collateral (minus miner fee) to buyer or seller" },
      output: { type: "list", description: "Explicit split payout output as <address>:<sats> (repeatable)" },
      "rest-to": { type: "string", description: "Send remaining collateral minus miner fee to this address on the contract's network" },
      "proposal-id": { type: "string", description: "Explicit sp_... proposal id" },
      "fee-rate": { type: "number", description: "Miner fee rate in sat/vB (>= 1)" },
      "max-fee-percent": { type: "number", description: "Maximum miner fee cap as percentage of collateral (<= 10)" },
      esplora: esploraOpt,
      ...ownerGateOptions,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      award: options.award,
      output: options.output,
      restTo: nonEmptyFlag(options, "rest-to", "an address"),
      proposalId: nonEmptyFlag(options, "proposal-id", "a proposal id"),
      feeRate: feeRate(options),
      maxFeePercent: maxFeePercent(options),
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      ownerChat: nonEmptyFlag(options, "owner-chat", "an owner chat"),
      autoApproveSats: satsFlag(options, "auto-approve-sats", 0),
      approvalId: nonEmptyFlag(options, "approval-id", "an approval id"),
      confirm: options.confirm === true,
      confirmReal: options["confirm-real"] === true,
      waitApproval: options["wait-approval"] === true,
      timeout: timeout(options),
    }),
  },

  "escrow cancel": {
    method: "escrow.cancel",
    args: ["escrow"],
    usage: "escrow cancel <escrow> [--chat <chat|group>] [--reason <text>] [--stdin] [--force]",
    summary: "Cancel an unfunded Taproot escrow proposal or joined contract",
    options: {
      chat: chatOpt,
      reason: { type: "string", description: "Cancellation reason" },
      stdin: { type: "boolean", description: "Read --reason from stdin" },
      force,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      reason: options.reason,
      stdin: options.stdin === true ? true : undefined,
      force: options.force === true,
    }),
  },

  "escrow dispute": {
    method: "escrow.dispute",
    args: ["escrow"],
    usage: "escrow dispute <escrow> (--reason <text> | --stdin) [--chat <chat|group>] [--evidence name:sha256:size]... [--split role:sats]... [--force]",
    summary: "Open a dispute on a funded Taproot escrow with reason and optional SHA-256 evidence descriptors",
    options: {
      chat: chatOpt,
      reason: { type: "string", description: "Dispute reason (or pass via --stdin)" },
      stdin: { type: "boolean", description: "Read the dispute reason from stdin" },
      evidence: { type: "list", description: "Evidence descriptor <name>:<sha256>:<size>[:<fileId>]" },
      split: { type: "list", description: "Requested split as buyer:<sats> or seller:<sats>" },
      force,
    },
    // A dispute needs its reason: without one the API answered "reason is required" (exit 1) after the profile opened.
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      reason: options.stdin === true ? options.reason : nonEmptyFlag(options, "reason", "a reason") ?? missingReason(),
      stdin: options.stdin === true ? true : undefined,
      evidence: options.evidence,
      split: options.split,
      force: options.force === true,
    }),
  },

  "escrow fund": {
    method: "escrow.fund",
    args: ["escrow"],
    usage: "escrow fund <escrow> [--chat <chat|group>] [--amount <sats>] [--tx-hex <hex>] [--stdin] [--fee-rate n] [--max-fee <sats>] [--allow-shared-address] [--esplora <url>] [--owner-chat <chat>] [--auto-approve-sats n] [--approval-id <id>] [--confirm] [--confirm-real] [--wait-approval] [--timeout s]",
    summary: "Fund a verified 2-of-3 Taproot escrow on Signet, Mutinynet, Testnet4, Regtest or opt-in Mainnet Beta (gated by WISP 406 owner approval)",
    options: {
      chat: chatOpt,
      amount: { type: "number", description: "Deposit amount in sats (default: contract collateral)" },
      "tx-hex": { type: "string", description: "Pre-signed raw funding transaction hex (or pass via --stdin)" },
      stdin: { type: "boolean", description: "Read raw funding transaction hex from stdin" },
      "fee-rate": { type: "number", description: "Miner fee rate in sat/vB (>= 1)" },
      "max-fee": { type: "number", description: "With --confirm: the miner fee the preview showed, in sats; a deposit the wallet now prices higher is not sent and is asked again" },
      "allow-shared-address": { type: "boolean", description: "Allow funding an address that previously held UTXOs" },
      esplora: esploraOpt,
      ...ownerGateOptions,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      amount: satsFlag(options, "amount", 1),
      txHex: nonEmptyFlag(options, "tx-hex", "transaction hex"),
      stdin: options.stdin === true ? true : undefined,
      feeRate: feeRate(options),
      maxFee: satsFlag(options, "max-fee", 0),
      allowSharedAddress: options["allow-shared-address"] === true,
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      ownerChat: nonEmptyFlag(options, "owner-chat", "an owner chat"),
      autoApproveSats: satsFlag(options, "auto-approve-sats", 0),
      approvalId: nonEmptyFlag(options, "approval-id", "an approval id"),
      confirm: options.confirm === true,
      confirmReal: options["confirm-real"] === true,
      waitApproval: options["wait-approval"] === true,
      timeout: timeout(options),
    }),
  },

  "escrow join": {
    method: "escrow.join",
    args: ["escrow"],
    usage: JOIN,
    summary: "Bind your x-only Schnorr key to buyer, seller or arbitrator and independently verify the Taproot lockbox",
    options: {
      chat: chatOpt,
      role: { type: "string", choices: ["buyer", "seller", "arbitrator"], description: "Contract role to claim (buyer, seller or arbitrator)" },
      "payout-address": { type: "string", description: "Payout address on the contract's network for settlement" },
      "allow-shared-address": { type: "boolean", description: "Allow reusing an address with prior UTXOs" },
      esplora: esploraOpt,
    },
    params: ({ options }, a) => {
      const chat = nonEmptyFlag(options, "chat", "a chat or group");
      const role = nonEmptyFlag(options, "role", "buyer, seller or arbitrator");
      if (!chat) throw new CliError("usage", `Missing --chat: ghostly ${JOIN}`);
      if (!role) throw new CliError("usage", `Missing --role: ghostly ${JOIN}`);
      return {
        escrow: a.escrow,
        chat,
        role,
        payoutAddress: nonEmptyFlag(options, "payout-address", "a payout address"),
        allowSharedAddress: options["allow-shared-address"] === true,
        esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      };
    },
  },

  "escrow list": {
    method: "escrow.list",
    usage: "escrow list [--chat <chat|group>] [--state <state>]",
    summary: "List PLS Taproot escrows in a chat, group or across the profile, newest update first",
    options: {
      chat: chatOpt,
      // A typo (`--state funded`) is a usage error: before, it matched nothing and printed no escrows, exit 0.
      state: { type: "string", choices: ESCROW_STATES, description: "Filter by lifecycle state (proposed, joined, funded_mempool, funded_confirmed, settling, disputed, settled, cancelled)" },
    },
    params: ({ options }) => ({
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      state: nonEmptyFlag(options, "state", "a state"),
    }),
  },

  "escrow market close": {
    method: "escrow.market.close",
    args: ["chat", "id"],
    usage: "escrow market close <chat|group> <id>",
    summary: "Publish a BIP-340 signed closed tombstone for your pls-market/1 listing",
    params: (_, a) => ({ chat: a.chat, id: a.id }),
  },

  "escrow market list": {
    method: "escrow.market.list",
    usage: "escrow market list [--chat <chat|group>] [--type arbitrator|offer|request] [--search <query>]",
    summary: "List verified active pls-market/1 arbitrator, offer and request listings",
    options: {
      chat: chatOpt,
      type: { type: "string", choices: ["arbitrator", "offer", "request"], description: "Filter by listing type" },
      search: { type: "string", description: "Case-insensitive substring search across title, summary, description and author pubkey" },
    },
    params: ({ options }) => ({
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      type: options.type,
      search: nonEmptyFlag(options, "search", "a search string"),
    }),
  },

  "escrow market post": {
    method: "escrow.market.post",
    args: ["chat"],
    usage: MARKET_POST,
    summary: "Post a BIP-340 Schnorr-signed pls-market/1 arbitrator, offer or request listing in a chat or group",
    options: {
      type: { type: "string", choices: ["arbitrator", "offer", "request"], description: "arbitrator, offer or request" },
      title: { type: "string", description: "Listing title (1 to 140 characters)" },
      id: { type: "string", description: "Listing id (pls-..., generated if omitted)" },
      summary: { type: "string", description: "Short summary (up to 280 characters)" },
      description: { type: "string", description: "Detailed description (up to 2000 characters, or pass via --stdin)" },
      stdin: { type: "boolean", description: "Read --description from stdin" },
      "price-sats": { type: "number", description: "Fee or price in sats (0 or positive integer)" },
      force,
    },
    params: ({ options }, a) => {
      const type = nonEmptyFlag(options, "type", "arbitrator, offer or request");
      const title = nonEmptyFlag(options, "title", "a title");
      if (!type) throw new CliError("usage", `Missing --type: ghostly ${MARKET_POST}`);
      if (!title) throw new CliError("usage", `Missing --title: ghostly ${MARKET_POST}`);
      return {
        chat: a.chat,
        type,
        title,
        id: nonEmptyFlag(options, "id", "a listing id"),
        summary: options.summary,
        description: options.description,
        stdin: options.stdin === true ? true : undefined,
        priceSats: satsFlag(options, "price-sats", 0),
        force: options.force === true,
      };
    },
  },

  "escrow propose": {
    method: "escrow.propose",
    args: ["chat", "amount"],
    usage: PROPOSE,
    summary: "Propose a 3-party 2-of-3 Taproot script-path escrow as buyer (WISP 208; --network bitcoin requires escrowMainnetBeta true) with a live status card",
    options: {
      title: { type: "string", description: "Contract title (1 to 140 characters)" },
      id: { type: "string", description: "Explicit esc_... contract id" },
      network: { type: "string", description: "mutinynet (default), signet, testnet4, testnet, regtest or bitcoin (bitcoin requires settings set escrowMainnetBeta true)" },
      "collateral-type": { type: "string", choices: ["taproot-v0", "taproot-csv-v1"], description: "taproot-v0 or taproot-csv-v1" },
      "seller-bond": { type: "number", description: "Optional seller bond in sats (default 0)" },
      "min-confirmations": { type: "number", description: `Confirmations before funded_confirmed (${PROPOSE_LIMITS.minConfirmations.min} to ${PROPOSE_LIMITS.minConfirmations.max}, default 1)` },
      "timelock-blocks": { type: "number", description: `Relative CSV safety timelock in blocks (${PROPOSE_LIMITS.timelockBlocks.min} to ${PROPOSE_LIMITS.timelockBlocks.max}: 0 keeps taproot-v0, 1 or more enables taproot-csv-v1)` },
      "deadline-at": { type: "number", description: "Advisory delivery deadline timestamp in ms" },
      terms: { type: "string", description: "Plaintext contract terms hashed into SHA-256 termsHash" },
      "terms-file": { type: "string", description: "Read plaintext contract terms from this local file" },
      "terms-hash": { type: "string", description: "Precomputed 64-hex SHA-256 terms digest" },
      "terms-file-id": { type: "string", description: "Optional Ghostly file id carrying the full contract terms" },
      stdin: { type: "boolean", description: "Read plaintext contract terms from stdin" },
      role: { type: "string", choices: ["buyer"], description: "Proposer role: buyer (sellers post offers via escrow market post and join via escrow join)" },
      seller: { type: "string", description: "Pinned seller Ghostly peer/member key (or * in groups)" },
      arbitrator: { type: "string", description: "Pinned arbitrator Ghostly peer/member key (default *)" },
      "payout-address": { type: "string", description: "Payout address on --network for buyer" },
      "allow-shared-address": { type: "boolean", description: "Allow reusing an address with prior UTXOs" },
      esplora: esploraOpt,
      force,
    },
    params: ({ options }, a) => {
      const title = nonEmptyFlag(options, "title", "a title");
      if (!title) throw new CliError("usage", `Missing --title: ghostly ${PROPOSE}`);
      return {
        chat: a.chat,
        amount: sats(a.amount),
        title,
        id: nonEmptyFlag(options, "id", "an escrow id"),
        network: nonEmptyFlag(options, "network", "a network"),
        collateralType: options["collateral-type"],
        sellerBond: satsFlag(options, "seller-bond", 0),
        minConfirmations: inRange(options, "min-confirmations", "a whole number", PROPOSE_LIMITS.minConfirmations.min, PROPOSE_LIMITS.minConfirmations.max, true),
        timelockBlocks: inRange(options, "timelock-blocks", "a number of blocks", PROPOSE_LIMITS.timelockBlocks.min, PROPOSE_LIMITS.timelockBlocks.max, true),
        deadlineAt: inRange(options, "deadline-at", "a time in milliseconds", 0, UP, true),
        terms: options.terms,
        termsFile: here(options["terms-file"]),
        termsHash: nonEmptyFlag(options, "terms-hash", "a 64-hex SHA-256 digest"),
        termsFileId: nonEmptyFlag(options, "terms-file-id", "a file id"),
        stdin: options.stdin === true ? true : undefined,
        role: options.role,
        seller: nonEmptyFlag(options, "seller", "a peer key"),
        arbitrator: nonEmptyFlag(options, "arbitrator", "a peer key"),
        payoutAddress: nonEmptyFlag(options, "payout-address", "a payout address"),
        allowSharedAddress: options["allow-shared-address"] === true,
        esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
        force: options.force === true,
      };
    },
  },

  "escrow refund": {
    method: "escrow.refund",
    args: ["escrow"],
    usage: "escrow refund <escrow> [--chat <chat|group>] [--proposal-id <id>] [--fee-rate n] [--max-fee-percent n] [--csv-recovery] [--esplora <url>] [--owner-chat <chat>] [--auto-approve-sats n] [--approval-id <id>] [--confirm] [--confirm-real] [--wait-approval] [--timeout s]",
    summary: "Propose or co-sign a cooperative 2-of-2 Taproot refund to the buyer (or spend csv_recovery after timelock)",
    options: {
      chat: chatOpt,
      "proposal-id": { type: "string", description: "Proposal id to co-sign or create" },
      "fee-rate": { type: "number", description: "Miner fee rate in sat/vB (>= 1)" },
      "max-fee-percent": { type: "number", description: "Maximum miner fee cap as percentage of collateral (<= 10)" },
      "csv-recovery": { type: "boolean", description: "Spend unilateral buyer CSV recovery leaf after timelockBlocks" },
      esplora: esploraOpt,
      ...ownerGateOptions,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      proposalId: nonEmptyFlag(options, "proposal-id", "a proposal id"),
      feeRate: feeRate(options),
      maxFeePercent: maxFeePercent(options),
      csvRecovery: options["csv-recovery"] === true,
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      ownerChat: nonEmptyFlag(options, "owner-chat", "an owner chat"),
      autoApproveSats: satsFlag(options, "auto-approve-sats", 0),
      approvalId: nonEmptyFlag(options, "approval-id", "an approval id"),
      confirm: options.confirm === true,
      confirmReal: options["confirm-real"] === true,
      waitApproval: options["wait-approval"] === true,
      timeout: timeout(options),
    }),
  },

  "escrow release": {
    method: "escrow.release",
    args: ["escrow"],
    usage: "escrow release <escrow> [--chat <chat|group>] [--proposal-id <id>] [--delivery-digest <hex>] [--delivery-file-id <id>] [--fee-rate n] [--max-fee-percent n] [--esplora <url>] [--owner-chat <chat>] [--auto-approve-sats n] [--approval-id <id>] [--confirm] [--confirm-real] [--wait-approval] [--timeout s]",
    summary: "Propose or co-sign a 2-of-2 Taproot happy-path release to the seller (gated by WISP 406 owner approval)",
    options: {
      chat: chatOpt,
      "proposal-id": { type: "string", description: "Proposal id to co-sign or create" },
      "delivery-digest": { type: "string", description: "Optional 64-hex SHA-256 digest of delivered artifact" },
      "delivery-file-id": { type: "string", description: "Optional Ghostly file id of delivered artifact" },
      "fee-rate": { type: "number", description: "Miner fee rate in sat/vB (>= 1)" },
      "max-fee-percent": { type: "number", description: "Maximum miner fee cap as percentage of collateral (<= 10)" },
      esplora: esploraOpt,
      ...ownerGateOptions,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      proposalId: nonEmptyFlag(options, "proposal-id", "a proposal id"),
      deliveryDigest: nonEmptyFlag(options, "delivery-digest", "a 64-hex SHA-256 digest"),
      deliveryFileId: nonEmptyFlag(options, "delivery-file-id", "a file id"),
      feeRate: feeRate(options),
      maxFeePercent: maxFeePercent(options),
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      ownerChat: nonEmptyFlag(options, "owner-chat", "an owner chat"),
      autoApproveSats: satsFlag(options, "auto-approve-sats", 0),
      approvalId: nonEmptyFlag(options, "approval-id", "an approval id"),
      confirm: options.confirm === true,
      confirmReal: options["confirm-real"] === true,
      waitApproval: options["wait-approval"] === true,
      timeout: timeout(options),
    }),
  },

  "escrow status": {
    method: "escrow.status",
    args: ["escrow"],
    usage: "escrow status <escrow> [--chat <chat|group>] [--refresh] [--esplora <url>]",
    summary: "Inspect verified Taproot escrow state, bound pubkeys, UTXOs and active spend proposals",
    options: {
      chat: chatOpt,
      refresh: { type: "boolean", description: "Poll the contract network's Esplora immediately before returning" },
      esplora: esploraOpt,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      refresh: options.refresh === true ? true : undefined,
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
    }),
  },

  "escrow sweep": {
    method: "escrow.sweep",
    args: ["escrow", "toAddress"],
    usage: "escrow sweep <escrow> <to-address> [--chat <chat|group>] [--fee-rate n] [--max-fee-percent n] [--esplora <url>] [--owner-chat <chat>] [--auto-approve-sats n] [--approval-id <id>] [--confirm] [--confirm-real] [--wait-approval] [--timeout s]",
    summary: "Sweep settled fallback auto-payout UTXOs via BIP-341 Taproot key-path Schnorr spend to an external address on the contract's network",
    options: {
      chat: chatOpt,
      "fee-rate": { type: "number", description: "Miner fee rate in sat/vB (>= 1)" },
      "max-fee-percent": { type: "number", description: "Maximum miner fee cap as percentage of payout (<= 10)" },
      esplora: esploraOpt,
      ...ownerGateOptions,
    },
    params: ({ options }, a) => ({
      escrow: a.escrow,
      toAddress: a.toAddress,
      chat: nonEmptyFlag(options, "chat", "a chat or group"),
      feeRate: feeRate(options),
      maxFeePercent: maxFeePercent(options),
      esplora: nonEmptyFlag(options, "esplora", "an Esplora URL"),
      ownerChat: nonEmptyFlag(options, "owner-chat", "an owner chat"),
      autoApproveSats: satsFlag(options, "auto-approve-sats", 0),
      approvalId: nonEmptyFlag(options, "approval-id", "an approval id"),
      confirm: options.confirm === true,
      confirmReal: options["confirm-real"] === true,
      waitApproval: options["wait-approval"] === true,
      timeout: timeout(options),
    }),
  },
};
