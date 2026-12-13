import { parsePayLink } from "./payLinks";
import { paymentWireId } from "./paymentIds";
import type { GroupPayNote, GroupView, PaymentView, StoredMessage } from "./types";

/** The id of a group payment note's line in the group's history (WISP 902 § Payments). */
export const groupPayLineId = (noteId: string): string => `gpay:${noteId}`;

type PaymentOf = (Pick<PaymentView, "kind" | "requestId"> & Partial<Pick<PaymentView, "linkId">>) | undefined;
type PaymentRow = Pick<StoredMessage, "paymentId" | "sender" | "member">;

/** The group note a payment of this device is part of: a request's own, or the request a payment answers (by its id on the wire). */
export function groupPayNoteId(paymentId: string, payment: PaymentOf): string {
  return paymentWireId(payment?.kind === "payment" && payment.requestId ? payment.requestId : paymentId);
}

/**
 * Every member key I said a group's notes under: the one I hold now and, removed and invited back, the ones I held
 * before (`GroupView.myFormerKeys`). A note from then names my old key, and is still mine.
 */
export const myPayKeys = (group: Pick<GroupView, "myKey" | "myFormerKeys"> | undefined): ReadonlySet<string> =>
  new Set([...group?.myFormerKeys ?? [], ...group?.myKey ? [group.myKey] : []]);

/**
 * Every member key a group's history has my lines under: `myPayKeys` and, in a group I came back to before the engine
 * kept my former keys, the keys of the messages it stored as mine (`sender: "me"`), when no member of the roster holds
 * them. Only what a line names me by: what I may still change of those lines is the group's to say (by the key I hold
 * now). The group page and `group history` read the same set, so both tell my payments from before alike.
 */
export function myGroupKeys(group: Pick<GroupView, "myKey" | "myFormerKeys" | "members"> | undefined, rows: readonly Pick<StoredMessage, "sender" | "member">[]): ReadonlySet<string> {
  const mine = new Set(myPayKeys(group));
  // Run on each draw of the group's page: the roster read once, not again for each of my lines.
  let others: Set<string> | undefined;
  for (const row of rows) {
    if (row.sender !== "me" || !row.member || mine.has(row.member)) continue;
    others ??= new Set(group?.members.flatMap(m => m.me ? [] : [m.key]));
    if (!others.has(row.member)) mine.add(row.member);
  }
  return mine;
}

/**
 * The note that captions a payment bubble: the one about that bubble's own payment, which the member who started it
 * says (the payee of a request, the payer of a payment), never a note of another member that reuses its id. `mine`:
 * every key I held in the group (`myPayKeys`), so my bubble from before I was invited back keeps its note.
 */
export function groupPayCaption(message: PaymentRow, payment: PaymentOf, noteOf: (id: string) => GroupPayNote | undefined, mine: ReadonlySet<string>): GroupPayNote | undefined {
  if (!message.paymentId) return undefined;
  // Said once, under the request (or the payment) itself: not again under a payment that answers it.
  if (payment?.kind === "payment" && payment.requestId) return undefined;
  const note = noteOf(groupPayNoteId(message.paymentId, payment));
  if (!note) return undefined;
  const starter = note.kind === "request" ? note.to : note.from;
  return (message.sender === "me" ? mine.has(starter) : !!message.member && message.member === starter) ? note : undefined;
}

/** The member at the other end of a group's payment link: a mesh member's edge, or a community member's link. */
export function groupMemberOfLink(group: Pick<GroupView, "members"> | undefined, linkId: string): string | undefined {
  return group?.members.find(m => !m.me && m.edge?.linkId === linkId)?.key ?? parsePayLink(linkId)?.member;
}

/**
 * The note a payment bubble of this device says again (its own caption, or a payment answering it), by the note's id:
 * the group page draws the bubble and leaves that note's own line out, so the same payment shows once. Undefined for
 * a bubble no note of the group is about. A payment answers the note of the request it pays only when that note is a
 * request between the same two members (`memberOf`: the member at the other end of a link of mine): a request's id is
 * its sender's to choose, so it can be the id of another member's note.
 */
export function groupPayTwin(message: PaymentRow, payment: PaymentOf, noteOf: (id: string) => GroupPayNote | undefined, mine: ReadonlySet<string>,
  memberOf: (linkId: string) => string | undefined = () => undefined): string | undefined {
  if (!message.paymentId) return undefined;
  if (groupPayCaption(message, payment, noteOf, mine)) return groupPayNoteId(message.paymentId, payment);
  if (payment?.kind !== "payment" || !payment.requestId) return undefined;
  const note = noteOf(groupPayNoteId(message.paymentId, payment));
  const member = message.sender === "me" ? payment.linkId && memberOf(payment.linkId) : message.member;
  if (note?.kind !== "request" || !member) return undefined;
  // I pay, or am paid, under any key I held in the group (`mine`); the member at the other end by theirs.
  const [payer, payee] = message.sender === "me" ? [mine.has(note.from) || note.from === "*", note.to === member] : [note.from === member || note.from === "*", mine.has(note.to)];
  return payer && payee ? note.id : undefined;
}
