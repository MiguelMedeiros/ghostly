import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { COMMUNITY_LIMITS, groupName } from "@ghostly/core";
import { useBackdropDismiss, useBackCloses } from "../hooks/useDismiss";
import { engine } from "@ghostly/browser/platform/engine";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { useGroupNameField } from "../hooks/useGroupNameField";
import { useEngineValue } from "../lib/engineState";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";
import { SecretGuardDialog } from "./SecretGuardDialog";
import { findSecret, type SecretFinding } from "../lib/parse/secrets";
import { useNoLinksHint } from "../hooks/useNoLinksHint";

type Kind = "community" | "mesh";
const kinds = (t: Translate): { kind: Kind; title: string; body: string }[] => [
  { kind: "community", title: t("group.create.community"), body: t("group.create.communityHint", { count: COMMUNITY_LIMITS.members }) },
  { kind: "mesh", title: t("group.create.private"), body: t("group.create.privateHint") },
];

/**
 * Names a new group and says which kind. It opens on its link, the way people come in. Closed without a group
 * (Cancel, Escape, the backdrop), it gives the focus back to what opened it, or to `returnFocus` when that is gone
 * (New ▾'s Group row goes with its menu); a group made opens on its own page instead.
 */
export function NewGroupDialog({ onClose, onCreated, returnFocus }: { onClose(): void; onCreated(groupId: string): void; returnFocus?: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const { ref: input, ...nameField } = useGroupNameField(name, setName);
  const [kind, setKind] = useState<Kind>("community");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const backdrop = useBackdropDismiss(onClose);
  useBackCloses(onClose);
  // An app with no transport for a group's links (no WebRTC, no native transport) could make the group and show its
  // link, but never let anyone in, nor reach a member (GroupConnection says the same once in). It says so here instead.
  // Read alone (lib/engineState): the whole state drew the dialog again on every change, up to 20 a second while a file moves.
  const noLinks = useEngineValue(state => state?.transport.groupLinks === false);
  const noLinksHint = useNoLinksHint();
  const created = useRef(false);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null, opener = returnFocus?.current;
    const element = dialog.current!; element.showModal(); input.current?.focus();
    return () => {
      element.close();
      if (created.current) return;
      const back = before && before !== document.body && before.isConnected ? before : opener;
      back?.focus();
    };
  }, [returnFocus, input]);
  // A name with nothing visible in it (a zero-width space, a direction mark) is refused as the engine refuses it.
  const named = !!groupName(name);
  // A name that looks like a secret asks first, as the chat composer does: everyone let in reads it.
  const [secret, setSecret] = useState<SecretFinding | null>(null);
  const submit = async (confirmed = false) => {
    if (!named || busy || noLinks) return;
    const found = confirmed ? null : findSecret(name);
    if (found) { setSecret(found); return; }
    setBusy(true); setError(null);
    try {
      const { groupId } = await engine.call("createGroup", { name: name.trim(), profile: kind });
      // The link is what a group is for: it is on from the start, and the group opens on it.
      await engine.call("enableGroupLink", { groupId }).catch(() => {});
      created.current = true;
      onCreated(groupId);
    }
    catch (e) { setError(e instanceof Error ? problemText(e, t) : { tone: "error", title: t("group.create.failed") }); setBusy(false); }
  };
  return createPortal(<dialog ref={dialog} {...backdrop} onCancel={e => { e.preventDefault(); onClose(); }} aria-labelledby={`${id}-title`} data-testid="new-group-dialog"
    className="m-auto w-[calc(100%_-_2_*_max(1rem,env(safe-area-inset-left),env(safe-area-inset-right)))] max-w-sm max-h-[min(90dvh,calc(100dvh_-_2_*_max(0.75rem,env(safe-area-inset-top),env(safe-area-inset-bottom))))] overflow-y-auto rounded-2xl border border-border bg-sidebar-bg p-5 text-text-primary shadow-2xl backdrop:bg-black/60">
    <h2 id={`${id}-title`} className="text-base font-semibold">{t("group.create.title")}</h2>
    <p className="mt-1 text-sm text-text-muted">{t("group.create.hint")}</p>
    <form className="mt-4" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <input ref={input} value={name} {...nameField} placeholder={t("group.rename.label")} aria-label={t("group.rename.label")} data-testid="new-group-name"
        className="w-full rounded-lg bg-input-bg border border-field-border px-3 py-2 text-sm text-text-primary placeholder-text-muted focus:outline-none focus:border-accent focus:ring-2 focus:ring-focus-ring touch:min-h-11" />
      <div role="radiogroup" aria-label={t("group.create.kind")} className="mt-3 grid gap-2">
        {kinds(t).map(k => <label key={k.kind} data-testid={`new-group-kind-${k.kind}`}
          className={`flex cursor-pointer gap-3 rounded-lg border px-3 py-2.5 transition-colors ${kind === k.kind ? "border-accent bg-accent/10" : "border-border hover:bg-surface-hover"}`}>
          <input type="radio" name={`${id}-kind`} value={k.kind} checked={kind === k.kind} onChange={() => setKind(k.kind)} className="mt-1 accent-accent" />
          <span><span className="block text-sm font-semibold">{k.title}</span><span className="block text-xs text-text-muted">{k.body}</span></span>
        </label>)}
      </div>
      {noLinks && <p className="mt-3 rounded-lg border border-border px-3 py-2 text-xs text-text-muted" data-testid="new-group-no-webrtc">
        <span className="block text-sm font-semibold text-text-primary">{t("group.connection.noWebrtc")}</span>{noLinksHint}</p>}
      {error && <Notice problem={error} className="mt-2 text-sm" />}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className="min-h-11 rounded-lg px-4 text-sm hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent">{t("common.cancel")}</button>
        {/* While it works, a press does nothing; not disabled, which would drop the focus to the page (and keep it there if refused). */}
        <button type="submit" disabled={!named || noLinks} aria-disabled={busy || undefined} aria-busy={busy || undefined} data-testid="new-group-create"
          className="min-h-11 rounded-lg bg-accent px-4 text-sm font-semibold text-panel-header hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] forced-colors:disabled:border-[color:GrayText] disabled:opacity-40 aria-disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">{t("group.create.create")}</button>
      </div>
    </form>
    {secret && <SecretGuardDialog finding={secret} onCancel={() => setSecret(null)} onConfirm={() => { setSecret(null); void submit(true); }} />}
  </dialog>, document.body);
}
