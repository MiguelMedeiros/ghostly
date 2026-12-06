import type { LinkPreview, StatusCard } from "@ghostly/core";
import type { StoredMessage } from "../shared/types";

/*
 * My edits of messages I deleted here before the contact confirmed them (WISP 400 § Edits, § Delete for everyone). A
 * delete here forgets this device's copy and tells nobody, but the edit was already made and shown as made: it still
 * goes, as it would have, sent again until the contact confirms it or it is given up on. What is left of the message is
 * one of these, kept with the chat's row across restarts, read by the edit queue as a row of mine whose edit is pending
 * (`keptEditRow`), as a removal is (`removals.ts`). No page, list or search ever sees a row for it.
 */

/** An edit of mine on its way whose message was deleted here. */
export interface KeptEdit {
  /** The message's row id here. */
  id: string;
  /** The id the contact knows it by. */
  wireId: string;
  /** The edit as it goes: its number, when it was made, the text and what went with it. */
  e: number;
  at: number;
  text: string;
  preview?: LinkPreview;
  card?: StatusCard;
  /** The message's place in the history, which orders the queue's rows. */
  timestamp: number;
}

/** Kept edits a chat holds at most, the oldest dropped: each carries a text, and the chat's row is written whole. */
export const MAX_KEPT_EDITS = 100;

/**
 * What a delete here of this message keeps of its edit: one of mine the contact has (delivered), whose edit it has not
 * confirmed. Never the engine's own edit that sends a card or buttons again (`restore`): nothing is left here to show.
 */
export function keptEdit(message: StoredMessage | undefined): KeptEdit | undefined {
  const edit = message?.edit;
  if (message?.sender !== "me" || !message.wireId || message.delivery !== "delivered" || message.removed || !edit?.pending || edit.restore) return undefined;
  return { id: message.id, wireId: message.wireId, e: edit.seq, at: edit.at, text: message.text, timestamp: message.timestamp,
    ...(message.preview && { preview: message.preview }), ...(message.card && { card: message.card }) };
}

/** The row a kept edit reads as to the edit queue: mine, delivered, its edit pending. */
export function keptEditRow(linkId: string, kept: KeptEdit): StoredMessage {
  return {
    linkId, id: kept.id, wireId: kept.wireId, text: kept.text, sender: "me", timestamp: kept.timestamp, via: "datalink", delivery: "delivered",
    ...(kept.preview && { preview: kept.preview }), ...(kept.card && { card: kept.card }), edit: { seq: kept.e, at: kept.at, history: [], pending: true },
  };
}

/** The list with this kept edit in it, in place of an older one of the same message; the newest `MAX_KEPT_EDITS`. */
export function withKeptEdit(list: readonly KeptEdit[] | undefined, kept: KeptEdit): KeptEdit[] {
  return [...(list ?? []).filter(k => k.id !== kept.id), kept].slice(-MAX_KEPT_EDITS);
}

/** The list without the kept edit of this message; undefined when none is left. */
export function withoutKeptEdit(list: readonly KeptEdit[] | undefined, id: string): KeptEdit[] | undefined {
  const left = (list ?? []).filter(k => k.id !== id);
  return left.length ? left : undefined;
}
