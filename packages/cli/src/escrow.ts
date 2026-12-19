import {
  ESCROW_LIMITS,
  ESCROW_ROLES,
  ESCROW_STATES,
  PlsEscrowError,
  type EscrowCollateralType,
  type EscrowEvidenceWire,
  type EscrowOutput,
  type EscrowRole,
  type PlsMarketListingType,
} from "@ghostly/core";
import { CliError, secretValue, shownValue } from "./errors";
import { PROPOSE_LIMITS } from "./escrowLimits";
import { guardText } from "./secretGuard";
import { shellWord } from "./shellWord";
import {
  bool,
  chatOrGroup,
  given,
  keptForJoin,
  list,
  node,
  num,
  optStr,
  str,
  type ApiContext,
  type Lookup,
  type Method,
  type Params,
} from "./apiKit";
import { takesOnly, type MoneyMethod } from "./moneyKeys";

const MARKET_TYPES: readonly PlsMarketListingType[] = ["arbitrator", "offer", "request"];

function optionalScopeLinkId(ctx: ApiContext, params: Params): string | undefined {
  const ref = optStr(params, "chat");
  return ref !== undefined ? chatOrGroup(ctx, ref).linkId : undefined;
}

function requiredScopeLinkId(ctx: ApiContext, params: Params): string {
  const ref = str(params, "chat", true);
  return chatOrGroup(ctx, ref).linkId;
}

/**
 * Whether `--confirm` (`confirm`) approves the spend in place of the owner's tap. On a Mainnet escrow it moves real
 * bitcoin, so it holds only with `--confirm-real` (`confirmReal`) too, as every other Mainnet spend of the CLI does
 * (WISP 1100 § Mainnet): before, the same `--confirm` a Testnet script passes signed and broadcast real bitcoin.
 */
async function ownerConfirmed(ctx: ApiContext, params: Params, id: string, linkId: string | undefined): Promise<boolean> {
  if (!bool(params, "confirm")) return false;
  if (bool(params, "confirmReal")) return true;
  const { network } = await node(ctx).escrowStatus({ id, linkId });
  if (network === "bitcoin") {
    throw new CliError("confirm", `Escrow ${id} is on Mainnet: --confirm spends real bitcoin, pass --confirm-real (confirmReal: true over the socket) with it to confirm`);
  }
  return true;
}

/** The engine's escrow calls that sign or broadcast: `engine escrowFund …` with `confirmedOwner` is `escrow fund --confirm`. */
const ENGINE_ESCROW_SPENDS: ReadonlySet<string> = new Set(["escrowFund", "escrowRelease", "escrowRefund", "escrowArbitrate", "escrowSweepPayout"]);

/** `engine <escrow spend>` held to `ownerConfirmed`'s rule: its `confirmedOwner` on a Mainnet escrow needs `confirmReal`. */
export async function checkEngineEscrowConfirm(ctx: ApiContext, method: string, args: Params | undefined, confirmReal: boolean): Promise<void> {
  if (!ENGINE_ESCROW_SPENDS.has(method) || args?.confirmedOwner !== true || typeof args.id !== "string") return;
  await ownerConfirmed(ctx, { confirm: true, confirmReal }, args.id, typeof args.linkId === "string" ? args.linkId : undefined);
}

function toEscrowCliError(error: unknown): never {
  if (error instanceof CliError) throw error;
  if (error instanceof PlsEscrowError) {
    const refusedCodes = new Set([
      "mainnet_disabled",
      "address_mismatch",
      "address_in_use",
      "invalid_transition",
      "invalid_signature",
      "incomplete_signatures",
      "fee_below_floor",
      "fee_above_cap",
      "mismatched_outputs",
      "invalid_timelock",
    ]);
    // The engine's words send a person to the app's Settings, which a terminal has not: name the CLI's own step. Only
    // for the network refusal: a Mainnet payout or spend address on a test network is mainnet_disabled too, and
    // turning Mainnet on would only change that to network_mismatch.
    const message = error.code === "mainnet_disabled" && /^Mainnet escrow is disabled/u.test(error.message)
      ? "Mainnet escrow is disabled on this profile. Mainnet moves real bitcoin: only the profile's owner turns it on (ghostly settings set escrowMainnetBeta true). Or use mutinynet, signet or testnet4"
      : error.message;
    throw new CliError(
      refusedCodes.has(error.code) ? "refused" : "bad_request",
      message,
      { reason: error.code },
    );
  }
  // The engine's words carry the id whole: a secret-shaped or long one is described, as `shownValue` does.
  const notFound = error instanceof Error ? /^Escrow ([\s\S]+) not found$/u.exec(error.message) : null;
  if (notFound) {
    throw new CliError("not_found", `Escrow ${secretValue(notFound[1]) ?? notFound[1]} not found (ghostly escrow list)`);
  }
  // An explorer that did not answer, or answered an error (the engine's `EscrowExplorerError`, read by its name): try
  // again later, with the explorer named. Before, a refused connection was `engine` "fetch failed".
  if (error instanceof Error && error.name === "EscrowExplorerError") {
    const { code, explorer } = error as Error & { code?: unknown; explorer?: unknown };
    throw new CliError("unavailable", error.message, {
      reason: code,
      ...(typeof explorer === "string" && { explorer }),
    });
  }
  throw error;
}

function parseOutputSpecs(raw: readonly string[]): EscrowOutput[] {
  const outputs: EscrowOutput[] = [];
  for (const item of raw) {
    const sep = item.lastIndexOf(":");
    if (sep < 1) {
      throw new CliError("bad_request", `Invalid --output ${shownValue(item)}: expected <address>:<sats>`);
    }
    const address = item.slice(0, sep).trim();
    const sats = Number(item.slice(sep + 1).trim());
    if (!address || !Number.isSafeInteger(sats) || sats <= 0) {
      throw new CliError("bad_request", `Invalid --output ${shownValue(item)}: expected <address>:<sats>`);
    }
    outputs.push({ address, sats });
  }
  return outputs;
}

function parseSplitSpecs(raw: readonly string[]): { role: "buyer" | "seller"; sats: number }[] {
  const split: { role: "buyer" | "seller"; sats: number }[] = [];
  for (const item of raw) {
    const [roleRaw, satsRaw, extra] = item.split(":");
    if (extra !== undefined || (roleRaw !== "buyer" && roleRaw !== "seller")) {
      throw new CliError("bad_request", `Invalid --split ${shownValue(item)}: expected buyer:<sats> or seller:<sats>`);
    }
    const sats = Number(satsRaw);
    if (!Number.isSafeInteger(sats) || sats < 0) {
      throw new CliError("bad_request", `Invalid --split ${shownValue(item)}: sats must be a non-negative integer`);
    }
    split.push({ role: roleRaw, sats });
  }
  return split;
}

function parseEvidenceSpecs(raw: readonly string[]): EscrowEvidenceWire[] {
  const evidence: EscrowEvidenceWire[] = [];
  for (const item of raw) {
    const parts = item.split(":");
    if (parts.length < 3) {
      throw new CliError("bad_request", `Invalid --evidence ${shownValue(item)}: expected <name>:<sha256>:<size>[:<fileId>]`);
    }
    const [name, sha256, sizeStr, fileId] = parts;
    const size = Number(sizeStr);
    if (!name || !/^[0-9a-fA-F]{64}$/u.test(sha256) || !Number.isSafeInteger(size) || size < 0) {
      throw new CliError("bad_request", `Invalid --evidence ${shownValue(item)}: expected <name>:<sha256>:<size>[:<fileId>]`);
    }
    evidence.push({
      fileId: fileId || `pf_${sha256.slice(0, 12).toLowerCase()}`,
      name,
      sha256: sha256.toLowerCase(),
      size,
    });
  }
  return evidence;
}

function checkApprovalOutcome<T extends { status: string; preview?: { feeSats?: number; proposalId?: string } }>(
  res: T,
  action: string,
): T {
  if (res.status === "approval_required") {
    // A deposit's confirm can name the fee shown, so the wallet never sends it at a higher one (`escrow.fund` `maxFee`).
    // A co-sign's confirm names the proposal shown, so it never co-signs one put in its place.
    const confirm =
      action === "fund" && typeof res.preview?.feeSats === "number"
        ? `--confirm --max-fee ${res.preview.feeSats}`
        : typeof res.preview?.proposalId === "string"
          ? `--confirm --proposal-id ${res.preview.proposalId}`
          : "--confirm";
    throw new CliError(
      "confirm",
      `Owner approval required for escrow ${action}: configure escrowOwnerChat (WISP 406) or pass ${confirm}`,
      res.preview ? { preview: res.preview } : undefined,
    );
  }
  return res;
}

export const ESCROW_METHODS: Record<string, Method> = {
  async "escrow.propose"(ctx, params) {
    takesOnly(params, "escrow.propose");
    const ref = str(params, "chat", true);
    const scope = chatOrGroup(ctx, ref);
    // A 2-of-3 escrow needs its arbitrator in the chat it is proposed in. A 1:1 chat holds its two people only: the
    // arbitrator's `escrow join` could never find the escrow, and it stayed proposed on both sides for good.
    if (!scope.group) {
      throw new CliError(
        "bad_request",
        `No arbitrator can join an escrow proposed in a 1:1 chat: create a group with the seller and the arbitrator (ghostly group create <name> --mesh, then ghostly group invite <group> ${shellWord(ref, scope.id)} and the arbitrator's chat) and propose there (ghostly escrow propose group:<group> <sats> --title <text>)`,
        { chat: scope.id, reason: "needs_group" },
      );
    }
    const linkId = scope.linkId;
    const title = str(params, "title", true);
    const force = bool(params, "force");
    guardText(title, force, "title", "propose it");
    const terms = str(params, "terms");
    if (terms !== undefined) guardText(terms, force, "terms", "propose it");

    const roleRaw = str(params, "role");
    if (roleRaw !== undefined && roleRaw !== "buyer") {
      throw new CliError("refused", "escrow propose requires proposer role buyer (sellers advertise via escrow market post and join via escrow join)", {
        reason: "invalid_frame",
      });
    }
    const collateralRaw = str(params, "collateralType");
    if (
      collateralRaw !== undefined &&
      collateralRaw !== "taproot-v0" &&
      collateralRaw !== "taproot-csv-v1"
    ) {
      throw new CliError("bad_request", "collateralType must be taproot-v0 or taproot-csv-v1");
    }

    try {
      return await node(ctx).escrowPropose({
        linkId,
        id: str(params, "id"),
        title,
        network: str(params, "network") as Parameters<ReturnType<typeof node>["escrowPropose"]>[0]["network"],
        collateralType: collateralRaw as EscrowCollateralType | undefined,
        amountSats: num(params, "amount", 0, { min: 1, whole: true }),
        sellerBondSats: given(params, "sellerBond") ? num(params, "sellerBond", 0, { min: 0, whole: true }) : undefined,
        minConfirmations: given(params, "minConfirmations") ? num(params, "minConfirmations", 1, { ...PROPOSE_LIMITS.minConfirmations, whole: true }) : undefined,
        timelockBlocks: given(params, "timelockBlocks") ? num(params, "timelockBlocks", 0, { ...PROPOSE_LIMITS.timelockBlocks, whole: true }) : undefined,
        deadlineAt: given(params, "deadlineAt") ? num(params, "deadlineAt", 0, { min: 0, whole: true }) : undefined,
        terms,
        termsHash: str(params, "termsHash"),
        termsFileId: str(params, "termsFileId"),
        role: roleRaw,
        sellerPeer: str(params, "seller"),
        arbitratorPeer: str(params, "arbitrator"),
        payoutAddress: str(params, "payoutAddress"),
        allowSharedAddress: bool(params, "allowSharedAddress"),
        esploraUrl: str(params, "esplora"),
      });
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.join"(ctx, params) {
    takesOnly(params, "escrow.join");
    const linkId = requiredScopeLinkId(ctx, params);
    const id = str(params, "escrow", true);
    const role = str(params, "role", true) as EscrowRole;
    if (!(ESCROW_ROLES as readonly string[]).includes(role)) {
      throw new CliError("bad_request", "role must be buyer, seller or arbitrator");
    }
    try {
      return await node(ctx).escrowJoin({
        linkId,
        id,
        role,
        payoutAddress: str(params, "payoutAddress"),
        allowSharedAddress: bool(params, "allowSharedAddress"),
        esploraUrl: str(params, "esplora"),
      });
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.status"(ctx, params) {
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    try {
      const view = await node(ctx).escrowStatus({
        id,
        linkId,
        refresh: bool(params, "refresh"),
        esploraUrl: str(params, "esplora"),
      });
      // A refresh that reached no explorer: the stored state with its `refreshError`, and a line on stderr saying so.
      const failed = view.refreshError;
      if (!failed) return view;
      const at = failed.lastRefreshedAt !== undefined ? `last checked ${new Date(failed.lastRefreshedAt).toISOString()}` : "never checked on chain here";
      return {
        ...view,
        warning: `Could not refresh escrow ${view.id} from ${failed.explorer ?? "the explorer"} (${failed.message}): this is the state stored here, ${at}`,
      };
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.list"(ctx, params) {
    const linkId = optionalScopeLinkId(ctx, params);
    const stateFilter = optStr(params, "state");
    // A state the engine has no escrow in by its spelling (`funded`) is refused: before, it answered no escrows.
    if (stateFilter !== undefined && !(ESCROW_STATES as readonly string[]).includes(stateFilter)) {
      throw new CliError("bad_request", `state takes ${ESCROW_STATES.slice(0, -1).join(", ")} or ${ESCROW_STATES.at(-1)}, not ${shownValue(stateFilter)}`);
    }
    try {
      const escrows = await node(ctx).escrowList({ linkId, state: stateFilter });
      return { escrows };
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.fund"(ctx, params) {
    // A misspelt `feeRate`, `autoApproveSats` or `waitApproval` is refused, naming it: dropped, the call went on with the default.
    takesOnly(params, "escrow.fund");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const timeoutSec = given(params, "timeout") ? num(params, "timeout", 60, { min: 1, max: 3600 }) : 60;
    try {
      const confirmedOwner = await ownerConfirmed(ctx, params, id, linkId);
      const res = await node(ctx).escrowFund({
        id,
        linkId,
        amountSats: given(params, "amount") ? num(params, "amount", 0, { min: 1, whole: true }) : undefined,
        txHex: str(params, "txHex"),
        feeRate: given(params, "feeRate") ? num(params, "feeRate", 1.2, { min: 1 }) : undefined,
        allowSharedAddress: bool(params, "allowSharedAddress"),
        esploraUrl: str(params, "esplora"),
        ownerLinkId: str(params, "ownerChat"),
        autoApproveSats: given(params, "autoApproveSats") ? num(params, "autoApproveSats", 0, { min: 0, whole: true }) : undefined,
        approvalId: str(params, "approvalId"),
        confirmedOwner,
        maxFeeSats: given(params, "maxFee") ? num(params, "maxFee", 0, { min: 0, whole: true }) : undefined,
        waitForApproval: bool(params, "waitApproval"),
        approvalTimeoutMs: timeoutSec * 1000,
      });
      return checkApprovalOutcome(res, "fund");
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.release"(ctx, params) {
    takesOnly(params, "escrow.release");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const timeoutSec = given(params, "timeout") ? num(params, "timeout", 60, { min: 1, max: 3600 }) : 60;
    try {
      const confirmedOwner = await ownerConfirmed(ctx, params, id, linkId);
      const res = await node(ctx).escrowRelease({
        id,
        linkId,
        proposalId: str(params, "proposalId"),
        deliveryDigest: str(params, "deliveryDigest"),
        deliveryFileId: str(params, "deliveryFileId"),
        feeRate: given(params, "feeRate") ? num(params, "feeRate", 1.2, { min: 1 }) : undefined,
        maxFeePercent: given(params, "maxFeePercent") ? num(params, "maxFeePercent", 10, { min: 0.1, max: 10 }) : undefined,
        esploraUrl: str(params, "esplora"),
        ownerLinkId: str(params, "ownerChat"),
        autoApproveSats: given(params, "autoApproveSats") ? num(params, "autoApproveSats", 0, { min: 0, whole: true }) : undefined,
        approvalId: str(params, "approvalId"),
        confirmedOwner,
        waitForApproval: bool(params, "waitApproval"),
        approvalTimeoutMs: timeoutSec * 1000,
      });
      return checkApprovalOutcome(res, "release");
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.refund"(ctx, params) {
    takesOnly(params, "escrow.refund");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const timeoutSec = given(params, "timeout") ? num(params, "timeout", 60, { min: 1, max: 3600 }) : 60;
    try {
      const confirmedOwner = await ownerConfirmed(ctx, params, id, linkId);
      const res = await node(ctx).escrowRefund({
        id,
        linkId,
        proposalId: str(params, "proposalId"),
        feeRate: given(params, "feeRate") ? num(params, "feeRate", 1.2, { min: 1 }) : undefined,
        maxFeePercent: given(params, "maxFeePercent") ? num(params, "maxFeePercent", 10, { min: 0.1, max: 10 }) : undefined,
        useCsvRecovery: bool(params, "csvRecovery"),
        esploraUrl: str(params, "esplora"),
        ownerLinkId: str(params, "ownerChat"),
        autoApproveSats: given(params, "autoApproveSats") ? num(params, "autoApproveSats", 0, { min: 0, whole: true }) : undefined,
        approvalId: str(params, "approvalId"),
        confirmedOwner,
        waitForApproval: bool(params, "waitApproval"),
        approvalTimeoutMs: timeoutSec * 1000,
      });
      return checkApprovalOutcome(res, "refund");
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.dispute"(ctx, params) {
    takesOnly(params, "escrow.dispute");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const reason = str(params, "reason", true);
    const force = bool(params, "force");
    guardText(reason, force, "reason", "open the dispute");
    const evidence = parseEvidenceSpecs(list(params, "evidence"));
    // Each name goes in the signed frame to the other parties and the arbitrator, as `file send` sends a file's name.
    for (const { name } of evidence.slice(0, ESCROW_LIMITS.maxEvidence)) guardText(name, force, "evidence's name", "open the dispute");
    const requestedSplit = parseSplitSpecs(list(params, "split"));
    try {
      return await node(ctx).escrowDispute({
        id,
        linkId,
        reason,
        evidence,
        ...(requestedSplit.length > 0 && { requestedSplit }),
      });
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.arbitrate"(ctx, params) {
    takesOnly(params, "escrow.arbitrate");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const awardRaw = str(params, "award");
    if (awardRaw !== undefined && awardRaw !== "buyer" && awardRaw !== "seller") {
      throw new CliError("bad_request", "award must be buyer or seller");
    }
    const outputs = parseOutputSpecs(list(params, "output"));
    const timeoutSec = given(params, "timeout") ? num(params, "timeout", 60, { min: 1, max: 3600 }) : 60;
    try {
      const confirmedOwner = await ownerConfirmed(ctx, params, id, linkId);
      const res = await node(ctx).escrowArbitrate({
        id,
        linkId,
        award: awardRaw,
        ...(outputs.length > 0 && { outputs }),
        restTo: str(params, "restTo"),
        proposalId: str(params, "proposalId"),
        feeRate: given(params, "feeRate") ? num(params, "feeRate", 1.2, { min: 1 }) : undefined,
        maxFeePercent: given(params, "maxFeePercent") ? num(params, "maxFeePercent", 10, { min: 0.1, max: 10 }) : undefined,
        esploraUrl: str(params, "esplora"),
        ownerLinkId: str(params, "ownerChat"),
        autoApproveSats: given(params, "autoApproveSats") ? num(params, "autoApproveSats", 0, { min: 0, whole: true }) : undefined,
        approvalId: str(params, "approvalId"),
        confirmedOwner,
        waitForApproval: bool(params, "waitApproval"),
        approvalTimeoutMs: timeoutSec * 1000,
      });
      return checkApprovalOutcome(res, "arbitrate");
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.cancel"(ctx, params) {
    takesOnly(params, "escrow.cancel");
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const reason = str(params, "reason");
    if (reason !== undefined) guardText(reason, bool(params, "force"), "reason", "cancel it");
    try {
      return await node(ctx).escrowCancel({ id, linkId, reason });
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.sweep"(ctx, params) {
    takesOnly(params, "escrow.sweep");
    const id = str(params, "escrow", true);
    const toAddress = str(params, "toAddress", true);
    const linkId = optionalScopeLinkId(ctx, params);
    const timeoutSec = given(params, "timeout") ? num(params, "timeout", 60, { min: 1, max: 3600 }) : 60;
    try {
      const confirmedOwner = await ownerConfirmed(ctx, params, id, linkId);
      const res = await node(ctx).escrowSweepPayout({
        id,
        linkId,
        toAddress,
        feeRate: given(params, "feeRate") ? num(params, "feeRate", 1.2, { min: 1 }) : undefined,
        maxFeePercent: given(params, "maxFeePercent") ? num(params, "maxFeePercent", 10, { min: 0.1, max: 10 }) : undefined,
        esploraUrl: str(params, "esplora"),
        ownerLinkId: str(params, "ownerChat"),
        autoApproveSats: given(params, "autoApproveSats") ? num(params, "autoApproveSats", 0, { min: 0, whole: true }) : undefined,
        approvalId: str(params, "approvalId"),
        confirmedOwner,
        waitForApproval: bool(params, "waitApproval"),
        approvalTimeoutMs: timeoutSec * 1000,
      });
      return checkApprovalOutcome(res, "sweep");
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.market.post"(ctx, params) {
    takesOnly(params, "escrow.market.post");
    const linkId = requiredScopeLinkId(ctx, params);
    const listingType = str(params, "type", true) as PlsMarketListingType;
    if (!(MARKET_TYPES as readonly string[]).includes(listingType)) {
      throw new CliError("bad_request", "type must be arbitrator, offer or request");
    }
    const title = str(params, "title", true);
    const summary = str(params, "summary") ?? "";
    const description = str(params, "description") ?? "";
    const force = bool(params, "force");
    guardText(title, force, "title", "post it");
    if (summary) guardText(summary, force, "summary", "post it");
    if (description) guardText(description, force, "description", "post it");

    try {
      const posted = await node(ctx).escrowMarketPost({
        linkId,
        id: str(params, "id"),
        listingType,
        title,
        summary,
        description,
        priceSats: given(params, "priceSats") ? num(params, "priceSats", 0, { min: 0, whole: true }) : undefined,
      });
      return { ...posted, ...keptForJoin(ctx, linkId, "the listing") };
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.market.list"(ctx, params) {
    const linkId = optionalScopeLinkId(ctx, params);
    const typeRaw = optStr(params, "type") as PlsMarketListingType | undefined;
    if (typeRaw !== undefined && !(MARKET_TYPES as readonly string[]).includes(typeRaw)) {
      throw new CliError("bad_request", "type must be arbitrator, offer or request");
    }
    const search = optStr(params, "search");
    try {
      const listings = await node(ctx).escrowMarketList({ linkId, listingType: typeRaw, search });
      return { listings };
    } catch (error) {
      toEscrowCliError(error);
    }
  },

  async "escrow.market.close"(ctx, params) {
    const linkId = requiredScopeLinkId(ctx, params);
    const id = str(params, "id", true);
    try {
      return { ...await node(ctx).escrowMarketClose({ linkId, id }), ...keptForJoin(ctx, linkId, "the listing's close") };
    } catch (error) {
      // The engine's `MarketListingNotFoundError` (by its name): no active listing of mine has that id there.
      if (error instanceof Error && error.name === "MarketListingNotFoundError") {
        throw new CliError(
          "not_found",
          `No active marketplace listing of yours with id ${shownValue(id)} in that chat or group (ghostly escrow market list)`,
        );
      }
      toEscrowCliError(error);
    }
  },
};

/**
 * The escrow an action names, in the escrow blocks the store keeps of every chat, an unstarted one too, as `escrow
 * status` reads it; the keys a method takes first, as its handler checks them.
 */
function escrowToAct(method: MoneyMethod): Lookup {
  return async (ctx, params) => {
    takesOnly(params, method);
    const id = str(params, "escrow", true);
    const linkId = optionalScopeLinkId(ctx, params);
    try {
      await node(ctx).escrowStatus({ id, linkId });
    } catch (error) {
      toEscrowCliError(error);
    }
  };
}

/** What a one-shot looks up before any chat starts (api.ts `startOnceFound`): an id that names nothing started every saved chat and group to be refused. */
export const ESCROW_LOOKUPS: Record<string, Lookup> = Object.fromEntries(
  (["escrow.fund", "escrow.release", "escrow.refund", "escrow.dispute", "escrow.arbitrate", "escrow.cancel", "escrow.sweep"] as const).map((method) => [method, escrowToAct(method)]),
);
