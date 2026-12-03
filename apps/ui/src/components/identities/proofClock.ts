import { useSyncExternalStore } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { IdentityProofView } from "@ghostly/browser/shared/types";
import { expiringFrom } from "../../lib/proofWindow";
import { sharingLinks } from "./contactLinks";
import type { ChipLink } from "./IdentityActivity";

/*
 * A proof changes its mark with the clock alone: verified, then expiring (its last days, `expiringSoon`, counted down a
 * day at a time), then expired (`currentStatus`, `idCard`), while the engine's view of it stays as it was and sends nothing at those times. That
 * holds for a contact's proofs and for the profile's own. What draws them works their state out from the clock when it
 * draws, and draws only when what it reads of the engine's state changes, so a mark stayed "expiring" and a face kept a
 * proof's name long after the proof ran out, and one of the profile's own cards still said "Expires in 1 day", with no
 * Renew, and could still be shared from the composer.
 *
 * One clock for all of them: one timer, to the next time any proof read crosses one of those lines, that every reader
 * listens to (a chat list holds a reader per row). It ticks at that time, then waits for the next one; it is worked out
 * again when the contacts' identities or the profile's proofs change, and when the page is back (a computer that slept
 * past the time runs no timer meanwhile). A reader reads the contacts' proofs or the profile's own: each kind has its
 * own tick, so a chat list does not draw again when one of the profile's proofs runs out, and the lines of a kind no
 * reader reads are not waited for. No proof that changes with the clock, no timer.
 */

/** setTimeout's longest wait (about 24.8 days): a longer one fires at once. A later time is waited for in steps. */
const MAX_WAIT = 2 ** 31 - 1;

/** The proofs a reader reads: the contacts' (shared with this profile) or the profile's own. */
type Kind = "contacts" | "own";
const KINDS: readonly Kind[] = ["contacts", "own"];
const NONE: readonly number[] = Object.freeze([]);

/**
 * From when a proof enters its last days (`from`) to its end, each time its card's "Expires in 3 days" counts one day
 * fewer (`daysLeft`): a card left open kept the count it had when it was drawn, "Expires in 7 days" up to its last day.
 */
function addDays(at: Set<number>, from: number, expiresAt: number): void {
  for (let day = expiresAt - 86400; day > from; day -= 86400) at.add(day);
}

/** The times (seconds) at which a contact's proof changes its mark by the clock alone, in order. */
function linesOf(chips: readonly ChipLink[]): number[] {
  const at = new Set<number>();
  for (const chip of chips) {
    for (const r of chip.identities?.received ?? []) {
      if (r.status !== "verified" && r.status !== "unconfirmed") continue;
      at.add(r.expiresAt);
      // An unconfirmed proof has no "expiring" mark (it shows as failed until it expires).
      if (r.status !== "verified") continue;
      const from = expiringFrom({ issuedAt: r.verifiedAt, expiresAt: r.expiresAt });
      at.add(from);
      addDays(at, from, r.expiresAt);
    }
  }
  return [...at].sort((a, b) => a - b);
}

/** The times (seconds) at which one of the profile's proofs changes its card by the clock alone, in order. */
function ownLinesOf(proofs: readonly IdentityProofView[]): number[] {
  const at = new Set<number>();
  for (const p of proofs) {
    const from = expiringFrom(p);
    at.add(p.expiresAt);
    at.add(from);
    addDays(at, from, p.expiresAt);
  }
  return [...at].sort((a, b) => a - b);
}

const linesOfList = new WeakMap<readonly ChipLink[], number[]>();
const linesNow = (chips: readonly ChipLink[]) => {
  let lines = linesOfList.get(chips);
  if (!lines) linesOfList.set(chips, lines = linesOf(chips));
  return lines;
};

/** The first line at or after `ms`. */
function firstFrom(lines: readonly number[], ms: number): number | undefined {
  let lo = 0, hi = lines.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (lines[mid] * 1000 < ms) lo = mid + 1; else hi = mid; }
  return lines[lo];
}

const listeners: Record<Kind, Set<() => void>> = { contacts: new Set(), own: new Set() };
const ticks: Record<Kind, number> = { contacts: 0, own: 0 };
let chips: readonly ChipLink[] | undefined;
/** The profile's proofs' times as last read (the engine sends them anew on every state), and their lines. */
let ownKey: string | undefined;
let ownLines: readonly number[] = NONE;
/** When the clock last looked (ms): a line between then and now was crossed. */
let lookedAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopEngine: (() => void) | undefined;

/** The lines a kind's readers wait for: none while it has no reader. */
const linesFor = (kind: Kind): readonly number[] =>
  !listeners[kind].size ? NONE : kind === "contacts" ? linesNow(chips ?? []) : ownLines;

/** `fresh`: a kind whose first reader just drew, with the time as it is: no line it crossed is news to it. */
function look(fresh?: Kind): void {
  const nowMs = Date.now();
  const crossed: Kind[] = [];
  let next: number | undefined;
  for (const kind of KINDS) {
    const lines = linesFor(kind);
    const passed = firstFrom(lines, lookedAt);
    if (kind !== fresh && passed !== undefined && passed * 1000 < nowMs) crossed.push(kind);
    const ahead = firstFrom(lines, nowMs);
    if (ahead !== undefined && (next === undefined || ahead < next)) next = ahead;
  }
  lookedAt = nowMs;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  // Just past the line: a proof is expiring once less than its window is left, not at the window's first moment.
  if (next !== undefined) timer = setTimeout(lookAgain, Math.min(MAX_WAIT, Math.max(0, Math.ceil(next * 1000 - nowMs) + 1)));
  for (const kind of crossed) {
    ticks[kind]++;
    for (const listener of [...listeners[kind]]) listener();
  }
}
const lookAgain = () => look();

/** Reads the profile's proofs' times: whether they changed since the last read (a proof added, removed or renewed). */
function readOwn(): boolean {
  const proofs = engine.state?.identityProofs ?? [];
  const key = proofs.map(p => `${p.issuedAt}/${p.expiresAt}`).join(" ");
  if (key === ownKey) return false;
  ownKey = key;
  ownLines = ownLinesOf(proofs);
  return true;
}

/**
 * On every engine state: looks again only when a contact's identities changed (the same list otherwise,
 * contactLinks.ts) or the times of the profile's proofs did.
 */
function onState(): void {
  const now = sharingLinks(engine.state?.links);
  const contactsChanged = now !== chips;
  chips = now;
  if (readOwn() || contactsChanged) look();
}

const onShown = () => { if (document.visibilityState !== "hidden") look(); };

function start(): void {
  chips = sharingLinks(engine.state?.links);
  readOwn();
  lookedAt = Date.now();
  stopEngine = engine.subscribe(onState);
  document.addEventListener("visibilitychange", onShown);
  window.addEventListener("focus", lookAgain);
  window.addEventListener("pageshow", lookAgain);
}

function stop(): void {
  stopEngine?.();
  stopEngine = undefined;
  document.removeEventListener("visibilitychange", onShown);
  window.removeEventListener("focus", lookAgain);
  window.removeEventListener("pageshow", lookAgain);
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  chips = undefined;
  ownKey = undefined;
  ownLines = NONE;
}

const readers = () => listeners.contacts.size + listeners.own.size;

/** A kind's first reader adds its lines to what the clock waits for; its last one takes them away. */
const subscribeTo = (kind: Kind) => (listener: () => void): (() => void) => {
  if (!readers()) start();
  const first = !listeners[kind].size;
  listeners[kind].add(listener);
  if (first) look(kind);
  return () => {
    listeners[kind].delete(listener);
    if (!readers()) stop();
    else if (!listeners[kind].size) look();
  };
};

const subscribeContacts = subscribeTo("contacts");
const subscribeOwn = subscribeTo("own");
const contactsTick = () => ticks.contacts;
const ownTick = () => ticks.own;

/**
 * A number that changes when a contact's proof crosses a line of its mark by the clock (it expires, or enters its
 * last days): what draws contacts' identities reads it, so it draws again then. One timer however many read it.
 */
export const useProofClock = (): number => useSyncExternalStore(subscribeContacts, contactsTick, contactsTick);

/**
 * A number that changes when one of the profile's own proofs expires or enters its last days by the clock: what draws
 * them (the Identities page's cards, the composer's picker, the Identities dot) reads it, so it draws again then. The
 * same timer as `useProofClock`'s.
 */
export const useOwnProofClock = (): number => useSyncExternalStore(subscribeOwn, ownTick, ownTick);

/**
 * `useOwnProofClock` for one of the profile's proofs (`own`), else `useProofClock`: what draws either kind, one at a
 * time (an ID card in a chat's timeline, mine or the contact's), draws again only on that kind's lines.
 */
export const useProofClockOf = (own: boolean): number =>
  useSyncExternalStore(own ? subscribeOwn : subscribeContacts, own ? ownTick : contactsTick, own ? ownTick : contactsTick);
