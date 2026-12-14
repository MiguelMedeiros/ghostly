import type { GroupPayNote, GroupView } from "@ghostly/browser/shared/types";
import { useI18n } from "../contexts/I18nContext";
import { groupPayStatus, groupPayTitle, railName } from "../lib/groupPayments";
import { groupPayAmount as amountOf } from "./paymentWords";

/**
 * A payment between two members, as everyone in the group sees it: who pays whom, how much, over what, and how it
 * stands. Nothing here can pay it: the two members have the real bubble, over their own edge. `mine`: every key I held
 * in the group (`myGroupKeys`), so a note from before I was invited back says "you".
 */
export function GroupPaymentNote({ note, group, mine }: { note: GroupPayNote; group: GroupView; mine?: ReadonlySet<string> }) {
  const { t } = useI18n();
  const status = groupPayStatus(note, group, t, mine);
  return <div data-testid="group-pay-note" data-state={status.state} data-id={note.id} className="flex justify-center mb-3.5 px-6">
    <div className="w-full max-w-xs rounded-xl border border-border bg-surface-alt/95 px-3 py-2 text-text-primary shadow-sm">
      <p className="m-0 chat-text-pay-label uppercase tracking-wider text-text-muted [overflow-wrap:anywhere]" data-testid="group-pay-note-title">{groupPayTitle(note, group, t, mine)}</p>
      <p className="m-0 leading-tight"><span className="text-lg font-semibold">{amountOf(note, t)}</span></p>
      <p className="m-0 chat-text-pay-label text-text-muted">{railName(note.rail, t)}</p>
      {note.memo && <p className="m-0 mt-0.5 chat-text-pay-memo break-words">{note.memo}</p>}
      <p data-testid="group-pay-note-state" className={`m-0 mt-1 chat-text-pay-label [overflow-wrap:anywhere] ${status.state === "paid" ? "text-accent" : status.state === "closed" ? "text-danger" : "text-text-muted"}`}>{status.text}</p>
    </div>
  </div>;
}

/** Under a member's own payment bubble: who it was with, and, for a request to the group, who paid it. `mine`: as the note's. */
export function GroupPaymentCaption({ note, group, mine }: { note: GroupPayNote; group: GroupView; mine?: ReadonlySet<string> }) {
  const { t } = useI18n();
  const status = groupPayStatus(note, group, t, mine);
  return <p data-testid="group-pay-caption" data-state={status.state} className="-mt-2.5 mb-3 px-6 text-center chat-text-pay-label text-text-muted [overflow-wrap:anywhere]">
    {groupPayTitle(note, group, t, mine)} · {status.text}
  </p>;
}
