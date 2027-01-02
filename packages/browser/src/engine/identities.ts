import {
  budgetRetryMs, emptyIdentityLedger, fromBase64Url, isDiscoveryBudgetError, identityRevocationValue, identityStatement, IdentityCheckUnavailable, IdentityExchange, IDENTITY_CHALLENGE_WINDOW, IDENTITY_MAX_VALIDITY, IDENTITY_REVOCATION_LABEL, isIdentityBinding, newIdentityBinding,
  identityRefusal, receivedIdentityStatus, revokesIdentity, toBase64Url,
  boundIdentityDisplay, type IdentityBinding, type IdentityLedger, type IdentityScope, type ReceivedIdentity, type IdentityStatement, type IdentityStatus, type LocalIdentityProof, type SharedIdentity, type VerifiedIdentity,
} from "@ghostly/core";
import { REVOCATION_ROUND_PART_PREFIX, REVOCATION_ROUND_PARTS_RANGE, STORES, revocationRoundPartKey, store, transact, wrap } from "../shared/idb";
import { openSecret, sealSecret, whenDataKeyDropped, type SealedSecret } from "./dataKey";
import type { IdentityFetch, IdentityProofProvider } from "../proofs/contract";
import { loadedIdentityProviders, loadIdentityProviders } from "../proofs/load";
import { boundedIdentityFetch, verifyIdentity } from "../proofs/verify";
import type { IdentityProofView, LinkIdentitiesView, PublicProfileView } from "../shared/types";

/** A proof key's seed, sealed like the wallet seeds (`dataKey.ts`). It never leaves the profile. */
export type SealedProofKey = SealedSecret;
/** Where a proof key's seed belongs: by proof id, so it still opens once the proof moved to the revocations. */
const proofKeyAt = (id: string) => ({ store: STORES.settings, key: id, field: "identityProof.seed" });

/** A proof of this profile, as stored. */
export interface StoredIdentityProof {
  binding: IdentityBinding;
  evidence: unknown;
  seed: SealedProofKey;
  verified: VerifiedIdentity;
  createdAt: number;
  /** Shared in a chat at least once: removing it then revokes it, even once that chat (and its ledger) is deleted. */
  shared?: true;
}

/** A removed proof whose revocation is republished, under its proof key, until the proof would have expired. */
interface Revocation { id: string; key: string; seed: SealedProofKey; revokedAt: number; expiresAt: number }

/** What the engine gives the identity module about a chat. */
export interface IdentityLinkHost {
  /** Paired chats only; undefined for others. */
  ledger(linkId: string): IdentityLedger | undefined;
  updateLedger(linkId: string, change: (ledger: IdentityLedger) => IdentityLedger): Promise<IdentityLedger>;
  /** The authenticated channel, when both sides offer identity proofs and it is open. */
  channel(linkId: string): { scope(): IdentityScope; send(frame: object): void } | undefined;
  /** Both participation keys of the chat, for the status of what the contact shared. */
  keys(linkId: string): { mine?: string; theirs?: string };
  linkIds(): string[];
  online(): boolean;
  /** How a proof is read from the addresses it names. Default: `fetch`. */
  fetcher?: typeof fetch;
  /** How the profile's own Pkarr relays are read for a did:dht (`boundedIdentityFetch`). Default: `fetcher`. */
  relayFetcher?: typeof fetch;
  /** Settings → Hide my IP from contacts: a contact's proof is then checked only on hosts this app names (`fixedIdentityHosts`). */
  relayOnly?(): boolean;
  emit(linkId?: string): void;
  /** One chat's view is to be built again: a contact's proof it shows expired, or its re-check fell due, by the time alone. */
  redraw?(linkId: string): void;
  /** The public profile kept for an identity (PUBLIC-PROFILES.md), shown only while its proof is current and verified. */
  publicProfile?(provider: string, subject: string): PublicProfileView | undefined;
  /** Pkarr (the Ghost DHT or its relays): publish records under a key, read a key's latest records. */
  publish(seed: Uint8Array, records: { label: string; value: string }[]): Promise<void>;
  resolve(key: string): Promise<{ label: string; value: string }[] | null>;
}

const KEY = "identityProofs";
const REVOCATIONS = "identityRevocations";
/** When the contacts' proofs were last looked up for a revocation (ms), so a reload does not look them all up again. */
const REVOCATIONS_CHECKED_AT = "identityRevocationsCheckedAt";
/**
 * The lookup under way: when it began (ms) and the proofs it already looked up (`linkId|id`), so one cut short goes on
 * from the rest. Written in parts (`revocationRoundPartKey`), each with the proofs read since the part before; this
 * single record is what earlier versions wrote, still read so a lookup they began goes on here. A version that reads
 * only this record finds no lookup begun here, and starts one: it reads some proofs again and skips none.
 */
const REVOCATIONS_ROUND = "identityRevocationsRound";
interface LookupRound { startedAt: number; done: string[] }
const isRound = (v: unknown): v is LookupRound => typeof (v as LookupRound | undefined)?.startedAt === "number" && Array.isArray((v as LookupRound).done);
/**
 * The lookup under way as stored, and the number of the next part to write: the single record and the parts of the
 * latest lookup they hold, merged (a part of an older one, left by a version that kept only the record, is not counted).
 */
async function storedRound(settings: IDBObjectStore): Promise<{ round: LookupRound | undefined; next: number }> {
  const [whole, keys, parts] = await Promise.all([
    wrap<unknown>(settings.get(REVOCATIONS_ROUND)),
    wrap<IDBValidKey[]>(settings.getAllKeys(REVOCATION_ROUND_PARTS_RANGE())),
    wrap<unknown[]>(settings.getAll(REVOCATION_ROUND_PARTS_RANGE())),
  ]);
  let next = 0;
  for (const key of keys) {
    const n = Number(String(key).slice(REVOCATION_ROUND_PART_PREFIX.length));
    if (Number.isSafeInteger(n) && n >= next) next = n + 1;
  }
  const found = [whole, ...parts].filter(isRound);
  if (!found.length) return { round: undefined, next };
  const startedAt = Math.max(...found.map(r => r.startedAt));
  const done = new Set<string>();
  for (const r of found) if (r.startedAt === startedAt) for (const k of r.done) if (typeof k === "string") done.add(k);
  return { round: { startedAt, done: [...done] }, next };
}
/**
 * The contacts' withdrawn proofs whose revocation lookups after the withdraw (`WITHDRAWN_REVOCATION_TRIES_MS`) have not
 * ended (`linkId|id`): a stop drops their timers, so the next start plans them again.
 */
const WITHDRAWN_LOOKUPS = "identityWithdrawnLookups";
/** Relays and the DHT forget a record within hours: republish revocations this often while the app runs. */
const REPUBLISH_MS = 60 * 60_000;
/** The longest a timer waits; a redraw further off waits again from there. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * A revocation is kept (with its sealed seed) this long past its expiry by this device's clock, which may be the one that
 * is wrong: the contacts decide expiry by theirs. Only a clock ahead by more than the longest a proof may last (400 days)
 * drops one still standing for them. Republished only until its expiry, as before; a few hundred bytes each.
 */
const REVOCATION_KEPT_PAST_EXPIRY = IDENTITY_MAX_VALIDITY;
/** How often the contacts' proofs are looked up for a revocation (and once shortly after start). */
const REVOCATION_CHECK_MS = 12 * 60 * 60_000;
/** A lookup that could not run (offline, no relay answered) is tried again after this, doubled each time, up to the 12 h. */
const REVOCATION_RETRY_MS = 5 * 60_000;
/** A proof's lookup the relays' budget held back is read again when it frees, at most this many times; then the lookup stops there and goes on from it at its next try. */
const BUDGET_TRIES = 5;
/**
 * The 12 h lookup reads one proof key this often: 20 a minute, under half the relays' background share (44 a minute over
 * the three default relays), which the profile's DID, contact link and public profiles read through too.
 */
const REVOCATION_READ_GAP_MS = 3_000;
/**
 * The lookup under way (`REVOCATIONS_ROUND`) is written at most this often, or once this many proofs were read since
 * (the reads of that time), and when it ends cut short or the engine stops: a restart after a crash reads again at most
 * those. Written after every read, it cost n writes of 1 to n entries: 45 MB a lookup for 900 proofs.
 */
const ROUND_SAVE_MS = 60_000;
const ROUND_SAVE_READS = ROUND_SAVE_MS / REVOCATION_READ_GAP_MS;
/**
 * After a contact withdraws a proof, how long to wait before each lookup for its revocation (WISP 300: removing a proof withdraws it from
 * every chat and revokes it). The notice goes out before the revocation is published, so not at once; each try backs
 * off, and the first that finds it stops the rest. The 12 h check covers it after that.
 */
export const WITHDRAWN_REVOCATION_TRIES_MS = [20_000, 60_000, 180_000] as const;
/**
 * A contact's proof whose provider asks for re-checks is checked again on its own (the provider's check, as "Check
 * again" runs it) this long after its last check, or the provider's own interval when longer: a domain record or a
 * listed key that is gone then stops reading verified.
 */
export const AUTO_RECHECK_AFTER_S = 86_400;
/**
 * Whether the app re-checks a contact's proof on its own now: one rule for the automatic re-check and for `recheckDue` in
 * the chat's view (what the CLI prints), so the two never disagree. Its provider asks for re-checks, the proof reads
 * verified or unconfirmed (`status` as `receivedIdentityStatus` gives it: not withdrawn, revoked, expired or under the
 * contact's previous key), and its last check is `AUTO_RECHECK_AFTER_S` old, or the provider's interval when longer (a
 * check made while the clock ran ahead is due now, not at that future date). "Check again" is not gated by it. A check
 * that could not reach the server also backs off (`recheckBackoff`), beside this rule.
 */
export function autoRecheckDue(r: Pick<ReceivedIdentity, "checkedAt">, status: IdentityStatus, provider: Pick<IdentityProofProvider, "recheck"> | undefined, t: number): boolean {
  const after = provider?.recheck?.afterSeconds;
  return after !== undefined && (status === "verified" || status === "unconfirmed")
    && (r.checkedAt > t || t - r.checkedAt >= Math.max(after, AUTO_RECHECK_AFTER_S));
}
/**
 * Due proofs are looked for this often (the first time a few minutes after the start). Each time checks enough of them
 * to clear the ones due within `AUTO_RECHECK_SPREAD_TICKS` times (at least `AUTO_RECHECK_BATCH`), one every
 * `AUTO_RECHECK_GAP_MS` at most, so every proof is checked about a day after its last check however many contacts.
 */
const AUTO_RECHECK_TICK_MS = 15 * 60_000;
const AUTO_RECHECK_FIRST_MS = 3 * 60_000;
const AUTO_RECHECK_BATCH = 3;
const AUTO_RECHECK_SPREAD_TICKS = 4;
const AUTO_RECHECK_GAP_MS = 4_000;
/** The checks of one time fit before the next: 150 every 15 minutes, 14,400 a day. */
const AUTO_RECHECK_MAX_BATCH = Math.floor(AUTO_RECHECK_TICK_MS * 2 / 3 / AUTO_RECHECK_GAP_MS);
/** A check that could not reach the server leaves the proof as it was and is tried again after this, doubling, at most a day. */
const AUTO_RECHECK_BACKOFF_MS = 2 * 60 * 60_000;
/** A proof begun and not completed is dropped this long after, or when a fifth one begins (the CLI says the same). */
export const IDENTITY_DRAFT_TTL_MS = 30 * 60_000;
export const IDENTITY_MAX_DRAFTS = 4;
/** `complete` of a draft not kept any more (too old, cancelled, or dropped for a newer one): the CLI reads it by its class. */
export class IdentityDraftGone extends Error {
  constructor() { super("This proof was started too long ago. Start again."); }
}
const MAX_PROOFS = 32;
const now = () => Math.floor(Date.now() / 1000);
/**
 * A stored proof's id (its statement's hash), worked out once per binding: `own` runs at every emit, once per identity
 * the DID lists, and a proof is found by its id at each challenge a contact sends (33 hashes for the 32nd proof).
 */
const ids = new WeakMap<IdentityBinding, string>();
const proofId = (b: IdentityBinding) => { let id = ids.get(b); if (id === undefined) ids.set(b, id = identityStatement(b).id); return id; };

/**
 * A share of mine as every reader gets it (the app, the CLI, `getState`): its reason only in words this app writes
 * (identityRefusal), else none. A ledger kept from before that check holds the contact's own words there.
 */
const ownRefusal = ({ held: _held, ...s }: SharedIdentity): SharedIdentity => {
  if (s.error === undefined || identityRefusal(s.error) !== undefined) return s;
  const { error: _contactWords, ...rest } = s;
  return rest;
};

/**
 * Identity proofs, engine side: the profile's own proofs (made once, on the Identities page) and, per
 * chat, the `IdentityExchange` that shares them with that contact and checks what the contact shares.
 * Providers come from the registry; their `verify` runs here, through the shared checks.
 */
export class IdentityProofs {
  private proofs: StoredIdentityProof[] = [];
  private revocations: Revocation[] = [];
  private revocationsCheckedAt = 0;
  /** Revocation lookups in a row that could not run: the next waits `REVOCATION_RETRY_MS` doubled this many times less one. */
  private lookupsMissed = 0;
  /** The lookup under way, if one was cut short (`REVOCATIONS_ROUND`). */
  private round: LookupRound | undefined;
  /** When `round` was last written (ms), and how many proofs it gained since: `noteRound`. */
  private roundSavedAt = 0;
  private roundUnsaved = 0;
  /** The number of the next part of `round` to write (`revocationRoundPartKey`). */
  private roundPart = 0;
  /** `WITHDRAWN_LOOKUPS`, and the run of lookups under way for each (a newer withdraw of the same proof replaces it). */
  private withdrawnLookups = new Set<string>();
  private withdrawalRuns = new Map<string, object>();
  /**
   * How the last Pkarr read of each contact's proof went (`revoked`), by proof id: answered, could not run (offline, no
   * relay answered), or held back by the relays' budget, which takes reads again in this many ms.
   */
  private reads = new Map<string, "answered" | "failed" | number>();
  /** When each contact's proof was last read for a revocation this run (ms), by proof id: the 12 h lookup reads the longest unread first. */
  private lastRead = new Map<string, number>();
  private lookupTimer: ReturnType<typeof setTimeout> | undefined;
  private looking = false;
  /** Counted at each `stop`: a 12 h lookup under way ends there. */
  private stops = 0;
  /** Ends the 12 h lookup's wait (between two reads, or for the budget) at once: `stop`. */
  private wakeLookup: (() => void) | undefined;
  /** Ends the automatic re-check's wait between two checks at once: `stop`. */
  private wakeRecheck: (() => void) | undefined;
  /** Revocations not published because the app was offline: published when the network comes back (`networkBack`). */
  private unpublished = new Set<string>();
  /** A removal's revocation still on its way to the relays: the engine's shutdown waits for it (`published`). */
  private publishing = new Set<Promise<void>>();
  private running = false;
  /** "Clear all data" (`revokeAll`): a revocation lookup or a proof's save still on its way writes nothing. */
  private ended = false;
  /** Unsealed proof-key seeds, by proof id, for this run only. */
  private seeds = new Map<string, Uint8Array>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private unlisten: (() => void) | undefined;
  private drafts = new Map<string, { binding: IdentityBinding; seed: Uint8Array; at: number }>();
  private exchanges = new Map<string, IdentityExchange>();
  private saving: Promise<void> = Promise.resolve();
  /** Each proof's share, withdrawal or removal under way, by proof id: `inTurn`. */
  private turns = new Map<string, Promise<void>>();
  private errors = new Map<string, string>();
  /**
   * Chats whose current connection already got the hello, by its session: "ready" is reported more than once per
   * connection, and a contact's new session can take the place of one never seen closed (its app reloaded).
   */
  private greeted = new Map<string, string>();
  /** Automatic re-checks that could not reach the server, by chat and proof: how many in a row, and when to try again (ms). */
  private recheckBackoff = new Map<string, { failures: number; until: number }>();
  /** When the automatic re-check asked each provider with a `recheck.perHour` (ms), this last hour, by provider id. */
  private recheckedAt = new Map<string, number[]>();
  /** Each chat's next change of its view by the time alone (s), and the timer that has it built again then: `linkView`. */
  private redrawTimers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly fetch: ReturnType<typeof boundedIdentityFetch>;

  constructor(private host: IdentityLinkHost, private providers: () => readonly IdentityProofProvider[] = loadedIdentityProviders) {
    this.fetch = boundedIdentityFetch({ online: host.online, ...(host.fetcher && { fetcher: host.fetcher }), ...(host.relayFetcher && { relayFetcher: host.relayFetcher }) });
  }

  /** The profile's proofs, and the providers that check and show them: loaded here, not with the app. */
  async load(): Promise<void> {
    const providers = loadIdentityProviders();
    const settings = await store(STORES.settings, "readonly");
    let pending: string[], round: { round: LookupRound | undefined; next: number };
    [this.proofs, this.revocations, this.revocationsCheckedAt, round, pending] = await Promise.all([
      wrap<StoredIdentityProof[] | undefined>(settings.get(KEY)).then(v => v ?? []),
      wrap<Revocation[] | undefined>(settings.get(REVOCATIONS)).then(v => v ?? []),
      wrap<number | undefined>(settings.get(REVOCATIONS_CHECKED_AT)).then(v => typeof v === "number" ? v : 0),
      storedRound(settings),
      wrap<unknown>(settings.get(WITHDRAWN_LOOKUPS)).then(v => Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []),
    ]);
    this.round = round.round;
    this.roundPart = round.next;
    this.withdrawnLookups = new Set(pending);
    await providers;
  }
  /** Background work: republish revocations, look up the contacts' proofs for revocations. */
  start(): void {
    this.running = true;
    // A round under way at `stop` plans no next one: `stop` cleared the timers before it ended.
    const stops = this.stops;
    // Each job keeps only its pending timer in `timers`: a fired one is taken off.
    const every = (ms: number, first: number, work: () => Promise<void>) => {
      let timer: ReturnType<typeof setTimeout>;
      const plan = (wait: number) => { timer = setTimeout(tick, wait); this.timers.push(timer); };
      const tick = () => {
        this.timers = this.timers.filter(t => t !== timer);
        void work().catch(() => {}).finally(() => { if (this.stops === stops) plan(ms); });
      };
      plan(first);
    };
    every(REPUBLISH_MS, 5_000, () => this.republish());
    // 60 s after the start, unless the last lookup (from an earlier run) was less than 12 h ago: then when those are up.
    // A clock set back since then waits 12 h at most.
    const due = Math.min(REVOCATION_CHECK_MS, this.revocationsCheckedAt + REVOCATION_CHECK_MS - Date.now());
    this.lookUpIn(Math.max(60_000, due));
    // A contact's proof withdrawn shortly before the last stop: its lookups after the withdraw start over.
    for (const key of this.withdrawnLookups) {
      const at = key.lastIndexOf("|");
      this.afterWithdrawal(key.slice(0, at), key.slice(at + 1));
    }
    every(AUTO_RECHECK_TICK_MS, AUTO_RECHECK_FIRST_MS, () => this.recheckDue());
    // A contact's request whose challenge ended unanswered, with no request after it, leaves the timeline within a window.
    every(IDENTITY_CHALLENGE_WINDOW * 1000, IDENTITY_CHALLENGE_WINDOW * 1000, () => this.expireChallenges());
    this.unlisten ??= whenDataKeyDropped(() => this.forgetSeeds());
  }
  /** The network is back: a revocation lookup that could not run, and a revocation not published offline, go now. */
  networkBack(): void {
    if (!this.running || this.ended) return;
    if (this.lookupsMissed > 0) this.lookUpIn(0);
    for (const r of this.revocations) if (this.unpublished.has(r.id) && r.expiresAt > now()) void this.publishRevocation(r).catch(() => {});
  }
  private lookUpIn(ms: number): void {
    if (this.lookupTimer) clearTimeout(this.lookupTimer);
    const timer = this.lookupTimer = setTimeout(() => {
      this.timers = this.timers.filter(t => t !== timer);
      this.lookupTimer = undefined;
      void this.lookUp();
    }, ms);
    this.timers.push(timer);
  }
  /** A lookup done waits 12 h for the next; one that could not run is tried again sooner, backing off. */
  private async lookUp(): Promise<void> {
    // One still on its way plans the next itself.
    if (this.looking) return;
    this.looking = true;
    const done = await this.checkRevocations().catch(() => false);
    this.looking = false;
    if (!this.running) return;
    this.lookupsMissed = done ? 0 : this.lookupsMissed + 1;
    this.lookUpIn(done ? REVOCATION_CHECK_MS : Math.min(REVOCATION_CHECK_MS, REVOCATION_RETRY_MS * 2 ** (this.lookupsMissed - 1)));
  }
  stop(): void {
    this.running = false;
    this.stops++;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    for (const { timer } of this.redrawTimers.values()) clearTimeout(timer);
    this.redrawTimers.clear();
    // Every chat's exchange ends as if its link closed: no pacing timer outlives the engine, and a start after this
    // greets each chat again when its link is ready.
    for (const x of this.exchanges.values()) x.stop();
    this.greeted.clear();
    this.lookupTimer = undefined;
    // The lookup under way ends here: what it read since its last write is kept for the next start.
    this.saveRound();
    this.wakeLookup?.();
    this.wakeRecheck?.();
    this.unlisten?.();
    this.unlisten = undefined;
    this.forgetSeeds();
  }
  private forgetSeeds(): void {
    for (const seed of this.seeds.values()) seed.fill(0);
    this.seeds.clear();
  }
  /**
   * Every change of the proofs and revocations, one after the other, each made on what the one before stored: two at
   * once (two proofs completed, a proof removed while another completes) both from the same list lost one of them.
   */
  private save(change: (proofs: StoredIdentityProof[], revocations: Revocation[]) => [StoredIdentityProof[], Revocation[]]): Promise<void> {
    const run = this.saving.then(async () => {
      // "Clear all data" came while a check or a removal was on its way: the list in memory is the cleared profile's.
      if (this.ended) throw new Error("This profile's data was cleared");
      const [proofs, revocations] = change(this.proofs, this.revocations);
      await transact([STORES.settings], stores => { stores[STORES.settings].put(proofs, KEY); stores[STORES.settings].put(revocations, REVOCATIONS); });
      this.proofs = proofs;
      this.revocations = revocations;
      this.host.emit();
    });
    this.saving = run.catch(() => {});
    return run;
  }

  /**
   * A proof's shares and its removal, one after the other. Remove withdraws chat by chat before it drops the proof: a
   * share meanwhile (another tab, a CLI `identity share`) found it still there and presented it again in a chat already
   * withdrawn, and that contact read it verified until its next 12 h revocation lookup.
   */
  private inTurn(id: string, work: () => Promise<void>): Promise<void> {
    const run = (this.turns.get(id) ?? Promise.resolve()).then(work);
    const settled = run.catch(() => {});
    this.turns.set(id, settled);
    void settled.then(() => { if (this.turns.get(id) === settled) this.turns.delete(id); });
    return run;
  }
  private async seedOf(id: string, sealed: SealedProofKey): Promise<Uint8Array> {
    let seed = this.seeds.get(id);
    if (!seed) { seed = fromBase64Url(await openSecret(sealed, proofKeyAt(id))); this.seeds.set(id, seed); }
    return seed;
  }

  private ctx(fetch: IdentityFetch = this.fetch) { return { now: now(), signal: AbortSignal.timeout(30_000), fetch }; }
  /**
   * The person's own proof, before it is saved: on whatever servers it names, their own. `own`: read as it is now, not
   * from a lookup of the last seconds, here in the engine's realm (the extension's offscreen document, not the dialog's).
   */
  private verify = (statement: IdentityStatement, evidence: unknown) => verifyIdentity(this.providers(), statement, evidence, { ...this.ctx(), own: true });
  /**
   * A contact's proof. With Hide my IP on, a host its evidence names (a did:web or domain's web server, an AT Protocol
   * server, a Pubky homeserver) is not contacted, since it would learn this device's IP address: the check fails as one
   * that could not run, and the contact is told only that.
   */
  private verifyContact = async (statement: IdentityStatement, evidence: unknown) => {
    let refused: string | undefined;
    let fetch = this.fetch;
    if (this.host.relayOnly?.()) {
      const { fixedIdentityHosts } = await import("../proofs/fixedHosts");
      const fixed = fixedIdentityHosts();
      fetch = async (url, options) => {
        const host = new URL(url).host;
        if (!fixed.has(host)) { refused ??= host; throw new IdentityCheckUnavailable(`${host} was not contacted`); }
        return this.fetch(url, options);
      };
    }
    const ctx = this.ctx(fetch);
    try {
      return await verifyIdentity(this.providers(), statement, evidence, ctx);
    } catch (e) {
      // A provider words a failed fetch its own way ("could not be reached"): this says why it was not tried.
      if (refused) throw new IdentityCheckUnavailable(`Hide my IP from contacts is on: ${refused}, a server your contact chose, was not contacted`);
      // Out of time (servers that hang): the check could not run, which says nothing of the proof.
      if (ctx.signal.aborted && !(e instanceof IdentityCheckUnavailable)) throw new IdentityCheckUnavailable(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
  /**
   * The exchange reads a lookup that failed as "not revoked": noted here (`reads`), so the 12 h lookup looks that proof
   * up again. One the relays' budget held back is kept apart: the lookup waits for the budget and reads it again.
   */
  private revoked = async (statement: IdentityStatement): Promise<boolean> => {
    if (!this.host.online()) { this.reads.set(statement.id, "failed"); return false; }
    const records = await this.host.resolve(statement.binding.key).catch((e: unknown) => {
      this.reads.set(statement.id, isDiscoveryBudgetError(e) ? budgetRetryMs(e, 1_000, 60_000) : "failed");
      throw e;
    });
    this.reads.set(statement.id, "answered");
    this.lastRead.set(statement.id, Date.now());
    return !!records && revokesIdentity(records, statement.id);
  };

  private async local(id: string): Promise<LocalIdentityProof | undefined> {
    const p = this.proofs.find(x => proofId(x.binding) === id);
    return p && { statement: identityStatement(p.binding), evidence: p.evidence, seed: await this.seedOf(id, p.seed), account: p.verified.subject };
  }

  // -- the profile's proofs --------------------------------------------------------------------

  /** Step 1 of adding a proof: a fresh proof key and the statement the external identity must sign. */
  begin({ provider, subject, validityDays }: { provider: string; subject: string; validityDays?: number }): { draftId: string; binding: IdentityBinding } {
    const p = this.providers().find(x => x.id === provider);
    if (!p) throw new Error("Unknown kind of identity");
    const days = validityDays ?? p.validity.defaultDays;
    if (!Number.isInteger(days) || days < 1 || days > p.validity.maxDays) throw new Error(`Choose between 1 and ${p.validity.maxDays} days`);
    const canonical = p.subject.normalize(subject);
    for (const [id, d] of this.drafts) if (Date.now() - d.at > IDENTITY_DRAFT_TTL_MS) { d.seed.fill(0); this.drafts.delete(id); }
    while (this.drafts.size >= IDENTITY_MAX_DRAFTS) { const [id, d] = this.drafts.entries().next().value!; d.seed.fill(0); this.drafts.delete(id); }
    const { binding, seed } = newIdentityBinding({ provider, subject: canonical, validitySeconds: days * 86_400 });
    const draftId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    this.drafts.set(draftId, { binding, seed, at: Date.now() });
    return { draftId, binding };
  }

  /** Step 2: the evidence. Verified here, exactly as a contact will, before anything is saved. */
  async complete({ draftId, evidence }: { draftId: string; evidence: unknown }): Promise<IdentityProofView> {
    const draft = this.drafts.get(draftId);
    if (!draft) throw new IdentityDraftGone();
    const statement = identityStatement(draft.binding);
    const verified = await this.verify(statement, JSON.parse(JSON.stringify(evidence ?? null)));
    // Cancelled (or dropped) while it was checked: nothing to save, and its seed is zeroed.
    if (this.drafts.get(draftId) !== draft) throw new IdentityDraftGone();
    if (this.proofs.length >= MAX_PROOFS) throw new Error("Remove an identity first");
    this.drafts.delete(draftId);
    const stored: StoredIdentityProof = { binding: draft.binding, evidence, seed: await sealSecret(toBase64Url(draft.seed), proofKeyAt(statement.id)), verified, createdAt: Date.now() };
    this.seeds.set(statement.id, draft.seed);
    await this.save((proofs, revocations) => {
      if (proofs.length >= MAX_PROOFS) throw new Error("Remove an identity first");
      return [[...proofs, stored], revocations];
    });
    return this.viewOf(stored);
  }

  cancel({ draftId }: { draftId: string }): void {
    this.drafts.get(draftId)?.seed.fill(0);
    this.drafts.delete(draftId);
  }

  /**
   * Removes a proof from the profile: withdrawn from every chat it was shared in (each contact is told now
   * or when it next connects), and revoked for good, by a record its proof key publishes on Pkarr and this
   * app republishes until the proof would have expired, for contacts it never reconnects to.
   */
  remove({ id }: { id: string }): Promise<void> {
    return this.inTurn(id, () => this.removeNow(id));
  }
  /** The chats a proof is shared in and not withdrawn from yet: the ones its removal tells. */
  sharedIn(id: string): string[] {
    return this.host.linkIds().filter(linkId => {
      const shared = this.host.ledger(linkId)?.shared.find(s => s.id === id);
      return !!shared && shared.status !== "withdrawn";
    });
  }
  private async removeNow(id: string): Promise<void> {
    const proof = this.proofs.find(p => proofId(p.binding) === id);
    if (!proof) return;
    for (const linkId of this.sharedIn(id)) {
      try {
        await this.exchange(linkId)?.withdraw(id, !!this.host.channel(linkId));
      } catch (error) {
        // A chat deleted meanwhile has nothing left to withdraw from: the others are withdrawn and the proof revoked.
        if (this.host.ledger(linkId)) throw error;
      }
    }
    const revocation: Revocation = { id, key: proof.binding.key, seed: proof.seed, revokedAt: now(), expiresAt: Math.min(proof.binding.expiresAt, proof.verified.expiresAt ?? Infinity) };
    // Kept whatever this clock says: the contacts decide expiry by theirs.
    const wasShared = this.everShared(proof);
    await this.save((proofs, revocations) => proofs.some(p => proofId(p.binding) === id)
      ? [proofs.filter(p => proofId(p.binding) !== id), wasShared ? [...revocations, revocation] : revocations]
      : [proofs, revocations]);
    if (wasShared) {
      // Not waited for here, but at the shutdown: a CLI one-shot `identity remove` ended before it reached any relay,
      // and the next start of a daemon was the first to publish it.
      const publish = this.publishRevocation(revocation).catch(() => {});
      this.publishing.add(publish);
      void publish.finally(() => this.publishing.delete(publish));
    } else { this.seeds.get(id)?.fill(0); this.seeds.delete(id); }
  }

  /**
   * "Clear all data": every proof that was ever shared, and every removed one still being revoked, gets its revocation
   * record published once more, all at once. Nothing will republish them after the clear, so this is a last word for
   * contacts who check; proofs posted elsewhere (a Bluesky record, a Pubky file, a DNS record) are the person's to delete.
   */
  async revokeAll(): Promise<void> {
    this.ended = true;
    this.stop();
    const at = now();
    const last: Revocation[] = [
      ...this.revocations,
      ...this.proofs.filter(p => this.everShared(p)).map(p => ({
        id: proofId(p.binding), key: p.binding.key, seed: p.seed, revokedAt: at, expiresAt: Math.min(p.binding.expiresAt, p.verified.expiresAt ?? Infinity),
      })),
    ];
    await Promise.allSettled(last.map(r => this.publishRevocation(r)));
    this.stop();
  }

  /** Marked when shared; the chats' ledgers still count for a proof shared before the mark was kept. */
  private everShared(p: StoredIdentityProof): boolean {
    const id = proofId(p.binding);
    return !!p.shared || this.host.linkIds().some(l => this.host.ledger(l)?.shared.some(s => s.id === id));
  }

  /** Ends once every removal's revocation still on its way to the relays went or failed. */
  async published(): Promise<void> {
    await Promise.allSettled([...this.publishing]);
  }

  private async publishRevocation(r: Revocation): Promise<void> {
    if (!this.host.online()) { this.unpublished.add(r.id); return; }
    this.unpublished.delete(r.id);
    await this.host.publish(await this.seedOf(r.id, r.seed), [{ label: IDENTITY_REVOCATION_LABEL, value: identityRevocationValue(r.id, r.revokedAt) }]);
  }
  private async republish(): Promise<void> {
    const kept = (r: Revocation) => r.expiresAt + REVOCATION_KEPT_PAST_EXPIRY > now();
    if (!this.revocations.every(kept)) {
      for (const r of this.revocations) if (!kept(r)) { this.seeds.get(r.id)?.fill(0); this.seeds.delete(r.id); }
      await this.save((proofs, revocations) => [proofs, revocations.filter(kept)]);
    }
    for (const r of this.revocations.filter(r => r.expiresAt > now())) {
      if (!this.running) return;
      await this.publishRevocation(r).catch(() => {});
    }
  }
  /**
   * Looks up the contacts' proofs for a revocation (the Pkarr record only, not the provider): the ones standing, and the
   * ones withdrawn, which a removal also revokes. Not a proof already revoked, nor one past its expiry: its owner
   * publishes the revocation only until then. True when every lookup was answered: only then is its time noted.
   *
   * Each proof answered is noted in the lookup under way (`round`, kept across a restart): one cut short (a read that
   * failed, the relays' budget still held after its tries, the network gone, the app stopped) goes on later from the
   * proofs still to look up. Started again from the first, a few keys no relay answered cost every proof's read again.
   * It is written about once a minute (`ROUND_SAVE_MS`) and whenever the lookup ends without completing.
   *
   * One read every `REVOCATION_READ_GAP_MS`, the longest unread first: read back to back, the lookup took the relays'
   * whole background share for a minute, and every read past it was held back.
   */
  async checkRevocations(): Promise<boolean> {
    if (!this.host.online()) return false;
    // A lookup begun 12 h ago (or after the clock was set back) is not gone on with: every proof is due again.
    const at = Date.now();
    if (!this.round || at - this.round.startedAt >= REVOCATION_CHECK_MS || this.round.startedAt > at) {
      this.round = { startedAt: at, done: [] };
      // What an earlier lookup left (cut short, or the single record of an earlier version) goes, so parts never pile up.
      this.roundPart = 0;
      if (!this.ended) void transact([STORES.settings], stores => { this.dropRound(stores[STORES.settings]); }).catch(() => {});
    }
    const round = this.round, done = new Set(round.done);
    this.roundSavedAt = at;
    this.roundUnsaved = 0;
    const todo = this.host.linkIds().flatMap(linkId => (this.host.ledger(linkId)?.received ?? [])
      .filter(r => this.revocable(r) && !done.has(`${linkId}|${r.id}`)).map(r => ({ linkId, id: r.id })))
      .sort((a, b) => (this.lastRead.get(a.id) ?? 0) - (this.lastRead.get(b.id) ?? 0));
    let missed = false, wait = 0, complete = false;
    const stops = this.stops;
    try {
      for (const { linkId, id } of todo) {
        // The relays hold background reads past their minute's share: this one waits for it and goes again, as nobody
        // waits on the lookup. Still held after its tries, the relays are busy: the rest wait for the next try.
        for (let tries = 0; ; tries++) {
          if (wait > 0 && !await this.lookupPause(wait)) return false;
          if (this.ended || this.stops !== stops) return false;
          // The network went: the rest wait for it (`networkBack`), not each one counted a failed read.
          if (!this.host.online()) return false;
          this.reads.delete(id);
          await this.exchange(linkId)?.recheck(id, { revocationOnly: true }).catch(() => {});
          const read = this.reads.get(id);
          wait = typeof read === "number" ? read : REVOCATION_READ_GAP_MS;
          if (read === "failed") { missed = true; break; }
          if (typeof read !== "number") { round.done.push(`${linkId}|${id}`); this.noteRound(round); break; }
          if (tries >= BUDGET_TRIES) return false;
        }
      }
      complete = !missed;
    } finally {
      this.reads.clear();
      // Cut short (stopped, offline, a read failed or held back, an error): what was read since the last write is kept.
      if (!complete) this.saveRound(round);
    }
    // "Clear all data" came meanwhile: the profile it was for is gone, and its time must not land in the cleared one.
    if (this.ended || missed) return false;
    this.revocationsCheckedAt = Date.now();
    if (this.round === round) this.round = undefined;
    await transact([STORES.settings], stores => {
      stores[STORES.settings].put(this.revocationsCheckedAt, REVOCATIONS_CHECKED_AT);
      this.dropRound(stores[STORES.settings]);
    });
    return true;
  }
  /** The lookup under way as stored: its parts, and the single record of an earlier version. */
  private dropRound(settings: IDBObjectStore): void {
    settings.delete(REVOCATIONS_ROUND);
    settings.delete(REVOCATION_ROUND_PARTS_RANGE());
  }
  /** A proof read in the lookup under way: written a minute after the last write, or once `ROUND_SAVE_READS` wait (a clock set back writes too). */
  private noteRound(round: LookupRound): void {
    this.roundUnsaved++;
    const since = Date.now() - this.roundSavedAt;
    if (this.roundUnsaved >= ROUND_SAVE_READS || since >= ROUND_SAVE_MS || since < 0) this.saveRound(round);
  }
  /**
   * Not waited on: the writes keep their order, so the lookup's end (which deletes it) lands after. Each write is a new
   * part with only the proofs read since the last one: the whole list each time cost n²/40 entries a lookup (25 MB for
   * 3,000 proofs). Nothing new since the last write: nothing written.
   */
  private saveRound(round: LookupRound | undefined = this.round): void {
    if (!round || this.roundUnsaved === 0 || this.ended || this.round !== round) return;
    const part: LookupRound = { startedAt: round.startedAt, done: round.done.slice(round.done.length - this.roundUnsaved) };
    const key = revocationRoundPartKey(this.roundPart++);
    this.roundUnsaved = 0;
    this.roundSavedAt = Date.now();
    void transact([STORES.settings], stores => { stores[STORES.settings].put(part, key); }).catch(() => {});
  }
  /**
   * The contacts' proofs due for an automatic re-check (`autoRecheckDue`), the longest unchecked first, as many
   * at a time as keep up with them (`AUTO_RECHECK_SPREAD_TICKS`), one after the other a few seconds apart, and no more
   * an hour of a provider's than its `recheck.perHour`. A proof whose
   * record or key is gone shows unconfirmed with the reason, as after "Check again"; one whose server could not be reached (or a network that went away meanwhile) is left as it was and backs off.
   */
  async recheckDue(): Promise<void> {
    if (!this.host.online()) return;
    const t = now(), at = Date.now();
    const due: { linkId: string; r: ReceivedIdentity }[] = [];
    for (const linkId of this.host.linkIds()) {
      const { mine, theirs } = this.host.keys(linkId);
      for (const r of this.host.ledger(linkId)?.received ?? []) {
        const provider = this.providers().find(p => p.id === r.binding.provider);
        if (!autoRecheckDue(r, receivedIdentityStatus(r, theirs, mine, t), provider, t) || !this.revocable(r) || (this.recheckBackoff.get(`${linkId}|${r.id}`)?.until ?? 0) > at) continue;
        due.push({ linkId, r });
      }
    }
    let batch = Math.min(AUTO_RECHECK_MAX_BATCH, Math.max(AUTO_RECHECK_BATCH, Math.ceil(due.length / AUTO_RECHECK_SPREAD_TICKS)));
    let first = true;
    for (const { linkId, r } of due.sort((a, b) => a.r.checkedAt - b.r.checkedAt)) {
      if (batch === 0) return;
      // A provider whose server limits lookups per IP: past its hour's share, its proofs wait for a later time.
      const perHour = this.providers().find(p => p.id === r.binding.provider)?.recheck?.perHour;
      const recent = perHour === undefined ? undefined : (this.recheckedAt.get(r.binding.provider) ?? []).filter(t => t > Date.now() - 3_600_000 && t <= Date.now());
      if (recent && recent.length >= perHour!) continue;
      batch--;
      if (!first && !await this.recheckPause(AUTO_RECHECK_GAP_MS)) return;
      first = false;
      if (this.ended || !this.running || !this.host.online()) return;
      if (recent) this.recheckedAt.set(r.binding.provider, [...recent, Date.now()]);
      const key = `${linkId}|${r.id}`;
      try {
        await this.exchange(linkId)?.recheck(r.id, { keepUnavailable: true });
        this.recheckBackoff.delete(key);
      } catch {
        const failures = (this.recheckBackoff.get(key)?.failures ?? 0) + 1;
        this.recheckBackoff.set(key, { failures, until: Date.now() + Math.min(AUTO_RECHECK_BACKOFF_MS * 2 ** (failures - 1), AUTO_RECHECK_AFTER_S * 1000) });
      }
    }
  }
  /** The automatic re-check's wait between two checks: false when `stop` ended it. */
  private recheckPause(ms: number): Promise<boolean> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.timers = this.timers.filter(t => t !== timer); this.wakeRecheck = undefined; resolve(true); }, ms);
      this.timers.push(timer);
      this.wakeRecheck = () => { clearTimeout(timer); this.wakeRecheck = undefined; resolve(false); };
    });
  }
  /** Every chat's challenges whose window ended unanswered, and their verifying lines (`IdentityExchange.expire`). */
  async expireChallenges(): Promise<void> {
    for (const linkId of this.host.linkIds()) {
      if (this.ended || !this.running) return;
      if (this.host.ledger(linkId)?.challenges.length) await this.exchange(linkId)?.expire().catch(() => {});
    }
  }
  /** The 12 h lookup's wait between two reads, or for the budget: false when `stop` ended it. */
  private lookupPause(ms: number): Promise<boolean> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.timers = this.timers.filter(t => t !== timer); this.wakeLookup = undefined; resolve(true); }, ms);
      this.timers.push(timer);
      this.wakeLookup = () => { clearTimeout(timer); this.wakeLookup = undefined; resolve(false); };
    });
  }
  private revocable(r: ReceivedIdentity): boolean {
    return r.status !== "revoked" && Math.min(r.binding.expiresAt, r.verified.expiresAt ?? Infinity) > now();
  }
  /**
   * A proof the contact just withdrew: looked up for its revocation a few times (`WITHDRAWN_REVOCATION_TRIES_MS`). Kept
   * (`WITHDRAWN_LOOKUPS`) until they end, so a stop before then has them start over at the next start, not wait 12 h.
   */
  private afterWithdrawal(linkId: string, id: string): void {
    const key = `${linkId}|${id}`, run = {}, stops = this.stops;
    this.withdrawalRuns.set(key, run);
    if (!this.withdrawnLookups.has(key)) { this.withdrawnLookups.add(key); this.saveWithdrawnLookups(); }
    // A stop since keeps it for the next start; a newer withdraw of the same proof has its own run.
    const current = () => this.stops === stops && this.withdrawalRuns.get(key) === run;
    const end = () => {
      this.withdrawalRuns.delete(key);
      if (this.withdrawnLookups.delete(key)) this.saveWithdrawnLookups();
    };
    const next = ([wait, ...rest]: readonly number[]) => {
      if (wait === undefined) return end();
      const timer = setTimeout(() => {
        this.timers = this.timers.filter(t => t !== timer);
        if (!current()) return;
        const r = this.host.ledger(linkId)?.received.find(x => x.id === id);
        if (!r || r.status !== "withdrawn" || !this.revocable(r)) return end();
        void (async () => {
          const found = this.host.online() ? await this.exchange(linkId)?.recheck(id, { revocationOnly: true }).catch(() => undefined) : undefined;
          if (!current()) return;
          if (found?.status === "revoked") end(); else next(rest);
        })();
      }, wait);
      this.timers.push(timer);
    };
    next(WITHDRAWN_REVOCATION_TRIES_MS);
  }
  /** Not waited on, as `saveRound`: the writes keep their order. */
  private saveWithdrawnLookups(): void {
    if (this.ended) return;
    const keys = [...this.withdrawnLookups];
    void transact([STORES.settings], stores => { stores[STORES.settings].put(keys, WITHDRAWN_LOOKUPS); }).catch(() => {});
  }

  /** Every engine state builds these: each chat's ledger is read once for all the proofs, not once per proof. */
  views(): IdentityProofView[] {
    const sharedWith = this.sharedWith();
    return this.proofs.map(p => this.viewOf(p, sharedWith));
  }
  /**
   * The profile's proofs as the DID and the public profiles read them, at every emit: no chat's ledger is read (`views`
   * counts the chats each is shared in). Built from `views`, every emit went over every chat once per identity the DID
   * lists, twice: ~50 ms at 2,000 chats with 32 listed.
   */
  own(): { id: string; provider: string; subject: string; expiresAt: number; publicUri?: string }[] {
    return this.proofs.map(p => {
      const publicUri = this.publicUri(p);
      return { id: proofId(p.binding), provider: p.binding.provider, subject: p.verified.subject,
        expiresAt: Math.min(p.binding.expiresAt, p.verified.expiresAt ?? Infinity), ...(publicUri ? { publicUri } : {}) };
    });
  }
  /** The subjects of the profile's own proofs of one provider, without building their views (no chat's ledger is read). */
  subjects(provider: string): string[] {
    return this.proofs.filter(p => p.binding.provider === provider).map(p => p.binding.subject);
  }
  /** By proof id, the chats it is shared in (not withdrawn, nor rejected by the contact). */
  private sharedWith(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const l of this.host.linkIds()) {
      const ids = new Set<string>();
      for (const s of this.host.ledger(l)?.shared ?? []) if (s.status !== "withdrawn" && s.status !== "withdrawal-pending" && s.status !== "rejected") ids.add(s.id);
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }
  private viewOf(p: StoredIdentityProof, shared = this.sharedWith()): IdentityProofView {
    const id = proofId(p.binding);
    const sharedWith = shared.get(id) ?? 0;
    const publicUri = this.publicUri(p);
    const expiresAt = Math.min(p.binding.expiresAt, p.verified.expiresAt ?? Infinity);
    const publicProfile = expiresAt > now() ? this.host.publicProfile?.(p.binding.provider, p.verified.subject) : undefined;
    return { id, provider: p.binding.provider, subject: p.binding.subject, key: p.binding.key, verified: p.verified,
      issuedAt: p.binding.issuedAt, expiresAt, createdAt: p.createdAt, sharedWith, evidence: p.evidence,
      ...(publicUri ? { publicUri } : {}), ...(publicProfile ? { publicProfile } : {}) };
  }

  /** What the profile's public DID would list for this identity: the provider's URI for the verified subject, if well formed. */
  private publicUri(p: StoredIdentityProof): string | undefined {
    try {
      const uri = this.providers().find(x => x.id === p.binding.provider)?.publicUri?.(p.verified.subject);
      return uri && /^[A-Za-z][A-Za-z0-9+.-]*:[^\s,;]+$/.test(uri) ? uri : undefined;
    } catch {
      return undefined;
    }
  }

  // -- per chat ----------------------------------------------------------------------------------

  private exchange(linkId: string): IdentityExchange | undefined {
    if (!this.host.ledger(linkId)) return undefined;
    let x = this.exchanges.get(linkId);
    if (!x) {
      x = new IdentityExchange({
        scope: () => { const c = this.host.channel(linkId); if (!c) throw new Error("Connect to this contact first"); return c.scope(); },
        send: frame => { const c = this.host.channel(linkId); if (!c) throw new Error("Connect to this contact first"); c.send(frame); },
        storage: {
          read: () => this.host.ledger(linkId) ?? emptyIdentityLedger(),
          update: async change => { await this.host.updateLedger(linkId, change); this.host.emit(linkId); },
        },
        providers: () => this.providers().map(p => p.id),
        localProof: id => this.local(id),
        verify: this.verifyContact,
        revoked: this.revoked,
        onError: error => { this.errors.set(linkId, error); this.host.emit(linkId); },
      });
      this.exchanges.set(linkId, x);
    }
    return x;
  }

  share({ linkId, id }: { linkId: string; id: string }): Promise<void> {
    return this.inTurn(id, () => this.shareNow(linkId, id));
  }
  private async shareNow(linkId: string, id: string): Promise<void> {
    const x = this.exchange(linkId);
    if (!x) throw new Error("Identities can be shared in paired chats only");
    const p = this.proofs.find(q => proofId(q.binding) === id);
    if (!p) throw new Error("That identity is no longer in your profile");
    if (Math.min(p.binding.expiresAt, p.verified.expiresAt ?? Infinity) <= now())
      throw new Error("This identity has expired. Make a new proof in your profile.");
    this.errors.delete(linkId);
    // Noted before it can leave the device: the chat's ledger goes if the chat is deleted, the contact's copy does not.
    if (!p.shared) await this.save((proofs, revocations) => [proofs.map(q => proofId(q.binding) === id ? { ...q, shared: true as const } : q), revocations]);
    await x.share(id, !!this.host.channel(linkId));
  }
  /** In the proof's turn: a share still under way had not named it in the chat yet, and went out after this found nothing. */
  withdraw({ linkId, id }: { linkId: string; id: string }): Promise<void> {
    return this.inTurn(id, async () => { await this.exchange(linkId)?.withdraw(id, !!this.host.channel(linkId)); });
  }
  /** The contact's proof, checked again: its revocation record, then the provider's own check. */
  async recheck({ linkId, id }: { linkId: string; id: string }): Promise<void> {
    if (!this.host.online()) throw new Error("Offline: turn the network on to check again");
    await this.exchange(linkId)?.recheck(id);
  }
  /** Only on the person's request: the provider's public name/picture for a verified identity. */
  async lookupDisplay({ linkId, id }: { linkId: string; id: string }): Promise<void> {
    if (!this.host.online()) throw new Error("Offline: turn the network on first");
    const r = this.host.ledger(linkId)?.received.find(x => x.id === id);
    const provider = r && this.providers().find(p => p.id === r.binding.provider);
    if (!r || !provider?.lookupDisplay) throw new Error("No public profile for this identity");
    const found = await provider.lookupDisplay(r.verified.subject, { signal: AbortSignal.timeout(15_000) });
    if (!found) throw new Error("No public profile found");
    // Held to the rule a proof's own display is (no hidden or direction-changing characters in its name).
    const display = boundIdentityDisplay(found);
    await this.host.updateLedger(linkId, l => ({ ...l, received: l.received.map(x => x.id === id && x.verified.subject === r.verified.subject ? { ...x, display } : x) }));
    this.host.emit(linkId);
  }

  async frame(linkId: string, frame: Record<string, unknown>): Promise<void> {
    const x = this.exchange(linkId);
    if (!x) return;
    // A proof withdrawn now, or one whose check ends after its owner withdrew it (`idp-present`), gets its revocation lookups.
    const id = frame.t === "idp-withdraw" && typeof frame.id === "string" ? frame.id
      : frame.t === "idp-present" && isIdentityBinding(frame.binding) ? identityStatement(frame.binding).id : undefined;
    const withdrawn = () => !!id && !!this.host.ledger(linkId)?.received.some(r => r.id === id && r.status === "withdrawn");
    // A withdraw that marks a presentation still in its check withdrawn (`challenge.withdrawn`) counts too: the
    // record kept from an earlier withdraw already reads withdrawn, and that check's own frame read it so on arrival.
    const checking = () => frame.t === "idp-withdraw" && !!this.host.ledger(linkId)?.challenges.some(c => c.id === id && !c.withdrawn);
    const before = withdrawn() && !checking();
    // The contact's hello changes nothing stored, only what this chat's view says the contact verifies: that view alone is
    // built again. An emit has the DID and the public profiles look over every chat's proofs (~2 ms at 2,000 chats), and
    // each contact says hello on each connection.
    const said = frame.t === "idp-hello" ? String(x.contactProviders) : undefined;
    const handled = x.receive(frame).then(() => {
      if (id && !before && withdrawn()) this.afterWithdrawal(linkId, id);
      if (said !== undefined && String(x.contactProviders) !== said) {
        if (this.host.redraw) this.host.redraw(linkId); else this.host.emit(linkId);
      }
    });
    // A presentation's check waits on a host the contact chose (up to 30 s): it is not waited for here, so the
    // contact's texts, pings and other frames go on meanwhile. Its outcome is written and sent when it ends.
    if (frame.t === "idp-present") void handled.catch(() => {});
    else await handled;
  }
  ready(linkId: string): void {
    const channel = this.host.channel(linkId);
    if (!channel) return;
    try {
      const { session } = channel.scope();
      if (this.greeted.get(linkId) === session) return;
      // A new session with no close before it: what went on the old one is gone, as after a close. A share made
      // meanwhile waited there for a resend a minute later, and one its dead channel refused for the next connection.
      // Only what the contact said it verifies stays (a contact's reloaded app says it again).
      if (this.greeted.has(linkId)) this.exchanges.get(linkId)?.stop(true);
      this.exchange(linkId)?.ready();
      this.greeted.set(linkId, session);
    } catch { /* the channel closed again */ }
  }
  closed(linkId: string): void {
    this.greeted.delete(linkId);
    this.exchanges.get(linkId)?.stop();
  }
  forget(linkId: string): void {
    this.greeted.delete(linkId);
    this.exchanges.get(linkId)?.stop();
    this.exchanges.delete(linkId);
    this.errors.delete(linkId);
    this.redrawAt(linkId, undefined);
  }

  /** Has the chat's view built again at `at` (s): nothing stored changes when a proof expires, so nothing else would. */
  private redrawAt(linkId: string, at: number | undefined): void {
    const armed = this.redrawTimers.get(linkId);
    if (armed?.at === at) return;
    if (armed) clearTimeout(armed.timer);
    this.redrawTimers.delete(linkId);
    if (at === undefined || !this.host.redraw) return;
    const timer = setTimeout(() => {
      this.redrawTimers.delete(linkId);
      if (at * 1000 > Date.now()) this.redrawAt(linkId, at);
      else this.host.redraw?.(linkId);
    }, Math.min(at * 1000 - Date.now(), MAX_TIMER_MS));
    this.redrawTimers.set(linkId, { at, timer });
  }

  linkView(linkId: string, supported: boolean): LinkIdentitiesView | undefined {
    const ledger = this.host.ledger(linkId);
    if (!ledger) return undefined;
    const { mine, theirs } = this.host.keys(linkId);
    const t = now();
    // The soonest a proof shown expires or its re-check falls due: the view is built again then.
    let next = Infinity;
    const view: LinkIdentitiesView = {
      support: supported,
      contactProviders: supported ? this.exchanges.get(linkId)?.contactProviders?.slice() : undefined,
      shared: ledger.shared.map(ownRefusal),
      received: ledger.received.map(r => {
        const provider = this.providers().find(p => p.id === r.binding.provider);
        const status = receivedIdentityStatus(r, theirs, mine, t);
        const ends = Math.min(r.binding.expiresAt, r.verified.expiresAt ?? Infinity);
        if ((status === "verified" || status === "unconfirmed") && ends > t) next = Math.min(next, ends);
        // When `recheckDue` turns true (`autoRecheckDue`): only a verified or unconfirmed proof's ever does.
        const live = status === "verified" || status === "unconfirmed";
        const due = provider?.recheck && live && r.checkedAt <= t ? r.checkedAt + Math.max(provider.recheck.afterSeconds, AUTO_RECHECK_AFTER_S) : Infinity;
        if (due > t) next = Math.min(next, due);
        const publicProfile = status === "verified" ? this.host.publicProfile?.(r.binding.provider, r.verified.subject) : undefined;
        // A check stored while this device's clock ran ahead reads as done now, not at that future date.
        return { id: r.id, provider: r.binding.provider, subject: r.verified.subject, verified: r.verified, display: r.display,
          status, issuedAt: r.binding.issuedAt, verifiedAt: Math.min(r.verifiedAt, t), checkedAt: Math.min(r.checkedAt, t),
          expiresAt: Math.min(r.binding.expiresAt, r.verified.expiresAt ?? Infinity), error: r.error,
          recheckDue: autoRecheckDue(r, status, provider, t),
          ...(publicProfile ? { publicProfile } : {}) };
      }),
      error: this.errors.get(linkId),
    };
    this.redrawAt(linkId, next === Infinity ? undefined : next);
    return view;
  }
}
