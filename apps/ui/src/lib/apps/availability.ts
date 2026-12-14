import type { PeerLinkState } from "../platform";
import type { Translate } from "../../contexts/I18nContext";
import { isolate } from "../ownStatus";

/**
 * Why an app cannot talk to the same app on the contact's side right now (WISP 1200 § In a chat: `apps/1` goes on the
 * live session only, once both apps offer it), as a kind; `appsUnavailable` says it in words. Null when it can, and in
 * a chat that is not a paired one (it says nothing there). `blocked`: the contact is blocked here, and the engine drops
 * every app frame of theirs, so an app opened with them would wait for them for good: nothing opens with them.
 * `key-changed`: the chat stopped as the contact's key changed (WISP 400): nothing goes until the person acts, so
 * nothing opens with them either (`appsStopped`).
 */
export type AppsBlock = "blocked" | "key-changed" | "not-live" | "contact-older" | "contact-cannot";

export function appsBlock(peer: PeerLinkState | null | undefined): AppsBlock | null {
  if (peer?.blocked) return "blocked";
  if (peer?.pairing?.keyMismatch) return "key-changed";
  const offers = peer?.sessionOffers;
  if (!offers || !offers.mine.includes("apps/1")) return null;
  if (offers.peer?.includes("apps/1") && peer.pairing?.status === "ready" && peer.dataLink === "open") return null;
  if (peer.pairing?.status !== "ready" || peer.dataLink !== "open") return "not-live";
  if (!offers.peer) return "contact-older";
  return "contact-cannot";
}

/** No app opens, joins or opens again with the contact: blocked here, or the chat stopped on a key change. */
export function appsStopped(block: AppsBlock | null): boolean {
  return block === "blocked" || block === "key-changed";
}

/**
 * "Chess needs you both online", or why the contact's app cannot play, or null when it can (`appsBlock` of the contact).
 * The title and the name are isolated: in Arabic, "Chess!" read "!Chess" inside the sentence.
 */
export function appsUnavailable(block: AppsBlock | null, title: string, name: string, t: Translate): string | null {
  switch (block) {
    case "blocked": return t("apps.card.blocked", { name: isolate(name) });
    case "key-changed": return t("chat.keyChanged");
    case "not-live": return t("apps.card.needsOnline", { title: isolate(title) });
    case "contact-older":
    case "contact-cannot": return t("apps.card.contactCannot", { name: isolate(name) });
    default: return null;
  }
}

/**
 * The composer's + → Apps: "Apps need you both online", or that the contact's app can't run apps (an older Ghostly, or
 * one with apps off), or null. Opening an app still works: it sends the card, which an older app shows as its text. Not
 * with a blocked contact, nor in a chat stopped on a key change: that is said, and nothing opens.
 */
export function appsComposerHint(peer: PeerLinkState | null | undefined, name: string, t: Translate): string | null {
  switch (appsBlock(peer)) {
    case "blocked": return t("apps.card.blocked", { name: isolate(name) });
    case "key-changed": return t("chat.keyChanged");
    case "not-live": return t("apps.composer.needsOnline");
    case "contact-older":
    case "contact-cannot": return t("apps.card.contactCannot", { name: isolate(name) });
    default: return null;
  }
}
