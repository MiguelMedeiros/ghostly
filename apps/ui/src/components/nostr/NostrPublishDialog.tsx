import { useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { NostrDraft, NostrDraftRequest, NostrPublishResult } from "@ghostly/browser/nostr/types";
import { normalizePubkey, shortNpub } from "@ghostly/browser/nostr/social";
import { useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { nostrSignerChoices, signNostrDraft, type NostrSignerChoice } from "../../lib/nostr";
import { Button, Notice, input } from "../wallet/ui";
import { Select } from "../ui/Select";
import { externalLinkProps } from "../../lib/externalLink";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { problemLine } from "../../lib/problemText";
import { findSecret, type SecretFinding } from "../../lib/parse/secrets";
import { SecretGuardDialog } from "../SecretGuardDialog";
import { namesText } from "../../lib/listText";


/**
 * Publication on Nostr, one action at a time: the engine drafts the exact event, the person reads what
 * becomes public and where, chooses their signer, confirms, signs, and the engine sends it to their relays.
 * Nothing leaves before the confirmation; the engine refuses an event that differs from the draft.
 */
export function NostrPublishDialog({ request, onClose, onDone }: { request: NostrDraftRequest; onClose: () => void; onDone?: (result: NostrPublishResult) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<NostrDraft | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [authUrl, setAuthUrl] = useState("");
  const [result, setResult] = useState<NostrPublishResult | null>(null);
  const choices = nostrSignerChoices();
  const [signer, setSigner] = useState<NostrSignerChoice>(choices[0].id);
  const [bunker, setBunker] = useState("");
  const abort = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const close = () => { abort.current?.abort(); onClose(); };
  useDialogFocus(dialog, close);
  const backdrop = useBackdropDismiss(close);

  useEffect(() => {
    let cancelled = false;
    engine.call("nostrDraft", request).then(d => { if (!cancelled) setDraft(d); }, e => { if (!cancelled) setError(problemLine(e, t)); });
    return () => { cancelled = true; };
    // The request is the dialog's reason to exist: a new one is a new dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => abort.current?.abort(), []);
  // Published: the buttons went, and the focus with them to the page. Done takes it, unless it is still on Close.
  useEffect(() => {
    if (result && !dialog.current?.contains(document.activeElement)) done.current?.focus();
  }, [result]);

  // Text that looks like a secret asks first, as the chat composer does: here it becomes public and stays on the relays.
  const [secret, setSecret] = useState<SecretFinding | null>(null);
  const confirm = async (guarded = false) => {
    if (!draft) return;
    const found = guarded ? null : publicTexts(draft.template).map((text) => findSecret(text)).find(Boolean) ?? null;
    if (found) { setSecret(found); return; }
    const controller = new AbortController(); abort.current = controller;
    setBusy(true); setError(""); setAuthUrl("");
    try {
      const event = await signNostrDraft(draft, { signer, bunker, signal: controller.signal, onAuth: setAuthUrl, onProgress: setProgress });
      controller.signal.throwIfAborted();
      setProgress(t("identities.nostr.sending"));
      const r = await engine.call("nostrPublish", { draftId: draft.draftId, event });
      setResult(r);
      onDone?.(r);
    } catch (e) { if (!controller.signal.aborted) setError(problemLine(e, t)); }
    finally { setBusy(false); setProgress(""); setBunker(""); if (abort.current === controller) abort.current = null; }
  };

  const template = draft?.template;
  const published = result ? `${t("identities.nostr.published", { relays: namesText(result.accepted, t) })}${result.rejected.length ? ` ${t("identities.nostr.rejected", { relays: namesText(result.rejected.map(r => `${r.relay} (${r.reason})`), t) })}` : ""}` : "";
  // Padded clear of the notch, the home bar and the sides, as Set status is (StatusPicker.tsx), and no taller than what
  // that leaves.
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 animate-fade-in" {...backdrop}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="nostr-publish-title" data-testid="nostr-publish-dialog"
        className="focus:outline-none w-full max-w-md max-h-[min(90dvh,100%)] overflow-y-auto bg-panel-header border border-border rounded-2xl shadow-2xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <h2 id="nostr-publish-title" className="text-lg font-medium text-text-primary">{draft ? titleOf(request, t) : t("identities.nostr.publish")}</h2>
          <button type="button" aria-label={t("common.close")} data-testid="nostr-publish-close" onClick={close} className="tap-target grid place-items-center w-10 h-10 shrink-0 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-alt cursor-pointer">×</button>
        </div>
        {!draft && !error && <p className="text-xs text-text-muted">{t("identities.nostr.preparing")}</p>}
        {template && !result && <>
          <div className="rounded-xl border border-border bg-surface-alt p-3 text-sm text-text-primary space-y-1" data-testid="nostr-publish-preview">
            {template.kind === 1 && <p className="whitespace-pre-wrap break-words">{template.content}</p>}
            {template.kind === 3 && <p>{template.tags.filter(x => x[0] === "p").length === 1 ? t("identities.nostr.followListOne") : t("identities.nostr.followList", { count: template.tags.filter(x => x[0] === "p").length })}</p>}
            {template.kind === 0 && <dl className="text-xs space-y-0.5">{Object.entries(safeJson(template.content)).map(([k, v]) => <div key={k} className="flex gap-2 min-w-0"><dt className="shrink-0 text-text-muted">{k}</dt><dd className="min-w-0 break-words">{typeof v === "string" ? v : JSON.stringify(v)}</dd></div>)}</dl>}
          </div>
          <Notice tone="warning" testId="nostr-publish-notice">{t("identities.nostr.publicNotice")} {noticeOf(draft!, t)}</Notice>
          {choices.length > 1 && (
            <label className="block space-y-1 text-xs text-text-muted">{t("identities.add.signWith")}
              <Select data-testid="nostr-publish-signer" aria-label={t("identities.add.signWith")} value={signer} onChange={setSigner}
                options={choices.map(c => ({ value: c.id, label: c.id === "nip07" ? t("identities.providers.nostr.signers.nip07.label") : t("identities.providers.nostr.signers.nip46.label") }))} />
            </label>
          )}
          {signer === "nip46" && (
            <label className="block text-xs text-text-muted">{t("identities.nostr.signerLink")}
              <input data-testid="nostr-publish-bunker" type="password" autoComplete="off" value={bunker} onChange={e => setBunker(e.target.value)} placeholder="bunker://…" className={`${input} mt-1`} />
            </label>
          )}
          {authUrl && <p className="text-xs text-text-muted">{t("identities.nostr.approveIn")} <a {...externalLinkProps(authUrl)} className="text-accent underline break-all">{authUrl}</a></p>}
          {progress && <p className="text-xs text-text-muted">{progress}</p>}
          <div className="flex flex-wrap gap-2 justify-end">
            <Button onClick={close} disabled={busy}>{t("common.cancel")}</Button>
            {/* Busy (`loading`), not disabled: the secret question's Send anyway gives the focus back to it as the signing
                starts, and a disabled button would drop it to the page, there still when the publish is refused. */}
            <Button variant="primary" data-testid="nostr-publish-confirm" loading={busy} disabled={signer === "nip46" && !bunker.trim()} onClick={() => void confirm()}>{busy ? t("identities.waiting") : t("identities.nostr.signAndPublish")}</Button>
          </div>
        </>}
        {result && (
          <div className="space-y-3">
            <Notice tone="success" testId="nostr-publish-result">{published}</Notice>
            <div className="flex justify-end"><Button ref={done} variant="primary" onClick={close}>{t("group.share.done")}</Button></div>
          </div>
        )}
        {error && <Notice tone="error" testId="nostr-publish-error">{error}</Notice>}
        {/* What a screen reader hears of the publish: its steps, then where it went. There from the start, so each
            change is read (a live region added with its words often is not). */}
        <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="nostr-publish-status">{published || progress}</p>
      </div>
      {secret && <SecretGuardDialog finding={secret} recipient={t("secretGuard.nostrPublic")} onCancel={() => setSecret(null)} onConfirm={() => { setSecret(null); void confirm(true); }} />}
    </div>
  );
}

/**
 * What the dialog asks to publish, and what that makes public where, in the app's language: the engine's own `summary`
 * and `notice` are its English, for the CLI.
 */
function titleOf(request: NostrDraftRequest, t: Translate): string {
  if (request.action === "note") return t("identities.nostr.post");
  if (request.action === "profile") return t("identities.nostr.updateProfile");
  const key = shortNpub(normalizePubkey(request.target));
  return request.action === "follow" ? t("identities.nostr.titleFollow", { key }) : t("identities.nostr.titleUnfollow", { key });
}

function noticeOf(draft: NostrDraft, t: Translate): string {
  const relays = namesText(draft.relays, t);
  return draft.template.kind === 1 ? t("identities.nostr.noticeNote", { relays })
    : draft.template.kind === 0 ? t("identities.nostr.noticeProfile", { relays })
      : t("identities.nostr.noticeFollows", { relays });
}

/**
 * What a draft makes public, as the person wrote it: a note's text, or a profile's fields one to a line (its JSON's
 * escapes would join the words of an About written on several lines). Each field is also read alone: a field that is
 * nothing but seed words is a seed even when its checksum fails, which the joined text never shows.
 */
function publicTexts(template: NostrDraft["template"]): string[] {
  if (template.kind !== 0) return [template.content];
  const fields = Object.values(safeJson(template.content)).filter((v): v is string => typeof v === "string");
  return [...fields, fields.join("\n")];
}

function safeJson(text: string): Record<string, unknown> {
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
