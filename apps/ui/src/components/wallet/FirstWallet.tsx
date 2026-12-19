import { useEffect, useRef, useState } from "react";
import type { WalletNetwork, WalletOffer, WalletPlatform, WalletType } from "../../lib/platform";
import { DEFAULT_WALLETS } from "@ghostly/browser/engine/walletSetup";
import { useI18n } from "../../contexts/I18nContext";
import { fillNodes } from "../../lib/fillNodes";
import { listText } from "../../lib/listText";
import { WalletMark } from "../WalletCards";
import { Button, Notice } from "./ui";
import { WALLET_NAME as NAME } from "./names";
import { problemText, type Problem } from "../../lib/problemText";

/**
 * What the first setup makes on the network chosen: the default wallets (`DEFAULT_WALLETS`, what every profile gets by
 * itself on Mainnet), each ready in one click. A kind New says asks for something there (a form, a key) or cannot be
 * made there is left to New.
 */
const firstKinds = (network: WalletNetwork, offers: WalletOffer[] = []): WalletType[] => DEFAULT_WALLETS.filter((type) => {
  const offer = offers.find((o) => o.type === type && o.network === network);
  return !offers.length || (!!offer && offer.available && !offer.needs);
});

/**
 * A profile with no wallet yet: not a dead end. One choice, the network, and the first wallets are made: the ones
 * that need no setup, each checked before its card appears. Any other kind is one click away under New.
 */
export function FirstWallet({ wallet, offers, onNew, onStart, onMade }: {
  wallet: WalletPlatform;
  /** What New can make: the first wallets are the default ones New makes in one click on that network. */
  offers?: WalletOffer[];
  onNew: () => void;
  /** The setup began: the page keeps this in view until it ends, though the first card may already be there. */
  onStart: () => void;
  onMade: (id: string) => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<WalletNetwork | null>(null);
  /** The one wallet Try again is making again: its line and its button stay, so the button keeps the focus. */
  const [retrying, setRetrying] = useState<WalletType | null>(null);
  const [made, setMade] = useState<string[]>([]);
  const [failed, setFailed] = useState<{ type: WalletType; network: WalletNetwork; problem: Problem }[]>([]);

  const start = async (network: WalletNetwork, types: WalletType[] = firstKinds(network, offers), retry?: WalletType) => {
    setBusy(network); setRetrying(retry ?? null); if (!retry) setFailed([]); onStart();
    const done: string[] = [], problems: typeof failed = [];
    // One after the other: each is whole or not there at all, and a failure says which.
    for (const type of types) {
      try { done.push((await wallet.create({ type, network })).id); }
      catch (e) { problems.push({ type, network, problem: problemText(e, t) }); }
    }
    setBusy(null); setRetrying(null); setMade((m) => [...m, ...done]);
    // A retry's line is replaced where it stands (or goes, once made); the other failures stay said.
    const left = retry ? failed.flatMap((f) => f.type !== retry ? [f] : problems) : problems;
    setFailed(left);
    // The setup ends once nothing failed is left: a retry that made its wallet leaves the others' failures in view, and
    // the keys on its Try again, gone with its line, go to the next one's.
    if (done.length && !left.length) onMade(done[0]);
    else if (retry && done.length) focusRetry.current = left[0].type;
  };
  const section = useRef<HTMLElement>(null);
  const focusRetry = useRef<WalletType | null>(null);
  useEffect(() => {
    const type = focusRetry.current;
    if (!type) return;
    focusRetry.current = null;
    section.current?.querySelector<HTMLElement>(`[data-testid="wallet-first-retry-${type}"]`)?.focus();
  }, [failed]);

  return (
    <section ref={section} className="space-y-4 rounded-2xl border border-border bg-panel-header p-5" data-testid="wallet-first" aria-labelledby="wallet-first-title">
      <div className="flex items-center gap-2 text-text-muted">
        {DEFAULT_WALLETS.map((type) => <span key={type} className={`wallet-card-${type} grid place-items-center w-9 h-9 rounded-lg`} style={{ color: "rgb(var(--card-rgb))", background: "rgba(var(--card-rgb), .14)" }} aria-hidden="true"><WalletMark rail={type} /></span>)}
      </div>
      <div className="space-y-1">
        <h2 id="wallet-first-title" className="text-base font-medium text-text-primary">{t("wallet.first.title")}</h2>
        <p className="text-sm text-text-secondary">{t("wallet.first.text", { wallets: listText(DEFAULT_WALLETS.map((type) => NAME[type]), t) })}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {/* Busy, not disabled, while it works: a disabled button drops the keys' focus to the page, and it stayed there on a failure. */}
        <Button variant="primary" data-testid="wallet-first-testnet" loading={busy === "testnet" && !retrying} disabled={!!busy} onClick={() => void start("testnet")}>{busy === "testnet" && !retrying ? t("wallet.first.creating") : t("wallet.first.startTestnet")}</Button>
        <Button data-testid="wallet-first-mainnet" loading={busy === "mainnet" && !retrying} disabled={!!busy} onClick={() => void start("mainnet")}>{busy === "mainnet" && !retrying ? t("wallet.first.creating") : t("wallet.first.startMainnet")}</Button>
      </div>
      <p className="text-xs text-text-muted">{t("wallet.first.networks")}</p>
      {/* The line is said by a live region there, empty, before the setup starts: one added with its text already in it is
          often not read. The line on screen is hidden from screen readers, which find the same words in that region. */}
      <p role="status" data-testid="wallet-first-said" className="sr-only">{busy && t("wallet.first.progress")}</p>
      {busy && <div aria-hidden="true"><Notice testId="wallet-first-progress">{t("wallet.first.progress")}</Notice></div>}
      {failed.map((f) => (
        <div key={f.type} className="flex flex-wrap items-center gap-2">
          <Notice problem={f.problem} testId={`wallet-first-error-${f.type}`} />
          <Button data-testid={`wallet-first-retry-${f.type}`} loading={retrying === f.type} disabled={!!busy} onClick={() => void start(f.network, [f.type], f.type)}>{t("wallet.first.retry", { wallet: NAME[f.type] })}</Button>
        </div>
      ))}
      {made.length > 0 && failed.length > 0 && <Button onClick={() => onMade(made[0])}>{t("wallet.first.openMade")}</Button>}
      {/* New in the sentence takes a tap on 44 px on a phone (`.tap-target`), drawn as the word it is. */}
      <p className="text-sm text-text-secondary">{fillNodes(t("wallet.first.orNew"), {
        new: <button type="button" data-testid="wallet-first-new" onClick={onNew} className="tap-target text-accent underline underline-offset-2 cursor-pointer">{t("sidebar.new")}</button>,
      })}</p>
    </section>
  );
}
