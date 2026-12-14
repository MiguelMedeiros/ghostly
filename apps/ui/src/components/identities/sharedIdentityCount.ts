import type { LinkView } from "@ghostly/browser/shared/types";
import { useEngineValue } from "../../lib/engineState";

type Shared = NonNullable<LinkView["identities"]>["shared"][number];
/** Shared in this chat, or about to be: what the card shows as shared, and the + menu's count counts. */
export const isOn = (s?: Shared) => !!s && s.status !== "withdrawn" && s.status !== "withdrawal-pending";

/**
 * How many of this profile's identities the chat's contact sees: the + menu's Identity row says it. The composer asks,
 * always on screen in a chat: it draws again when the count changes, not on every engine state, and does not pull the
 * identity picker or identity proof providers into the first load.
 */
export function useSharedIdentityCount(peerKey?: string): number {
  return useEngineValue(state => state?.links.find(l => !!peerKey && l.peerPubKeyZ32 === peerKey)?.identities?.shared.filter(isOn).length ?? 0);
}
