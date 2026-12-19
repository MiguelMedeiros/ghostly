import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { SecretGuardDialog } from "../../components/SecretGuardDialog";
import { useI18n, type Translate } from "../../contexts/I18nContext";
import { textDirection } from "../../lib/documentLanguage";
import { knownErrorParts } from "../../lib/errorText";
import { sentences } from "../../lib/problemText";
import { isolate } from "../../lib/ownStatus";
import { findSecret, type SecretFinding } from "../../lib/parse/secrets";
import { copySecret, copyText as copyToClipboard } from "../../lib/shareLink";
import { Notice, chosenInForcedColors } from "../../components/wallet/ui";
import { AppGlyph } from "../../components/apps/AppIcon";
import {
  PlsEscrowError,
  STUDIO_TEMPLATES,
  WISP208_GOLDEN_VECTOR,
  demoTestSecretKey,
  escrowXonlyPubkeyFromSecret,
  formatPlsContractFile,
  formatPlsEscrowBlock,
  getSeededDemoMarketListings,
  isKnownStudioSampleXonly,
  isSeededDemoMarketListing,
  isValidZ32PeerKey,
  sha256HexUtf8,
  validateStudioPayoutInput,
  type PlsMarketListingFrame,
  type PlsMarketSourcedEntry,
  type StudioTemplateId,
} from "./codec";
import { useAmountText } from "../../hooks/useAmountText";
import { useStudioI18n } from "./i18n";
import { BuilderTab, type BuilderDraftState, type BuilderOutcome } from "./BuilderTab";
import { InspectorTab } from "./InspectorTab";
import { MarketTab } from "./MarketTab";
import { EvidenceTab } from "./EvidenceTab";
import { ProtectedPaymentView } from "./ProtectedPaymentView";

/** For the host's loader (`loadPlsEscrowStudio`): the Studio opens once the app language's strings are here too. */
// It has to come from this chunk, the one the loader imports (a second import would split i18n out into a chunk of its
// own); editing this file in dev reloads the page instead of hot-swapping it.
// eslint-disable-next-line react-refresh/only-export-components
export { loadStudioLocale } from "./i18n";

export interface StudioChatContext {
  linkId: string;
  contactName: string;
  blocked?: boolean;
}

export type StudioMode = "simple" | "advanced";
export type StudioTabId = "builder" | "inspector" | "market" | "evidence";
const TABS: readonly StudioTabId[] = ["builder", "inspector", "market", "evidence"];

/** A send to the chat that failed: the engine's reason, and whether it was refused (the same text is refused again). */
interface SendFailure { reason: string; refused: boolean }

/**
 * The line under "Could not send message to chat.", from the reason as the app says it (lib/errorText.ts): what went
 * wrong in the app's language when the reason is a known one, then its own next step or `retry` (check this side's
 * connection). Never the contact: in a current chat a contact who is offline does not fail a send, the text waits for
 * them (engine chatOps `sendChatText`); what fails it is this side's ("You are offline", limited mode). A refused text
 * (over 16 KiB, past the DHT's bytes on a compatibility chat) is refused again: no step to try again, only the why
 * when the app knows it, the English behind the ⓘ.
 */
function sendFailureNext({ reason, refused }: SendFailure, t: Translate, retry: string): string | undefined {
  const known = knownErrorParts(reason, t);
  if (refused) return known?.title;
  return known ? sentences(known.title, known.next ?? retry, t) : retry;
}

function demoSampleXonly(label: string): string {
  const sk = demoTestSecretKey(label);
  try {
    return escrowXonlyPubkeyFromSecret(sk);
  } finally {
    sk.fill(0);
  }
}

function initialBuilderDraft(): BuilderDraftState {
  const first = STUDIO_TEMPLATES[0]!;
  return {
    templateId: first.id,
    network: "signet",
    collateralType: first.collateralType,
    title: first.defaultTitle,
    amountSatsInput: String(first.amountSats),
    sellerBondSatsInput: String(first.sellerBondSats),
    minConfirmationsInput: String(first.minConfirmations),
    timelockBlocksInput: String(first.timelockBlocks),
    termsText: first.defaultTerms,
    customTermsHashMode: false,
    customTermsHash: "",
    buyerXonly: "",
    buyerPayoutAddress: "",
    sellerXonly: "",
    sellerPayoutAddress: "",
    arbitratorXonly: "",
    arbitratorPayoutAddress: "",
    arbitratorFeeInput: "1500",
  };
}

export function PlsEscrowStudio({
  chat,
  onClose,
  initialTab,
  initialMode,
  headingId: hostHeadingId,
}: {
  chat?: StudioChatContext | null;
  onClose: () => void;
  initialTab?: StudioTabId;
  initialMode?: StudioMode;
  /** The id of the visible heading, given by the host whose dialog it names. */
  headingId?: string;
}) {
  const { t } = useI18n();
  const { s, language } = useStudioI18n();
  const ownHeadingId = useId();
  const headingId = hostHeadingId ?? ownHeadingId;
  const tabRefs = useRef<Record<StudioTabId, HTMLButtonElement | null>>({
    builder: null,
    inspector: null,
    market: null,
    evidence: null,
  });

  const [mode, setMode] = useState<StudioMode>(() => initialMode ?? (initialTab !== undefined ? "advanced" : "simple"));
  const [tab, setTab] = useState<StudioTabId>(initialTab ?? "builder");
  // A button in one panel that opens another (Open in Inspector, a Market arbitrator's Select) is hidden with its panel:
  // the keyboard focus goes to the tab it opened, not to the page's body.
  const showTab = useCallback((id: StudioTabId) => {
    setTab(id);
    tabRefs.current[id]?.focus();
  }, []);
  const [marketOpened, setMarketOpened] = useState(() => initialTab === "market");
  const [draft, setDraft] = useState<BuilderDraftState>(initialBuilderDraft);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copyErrorDetails, setCopyErrorDetails] = useState<string | null>(null);
  // A send to the chat that failed: an error with what to do next, never a line in the status that says what went right.
  const [sendError, setSendError] = useState<SendFailure | null>(null);
  const [sendingToChat, setSendingToChat] = useState(false);
  // A send to the chat held for the question the composer asks (SecretGuardDialog): its text holds a secret.
  const [guardedSend, setGuardedSend] = useState<{ text: string; finding: SecretFinding } | null>(null);
  // Each line said (a status, a failed Copy or send) counted, and the line keyed on it: a second Copy, or the same send
  // failure again, is then a new line, read out again. The same words left in place say nothing to a screen reader.
  const [said, setSaid] = useState(0);
  // Where Protected Payment, hidden under Developer tools, says what its request comes to (sent, or an invitee's no).
  const [paymentNotices, setPaymentNotices] = useState<HTMLDivElement | null>(null);

  // Market directory sources: seeded BIP-340 demo listings + chat/group message scans + user imports/publications
  const [marketEntries, setMarketEntries] = useState<readonly unknown[]>(() => [...getSeededDemoMarketListings()]);

  useEffect(() => {
    if (mode === "advanced" && tab === "market" && !marketOpened) {
      setMarketOpened(true);
    }
  }, [mode, tab, marketOpened]);

  useEffect(() => {
    if (!marketOpened) return;
    let active = true;
    const linkIds: string[] = [];
    if (chat?.linkId) linkIds.push(chat.linkId);
    for (const grp of engine.state?.groups ?? []) {
      linkIds.push(`group:${grp.id}`);
    }
    if (linkIds.length === 0) return;

    void Promise.all(
      linkIds.map((linkId) => {
        const linkView = engine.state?.links.find((l) => l.id === linkId);
        return engine
          .call("messagePage", { linkId })
          .then((page): PlsMarketSourcedEntry[] => {
            const out: PlsMarketSourcedEntry[] = [];
            for (const m of page.messages) {
              if (!m.text.includes("```pls-market")) continue;
              const candidatePeer =
                m.sender === "me"
                  ? (m.member ?? linkView?.participationKey)
                  : (m.member ?? linkView?.peerParticipationKey);
              if (!isValidZ32PeerKey(candidatePeer)) continue;
              out.push({ senderPeer: candidatePeer, content: m.text });
            }
            return out;
          })
          .catch((): PlsMarketSourcedEntry[] => []);
      }),
    ).then((pages) => {
      if (!active) return;
      const sourced = pages.flat();
      if (sourced.length > 0) {
        setMarketEntries((prev) => [...prev, ...sourced]);
      }
    });

    return () => {
      active = false;
    };
  }, [marketOpened, chat?.linkId]);

  const patchDraft = useCallback((patch: Partial<BuilderDraftState>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);
  // The draft's sats are amounts ("12000"); each field shows and reads them the app language's way. A text that means
  // nothing clear gives the draft "" and builds nothing: never 12 for "12.000", nor a fee or bond left out.
  const amountField = useAmountText(draft.amountSatsInput, (amountSatsInput) => patchDraft({ amountSatsInput }), language, 0, t);
  const bondField = useAmountText(draft.sellerBondSatsInput, (sellerBondSatsInput) => patchDraft({ sellerBondSatsInput }), language, 0, t);
  const feeField = useAmountText(draft.arbitratorFeeInput, (arbitratorFeeInput) => patchDraft({ arbitratorFeeInput }), language, 0, t);
  // The timelock and the confirmations are whole counts read the same way: "1.000" blocks in Portuguese is a thousand,
  // never a 1-block timelock.
  const timelockField = useAmountText(draft.timelockBlocksInput, (timelockBlocksInput) => patchDraft({ timelockBlocksInput }), language, 0, t);
  const confsField = useAmountText(draft.minConfirmationsInput, (minConfirmationsInput) => patchDraft({ minConfirmationsInput }), language, 0, t);
  const unclearSats =
    amountField.problem !== null ||
    (draft.collateralType === "taproot-v0" && bondField.problem !== null) ||
    feeField.problem !== null ||
    (draft.collateralType === "taproot-csv-v1" && timelockField.problem !== null) ||
    confsField.problem !== null;

  const handleSelectTemplate = useCallback((id: StudioTemplateId) => {
    const preset = STUDIO_TEMPLATES.find((item) => item.id === id);
    if (!preset) return;
    setDraft((prev) => ({
      ...prev,
      templateId: preset.id,
      collateralType: preset.collateralType,
      title: preset.defaultTitle,
      amountSatsInput: String(preset.amountSats),
      sellerBondSatsInput: String(preset.sellerBondSats),
      minConfirmationsInput: String(preset.minConfirmations),
      timelockBlocksInput: String(preset.timelockBlocks),
      termsText: preset.defaultTerms,
      customTermsHashMode: false,
    }));
  }, []);

  const handleLoadGolden = useCallback(() => {
    setDraft((prev) => ({
      ...prev,
      templateId: "freelance",
      network: WISP208_GOLDEN_VECTOR.network,
      collateralType: WISP208_GOLDEN_VECTOR.collateralType,
      title: WISP208_GOLDEN_VECTOR.title,
      amountSatsInput: String(WISP208_GOLDEN_VECTOR.amountSats),
      sellerBondSatsInput: String(WISP208_GOLDEN_VECTOR.sellerBondSats),
      minConfirmationsInput: String(WISP208_GOLDEN_VECTOR.minConfirmations),
      timelockBlocksInput: String(WISP208_GOLDEN_VECTOR.timelockBlocks),
      customTermsHashMode: true,
      customTermsHash: WISP208_GOLDEN_VECTOR.termsHash,
      buyerXonly: WISP208_GOLDEN_VECTOR.buyerXonly,
      sellerXonly: WISP208_GOLDEN_VECTOR.sellerXonly,
      arbitratorXonly: WISP208_GOLDEN_VECTOR.arbitratorXonly,
      buyerPayoutAddress: "",
      sellerPayoutAddress: "",
      arbitratorPayoutAddress: "",
    }));
    setCopyErrorDetails(null);
    setSendError(null);
    setStatusMessage(s("builder.goldenLoaded"));
    setSaid((n) => n + 1);
  }, [s]);

  const handleFillDemoKeys = useCallback(() => {
    setDraft((prev) => ({
      ...prev,
      buyerXonly: demoSampleXonly("studio-sample-buyer"),
      sellerXonly: demoSampleXonly("studio-sample-seller"),
      arbitratorXonly: demoSampleXonly("arb-code-audit"),
    }));
  }, []);

  const usesSampleKey = useMemo(
    () =>
      isKnownStudioSampleXonly(draft.buyerXonly) ||
      isKnownStudioSampleXonly(draft.sellerXonly) ||
      isKnownStudioSampleXonly(draft.arbitratorXonly),
    [draft.buyerXonly, draft.sellerXonly, draft.arbitratorXonly],
  );

  const activeLinkView = chat?.linkId ? engine.state?.links.find((l) => l.id === chat.linkId) : undefined;
  const chatBuyerPeer = isValidZ32PeerKey(activeLinkView?.participationKey) ? activeLinkView.participationKey : undefined;

  const outcome = useMemo<BuilderOutcome>(() => {
    const termsHash = draft.customTermsHashMode
      ? draft.customTermsHash.trim().toLowerCase()
      : sha256HexUtf8(draft.termsText);

    // Check payout addresses upfront so Mainnet (`bc1...`, `1...`, `3...`) surfaces with field name immediately.
    const addrChecks: [string, string][] = [
      [draft.buyerPayoutAddress, s("builder.buyerAddressName")],
      [draft.sellerPayoutAddress, s("builder.sellerAddressName")],
      [draft.arbitratorPayoutAddress, s("builder.arbitratorAddressName")],
    ];
    for (const [val, fieldLabel] of addrChecks) {
      const checked = validateStudioPayoutInput(val, draft.network);
      if (!checked.ok) {
        return {
          ok: false,
          code: checked.code,
          reason: checked.reason,
          ...(checked.code === "mainnet_disabled" && { mainnetField: fieldLabel }),
          termsHash,
        };
      }
    }

    if (!draft.buyerXonly.trim() || !draft.sellerXonly.trim() || !draft.arbitratorXonly.trim()) {
      return {
        ok: false,
        code: "invalid_pubkey",
        reason: s("builder.enterKeysPrompt"),
        missingRoleKeys: true,
        termsHash,
      };
    }

    if (unclearSats) {
      return { ok: false, code: "amount_out_of_range", reason: "A number field is unclear", unclearSats: true, termsHash };
    }

    const amountSats = Number(draft.amountSatsInput.trim());
    const sellerBondSats = draft.collateralType === "taproot-v0" ? Number(draft.sellerBondSatsInput.trim() || "0") : 0;
    const minConfirmations = Number(draft.minConfirmationsInput.trim() || "1");
    const timelockBlocks = draft.collateralType === "taproot-csv-v1" ? Number(draft.timelockBlocksInput.trim() || "0") : 0;
    const arbFeeRaw = draft.arbitratorFeeInput.trim();
    const arbitratorFeeSats = arbFeeRaw === "" ? undefined : Number(arbFeeRaw);

    try {
      const formatted = formatPlsEscrowBlock({
        title: draft.title,
        network: draft.network,
        collateralType: draft.collateralType,
        amountSats,
        sellerBondSats,
        minConfirmations,
        timelockBlocks,
        termsHash,
        buyerXonly: draft.buyerXonly,
        sellerXonly: draft.sellerXonly,
        arbitratorXonly: draft.arbitratorXonly,
        buyerPayoutAddress: draft.buyerPayoutAddress,
        sellerPayoutAddress: draft.sellerPayoutAddress,
        arbitratorPayoutAddress: draft.arbitratorPayoutAddress,
        ...(chatBuyerPeer ? { buyerPeer: chatBuyerPeer } : {}),
        ...(arbitratorFeeSats !== undefined && Number.isSafeInteger(arbitratorFeeSats) && arbitratorFeeSats >= 0
          ? { arbitratorFeeSats }
          : {}),
      });
      const contractJson = formatPlsContractFile({
        ...formatted.contract,
        signatures: {},
      });
      return {
        ok: true,
        block: formatted.block,
        contractJson,
        envelope: formatted.envelope,
        derived: formatted.derived,
        contract: formatted.contract,
        termsHash,
      };
    } catch (err) {
      if (err instanceof PlsEscrowError) {
        return { ok: false, code: err.code, reason: err.message, termsHash };
      }
      return {
        ok: false,
        code: "invalid_frame",
        reason: err instanceof Error ? err.message : String(err),
        termsHash,
      };
    }
  }, [draft, s, chatBuyerPeer, unclearSats]);

  /** Copies `text` with `write`, and says whether it was copied: a failed copy is an error with what to do next. */
  const copyWith = useCallback(
    async (write: (text: string) => Promise<void>, text: string): Promise<boolean> => {
      let copied = false;
      try {
        await write(text);
        copied = true;
        setCopyErrorDetails(null);
        setSendError(null);
        setStatusMessage(s("copiedBlock"));
      } catch (err) {
        setStatusMessage(null);
        setSendError(null);
        setCopyErrorDetails(err instanceof Error ? err.message : String(err));
      }
      setSaid((n) => n + 1);
      return copied;
    },
    [s],
  );

  // The app's copy (lib/shareLink.ts), with its older route where a WebView refuses the Clipboard API. Resolves to
  // whether the text is on the clipboard, for the Copy's own label (CopyButton).
  const copyText = useCallback((text: string) => copyWith(copyToClipboard, text), [copyWith]);

  /** A signing key: the app's sensitive copy, never the page's clipboard. A refused copy is not made unmarked. */
  const copySecretText = useCallback((text: string) => copyWith(copySecret, text), [copyWith]);

  const canSendToChat = Boolean(chat?.linkId && !chat.blocked);

  /**
   * Sends `text` to the chat. Text that holds a secret (`findSecret`), or the `signingKey` it was signed with, is asked
   * about first, as the composer asks: it is sent only once confirmed.
   */
  const sendToChat = useCallback(
    async (text: string, { signingKey, confirmed = false }: { signingKey?: string; confirmed?: boolean } = {}) => {
      if (!chat?.linkId || chat.blocked) return;
      const key = signingKey?.trim().toLowerCase();
      const finding = confirmed
        ? null
        : findSecret(text) ?? (key && text.toLowerCase().includes(key) ? { kind: "hex-key" as const } : null);
      if (finding) {
        setGuardedSend({ text, finding });
        return;
      }
      setSendingToChat(true);
      try {
        const res = await engine.call("sendMessage", {
          linkId: chat.linkId,
          text,
          timestamp: Date.now(),
        });
        setCopyErrorDetails(null);
        if (res.error) {
          setStatusMessage(null);
          setSendError({ reason: res.error, refused: res.refused === true });
        } else {
          setSendError(null);
          setStatusMessage(s("sentToChat"));
        }
      } catch (err) {
        setCopyErrorDetails(null);
        setStatusMessage(null);
        setSendError({ reason: err instanceof Error ? err.message : String(err), refused: false });
      } finally {
        setSendingToChat(false);
        setSaid((n) => n + 1);
      }
    },
    [chat, s],
  );

  const handleSelectArbitrator = useCallback(
    (listing: PlsMarketListingFrame) => {
      if (isSeededDemoMarketListing(listing)) return;
      setDraft((prev) => ({
        ...prev,
        arbitratorXonly: listing.authorXonly,
        ...(listing.priceSats != null && listing.priceSats >= 0 ? { arbitratorFeeInput: String(listing.priceSats) } : {}),
      }));
      showTab("builder");
      setCopyErrorDetails(null);
      setSendError(null);
      setStatusMessage(s("market.selectedToast", { title: isolate(listing.title) }));
      setSaid((n) => n + 1);
    },
    [s, showTab],
  );

  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const rtl = textDirection(language) === "rtl";
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const backward = rtl ? "ArrowRight" : "ArrowLeft";
    const idx = TABS.indexOf(tab);
    let nextIdx = -1;
    if (e.key === forward) nextIdx = (idx + 1) % TABS.length;
    else if (e.key === backward) nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextTab = TABS[nextIdx]!;
      setTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  return (
    <div
      data-testid="pls-escrow-studio"
      data-studio-mode={mode}
      className="flex flex-col flex-1 min-h-0 max-h-[calc(100dvh-max(0.75rem,env(safe-area-inset-top)))] sm:max-h-[92dvh] w-full min-w-0 bg-panel-header text-text-primary"
    >
      {/* Mobile sheet grabber */}
      <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-border-bright sm:hidden" />

      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-b border-border px-4 py-2.5 shrink-0 min-w-0">
        {mode === "simple" ? (
          <div className="flex items-center gap-2 flex-[1_1_8rem] min-w-0">
            <span aria-hidden="true" className="text-base leading-none shrink-0">🔒</span>
            <h2 id={headingId} className="text-base sm:text-lg font-bold text-text-primary leading-snug [overflow-wrap:anywhere]">
              {s("simple.title")}
            </h2>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 flex-[1_1_9rem] min-w-0">
            <span
              aria-hidden="true"
              className="grid h-[36px] w-[36px] shrink-0 place-items-center rounded-xl bg-accent text-on-accent"
            >
              <AppGlyph size={18} />
            </span>
            <div className="min-w-0">
              <h2 id={headingId} className="text-base font-semibold text-text-primary leading-snug [overflow-wrap:anywhere]">
                {s("title")}
              </h2>
              {chat && (
                <p data-testid="pls-studio-chat-context" className="text-xs text-accent font-medium mt-0.5 [overflow-wrap:anywhere]">
                  {s("chatContextLabel", { name: isolate(chat.contactName) })}
                </p>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 shrink-0">
          {mode === "simple" ? (
            <button
              type="button"
              data-testid="pls-studio-dev-toggle"
              aria-label={s("simple.devToolsLabel")}
              title={s("simple.devToolsLabel")}
              onClick={() => setMode("advanced")}
              className="grid h-[36px] w-[36px] max-md:h-[44px] max-md:w-[44px] shrink-0 place-items-center rounded-full border border-border-bright bg-surface font-mono text-xs font-bold text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              <span aria-hidden="true">{"{}"}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="pls-studio-dev-toggle"
              onClick={() => setMode("simple")}
              className={`min-h-[36px] max-md:min-h-[44px] rounded-full border border-accent bg-accent/15 px-3 text-xs font-semibold text-accent hover:bg-accent/20 hover:text-accent-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${chosenInForcedColors}`}
            >
              {s("simple.backToSimple")}
            </button>
          )}
          <button
            type="button"
            data-testid="pls-studio-close"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
            className="grid h-[36px] w-[36px] max-md:h-[44px] max-md:w-[44px] shrink-0 place-items-center rounded-full border border-border-bright bg-surface text-base font-semibold text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      </header>

      {/* Scrollable Studio Body. Protected Payment stays mounted, hidden, while Developer tools show: a look at them keeps
          the amount, description and people already chosen. */}
      <div
        data-testid={mode === "simple" ? "pls-studio-body" : undefined}
        hidden={mode !== "simple"}
        className="flex flex-col flex-1 min-h-0 overflow-y-auto px-4 py-3.5 space-y-3.5 min-w-0"
      >
        {chat?.blocked && (
          <Notice tone="error" testId="pls-chat-blocked">
            <span className="[overflow-wrap:anywhere]">{s("chatBlockedNotice")}</span>
          </Notice>
        )}
        <ProtectedPaymentView
          chat={chat}
          onClose={onClose}
          s={s}
          language={language}
          noticeSlot={mode === "simple" ? null : paymentNotices}
        />
      </div>
      {mode === "advanced" && (
        <div data-testid="pls-studio-body" className="@container/studio flex-1 min-h-0 overflow-y-auto px-4 py-3.5 space-y-3.5 min-w-0">
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("subtitle")}</p>
          {/* Persistent Testnet / Signet Only Policy Banner */}
          <div
            role="note"
            data-testid="pls-testnet-banner"
            className="rounded-xl border border-test-money/50 bg-test-money/10 px-3.5 py-2.5 space-y-0.5 min-w-0"
          >
            <p className="text-xs font-semibold text-test-money-ink [overflow-wrap:anywhere]">{s("policyBannerTitle")}</p>
            <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("policyBannerBody")}</p>
          </div>

          {chat?.blocked && (
            <Notice tone="error" testId="pls-chat-blocked">
              <span className="[overflow-wrap:anywhere]">{s("chatBlockedNotice")}</span>
            </Notice>
          )}

          {copyErrorDetails && (
            <Notice
              key={said}
              tone="error"
              testId="pls-studio-copy-error"
              title={s("copyFailedTitle")}
              next={s("copyFailedNext")}
              details={copyErrorDetails}
            />
          )}

          {sendError && (
            <Notice
              key={said}
              tone="error"
              testId="pls-studio-send-error"
              title={s("sendFailed")}
              next={sendFailureNext(sendError, t, s("sendFailedNext"))}
              details={sendError.reason}
            />
          )}

          {/* Mounted all along, empty until there is something to say: a live region must be there before what it says,
              or its first line (Copied, Sent to chat) is often not read out. Empty, it draws no box and, between
              block siblings whose margins collapse through it, adds no gap. */}
          <div role="status" aria-live="polite" aria-atomic="true" data-testid="pls-studio-status" className="min-w-0">
            {statusMessage && (
              <p key={said} className="m-0 rounded-lg border border-accent/40 bg-surface px-3 py-2 text-xs font-medium text-text-primary [overflow-wrap:anywhere]">
                {statusMessage}
              </p>
            )}
          </div>

          {/* Protected Payment's own notices, outside its hidden body so they are seen and read out here too. */}
          <div ref={setPaymentNotices} data-testid="pls-studio-payment-notices" className="min-w-0 space-y-3.5" />

          {/* 4-View Navigation Tabs. A column holds a tab's longest word (Italian "Controversia", 4.7rem) and its
              padding, about 6rem; sized in rem, a larger text size gives fewer columns: 2x2 on a phone, one column
              there at 32px text, 4 across once the body is 30rem wide. */}
          <div
            role="tablist"
            aria-label={s("tabsLabel")}
            onKeyDown={onTabKeyDown}
            className="grid grid-cols-1 @min-[13.25rem]/studio:grid-cols-2 @min-[30rem]/studio:grid-cols-4 gap-1.5 rounded-xl bg-surface p-1.5 border border-border min-w-0"
          >
            {(
              [
                ["builder", s("tabBuilder")],
                ["inspector", s("tabInspector")],
                ["market", s("tabMarket")],
                ["evidence", s("tabEvidence")],
              ] as const
            ).map(([id, label]) => {
              const selected = tab === id;
              return (
                <button
                  key={id}
                  ref={(el) => {
                    tabRefs.current[id] = el;
                  }}
                  id={`pls-tab-${id}`}
                  type="button"
                  role="tab"
                  data-testid={`pls-tab-${id}`}
                  aria-selected={selected}
                  aria-controls={`pls-tabpanel-${id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setTab(id)}
                  // The focus: an accent outline 2px off the tab, so the list's surface shows between it and the chosen
                  // tab's accent fill (a ring on the edge read as the fill). Forced colors keep the offset (index.css).
                  className={`min-w-0 min-h-10 max-md:min-h-11 rounded-lg px-2.5 py-2 text-xs font-semibold cursor-pointer break-words focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                    selected
                      ? `bg-accent text-on-accent ${chosenInForcedColors}`
                      : "text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* Tab Panels (kept mounted and hidden when inactive so switching tabs preserves state & in-flight work) */}
          <div
            id="pls-tabpanel-builder"
            role="tabpanel"
            aria-labelledby="pls-tab-builder"
            hidden={tab !== "builder"}
            className="min-w-0 pb-2"
          >
            <BuilderTab
              draft={draft}
              onPatch={patchDraft}
              onSelectTemplate={handleSelectTemplate}
              onLoadGolden={handleLoadGolden}
              onFillDemoKeys={handleFillDemoKeys}
              outcome={outcome}
              usesSampleKey={usesSampleKey}
              canSendToChat={canSendToChat}
              sendingToChat={sendingToChat}
              onCopyBlock={(txt) => (outcome.ok && !usesSampleKey ? copyText(txt) : Promise.resolve(false))}
              onCopyContractJson={(txt) => (outcome.ok && !usesSampleKey ? copyText(txt) : Promise.resolve(false))}
              onSendBlockToChat={(txt) => {
                if (!outcome.ok || usesSampleKey) return;
                void sendToChat(txt);
              }}
              onOpenInspector={() => showTab("inspector")}
              satsFields={{ amount: amountField, bond: bondField, fee: feeField, timelock: timelockField, confs: confsField }}
              s={s}
              language={language}
            />
          </div>
          <div
            id="pls-tabpanel-inspector"
            role="tabpanel"
            aria-labelledby="pls-tab-inspector"
            hidden={tab !== "inspector"}
            className="min-w-0 pb-2"
          >
            <InspectorTab outcome={outcome} draft={draft} s={s} />
          </div>
          <div
            id="pls-tabpanel-market"
            role="tabpanel"
            aria-labelledby="pls-tab-market"
            hidden={tab !== "market"}
            className="min-w-0 pb-2"
          >
            <MarketTab
              entries={marketEntries}
              onAddEntries={(added) => setMarketEntries((prev) => [...prev, ...added])}
              onSelectArbitrator={handleSelectArbitrator}
              canSendToChat={canSendToChat}
              sendingToChat={sendingToChat}
              onCopyBlock={copyText}
              onCopySecret={copySecretText}
              onSendBlockToChat={(txt, signingKey) => void sendToChat(txt, { signingKey })}
              s={s}
              language={language}
            />
          </div>
          <div
            id="pls-tabpanel-evidence"
            role="tabpanel"
            aria-labelledby="pls-tab-evidence"
            hidden={tab !== "evidence"}
            className="min-w-0 pb-2"
          >
            <EvidenceTab
              outcome={outcome}
              onCopyText={copyText}
              s={s}
              language={language}
            />
          </div>
        </div>
      )}
      {guardedSend && (
        <SecretGuardDialog
          finding={guardedSend.finding}
          recipient={chat?.contactName}
          onCancel={() => setGuardedSend(null)}
          onConfirm={() => {
            setGuardedSend(null);
            void sendToChat(guardedSend.text, { confirmed: true });
          }}
        />
      )}
    </div>
  );
}
