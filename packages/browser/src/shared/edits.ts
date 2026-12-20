import { shownTime, utf8Encode, type LinkPreview, type StatusCard } from "@ghostly/core";
import type { MessageEdit, StoredMessage } from "./types";

/*
 * Edits (WISP 400 § Edits) as the engine and the UI both need them: which messages can be edited, and a message after
 * an edit, with the version it replaces kept in its history.
 */

/** Earlier versions a message keeps: the first and the newest ones, within `EDIT_HISTORY_MAX_BYTES` of text. */
export const EDIT_HISTORY_KEEP = 20;
export const EDIT_HISTORY_MAX_BYTES = 64 * 1024;

/** The notice an app sends when a chat first goes live (useChat): shown as a line, never edited. */
const JOIN_NOTICE = /^👋 (?:.+ )?joined$/;

/** Whether a text reads as a join notice: the chat shows it as a line and takes the contact's name from it. */
export function isJoinNotice(text: string): boolean {
  return JOIN_NOTICE.test(text);
}

/** A text of mine in a 1:1 chat that has gone or is going to the contact: not a file, a payment, a notice or a group line. */
export function canEdit(message: Pick<StoredMessage, "sender" | "linkId" | "wireId" | "file" | "paymentId" | "event" | "groupPay" | "text">): boolean {
  return message.sender === "me" && !!message.wireId && !message.linkId.startsWith("group:") && !message.file && !message.paymentId
    && !message.event && !message.groupPay && !JOIN_NOTICE.test(message.text);
}

/** A group message's id: `<sender>:<epoch>:<seq>` in a private group, `<sender>:<epoch>:<commit>:<seq>` in a community. */
export const GROUP_MESSAGE_ID = /^[a-z0-9]{52}:\d+:(?:[0-9a-f]{16}:)?\d+$/;

/** The epoch a group message was sealed in, from its id (`GROUP_MESSAGE_ID`); undefined for any other row. */
export function groupLineEpoch(id: string): number | undefined {
  return GROUP_MESSAGE_ID.test(id) ? Number(id.split(":")[1]) : undefined;
}

/**
 * Whether a private group's message is one I kept from before I was removed and invited back (`GroupView.keptBefore`):
 * sealed in an epoch before the one I came back in. Nobody's edit or deletion of it reaches me any more.
 */
export function keptFromBefore(id: string, keptBefore: number | undefined): boolean {
  if (keptBefore === undefined) return false;
  const epoch = groupLineEpoch(id);
  return epoch !== undefined && epoch < keptBefore;
}

/** A text of mine in a group (WISP 902 § Edits): one the group carried under its id, not a payment, a note or an event line. */
export function canEditInGroup(message: Pick<StoredMessage, "sender" | "linkId" | "id" | "file" | "paymentId" | "event" | "groupPay">): boolean {
  return message.sender === "me" && message.linkId.startsWith("group:") && GROUP_MESSAGE_ID.test(message.id) && !message.file && !message.paymentId
    && !message.event && !message.groupPay;
}

/**
 * A text of the contact's that an edit may change (the same kinds, from the other side), into `text` when it is given:
 * never into a join notice, which would read as a line of the chat's and rename the contact.
 */
export function takesPeerEdit(message: Pick<StoredMessage, "sender" | "file" | "paymentId" | "event" | "groupPay" | "text">, text?: string): boolean {
  return message.sender === "peer" && !message.file && !message.paymentId && !message.event && !message.groupPay && !JOIN_NOTICE.test(message.text)
    && (text === undefined || !JOIN_NOTICE.test(text));
}

/**
 * A message its author may delete for everyone (WISP 400 § Delete for everyone), either side: a text, a card, a file or
 * a voice message; never a payment or a request (a bearer token is not taken back), a notice or a group's line.
 */
export function canRemove(message: Pick<StoredMessage, "paymentId" | "event" | "groupPay" | "text">): boolean {
  return !message.paymentId && !message.event && !message.groupPay && !JOIN_NOTICE.test(message.text);
}

/**
 * The message after edit `seq`, made at `at`: the new text (and the preview and the status card that came with it, or
 * none: each belongs to its version), the version it replaces kept in the history. A text that did not change adds no
 * version. A status card's update adds none either (WISP 405 · Status Cards): it replaces the card in place, and its
 * text is only the card's fallback, so a bot's thousands of updates keep one card and no trail of versions. Buttons
 * (WISP 406 · Message Buttons) are the exception: their text is the question people answer, so a new one keeps the
 * version it replaces, and only a change of the buttons alone (the answer marked, closed) adds none. A card on a text
 * that had none (or had buttons) is not an update: the text it replaces is kept. Only the text as it came keeps the
 * message's own time: an edited one is dated after it, whatever time the edit's author gave.
 */
export function withEdit(message: StoredMessage, edit: { seq: number; at: number; heardAt?: number; text: string; preview?: LinkPreview; card?: StatusCard; pending?: boolean }): StoredMessage {
  const before = message.edit?.history ?? [];
  const sent = shownTime(message);
  const cardUpdate = !!edit.card && edit.card.kind !== "buttons" && message.card?.kind === edit.card.kind;
  const history = edit.text === message.text || cardUpdate ? before
    : trimHistory([...before, { at: message.edit ? Math.max(message.edit.at, sent + 1) : sent, text: message.text }]);
  const next: MessageEdit = { seq: edit.seq, at: edit.at, ...(edit.heardAt !== undefined && { heardAt: edit.heardAt }), history, ...(edit.pending && { pending: true as const }) };
  const { preview: _old, card: _card, escrowProtocol: _escrowProto, ...rest } = message;
  const keepEscrowProtocol = message.escrowProtocol === true && cardUpdate && edit.card?.kind === "escrow";
  return {
    ...rest,
    text: edit.text,
    edit: next,
    ...(edit.preview && { preview: edit.preview }),
    ...(edit.card && { card: edit.card }),
    ...(keepEscrowProtocol ? { escrowProtocol: true } : message.escrowProtocol === false ? { escrowProtocol: false } : {}),
  };
}

/** The first version (the text as it came) always stays; of the rest, the newest that fit. */
function trimHistory(history: MessageEdit["history"]): MessageEdit["history"] {
  if (history.length < 2) return history;
  const [first, ...rest] = history;
  let kept = rest.slice(-(EDIT_HISTORY_KEEP - 1));
  const bytes = (versions: MessageEdit["history"]) => versions.reduce((sum, version) => sum + utf8Encode(version.text).length, 0);
  while (kept.length > 1 && bytes([first, ...kept]) > EDIT_HISTORY_MAX_BYTES) kept = kept.slice(1);
  return [first, ...kept];
}
