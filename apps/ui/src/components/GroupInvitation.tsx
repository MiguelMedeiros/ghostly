import { type RefObject, useEffect, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { GroupView } from "@ghostly/browser/shared/types";
import { useI18n } from "../contexts/I18nContext";
import { useAppNavigation } from "../hooks/useAppNavigation";
import type { Translate } from "../locales/translate";
import { knownErrorParts, rawError } from "../lib/errorText";
import type { Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { isolate } from "../lib/ownStatus";

/** How long the reason an answer did not go stays under Accept and Decline. */
export const REFUSAL_SHOWN_MS = 8000;

type Invitation = NonNullable<GroupView["invitation"]>;

/**
 * A contact's invitation in one line: who invited and to how many, or where the answer is. The inviter's name, here as
 * in every invitation line, is isolated: a string has no room for a <bdi>.
 */
export function invitationLine(invitation: Invitation, t: Translate): string {
  const members = invitation.members === 1 ? t("group.chat.memberOne") : t("group.chat.memberCount", { count: invitation.members });
  // Its contact blocked here: Accept would send nothing (the engine refuses it), so the line says why, and Decline is left.
  const blocked = invitation.blocked && (invitation.contact ? t("sidebar.group.inviterBlocked", { contact: isolate(invitation.contact) }) : t("sidebar.group.inviterBlockedUnknown"));
  return invitation.takenBack ? t("sidebar.group.takenBack") : blocked ? blocked : invitation.unanswered ? t("sidebar.group.unanswered") : invitation.accepted ? t("group.chat.joining")
    : invitation.contact ? t("sidebar.group.invitedBy", { contact: isolate(invitation.contact), members }) : t("sidebar.group.invitedByUnknown", { members });
}

/**
 * What an invitation's row says it waits for: a contact's invitation in one line, or where a join through a link is. A
 * link replaced since it was shared waits on nothing: the row says so, as the group's page does. A full group too, or one waiting for its members' updates.
 */
export function invitationStatus(group: Pick<GroupView, "invitation" | "profile">, t: Translate): string {
  const invitation = group.invitation!;
  return invitation.viaLink ? (invitation.unanswered ? t("sidebar.group.linkUnanswered") : invitation.stage === "replaced" ? t("group.join.replaced")
    : invitation.stage === "full" ? t("group.join.full") : invitation.stage === "blocked" ? t("group.join.blocked") : invitation.admin ? t("group.chat.joining") : group.profile === "community" ? (invitation.stage === "answered" ? t("sidebar.group.letting") : t("sidebar.group.waitingIn")) : invitation.stage === "answered" ? t("sidebar.group.adminAnswered") : t("sidebar.group.waitingAdmin"))
    : invitationLine(invitation, t);
}

/** Whether the invitation's row offers a button: Accept and Decline, Delete once taken back, or Try again on a link nobody answered. */
export const invitationWaitsForMe = (invitation: Invitation) => answerable(invitation) || !!invitation.takenBack || (!!invitation.viaLink && !!invitation.unanswered);

/**
 * Whether Accept and Decline are offered: not answered yet, or accepted with no answer from the inviter's app. Not once
 * taken back, nor for a join through a link (a link nobody answered offers Try again, `LinkTryAgain`). One whose contact
 * is blocked here offers Decline alone (`InvitationButtons`), whatever its accept did: it clears the invitation.
 */
export const answerable = (invitation: Invitation | undefined) => !!invitation && !invitation.takenBack && !invitation.viaLink && (!invitation.accepted || !!invitation.unanswered || !!invitation.blocked);

/** Who took the invitation back, and what to do: the words of a taken-back invitation's page. */
function takenBackWords(group: GroupView, t: Translate): { title: string; next: string } {
  const contact = group.invitation!.contact && isolate(group.invitation!.contact), name = group.name && isolate(group.name);
  return contact ? { title: name ? t("group.chat.takenBack", { contact, name }) : t("group.chat.takenBackNoName", { contact }), next: t("group.chat.takenBackNext", { contact }) }
    : { title: name ? t("group.chat.takenBackUnknown", { name }) : t("group.chat.takenBackUnknownNoName"), next: t("group.chat.takenBackNextUnknown") };
}

/** The open button of this group's row in the chat list, if it is there. */
const rowOpen = (groupId: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="group-row"]')].find(row => row.dataset.group === groupId)?.querySelector<HTMLElement>('[data-testid="group-row-open"]') ?? null;

/** The open button of the chat list's row after this group's, if there is one. */
export function rowAfter(groupId: string): HTMLElement | null {
  const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="chat-row"], [data-testid="group-row"]')];
  const at = rows.findIndex(row => row.dataset.group === groupId);
  return at < 0 ? null : rows[at + 1]?.querySelector<HTMLElement>('[data-testid$="-row-open"]') ?? null;
}

/** A `focusPastRow` waiting for the list to show: the phone's page change (App.tsx) leaves the focus to it. */
let passing = false;
export const focusPassing = () => passing;

/**
 * Once a declined invitation is gone from the list: the focus on the next row, or on New after the last, as the
 * delete dialog's. It was left on the page's body. While the list is still hidden behind the page (a phone, before
 * home shows), the focus does not take: tried again on the next frames, as long as nothing else took it.
 */
export function focusPastRow(next: HTMLElement | null, pressed: Element | null, frames = 60) {
  passing = false;
  const lost = document.activeElement === null || document.activeElement === document.body || document.activeElement === pressed;
  if (!lost) return;
  const target = next?.isConnected ? next : document.querySelector<HTMLElement>('[data-testid="sidebar-new-chat"]');
  target?.focus();
  if (document.activeElement !== target && frames > 0) {
    passing = true;
    requestAnimationFrame(() => focusPastRow(next, pressed, frames - 1));
  }
}

/**
 * Accept or Decline, from the invitation's row or its own page. Accept needs the inviter's chat live, which takes a
 * moment after the app opens: why the last answer did not go is said for a few seconds, since a click that did nothing
 * and said nothing looked broken. `onDeclined`: what follows a Decline that went. `returnFocus`: where the focus goes
 * once Accept went, on the page, where the buttons go with the answer and left it on the page's body; without it (a
 * chat list row), the row's open button. A Decline that takes the invitation away (its row, or its page going home)
 * hands the focus to the next row of the list.
 */
export function useInvitationAnswer(group: Pick<GroupView, "id" | "invitation">, onDeclined?: () => void, returnFocus?: RefObject<HTMLElement | null>) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Problem | null>(null);
  // One with words behind its ⓘ stays until the next press: they went from under a reader's eyes.
  useEffect(() => {
    if (!refused || refused.detail) return;
    const timer = setTimeout(() => setRefused(null), REFUSAL_SHOWN_MS);
    return () => clearTimeout(timer);
  }, [refused]);
  const answer = async (method: "acceptGroupInvitation" | "declineGroupInvitation") => {
    if (busy) return;
    setBusy(true);
    setRefused(null);
    const pressed = document.activeElement;
    // Before the row goes with the answer. The band over a member's kept history stays (no onDeclined, a returnFocus).
    const next = method === "declineGroupInvitation" && (onDeclined || !returnFocus) ? rowAfter(group.id) : undefined;
    try {
      await engine.call(method, { groupId: group.id });
      if (method === "declineGroupInvitation") onDeclined?.();
      if (next !== undefined) focusPastRow(next, pressed);
      // Only if the focus is still on the button (or already dropped with it): the user may have gone on elsewhere.
      // From the chat list (no returnFocus), the row's own open button: the row stays, its buttons go. A Decline on the
      // band over a kept history goes there too, as Accept's: the page stays, and the focus fell to its body.
      else if (document.activeElement === pressed || document.activeElement === document.body) {
        (returnFocus ? returnFocus.current : rowOpen(group.id))?.focus();
      }
    } catch (error) {
      setRefused(refusal(error, group.invitation?.contact, t));
    } finally { setBusy(false); }
  };
  return { busy, refused, answer };
}

/**
 * Why an answer did not go: the inviter's chat not live yet, by the inviter's name; a refusal the app knows (this app
 * offline, or in limited mode) in its own words, as every other group action says it; anything else as a failure, its
 * English behind the ⓘ. Offline and limited mode blamed the inviter, or said only "Try again" for an answer that never goes.
 */
function refusal(error: unknown, contact: string | undefined, t: Translate): Problem {
  const raw = rawError(error);
  if (/not connected/i.test(raw)) return { tone: "error", title: contact ? t("sidebar.group.inviterAway", { contact: isolate(contact) }) : t("sidebar.group.inviterAwayUnknown") };
  const known = knownErrorParts(raw, t);
  return known ? { tone: "error", ...known } : { tone: "error", title: t("sidebar.group.answerFailed"), ...(raw && { detail: raw }) };
}

/** The refusal under Accept and Decline. Its ⓘ is a button of its own: pressing it does not open a chat list's row. */
export function InvitationRefusal({ refused, className }: { refused: Problem; className?: string }) {
  return <div onClick={e => e.stopPropagation()} className={className}><Notice problem={refused} testId="group-answer-refused" /></div>;
}

/**
 * An answer button while an answer goes: busy, not disabled, which would drop a keyboard's focus to the page and leave
 * it there on a refusal. `answer` takes no second press.
 */
const answering = (busy: boolean, describedBy?: string) => ({ "aria-disabled": busy || undefined, "aria-busy": busy || undefined, "aria-describedby": describedBy });

/** An answer button's props. `describedBy`: the id of the group's name, on a chat list row, where the button is not in the row's open button. */
type AnswerProps = Pick<ReturnType<typeof useInvitationAnswer>, "busy" | "answer"> & { describedBy?: string };

/** A chat list row's answer buttons: small on a desktop; a thumb's height on any touch screen (a phone, where the list is the home screen, or a tablet). */
const ROW_BUTTON = "px-3 py-1 text-xs touch:min-h-11 touch:px-4";

/**
 * Accept and Decline, small (a chat list row) or a thumb's height (the invitation's own page). `blocked`: its contact is
 * blocked here, and Decline alone is offered: the line above says why there is no Accept.
 */
export function InvitationButtons({ busy, answer, describedBy, large = false, blocked = false }: AnswerProps & { large?: boolean; blocked?: boolean }) {
  const { t } = useI18n();
  const size = large ? "min-h-11 px-5 text-sm" : ROW_BUTTON;
  return <>
    {!blocked && <button {...answering(busy, describedBy)} data-testid="group-accept" onClick={e => { e.stopPropagation(); void answer("acceptGroupInvitation"); }}
      className={`rounded-lg bg-accent font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] aria-disabled:opacity-40 ${size}`}>{t("chat.file.accept")}</button>}
    <button {...answering(busy, describedBy)} data-testid="group-decline" onClick={e => { e.stopPropagation(); void answer("declineGroupInvitation"); }}
      className={`rounded-lg text-text-secondary hover:bg-surface-hover aria-disabled:opacity-40 ${size}`}>{t("chat.file.decline")}</button>
  </>;
}

/** A group link nobody answered for an hour: its row's action, Try again, knocks again (`acceptGroupInvitation`). */
export function LinkTryAgain({ busy, answer, describedBy }: AnswerProps) {
  const { t } = useI18n();
  return <button {...answering(busy, describedBy)} data-testid="group-link-retry" onClick={e => { e.stopPropagation(); void answer("acceptGroupInvitation"); }}
    className={`rounded-lg bg-accent font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] aria-disabled:opacity-40 ${ROW_BUTTON}`}>{t("group.join.tryAgain")}</button>;
}

/** A taken-back invitation's only action: Delete (it says nothing to whoever took it back). */
export function TakenBackDelete({ busy, answer, describedBy, large = false }: AnswerProps & { large?: boolean }) {
  const { t } = useI18n();
  return <button {...answering(busy, describedBy)} data-testid="group-taken-back-delete" onClick={e => { e.stopPropagation(); void answer("declineGroupInvitation"); }}
    className={`rounded-lg text-text-secondary hover:bg-surface-hover aria-disabled:opacity-40 ${large ? "min-h-11 px-5 text-sm" : ROW_BUTTON}`}>{t("common.delete")}</button>;
}

/**
 * A contact's invitation on its own page (opened from its row, on a phone the only way in): who invited and to what,
 * with Accept and Decline, as the row says it. It was an empty chat with a field that took nothing. `compact`: a band
 * over the history kept from before, for a member invited back. `returnFocus`: what stays on the page once accepted (its ⋮).
 */
export function GroupInvitationCard({ group, compact = false, returnFocus }: { group: GroupView; compact?: boolean; returnFocus?: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const nav = useAppNavigation();
  // Declined from its own page: the group is gone from here, so back to the list, as Delete from this device does.
  // The band keeps its page: a member invited back keeps the group and its history.
  const { busy, refused, answer } = useInvitationAnswer(group, compact ? undefined : nav.home, returnFocus);
  const invitation = group.invitation!;
  const buttons = invitation.takenBack ? <TakenBackDelete busy={busy} answer={answer} large /> : answerable(invitation) && <InvitationButtons busy={busy} answer={answer} large blocked={!!invitation.blocked} />;
  // Taken back by who sent it: who did, and what to do, where the invitation was.
  const taken = invitation.takenBack ? takenBackWords(group, t) : undefined;
  const line = taken ? <span data-testid="group-taken-back"><span className="block font-medium text-text-primary">{taken.title}</span>{taken.next}</span> : invitationLine(invitation, t);
  const why = refused && <InvitationRefusal refused={refused} />;
  if (compact) return <div data-testid="group-invitation" className="border-b border-border bg-surface-alt px-4 py-2 text-xs text-text-secondary">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="min-w-0">{line}</p>
      {buttons && <div className="flex shrink-0 gap-2">{buttons}</div>}
    </div>
    {why && <div className="mt-1">{why}</div>}
  </div>;
  return <div className="flex flex-1 items-center justify-center overflow-y-auto chat-wallpaper px-4">
    <div data-testid="group-invitation" className="w-full max-w-sm rounded-2xl border border-border bg-sidebar-bg/95 p-6 text-center shadow-xl">
      <h2 className="break-words text-base font-semibold text-text-primary">{group.name || t("group.chat.unnamed")}</h2>
      <p className="mt-2 text-sm leading-relaxed text-text-muted">{line}</p>
      {buttons && <div className="mt-4 flex justify-center gap-2">{buttons}</div>}
      {why && <div className="mt-3">{why}</div>}
    </div>
  </div>;
}
