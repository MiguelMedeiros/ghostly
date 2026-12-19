import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64Url, isZ32Key, randomBytes, toBase64Url, utf8Encode } from "./bytes";
import { sinceRepeat, waitLeft } from "./clockStep";
import { identityFromSeed, publicKeyFromZ32, sign, verify } from "./identity";
import { applyIdentityEvent, type IdentityTimelineEntry, type IdentityTimelineEvent } from "./identityTimeline";
import { hasVisible, stripHidden } from "./text";

/**
 * Identity proofs (WISP 300), provider-agnostic half.
 *
 * A proof is made once per profile: the external identity (a Nostr key, a domain, an SSH key, an
 * OpenID Connect account…) signs or attests the canonical **statement** below, which authorizes a
 * fresh Ed25519 **proof key** that only this profile holds. Sharing it with a contact is then a
 * challenge-response on that contact's authenticated paired channel: the contact sends a fresh nonce,
 * the proof key signs a **presentation** binding the proof to both participation keys, the
 * conversation, the session and that nonce. A copy replayed to anyone else fails: wrong audience,
 * unknown nonce, and nobody else has the proof key.
 *
 * Providers (browser side, `packages/browser/src/proofs/`) only know how to produce and check the
 * evidence over the statement bytes; everything here is shared, so every provider signs the same bytes.
 */

export const IDENTITY_PROOF_CAPABILITY = "identity-proof/1";
/** Domain separation: the first words of every statement. */
export const IDENTITY_STATEMENT_PREFIX = "Ghostly identity proof v1";
/** No binding is valid for longer than this, whatever the provider allows. */
export const IDENTITY_MAX_VALIDITY = 400 * 86_400;
/** A binding issued this far in the future is refused (seconds of clock disagreement tolerated). */
export const IDENTITY_CLOCK_SKEW = 300;
/** A contact's challenge must be answered within this many seconds. */
export const IDENTITY_CHALLENGE_WINDOW = 300;
/** Evidence, serialized as JSON, is at most this many characters. */
export const IDENTITY_MAX_EVIDENCE = 16 * 1024;
/** A whole `idp-*` frame, serialized. */
export const IDENTITY_MAX_FRAME = 32 * 1024;
/** Unanswered challenges a verifier keeps per conversation. */
const MAX_CHALLENGES = 8;
/**
 * A challenge still open at `now` (seconds): a presentation for it is still taken. One dated after now was saved before
 * the device clock went back: it has ended (`waitLeft`), or it would stay open for the whole step, also across a restart.
 */
const liveAt = (c: { issuedAt: number }, now: number) => waitLeft(c.issuedAt, IDENTITY_CHALLENGE_WINDOW, now) > 0;
/**
 * Proofs a verifier keeps from one contact. A newer proof of the same identity replaces the older one, and one no longer
 * standing (withdrawn, revoked, expired) gives its place to a new one; past that a presentation is refused before it is
 * checked, so a contact cannot make this side store, re-send to its pages and look up its proofs without end.
 */
export const IDENTITY_MAX_RECEIVED = 16;
/** `idp-*` frames a paired session reads from the contact per `IDENTITY_FRAME_WINDOW_MS`; the rest are dropped unread. */
export const IDENTITY_FRAME_LIMIT = 40;
export const IDENTITY_FRAME_WINDOW_MS = 60_000;
/**
 * `idp-*` frames this side sends a contact per `IDENTITY_SEND_WINDOW_MS`, so that the person's own shares and stops fit
 * the contact's per-chat limits above and none is dropped unread there. Lower than the contact's count over a longer
 * window: frames can arrive closer together than they left.
 */
export const IDENTITY_SEND_LIMIT = IDENTITY_FRAME_LIMIT - 4;
export const IDENTITY_SEND_WINDOW_MS = IDENTITY_FRAME_WINDOW_MS + 10_000;
/**
 * A request or withdraw the contact did not answer is sent again after this (ms), twice as long each time, at most
 * `IDENTITY_RESENDS` times a connection; past that it waits for the next one, as before.
 */
export const IDENTITY_RESEND_MS = 60_000;
export const IDENTITY_RESENDS = 4;
/**
 * A proof this side holds verified, presented again with the same evidence between the same keys, is answered from that
 * check while it is younger than this (seconds): the contact chooses how often it presents, and each check costs this
 * device a provider lookup (a forge's per-IP quota, a DNS query, a contact's server) and a Pkarr read. An hour keeps an
 * answer as fresh as a re-share can expect; past it, and between, the daily re-check (or Check again) asks the provider.
 */
export const IDENTITY_REUSE_CHECK_S = 3600;
/**
 * Presentations a verifier checks with their provider per contact in an hour; past it the contact is told the check
 * could not run. Room for every proof it may keep (`IDENTITY_MAX_RECEIVED`) and a few retries: a contact making fresh
 * proofs cannot spend a forge's per-IP quota (GitHub: 60 an hour) for every chat and app on this network.
 */
export const IDENTITY_MAX_CHECKS_PER_HOUR = 20;

export const IDENTITY_PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Printable ASCII without spaces, so the statement can be built but never needs parsing. */
export const IDENTITY_SUBJECT = /^[\x21-\x7e]{1,512}$/;
const BINDING_NONCE = /^[A-Za-z0-9_-]{22}$/;
const CHALLENGE_NONCE = /^[A-Za-z0-9_-]{43}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;

/** What the external identity signs, as fields. `key` is the proof key (z-base-32 Ed25519). */
export interface IdentityBinding {
  v: 1;
  provider: string;
  subject: string;
  key: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

/** A binding with its exact bytes. Providers sign `text` (UTF-8 `bytes`) and never rebuild it. */
export interface IdentityStatement {
  binding: IdentityBinding;
  text: string;
  bytes: Uint8Array;
  /** SHA-256 of `bytes`, lowercase hex: the proof's id everywhere (storage, frames, OIDC nonce input). */
  id: string;
}

/** What a provider's `verify` established. Stored by the verifier with the evidence. */
export interface VerifiedIdentity {
  /** The identity that was proven, canonical. Self-custodied providers: exactly `binding.subject`. */
  subject: string;
  /** How it was checked, for people: "Nostr signature (BIP-340)", "ID token signed by accounts.google.com". */
  source: string;
  /** Provider-attested only: who vouches for `subject` (an issuer host). */
  attester?: string;
  /** Earlier than the binding's own expiry when the evidence says so (a key or certificate expiring). */
  expiresAt?: number;
  /** Optional name/picture carried by the evidence itself, with where it came from. */
  display?: IdentityDisplay;
}

export interface IdentityDisplay {
  name?: string;
  /** A sanitized `data:image/…` URL, never a remote one. */
  avatar?: string;
  /** Where the person can see the identity (a profile page), https only. */
  url?: string;
  /** Where name/picture came from: "Nostr kind-0 metadata (self-described)". */
  source: string;
  fetchedAt: number;
}

export interface IdentityScope { subject: string; audience: string; context: string; session: string }

/**
 * Early revocation: the proof key publishes, under its own Pkarr key, a TXT record naming the proof it
 * revokes. Anyone holding a copy can look it up by the key in the binding; nothing else is published,
 * and the key is random, so the record says nothing about the identity or its contacts.
 */
export const IDENTITY_REVOCATION_LABEL = "_ghostly-revoked";
export const identityRevocationValue = (id: string, at: number) => `v=1;id=${id};at=${at}`;
/** True when these records (resolved and signature-checked under the proof key) revoke proof `id`. */
export function revokesIdentity(records: { label: string; value: string }[], id: string): boolean {
  return records.some(r => r.label === IDENTITY_REVOCATION_LABEL && new RegExp(`^v=1;id=${id};at=\\d{1,12}$`).test(r.value));
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

export function isIdentityBinding(value: unknown): value is IdentityBinding {
  const b = value as IdentityBinding;
  return !!b && typeof b === "object" && !Array.isArray(b) &&
    Object.keys(b).sort().join(",") === "expiresAt,issuedAt,key,nonce,provider,subject,v" && b.v === 1 &&
    typeof b.provider === "string" && IDENTITY_PROVIDER_ID.test(b.provider) &&
    typeof b.subject === "string" && IDENTITY_SUBJECT.test(b.subject) &&
    isZ32Key(b.key) && typeof b.nonce === "string" && BINDING_NONCE.test(b.nonce) &&
    isInt(b.issuedAt) && isInt(b.expiresAt) && b.expiresAt > b.issuedAt && b.expiresAt - b.issuedAt <= IDENTITY_MAX_VALIDITY &&
    // ISO dates in the text need years 1970–9999.
    b.expiresAt < 253_402_300_800;
}

/**
 * The canonical statement, one line, so it survives every tool and clipboard (no line-ending
 * ambiguity). Every field is space-free and the order is fixed, so the text is injective.
 */
export function identityStatementText(b: IdentityBinding): string {
  if (!isIdentityBinding(b)) throw new Error("Invalid identity binding");
  return `${IDENTITY_STATEMENT_PREFIX}: I control ${b.provider}:${b.subject} and authorize the Ghostly key ${b.key} ` +
    `to present it to contacts I choose, from ${iso(b.issuedAt)} until ${iso(b.expiresAt)}. Nonce: ${b.nonce}`;
}

export function identityStatement(binding: IdentityBinding): IdentityStatement {
  const text = identityStatementText(binding);
  const bytes = utf8Encode(text);
  return { binding: { ...binding }, text, bytes, id: hex(sha256(bytes)) };
}

/** A new binding and the seed of its proof key. The seed stays in this profile; never share it. */
export function newIdentityBinding(options: { provider: string; subject: string; validitySeconds: number; now?: number }): { binding: IdentityBinding; seed: Uint8Array } {
  const issuedAt = options.now ?? nowSeconds();
  const seed = randomBytes(32);
  const binding: IdentityBinding = { v: 1, provider: options.provider, subject: options.subject,
    key: identityFromSeed(seed).pubKeyZ32, issuedAt, expiresAt: issuedAt + options.validitySeconds, nonce: toBase64Url(randomBytes(16)) };
  if (!isIdentityBinding(binding)) { seed.fill(0); throw new Error("Invalid identity provider, subject or validity"); }
  return { binding, seed };
}

/** Bytes the proof key signs for one contact. `scope` is the presenter's view (subject = presenter). */
export function identityPresentationBytes(proofId: string, scope: IdentityScope, nonce: string, issuedAt: number): Uint8Array {
  return utf8Encode(JSON.stringify(["ghostly-identity-presentation", 1, proofId, scope.subject, scope.audience, scope.context, scope.session, nonce, issuedAt]));
}

export function signIdentityPresentation(seed: Uint8Array, proofId: string, scope: IdentityScope, nonce: string, issuedAt: number): string {
  return toBase64Url(sign(identityPresentationBytes(proofId, scope, nonce, issuedAt), seed));
}

export function verifyIdentityPresentation(key: string, sig: string, proofId: string, scope: IdentityScope, nonce: string, issuedAt: number): boolean {
  if (typeof sig !== "string" || !SIG.test(sig) || !isZ32Key(key)) return false;
  return verify(fromBase64Url(sig), identityPresentationBytes(proofId, scope, nonce, issuedAt), publicKeyFromZ32(key));
}

const clean = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  // One line of plain text, as a nickname: no control, format, bidi or line-separator character from peer-supplied text.
  const text = stripHidden(value).trim();
  return text && hasVisible(text) ? text.slice(0, max) : undefined;
};

/**
 * Room for a line that names a domain (up to 253 characters) once or twice: a How line or a reason cut inside the name
 * names a record that does not exist, and the app no longer knows the reason to say it in the person's language.
 */
const SOURCE_MAX = 640;
const ERROR_MAX = 512;

/** Bounds a provider's result so a buggy provider cannot store or show arbitrary data. */
export function boundVerifiedIdentity(v: VerifiedIdentity): VerifiedIdentity {
  if (!v || typeof v.subject !== "string" || !IDENTITY_SUBJECT.test(v.subject)) throw new Error("Provider returned an invalid subject");
  const source = clean(v.source, SOURCE_MAX);
  if (!source) throw new Error("Provider did not say how it verified");
  const out: VerifiedIdentity = { subject: v.subject, source };
  const attester = clean(v.attester, 253);
  if (attester) out.attester = attester;
  if (v.expiresAt !== undefined) { if (!isInt(v.expiresAt)) throw new Error("Provider returned an invalid expiry"); out.expiresAt = v.expiresAt; }
  if (v.display) out.display = boundIdentityDisplay(v.display);
  return out;
}

/** Bounds a provider's public name/picture (from a proof or `lookupDisplay`): a name with nothing visible left is dropped. */
export function boundIdentityDisplay(d: IdentityDisplay): IdentityDisplay {
  const display: IdentityDisplay = { source: clean(d.source, 120) ?? "Self-described", fetchedAt: isInt(d.fetchedAt) ? d.fetchedAt : nowSeconds() };
  const name = clean(d.name, 64);
  if (name) display.name = name;
  if (typeof d.avatar === "string" && d.avatar.length <= 48 * 1024 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(d.avatar)) display.avatar = d.avatar;
  if (typeof d.url === "string" && d.url.length <= 512) { try { const u = new URL(d.url); if (u.protocol === "https:" && !u.username && !u.password) display.url = u.href; } catch { /* dropped */ } }
  return display;
}

// ---------------------------------------------------------------------------------------------
// Per-conversation exchange

/** Sharer side, one per proof shared in this conversation. */
export interface SharedIdentity {
  id: string;
  provider: string;
  subject: string;
  /**
   * The identity the contact keeps it under (the provider's verified subject: an OIDC binding names the issuer, its
   * account is the issuer and `sub`). Absent in older ledgers.
   */
  account?: string;
  /** queued: the person chose to share, the contact is not connected yet. */
  status: "queued" | "pending" | "accepted" | "rejected" | "withdrawal-pending" | "withdrawn";
  /**
   * Shared again while the contact may still hold an earlier presentation of it (one not withdrawn): a stop before the
   * new share went still tells the contact.
   */
  held?: true;
  /** Seconds. When the status last changed. */
  at: number;
  error?: string;
}

/** Verifier side: a contact's proof as this app checked it. */
export interface ReceivedIdentity {
  id: string;
  binding: IdentityBinding;
  evidence: unknown;
  verified: VerifiedIdentity;
  /** The participation keys it was presented between (presenter, then this side). */
  presenter: string;
  audience: string;
  context: string;
  verifiedAt: number;
  checkedAt: number;
  /**
   * unconfirmed: a re-check failed (the domain record is gone, the account cannot be confirmed).
   * revoked: its proof key published a revocation (the person removed it from their profile).
   */
  status: "verified" | "withdrawn" | "unconfirmed" | "revoked";
  error?: string;
  /** A name/picture looked up on the person's request (Nostr kind-0), with its source. */
  display?: IdentityDisplay;
}

/** `id`: the proof the request named, kept here only (never sent) so the timeline can settle its entry.
 * `withdrawn`: its owner withdrew that proof while this side was checking its presentation. */
export interface IdentityChallenge { nonce: string; issuedAt: number; provider: string; id?: string; withdrawn?: true }

export interface IdentityLedger {
  challenges: IdentityChallenge[];
  shared: SharedIdentity[];
  received: ReceivedIdentity[];
  /** What the chat's timeline shows of this exchange (identityTimeline.ts). Local only; absent in older ledgers. */
  timeline?: IdentityTimelineEntry[];
}
export const emptyIdentityLedger = (): IdentityLedger => ({ challenges: [], shared: [], received: [] });

/** `account`: the subject its provider verified (`VerifiedIdentity.subject`); the binding's subject when not given. */
export interface LocalIdentityProof { statement: IdentityStatement; evidence: unknown; seed: Uint8Array; account?: string }

export interface IdentityExchangeOptions {
  /** This side's view of the authenticated channel; throws when there is none. */
  scope(): IdentityScope;
  send(frame: object): void;
  storage: { read(): IdentityLedger; update(change: (ledger: IdentityLedger) => IdentityLedger): Promise<void> };
  /** Providers this app can verify. */
  providers(): readonly string[];
  /** A proof of this profile, by id; undefined once removed. */
  localProof(id: string): LocalIdentityProof | undefined | Promise<LocalIdentityProof | undefined>;
  /** Parses and checks untrusted evidence for a statement (the registry's `verifyIdentity`). */
  verify(statement: IdentityStatement, evidence: unknown): Promise<VerifiedIdentity>;
  /** Looks up the proof key's revocation record. Resolves false when there is none or it cannot be read. */
  revoked?(statement: IdentityStatement): Promise<boolean>;
  now?(): number;
  onError?(error: string): void;
  /**
   * Off: every frame goes at once and nothing unanswered is sent again in a connection (for tests that play a contact
   * sending past the limits). On by default: `IDENTITY_SEND_LIMIT`, `IDENTITY_RESEND_MS`.
   */
  paced?: boolean;
}

export type IdentityStatus = "verified" | "expired" | "withdrawn" | "revoked" | "unconfirmed" | "previous-key";

/** What the verifier should show for a received proof right now. */
export function receivedIdentityStatus(r: ReceivedIdentity, presenter: string | undefined, audience: string | undefined, now = nowSeconds()): IdentityStatus {
  if (r.presenter !== presenter || r.audience !== audience) return "previous-key";
  if (r.status === "withdrawn") return "withdrawn";
  if (r.status === "revoked") return "revoked";
  if (Math.min(r.binding.expiresAt, r.verified.expiresAt ?? Infinity) <= now) return "expired";
  return r.status === "unconfirmed" ? "unconfirmed" : "verified";
}

const standing = (r: ReceivedIdentity, now: number) =>
  r.status !== "withdrawn" && r.status !== "revoked" && Math.min(r.binding.expiresAt, r.verified.expiresAt ?? Infinity) > now;
/**
 * `received` with room for one more proof: `replaced` (the older proof of the same identity) dropped, then the oldest ones
 * no longer standing; undefined when every place is still taken.
 */
function receivedWithRoom(received: ReceivedIdentity[], id: string, replaced: (r: ReceivedIdentity) => boolean, now: number): ReceivedIdentity[] | undefined {
  const kept = received.filter(r => r.id !== id && !replaced(r));
  const gone = kept.filter(r => !standing(r, now)).sort((a, b) => a.verifiedAt - b.verifiedAt);
  const drop = new Set(gone.slice(0, Math.max(0, kept.length - IDENTITY_MAX_RECEIVED + 1)));
  const out = kept.filter(r => !drop.has(r));
  return out.length < IDENTITY_MAX_RECEIVED ? out : undefined;
}

const REVOKED = "Its owner revoked this proof";
/** Revoked is final: a later lookup that fails or finds nothing (the relays forgot it) does not undo it. */
const revokedHere = (received: ReceivedIdentity[], id: string) => received.some(r => r.id === id && r.status === "revoked");

const shortError = (e: unknown) => clean(e instanceof Error ? e.message : String(e), ERROR_MAX) ?? "Invalid proof";

/**
 * A check this side could not finish because of what its own network did: a host it refused to contact, a server
 * that did not answer or answered an error. The message is for this side only. The contact is told the proof could
 * not be checked, never which host, address or status was seen, so a proof cannot make a contact's app report on
 * the network it sits in.
 */
export class IdentityCheckUnavailable extends Error {
  constructor(message: string) { super(message); this.name = "IdentityCheckUnavailable"; }
}

/** What the contact is told when the check failed with an IdentityCheckUnavailable. */
export const IDENTITY_CHECK_UNAVAILABLE = "Your contact's app could not check it. Try again later.";

const TOO_MANY_RECEIVED = "Your contact keeps too many identities from you already";

const NEWER_HELD = "Your contact keeps a newer proof of this identity from you";

const peerError = (e: unknown) => e instanceof IdentityCheckUnavailable ? IDENTITY_CHECK_UNAVAILABLE : shortError(e);

const UNSUPPORTED_KIND = "Your contact's app cannot verify this kind of identity yet";
const NOT_IN_PROFILE = "That identity is no longer in your profile";
const CONTACT_REFUSED = "Your contact could not verify it";
const EXPIRED = "The proof has expired";
/** The refusals a contact's app writes itself (onRequest, onPresent): the only words of its `idp-result` kept as they came. */
const CONTACT_REFUSALS = new Set([UNSUPPORTED_KIND, IDENTITY_CHECK_UNAVAILABLE, TOO_MANY_RECEIVED, REVOKED, EXPIRED, NEWER_HELD]);

/**
 * Why a share of mine was not accepted, as this app may say it under my identity: one of the refusals above or my own
 * app's line; else nothing past "not verified". Any other words came from the contact (a ledger kept before this check)
 * and would read as this app's own notice.
 */
export const identityRefusal = (error: unknown): string | undefined =>
  typeof error === "string" && (CONTACT_REFUSALS.has(error) || error === NOT_IN_PROFILE) ? error : undefined;

/**
 * The `idp-*` exchange of one conversation. Frames (all JSON, additive, over the paired channel,
 * only when both offers carry `identity-proof/1`):
 *
 *   idp-hello     {providers}                      each side, when the channel is ready
 *   idp-request   {id, provider}                   sharer → verifier: "give me a challenge for this proof"
 *   idp-challenge {id, nonce, issuedAt}            verifier, after saving the nonce
 *   idp-present   {nonce, issuedAt, binding, evidence, sig}
 *   idp-result    {id, ok, error?}                 verifier, after saving the outcome
 *   idp-withdraw  {id} / idp-withdrawn {id}
 */
export class IdentityExchange {
  private peerProviders: readonly string[] | undefined;
  private requested = new Set<string>();
  /** The nonces of the presentations in their provider's check now. */
  private checking = new Set<string>();
  /**
   * The nonces of the challenges sent on this connection. A presentation is signed for its session, so a challenge
   * from a closed link that is not in its check now can no longer be answered.
   */
  private issued = new Set<string>();
  /** When the contact's presentations were checked with their provider (seconds), for `IDENTITY_MAX_CHECKS_PER_HOUR`. */
  private checks: number[] = [];
  /** When this side sent its recent frames (ms), for `IDENTITY_SEND_LIMIT`. Kept across connections, as the contact's count is. */
  private sentAt: number[] = [];
  /** Hello, answers and presentations waiting for room in that window, in order (`proof`: a presentation's). */
  private outbox: { frame: object; proof?: string }[] = [];
  /**
   * This connection's request or withdraw per proof: when it (or its presentation) last went, how often, and whether its
   * presentation went. Requests and withdraws are built from the ledger when their turn comes, so one stopped or
   * answered meanwhile never goes.
   */
  private attempts = new Map<string, { kind: "request" | "withdraw"; at: number; tries: number; presented?: true }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private options: IdentityExchangeOptions) {}
  private now() { return (this.options.now ?? nowSeconds)(); }
  /** The ledger with one more step on the chat's timeline, in milliseconds (a test's clock, in seconds, when given). */
  private log(l: IdentityLedger, event: IdentityTimelineEvent): IdentityLedger {
    return { ...l, timeline: applyIdentityEvent(l.timeline ?? [], event, this.options.now ? this.now() * 1000 : Date.now()) };
  }
  private incomingScope(): IdentityScope { const s = this.options.scope(); return { ...s, subject: s.audience, audience: s.subject }; }
  private send(frame: object, proof?: string) {
    if (JSON.stringify(frame).length > IDENTITY_MAX_FRAME) throw new Error("Identity proof too large");
    // A contact sending past what it can read itself gets no more answers waiting here than it could read.
    if (this.outbox.length >= IDENTITY_FRAME_LIMIT) return;
    this.outbox.push({ frame, proof });
    this.pump();
  }
  /** Sends one frame and counts it; false when the channel is gone (what waits is sent on the next connection). */
  private transmit(frame: object, at: number): boolean {
    try { this.options.send(frame); } catch { this.outbox = []; return false; }
    this.sentAt.push(at);
    return true;
  }
  private static resendAfter(tries: number) { return IDENTITY_RESEND_MS * 2 ** (tries - 1); }
  /**
   * Sends what fits the contact's limits now and sets a timer for the rest: the waiting answers first, then requests
   * (at most `MAX_CHALLENGES` open, each keeping room in the window for its presentation) and withdraws, then the
   * unanswered ones again once their time is up.
   */
  private pump(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const paced = this.options.paced !== false;
    const [limit, maxOpen] = paced ? [IDENTITY_SEND_LIMIT, MAX_CHALLENGES] : [Infinity, Infinity];
    const at = Date.now();
    this.sentAt = paced ? this.sentAt.filter(t => t > at - IDENTITY_SEND_WINDOW_MS && t <= at) : [];
    /** When the window has room for one more frame under `n`. */
    const roomAt = (n: number) => this.sentAt[this.sentAt.length - n] + IDENTITY_SEND_WINDOW_MS;
    let wake = Infinity;
    while (this.outbox.length && this.sentAt.length < limit) {
      const { frame, proof } = this.outbox.shift()!;
      if (!this.transmit(frame, at)) return;
      const a = proof ? this.attempts.get(proof) : undefined;
      if (a) { a.at = at; a.presented = true; }
    }
    if (this.outbox.length) wake = roomAt(limit);
    const shared = this.options.storage.read().shared;
    const kindOf = (s: SharedIdentity) => s.status === "queued" || s.status === "pending" ? "request" as const : s.status === "withdrawal-pending" ? "withdraw" as const : undefined;
    for (const [id, a] of this.attempts) { const s = shared.find(x => x.id === id); if (!s || kindOf(s) !== a.kind) this.attempts.delete(id); }
    // A try dated after now went before the clock was set back: long ago, so it is due now, not after the whole step.
    const dueAt = (a: { at: number; tries: number }) => !paced || a.tries > IDENTITY_RESENDS ? Infinity : at - sinceRepeat(a.at, at) + IdentityExchange.resendAfter(a.tries);
    // A request given up for this connection (answered without a challenge, or sent as often as it may be) holds no place.
    const opened = [...this.attempts.values()].filter(a => a.kind === "request" && a.tries <= IDENTITY_RESENDS && dueAt(a) > at);
    let open = opened.length;
    /** Presentations still to come for the open requests: room kept for them. */
    let owed = opened.filter(a => !a.presented).length;
    for (const s of shared) {
      const kind = kindOf(s);
      if (!kind) continue;
      const a = this.attempts.get(s.id);
      if (a && dueAt(a) > at) { wake = Math.min(wake, dueAt(a)); continue; }
      if (a && (!paced || a.tries > IDENTITY_RESENDS)) continue;
      if (kind === "request" && open >= maxOpen) continue;
      // A request needs room for itself and for its presentation, beside the presentations still owed.
      const need = kind === "request" ? 2 : 1;
      if (this.sentAt.length + owed + need > limit) { wake = Math.min(wake, roomAt(limit - owed - need + 1)); break; }
      const frame = kind === "request" ? { t: "idp-request", id: s.id, provider: s.provider } : { t: "idp-withdraw", id: s.id };
      if (!this.transmit(frame, at)) return;
      if (kind === "request") { this.requested.add(s.id); open++; owed++; }
      const tries = (a?.tries ?? 0) + 1;
      this.attempts.set(s.id, { kind, at, tries });
      wake = Math.min(wake, dueAt({ at, tries }));
    }
    if (!paced) this.sentAt = [];
    if (wake === Infinity) return;
    const timer = this.timer = setTimeout(() => { if (this.timer === timer) this.pump(); }, Math.max(0, wake - at) + 1);
    (timer as { unref?: () => void }).unref?.();
  }
  private shared(id: string) { return this.options.storage.read().shared.find(s => s.id === id); }
  private async setShared(entry: SharedIdentity, event?: IdentityTimelineEvent) {
    await this.options.storage.update(l => {
      const next = { ...l, shared: [...l.shared.filter(s => s.id !== entry.id), entry] };
      return event ? this.log(next, event) : next;
    });
  }

  /** The providers the contact said it verifies; undefined until its hello. */
  get contactProviders(): readonly string[] | undefined { return this.peerProviders; }

  /** The channel is ready: say what we verify, then send what the person queued while offline, paced (`pump`). */
  ready(): void {
    this.options.scope();
    // A new connection: what went on the last one may not have arrived, so everything unanswered is due again.
    this.attempts.clear();
    this.send({ t: "idp-hello", providers: [...this.options.providers()] });
  }
  /**
   * `replaced`: a new session took the place of one never seen closed (a move to another transport). What the contact
   * said it verifies stays: an app of 1.17.5 or older says it once a chat until a close, so never again on that session.
   */
  stop(replaced = false): void {
    this.requested.clear(); this.issued.clear();
    if (!replaced) this.peerProviders = undefined;
    this.outbox = []; this.attempts.clear();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * The challenges whose window ended unanswered go, and with them their requests' lines still verifying: a contact
   * whose app closed, or whose proof left its profile, before it presented tells this side nothing, and its line read
   * "verifying" for good. No write when none ended.
   */
  async expire(): Promise<void> {
    const now = this.now();
    if (!this.options.storage.read().challenges.some(c => !liveAt(c, now))) return;
    await this.options.storage.update(l => this.withoutExpired(l, now));
  }
  private withoutExpired(l: IdentityLedger, now: number): IdentityLedger {
    const live = l.challenges.filter(c => liveAt(c, now));
    if (live.length === l.challenges.length) return l;
    // A request sent again (a reconnect) has a live challenge of the same id, whose line it shares.
    const ended = new Set(l.challenges.filter(c => c.id !== undefined && !liveAt(c, now) && !live.some(x => x.id === c.id)).map(c => c.id!));
    return [...ended].reduce((out, proof) => this.log(out, { type: "unanswered", side: "theirs", proof }), { ...l, challenges: live });
  }

  /** Share a proof of this profile with this contact: now if connected, else when it next is. */
  async share(id: string, connected: boolean): Promise<void> {
    const local = await this.options.localProof(id);
    if (!local) throw new Error("That identity is no longer in your profile");
    const { provider, subject } = local.statement.binding;
    const prior = this.shared(id);
    const held = prior && prior.status !== "withdrawn" && (prior.status !== "queued" || prior.held) ? { held: true as const } : {};
    const entry: SharedIdentity = { id, provider, subject, account: local.account ?? subject, status: "queued", at: this.now(), ...held };
    await this.setShared(entry, { type: "shared", side: "mine", proof: id, provider, subject });
    this.attempts.delete(id);
    if (connected) this.pump();
  }

  /** Stop sharing here. The contact is told (now or on reconnect); a copy it kept cannot be erased. */
  async withdraw(id: string, connected: boolean): Promise<void> {
    let s = this.shared(id);
    if (!s || s.status === "withdrawn") return;
    this.requested.delete(id);
    // A queued one never went, unless an earlier share of it did (held): that one is withdrawn as below.
    if (s.status === "queued" && !s.held) {
      // Unless its challenge was answered meanwhile: that presentation is out, so it is withdrawn as a pending one.
      let answered: SharedIdentity | undefined;
      await this.options.storage.update(l => {
        answered = l.shared.find(x => x.id === id && x.status === "pending");
        return answered ? l : this.log({ ...l, shared: l.shared.filter(x => x.id !== id) }, { type: "unsent", side: "mine", proof: id });
      });
      if (!answered) return;
      s = answered;
    }
    // One the contact refused, it never held: its app writes no stop, and neither does this side.
    await this.setShared({ ...s, status: "withdrawal-pending", at: this.now(), error: undefined },
      s.status === "rejected" ? undefined : { type: "stopped", side: "mine", proof: id, provider: s.provider, subject: s.subject, reason: "withdrawn" });
    // A link that closed during that write: the withdrawal stays pending and ready() sends it on reconnect.
    if (connected) this.pump();
  }

  /**
   * Run the checks again on a received proof: its revocation record, then (unless `revocationOnly`) the
   * provider's check (a domain record may be gone). `keepUnavailable`: a check that could not run (IdentityCheckUnavailable)
   * is thrown, and the proof is left as it was, for a check this side started on its own.
   */
  async recheck(id: string, { revocationOnly = false, keepUnavailable = false } = {}): Promise<ReceivedIdentity> {
    const r = this.options.storage.read().received.find(x => x.id === id);
    if (!r) throw new Error("Unknown identity");
    if (r.status === "revoked") return r;
    if (await this.options.revoked?.(identityStatement(r.binding)).catch(() => false)) {
      return await this.settleRecheck(id, x => x.status === "revoked" ? x : { ...x, status: "revoked", checkedAt: this.now(), error: undefined },
        { type: "stopped", side: "theirs", proof: id, provider: r.binding.provider, subject: r.verified.subject, reason: "revoked" }) ?? r;
    }
    if (revocationOnly) return r;
    let outcome: (x: ReceivedIdentity) => ReceivedIdentity;
    try {
      const verified = boundVerifiedIdentity(await this.options.verify(identityStatement(r.binding), r.evidence));
      if (verified.subject !== r.verified.subject) throw new Error("The identity changed");
      outcome = x => ({ ...x, verified: { ...verified, display: verified.display ?? x.verified.display }, checkedAt: this.now(), status: "verified", error: undefined });
    } catch (e) {
      if (keepUnavailable && e instanceof IdentityCheckUnavailable) throw e;
      const error = shortError(e);
      outcome = x => ({ ...x, checkedAt: this.now(), status: "unconfirmed", error });
    }
    // Applied to the record as it is once the check is back: a withdraw or revocation that landed meanwhile holds.
    return await this.settleRecheck(id, x => x.status === "revoked" ? x : x.status === "withdrawn" ? { ...outcome(x), status: "withdrawn" } : outcome(x)) ?? r;
  }
  private async settleRecheck(id: string, outcome: (x: ReceivedIdentity) => ReceivedIdentity, event?: IdentityTimelineEvent): Promise<ReceivedIdentity | undefined> {
    let next: ReceivedIdentity | undefined;
    await this.options.storage.update(l => {
      const x = l.received.find(y => y.id === id);
      if (!x) return l;
      next = outcome(x);
      const out = { ...l, received: l.received.map(y => y.id === id ? next! : y) };
      return event && x.status !== "revoked" ? this.log(out, event) : out;
    });
    return next;
  }

  async receive(frame: Record<string, unknown>): Promise<void> {
    try {
      if (JSON.stringify(frame).length > IDENTITY_MAX_FRAME) throw new Error("Identity proof too large");
      const id = typeof frame.id === "string" && HEX64.test(frame.id) ? frame.id : undefined;
      switch (frame.t) {
        case "idp-hello":
          if (Array.isArray(frame.providers) && frame.providers.length <= 64)
            this.peerProviders = frame.providers.filter((p): p is string => typeof p === "string" && IDENTITY_PROVIDER_ID.test(p));
          return;
        case "idp-request": return await this.onRequest(id, frame.provider);
        case "idp-challenge": return await this.onChallenge(id, frame.nonce, frame.issuedAt);
        case "idp-present": {
          // The engine checks a presentation beside the chat's other frames, not before them: a copy of one still in
          // its check is refused here, so it never reaches the provider twice.
          const nonce = typeof frame.nonce === "string" ? frame.nonce : "";
          if (this.checking.has(nonce)) throw new Error("Unknown or reused identity challenge");
          this.checking.add(nonce);
          try { return await this.onPresent(frame); } finally { this.checking.delete(nonce); }
        }
        case "idp-result": {
          const s = id ? this.shared(id) : undefined;
          // Answered without a challenge (a kind the contact does not verify): asked again only on the next connection.
          const asked = id ? this.attempts.get(id) : undefined;
          if (asked?.kind === "request" && s?.status === "queued") asked.tries = IDENTITY_RESENDS + 1;
          if (!s || s.status !== "pending") { this.pump(); return; }
          const ok = frame.ok === true;
          // Only a refusal its app writes: any other text is the contact's own, never shown as this app's line.
          const error = ok ? undefined : typeof frame.error === "string" && CONTACT_REFUSALS.has(frame.error) ? frame.error : CONTACT_REFUSED;
          const entry: SharedIdentity = { ...s, status: ok ? "accepted" : "rejected", at: this.now(), error };
          // The contact keeps one proof per identity (onPresent): the one it accepted replaced any other of the same
          // provider and verified identity it held from here, so that one is no longer shared in this chat. Matched on
          // the account, not the binding's subject (two OIDC accounts at one issuer are two identities there); one whose
          // account this side does not know stays shared, so Stop sharing still reaches it.
          // Its share stops on the timeline too, as the contact's does (onPresent).
          const replaced = (x: SharedIdentity) => ok && x.status === "accepted" && x.provider === s.provider &&
            x.account !== undefined && x.account === s.account;
          await this.options.storage.update(l => l.shared.filter(x => x.id !== s.id && replaced(x)).reduce(
            (out, x) => this.log(out, { type: "stopped", side: "mine", proof: x.id, provider: x.provider, subject: x.subject, reason: "withdrawn" }),
            this.log({ ...l, shared: [
              ...l.shared.filter(x => x.id !== s.id).map(x => replaced(x) ? { ...x, status: "withdrawn" as const, at: entry.at } : x), entry,
            ] }, { type: "result", side: "mine", proof: s.id, ok, error })));
          // Its place among the open requests is free for the next one.
          this.pump();
          return;
        }
        case "idp-withdraw": {
          if (!id) return;
          // A durable write only for a proof this side actually received and still holds: a withdraw naming an
          // unknown (or already-withdrawn) id is only acknowledged, never written, so it cannot be repeated for a
          // durable write each time. The ack is always sent (a share the contact refused is withdrawn this way too).
          // A revoked one stays revoked: the owner revoked it everywhere, which says more than a withdraw from here.
          const r = this.options.storage.read().received.find(x => x.id === id);
          if (r && r.status !== "withdrawn" && r.status !== "revoked")
            await this.options.storage.update(l => this.log(
              { ...l, received: l.received.map(x => x.id === id ? { ...x, status: "withdrawn" as const } : x) },
              { type: "stopped", side: "theirs", proof: id, provider: r.binding.provider, subject: r.verified.subject, reason: "withdrawn" }));
          // A presentation of it may still be in its check (a withdraw on a new session after a reconnect): noted on
          // the challenge, so the check's outcome is stored withdrawn. Once per challenge, and challenges are bounded.
          if (this.options.storage.read().challenges.some(c => c.id === id && !c.withdrawn))
            await this.options.storage.update(l => ({ ...l, challenges: l.challenges.map(c => c.id === id ? { ...c, withdrawn: true as const } : c) }));
          this.send({ t: "idp-withdrawn", id });
          return;
        }
        case "idp-withdrawn": {
          const s = id ? this.shared(id) : undefined;
          if (s?.status === "withdrawal-pending") await this.setShared({ ...s, status: "withdrawn", at: this.now() });
          return;
        }
      }
    } catch (e) { this.options.onError?.(shortError(e)); }
  }

  private async onRequest(id: string | undefined, provider: unknown) {
    if (!id) return;
    if (typeof provider !== "string" || !this.options.providers().includes(provider)) {
      // A kind this app does not verify: told so at once (`idp-result`), no durable write. The provider is the
      // contact's to choose, so a write here would let it fill the timeline (one entry per fresh id, the real
      // verified line pushed out) and ring the identity cue, with no limit.
      const error = UNSUPPORTED_KIND;
      this.send({ t: "idp-result", id, ok: false, error });
      return;
    }
    this.options.scope();
    const now = this.now();
    const challenge: IdentityChallenge = { nonce: toBase64Url(randomBytes(32)), issuedAt: now, provider, id };
    // Saved before it is sent: a presentation for a nonce this side never saved is always refused.
    await this.options.storage.update(l => {
      // The same proof asked again after a reconnect: its challenge from the closed link gives up its place to this one.
      const stale = (c: IdentityChallenge) => c.id === id && !this.issued.has(c.nonce) && !this.checking.has(c.nonce);
      if (l.challenges.some(stale)) l = { ...l, challenges: l.challenges.filter(c => !stale(c)) };
      if (l.challenges.filter(c => liveAt(c, now)).length >= MAX_CHALLENGES) throw new Error("Too many identity challenges");
      // The request's line first, the ended challenges after: a line of this kind an ended one left verifying is
      // taken over in place (its id and time stay), and only the other ended ones' lines go.
      return this.withoutExpired(this.log({ ...l, challenges: [...l.challenges, challenge] }, { type: "shared", side: "theirs", proof: id, provider }), now);
    });
    const held = new Set(this.options.storage.read().challenges.map(c => c.nonce));
    for (const n of this.issued) if (!held.has(n)) this.issued.delete(n);
    this.issued.add(challenge.nonce);
    this.send({ t: "idp-challenge", id, nonce: challenge.nonce, issuedAt: challenge.issuedAt });
  }

  private async onChallenge(id: string | undefined, nonce: unknown, issuedAt: unknown) {
    if (!id || !this.requested.has(id) || typeof nonce !== "string" || !CHALLENGE_NONCE.test(nonce) || !isInt(issuedAt)) return;
    const s = this.shared(id);
    if (!s || (s.status !== "queued" && s.status !== "pending")) return;
    this.requested.delete(id);
    const local = await this.options.localProof(id);
    if (!local) {
      const error = NOT_IN_PROFILE;
      await this.setShared({ ...s, status: "rejected", at: this.now(), error }, { type: "result", side: "mine", proof: id, ok: false, error });
      return;
    }
    const scope = this.options.scope();
    const sig = signIdentityPresentation(local.seed, id, scope, nonce, issuedAt);
    // Read again in the write: a Remove or Unshare while the proof key was opened holds, and nothing is presented.
    let stopped = false;
    await this.options.storage.update(l => {
      const x = l.shared.find(y => y.id === id);
      if (!x || (x.status !== "queued" && x.status !== "pending")) { stopped = true; return l; }
      return { ...l, shared: [...l.shared.filter(y => y.id !== id), { ...x, status: "pending", at: this.now(), error: undefined }] };
    });
    if (stopped) return;
    this.send({ t: "idp-present", nonce, issuedAt, binding: local.statement.binding, evidence: local.evidence, sig }, id);
  }

  private async onPresent(frame: Record<string, unknown>) {
    const { nonce, issuedAt, binding, evidence, sig } = frame;
    if (typeof nonce !== "string" || !CHALLENGE_NONCE.test(nonce) || !isInt(issuedAt) || !isIdentityBinding(binding)) return;
    const statement = identityStatement(binding);
    const id = statement.id;
    const scope = this.incomingScope();
    const now = this.now();
    const challengeOf = (l: IdentityLedger) => l.challenges.find(c => c.nonce === nonce && c.issuedAt === issuedAt && c.provider === binding.provider && liveAt(c, now));
    const known = (l: IdentityLedger) => !!challengeOf(l);
    if (!known(this.options.storage.read())) throw new Error("Unknown or reused identity challenge");
    let verified: VerifiedIdentity | undefined;
    // Only what the contact may know: see IdentityCheckUnavailable.
    let error: string | undefined;
    /** The same, as this side's own timeline says it. */
    let reason: string | undefined;
    /** Its owner withdrew the proof while this check ran: no result goes out (see below). */
    let withdrawn = false;
    /** The check could not run on this side (IdentityCheckUnavailable). */
    let unavailable = false;
    /** The same proof this side holds verified, checked recently: its answer is reused (`IDENTITY_REUSE_CHECK_S`). */
    let reused: ReceivedIdentity | undefined;
    try {
      // Before anything is checked or looked up: a contact past the bound costs this side nothing more.
      // The checked subject is not known yet: an identity kept under the binding's subject may be the one replaced.
      const mayReplace = (r: ReceivedIdentity) => r.binding.provider === binding.provider && (r.binding.subject === binding.subject || r.verified.subject === binding.subject);
      if (revokedHere(this.options.storage.read().received, id)) throw new Error(REVOKED);
      if (!receivedWithRoom(this.options.storage.read().received, id, mayReplace, now)) throw new Error(TOO_MANY_RECEIVED);
      if (JSON.stringify(evidence ?? null).length > IDENTITY_MAX_EVIDENCE) throw new Error("Evidence too large");
      if (!verifyIdentityPresentation(binding.key, sig as string, id, scope, nonce, issuedAt)) throw new Error("The proof key did not sign this conversation's challenge");
      if (binding.issuedAt > now + IDENTITY_CLOCK_SKEW) throw new Error("The proof is dated in the future");
      const evidenceJson = JSON.stringify(evidence ?? null);
      reused = this.options.storage.read().received.find(r => r.id === id && r.status === "verified" && r.presenter === scope.subject &&
        r.audience === scope.audience && r.context === scope.context && r.checkedAt <= now && now - r.checkedAt < IDENTITY_REUSE_CHECK_S &&
        JSON.stringify(r.evidence ?? null) === evidenceJson);
      if (!reused) {
        this.checks = this.checks.filter(t => t > now - 3600 && t <= now);
        if (this.checks.length >= IDENTITY_MAX_CHECKS_PER_HOUR) throw new IdentityCheckUnavailable("Too many of this contact's proofs to check this hour");
        this.checks.push(now);
      }
      const result = reused ? reused.verified : boundVerifiedIdentity(await this.options.verify(statement, evidence));
      if (Math.min(binding.expiresAt, result.expiresAt ?? Infinity) <= now) throw new Error(EXPIRED);
      // A presentation needs the proof key, so this only matters when its seed leaked: a lookup that
      // fails is not a refusal, a revocation found is. A held proof was looked up with its check.
      if (!reused && await this.options.revoked?.(statement).catch(() => false)) throw new Error(REVOKED);
      verified = result;
    } catch (e) { error = peerError(e); reason = shortError(e); unavailable = e instanceof IdentityCheckUnavailable; }
    // Consuming the nonce and recording the outcome are one transaction.
    await this.options.storage.update(l => {
      const challenge = challengeOf(l);
      if (!challenge) throw new Error("Unknown or reused identity challenge");
      const challenges = l.challenges.filter(c => c.nonce !== nonce);
      withdrawn = !!challenge.withdrawn;
      // Withdrawn while it was checked, then shared again: the newer share decides, so this outcome is dropped. A withdraw
      // marks every challenge and record of that proof, so one of them still unmarked came with the newer share.
      if (withdrawn && (challenges.some(c => c.id === challenge.id && !c.withdrawn) ||
        l.received.some(r => r.id === challenge.id && r.status !== "withdrawn" && r.status !== "revoked"))) return { ...l, challenges };
      // A newer proof of the same identity replaces the older one; the bound holds for presentations checked at once.
      const subject = verified?.subject;
      // A re-check may have found it revoked while it was being checked.
      if (verified && revokedHere(l.received, id)) { verified = undefined; error = reason = REVOKED; }
      // Checked beside a newer one that is stored already: the binding's date decides, not which check ended last.
      if (verified && l.received.some(r => r.id !== id && r.binding.provider === binding.provider && r.verified.subject === subject &&
        r.binding.issuedAt > binding.issuedAt && standing(r, now))) { verified = undefined; error = reason = NEWER_HELD; }
      // A held proof's record as it is now: one a re-check found unconfirmed meanwhile is not written back verified.
      const prior = reused && l.received.find(r => r.id === id);
      if (verified && reused && prior?.status !== (withdrawn ? "withdrawn" : "verified")) {
        verified = undefined; error = IDENTITY_CHECK_UNAVAILABLE; reason = "It was checked again while it was presented";
      }
      const received = verified && receivedWithRoom(l.received, id, r => r.binding.provider === binding.provider && r.verified.subject === subject, now);
      if (verified && !received) { verified = undefined; error = reason = TOO_MANY_RECEIVED; }
      // This proof, held from this contact already, presented again (its result was lost, so it was asked again): the
      // check settles the held copy. One that could not run leaves a verified copy standing, and the contact is told it
      // is held; one that failed turns it unconfirmed, as a re-check does.
      const held = verified ? undefined : l.received.find(r => r.id === id && r.presenter === scope.subject && r.audience === scope.audience &&
        (r.status === "verified" || r.status === "unconfirmed"));
      const stands = held?.status === "verified" && unavailable;
      if (stands) { verified = held.verified; error = reason = undefined; }
      const logged = this.log(l, { type: "result", side: "theirs", proof: id, requested: challenge.id, provider: binding.provider,
        subject: verified?.subject ?? binding.subject, ok: !!verified, ...(reason ? { error: reason } : {}) });
      if (stands) return { ...logged, challenges };
      if (!verified || !received) return { ...logged, challenges, received: held && !unavailable
        ? l.received.map(r => r === held ? { ...r, checkedAt: now, status: "unconfirmed" as const, error: reason } : r) : l.received };
      // A name/picture looked up for this proof stays, as a re-check keeps it, while the check still names the subject it
      // was looked up for. Another proof (a new key) never takes one, nor this one once it names another subject.
      const earlier = l.received.find(r => r.id === id);
      const display = earlier?.display && earlier.verified.subject === verified.subject ? earlier.display : undefined;
      // Its owner withdrew it while it was being checked: kept as if the withdraw had come just after.
      const record: ReceivedIdentity = { id, binding, evidence, verified, presenter: scope.subject, audience: scope.audience, context: scope.context,
        verifiedAt: prior?.verifiedAt ?? now, checkedAt: prior?.checkedAt ?? now, status: withdrawn ? "withdrawn" : "verified", ...(display ? { display } : {}) };
      // The older proof it replaced is no longer held: its share stops on the timeline (one already stopped has its stop).
      const replaced = l.received.filter(r => r.id !== id && !received.includes(r) && r.binding.provider === binding.provider && r.verified.subject === subject
        && r.status !== "withdrawn" && r.status !== "revoked");
      const kept = replaced.reduce((out, r) => this.log(out, { type: "stopped", side: "theirs", proof: r.id, provider: r.binding.provider, subject: r.verified.subject, reason: "withdrawn" }),
        { ...logged, challenges, received: [...received, record] });
      return withdrawn ? this.log(kept, { type: "stopped", side: "theirs", proof: id, provider: binding.provider, subject: verified.subject, reason: "withdrawn" }) : kept;
    });
    // A withdrawn one gets no result, verified or not: the owner has it withdrawn (`idp-withdrawn` went out), and a late
    // one would settle a new share of the same proof made since.
    if (!withdrawn) this.send(verified ? { t: "idp-result", id, ok: true } : { t: "idp-result", id, ok: false, error });
  }
}
