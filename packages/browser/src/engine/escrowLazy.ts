import type { PlsMarketListingFrame, PlsMarketListingType } from "@ghostly/core";
import { STORES, store, wrap } from "../shared/idb";
import { carriesEscrowBlock } from "../shared/plsEscrowFilter";
import type { StoredMessage } from "../shared/types";
import type {
  EscrowActionResult,
  EscrowArbitrateRequest,
  EscrowCommandResult,
  EscrowDisputeRequest,
  EscrowFundRequest,
  EscrowJoinRequest,
  EscrowMarketPostRequest,
  EscrowMarketPostResult,
  EscrowOps,
  EscrowProposeRequest,
  EscrowSettleRequest,
  EscrowSummaryView,
  EscrowSweepRequest,
  EscrowView,
} from "./escrowOps";
import type { GhostlyNode } from "./node";

/** The settings rows the escrow engine keeps its contracts and its owner approvals in. */
export const ESCROW_RECORDS_KEY = "escrowRecords";
export const ESCROW_APPROVALS_KEY = "escrowApprovals";
/**
 * Set while an escrow message was stored and the engine's code did not load for it: the next start loads the engine and
 * replays the escrow history, even after a reload. Cleared once that replay ran.
 */
export const ESCROW_REPLAY_OWED_KEY = "escrowReplayOwed";

type EscrowOpsModule = typeof import("./escrowOps");

/** Where the escrow engine's module comes from (a chunk of its own on the web). Tests replace `load`. */
export const escrowOpsChunk = { load: (): Promise<EscrowOpsModule> => import("./escrowOps") };

let loading: Promise<EscrowOpsModule> | undefined;

/**
 * The PLS escrow engine with core's Taproot, PSBT and state-machine code and the Esplora watcher, loaded once on first
 * need. A load that fails (offline, a deploy replaced the chunk) is refused as unreachable and tried again on the next call.
 */
export function loadEscrowOps(): Promise<EscrowOpsModule> {
  return loading ??= escrowOpsChunk.load().catch(() => {
    loading = undefined;
    throw new Error("The escrow code could not be loaded: check the connection and try again");
  });
}

/** Whether an earlier session owes the escrow history a replay (`ESCROW_REPLAY_OWED_KEY`). */
async function hasStoredReplayOwed(): Promise<boolean> {
  try {
    return await wrap<unknown>((await store(STORES.settings, "readonly")).get(ESCROW_REPLAY_OWED_KEY)) === true;
  } catch {
    return false;
  }
}

/** Stores or clears the replay debt; a write that fails leaves the debt in memory for this session only. */
async function storeReplayOwed(owed: boolean): Promise<void> {
  try {
    const settings = await store(STORES.settings, "readwrite");
    if (owed) await wrap(settings.put(true, ESCROW_REPLAY_OWED_KEY));
    else await wrap(settings.delete(ESCROW_REPLAY_OWED_KEY));
  } catch {
    // Kept in memory: replayed if the engine loads before a reload.
  }
}

/** Whether this profile keeps an escrow contract, or an owner approval still waiting for its answer. */
async function hasStoredEscrows(): Promise<boolean> {
  try {
    const records = await wrap<unknown>((await store(STORES.settings, "readonly")).get(ESCROW_RECORDS_KEY));
    if (Array.isArray(records) && records.length > 0) return true;
    const approvals = await wrap<unknown>((await store(STORES.settings, "readonly")).get(ESCROW_APPROVALS_KEY));
    return Array.isArray(approvals) && approvals.some((a) => (a as { status?: unknown } | null)?.status === "pending");
  } catch {
    return false;
  }
}

/**
 * The node's escrows, as the rest of the engine uses them: the engine (`EscrowOps`) loads when a contract or a pending
 * approval is stored at start, when a message carries an escrow block (`carriesEscrowBlock`: a frame, a card, a market
 * listing) or when an escrow command comes, not with the app. Until then there is nothing it could answer: only it
 * makes contracts, so none is known, no message was accepted as escrow protocol and no card names one of ours.
 */
export class LazyEscrowOps {
  private ops: EscrowOps | undefined;
  private making: Promise<EscrowOps> | undefined;
  /** Between the node's start and its stop: an engine made meanwhile starts (reads what is stored) before it answers. */
  private running = false;
  /** Bumped by every start and stop: a start's storage count answering after a later stop or start loads nothing. */
  private turn = 0;
  /**
   * The engine's code did not load for a stored contract at start or for an escrow message: the next wake tries again, and
   * the engine, once made, reads the escrow history again so a frame stored meanwhile is applied. Kept in storage too
   * (`ESCROW_REPLAY_OWED_KEY`), so the next start loads the engine and replays even after a reload.
   */
  private owed = false;

  constructor(private readonly node: GhostlyNode) {}

  private load(): Promise<EscrowOps> {
    return this.making ??= loadEscrowOps().then(async (module) => {
      const made = new module.EscrowOps(this.node);
      if (this.running) await this.startEngine(made).catch(() => {});
      this.ops = made;
      return made;
    }, (error: unknown) => {
      this.making = undefined;
      throw error;
    });
  }

  /** The engine, made on first need (an escrow command). */
  async engine(): Promise<EscrowOps> {
    return this.ops ?? this.load();
  }

  /** The engine's code did not load: the debt is kept in memory and in storage, so a reload before the next load keeps it. */
  private async markOwed(): Promise<void> {
    this.owed = true;
    await storeReplayOwed(true);
  }

  /** Starts a made engine, then replays the escrow history once when a message was owed to it (in this session or an earlier one). */
  private async startEngine(made: EscrowOps): Promise<void> {
    await made.start();
    if (!this.owed) return;
    this.owed = false;
    await made.replayHistory();
    await storeReplayOwed(false);
  }

  async start(): Promise<void> {
    this.running = true;
    const turn = ++this.turn;
    if (await hasStoredReplayOwed()) this.owed = true;
    if (turn !== this.turn) return;
    if (this.ops) return this.startEngine(this.ops);
    if ((!this.owed && !(await hasStoredEscrows())) || turn !== this.turn) return;
    await this.load().catch(async (error: unknown) => {
      await this.markOwed();
      throw error;
    });
  }

  stop(): void {
    this.running = false;
    this.turn++;
    if (this.ops) this.ops.stop();
    else void this.making?.then((made) => made.stop(), () => {});
  }

  /** The app came back: the engine polls what failed; a stored contract whose code did not load at start loads now. */
  wake(): void {
    if (this.ops) return this.ops.wake();
    if (!this.running || !this.owed) return;
    void this.load().then(() => this.node.emitState(), () => {});
  }

  summaries(): EscrowSummaryView[] {
    return this.ops?.summaries() ?? [];
  }

  isAcceptedProtocolMessage(linkId: string, messageId: string): boolean {
    return this.ops?.isAcceptedProtocolMessage(linkId, messageId) ?? false;
  }

  /** A group's roster changed: only a loaded engine holds proposals of mine to say again (a stored one loads it at start). */
  groupMembersChanged(groupId: string): void {
    void this.ops?.groupMembersChanged(groupId).catch(() => {});
  }

  /** The engine for a message, or none when its code does not load: the message is then owed to the engine's next load. */
  private async engineForMessage(): Promise<EscrowOps | undefined> {
    try {
      return await this.engine();
    } catch {
      await this.markOwed();
      return undefined;
    }
  }

  /**
   * A message about to be stored that is pure escrow protocol: the engine reads it (loading for it) and stamps it. When the
   * engine's code does not load, the row is stored unstamped and the engine applies and stamps it from history once loaded.
   */
  async ingestIncomingProtocolBeforeStore(message: StoredMessage): Promise<boolean | undefined> {
    return (await this.engineForMessage())?.ingestIncomingProtocolBeforeStore(message);
  }

  /** A stored message: only one with an escrow block (or, once loaded, an approval's reply) has anything for the engine. */
  async onStoredMessage(message: StoredMessage): Promise<void> {
    if (!this.ops && !this.making && !carriesEscrowBlock(message)) return;
    return (await this.engineForMessage())?.onStoredMessage(message);
  }

  /** A peer's escrow card: it can only name a contract the engine made, so with none loaded there is none to check. */
  async onPeerCardObserved(message: StoredMessage, rawCard: unknown): Promise<void> {
    const ops = this.ops ?? await this.making;
    return ops?.onPeerCardObserved(message, rawCard);
  }

  async onPeerTextCardEdited(message: StoredMessage): Promise<void> {
    const ops = this.ops ?? await this.making;
    return ops?.onPeerTextCardEdited(message);
  }

  async escrowPropose(params: EscrowProposeRequest): Promise<EscrowCommandResult> { return (await this.engine()).escrowPropose(params); }
  async escrowJoin(params: EscrowJoinRequest): Promise<EscrowCommandResult> { return (await this.engine()).escrowJoin(params); }
  async escrowStatus(params: { id: string; linkId?: string; refresh?: boolean; esploraUrl?: string }): Promise<EscrowView> { return (await this.engine()).escrowStatus(params); }
  async escrowList(params?: { linkId?: string; state?: string }): Promise<EscrowView[]> { return (await this.engine()).escrowList(params); }
  async escrowFund(params: EscrowFundRequest): Promise<EscrowActionResult> { return (await this.engine()).escrowFund(params); }
  async escrowRelease(params: EscrowSettleRequest): Promise<EscrowActionResult> { return (await this.engine()).escrowRelease(params); }
  async escrowRefund(params: EscrowSettleRequest): Promise<EscrowActionResult> { return (await this.engine()).escrowRefund(params); }
  async escrowDispute(params: EscrowDisputeRequest): Promise<EscrowCommandResult> { return (await this.engine()).escrowDispute(params); }
  async escrowArbitrate(params: EscrowArbitrateRequest): Promise<EscrowActionResult> { return (await this.engine()).escrowArbitrate(params); }
  async escrowCancel(params: { id: string; linkId?: string; reason?: string }): Promise<EscrowCommandResult> { return (await this.engine()).escrowCancel(params); }
  async escrowSweepPayout(params: EscrowSweepRequest): Promise<EscrowActionResult> { return (await this.engine()).escrowSweepPayout(params); }
  async escrowMarketPost(params: EscrowMarketPostRequest): Promise<EscrowMarketPostResult> { return (await this.engine()).escrowMarketPost(params); }
  async escrowMarketList(params?: { linkId?: string; listingType?: PlsMarketListingType; search?: string }): Promise<PlsMarketListingFrame[]> { return (await this.engine()).escrowMarketList(params); }
  async escrowMarketClose(params: { linkId: string; id: string }): Promise<EscrowMarketPostResult> { return (await this.engine()).escrowMarketClose(params); }
  async escrowCheckOwnerChat(rawOwner: string): Promise<void> { (await this.engine()).checkOwnerChat(rawOwner); }
}
