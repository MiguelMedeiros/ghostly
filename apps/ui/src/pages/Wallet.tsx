import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { WALLET_NETWORKS as NETWORKS, isWalletNetwork as isNetwork } from "@ghostly/core";
import { NetworkTabs } from "../components/wallet/NetworkTabs";
import { WalletDeck, walletCardTestId } from "../components/WalletDeck";
import { cardId, cardWallet, deckId, networkState, parseCardId, walletCards, type InstanceCard } from "../components/walletCardData";
import { CashuWallet } from "../components/wallet/CashuWallet";
import { ArkWalletPanel } from "../components/ArkWalletPanel";
import { BarkWalletPanel } from "../components/BarkWalletPanel";
import { FedimintWalletPanel } from "../components/FedimintWalletPanel";
import { SparkWalletPanel } from "../components/SparkWalletPanel";
import { UsdtWalletPanel } from "../components/UsdtWalletPanel";
import { BitcoinWalletPanel } from "../components/BitcoinWalletPanel";
import { NewWalletDialog } from "../components/wallet/NewWalletDialog";
import { FirstWallet } from "../components/wallet/FirstWallet";
import { WalletSetupStatus } from "../components/wallet/WalletSetupStatus";
import { RemoveWalletSection } from "../components/wallet/RemoveWallet";
import { TestCoins } from "../components/wallet/TestCoins";
import { WalletAway } from "../components/wallet/WalletAway";
import { WalletTotals } from "../components/wallet/WalletTotals";
import type { HandedSend } from "../components/wallet/handedSend";
import { sharedBalanceCards, sharedSources } from "../components/walletTotals";
import { BackupReminder } from "../components/wallet/BackupReminder";
import { SentEcash } from "../components/wallet/SentEcash";
import { useBackupDue } from "../hooks/useBackupDue";
import { useAppNavigation } from "../hooks/useAppNavigation";
import type { BackupDue } from "@ghostly/browser/shared/backupReminder";
import { NETWORK_NAME, WALLET_NAME } from "../components/wallet/names";
import { NeedsYouList } from "../components/NeedsYou";
import type { NeedsYou } from "../lib/needsYou";
import { showingNetwork, useUnseenSats } from "../hooks/useUnseenSats";
import { formatAmount } from "../lib/amount";
import { dealCard } from "../components/wallet/motion";
import { Button } from "../components/wallet/ui";
import { NetworkTag } from "../components/NetworkTag";
import { useWalletPlatform } from "../hooks/useServicesPlatform";
import { useI18n } from "../contexts/I18nContext";
import { Page, PageAction } from "../components/layout";
import { focusInPlace, focusLost } from "../lib/focus";
import type { Problem } from "../lib/problemText";
import { rawError } from "../lib/errorText";
import { navOnly } from "../lib/navigation";
import { playCue } from "../lib/cues";
import { servicesPlatform, type WalletInstanceView, type WalletNetwork, type WalletPlatform, type WalletState } from "../lib/platform";

const CARD_KEY = "ghostly-wallet-card";
/** The card chosen last in this tab: a wallet's id, or (a tab from before wallets had networks) a rail. */
const remembered = (): string => {
  try { return sessionStorage.getItem(CARD_KEY) ?? sessionStorage.getItem("ghostly-wallet-rail") ?? ""; } catch { return ""; }
};
/** The network tab shown last on this device: a view of the page, not a mode (payments never read it). */
export const NETWORK_KEY = "ghostly-wallet-network";
const rememberedNetwork = (): WalletNetwork | null => {
  try { const value = localStorage.getItem(NETWORK_KEY); if (isNetwork(value)) return value; } catch { /* storage unavailable */ }
  return parseCardId(remembered())?.network ?? null;
};
/**
 * A wallet whose real money rests on a recovery phrase kept on this device: made with New, it opens on its backup rows
 * (Settings), asking for a copy of the phrase before money goes in. Real money with no copy is one lost device from gone.
 */
const backupFirst = (made: WalletInstanceView) => made.network === "mainnet" && made.type === "bark";

/**
 * The wallets, as a page beside the chat list like Settings: real money and test money as two wallets apart, one tab
 * each (Mainnet | Testnet), and under the tab its network's deck; the chosen wallet below with what it is for
 * (receive, send), its few options and Remove. New, in the header (or in an empty tab), makes another on the tab's
 * network; a profile with none says how to start. The tab only chooses what is shown: every card pays on its own
 * network whichever tab is open.
 */
export function Wallet() {
  const { t } = useI18n();
  // The page draws again when the wallets change, not on every engine state (a file moving, a chat, a call).
  const wallet = useWalletPlatform();
  useEffect(() => { void wallet?.loadProviders?.().catch(() => {}); }, [wallet]);
  const state = wallet?.getState();
  const cards = state ? walletCards(state, { t }) : [];
  // The tab chosen on this visit; before that, the one shown last on this device while it has wallets (another
  // profile may have none there), else real money when there is some, else test money.
  const [tab, setTab] = useState<WalletNetwork | null>(null);
  const [stored] = useState(rememberedNetwork);
  const has = (n: WalletNetwork) => cards.some((c) => c.network === n);
  const network: WalletNetwork = tab ?? (stored && has(stored) ? stored : has("mainnet") ? "mainnet" : "testnet");
  const shown = cards.filter((c) => c.network === network);
  // The card each tab showed last (a remembered rail, from an older tab, picks that rail's first wallet).
  const [chosen, setChosen] = useState<Record<WalletNetwork, string>>(() => { const r = remembered(); return { mainnet: r, testnet: r }; });
  // A Lightning card's id changes as a second one comes or goes (`lightning:testnet` ↔ `lightning:testnet:<card>`): the same card still.
  const same = parseCardId(chosen[network]);
  const selected = shown.find((c) => c.id === chosen[network]) ?? shown.find((c) => c.rail === chosen[network])
    ?? (same && shown.find((c) => c.rail === same.rail && c.network === same.network && (!same.card || !c.card || c.card === same.card))) ?? shown[0];
  // How the last switch went, for the deck's way in (none as the page opens: the deck has no entry motion).
  const [swap, setSwap] = useState<"next" | "prev" | null>(null);
  const [creating, setCreating] = useState<WalletNetwork | null>(null);
  // "Create a … wallet" elsewhere (a chat's money card) comes here with `newWallet`: New opens on that network, once.
  const location = useLocation(), navigate = useNavigate();
  const asked = (location.state as { newWallet?: { network?: unknown } } | null)?.newWallet;
  useEffect(() => {
    if (!asked) return;
    if (isNetwork(asked.network)) setCreating(asked.network);
    void navigate(location.pathname, { replace: true, state: navOnly(location.state) });
  }, [asked, location.pathname, location.state, navigate]);
  // The first setup stays in view until it ends: its second wallet, or its one failure, still has something to say.
  const [firstRun, setFirstRun] = useState(false);
  // A wallet just made: its card is dealt into its deck once it is there, and takes the focus.
  const [dealt, setDealt] = useState<string | null>(null);
  // A wallet just made that asks for its backup first (`backupFirst`): its panel opens on the backup rows, focus there.
  const [backup, setBackup] = useState<string | null>(null);
  const page = useRef<HTMLDivElement>(null);
  // The deck paints first and the chosen card's panel follows, in a render React can interrupt for frames: the two
  // together overrun a frame, and opening the wallet (or bringing up another card) would stutter.
  const panel = useDeferredValue<string | null>(selected?.id ?? null, null);
  // The engine reads a quiet default wallet (empty, never opened) only while this page is open; the one whose panel it
  // shows is opened for good. Closing says so once, not at each card chosen.
  useEffect(() => { void wallet?.walletPage?.(true).catch(() => {}); return () => void wallet?.walletPage?.(false).catch(() => {}); }, [wallet]);
  useEffect(() => { if (wallet && panel) void wallet.walletPage?.(true, panel).catch(() => {}); }, [wallet, panel]);
  // Whether the panel's field (Cashu's amount) takes the focus: when a person chose the wallet (a click, a tap or Enter
  // on its card, a link to it), never as the page opens or as its card comes up under the pointer passing over the
  // deck, a key moving along it or a swipe settling. The field is below the deck: a focus there would move the focus
  // away from where the person is (and in WebKit, the page down to the field). Only the chosen card's panel takes it:
  // the one before, still there for a render, would take the focus and lose it to the page as it goes.
  const [focusPanel, setFocusPanel] = useState(false);
  // Send on the Bitcoin total handed what to pay to the card it picked (`sendWith`): that card comes up, its Send filled
  // in. Choosing another card ends it: coming back to that card later does not fill its Send again.
  const [handed, setHanded] = useState<{ card: string; send: HandedSend } | null>(null);
  const show =(next: WalletNetwork) => {
    if (next !== network) setSwap(NETWORKS.indexOf(next) > NETWORKS.indexOf(network) ? "next" : "prev");
    setTab(next);
    try { localStorage.setItem(NETWORK_KEY, next); } catch { /* storage unavailable */ }
  };
  const select = (next: string, focus = true) => {
    const card = parseCardId(next);
    if (!card) return;
    setChosen((c) => c[card.network] === next ? c : { ...c, [card.network]: next });
    setFocusPanel(focus);
    setHanded((h) => h && h.card !== next ? null : h);
    setBackup((b) => b === next ? b : null);
    show(card.network);
    try { sessionStorage.setItem(CARD_KEY, next); } catch { /* storage unavailable */ }
  };
  const handOffs = useRef(0);
  const sendWith = (card: string, send: Omit<HandedSend, "at">) => {
    select(card, false);
    setHanded({ card, send: { ...send, at: ++handOffs.current } });
    requestAnimationFrame(() => {
      focusInPlace(page.current?.querySelector<HTMLElement>(`[data-testid="${walletCardTestId(card)}"]`));
      page.current?.querySelector("#wallet-panel")?.scrollIntoView({ block: "nearest" });
    });
  };
  const ids = cards.map((c) => c.id).join();
  useLayoutEffect(() => {
    if (!dealt) return;
    const card = page.current?.querySelector<HTMLElement>(`[data-testid="${walletCardTestId(dealt)}"]`);
    const face = card?.querySelector<HTMLElement>("[data-deck=face]");
    if (!card || !face) return;
    dealCard(face);
    playCue("wallet");
    // The focus goes to the new card (New's dialog, closing, leaves it to the page), or to its backup rows.
    if (backup !== dealt) focusInPlace(card);
    setDealt(null);
  }, [dealt, ids, backup]);
  /** New made `made`: the dialog has closed; its card comes to the front of its network's tab, selected. */
  const created = (made: WalletInstanceView) => {
    setCreating(null);
    // A wallet made with New ends a first setup that failed: its card is what the page shows now, not the setup.
    setFirstRun(false);
    // Its card in the deck: a network's only Lightning card is its Lightning, one of several its own.
    const wallets = state?.wallets?.some((w) => w.id === made.id) ? state.wallets : [...(state?.wallets ?? []), made];
    const id = state ? deckId(made, { ...state, wallets }) : cardId(made.type, made.network);
    select(id, false);
    setBackup(backupFirst(made) ? id : null);
    setDealt(id);
  };
  // The backup reminder: the first Mainnet wallet with real money and no copy yet. Its button leads to the copy it
  // needs: the wallet's own backup rows (its recovery phrase), or for Cashu the profile's backups.
  const due = useBackupDue()[0];
  const nav = useAppNavigation();
  const [puttingOff, setPuttingOff] = useState(false);
  const backUp = (d: BackupDue) => {
    if (d.backup === "profile") { nav.open("/profile", { backupProfile: true }); return; }
    select(d.id, false);
    setBackup(d.id);
  };
  // Later takes the card away with the button pressed: the keys go to the next reminder, or to the network tab in view
  // (just before where the card was), not to the page.
  const putOff = useRef<string | null>(null);
  // Refused, the card stays and says so: Later must not look like it did nothing. Its English goes behind the ⓘ.
  const [laterProblem, setLaterProblem] = useState<{ wallet: string; problem: Problem } | null>(null);
  const later = (d: BackupDue) => {
    setPuttingOff(true);
    setLaterProblem(null);
    putOff.current = d.id;
    void wallet?.backupReminder({ event: "later", wallet: d.id }).catch((e: unknown) => {
      putOff.current = null;
      setLaterProblem({ wallet: d.id, problem: { tone: "error", title: t("wallet.backupReminder.laterFailed"), detail: rawError(e) || undefined } });
    }).finally(() => setPuttingOff(false));
  };
  useEffect(() => {
    if (!putOff.current || due?.id === putOff.current) return;
    putOff.current = null;
    if (focusLost()) (page.current?.querySelector<HTMLElement>("[data-testid=backup-reminder-go]") ?? document.getElementById(`wallet-network-tab-${network}`))?.focus({ preventScroll: true });
  }, [due?.id, network]);
  // What the wallet dot is about (lib/needsYou), in one line each at the top, its dot on the way there: the network's
  // tab and the card. New sats are on their network's Cashu card (the balance they came into); the backup, on its wallet's.
  // The tab in view first, then what came in counted: sats arriving on it as it opens are seen.
  useEffect(() => showingNetwork(network), [network]);
  const unseen = useUnseenSats();
  const goTo = (id: string) => {
    select(id, false);
    requestAnimationFrame(() => page.current?.querySelector(`[data-testid="${walletCardTestId(id)}"]`)?.scrollIntoView({ block: "nearest" }));
  };
  const needs: (NeedsYou & { card: string; network: WalletNetwork })[] = NETWORKS.flatMap((n) => {
    const amount = n === "mainnet" ? unseen.real : unseen.test;
    const card = cards.find((c) => c.network === n && c.rail === "cashu") ?? cards.find((c) => c.network === n);
    if (!amount || !card) return [];
    const key = n === "mainnet" ? amount === 1 ? "wallet.unseen.lineRealOne" : "wallet.unseen.lineReal" : amount === 1 ? "wallet.unseen.lineTestOne" : "wallet.unseen.lineTest";
    const text = t(key, { amount: formatAmount(amount, t.language), wallet: card.name });
    return [{ id: `sats:${n}`, text, clears: "seen" as const, show: () => goTo(card.id), card: card.id, network: n }];
  });
  const dueCard = due && cards.find((c) => c.id === due.id);
  if (due && dueCard) needs.unshift({ id: `backup:${due.id}`, text: t("wallet.backupReminder.line", { wallet: WALLET_NAME[due.type] }), clears: "done", card: dueCard.id, network: dueCard.network,
    show: () => {
      const go = page.current?.querySelector<HTMLElement>("[data-testid=backup-reminder-go]");
      go?.scrollIntoView({ block: "nearest" });
      go?.focus();
    } });
  const marks = Object.fromEntries(needs.map((item) => [item.card, item.text]));
  /** After a removal: the next card of the same network; with none left the tab stays, saying so. */
  const removed = (id: string) => {
    const next = shown.find((c) => c.id !== id);
    if (next) select(next.id, false);
    else setFocusPanel(false);
    setGone(id);
  };
  // Remove went with its card, and the focus with it to the page: it goes to the card shown now (its panel follows the
  // deck a render later), or to New with no card left, once the removed one is no longer shown.
  const [gone, setGone] = useState<string | null>(null);
  const showing = selected?.id ?? null;
  useLayoutEffect(() => {
    if (!gone || showing === gone || panel === gone) return;
    const target = showing
      ? panel === showing && page.current?.querySelector<HTMLElement>(`[data-testid="${walletCardTestId(showing)}"]`)
      : document.querySelector<HTMLElement>(`[data-testid="wallet-network-${network}-new"]`) ?? document.querySelector<HTMLElement>("[data-testid=wallet-add]");
    if (!target) return;
    setGone(null);
    if (focusLost()) focusInPlace(target);
  }, [gone, showing, panel, network]);
  return (
    <Page title={t("tabs.wallets")} testId="wallet" trailing={wallet && state && (
      <PageAction label={t("sidebar.new")} title={t("wallet.page.create")} testId="wallet-add" onClick={() => setCreating(cards.length && !firstRun ? network : "testnet")} />
    )}>
      <div ref={page} className="space-y-6">
        {servicesPlatform?.notice && <p className="px-3 py-2 rounded-lg bg-yellow-500/10 text-warn-ink text-xs" data-testid="platform-notice">{servicesPlatform.notice}</p>}
        {wallet && state?.setup && <WalletSetupStatus wallet={wallet} setup={state.setup} showProgress={!cards.length} />}
        {!wallet || !state ? <p className="text-text-muted text-sm">{t("wallet.page.unavailable")}</p> : (!cards.length && state.setup?.running && !firstRun) ? null : !cards.length || firstRun ? (
          <FirstWallet wallet={wallet} offers={state.offers} onNew={() => setCreating("testnet")} onStart={() => setFirstRun(true)} onMade={(id) => { setFirstRun(false); select(id); setDealt(id); }} />
        ) : <>
          <NeedsYouList items={needs} />
          <NetworkTabs network={network} counts={{ mainnet: cards.filter((c) => c.network === "mainnet").length, testnet: cards.filter((c) => c.network === "testnet").length }}
            marked={{ mainnet: needs.some((item) => item.network === "mainnet"), testnet: needs.some((item) => item.network === "testnet") }}
            onChange={(n) => { setFocusPanel(false); show(n); }} label={t("wallet.page.networks")} testId="wallet-networks" tabTestId="wallet-network" idPrefix="wallet-network-tab" controls="wallet-network-panel" />
          <div role="tabpanel" id="wallet-network-panel" aria-labelledby={`wallet-network-tab-${network}`} data-testid="wallet-network-panel" data-network={network} className="space-y-6">
            {due && <BackupReminder key={due.id} due={due} busy={puttingOff} problem={laterProblem?.wallet === due.id ? laterProblem.problem : null} onBackUp={() => backUp(due)} onLater={() => later(due)} />}
            <div key={network} className="wallet-network-view space-y-3" data-swap={swap ?? undefined} onAnimationEnd={(e) => { if (e.target === e.currentTarget) setSwap(null); }}>
              <p className="text-xs text-text-muted" data-testid="wallet-network-about">{t(network === "mainnet" ? "wallet.page.about.mainnet" : "wallet.page.about.testnet")}</p>
              {selected && <WalletTotals state={state} network={network} cards={shown} onSend={sendWith} />}
              {selected ? <WalletDeck network={network} cards={sharedBalanceCards(state, network, shown, t)} selected={selected.id} marks={marks} onSelect={(id) => select(id, false)} onChoose={() => setFocusPanel(true)} /> : (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border px-4 py-3" data-testid={`wallet-network-${network}-empty`}>
                  <p className="text-sm text-text-secondary">{t("wallet.page.none", { network: NETWORK_NAME[network] })}</p>
                  <Button data-testid={`wallet-network-${network}-new`} onClick={() => setCreating(network)}>{t("wallet.page.new", { network: NETWORK_NAME[network] })}</Button>
                </div>
              )}
            </div>
            {/* Ecash sent in a chat deleted since and not taken: the chat's Take it back went with it. Once the last is
                taken back, the keys go to the total it came back to (or the network's tab, with no card left). */}
            <SentEcash wallet={wallet.forNetwork(network)} network={network} awaiting={state.networks?.[network]?.awaiting}
              after={() => page.current?.querySelector<HTMLElement>("[data-testid=wallet-total-bitcoin]") ?? document.getElementById(`wallet-network-tab-${network}`)} />
            {selected && <div role="tabpanel" id="wallet-panel" aria-labelledby={`wallet-tab-${selected.id}`} data-testid="wallet-panel" data-network={selected.network} className="space-y-6">
              <p className="flex flex-wrap items-center gap-2 text-sm text-text-secondary" data-testid="wallet-panel-title">
                <NetworkTag network={selected.network} testId="wallet-panel-network" />
                <span className="font-medium text-text-primary">{selected.name}</span>
              </p>
              {/* A wallet at home on another device: where it can be used, in place of its panel. */}
              {panel && awayWallet(state, panel) && <WalletAway wallet={awayWallet(state, panel)!} platform={cardWallet(wallet, parseCardId(panel)!)} />}
              {/* Test coins only when asked for: Receive never fills a Testnet wallet by itself. */}
              {panel && !awayWallet(state, panel) && parseCardId(panel)?.network === "testnet" && <TestCoins key={`coins-${panel}`} rail={parseCardId(panel)!.rail} network="testnet" wallet={cardWallet(wallet, parseCardId(panel)!)} state={networkState(state, "testnet", parseCardId(panel)!.card)} />}
              {panel && !awayWallet(state, panel) && <WalletPanel id={panel} wallet={wallet} state={state} sharedWith={parseCardId(panel) && sharedSources(state, parseCardId(panel)!.network, cards).get(panel)} focus={focusPanel && panel === selected.id} backup={backup === panel} send={handed?.card === panel ? handed.send : undefined} onOpen={select} onRemoved={() => removed(panel)} />}
              {panel && !awayWallet(state, panel) && parseCardId(panel) && <RemoveWalletSection key={panel} type={parseCardId(panel)!.rail} network={parseCardId(panel)!.network} card={parseCardId(panel)!.card} wallet={wallet} state={state} onOpen={select} onRemoved={() => removed(panel)} />}
            </div>}
          </div>
        </>}
      </div>
      {creating && wallet && state && (
        <NewWalletDialog wallet={wallet} offers={state.offers ?? []} setupFailed={state.setup?.failed} initialNetwork={creating}
          onClose={() => setCreating(null)} onCreated={created} />
      )}
    </Page>
  );
}

/** The wallet of a deck card, when it is at home on another device. */
function awayWallet(state: WalletState, id: string): WalletInstanceView | undefined {
  const card = parseCardId(id);
  if (!card) return undefined;
  const wallet = (state.wallets ?? []).find((w) => w.type === card.rail && w.network === card.network && (card.card === undefined ? deckId(w, state) === id : w.card === card.card));
  return wallet?.home ? wallet : undefined;
}

/**
 * The chosen wallet's panel, on its own network: its calls and its state are that network's. `onRemoved` when the
 * wallet went from inside it (Cashu's last mint), as from Remove below it.
 */
function WalletPanel({ id, wallet, state, sharedWith, focus, backup, send, onOpen, onRemoved }: { id: string; wallet: WalletPlatform; state: WalletState; sharedWith?: string; focus: boolean; backup: boolean; send?: HandedSend; onOpen: (id: InstanceCard["id"]) => void; onRemoved: () => void }) {
  const card = parseCardId(id);
  if (!card) return null;
  const { rail, network } = card;
  const scoped = cardWallet(wallet, card), shown = networkState(state, network, card.card);
  switch (rail) {
    case "cashu": case "lightning": return <CashuWallet key={id} wallet={scoped} state={shown} rail={rail} sharedWith={sharedWith} onOpenCashu={() => onOpen(cardId("cashu", network))} onRemoved={onRemoved} focusAmount={focus} send={send} />;
    case "arkade": return <ArkWalletPanel key={id} wallet={scoped} state={shown} backupNow={backup} send={send} />;
    case "bark": return <BarkWalletPanel key={id} wallet={scoped} state={shown} backupNow={backup} send={send} />;
    case "spark": return <SparkWalletPanel key={id} wallet={scoped} state={shown} backupNow={backup} send={send} />;
    case "usdt": return <UsdtWalletPanel key={id} wallet={scoped} state={shown} backupNow={backup} />;
    case "bitcoin": return <BitcoinWalletPanel key={id} wallet={scoped} state={shown} send={send} />;
    case "fedimint": return <FedimintWalletPanel key={id} wallet={scoped} state={shown} backupNow={backup} />;
  }
}
