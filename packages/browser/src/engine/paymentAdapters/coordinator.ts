import { PaymentPreflightError, assertTokenUnits, assertWholeSats, engineError, engineText, validatePaymentTarget, type PaymentAdapter, type PaymentReview, type PaymentTarget } from "@ghostly/core";

export interface SavedIntent { review: PaymentReview; prepared: unknown }
export interface IntentRepository {
  get(id: string): Promise<SavedIntent | undefined>;
  put(intent: SavedIntent): Promise<void>;
  list(): Promise<SavedIntent[]>;
  /** Every review alone, without what was prepared for it: a sealed `prepared` is not opened. */
  reviews(): Promise<PaymentReview[]>;
  claim(id: string): Promise<SavedIntent>;
  cancel(id: string): Promise<SavedIntent>;
}
/** A saved intent as text, to tell whether a reconcile changed it: amounts in bigints and bytes count too. */
function snapshot(saved: SavedIntent): string {
  return JSON.stringify(saved, (_key, value: unknown) =>
    typeof value === "bigint" ? `${value}n`
      : ArrayBuffer.isView(value) ? Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
      : value instanceof ArrayBuffer ? Array.from(new Uint8Array(value))
      : value);
}
/** Persist-before-spend; a submitted/unknown operation can only be reconciled, never re-executed. */
export class PaymentCoordinator {
  private active = new Map<string, Promise<PaymentReview>>();
  /**
   * The reviews still pending (an Approve may send them), by id: what `dropStale` looks at, so that its minute's sweep
   * does not read every review ever made. `null` until the store was read once. An id leaves when the sweep finds its
   * review no longer pending, or gone.
   */
  private pending: Set<string> | null = null;
  /** Reviews read from the store past the coordinator (`refreshWallet`'s list): the pending ones are swept too. */
  notePending(reviews: readonly PaymentReview[]): void {
    const pending = this.pending ??= new Set();
    for (const review of reviews) if (review.state === "pending") pending.add(review.id);
  }
  constructor(private repository: IntentRepository, private adapters: PaymentAdapter[], private changed: (review: PaymentReview) => void = () => {}) {}
  async prepare(target: PaymentTarget, amount: number, feeCap: number, context: { payee: string; linkId?: string; requestId?: string; memo?: string }): Promise<PaymentReview> {
    const validated = validatePaymentTarget(target);
    if(validated.method === "usdt")assertTokenUnits(amount);else assertWholeSats(amount);
    if (!Number.isSafeInteger(feeCap) || feeCap < 0) throw engineError("invalidMaxFee");
    if (context.requestId) {
      const existing = (await this.repository.reviews()).find((r) => r.requestId === context.requestId && r.linkId === context.linkId && !["failed", "cancelled"].includes(r.state));
      if (existing) throw engineError("requestHasPayment");
    }
    const adapter = this.adapter(validated.method);
    const {fee,prepared,evm} = await adapter.prepare(validated,amount,feeCap);
    if (!Number.isSafeInteger(fee) || fee < 0 || fee > feeCap) throw engineError("feeAboveLimit");
    const review: PaymentReview = {...validated,...context,id:crypto.randomUUID(),amount,fee,feeCap,...(evm ? {evm} : {}),createdAt:Date.now(),state:"pending"};
    await this.repository.put({review,prepared}); this.pending?.add(review.id); this.changed(review); return review;
  }
  approve(id: string): Promise<PaymentReview> { return this.once(id,async () => {
    const saved = await this.require(id);
    if (saved.review.state !== "pending") throw engineError("cannotSubmitAgain");
    validatePaymentTarget(saved.review);
    // Atomic claim prevents two tabs/coordinators from spending the same intent.
    const claimed = await this.repository.claim(id);
    saved.review = claimed.review; this.changed(saved.review);
    try {
      const result = await this.adapter(saved.review.method).execute(saved.review,saved.prepared,() => this.repository.put(saved));
      saved.review = {...saved.review,...result,state:result.failed ? "failed" : result.settled ? "settled" : "submitted"};
    } catch (error) {
      // An exception is not proof of a failed spend, even when it looks like a transport error.
      saved.review = {...saved.review,state:error instanceof PaymentPreflightError ? "failed" : "unknown",error:error instanceof PaymentPreflightError ? error.message : engineText("outcomeUnknown")};
    }
    await this.repository.put(saved); this.changed(saved.review); return saved.review;
  }); }
  /**
   * A reconcile asked for while another call on the same payment is under way (the approval, or a status check) may
   * bring news it started too early to see: the contact saying they took the ecash just after the mint was asked. It
   * runs once more after that call, shared by every caller meanwhile, instead of taking that call's older answer: the
   * payer's card waited for the next poll, up to 10 s after the contact had it.
   */
  reconcile(id: string): Promise<PaymentReview> {
    const running=this.active.get(id);
    if(!running)return this.reconcileNow(id);
    let next=this.again.get(id);
    if(!next){next=running.catch(()=>{}).then(()=>{this.again.delete(id);return this.reconcile(id);});this.again.set(id,next);}
    return next;
  }
  /** The reconcile after the one under way, by payment (`reconcile`). */
  private again = new Map<string, Promise<PaymentReview>>();
  private reconcileNow(id: string): Promise<PaymentReview> { return this.once(id,async () => {
    const saved = await this.require(id);
    if (!["submitted","unknown"].includes(saved.review.state)) return saved.review;
    // Parked by a copy started from older state: its signed bytes are never sent again, and nothing is asked here.
    if (saved.review.parked) return saved.review;
    const before = snapshot(saved);
    try {
      const result = await this.adapter(saved.review.method).reconcile(saved.review,saved.prepared,()=>this.repository.put(saved));
      saved.review = {...saved.review,...result,state:result.failed ? "failed" : result.settled ? "settled" : result.pending ? "submitted" : "unknown",error:result.failed ? result.error : result.settled ? undefined : engineText("notYetConfirmed")};
    } catch { saved.review = {...saved.review,state:"unknown",error:engineText("couldNotVerify")}; }
    // Ended meanwhile by a write outside this lock (Take it back, a contact's refusal): that stands, and this round's
    // older copy does not overwrite it.
    const latest = await this.repository.get(id);
    if (latest && !["submitted","unknown"].includes(latest.review.state)) return latest.review;
    // Still on its way, nothing new learned (same state, error and fields, and nothing the adapter keeps): no write, and
    // no wallet rebuild for it.
    if (snapshot(saved) === before) return saved.review;
    await this.repository.put(saved); this.changed(saved.review); return saved.review;
  }); }
  cancel(id: string): Promise<PaymentReview> { return this.once(id,async () => {
    const saved = await this.repository.cancel(id);
    // Only now, once no approval can claim it: what prepare reserved goes back. Best effort, nothing was spent.
    await this.adapters.find(a=>a.method===saved.review.method)?.release?.(saved.review,saved.prepared).catch(()=>{});
    this.changed(saved.review); return saved.review;
  }); }
  /**
   * Cancels the reviews no Approve can send any more, as Cancel does (what prepare reserved goes back, and each stays
   * in the store as cancelled): one past its expiry (approve refuses it), and one whose request was paid some other
   * way or closed (`unpayable`). Only pending reviews: a submitted or unknown one may hold or move money, and is only
   * ever reconciled. Returns what it cancelled.
   */
  async dropStale(now: number = Date.now(), unpayable: (review: PaymentReview) => boolean = () => false): Promise<PaymentReview[]> {
    const dropped: PaymentReview[] = [];
    // The whole store once, when nothing has read it yet; after that, the pending reviews alone.
    if (!this.pending) this.notePending(await this.repository.reviews());
    const pending = this.pending!;
    for (const id of [...pending]) {
      const review = (await this.repository.get(id))?.review;
      if (!review || review.state !== "pending") { pending.delete(id); continue; }
      if (review.expiresAt > now && !unpayable(review)) continue;
      // Approved meanwhile, or cancelled elsewhere: the store refuses (or the approval under way answers), and that
      // one is left as it is.
      try { const cancelled = await this.cancel(review.id); if (cancelled.state === "cancelled") dropped.push(cancelled); } catch { /* not pending any more */ }
      pending.delete(id);
    }
    return dropped;
  }
  /** Calls to a payment's adapter that have not returned (an approval or a reconcile), across every payment. */
  get running(): number { return this.active.size; }
  private adapter(method: string) { const adapter=this.adapters.find(a=>a.method===method); if(!adapter)throw engineError("methodUnavailable"); return adapter; }
  private async require(id: string) { const saved=await this.repository.get(id); if(!saved)throw engineError("unknownPaymentIntent"); return saved; }
  private once(id:string,work:()=>Promise<PaymentReview>) { const existing=this.active.get(id);if(existing)return existing;const promise=work().finally(()=>this.active.delete(id));this.active.set(id,promise);return promise; }
}
