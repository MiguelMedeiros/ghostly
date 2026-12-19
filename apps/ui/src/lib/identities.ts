import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { getBrowserHost } from "@ghostly/browser/host";
import { identityProvidersLoaded, loadedIdentityProviders, loadIdentityProviders, onIdentityProvidersLoaded } from "@ghostly/browser/proofs/load";
import { availableSigners } from "@ghostly/browser/proofs/verify";
import { setOwnDidSource } from "@ghostly/browser/proofs/ownDid";
import { setPkarrRelaySource } from "@ghostly/browser/proofs/pkarrRelays";
import { setUiNetworkSource } from "@ghostly/browser/proofs/uiFetch";
import type { IdentityPlatform, IdentityProofProvider } from "@ghostly/browser/proofs/contract";
import type { IdentityStatus, SharedIdentity } from "@ghostly/core";
import type { LinkView, ReceivedIdentityView } from "@ghostly/browser/shared/types";
import { currentProfile } from "./profiles";
import { getPrefix, listShownSessions } from "./storage";
import type { Language } from "./settings";
import { formatAt } from "./time";
import type { ChatSession } from "./types";
import { english } from "./english";
import { problemLine } from "./problemText";
import { localProvider } from "./providerWords";
import { useEngineState as usePlainEngineState, useEngineValue as usePlainEngineValue } from "./engineState";
import type { Translate, TranslationKey } from "../contexts/I18nContext";
import { useStoredSessions } from "../hooks/useStoredSessions";
import { useOwnProofClock, useProofClock } from "../components/identities/proofClock";
import { expiringFrom, expiringSoon } from "./proofWindow";

const subscribeProviders = (listener: () => void) => {
  void loadIdentityProviders().catch(() => {});
  return onIdentityProvidersLoaded(listener);
};
/**
 * The engine's state, re-rendered on every change, for what draws identities: it loads the identity providers (not
 * part of the app's first load) and renders again once they are there, with their names and short forms.
 */
export const useEngineState = () => {
  useSyncExternalStore(subscribeProviders, identityProvidersLoaded);
  return usePlainEngineState();
};

/**
 * What `select` reads of the engine's state, for what draws identities, drawn again only when that changes by content
 * (the engine sends its state anew on every change) or when the identity providers load. A chat list draws one per
 * row (ContactMarks): on the whole state, every row's marks were drawn again on every engine state.
 */
export function useEngineValue<T>(select: (state: typeof engine.state) => T): T {
  useSyncExternalStore(subscribeProviders, identityProvidersLoaded);
  return usePlainEngineValue(select);
}

const identityProvider = (id: string) => loadedIdentityProviders().find(p => p.id === id);

// The profile's own Ghostly did:dht is not an external identity: the DID provider refuses it by name.
setOwnDidSource(() => engine.state?.did?.id);
// The add dialog reads a did:dht from the profile's Pkarr relays, as the engine does.
setPkarrRelaySource(() => engine.state?.settings.relays);
// Its lookups run only while Ghostly's network is on, as the engine's do.
setUiNetworkSource(() => !!engine.state && engine.state.settings.online !== false && !engine.state.limited);

/**
 * Calls `onNew` with a proof that was not there on the last render: one just added comes up in a deck of ID cards, so
 * the person sees what they made. Nothing on the first state (what the profile already had).
 */
export function useNewProof(state: { identityProofs?: readonly { id: string }[] } | null | undefined, onNew: (id: string) => void) {
  const ids = state ? (state.identityProofs ?? []).map(p => p.id).join(" ") : null;
  const known = useRef<string[] | null>(null);
  const callback = useRef(onNew); callback.current = onNew;
  useEffect(() => {
    if (ids === null) return;
    const now = ids ? ids.split(" ") : [];
    const fresh = known.current && now.find(id => !known.current!.includes(id));
    if (fresh) callback.current(fresh);
    known.current = now;
  }, [ids]);
}

/** Where this page runs, for signers that only work on some platforms (a NIP-07 extension is in web pages). */
export function identityPlatform(): IdentityPlatform {
  if (typeof location !== "undefined" && /-extension:$/.test(location.protocol)) return "extension";
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) return "desktop";
  return "web";
}

/**
 * Whether a sign-in window the app cannot close is still open (the extension's, Chrome's own): a sign-in stopped here
 * then tells the person to close it (`identities.signInWindowOpen`).
 */
export function signInWindowLeftOpen(): boolean {
  try { return !!getBrowserHost().signInWindowOpen?.(); } catch { return false; }
}

/** Providers that can be added here: on this platform, with at least one signer available now. */
export function addableProviders(): IdentityProofProvider[] {
  const platform = identityPlatform();
  return loadedIdentityProviders().filter(p => p.platforms.includes(platform) && availableSigners(p, platform).length > 0);
}

export const providerOf = (id: string) => identityProvider(id);
/** A provider's name in `t`'s language, as the Add picker shows it ("Domínio"): a plugin's in its own words. */
export const providerLabel = (id: string, t: Translate = english) => {
  const p = identityProvider(id);
  return p ? localProvider(p, t).label : id;
};
export const shortSubject = (provider: string, subject: string) => {
  const p = identityProvider(provider);
  try { return p?.subject.short?.(subject) ?? subject; } catch { return subject; }
};
/** Who stands behind a proof: "Attested by accounts.google.com", or the holder's own key (`mine`: "Your own key"). */
export const categoryLabel = (id: string, attester?: string, t: Translate = english, mine = false) =>
  identityProvider(id)?.category === "provider-attested"
    ? (attester ? t("identities.card.attestedBy", { attester }) : t("identities.card.attestedByProvider"))
    : mine ? t("identities.card.yourOwnKey") : t("identities.card.theirOwnKey");

/** A date ("Oct 12, 2026") and a date with its time, in the app's language when one is given, else as this device writes them. */
export const date = (seconds: number, language?: Language) => formatAt(seconds * 1000, { year: "numeric", month: "short", day: "numeric" }, language);
export const dateTime = (seconds: number, language?: Language) => formatAt(seconds * 1000, { dateStyle: "medium", timeStyle: "short" }, language);

/** A contact's identity as this app last checked it, in words. */
export function receivedStatus(status: IdentityStatus, t: Translate = english): string {
  switch (status) {
    case "verified": return t("identities.status.verified");
    case "expired": return t("identities.status.expired");
    case "withdrawn": return t("identities.status.withdrawn");
    case "revoked": return t("identities.status.revoked");
    case "unconfirmed": return t("identities.status.unconfirmed");
    case "previous-key": return t("identities.status.previousKey");
  }
  return status;
}
/** Where one of my identities stands in a chat, in words. */
export function sharedStatus(status: SharedIdentity["status"], t: Translate = english): string {
  switch (status) {
    case "queued": return t("identities.shared.queued");
    case "pending": return t("identities.shared.pending");
    case "accepted": return t("identities.shared.accepted");
    case "rejected": return t("identities.shared.rejected");
    case "withdrawal-pending": return t("identities.shared.stopping");
    case "withdrawn": return t("identities.shared.notShared");
  }
  return status;
}

/**
 * The refusals the engine words for the contact who presented the proof (identityProofs.ts onPresent): its timeline
 * keeps the same words for this side, where "your contact keeps … from you" reads the wrong way round.
 */
const RECEIVED_REFUSALS: Record<string, TranslationKey> = {
  "Your contact keeps too many identities from you already": "identities.share.tooManyTheirs",
  "Your contact keeps a newer proof of this identity from you": "identities.share.newerTheirs",
};
/** Why a contact's identity was not taken here, in one line, as this app says it (never "your contact keeps …"). */
export function receivedRefusal(error: string, t: Translate = english): string {
  const key = RECEIVED_REFUSALS[error];
  return key ? t(key) : problemLine(error, t, "proof");
}

/** The engine's status, with expiry applied at render time: an expired proof is never shown as verified. */
export const currentStatus = (r: ReceivedIdentityView, now = Date.now() / 1000): IdentityStatus =>
  r.status === "verified" || r.status === "unconfirmed" ? (r.expiresAt <= now ? "expired" : r.status) : r.status;

export { expiringFrom, expiringSoon };

/** Whole days left, at least 1 while it is still valid. */
export const daysLeft = (expiresAt: number, now = Date.now() / 1000) => Math.max(1, Math.ceil((expiresAt - now) / 86400));

/**
 * Something about identities the person should look at. `lasting` ones stay until they are dealt with
 * (a proof of this profile expiring or expired: renew or remove it); the others are news (a contact's
 * proof revoked or no longer confirmed, a contact who could not verify one of yours) and stop counting
 * once seen on the Identities page.
 */
export interface IdentityAttention { key: string; lasting: boolean }

export function identityAttention(state: typeof engine.state, now = Date.now() / 1000): IdentityAttention[] {
  if (!state) return [];
  const items: IdentityAttention[] = [];
  for (const p of state.identityProofs ?? []) {
    if (p.expiresAt <= now) items.push({ key: `expired/${p.id}`, lasting: true });
    else if (expiringSoon(p, now)) items.push({ key: `expiring/${p.id}`, lasting: true });
  }
  for (const link of state.links ?? []) {
    for (const s of link.identities?.shared ?? []) if (s.status === "rejected") items.push({ key: `rejected/${link.id}/${s.id}/${s.at}`, lasting: false });
    for (const r of link.identities?.received ?? []) {
      const status = currentStatus(r, now);
      // Not keyed by the check's time: a proof still unconfirmed at the next automatic check is not news again.
      if (status === "revoked" || status === "unconfirmed") items.push({ key: `${status}/${link.id}/${r.id}`, lasting: false });
    }
  }
  return items;
}

const seenKey = () => `${getPrefix()}identities_seen`;
const rawSeen = () => { try { return localStorage.getItem(seenKey()) ?? ""; } catch { return ""; } };
const parseSeen = (raw: string): string[] => { try { const v: unknown = JSON.parse(raw || "[]"); return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []; } catch { return []; } };

/** Marks the news shown now as seen (only the current items are kept, so the list never grows). */
export function markIdentityNewsSeen(items: IdentityAttention[]): void {
  const keys = items.filter(i => !i.lasting).map(i => i.key);
  const before = parseSeen(rawSeen());
  if (keys.length === before.length && keys.every(k => before.includes(k))) return;
  try { localStorage.setItem(seenKey(), JSON.stringify(keys)); } catch { /* storage blocked: the dot just stays */ }
  window.dispatchEvent(new Event("identities-seen"));
}

/** What still needs attention: lasting items, and news not seen yet. */
export function unseenAttention(items: IdentityAttention[], seen: string[] = parseSeen(rawSeen())): IdentityAttention[] {
  return items.filter(i => i.lasting || !seen.includes(i.key));
}

const subscribeSeen = (listener: () => void) => {
  window.addEventListener("identities-seen", listener); window.addEventListener("storage", listener);
  return () => { window.removeEventListener("identities-seen", listener); window.removeEventListener("storage", listener); };
};

/**
 * Whether the Identities item carries its dot. The account bar and a phone's tab bar ask, always on screen: they draw
 * again when the items change, not on every engine state, and when a proof's time changes them by the clock alone (one of
 * mine enters its last days or expires, a contact's unconfirmed one expires: proofClock.ts).
 */
export function useIdentityAttention(): boolean {
  useOwnProofClock();
  useProofClock();
  const items = usePlainEngineValue(state => identityAttention(state));
  const seen = useSyncExternalStore(subscribeSeen, rawSeen);
  return unseenAttention(items, parseSeen(seen)).length > 0;
}

/**
 * The chats by contact key, for a contact's name and a way back into the chat: a contact with two chats gets the one
 * the list shows first, as `chatNamesForPeer` names them. Read once per render.
 */
export function chatsByPeer(): Map<string, ChatSession> {
  const chats = new Map<string, ChatSession>();
  for (const s of listShownSessions()) if (!chats.has(s.peerPubKeyB64)) chats.set(s.peerPubKeyB64, s);
  return chats;
}

/** What names a contact and opens their chat: the chat's id and its names. */
export type PeerChat = Pick<ChatSession, "id" | "label" | "nick">;
const NO_CHATS: ReadonlyMap<string, PeerChat> = new Map();
function peerChats(): ReadonlyMap<string, PeerChat> {
  const chats = new Map<string, PeerChat>();
  for (const [key, { id, label, nick }] of chatsByPeer()) chats.set(key, { id, label, nick });
  return chats;
}
const samePeerChats = (next: ReadonlyMap<string, PeerChat>, before: ReadonlyMap<string, PeerChat>) => next.size === before.size
  && [...next].every(([key, c]) => { const b = before.get(key); return !!b && b.id === c.id && b.label === c.label && b.nick === c.nick; });

/**
 * `chatsByPeer` for what names contacts beside their identities, as the chat list does: read again when `source` (what
 * holds the contacts to name) changes and when a chat's names do (`session-updated`, and the chat list's pace), so a
 * contact who renamed themselves, or a nickname set for them, shows there too. A chat change that names no one anew
 * (a message, a pin) draws nothing, and nothing is read on a draw that changed neither. Empty while `wanted` is false.
 */
export function usePeerChats(wanted: boolean, source: unknown): ReadonlyMap<string, PeerChat> {
  const names = useStoredSessions(peerChats, samePeerChats);
  // `names` and `source` are when to read: a chat saved just before the state that shows it is read with that state.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (wanted ? peerChats() : NO_CHATS), [wanted, source, names]);
}
/** A contact's name as the chat list shows it; undefined when they have none. */
export const contactName = (chat: Pick<ChatSession, "label" | "nick"> | undefined): string | undefined => chat?.label || chat?.nick || undefined;

/** When this profile began (milliseconds): the registry's date, or the first chat's when the registry has none (the first profile). */
export function profileSince(links: Pick<LinkView, "createdAt">[]): number {
  const made = currentProfile().createdAt;
  if (made) return made;
  return links.reduce((first, l) => (l.createdAt > 0 && (first === 0 || l.createdAt < first) ? l.createdAt : first), 0);
}
