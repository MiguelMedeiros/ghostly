import { useEffect, useRef, useState } from "react";
import { paymentUri } from "@ghostly/core";
import type { FederationInfo } from "@ghostly/browser/engine/paymentAdapters/fedimintSdk";
import type { WalletPlatform, WalletState } from "../lib/platform";
import { Actions, Address, Amount, Block, Button, Notice, Row, Section, Signed, input, type Action } from "./wallet/ui";
import { useRun, downloadJson } from "./wallet/run";
import { Select } from "./ui/Select";
import { ConfirmRealMoney } from "./ConfirmRealMoney";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { NAME, withName } from "./apps/aroundName";
import { satsIn, unitFor } from "./NetworkTag";
import { formatAmount } from "../lib/amount";
import { fillNodes, listNodes } from "../lib/fillNodes";
import { listText } from "../lib/listText";
import { problemText } from "../lib/problemText";
import { focusLost } from "../lib/focus";
import { exactText } from "../lib/exactText";

/** A Fedimint backup file is read whole into the page: anything larger is not one. */
const MAX_BACKUP_FILE = 1024 * 1024;
const short = (id: string) => `${id.slice(0, 8)}…${id.slice(-4)}`;
/** A history row's kind, in the app's language (the engine's own word when it is a new one). */
const kindOf = (t: Translate, kind: string) => {
  switch (kind) {
    case "notes-out": return t("wallet.fedimint.kind.notesOut");
    case "notes-in": return t("wallet.fedimint.kind.notesIn");
    case "lightning-in": return t("wallet.fedimint.kind.lightningIn");
    case "lightning-out": return t("wallet.fedimint.kind.lightningOut");
    case "onchain": return t("wallet.fedimint.kind.onchain");
    default: return kind;
  }
};
/** A history row's state, in the app's language. */
const stateOf = (t: Translate, state: string) => {
  switch (state) {
    case "pending": return t("wallet.fedimint.state.pending");
    case "done": return t("wallet.fedimint.state.done");
    case "failed": return t("wallet.fedimint.state.failed");
    case "taken-back": return t("wallet.fedimint.state.takenBack");
    default: return state;
  }
};

/** A history row's amount, signed, and its fee when there is one. */
const amountOf = (t: Translate, tx: { kind: string; amount?: number; fee?: number }) => {
  const amount = tx.amount !== undefined ? <Signed sign={tx.kind.endsWith("out") ? "−" : "+"} amount={formatAmount(tx.amount, t.language)} /> : "";
  return tx.fee ? fillNodes(t("wallet.fedimint.amountFee", { fee: formatAmount(tx.fee, t.language) }), { amount }) : amount;
};

/** What a federation says about itself, before and after joining it. */
function FederationFacts({ info, testId }: { info: Pick<FederationInfo, "federationId" | "name" | "guardians" | "consensusVersion" | "network" | "modules" | "welcome">; testId: string }) {
  const { t } = useI18n();
  return <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs" data-testid={testId}>
    <dt className="text-text-muted">{t("wallet.fedimint.facts.name")}</dt><dd className="text-text-primary" data-testid={`${testId}-name`}>{info.name ?? t("wallet.fedimint.facts.noName")}</dd>
    <dt className="text-text-muted">{t("wallet.fedimint.facts.id")}</dt><dd className="font-mono text-text-secondary break-all">{info.federationId}</dd>
    <dt className="text-text-muted">{t("wallet.panel.network")}</dt><dd className="text-text-secondary" data-testid={`${testId}-network`}>{info.network ?? t("wallet.fedimint.facts.unknown")}</dd>
    <dt className="text-text-muted">{t("wallet.fedimint.facts.guardians")}</dt><dd className="text-text-secondary" data-testid={`${testId}-guardians`}>{t("wallet.fedimint.facts.guardianList", { count: info.guardians.length, names: listText(info.guardians.map((g) => g.name), t) })}</dd>
    <dt className="text-text-muted">{t("wallet.fedimint.facts.consensus")}</dt><dd className="text-text-secondary">{fillNodes(t("wallet.fedimint.facts.consensusValue", { version: info.consensusVersion }), { modules: listNodes(info.modules, t) })}</dd>
    {info.welcome && <><dt className="text-text-muted">{t("wallet.fedimint.facts.says")}</dt><dd className="text-text-secondary">{info.welcome}</dd></>}
  </dl>;
}

/**
 * Federations joined with an invite code, and their ecash. Receive: an invoice paid through the federation's
 * gateway, or notes someone handed over. Send: notes to hand over (they come back if nobody redeems them).
 */
export function FedimintWalletPanel({ wallet, state, backupNow = false }: { wallet: WalletPlatform; state: WalletState; backupNow?: boolean }) {
  const fm = state.fedimint;
  const { t } = useI18n();
  // The button pressed is busy while it works and keeps the keys (`loading`, by the key `run` was given); the others wait.
  const { busy, running, error, setError, run } = useRun();
  const federations = fm?.federations ?? [];
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const current = federations.find((f) => f.id === selected) ?? federations.find((f) => f.status === "ready") ?? federations[0];
  const [action, setAction] = useState<Action>("receive");
  const [invite, setInvite] = useState(""), [preview, setPreview] = useState<FederationInfo | null>(null);
  // Look and Join take each other's place: the focus goes from the one pressed to the one that came, when it is lost.
  const look = useRef<HTMLButtonElement>(null), joinButton = useRef<HTMLButtonElement>(null), shownPreview = useRef(preview);
  useEffect(() => {
    if (shownPreview.current === preview) return;
    shownPreview.current = preview;
    if (focusLost()) (preview ? joinButton : look).current?.focus({ preventScroll: true });
  }, [preview]);
  const [amount, setAmount] = useState(""), [invoice, setInvoice] = useState(""), [notesIn, setNotesIn] = useState(""), [received, setReceived] = useState("");
  // Notes made here, by federation: they are money out of the balance, so they stay on screen (with their Take back)
  // until the person closes them. Not a key in the amount field, nor a look at another federation, drops them.
  const [made, setMade] = useState<Record<string, { notes: string; operation: string }>>({});
  const notesOut = current ? made[current.id] : undefined;
  // Done and Take back go with the notes: the focus goes to Create notes, which takes their place (the amount when it
  // cannot take it), not to the page.
  const sendBlock = useRef<HTMLDivElement>(null), spendButton = useRef<HTMLButtonElement>(null), notesClosed = useRef(false);
  const closeNotes = (id: string) => { notesClosed.current = true; setMade((all) => Object.fromEntries(Object.entries(all).filter(([federation]) => federation !== id))); };
  useEffect(() => {
    if (notesOut || !notesClosed.current) return;
    notesClosed.current = false;
    if (!focusLost()) return;
    const spend = spendButton.current;
    (spend && !spend.disabled ? spend : sendBlock.current?.querySelector("input"))?.focus({ preventScroll: true });
  }, [notesOut]);
  // What became of notes taken back, said under Send: kept apart from `received`, which Receive shows as notes redeemed.
  const [tookBack, setTookBack] = useState("");
  // The federation left, said under Join. Its settings go once the wallet's state no longer has it: the focus goes to
  // the invite code, not to the page.
  const [left, setLeft] = useState<{ id: string; name: string } | null>(null);
  const inviteField = useRef<HTMLTextAreaElement>(null), leftPlaced = useRef<typeof left>(null);
  const leftGone = !!left && !federations.some((f) => f.id === left.id);
  useEffect(() => {
    if (!leftGone || leftPlaced.current === left) return;
    leftPlaced.current = left;
    if (focusLost()) inviteField.current?.focus({ preventScroll: true });
  }, [left, leftGone]);
  // The chosen federation's movements: the history holds every federation's.
  const history = (fm?.history ?? []).filter((tx) => federations.length < 2 || tx.federation === current?.id);
  const [restoreInvites, setRestoreInvites] = useState(""), [phrase, setPhrase] = useState(""), [shownPhrase, setShownPhrase] = useState("");
  const [password, setPassword] = useState(""), [file, setFile] = useState(""), [filePassword, setFilePassword] = useState(""), [open, setOpen] = useState<"none" | "backup" | "restore">("none");
  const test = current ? current.network !== "bitcoin" : state.mode === "testnet";
  const unit = satsIn(t, test ? "testnet" : "mainnet");
  const ready = current?.status === "ready";
  const lnSource = state.lightning?.providerId === "fedimint";
  const [confirming, setConfirming] = useState(false);
  // The backup reminder's button leads here: the recovery phrase's Show takes the focus.
  const showPhrase = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = showPhrase.current;
    if (!backupNow || !el) return;
    el.scrollIntoView?.({ block: "center" });
    el.focus({ preventScroll: true });
  }, [backupNow]);
  // Real money when the federation says Bitcoin or this is the Mainnet wallet (the engine's rule too).
  const real = current?.network === "bitcoin" || state.mode === "mainnet";
  // A new pick takes the place of the file before it, read or not: Restore never uses a file the input no longer shows.
  const pickBackup = (picker: HTMLInputElement) => {
    const f = picker.files?.[0];
    setFile(""); setFilePassword(""); setError("");
    if (!f) return;
    if (f.size > MAX_BACKUP_FILE) { setError(t("errors.profile.backupTooLarge")); return; }
    f.text().then((text) => { if (picker.files?.[0] === f) setFile(text); }, () => setError(t("errors.files.unreadable")));
  };
  const spend = (confirmedReal: boolean) => { const id = current!.id; void run(async () => { const notes = await wallet.fedimintSpendNotes(id, Number(amount), confirmedReal || undefined); setMade((all) => ({ ...all, [id]: notes })); }, "spend").finally(() => setConfirming(false)); };

  const join = <Section title={federations.length ? t("wallet.fedimint.joinAnother") : t("wallet.fedimint.join")}>
    <Block>
      <p className="text-xs text-text-muted">{t("wallet.fedimint.about")}</p>
      {left && <Notice tone="success" testId="fedimint-left">{withName(t("wallet.fedimint.left", { name: NAME }), left.name)}</Notice>}
      <textarea ref={inviteField} aria-label={t("wallet.fedimint.inviteInput")} data-testid="fedimint-invite" rows={2} {...exactText} placeholder="fed1…" className={`${input} font-mono text-xs resize-none`} value={invite}
        onChange={(e) => { setInvite(e.target.value.trim()); setPreview(null); }} />
      {!preview ? <Button ref={look} data-testid="fedimint-preview" disabled={busy || !invite} loading={running === "look"} onClick={() => void run(async () => setPreview(await wallet.fedimintPreview(invite)), "look")}>{running === "look" ? t("wallet.fedimint.asking") : t("wallet.fedimint.look")}</Button>
        : <div className="space-y-3">
          <FederationFacts info={preview} testId="fedimint-preview-facts" />
          {!preview.modules.includes("ln") && <Notice tone="warning">{t("wallet.fedimint.noLightning")}</Notice>}
          <div className="flex gap-2">
            <Button ref={joinButton} variant="primary" data-testid="fedimint-join" disabled={busy} loading={running === "join"} onClick={() => void run(async () => { const joined = await wallet.fedimintJoin(invite); setSelected(joined.id); setInvite(""); setPreview(null); setLeft(null); }, "join")}>{running === "join" ? t("wallet.fedimint.joining") : preview.name ? withName(t("wallet.fedimint.joinName", { name: NAME }), preview.name) : t("wallet.fedimint.joinThis")}</Button>
            <Button onClick={() => setPreview(null)}>{t("common.cancel")}</Button>
          </div>
        </div>}
    </Block>
  </Section>;

  return <div className="space-y-6" data-testid="fedimint-wallet">
    {/* Notes redeemed and notes taken back, said: their notices have no role. One region each, so one line never says
        the other again; each says what is shown (taken back only under Send). Mounted before either, first (a last
        child would put the space under the one before it). */}
    <div className="sr-only">
      <p role="status" data-testid="fedimint-redeemed-said">{received}</p>
      <p role="status" data-testid="fedimint-taken-back-said">{action === "send" ? tookBack : ""}</p>
      <p role="status" data-testid="fedimint-left-said">{left && withName(t("wallet.fedimint.left", { name: NAME }), left.name)}</p>
    </div>
    {!federations.length ? <div className="bg-surface rounded-xl p-6 text-center space-y-2" data-testid="fedimint-empty"><p className="text-text-primary">{t("wallet.fedimint.empty")}</p><Notice>{t("wallet.fedimint.emptyNote")}</Notice></div>
    : <div className="space-y-4">
      {federations.length > 1 && <Select aria-label={t("wallet.fedimint.federation")} value={current?.id ?? ""} onChange={(id) => { setSelected(id); setInvoice(""); setTookBack(""); }}
        options={federations.map((f) => ({ value: f.id, label: f.name ?? short(f.id), description: `${formatAmount(f.balance, t.language)} ${unitFor(t, unit, f.balance)}` }))} />}
      {current && <>
        <p className="text-text-primary" data-testid="fedimint-balance"><bdi className="text-4xl font-semibold tabular-nums">{formatAmount(current.balance, t.language)}</bdi><span className="text-text-muted text-sm ms-2">{unitFor(t, unit, current.balance)}</span>
          <span className={`block text-xs mt-1 ${test ? "text-warn-ink" : "text-text-muted"}`}>{t(test ? "wallet.fedimint.lineTest" : "wallet.fedimint.line", { name: current.name ?? short(current.id), network: current.network ?? t("wallet.fedimint.unknownNetwork") })}</span></p>
        {current.status !== "ready" && <Notice tone={current.status === "error" ? "warning" : "muted"} testId="fedimint-status" details={current.status === "error" && current.error ? problemText(current.error, t).detail : undefined}>{current.status === "error" ? t("wallet.fedimint.notAnswering", { error: current.error ? problemText(current.error, t).title : t("wallet.fedimint.unknownError") }) : t("wallet.fedimint.connecting")}</Notice>}
        {federations.length > 1 && <Notice>{t("wallet.fedimint.across", { amount: formatAmount(fm!.balance, t.language), unit, count: federations.length })}</Notice>}
        <Actions value={action} onChange={(next) => { setAction(next); setError(""); }} actions={["receive", "send", "history"]} />
        {action === "receive" && <div className="bg-surface rounded-xl p-4 space-y-4 animate-fade-in">
          {current.lightning && <>
            <p className="text-xs text-text-secondary">{t("wallet.fedimint.lnReceive")}</p>
            <Amount value={amount} onChange={(v) => { setAmount(v); setInvoice(""); }} unit={unit} testId="fedimint-receive-amount" />
            {!invoice ? <Button variant="primary" className="w-full" data-testid="fedimint-receive-invoice" disabled={busy || !ready || !Number(amount)} loading={running === "invoice"} onClick={() => void run(async () => setInvoice((await wallet.fedimintInvoice(current.id, Number(amount))).invoice), "invoice")}>{t("wallet.fedimint.createInvoice")}</Button>
              : <Address value={invoice} uri={paymentUri({ kind: "lightning", invoice })} testId="fedimint-invoice" note={t("wallet.fedimint.invoiceNote")} />}
          </>}
          <div className="space-y-2">
            <p className="text-xs text-text-secondary">{t("wallet.fedimint.notesIn")}</p>
            <textarea aria-label={t("wallet.fedimint.notesInInput")} data-testid="fedimint-notes-in" rows={2} {...exactText} className={`${input} font-mono text-xs resize-none`} value={notesIn} onChange={(e) => { setNotesIn(e.target.value.trim()); setReceived(""); }} />
            <Button data-testid="fedimint-redeem" disabled={busy || !notesIn} loading={running === "redeem"} onClick={() => void run(async () => { const r = await wallet.fedimintReceiveNotes(notesIn); setNotesIn(""); setReceived(t("wallet.fedimint.redeemed", { amount: formatAmount(r.amount, t.language), unit })); }, "redeem")}>{t("wallet.fedimint.redeem")}</Button>
            {received && <Notice tone="success" testId="fedimint-redeemed">{received}</Notice>}
          </div>
        </div>}
        {action === "send" && <div ref={sendBlock} className="bg-surface rounded-xl p-4 space-y-3 animate-fade-in">
          <p className="text-xs text-text-secondary">{t("wallet.fedimint.sendAbout")}</p>
          <Amount value={amount} onChange={(v) => { setAmount(v); setConfirming(false); setTookBack(""); }} unit={unit} testId="fedimint-send-amount" />
          {!notesOut ? (confirming ? <ConfirmRealMoney what={t("wallet.fedimint.asNotes", { amount: formatAmount(Number(amount), t.language) })} busy={busy} onSend={() => spend(true)} onBack={() => setConfirming(false)} />
            // Notes of a Mainnet federation are real money: the second step first, as for every other spend.
            : <Button ref={spendButton} variant="primary" className="w-full" data-testid="fedimint-spend" disabled={busy || !ready || !Number(amount) || Number(amount) > current.balance} loading={running === "spend"} onClick={() => (real ? setConfirming(true) : spend(false))}>{Number(amount) > current.balance ? t("wallet.fedimint.tooMuch") : t("wallet.fedimint.createNotes")}</Button>)
            : <div className="space-y-2">
              <Address value={notesOut.notes} testId="fedimint-notes-out" note={t("wallet.fedimint.notesOutNote")} />
              <div className="flex flex-wrap gap-2">
                <Button data-testid="fedimint-take-back" disabled={busy} loading={running === "take-back"} onClick={() => void run(async () => { const id = current.id, state = await wallet.fedimintTakeBack(id, notesOut.operation); if (state === "pending") throw new Error(t("wallet.fedimint.notAnswered")); closeNotes(id); setTookBack(state === "canceled" ? t("wallet.fedimint.takenBack") : t("wallet.fedimint.alreadyRedeemed")); }, "take-back")}>{t("wallet.fedimint.takeBack")}</Button>
                <Button data-testid="fedimint-notes-done" disabled={busy} onClick={() => closeNotes(current.id)}>{t("wallet.lightning.done")}</Button>
              </div>
            </div>}
        </div>}
        {action === "history" && <div className="bg-surface rounded-xl p-2 animate-fade-in" data-testid="fedimint-history">
          {!history.length ? <p className="text-xs text-text-muted p-2">{t("wallet.fedimint.nothingYet")}</p> : history.map((tx) => (
            <div key={tx.id} className="flex items-center gap-3 px-2 py-2 text-sm border-b border-border last:border-0" data-testid="fedimint-tx">
              <span className="flex-1 text-text-primary">{tx.paymentId && !tx.paymentId.startsWith("wallet-") ? t("wallet.fedimint.kindChat", { kind: kindOf(t, tx.kind) }) : kindOf(t, tx.kind)}</span>
              <span className="tabular-nums text-text-secondary">{amountOf(t, tx)}</span>
              <span className="text-xs text-text-muted w-20 text-end">{stateOf(t, tx.state)}</span>
            </div>))}
        </div>}
        {received && action !== "receive" && <Notice tone="success">{received}</Notice>}
        {tookBack && action === "send" && <Notice tone="success" testId="fedimint-taken-back">{tookBack}</Notice>}
      </>}
    </div>}
    {error && <Notice problem={error} />}
    {join}
    {federations.length > 0 && <Section title={t("wallet.panel.settings")}>
      {current && <>
        <Row label={t("wallet.fedimint.thisFederation")} hint={current.guardians.length === 1 ? t("wallet.fedimint.guardiansOne", { version: current.consensusVersion }) : t("wallet.fedimint.guardians", { count: current.guardians.length, version: current.consensusVersion })}><span className="text-xs font-mono text-text-secondary">{short(current.id)}</span></Row>
        <Block><FederationFacts info={{ ...current, federationId: current.id }} testId="fedimint-facts" /></Block>
        {current.lightning && <Row label="Lightning" hint={lnSource ? t("wallet.fedimint.lnHintUsed") : t("wallet.fedimint.lnHint")}>
          <Button data-testid="fedimint-use-lightning" disabled={busy || !ready} loading={running === "lightning"} onClick={() => void run(() => wallet.lightningSetSource("fedimint", { federation: current.id }), "lightning")}>{lnSource && state.lightning?.alias === current.name ? t("wallet.panel.inUse") : t("wallet.fedimint.useForLightning")}</Button>
        </Row>}
        <Row label={t("wallet.fedimint.leave")} hint={t("wallet.fedimint.leaveHint")}><Button data-testid="fedimint-leave" disabled={busy || current.balance > 0} loading={running === "leave"} onClick={() => void run(async () => { const { id, name } = current; await wallet.fedimintLeave(id); setLeft({ id, name: name ?? short(id) }); }, "leave")}>{t("wallet.fedimint.leave")}</Button></Row>
      </>}
      <Row label={t("wallet.fedimint.phrase")} hint={t("wallet.fedimint.phraseHint")}><Button ref={showPhrase} disabled={busy} loading={running === "phrase"} onClick={() => shownPhrase ? setShownPhrase("") : void run(async () => setShownPhrase((await wallet.fedimintBackup()).mnemonic), "phrase")}>{shownPhrase ? t("wallet.fedimint.hide") : t("wallet.fedimint.show")}</Button></Row>
      {shownPhrase && <Block><p className="select-all text-sm font-mono text-text-primary break-words" data-testid="fedimint-recovery">{shownPhrase}</p></Block>}
      <Row label={t("wallet.fedimint.backup")} hint={t("wallet.fedimint.backupHint")}><Button onClick={() => setOpen(open === "backup" ? "none" : "backup")}>{open === "backup" ? t("common.cancel") : t("wallet.fedimint.download")}</Button></Row>
      {open === "backup" && <Block>
        <input aria-label={t("wallet.fedimint.backupPassword")} type="password" autoComplete="new-password" placeholder={t("wallet.fedimint.backupPasswordPlaceholder")} className={input} value={password} onChange={(e) => setPassword(e.target.value)} />
        <Button variant="primary" disabled={busy || password.length < 12} loading={running === "export"} onClick={() => void run(async () => { if (!(await downloadJson(await wallet.fedimintExportBackup(password), "ghostly-fedimint-backup.json"))) return; setPassword(""); setOpen("none"); }, "export")}>{t("wallet.fedimint.download")}</Button>
      </Block>}
    </Section>}
    <Section title={t("wallet.fedimint.restore")}>
      <Row label={t("wallet.fedimint.fromBackup")} hint={federations.length ? t("wallet.fedimint.fromBackupHintJoined") : t("wallet.fedimint.fromBackupHint")}><Button disabled={!!federations.length && open !== "restore"} onClick={() => setOpen(open === "restore" ? "none" : "restore")}>{open === "restore" ? t("common.cancel") : t("wallet.fedimint.restore")}</Button></Row>
      {open === "restore" && <Block>
        <textarea aria-label={t("wallet.fedimint.phraseInput")} rows={2} {...exactText} placeholder={t("wallet.fedimint.phrase")} className={`${input} font-mono resize-none`} value={phrase} onChange={(e) => setPhrase(e.target.value)} />
        <textarea aria-label={t("wallet.fedimint.invitesInput")} rows={2} {...exactText} placeholder={t("wallet.fedimint.invitesPlaceholder")} className={`${input} font-mono text-xs resize-none`} value={restoreInvites} onChange={(e) => setRestoreInvites(e.target.value)} />
        <Button variant="primary" disabled={busy || !phrase.trim() || !restoreInvites.trim()} loading={running === "restore-phrase"} onClick={() => void run(async () => { const r = await wallet.fedimintRestorePhrase(phrase, restoreInvites.split(/\s+/).filter(Boolean)); setPhrase(""); setRestoreInvites(""); setOpen("none"); if (r.failed.length) throw new Error(t("wallet.fedimint.restoreFailed", { count: r.joined, failed: r.failed.join("; ") })); }, "restore-phrase")}>{t("wallet.fedimint.restorePhrase")}</Button>
        <label className="block text-xs text-text-muted">{t("wallet.fedimint.fileInput")}
          <input type="file" accept="application/json,.json" className={`${input} mt-1`} onChange={(e) => pickBackup(e.target)} />
        </label>
        {file && <><input aria-label={t("wallet.fedimint.filePassword")} type="password" className={input} placeholder={t("wallet.fedimint.filePasswordPlaceholder")} value={filePassword} onChange={(e) => setFilePassword(e.target.value)} />
          <Button variant="primary" disabled={busy || !filePassword} loading={running === "restore-file"} onClick={() => void run(async () => { const r = await wallet.fedimintRestoreBackup(file, filePassword); setFile(""); setFilePassword(""); setOpen("none"); if (r.failed.length) throw new Error(t("wallet.fedimint.restoreFailed", { count: r.joined, failed: r.failed.join("; ") })); }, "restore-file")}>{t("wallet.fedimint.restoreBackup")}</Button></>}
        <Notice>{t("wallet.fedimint.restoreNote")}</Notice>
      </Block>}
    </Section>
  </div>;
}
