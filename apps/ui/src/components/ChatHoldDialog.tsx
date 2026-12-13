import { useRef, useState } from "react";
import { HOLD_LIMITS } from "@ghostly/core";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import type { PeerHoldState, PeerLinkState } from "../lib/platform";
import { Switch } from "./wallet/ui";
import { Notice } from "./ui/Notice";
import { useI18n } from "../contexts/I18nContext";
import { problemLine, problemText } from "../lib/problemText";
import { sizeIn } from "../lib/sizeText";
import { fillNames } from "../lib/fillNodes";
import { ownDirection } from "../lib/ownDirection";
import type { Translate } from "../locales/translate";
import { FocusSafeButton } from "./ui/FocusSafeButton";

const mb = (bytes: number, t: Translate) => sizeIn(bytes / 1024 / 1024, "mb", t, bytes < 1024 * 1024 ? 2 : 1, true);

/** Under the chat, above the composer: what waits for the contact, and the hold's last problem with its ⓘ. */
export function ChatHoldLine({ hold, name }: { hold: PeerHoldState; name: string }) {
  const { t, language } = useI18n();
  if (hold.outstanding <= 0 && !hold.error) return null;
  return (
    <div data-testid="hold-indicator" className="px-4 py-1 text-[11px] text-text-secondary bg-surface-alt/60 border-t border-border" role="status">
      {/* The whole sentence, on two lines if need be: cut to one on a 320 px phone, it lost the quota at its end. */}
      {/* The contact's name its own <bdi>: "Ana (2)" keeps its brackets on its side in Arabic. */}
      {hold.outstanding > 0 && <p className="m-0 break-words">{fillNames(t(hold.outstanding === 1 ? "chat.hold.heldOne" : "chat.hold.heldMany", {
        count: hold.outstanding,
        used: new Intl.NumberFormat(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(hold.bytes / 1024 / 1024),
        max: new Intl.NumberFormat(language).format(Math.round(hold.maxBytes / 1024 / 1024)) }), { name })}</p>}
      {hold.error && <Notice testId="hold-error" problem={problemText(hold.error, t)} className="text-[11px]" />}
    </div>
  );
}

/**
 * Store-and-forward for one chat (WISP 404): whether what is sent while the contact is away waits in
 * this device's own storage, sealed for them, and whether this device picks up what they held for it.
 * One switch covers both directions; a way works only when both sides allow it, like payments.
 */
export function ChatHoldDialog({ peer, name, onSave, onClose }: { peer: PeerLinkState; name: string; onSave: (enabled: boolean) => Promise<void>; onClose: () => void }) {
  const hold = peer.hold;
  const initial = hold?.enabled ?? false;
  const [enabled, setEnabled] = useState(initial);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog, onClose);
  const backdrop = useBackdropDismiss(onClose);
  const { t } = useI18n();
  const connected = peer.dataLink === "open";
  const contact = !initial ? t("chat.hold.off") : hold?.peerAllows === undefined ? (connected ? t("chat.hold.contactOnSession") : t("chat.hold.contactOnConnect")) : hold.peerAllows ? t("chat.hold.contactAllows") : t("chat.hold.contactOff");
  // The engine's lifetime, counted from when an item is sent: shown before the chat's hold state has come too.
  const days = Math.round((hold?.ttlMs ?? HOLD_LIMITS.ttlMs) / 86_400_000);
  // What the engine holds: any file up to one bundle, and nothing larger (a picture neither). A string, so `days` stays the count.
  const size = sizeIn(HOLD_LIMITS.maxBundleBytes / 1024 / 1024, "mb", t);
  // Padded clear of the notch, the home bar and the sides, as Set status is (StatusPicker.tsx).
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 animate-fade-in" {...backdrop}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="chat-hold-title" data-testid="chat-hold" className="focus:outline-none w-full max-w-md max-h-full overflow-y-auto bg-panel-header border border-border rounded-2xl shadow-2xl p-5 space-y-4">
        {/* The contact's name (one long word, a nickname of 20 W's) breaks anywhere: unbroken, the dialog scrolled
            sideways on a phone, and in Arabic the title's start was drawn off the dialog. */}
        <div className="[overflow-wrap:anywhere]">
          <h2 id="chat-hold-title" className="text-lg font-medium text-text-primary">{fillNames(t("chat.hold.title"), { name })}</h2>
          <p className="text-xs text-text-muted mt-1">{fillNames(t("chat.hold.intro", { days, size }), { name })}</p>
        </div>
        <div className="bg-surface rounded-xl divide-y divide-border">
          {/* As a Settings row (layout/Section.tsx): the words keep 12rem and the switch goes under them when both do not
              fit. Beside it on a phone at 200% text size, they had ~45 px and "l'absence" ran under the switch. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <div className="min-w-0 flex-[1_1_12rem]">
              <p className="text-sm text-text-primary">{t("chat.hold.switch")}</p>
              <p className="text-[11px] text-text-secondary" data-testid="chat-hold-contact">{contact}</p>
            </div>
            <Switch testId="chat-hold-toggle" label={t("chat.hold.switch")} checked={enabled} busy={busy} onChange={setEnabled} />
          </div>
          <div className="px-4 py-3 space-y-1">
            <p className="text-[11px] text-text-secondary" data-testid="chat-hold-storage">{hold?.storage ? t("chat.hold.storage") : t("chat.hold.noStorage")}</p>
            <p className="text-[11px] text-text-secondary" data-testid="chat-hold-quota">
              {hold ? fillNames(t("chat.hold.quota", { count: hold.outstanding, max: hold.maxItems, bytes: mb(hold.bytes, t), maxBytes: mb(hold.maxBytes, t) }), { name }) : t("chat.hold.nothing")}
            </p>
            {hold?.refused ? <p className="text-[11px] text-danger" data-testid="chat-hold-refused">{hold.refused === 1 ? fillNames(t("chat.hold.refusedOne"), { name }) : fillNames(t("chat.hold.refusedMany", { count: hold.refused }), { name })}</p> : null}
            {hold?.error && <Notice testId="chat-hold-error" problem={problemText(hold.error, t)} className="text-[11px]" />}
          </div>
        </div>
        <p className="text-[11px] text-text-muted">{t("chat.hold.privacy")}</p>
        {error && <p role="alert" dir={ownDirection(error)} className="text-xs text-danger">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 max-md:min-h-11 rounded-lg text-sm bg-surface-alt text-text-primary border border-border hover:bg-surface-hover cursor-pointer">{t("common.cancel")}</button>
          {/* Busy while it saves, not disabled: that would drop a keyboard's focus to the page, and keep it there on a refusal. */}
          <FocusSafeButton type="button" data-testid="chat-hold-save" disabled={enabled === initial && !busy} aria-disabled={busy || undefined} aria-busy={busy || undefined}
            onClick={() => { if (busy) return; setBusy(true); setError(""); void onSave(enabled).then(onClose, (e) => { setError(problemLine(e, t)); setBusy(false); }); }}
            className="px-4 py-2 max-md:min-h-11 rounded-lg text-sm font-semibold bg-accent forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] text-on-accent hover:bg-accent-hover cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:cursor-not-allowed">
            {busy ? t("chat.hold.saving") : t("common.save")}
          </FocusSafeButton>
        </div>
      </div>
    </div>
  );
}
