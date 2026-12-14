import { useId, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useBackdropDismiss, useQuestionDialog, useBackCloses } from "../hooks/useDismiss";
import { useI18n } from "../contexts/I18nContext";
import { fillNames, fillNodes, listNodes } from "../lib/fillNodes";

/**
 * Handing the admin role over, asked before it happens: a group has one admin, so I stop being it, and only the member
 * who gets it can give it back. The button sits in a list, beside Remove, one tap from the next row's.
 * It opens over the members list, inside it in React's tree: its Escape stops here and leaves the list open.
 * Closed, it gives the focus back to the button that asked; once that button is gone (confirmed), to `returnFocus`.
 * `linkEnds`: a private group's link works from the admin's app, so the one shared so far stops working.
 * `invited`: the contacts I invited who have not answered yet, by name: the new admin never invited them, so my
 * invitations are taken back (engine `makeAdmin`), and the question says so before, not after.
 */
export function MakeAdminDialog({ name, linkEnds = false, invited = [], returnFocus, onClose, onConfirm }: { name: string; linkEnds?: boolean; invited?: readonly string[]; returnFocus?: RefObject<HTMLElement | null>; onClose(): void; onConfirm(): void }) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null), cancel = useRef<HTMLButtonElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  useQuestionDialog(dialog, cancel, returnFocus);
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose(); }} aria-labelledby={`${id}-title`} aria-describedby={`${id}-body`}
    data-testid="group-make-admin-dialog" className="m-auto w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))] max-w-sm max-h-[min(90dvh,calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom))))] overflow-y-auto rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <h2 id={`${id}-title`} className="break-words text-base font-semibold">{fillNames(t("group.makeAdmin.title"), { name })}</h2>
    <p id={`${id}-body`} className="mt-2 break-words text-sm text-text-muted">{fillNames(t("group.makeAdmin.body"), { name })}{linkEnds && <> {fillNames(t("group.link.endsOnHandover"), { name })}</>}{invited.length > 0 && <> {fillNodes(t("group.makeAdmin.invitesWithdrawn", { count: invited.length }), { names: listNodes(invited, t, "long"), name: <bdi>{name}</bdi> })}</>}</p>
    <div className="mt-5 flex flex-wrap justify-end gap-2">
      <button ref={cancel} onClick={onClose} className="min-h-11 rounded-lg px-4 text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("common.cancel")}</button>
      <button onClick={onConfirm} data-testid="group-make-admin-confirm"
        className="min-h-11 rounded-lg bg-accent px-4 text-sm font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:ring-2 focus-visible:ring-accent">{t("group.members.makeAdmin")}</button>
    </div>
  </dialog>, document.body);
}
