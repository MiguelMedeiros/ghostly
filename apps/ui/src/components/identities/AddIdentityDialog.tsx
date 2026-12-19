import { useEffect, useRef, useState, type RefObject } from "react";
import { identityStatement, type IdentityStatement } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { availableSigners } from "@ghostly/browser/proofs/verify";
import type { ApprovalRequest, IdentityProofProvider, IdentitySigner, SignerContext, SignerInstructions } from "@ghostly/browser/proofs/contract";
import { tabbables, useBackdropDismiss, useDialogFocus } from "../../hooks/useDismiss";
import { useMoneyCopy } from "../../hooks/useMoneyCopy";
import { addableProviders, identityPlatform, signInWindowLeftOpen } from "../../lib/identities";
import { FieldGrid } from "../layout";
import { Button, Notice, chosenInForcedColors, input } from "../wallet/ui";
import { ProviderMark, StatusPill } from "./ProviderMark";
import { ApprovalPanel } from "./ApprovalPanel";
import { Select } from "../ui/Select";
import { SubjectPreviewFacts } from "./SubjectPreview";
import { applicableSigners, useSubjectPreview } from "./useSubjectPreview";
import { externalLinkProps } from "../../lib/externalLink";
import { useI18n } from "../../contexts/I18nContext";
import { focusLost } from "../../lib/focus";
import { problemText, type Problem } from "../../lib/problemText";
import { localProvider } from "../../lib/providerWords";
import { exactText } from "../../lib/exactText";
import { listText } from "../../lib/listText";
import { radioGroupKeys, radioTabStop } from "../../lib/radioGroup";
import { CopiedStatus } from "../chat/LinkQrDialog";
import { FocusSafeButton } from "../ui/FocusSafeButton";

const VALIDITY = [7, 30, 90, 180, 365];

/** A statement waiting for its evidence: shown to the person (instructions), then checked by the engine. */
interface Pending { draftId: string; statement: IdentityStatement; instructions?: SignerInstructions }

/**
 * Identities → Add. Renders any provider from its descriptor: pick the kind of identity, the
 * signer, the subject and how long it lasts; then the signer's flow by its kind. The engine verifies the
 * evidence exactly as a contact will before anything is saved. Closed, the focus goes back to what opened it, or to
 * `fallback` once that is gone (a Renew leaves with its proof's panel when the new proof comes up; an interrupted
 * sign-in's Try again goes with its notice as the dialog opens).
 */
export function AddIdentityDialog({ onClose, fallback }: { onClose: () => void; fallback?: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const providers = addableProviders();
  const platform = identityPlatform();
  // Always the picker first, even with one provider: the flow is the same whatever is registered.
  const [picked, setProvider] = useState<IdentityProofProvider | null>(null);
  // Its words in the app's language, again when the language changes while the dialog is open.
  const provider = picked && localProvider(picked, t);
  /** The card whose details are open in the picker (reading, not adding). */
  const [about, setAbout] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [subject, setSubject] = useState("");
  // A subject the provider can look up first (a DID) shows what it is, and decides which signers apply.
  const preview = useSubjectPreview(provider, subject);
  const previewFirst = !!provider?.subject.preview;
  const signers = provider ? applicableSigners(availableSigners(provider, platform), preview) : [];
  const [signerId, setSignerId] = useState("");
  const signer: IdentitySigner<unknown> | undefined = signers.find(s => s.id === signerId) ?? signers[0];
  const [days, setDays] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [pasted, setPasted] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<Problem | string>(""), [progress, setProgress] = useState(""), [authUrl, setAuthUrl] = useState("");
  /** The subject Continue refused (its `error` is about it): marked on its field until it is changed. */
  const [refusedSubject, setRefusedSubject] = useState<string | null>(null);
  /** A request the signer waits on elsewhere (Pubky Passport, Pubky Ring): shown in place of the form. */
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const abort = useRef<AbortController | null>(null);
  const draft = useRef<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  const close = () => {
    abort.current?.abort();
    if (draft.current) void engine.call("cancelIdentityProof", { draftId: draft.current }).catch(() => {});
    draft.current = null; setValues({}); setPasted("");
    onClose();
  };
  /**
   * A record or file to publish is put up elsewhere, slowly, and its value works only with this draft: a stray Escape,
   * tap beside the sheet, Back or Cancel asks first. Asked, the same again answers it: the steps stay.
   */
  const [leaving, setLeaving] = useState(false);
  const askFirst = !!pending && signer?.kind === "publish";
  const requestClose = () => { if (leaving) setLeaving(false); else if (askFirst) setLeaving(true); else close(); };
  useDialogFocus(dialog, requestClose, undefined, fallback);
  const backdrop = useBackdropDismiss(requestClose);
  useEffect(() => () => abort.current?.abort(), []);

  // Each step replaces the control that led to it, and the focus would fall to the page: the step takes it instead.
  // The picker gives it to the card that was chosen, the form to its first field, the steps to run to their list.
  const step = !provider ? "picker" : pending ? "steps" : approval ? "approval" : "form";
  const shownStep = useRef(step);
  const chosen = useRef<string | null>(null);
  const region = useRef<HTMLDivElement>(null), back = useRef<HTMLButtonElement>(null), steps = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    const at = document.activeElement;
    if (at && at !== document.body && dialog.current?.contains(at)) return;
    const card = step === "picker" && chosen.current ? dialog.current?.querySelector<HTMLElement>(`[data-testid="add-identity-${chosen.current}"]`) : null;
    const target = card ?? (step === "steps" && steps.current?.childElementCount ? steps.current : region.current && tabbables(region.current).find(el => el !== back.current));
    (target ?? dialog.current)?.focus();
  }, [step]);
  // The question takes the focus on Keep open; answered, the steps have it again.
  const keep = useRef<HTMLButtonElement>(null), asked = useRef(false);
  useEffect(() => {
    if (leaving) keep.current?.focus();
    else if (asked.current) steps.current?.focus();
    asked.current = leaving;
  }, [leaving]);
  // A refusal empties a secret (a bunker:// link), which leaves the button pressed disabled: the field to paste it again takes the keys.
  useEffect(() => {
    if (busy || !focusLost()) return;
    [...region.current?.querySelectorAll<HTMLInputElement>('input[type="password"]') ?? []].find(f => !f.value)?.focus();
  }, [busy]);

  /** Stopped by the person: nothing to do, and nothing was saved. A sign-in window left open (the extension's) is said too. */
  const cancelled = (): Problem => ({ tone: "error", title: t("identities.add.cancelled"), next: signInWindowLeftOpen() ? t("identities.signInWindowOpen") : undefined });
  /** Cancel while a signer works: a check already running is stopped with its draft, so the engine saves nothing. */
  const stop = () => {
    abort.current?.abort();
    if (draft.current) void engine.call("cancelIdentityProof", { draftId: draft.current }).catch(() => {});
    draft.current = null; setProgress(""); setError(cancelled());
  };
  /**
   * The steps' Cancel while a redirect sign-in waits in a window the app cannot close (the extension's): back to the
   * form, which says to close that window, rather than the dialog going and leaving the window unexplained. The form's
   * controls come back at once, so the keys land on its first one, not on a Cancel that goes once the wait has ended.
   */
  const cancelSteps = () => {
    if (busy && signer?.kind === "redirect" && signInWindowLeftOpen()) { stop(); setPending(null); setBusy(false); } else requestClose();
  };
  const validity = days || provider?.validity.defaultDays || 30;
  const validityOptions = provider ? [...new Set([...VALIDITY.filter(d => d <= provider.validity.maxDays), provider.validity.defaultDays])].sort((a, b) => a - b) : [];
  const choose = (p: IdentityProofProvider) => { chosen.current = p.id; setProvider(p); setSignerId(""); setSubject(p.subject.options?.[0]?.value ?? ""); setDays(0); setError(""); };

  async function begin(forSubject: string): Promise<Pending> {
    const { draftId, binding } = await engine.call("beginIdentityProof", { provider: provider!.id, subject: forSubject, validityDays: validity });
    draft.current = draftId;
    return { draftId, statement: identityStatement(binding) };
  }
  async function complete(draftId: string, evidence: unknown) {
    setProgress(t("identities.add.checking"));
    await engine.call("completeIdentityProof", { draftId, evidence });
    draft.current = null;
    close();
  }
  async function run(work: (ctx: SignerContext) => Promise<void>) {
    const controller = new AbortController(); abort.current = controller;
    setBusy(true); setError(""); setProgress(""); setAuthUrl(""); setApproval(null);
    const ctx: SignerContext = { values, signal: controller.signal, onAuthUrl: setAuthUrl, onProgress: setProgress,
      onApproval: request => { if (!controller.signal.aborted) setApproval(request); } };
    try { await work(ctx); }
    catch (e) { if (!controller.signal.aborted) setError(problemText(e, t)); setProgress(""); }
    finally { setBusy(false); setApproval(null); if (abort.current === controller) abort.current = null; setValues(v => Object.fromEntries(Object.keys(v).map(k => [k, signer?.kind === "in-app" && signer.fields?.find(f => f.name === k)?.kind === "secret" ? "" : v[k]]))); }
  }

  const start = () => void run(async ctx => {
    if (!provider || !signer) return;
    if (signer.kind === "in-app") {
      await signer.run(ctx, async session => {
        setProgress(t("identities.add.askingSigner"));
        const p = await begin(await session.subject());
        ctx.signal.throwIfAborted();
        const evidence = await session.sign(p.statement);
        ctx.signal.throwIfAborted();
        await complete(p.draftId, evidence);
      });
    } else {
      // A redirect signer opens its popup in the next click: that needs the click's user activation,
      // which an engine round trip here would use up.
      const p = await begin(subject).catch(e => { setRefusedSubject(subject); throw e; });
      setPending({ ...p, instructions: signer.kind === "redirect" ? undefined : signer.instructions(p.statement) });
    }
  });
  const finish = () => void run(async ctx => {
    if (!pending || !signer) return;
    if (signer.kind === "redirect") {
      // Called synchronously from the click: nothing is awaited before start().
      const evidence = signer.start(pending.statement, ctx);
      setProgress(t("identities.add.continueIn", { provider: provider!.label }));
      const token = await evidence;
      ctx.signal.throwIfAborted();
      await complete(pending.draftId, token);
    } else if (signer.kind === "external-tool") await complete(pending.draftId, await signer.parse(pasted, pending.statement));
    else if (signer.kind === "publish") await complete(pending.draftId, await signer.evidence(pending.statement));
  });

  const needsSubject = signer && signer.kind !== "in-app";
  const subjectStop = radioTabStop(provider?.subject.options?.map(o => ({ checked: subject === o.value, disabled: busy })) ?? []);
  const card = (p: IdentityProofProvider) => <ProviderCard key={p.id} provider={localProvider(p, t)} open={about === p.id} onAbout={() => setAbout(about === p.id ? null : p.id)} onChoose={() => choose(p)} />;
  const basic = providers.filter(p => !p.advanced), more = providers.filter(p => p.advanced);
  const signerChoice = <>
    {signers.length > 1 && (
      <label className="block space-y-1 text-xs text-text-muted">{t("identities.add.signWith")}
        <Select data-testid="add-identity-signer" aria-label={t("identities.add.signWith")} value={signer?.id ?? ""} disabled={busy} onChange={id => { setSignerId(id); setError(""); }}
          options={signers.map(s => ({ value: s.id, label: s.label }))} />
      </label>
    )}
    {signer?.description && <p className="text-xs text-text-muted"><bdi>{signer.description}</bdi></p>}
  </>;
  const fieldsFilled = signer?.kind !== "in-app" || (signer.fields ?? []).every(f => f.optional || values[f.name]?.trim());
  // A refused subject or pasted signature is said on its field too: a screen reader on it hears why, not a valid field.
  const refusedBy = (id: string, refused: boolean) => refused ? { "aria-invalid": true, "aria-describedby": id } : {};
  const subjectRefused = previewFirst && preview.status === "error" ? refusedBy("add-identity-preview-error-text", true)
    : refusedBy("add-identity-error-text", !!error && refusedSubject === subject);
  // Changed, the subject Continue refused is not there any more: nor is its refusal.
  const editSubject = (value: string) => { setSubject(value); if (refusedSubject !== null) { setRefusedSubject(null); setError(""); } };
  const pasteRefused = refusedBy("add-identity-error-text", !!error);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 max-md:p-0 animate-fade-in" {...backdrop}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="add-identity-title" data-testid="add-identity"
        className="sheet sheet-padded focus:outline-none w-full max-w-lg max-h-full overflow-y-auto bg-panel-header border border-border rounded-2xl shadow-2xl p-5 space-y-4 @container">
        {/* The progress line below, said out loud (a check can take 30 s): always there, so its first words are heard. */}
        <p role="status" data-testid="add-identity-progress-live" className="sr-only">{progress}</p>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="add-identity-title" className="text-lg font-medium text-text-primary">{t("identities.ghostly.addOne")}</h2>
            <p className="text-xs text-text-muted mt-1">{t("identities.add.lead")}</p>
          </div>
          <button type="button" aria-label={t("common.close")} onClick={requestClose} className="tap-target grid place-items-center w-10 h-10 touch:w-[44px] touch:h-[44px] shrink-0 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-alt cursor-pointer">×</button>
        </div>

        {!provider ? (
          providers.length ? (
            <div ref={region} className="space-y-3">
              {basic.length > 0 && <div role="list" aria-label={t("identities.add.kinds")}><FieldGrid min="22rem" max={2}>{basic.map(card)}</FieldGrid></div>}
              {more.length > 0 && <AdvancedProviders open={advanced || !basic.length} onToggle={() => setAdvanced(!advanced)} labels={more.map(p => localProvider(p, t).label)}>
                <FieldGrid min="22rem" max={2}>{more.map(card)}</FieldGrid>
              </AdvancedProviders>}
            </div>
          ) : <Notice>{t("identities.add.none")}</Notice>
        ) : pending ? (
          <div ref={region} className="space-y-3">
            <p className="text-sm text-text-primary"><bdi>{signer?.label}</bdi></p>
            {signer?.kind === "redirect" && <p className="text-sm text-text-secondary">{t("identities.add.redirectHint", { provider: provider!.label })}</p>}
            <ol ref={steps} tabIndex={-1} data-testid="add-identity-steps" className="space-y-3 list-decimal ps-5 text-sm text-text-secondary focus:outline-none">
              {pending.instructions?.steps.map((step, i) => (
                <li key={i} className="space-y-2">
                  <p><bdi>{step.text}</bdi></p>
                  {step.copy && <CopyBlock text={step.copy} step={i + 1} testId={`add-identity-copy-${i}`} />}
                </li>
              ))}
            </ol>
            {signer?.kind === "external-tool" && pending.instructions?.paste && (
              <label className="block text-xs text-text-muted">{pending.instructions.paste.label}
                {pending.instructions.paste.multiline
                  ? <textarea data-testid="add-identity-paste" className={`${input} touch:min-h-11 mt-1 h-32 font-mono`} value={pasted} onChange={e => setPasted(e.target.value)} placeholder={pending.instructions.paste.placeholder} {...exactText} {...pasteRefused} />
                  : <input data-testid="add-identity-paste" className={`${input} touch:min-h-11 mt-1 font-mono`} value={pasted} onChange={e => setPasted(e.target.value)} placeholder={pending.instructions.paste.placeholder} {...exactText} autoComplete="off" {...pasteRefused} />}
              </label>
            )}
            {leaving ? (
              <div role="group" aria-labelledby="add-identity-leave-title" aria-describedby="add-identity-leave-body" data-testid="add-identity-leave" className="space-y-2 rounded-xl border border-border p-3">
                <p id="add-identity-leave-title" className="text-sm font-medium text-text-primary">{t("identities.add.leaveTitle")}</p>
                <p id="add-identity-leave-body" className="text-xs text-text-muted">{t("identities.add.leaveBody")}</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button className="touch:min-h-11" onClick={close}>{t("common.close")}</Button>
                  <Button ref={keep} variant="primary" className="touch:min-h-11" onClick={() => setLeaving(false)}>{t("identities.add.keepOpen")}</Button>
                </div>
              </div>
            ) : <div className="flex flex-wrap justify-end gap-2">
              <Button className="touch:min-h-11" onClick={cancelSteps}>{t("common.cancel")}</Button>
              <Button variant="primary" className="touch:min-h-11" data-testid="add-identity-finish" loading={busy} disabled={signer?.kind === "external-tool" && !pasted.trim()} onClick={finish}>{busy ? (signer?.kind === "redirect" ? t("identities.waiting") : t("identities.contact.checking")) : signer?.kind === "publish" ? t("identities.add.checkAndSave") : signer?.kind === "redirect" ? t("identities.add.continueWith", { provider: provider!.label }) : t("identities.add.verifyAndSave")}</Button>
            </div>}
          </div>
        ) : approval ? (
          <div ref={region} className="space-y-4">
            <div className="flex items-center gap-3">
              <ProviderMark provider={provider.id} />
              <p className="min-w-0 flex-1 text-sm text-text-primary"><bdi>{provider.label}</bdi></p>
            </div>
            <ApprovalPanel request={approval} onCancel={() => { abort.current?.abort(); setApproval(null); setProgress(""); setError(cancelled()); }} />
          </div>
        ) : (
          <div ref={region} className="space-y-4">
            <div className="flex items-center gap-3">
              <ProviderMark provider={provider.id} subject={needsSubject ? subject : undefined} />
              <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="text-sm text-text-primary"><bdi>{provider.label}</bdi></p>
                <CategoryPill provider={provider} />
              </div>
              <Button ref={back} className="touch:min-h-11" disabled={busy} onClick={() => { setProvider(null); setError(""); }}>{t("common.back")}</Button>
            </div>
            <ProviderAbout provider={provider} testId="add-identity-about" />
            {!previewFirst && signerChoice}
            {signer?.kind === "in-app" && signer.fields?.map(f => (
              <label key={f.name} className="block text-xs text-text-muted">{f.label}
                <input data-testid={`add-identity-field-${f.name}`} className={`${input} touch:min-h-11 mt-1`} type={f.kind === "secret" ? "password" : "text"} autoComplete="off" {...exactText}
                  value={values[f.name] ?? ""} placeholder={f.placeholder} disabled={busy} onChange={e => setValues({ ...values, [f.name]: e.target.value })} />
                {f.help && <span className="block mt-1">{f.help}</span>}
              </label>
            ))}
            {needsSubject && (provider.subject.options ? (
              <div className="text-xs text-text-muted" role="radiogroup" aria-label={provider.subject.label} data-testid="add-identity-subject" data-value={subject}
                onKeyDown={e => radioGroupKeys(e, { choose: true })}>{provider.subject.label}
                <div className="mt-1 grid gap-2 grid-cols-2 @sm:grid-cols-3">
                  {provider.subject.options.map((o, i) => (
                    <FocusSafeButton key={o.value} type="button" role="radio" aria-checked={subject === o.value} disabled={busy} onClick={() => setSubject(o.value)} tabIndex={i === subjectStop ? 0 : -1}
                      className={`flex items-center gap-2 touch:min-h-11 rounded-xl border p-2 text-sm cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${subject === o.value ? `border-accent bg-accent/5 text-text-primary ${chosenInForcedColors}` : "border-border text-text-secondary hover:bg-surface-alt"}`}>
                      <ProviderMark provider={provider.id} subject={o.value} /><span className="truncate">{o.label}</span>
                    </FocusSafeButton>
                  ))}
                </div>
              </div>
            ) : (
              <label className="block text-xs text-text-muted">{provider.subject.label}
                <input data-testid="add-identity-subject" className={`${input} touch:min-h-11 mt-1 font-mono`} value={subject} placeholder={provider.subject.placeholder} disabled={busy} {...exactText} autoComplete="off" {...subjectRefused} onChange={e => editSubject(e.target.value)} />
                {provider.subject.help && <span className="block mt-1">{provider.subject.help}</span>}
              </label>
            ))}
            {previewFirst && <SubjectPreviewFacts state={preview} errorId="add-identity-preview-error-text" />}
            {previewFirst && preview.status === "ok" && signerChoice}
            <label className="block space-y-1 text-xs text-text-muted">{t("identities.add.validFor")}
              <Select data-testid="add-identity-validity" aria-label={t("identities.add.validFor")} value={String(validity)} disabled={busy} onChange={d => setDays(Number(d))}
                options={validityOptions.map(d => ({ value: String(d), label: d === 1 ? t("identities.add.dayOne") : t("identities.add.days", { count: d }) }))} />
            </label>
            <p className="text-xs text-text-muted"><bdi>{provider.privacy}</bdi> {t("identities.add.linkable")}</p>
            {provider.experimental && <Notice tone="warning">{t("identities.add.experimental")}</Notice>}
            <div className="flex flex-wrap justify-end gap-2">
              {busy && <Button className="touch:min-h-11" onClick={stop}>{t("common.cancel")}</Button>}
              <Button variant="primary" className="touch:min-h-11" data-testid="add-identity-start" loading={busy} disabled={!signer || !fieldsFilled || (needsSubject && !subject.trim()) || (previewFirst && preview.status !== "ok")} onClick={start}>
                {busy ? t("identities.waiting") : signer?.action ?? (signer?.kind === "in-app" ? t("identities.add.signWithNamed", { signer: signer.label.replace(/ \(.*\)$/, "") }) : t("identities.add.continue"))}
              </Button>
            </div>
          </div>
        )}
        {authUrl && <a {...externalLinkProps(authUrl)} className="block text-xs text-accent underline">{t("identities.add.openSigner")}</a>}
        {progress && <Notice testId="add-identity-progress">{progress}</Notice>}
        {/* A refusal in a few words; the record, file or key it names behind the ⓘ. */}
        {error && (typeof error === "string" ? <Notice tone="error" testId="add-identity-error" textId="add-identity-error-text">{error}</Notice> : <Notice problem={error} testId="add-identity-error" textId="add-identity-error-text" />)}
      </div>
    </div>
  );
}

/** Kinds of identity for people who know what they are (DIDs): folded under "Advanced" so they do not crowd the picker. */
function AdvancedProviders({ open, onToggle, labels, children }: { open: boolean; onToggle: () => void; labels: string[]; children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="space-y-2">
      <button type="button" data-testid="add-identity-advanced" aria-expanded={open} aria-controls="add-identity-advanced-list" onClick={onToggle}
        className="flex items-center gap-1.5 min-h-11 text-xs font-medium text-text-secondary hover:text-text-primary cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`transition-transform ${open ? "rotate-90" : "rtl:-scale-x-100"}`}><path d="m9 6 6 6-6 6" /></svg>
        {t("identities.add.advanced")}<span className="font-normal text-text-muted">· {listText(labels, t)}</span>
      </button>
      {open && <div id="add-identity-advanced-list" role="list" aria-label={t("identities.add.advancedKinds")}>{children}</div>}
    </div>
  );
}

function CategoryPill({ provider }: { provider: IdentityProofProvider }) {
  const { t } = useI18n();
  return <StatusPill>{provider.category === "provider-attested" ? t("identities.add.attested") : t("identities.card.yourOwnKey")}</StatusPill>;
}

/**
 * One kind of identity in the picker: its mark, name, category and one line, to be recognized at a glance.
 * The card starts adding it; "About" opens the explanation in place, for reading without starting.
 */
function ProviderCard({ provider: p, open, onAbout, onChoose }: { provider: IdentityProofProvider; open: boolean; onAbout: () => void; onChoose: () => void }) {
  const aboutId = `add-identity-about-${p.id}`;
  const { t } = useI18n();
  return (
    <div role="listitem" data-testid={`add-identity-card-${p.id}`} className="@container rounded-xl border border-border">
      <div className="flex items-stretch">
        <button type="button" data-testid={`add-identity-${p.id}`} onClick={onChoose}
          className="flex flex-1 min-w-0 items-center gap-3 p-3 min-h-11 text-start rounded-s-xl hover:bg-surface-alt cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">
          <ProviderMark provider={p.id} />
          <span className="min-w-0 flex-1">
            {/* The category beside the name where the card is wide enough for every name, under it otherwise: never a mix. */}
            <span className="flex flex-col items-start gap-y-1 @md:flex-row @md:items-center @md:gap-x-2">
              <span dir="auto" className="text-sm text-text-primary break-words max-w-full">{p.label}</span>
              <CategoryPill provider={p} />
            </span>
            <span data-testid="add-identity-summary" className="block text-xs text-text-muted mt-0.5"><bdi>{p.summary}</bdi></span>
            {p.subject.options && p.subject.options.length > 0 && (
              <span className="flex flex-wrap gap-1 mt-1.5">{p.subject.options.map(o => <ProviderMark key={o.value} provider={p.id} subject={o.value} small />)}</span>
            )}
          </span>
        </button>
        <button type="button" data-testid={`add-identity-about-${p.id}`} aria-label={t("identities.add.about", { provider: p.label })} aria-expanded={open} aria-controls={aboutId} onClick={onAbout}
          className={`grid place-items-center w-11 min-h-11 shrink-0 rounded-e-xl hover:bg-surface-alt cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${open ? "text-accent" : "text-text-muted hover:text-text-primary"}`}>
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>
        </button>
      </div>
      {open && <div id={aboutId} className="border-t border-border px-3 py-3"><ProviderAbout provider={p} /></div>}
    </div>
  );
}

/**
 * What a proof of this kind shows, what it does not, and who could have made it. Above the form and behind "About".
 * The provider's own lines are English in every language: each in a <bdi>, or in Arabic its period lands at the wrong end.
 */
function ProviderAbout({ provider: p, testId = "identity-about" }: { provider: IdentityProofProvider; testId?: string }) {
  const { t } = useI18n();
  return (
    <div data-testid={testId} className="space-y-1.5 text-xs">
      <p className="text-text-secondary"><bdi>{p.description}</bdi></p>
      {p.limits && (
        <p data-testid="identity-about-limits" className="flex items-start gap-1.5 text-text-muted">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 mt-0.5"><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /></svg>
          <bdi>{p.limits}</bdi>
        </p>
      )}
      <p className="text-text-muted">{p.category === "provider-attested" ? t("identities.add.attestedAbout") : t("identities.add.keyAbout")}</p>
    </div>
  );
}

/**
 * A command or statement to copy. It is pasted into a terminal next, so "Copied" is said only once it is (the same copy
 * as money's): a refused copy leaves the clipboard as it was, and says so, the text above to select by hand.
 * A step has two or three of them (a record's name and value): each is named by its step, and Copied is said beside it.
 */
function CopyBlock({ text, step, testId }: { text: string; step: number; testId: string }) {
  const { copied, failed, copy } = useMoneyCopy(text);
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <CopiedStatus copied={copied} />
      <code data-testid={testId} dir="ltr" className="block text-left break-all select-all whitespace-pre-wrap bg-surface-alt rounded-lg p-2.5 text-xs text-text-primary font-mono">{text}</code>
      <Button className="touch:min-h-11" aria-label={copied ? undefined : t("identities.add.copyStep", { step })} onClick={() => void copy()}>{copied ? t("identities.ghostly.copied") : t("common.copy")}</Button>
      {failed && <Notice tone="error" testId="add-identity-copy-error">{t("identities.add.copyError")}</Notice>}
    </div>
  );
}
