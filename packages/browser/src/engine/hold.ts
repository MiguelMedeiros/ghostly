import type { RatchetBox } from "@ghostly/core";
import { budgetRetryMs, decodeControl, fromBase64Url, isDiscoveryBudgetError, parseImageMeta, publishedNowhere, parseVideoMeta, parseVoiceMeta, HOLD_DATED_BACK_MS, HOLD_HEADER_ROOM, HOLD_LIMITS, HoldKeys, HoldRefusedError, isHoldUrl, ratchetSessionOf, newHoldMailbox, pairedReplyAuthor, readForwarded, readManifest, readReply, sanitizeFileName, sanitizeMime, utf8Decode, utf8Encode, type HoldPointer, type PaymentMethodName, type PaymentRequest, type PkarrTransport, type ImageMeta, type VideoMeta, type VoiceMeta, type WireReply } from "@ghostly/core";
import { heldName, manifestName, type HoldStore } from "../backup/storage";
import type { HeldEntry, HoldState, LinkHoldView, StoredLink } from "../shared/types";

/** What a picked-up item's manifest line says about it: its sequence in the contact's mailbox, the sealed size, its expiry. */
export interface HeldFacts { seq: number; bytes: number; expires: number }
export const emptyHoldState = (): HoldState => ({ enabled: false, outSeq: 0, inSeq: 0, peerAck: 0, pointerRev: 0, peerPointerRev: 0, outbox: [], refused: 0 });

/** What the engine gives store-and-forward: storage, discovery, the chats and where received items go. */
export interface HoldHost {
  transport: PkarrTransport;
  /** This device's storage for held items and its space, when set up. */
  storage(): { store: HoldStore; space: string } | null;
  link(linkId: string): { stored: StoredLink; open: boolean } | undefined;
  linkIds(): string[];
  saveHold(linkId: string, hold: HoldState): Promise<void>;
  /** A held item's chat message changed state. */
  delivery(linkId: string, messageId: string, state: "held" | "delivered" | "failed", error?: string): Promise<void>;
  /** What to seal, by kind. Null when it is gone (deleted). */
  text(linkId: string, messageId: string): Promise<string | null>;
  file(fileId: string): Promise<{ bytes: Uint8Array; name: string; size: number; mime: string; voice?: VoiceMeta; video?: VideoMeta; image?: ImageMeta } | null>;
  paymentRequest(paymentId: string): PaymentRequest | null;
  /** The reply a held text carries on the wire (WISP 400 § Replies), if it is one. */
  reply?(linkId: string, messageId: string): Promise<WireReply | undefined>;
  /** How many times a held text or file was forwarded (WISP 400 § Forwards), if it was. */
  forwarded?(linkId: string, messageId: string): Promise<number | undefined>;
  receiveText(linkId: string, message: { id: string; text: string; timestamp: number; reply?: WireReply; forwarded?: number }, held?: HeldFacts): Promise<void>;
  /** Returns why it was not kept (room, a reused id), or null when it was. */
  receiveFile(linkId: string, file: { wireId: string; name: string; size: number; mime: string; timestamp: number; voice?: VoiceMeta; video?: VideoMeta; image?: ImageMeta; reply?: WireReply; forwarded?: number }, bytes: Uint8Array, digest: string, held?: HeldFacts): Promise<string | null>;
  receivePaymentRequest(linkId: string, request: PaymentRequest): Promise<void>;
  /** Whether an item with this wire id is stored here already (a text or a file; WISP 4xx § Held items). */
  taken?(linkId: string, id: string): Promise<boolean>;
  /** What the chats show changed: `linkId`'s hold alone, or (none named) the storage every chat's hold reads. */
  changed(linkId?: string): void;
  fetch?: typeof fetch;
  /** Plain HTTP to this machine is a storage address too: the e2e suite's local server. Off in every shipped app. */
  loopbackStorage?: () => boolean;
  /**
   * "Hide my IP from contacts": null when it is off. On, the only storage places a pickup may reach (this person's own
   * bucket, `holdStoragePlace`); any other address, which the contact chose, is not read, and what it holds waits there.
   * Not a host: under path-style addresses a contact's bucket at the same provider has this person's host.
   */
  hiddenIpPlaces?: () => string[] | null;
  now?: () => number;
  /** How long an item is held, when a test shortens it; never longer than the profile's seven days. */
  ttlMs?: () => number | undefined;
  /**
   * The chat's ratchet (WISP 4xx), shared with its DHT floor, and whether the contact's record lists `ratchet/1`. Absent:
   * every item is sealed as before.
   */
  ratchet?(linkId: string): { box: RatchetBox; peerSupports(): boolean } | undefined;
}

/** How often the engine looks at its held items: expiry, renewals, the contact's pointer. */
const TICK_MS = 30_000;
/** The contact's pointer is read this often while something is outstanding either way, else rarely. */
const POLL_BUSY_MS = 30_000;
const POLL_IDLE_MS = 5 * 60_000;
/** No two reads of the contact's pointer come closer than this, whatever asked for them. */
const POLL_GAP_MS = 5_000;
/** The manifest and its addresses are signed again before they get this old (they live seven days). */
const RENEW_AFTER_MS = 4 * 24 * 3600_000;
/** My pointer is published again this often while something is held, in case a relay forgot it. */
const REPUBLISH_MS = 60 * 60_000;
/**
 * A held item's address has this long to answer and be read whole, plus the time its declared size takes at the
 * slowest pace worth waiting for (64 KiB a second): about 21 s for a manifest, two and a half minutes for the largest
 * item. Past it the read is given up as any failed one is, and the next poll starts there again.
 */
export const HOLD_FETCH_MS = 20_000;
const HOLD_FETCH_BYTES_PER_S = 64 * 1024;
export const holdFetchTimeoutMs = (max: number): number => HOLD_FETCH_MS + Math.ceil(max / HOLD_FETCH_BYTES_PER_S) * 1000;
/** Why a pickup waits: its storage would see this device's address, which the person hides from contacts. */
const HOLD_HIDDEN_IP = "Hide my IP from contacts is on: what your contact held for you waits on their storage until you turn it off.";
/** Thrown where an address is about to be read, so a pickup stops there and starts again once it may. */
class HiddenIpError extends Error { constructor() { super(HOLD_HIDDEN_IP); } }

/**
 * Where a person's own S3 storage is, as `S3Store` addresses it (path-style): its endpoint's origin and path, then its
 * bucket, ending in "/" so a bucket whose name starts with this one's ("bob", "bobby") is not under it.
 */
export function holdStoragePlace(s3: { endpoint: string; bucket: string }): string {
  const url = new URL(`${s3.endpoint.trim().replace(/\/+$/, "")}/${s3.bucket.trim()}/`);
  return `${url.origin}${url.pathname}`;
}

/** Whether an address is under a place: the same origin, and its (normalised) path inside the place's. */
function underPlace(url: string, place: string): boolean {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`.startsWith(place);
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Store-and-forward for away contacts (WISP 404, `hold/1`), on both ends of every chat that turned it
 * on: what this device sends while the contact is away is sealed and put in this device's own storage,
 * named in a manifest, and pointed at from a small record on the DHT; what the contact held for this
 * device is picked up from its pointer, checked and stored in order, and acknowledged on this device's
 * own pointer. Sequences, the outbox and the switch live on the chat's row; nothing is kept in memory
 * that a restart could not rebuild.
 */
export class HoldEngine {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly keyCache = new Map<string, { peer: string; seed: string; keys: HoldKeys }>();
  private readonly lastPoll = new Map<string, number>();
  private readonly lastPublish = new Map<string, number>();
  private readonly expecting = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  /** Chats whose pointer the relays' request budget held back: it goes out as soon as the budget frees a request. */
  private readonly pointerDue = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** A read the contact's word asked for, one waiting per chat, and when the last such read went out. */
  private readonly peerPolls = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastPeerPoll = new Map<string, number>();
  /**
   * Per chat, the contact's item this device waits on (`seq`) because it came in a ratchet session this device never had,
   * and the manifest that listed it (its `seq`): it is fetched again only once the contact rewrites its manifest.
   */
  private readonly waiting = new Map<string, { seq: number; manifest: number }>();

  constructor(private readonly host: HoldHost) {}

  private now(): number { return this.host.now?.() ?? Date.now(); }
  /**
   * A time a chat's pace counts from (a read of the contact's pointer, a read the contact asked for, this side's pointer,
   * the manifest's signing), or undefined. One later than `now` was noted before the device clock went back: it counts as
   * long ago, or the reads, repeats and renewals it paces would stop for as long as the clock went back. The next one
   * goes now and sets the pace.
   */
  private since(at: number | undefined, now: number): number | undefined {
    return at !== undefined && at <= now ? at : undefined;
  }
  private ttl(): number { const custom = this.host.ttlMs?.(); return custom && custom > 0 ? Math.min(custom, HOLD_LIMITS.ttlMs) : HOLD_LIMITS.ttlMs; }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick(true);
  }
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.timer = this.retryTimer = null;
    for (const timer of this.peerPolls.values()) clearTimeout(timer);
    this.peerPolls.clear();
    await Promise.allSettled([...this.chains.values()]);
  }

  private serialize(linkId: string, run: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(linkId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.chains.set(linkId, next.catch(() => {}));
    return next;
  }

  state(linkId: string): HoldState { return this.host.link(linkId)?.stored.hold ?? emptyHoldState(); }
  private async save(linkId: string, hold: HoldState): Promise<HoldState> {
    await this.host.saveHold(linkId, hold);
    return hold;
  }

  /** The keys for this chat, once the contact is pinned: cached per participation pair. */
  keysFor(linkId: string): HoldKeys | null {
    const live = this.host.link(linkId);
    const stored = live?.stored;
    if (!stored?.profile || !stored.participationSeed || !stored.pairedPeerKey) return null;
    const cached = this.keyCache.get(linkId);
    if (cached && cached.peer === stored.pairedPeerKey && cached.seed === stored.participationSeed) return cached.keys;
    try {
      const keys = new HoldKeys(stored, stored.participationSeed, stored.pairedPeerKey);
      this.keyCache.set(linkId, { peer: stored.pairedPeerKey, seed: stored.participationSeed, keys });
      return keys;
    } catch { return null; }
  }

  /** Items can be held for this contact now: both switched it on, storage is set up and the contact is pinned. */
  canHold(linkId: string): boolean {
    const hold = this.state(linkId);
    // Forward secrecy was on and the contact's app no longer says it has it (WISP 4xx § Downgrade): nothing is held, since
    // it could not open a ratcheted item and nothing goes plain; it waits for the live session.
    const ratchet = this.host.ratchet?.(linkId);
    if (ratchet && ratchet.box.heardAny && !ratchet.peerSupports()) return false;
    return hold.enabled && !!hold.peerAllows && !!this.host.storage() && !!this.keysFor(linkId);
  }
  /** Ways of paying a request held for this contact may name: what its app allowed at the last session. */
  heldPaymentMethods(linkId: string): PaymentMethodName[] | null {
    if (!this.canHold(linkId)) return null;
    return (this.state(linkId).peerPaymentMethods ?? []).filter((m) => m === "cashu" || m === "lightning");
  }

  view(linkId: string): LinkHoldView | undefined {
    const live = this.host.link(linkId);
    if (!live?.stored.profile) return undefined;
    const hold = this.state(linkId);
    const outstanding = hold.outbox.filter((e) => e.state !== "failed");
    return {
      enabled: hold.enabled, peerAllows: hold.peerAllows, storage: !!this.host.storage(), canHold: this.canHold(linkId),
      outstanding: outstanding.length, bytes: outstanding.reduce((sum, e) => sum + e.bytes, 0),
      maxBytes: HOLD_LIMITS.maxMailboxBytes, maxItems: HOLD_LIMITS.maxMailboxBundles, ttlMs: HOLD_LIMITS.ttlMs,
      refused: hold.refused, error: this.errors.get(linkId),
    };
  }

  async setEnabled(linkId: string, enabled: boolean): Promise<void> {
    await this.serialize(linkId, async () => {
      await this.save(linkId, { ...this.state(linkId), enabled });
    });
    this.host.changed(linkId);
    if (enabled) this.wake(linkId);
  }

  /** What the contact's app said on a session: whether it accepts held items, and how many it holds for this side. */
  async peerSaid(linkId: string, said: { peerAllows: boolean; peerTop?: number }): Promise<void> {
    await this.serialize(linkId, async () => {
      const hold = this.state(linkId);
      if (hold.peerAllows !== said.peerAllows) await this.save(linkId, { ...hold, peerAllows: said.peerAllows });
      if (said.peerTop !== undefined && said.peerTop > hold.inSeq) this.expecting.set(linkId, said.peerTop);
    });
    this.host.changed(linkId);
    if (this.expecting.has(linkId)) this.peerPoll(linkId);
  }

  /**
   * The contact says it holds items for this side: its pointer is read soon, but at the pace the chat's own reads keep.
   * Only this person's action (`wake`) skips the gap; the contact's word, however often it comes, makes one read wait
   * per chat, never within `POLL_GAP_MS` of the last read nor within `POLL_BUSY_MS` of the last read it asked for.
   */
  private peerPoll(linkId: string): void {
    if (!this.running || this.peerPolls.has(linkId)) return;
    const now = this.now();
    const at = Math.max((this.since(this.lastPoll.get(linkId), now) ?? 0) + POLL_GAP_MS, (this.since(this.lastPeerPoll.get(linkId), now) ?? -Infinity) + POLL_BUSY_MS);
    this.peerPolls.set(linkId, setTimeout(() => {
      this.peerPolls.delete(linkId);
      const hold = this.state(linkId);
      if (!this.running || !this.expecting.has(linkId) || !hold.enabled || !hold.peerAllows || !this.keysFor(linkId)) return;
      const now = this.now();
      // A read this person asked for went out meanwhile: this one waits its gap again.
      if ((this.since(this.lastPoll.get(linkId), now) ?? 0) + POLL_GAP_MS > now) return this.peerPoll(linkId);
      this.lastPeerPoll.set(linkId, now);
      void this.serialize(linkId, () => this.poll(linkId)).catch(() => {});
    }, Math.max(0, at - now)));
  }
  /** Ways of paying the contact allowed at the last session, whatever the hold settings; undefined before any. */
  lastPeerMethods(linkId: string): PaymentMethodName[] | undefined { return this.state(linkId).peerPaymentMethods; }
  async rememberPeerMethods(linkId: string, methods: PaymentMethodName[]): Promise<void> {
    await this.serialize(linkId, async () => {
      const hold = this.state(linkId);
      if (JSON.stringify(hold.peerPaymentMethods ?? []) !== JSON.stringify(methods)) await this.save(linkId, { ...hold, peerPaymentMethods: methods });
    });
  }

  /** Storage was set up, changed or removed. */
  storageChanged(): void { this.host.changed(); void this.tick(true); }

  /** Someone is looking at this chat, or the app is back: read the contact's pointer now. */
  wake(linkId?: string): void {
    for (const id of linkId ? [linkId] : this.host.linkIds()) this.lastPoll.delete(id);
    void this.tick(true);
  }

  /**
   * Holds one item for the contact: a sequence and an object name are chosen and saved first, so a
   * retry after a crash uploads the same item under the same name, then the bundle is sealed, uploaded,
   * listed in the manifest and pointed at. The chat message goes `held` only once all of that is done.
   */
  hold(linkId: string, item: { kind: HeldEntry["kind"]; id: string; messageId: string; ref?: string; bytes: number; timestamp: number }): Promise<void> {
    return this.serialize(linkId, async () => {
      const storage = this.host.storage();
      const fail = async (error: string) => { await this.host.delivery(linkId, item.messageId, "failed", error); throw new Error(error); };
      if (!storage || !this.canHold(linkId)) return fail("Held messages need S3 storage (Profile → Backups) and a contact that allows them.");
      const hold = this.state(linkId);
      const outstanding = hold.outbox.filter((e) => e.state !== "failed");
      if (outstanding.length >= HOLD_LIMITS.maxMailboxBundles) return fail(`At most ${HOLD_LIMITS.maxMailboxBundles} items can wait for this contact. Wait until some are picked up.`);
      if (item.bytes > HOLD_LIMITS.maxBundleBytes - HOLD_HEADER_ROOM) return fail(`An item held for an away contact is at most ${Math.round(HOLD_LIMITS.maxBundleBytes / 1024 / 1024)} MB.`);
      if (outstanding.reduce((sum, e) => sum + e.bytes, 0) + item.bytes > HOLD_LIMITS.maxMailboxBytes) return fail(`Items waiting for this contact would exceed ${Math.round(HOLD_LIMITS.maxMailboxBytes / 1024 / 1024)} MB. Wait until some are picked up.`);
      const mailbox = hold.mailbox ?? newHoldMailbox();
      const seq = hold.outSeq + 1;
      const now = this.now();
      const entry: HeldEntry = { seq, id: item.id, messageId: item.messageId, kind: item.kind, ref: item.ref, name: heldName(storage.space, mailbox, seq), bytes: item.bytes, ts: item.timestamp, expires: now + Math.min(this.ttl(), HOLD_LIMITS.ttlMs - HOLD_DATED_BACK_MS), state: "queued" };
      await this.save(linkId, { ...hold, mailbox, outSeq: seq, outbox: [...hold.outbox, entry] });
      // What waits in a session the ratchet left goes again first: the manifest never lists a new item behind one the
      // contact's new device cannot open yet.
      await this.resealStale(linkId);
      await this.upload(linkId, entry);
    });
  }

  /**
   * A failed item again, under its sequence and name while it is the last one held, or while a pointer that may have
   * landed listed it (the contact may have it under that sequence, and an app up to this one refuses a file it has);
   * otherwise, behind a later one, under the next sequence, since the contact reads only past what it picked up and that
   * later one may be picked up already. An item that was dropped (expired) is held anew by the caller.
   */
  retry(linkId: string, messageId: string): Promise<boolean> {
    let found = false;
    return this.serialize(linkId, async () => {
      let entry = this.state(linkId).outbox.find((e) => e.messageId === messageId);
      if (!entry) return;
      found = true;
      if (entry.state === "held") { await this.host.delivery(linkId, messageId, "held"); return; }
      const hold = this.state(linkId), storage = this.host.storage();
      if (entry.seq < hold.outSeq && !entry.listed && storage && hold.mailbox) {
        const old = entry, seq = hold.outSeq + 1;
        entry = { ...old, seq, name: heldName(storage.space, hold.mailbox, seq) };
        await this.save(linkId, { ...hold, outSeq: seq, outbox: [...hold.outbox.filter((e) => e !== old), entry] });
        await storage.store.remove(old.name).catch(() => {});
      }
      await this.resealStale(linkId);
      await this.upload(linkId, entry);
    }).then(() => found);
  }

  /** Seals and uploads one queued or failed entry, then the manifest and the pointer. */
  private async upload(linkId: string, entry: HeldEntry): Promise<void> {
    await this.store(linkId, entry);
    try { await this.publishPointer(linkId, true); }
    catch (error) {
      // Listed by a pointer that may have landed, or by the manifest rewritten before the publish failed, which a pointer
      // already out (presigned for 7 days) still leads the contact to while its top is past what the contact picked up:
      // another item not picked up yet, or one that expired here while the republish after it failed too.
      const hold = this.state(linkId);
      const unseen = publishedNowhere(error) && hold.peerAck >= entry.seq - 1 && !hold.outbox.some((e) => e.seq !== entry.seq && (e.state === "held" || e.listed));
      return this.failEntry(linkId, entry, `Stored, but could not tell the contact where: ${error instanceof Error ? error.message : String(error)}`, unseen ? {} : { listed: true });
    }
    this.errors.delete(linkId);
    await this.host.delivery(linkId, entry.messageId, "held");
    this.host.changed(linkId);
  }

  private async failEntry(linkId: string, entry: HeldEntry, error: string, patch: Partial<HeldEntry> = {}): Promise<never> {
    await this.save(linkId, { ...this.state(linkId), outbox: this.state(linkId).outbox.map((e) => (e.seq === entry.seq ? { ...e, ...patch, state: "failed" as const, error } : e)) });
    this.errors.set(linkId, error);
    await this.host.delivery(linkId, entry.messageId, "failed", error);
    this.host.changed(linkId);
    throw new Error(error);
  }

  /** Seals one entry and puts it in storage under its name; the manifest and the pointer are the caller's. */
  private async store(linkId: string, entry: HeldEntry): Promise<void> {
    const storage = this.host.storage(), keys = this.keysFor(linkId), hold = this.state(linkId);
    const update = async (patch: Partial<HeldEntry>) => this.save(linkId, { ...this.state(linkId), outbox: this.state(linkId).outbox.map((e) => (e.seq === entry.seq ? { ...e, ...patch } : e)) });
    // An entry held already (sealed again for another session) was listed and pointed at: the contact may have it.
    const fail = (error: string) => this.failEntry(linkId, entry, error, entry.state === "held" ? { listed: true } : {});
    if (!storage || !keys || !hold.mailbox) return fail("Held messages need S3 storage (Profile → Backups) and a pinned contact.");
    let body: Uint8Array, meta: unknown;
    try {
      if (entry.kind === "text") {
        const text = await this.host.text(linkId, entry.messageId);
        if (text === null) return fail("The message is gone");
        body = utf8Encode(text);
        // A reply rides in the header's meta, which older apps leave alone for a text.
        const reply = await this.host.reply?.(linkId, entry.messageId);
        const forwarded = await this.host.forwarded?.(linkId, entry.messageId);
        if (reply || forwarded) meta = { ...(reply && { r: reply }), ...(forwarded && { fw: forwarded }) };
      } else if (entry.kind === "file") {
        const file = await this.host.file(entry.ref!);
        if (!file) return fail("The file is gone");
        // A file's reply rides in the same meta as a text's (older apps ignore it).
        const reply = await this.host.reply?.(linkId, entry.messageId);
        const forwarded = await this.host.forwarded?.(linkId, entry.messageId);
        body = file.bytes; meta = { name: file.name, size: file.size, mime: file.mime, ...(file.voice && { voice: file.voice }), ...(file.video && { video: file.video }), ...(file.image && { image: file.image }), ...(reply && { r: reply }), ...(forwarded && { fw: forwarded }) };
      } else {
        const request = this.host.paymentRequest(entry.ref!);
        if (!request) return fail("The payment request is gone");
        body = utf8Encode(JSON.stringify({ id: request.id, ts: request.timestamp, v: request.amount.value, u: request.amount.asset, memo: request.memo, e: request.endpoints, a: request.ask, n: request.network }));
      }
    } catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
    let bytes: Uint8Array, sid: string | undefined;
    const item = { mailbox: hold.mailbox, seq: entry.seq, id: entry.id, ts: entry.ts, kind: entry.kind, meta, expires: entry.expires };
    // Ratcheted (WISP 4xx) when the contact's record lists ratchet/1, or a ratcheted item of its opened here: sealed, its
    // state saved, then uploaded. A retry after a crash seals it again with a new key. The session it went in is kept,
    // so it is sealed again once the ratchet seals in another (`resealStale`).
    const ratchet = this.host.ratchet?.(linkId);
    try {
      bytes = ratchet && (ratchet.box.heardAny || ratchet.peerSupports())
        ? await keys.sealRatcheted(item, body, (plaintext) => ratchet.box.lock(async (tx) => {
          const sealed = await tx.seal("hold", plaintext);
          sid = ratchetSessionOf(sealed, "hold");
          return sealed;
        }))
        : keys.seal(item, body);
    }
    catch (error) { return fail(error instanceof Error ? error.message : String(error)); }
    if (bytes.length > HOLD_LIMITS.maxBundleBytes) return fail(`An item held for an away contact is at most ${Math.round(HOLD_LIMITS.maxBundleBytes / 1024 / 1024)} MB.`);
    try { await storage.store.put(entry.name, bytes); }
    catch (error) { return fail(`Could not store the item: ${error instanceof Error ? error.message : String(error)}`); }
    await update({ state: "held", error: undefined, bytes: bytes.length, sid });
  }

  /**
   * WISP 4xx § Held items, "A contact that started anew": the items still held that were sealed in a session other than
   * the one the chat's ratchet seals with now are sealed again in it, under the same sequence, id and name. The contact
   * moved to another device or restored, its floor envelope made its new session current here, and its new device never
   * had the old one: it leaves those items unopened, unacknowledged, until they come in a session it has. True when
   * something was sealed again: the manifest and the pointer are the caller's.
   */
  private async resealStale(linkId: string): Promise<boolean> {
    const current = this.host.ratchet?.(linkId)?.box.session;
    if (!current || !this.host.storage()) return false;
    const stale = this.state(linkId).outbox.filter((e) => e.state === "held" && e.sid && e.sid !== current);
    for (const entry of stale) await this.store(linkId, entry).catch(() => {});
    return stale.length > 0;
  }

  /**
   * A message deleted here: its held item goes too, so the contact never picks it up. Asks for a state once it is out
   * of the outbox: a state built before (the delete's own) still counts it in the chat's items waiting.
   */
  forget(linkId: string, messageId: string): Promise<void> {
    return this.serialize(linkId, async () => {
      const hold = this.state(linkId);
      const entry = hold.outbox.find((e) => e.messageId === messageId);
      if (!entry) return;
      await this.save(linkId, { ...hold, outbox: hold.outbox.filter((e) => e !== entry) });
      await this.host.storage()?.store.remove(entry.name).catch(() => {});
      if (entry.state === "held") await this.publishPointer(linkId, true).catch(() => {});
      this.host.changed(linkId);
    });
  }
  /**
   * "Clear all data": stops, then deletes every item held in storage for every contact, and each chat's manifest. A
   * contact that still has the pointer finds nothing behind it. Nothing is written back to the chats: they go next.
   */
  async withdrawAll(): Promise<void> {
    await this.stop();
    const storage = this.host.storage();
    if (!storage) return;
    const names = this.host.linkIds().flatMap((linkId) => {
      const hold = this.state(linkId);
      return [...hold.outbox.map((entry) => entry.name), ...(hold.mailbox ? [manifestName(storage.space, hold.mailbox)] : [])];
    });
    await Promise.allSettled(names.map((name) => storage.store.remove(name)));
  }

  forgetLink(linkId: string): void {
    this.keyCache.delete(linkId); this.lastPoll.delete(linkId); this.lastPublish.delete(linkId); this.expecting.delete(linkId); this.errors.delete(linkId); this.chains.delete(linkId);
    this.pointerDue.delete(linkId); this.waiting.delete(linkId);
    clearTimeout(this.peerPolls.get(linkId)); this.peerPolls.delete(linkId); this.lastPeerPoll.delete(linkId);
  }

  /**
   * Publishes my pointer. One the relays' request budget held back is no failure: the item is stored, the pointer is
   * due and goes out the moment the budget frees a request (the chat's signaling shares that budget, and spends it
   * fast right when the contact comes back). A pointer already due goes out with any other publication.
   */
  private async publishPointer(linkId: string, rewriteManifest: boolean): Promise<void> {
    try { await this.publish(linkId, rewriteManifest); }
    catch (error) {
      if (!isDiscoveryBudgetError(error)) throw error;
      this.pointerDue.add(linkId);
      this.retrySoon(budgetRetryMs(error, 1_000, TICK_MS));
      return;
    }
    this.pointerDue.delete(linkId);
  }

  /** Looks at the chats again in `ms` (a pointer or a read the budget held back), unless a look is already that close. */
  private retrySoon(ms: number): void {
    if (!this.running || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.tick(); }, ms);
  }

  /**
   * Writes the manifest (every held item with a fresh presigned address) and publishes my pointer: where
   * the manifest is, the highest sequence held, and the highest sequence received from the contact.
   */
  private async publish(linkId: string, rewriteManifest: boolean): Promise<void> {
    const storage = this.host.storage(), keys = this.keysFor(linkId);
    let hold = this.state(linkId);
    if (!keys) throw new Error("The contact is not pinned");
    const now = this.now();
    const held = hold.outbox.filter((e) => e.state === "held");
    let manifestUrl: string | null = null;
    // Dated back, with the lifetimes they give (`HOLD_DATED_BACK_MS`): for the apps that still refuse a date ahead of theirs.
    const dated = now - HOLD_DATED_BACK_MS, expires = dated + HOLD_LIMITS.ttlMs;
    if (held.length && storage && hold.mailbox) {
      if (rewriteManifest || !hold.manifestSignedAt) {
        const entries = [];
        for (const entry of held) entries.push([entry.seq, entry.id, entry.kind, entry.bytes, await storage.store.presign(entry.name, HOLD_LIMITS.ttlMs / 1000), entry.expires]);
        const manifest = keys.seal({ mailbox: hold.mailbox, seq: hold.pointerRev + 1, id: `manifest-${hold.pointerRev + 1}`, ts: dated, kind: "manifest", meta: { entries }, expires }, new Uint8Array());
        await storage.store.put(manifestName(storage.space, hold.mailbox), manifest);
        hold = await this.save(linkId, { ...this.state(linkId), manifestSignedAt: now });
      }
      manifestUrl = await storage.store.presign(manifestName(storage.space, hold.mailbox!), HOLD_LIMITS.ttlMs / 1000);
    } else if (hold.mailbox && storage && rewriteManifest && hold.manifestSignedAt) {
      await storage.store.remove(manifestName(storage.space, hold.mailbox)).catch(() => {});
      hold = await this.save(linkId, { ...this.state(linkId), manifestSignedAt: undefined });
    }
    const pointer: HoldPointer = { rev: hold.pointerRev + 1, issued: dated, expires, manifestUrl, top: hold.outSeq, ack: hold.inSeq, count: held.length, bytes: held.reduce((sum, e) => sum + e.bytes, 0), refused: hold.refusedSeqs ?? [] };
    const records = keys.pointerRecords(pointer, now);
    await this.save(linkId, { ...this.state(linkId), pointerRev: pointer.rev });
    await this.host.transport.publish(keys.identity, records);
    this.lastPublish.set(linkId, now);
  }

  /** Every chat with the feature on: expiry, renewals, and the contact's pointer when it is due. */
  private async tick(all = false): Promise<void> {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const linkId of this.host.linkIds()) {
      const hold = this.state(linkId);
      if (!hold.enabled || !this.keysFor(linkId)) continue;
      await this.serialize(linkId, () => this.maintain(linkId)).catch(() => {});
      const busy = hold.outbox.some((e) => e.state !== "failed") || this.expecting.has(linkId);
      const now = this.now(), last = this.since(this.lastPoll.get(linkId), now) ?? 0;
      const due = last + (busy ? POLL_BUSY_MS : POLL_IDLE_MS) <= now;
      if (hold.peerAllows && (all || due) && last + POLL_GAP_MS <= now) await this.serialize(linkId, () => this.poll(linkId)).catch(() => {});
    }
    if (this.running) this.timer = setTimeout(() => void this.tick(), TICK_MS);
  }

  /** Queued items go up, expired ones are dropped, old manifests are signed again, a held pointer is repeated. */
  private async maintain(linkId: string): Promise<void> {
    const now = this.now();
    let hold = this.state(linkId);
    const expired = hold.outbox.filter((e) => e.state !== "failed" && e.expires <= now);
    if (expired.length) {
      hold = await this.save(linkId, { ...hold, outbox: hold.outbox.filter((e) => !expired.includes(e)) });
      for (const entry of expired) {
        await this.host.storage()?.store.remove(entry.name).catch(() => {});
        await this.host.delivery(linkId, entry.messageId, "failed", "Held for its whole lifetime without being picked up. Retry to hold it again.");
      }
      this.host.changed(linkId);
    }
    for (const entry of hold.outbox.filter((e) => e.state === "queued")) await this.upload(linkId, entry).catch(() => {});
    const resealed = await this.resealStale(linkId);
    hold = this.state(linkId);
    const held = hold.outbox.some((e) => e.state === "held");
    if (this.host.storage() && (expired.length || resealed || (held && (this.since(hold.manifestSignedAt, now) ?? 0) + RENEW_AFTER_MS <= now))) await this.publishPointer(linkId, true).catch((error) => this.errors.set(linkId, String(error instanceof Error ? error.message : error)));
    else if (this.pointerDue.has(linkId) || (held && (this.since(this.lastPublish.get(linkId), now) ?? 0) + REPUBLISH_MS <= now)) await this.publishPointer(linkId, false).catch(() => {});
  }

  /**
   * Reads the contact's pointer: what it received of ours becomes `delivered` and leaves storage; what it
   * holds for us beyond what we have is fetched from its manifest, checked and stored in order, then
   * acknowledged on our pointer. An item that fails its checks is refused and skipped, never stored.
   */
  private async poll(linkId: string): Promise<void> {
    const keys = this.keysFor(linkId);
    if (!keys) return;
    const now = this.now();
    this.lastPoll.set(linkId, now);
    let packet;
    try { packet = await this.host.transport.resolve(keys.peerAddress); }
    catch (error) {
      // Held back by the relays' request budget: read again once it frees a request, and nothing is wrong meanwhile.
      if (isDiscoveryBudgetError(error)) { this.lastPoll.delete(linkId); this.retrySoon(budgetRetryMs(error, 1_000, TICK_MS)); return; }
      this.errors.set(linkId, `Could not read the contact's pointer: ${error instanceof Error ? error.message : String(error)}`); this.host.changed(linkId); return;
    }
    const pointer = packet ? keys.readPointer(packet, this.host.loopbackStorage?.()) : null;
    if (!pointer) return;
    let hold = this.state(linkId);
    if (pointer.rev < hold.peerPointerRev) return;
    if (pointer.rev !== hold.peerPointerRev) hold = await this.save(linkId, { ...hold, peerPointerRev: pointer.rev });
    // What the contact received is delivered here, and leaves storage; what it refused is failed here, with the reason.
    const settled = hold.outbox.filter((e) => e.state !== "failed" && e.seq <= pointer.ack);
    if (settled.length) {
      hold = await this.save(linkId, { ...hold, peerAck: pointer.ack, outbox: hold.outbox.filter((e) => !settled.includes(e)) });
      for (const entry of settled) {
        if (pointer.refused.includes(entry.seq)) await this.host.delivery(linkId, entry.messageId, "failed", "Your contact's app refused this item: it could not be verified as yours, or was too large for it. Retry to hold it again.");
        else await this.host.delivery(linkId, entry.messageId, "delivered");
        await this.host.storage()?.store.remove(entry.name).catch(() => {});
      }
      await this.publishPointer(linkId, true).catch(() => {});
      this.host.changed(linkId);
    } else if (pointer.ack !== hold.peerAck) hold = await this.save(linkId, { ...hold, peerAck: pointer.ack });
    // Said again below if it still holds: a pickup that may go now, or nothing left to pick up, takes the line away.
    const wasHidden = this.errors.get(linkId) === HOLD_HIDDEN_IP;
    if (wasHidden) this.errors.delete(linkId);
    if (pointer.top <= hold.inSeq) { this.expecting.delete(linkId); if (wasHidden) this.host.changed(linkId); return; }
    if (!pointer.manifestUrl || pointer.expires <= now) { this.errors.set(linkId, "The contact holds items for you, but their address expired. They are handed out again when the contact is next online."); this.host.changed(linkId); return; }
    let entries: ReturnType<typeof readManifest>, mailbox: string, manifestRev: number;
    try {
      const manifest = keys.open(await this.fetchBytes(pointer.manifestUrl, HOLD_LIMITS.maxManifestBytes), { maxBytes: HOLD_LIMITS.maxManifestBytes, now, loopback: this.host.loopbackStorage?.() });
      if (manifest.header.kind !== "manifest") throw new HoldRefusedError("format", "Not a manifest");
      mailbox = manifest.header.mailbox; manifestRev = manifest.header.seq;
      // In the order the contact held them, whatever order the manifest lists them in: they take their places in the
      // history as they are stored here.
      entries = readManifest(manifest.header.meta, this.host.loopbackStorage?.()).filter(([seq]) => seq > this.state(linkId).inSeq).sort((a, b) => a[0] - b[0]);
    } catch (error) {
      if (error instanceof HoldRefusedError) { await this.save(linkId, { ...this.state(linkId), refused: this.state(linkId).refused + 1 }); this.errors.set(linkId, `Refused what the contact's storage offered: ${error.message}`); }
      else if (error instanceof HiddenIpError) this.errors.set(linkId, HOLD_HIDDEN_IP);
      else this.errors.set(linkId, `Could not pick up held items: ${error instanceof Error ? error.message : String(error)}`);
      this.host.changed(linkId);
      return;
    }
    let changed = false, stop = false;
    if ((this.waiting.get(linkId)?.seq ?? Infinity) <= this.state(linkId).inSeq) this.waiting.delete(linkId);
    for (const [seq, id, kind, bytes, url, expires] of entries) {
      if (stop) break;
      if (expires <= now) { await this.save(linkId, { ...this.state(linkId), inSeq: seq }); changed = true; continue; }
      // Still the item and the manifest this device could not open: nothing to fetch until the contact seals it again.
      const waiting = this.waiting.get(linkId);
      if (waiting?.seq === seq && waiting.manifest === manifestRev) { stop = true; break; }
      // Stored here already (WISP 4xx § Held items: deduplicated by its id): picked up, not refused. The contact held it
      // again under a later sequence, after a failure that may still have listed it under its first.
      if (await this.host.taken?.(linkId, id)) { await this.save(linkId, { ...this.state(linkId), inSeq: seq }); changed = true; continue; }
      // A ratcheted item is opened with no lock held, stored, and only then its ratchet state saved (`commitOpen`): also
      // when it is refused once opened, so its key goes and the chat counts as having heard the contact this way.
      const ratchet = this.host.ratchet?.(linkId);
      let ratcheted: Uint8Array | undefined, fetched: Uint8Array | undefined, unknownSession = false;
      try {
        // Every item must come from the mailbox its manifest names: one folder, one contact, one direction.
        fetched = await this.fetchBytes(url, Math.min(bytes, HOLD_LIMITS.maxBundleBytes));
        const opened = keys.open(fetched, { maxBytes: HOLD_LIMITS.maxBundleBytes, now, mailbox,
          ...(ratchet && { ratchet: (sealed: Uint8Array) => {
            const plain = ratchet.box.peek("hold", sealed);
            unknownSession = !plain && ratchet.box.unknownSession("hold", sealed);
            return plain;
          }, refusePlain: ratchet.box.heard("hold") }) });
        const { header, body } = opened;
        ratcheted = opened.ratcheted;
        if (header.seq !== seq || header.id !== id || header.kind !== kind) throw new HoldRefusedError("format", "The item does not match the manifest");
        // Stored before the sequence advances: a crash in between stores it again, which the id dedups.
        const held: HeldFacts = { seq, bytes, expires };
        if (header.kind === "text") {
          const reply = readReply((header.meta as { r?: unknown } | null)?.r, pairedReplyAuthor);
          const forwarded = readForwarded((header.meta as { fw?: unknown } | null)?.fw);
          await this.host.receiveText(linkId, { id: header.id, text: utf8Decode(body), timestamp: header.ts, ...(reply && { reply }), ...(forwarded && { forwarded }) }, held);
        }
        else if (header.kind === "file") {
          const meta = header.meta as { name: string; size: number; mime: string; voice?: unknown; video?: unknown; image?: unknown; r?: unknown; fw?: unknown };
          // The name and the media type are the contact's words: cleaned as for a file that arrives live.
          const name = sanitizeFileName(meta.name), mime = sanitizeMime(meta.mime);
          const voice = parseVoiceMeta(meta.voice, mime);
          const video = parseVideoMeta(meta.video, mime);
          const image = parseImageMeta(meta.image, mime);
          const reply = readReply(meta.r, pairedReplyAuthor);
          const forwarded = readForwarded(meta.fw);
          const refused = await this.host.receiveFile(linkId, { wireId: header.id, name, size: meta.size, mime, timestamp: header.ts, ...(voice && { voice }), ...(video && { video }), ...(image && { image }), ...(reply && { reply }), ...(forwarded && { forwarded }) }, body, hex(fromBase64Url(header.digest)), held);
          if (refused) throw new HoldRefusedError("limits", refused);
        } else if (header.kind === "pay-req") {
          let parsed: unknown;
          try { parsed = JSON.parse(utf8Decode(body)); } catch { throw new HoldRefusedError("format", "Not a payment request"); }
          const frame = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? decodeControl(JSON.stringify({ ...(parsed as object), t: "pay-req" })) : null;
          if (frame?.t !== "pay-req") throw new HoldRefusedError("format", "Not a payment request");
          await this.host.receivePaymentRequest(linkId, { id: frame.id, timestamp: frame.ts, amount: { value: frame.v, asset: frame.u }, memo: frame.memo, endpoints: frame.e, ask: frame.a, network: frame.n });
        }
        if (ratcheted && ratchet) await ratchet.box.commitOpen("hold", ratcheted);
        hold = await this.save(linkId, { ...this.state(linkId), inSeq: seq });
        changed = true;
      } catch (error) {
        const opened = ratcheted ?? (error instanceof HoldRefusedError ? error.ratcheted : undefined);
        if (error instanceof HoldRefusedError && opened && ratchet) await ratchet.box.commitOpen("hold", opened).catch(() => {});
        // A ratcheted item whose key is gone, already stored here: picked up before a crash that cut its sequence's save.
        if (error instanceof HoldRefusedError && error.reason === "tampered" && fetched?.[4] === 2 && await this.host.taken?.(linkId, id)) {
          await this.save(linkId, { ...this.state(linkId), inSeq: seq });
          changed = true;
        } else if (error instanceof HoldRefusedError && error.reason === "tampered" && unknownSession) {
          // Sealed in a ratchet session this device never had (WISP 4xx § Held items): the profile moved here, or was
          // restored, after the turn passed in the session the contact shares with the device it was on before, which a
          // handoff never takes along. Neither taken nor refused, so the contact keeps it, and seals it again once its
          // ratchet follows this device's (`resealStale`); the pickup waits here, in order, until then or its expiry.
          this.waiting.set(linkId, { seq, manifest: manifestRev });
          this.errors.set(linkId, "Could not pick up held items: the contact's app sealed them for the device this profile was on before. They come once it seals them again for this one.");
          stop = true;
        } else if (error instanceof HoldRefusedError) {
          await this.save(linkId, { ...this.state(linkId), inSeq: seq, refused: this.state(linkId).refused + 1, refusedSeqs: [...(this.state(linkId).refusedSeqs ?? []), seq].slice(-32) });
          this.errors.set(linkId, `Refused a held item from the contact: ${error.message}`);
          changed = true;
        } else {
          // A network or storage problem, or an address this device may not read now: the next poll starts here again.
          this.errors.set(linkId, error instanceof HiddenIpError ? HOLD_HIDDEN_IP : `Could not pick up held items: ${error instanceof Error ? error.message : String(error)}`);
          stop = true;
        }
      }
    }
    if (!stop) this.expecting.delete(linkId);
    if (changed) {
      await this.publishPointer(linkId, false).catch((error) => this.errors.set(linkId, `Picked up, but could not acknowledge: ${error instanceof Error ? error.message : String(error)}`));
      if (!stop && !this.errors.get(linkId)?.startsWith("Refused")) this.errors.delete(linkId);
    }
    this.host.changed(linkId);
  }

  /**
   * A presigned address read whole, but never past `max` bytes: what the manifest declared, not what a server sends.
   * And never past `holdFetchTimeoutMs(max)`: a request that hangs (no answer, or a body that stops) is aborted and
   * fails as a network problem does. Before, one hung request held the pickup, and every chat's after it, for good.
   */
  private async fetchBytes(url: string, max: number): Promise<Uint8Array> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Raced as well as aborted: a fetch that does not honour the signal must not hold the pickup either.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error("The storage did not answer in time")); abort.abort(); }, holdFetchTimeoutMs(max));
    });
    const read = this.readBytes(url, max, abort.signal);
    // Once given up on, what it says later (the abort) is nobody's to hear.
    read.catch(() => {});
    try { return await Promise.race([read, late]); }
    finally { clearTimeout(timer); }
  }

  private async readBytes(url: string, max: number, signal: AbortSignal): Promise<Uint8Array> {
    // The contact named this address: checked where it is used as well as where it was read, and no redirect is
    // followed (one would lead anywhere, this machine and its network included; a presigned address has none).
    if (!isHoldUrl(url, this.host.loopbackStorage?.())) throw new Error("The storage address is not one this app reads");
    const places = this.host.hiddenIpPlaces?.();
    if (places && !places.some((place) => underPlace(url, place))) throw new HiddenIpError();
    const doFetch = this.host.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const response = await doFetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal });
    if (!response.ok) throw new Error(`The storage answered ${response.status}`);
    const declared = Number(response.headers.get("content-length"));
    if (declared > max) throw new HoldRefusedError("size", "The held item is larger than the manifest said");
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > max) throw new HoldRefusedError("size", "The held item is larger than the manifest said");
      return bytes;
    }
    const reader = response.body.getReader();
    // A body that stops half way: the read under way ends with the request.
    signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, { once: true });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.length;
      if (size > max) { await reader.cancel().catch(() => {}); throw new HoldRefusedError("size", "The held item is larger than the manifest said"); }
      chunks.push(next.value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
  }
}
