import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../contexts/I18nContext";
import { useOutsideDismiss, useTabTrap } from "../../hooks/useDismiss";
import { useIsMobile } from "../../hooks/useIsMobile";
import { formatAmount } from "../../lib/amount";
import { exactText } from "../../lib/exactText";
import type { WalletNetwork, WalletState } from "../../lib/platform";
import { NetworkTag, satsIn } from "../NetworkTag";
import { Select } from "../ui/Select";
import { sendPick } from "../sendPick";
import type { InstanceCard } from "../walletCardData";
import type { HandedSend } from "./handedSend";
import { SendScan } from "./SendScan";
import { Amount, Button, Notice, input } from "./ui";

/**
 * Send from the Bitcoin total: what to pay and how much, and the app picks the card that pays it (`sendPick`: the rail
 * the destination asks for, a card holding enough, the default card first), shown before anything is paid and changeable
 * under Pay with. Continue hands it to that card's own Send (`onSend`), where it is reviewed and paid as one typed there:
 * a Mainnet card asks its confirmation. One card pays: a payment is never split.
 */
export function TotalSend({ state, network, cards, onSend, onClose }: { state: WalletState; network: WalletNetwork; cards: InstanceCard[]; onSend: (card: string, send: Omit<HandedSend, "at">) => void; onClose: () => void }) {
  const { t } = useI18n();
  const phone = useIsMobile();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [text, setText] = useState("");
  const [amount, setAmount] = useState("");
  /** The card the person chose under Pay with; until then (or once it cannot pay what is given) the one picked. */
  const [chosen, setChosen] = useState("");
  useOutsideDismiss(ref, true, onClose);
  useTabTrap(ref);
  // Handing off leaves the focus to the card's Send; closing otherwise gives it back to the total's Send.
  const handing = useRef(false);
  useEffect(() => {
    const at = document.activeElement;
    const opener = at instanceof HTMLElement && at !== document.body && !ref.current?.contains(at) ? at : null;
    ref.current?.focus({ preventScroll: true });
    return () => { if (!handing.current && opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  const typed = Number(amount) > 0 ? Number(amount) : undefined;
  const pick = sendPick(state, network, cards, text, typed);
  const card = pick.choices.find((c) => c.id === chosen) ?? pick.choices.find((c) => c.id === pick.picked);
  const sats = pick.named ?? typed;
  const unit = (n?: number) => satsIn(t, network, n);
  const balance = (ready?: number) => ready === undefined ? t("wallet.totalSend.unknown") : t("wallet.cards.amount", { amount: formatAmount(ready, t.language), unit: unit(ready) });
  const send = () => {
    if (!card || !sats) return;
    handing.current = true;
    onSend(card.id, { text: text.trim(), ...(pick.named === undefined ? { amount: sats } : {}) });
  };
  return createPortal(<>
    <div aria-hidden="true" data-testid="wallet-total-send-backdrop" className="fixed inset-0 z-50 bg-black/30 animate-fade-in" />
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="wallet-total-send" data-network={network} data-side={phone ? "bottom" : "end"}
      className={`fixed z-50 flex flex-col bg-surface border-border shadow-2xl outline-none ${phone ? "inset-x-0 bottom-0 max-h-[min(88dvh,calc(100dvh_-_env(safe-area-inset-top)_-_1rem))] rounded-t-2xl border-t pb-safe pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]" : "end-panel inset-y-0 end-0 border-s"}`}>
      <div className="relative flex items-start gap-3 px-4 pt-3 pb-2 border-b border-border shrink-0">
        {phone && <div aria-hidden="true" className="absolute top-1.5 inset-x-0 mx-auto h-1 w-9 rounded-full bg-border-bright" />}
        <div className="min-w-0 flex-1 pt-1">
          <h2 id={titleId} className="m-0 flex flex-wrap items-center gap-2 text-sm font-semibold text-text-primary">{t("wallet.totalSend.title")}<NetworkTag network={network} testId="wallet-total-send-network" /></h2>
          <p className="m-0 mt-0.5 text-xs text-text-muted">{t("wallet.totalSend.about")}</p>
        </div>
        <button type="button" data-testid="wallet-total-send-close" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}
          className="shrink-0 p-1.5 -me-1.5 rounded-full text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors cursor-pointer touch:min-h-[44px] touch:min-w-[44px] grid place-items-center">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-3 text-start">
        <SendScan onText={(found) => setText(found)} scanOnOpen>
          <textarea data-testid="wallet-total-send-to" aria-label={t("wallet.totalSend.to")} placeholder={t("wallet.totalSend.toPlaceholder")} rows={3} {...exactText}
            className={`${input} font-mono text-xs resize-none`} value={text} onChange={(e) => setText(e.target.value)} />
          {text.trim() && !card && <Notice tone="error" testId="wallet-total-send-none">{t("wallet.totalSend.none")}</Notice>}
          {card && (pick.named === undefined
            ? <Amount value={amount} onChange={setAmount} unit={unit(typed)} testId="wallet-total-send-amount" />
            : <p className="text-sm text-text-primary" data-testid="wallet-total-send-named">{t("wallet.totalSend.named", { amount: formatAmount(pick.named, t.language), unit: unit(pick.named) })}</p>)}
          {card && (
            <div className="space-y-2" data-testid="wallet-total-send-card" data-card={card.id} data-enough={card.enough === undefined ? undefined : String(card.enough)}>
              <label className="block space-y-1 text-xs text-text-secondary">{t("payments.payWith.label")}
                <Select aria-label={t("payments.payWith.label")} data-testid="wallet-total-send-pick" value={card.id} onChange={setChosen}
                  options={pick.choices.map((c) => ({ value: c.id, label: c.name, description: c.enough === false ? t("wallet.totalSend.short", { balance: balance(c.ready) }) : balance(c.ready) }))} />
              </label>
              {card.enough === false && <Notice tone="warning" testId="wallet-total-send-short">{t("wallet.totalSend.notEnough", { name: card.name, balance: balance(card.ready) })}</Notice>}
            </div>
          )}
          <Button variant="primary" className="w-full" data-testid="wallet-total-send-continue" disabled={!card || !sats} onClick={send}>{t("wallet.totalSend.continue")}</Button>
          <Notice>{t("wallet.totalSend.note")}</Notice>
        </SendScan>
      </div>
    </div>
  </>, document.body);
}
