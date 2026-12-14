import { useId, useMemo, useState } from "react";
import { useI18n } from "../../contexts/I18nContext";
import { useAmountText } from "../../hooks/useAmountText";
import { formatAmount } from "../../lib/amount";
import { Button, Notice, Segmented, input } from "../../components/wallet/ui";
import {
  ESCROW_LIMITS,
  PlsEscrowError,
  bytesToHexLower,
  extractPlsMarketBlocksFromText,
  formatPlsMarketBlock,
  hexToBytesStrict,
  isSeededDemoMarketListing,
  signPlsMarketListing,
  type PlsMarketListingFrame,
  type PlsMarketListingType,
  type PlsMarketStatus,
} from "./codec";
import { isPlsMarketListingVerified, reducedPlsMarketListings } from "./marketVerified";
import type { StudioTranslate } from "./i18n";
import { CopyButton } from "./CopyButton";
import { SatsInput } from "./SatsInput";
import type { Language } from "../../lib/settings";

type MarketFilter = "all" | PlsMarketListingType;

function generateRandomSecretKeyHex(): string {
  const buf = new Uint8Array(32);
  try {
    crypto.getRandomValues(buf);
    buf[0] = (buf[0]! & 0x7f) | 0x01;
    return bytesToHexLower(buf);
  } finally {
    buf.fill(0);
  }
}

export function MarketTab({
  entries,
  onAddEntries,
  onSelectArbitrator,
  canSendToChat,
  sendingToChat,
  onCopyBlock,
  onCopySecret,
  onSendBlockToChat,
  s,
  language,
}: {
  entries: readonly unknown[];
  onAddEntries: (added: readonly PlsMarketListingFrame[]) => void;
  onSelectArbitrator: (listing: PlsMarketListingFrame) => void;
  canSendToChat: boolean;
  sendingToChat: boolean;
  onCopyBlock: (text: string) => Promise<boolean>;
  /** Copies the signing key as a secret; false when it was not copied. */
  onCopySecret: (text: string) => Promise<boolean>;
  /** Sends a signed block, with the key it was signed with: a block that holds that key is asked about first. */
  onSendBlockToChat: (text: string, signingKey: string) => void;
  s: StudioTranslate;
  language: Language;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MarketFilter>("all");

  // Import box state
  const [importText, setImportText] = useState("");
  const [importFeedback, setImportFeedback] = useState<
    { ok: true; message: string } | { ok: false; details: string } | null
  >(null);

  // Composer state
  const [pubId, setPubId] = useState("pls-arb-signet-custom");
  const [pubType, setPubType] = useState<PlsMarketListingType>("arbitrator");
  const [pubStatus, setPubStatus] = useState<PlsMarketStatus>("active");
  const [pubTitle, setPubTitle] = useState<string | null>(null);
  const [pubSummary, setPubSummary] = useState<string | null>(null);
  const [pubDesc, setPubDesc] = useState<string | null>(null);
  const shownPubTitle = pubTitle ?? s("market.defaultPubTitle");
  const shownPubSummary = pubSummary ?? s("market.defaultPubSummary");
  const shownPubDesc = pubDesc ?? s("market.defaultPubDesc");
  // The price as an amount ("1500"), shown and read the app language's way: "1.500" is never signed as 1.
  const [pubPrice, setPubPrice] = useState("1200");
  const priceField = useAmountText(pubPrice, setPubPrice, language, 0, t);
  const [pubSecretHex, setPubSecretHex] = useState(generateRandomSecretKeyHex);
  const [showSecret, setShowSecret] = useState(false);
  const [signedBlock, setSignedBlock] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);

  const reduced = useMemo(() => reducedPlsMarketListings(entries), [entries]);
  // The Verified badge, checked once per listing (cached by its signed content), never at each render.
  const verified = useMemo(() => new Set(reduced.filter(isPlsMarketListingVerified)), [reduced]);

  const visible = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    const filtered = reduced.filter((item) => {
      if (filter !== "all" && item.listingType !== filter) return false;
      if (!q) return true;
      return `${item.title}\n${item.summary}\n${item.description}\n${item.authorXonly}`.toLocaleLowerCase().includes(q);
    });
    return [...filtered].sort((a, b) => {
      const aArb = a.listingType === "arbitrator" ? 0 : 1;
      const bArb = b.listingType === "arbitrator" ? 0 : 1;
      if (aArb !== bArb) return aArb - bArb;
      return b.createdAt - a.createdAt;
    });
  }, [reduced, filter, search]);

  const handleImport = () => {
    const res = extractPlsMarketBlocksFromText(importText);
    if (res.errors.length > 0) {
      const first = res.errors[0]!;
      setImportFeedback({
        ok: false,
        details: `${first.code}: ${first.reason}`,
      });
      return;
    }
    onAddEntries(res.valid);
    setImportFeedback({
      ok: true,
      message: s("market.importSuccess", { count: res.valid.length }),
    });
  };

  const handleGenerateKey = () => {
    setPubSecretHex(generateRandomSecretKeyHex());
    setSignedBlock(null);
    setComposerError(null);
  };

  const handleSignListing = () => {
    setComposerError(null);
    if (priceField.problem) return;
    const trimmedPrice = pubPrice.trim();
    const parsedPrice = trimmedPrice === "" ? null : Number(trimmedPrice);
    if (parsedPrice !== null && (!Number.isSafeInteger(parsedPrice) || parsedPrice < 0)) {
      setComposerError("amount_out_of_range: Invalid feeSats");
      return;
    }
    const sk = hexToBytesStrict(pubSecretHex);
    if (!sk || sk.length !== 32) {
      sk?.fill(0);
      setComposerError("invalid_pubkey: Secret key must be 64 hex chars");
      return;
    }
    try {
      const signed = signPlsMarketListing(sk, {
        id: pubId.trim(),
        listingType: pubType,
        status: pubStatus,
        title: shownPubTitle.trim(),
        summary: shownPubSummary.trim(),
        description: shownPubDesc.trim(),
        priceSats: parsedPrice,
        createdAt: Math.floor(Date.now() / 1000),
      });
      const block = formatPlsMarketBlock(signed);
      setSignedBlock(block);
      onAddEntries([signed]);
    } catch (err) {
      const code = err instanceof PlsEscrowError ? err.code : "invalid_frame";
      const reason = err instanceof Error ? err.message : String(err);
      setComposerError(`${code}: ${reason}`);
    } finally {
      sk.fill(0);
    }
  };

  return (
    <div data-testid="pls-studio-panel-market" className="space-y-4 min-w-0">
      {/* Directory & Search */}
      <section aria-labelledby={`${idPrefix}-dir`} className="rounded-xl border border-border bg-surface p-4 space-y-3.5 min-w-0">
        <div className="space-y-1 min-w-0">
          <h3 id={`${idPrefix}-dir`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
            {s("market.heading")}
          </h3>
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("market.help")}</p>
        </div>

        <div className="space-y-2.5 min-w-0">
          <input
            type="search"
            data-testid="pls-market-search"
            aria-label={s("market.searchLabel")}
            placeholder={s("market.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className={input}
          />
          <Segmented<MarketFilter>
            label={s("market.filterLabel")}
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: s("market.filter_all") },
              { value: "arbitrator", label: s("market.filter_arbitrator") },
              { value: "offer", label: s("market.filter_offer") },
              { value: "request", label: s("market.filter_request") },
            ]}
          />
        </div>

        {visible.length === 0 ? (
          <p data-testid="pls-market-empty" className="text-xs text-text-muted py-2 [overflow-wrap:anywhere]">
            {s("market.emptyMatch")}
          </p>
        ) : (
          <ul data-testid="pls-market-list" className="space-y-2.5 min-w-0">
            {visible.map((item) => {
              const isVerified = verified.has(item);
              const isDemo = isSeededDemoMarketListing(item);
              const typeLabel = s(`market.type_${item.listingType}`);
              return (
                <li
                  key={`${item.authorXonly}:${item.id}`}
                  data-testid="pls-market-card"
                  data-listing-id={item.id}
                  className="rounded-lg border border-border bg-surface-alt p-3 space-y-2 min-w-0"
                >
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="rounded-md bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent">
                      {typeLabel}
                    </span>
                    {isVerified && (
                      <span
                        data-testid="pls-market-verified-badge"
                        className="rounded-md bg-success/15 px-2 py-0.5 text-[11px] font-medium text-text-primary"
                      >
                        {s("market.verifiedBadge")}
                      </span>
                    )}
                    {isDemo && (
                      <span className="rounded-md bg-surface px-2 py-0.5 text-[11px] text-test-money-ink border border-border">
                        {s("market.demoBadge")}
                      </span>
                    )}
                    <span className="ms-auto text-xs font-medium text-test-money-ink [overflow-wrap:anywhere]">
                      {item.priceSats != null && item.priceSats > 0
                        ? s("market.feeLabel", { sats: formatAmount(item.priceSats, language) })
                        : s("market.freeLabel")}
                    </span>
                  </div>

                  <div className="space-y-1 min-w-0">
                    <h4 dir="auto" className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
                      {item.title}
                    </h4>
                    {item.summary && (
                      <p dir="auto" className="text-xs text-text-secondary [overflow-wrap:anywhere]">
                        {item.summary}
                      </p>
                    )}
                    {item.description && (
                      <p dir="auto" className="text-xs text-text-muted [overflow-wrap:anywhere]">
                        {item.description}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 min-w-0">
                    <div className="min-w-0 flex-1">
                      <span className="block text-[11px] text-text-muted [overflow-wrap:anywhere]">{s("market.authorKeyLabel")}</span>
                      <code dir="ltr" translate="no" className="block font-mono text-[11px] text-text-secondary [overflow-wrap:anywhere]">
                        {item.authorXonly}
                      </code>
                    </div>
                    {item.listingType === "arbitrator" && !isDemo ? (
                      <Button
                        variant="primary"
                        data-testid={`pls-select-arbitrator-${item.id}`}
                        onClick={() => onSelectArbitrator(item)}
                      >
                        {s("market.selectArbitrator")}
                      </Button>
                    ) : !isDemo ? (
                      <CopyButton
                        variant="secondary"
                        data-testid={`pls-copy-listing-${item.id}`}
                        onCopy={() => onCopyBlock(formatPlsMarketBlock(item))}
                      >
                        {s("market.copyMarketBlock")}
                      </CopyButton>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Import ```pls-market blocks */}
      <section aria-labelledby={`${idPrefix}-import`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-import`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("market.importHeading")}
        </h3>
        <div className="space-y-1.5 min-w-0">
          <label htmlFor={`${idPrefix}-import-box`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("market.importLabel")}
          </label>
          <textarea
            id={`${idPrefix}-import-box`}
            data-testid="pls-market-import-textarea"
            rows={4}
            dir="ltr"
            spellCheck={false}
            placeholder={s("market.importPlaceholder")}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            className={`${input} font-mono text-xs resize-y`}
          />
        </div>
        <Button data-testid="pls-market-import-submit" onClick={handleImport}>
          {s("market.importButton")}
        </Button>
        {importFeedback && (
          <div role={importFeedback.ok ? "status" : undefined} data-testid="pls-market-import-feedback" className="min-w-0">
            {importFeedback.ok ? (
              <Notice>
                <span className="[overflow-wrap:anywhere]">{importFeedback.message}</span>
              </Notice>
            ) : (
              <Notice
                tone="error"
                testId="pls-market-import-error"
                title={s("market.importErrorTitle")}
                next={s("market.importErrorNext")}
                details={importFeedback.details}
              />
            )}
          </div>
        )}
      </section>

      {/* Guided Publish / Close Arbitrator Listing Composer */}
      <section aria-labelledby={`${idPrefix}-pub`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-pub`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("market.publishHeading")}
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-pub-id`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("market.publishIdLabel")}
            </label>
            <input
              id={`${idPrefix}-pub-id`}
              data-testid="pls-pub-id"
              type="text"
              dir="ltr"
              spellCheck={false}
              value={pubId}
              onChange={(e) => setPubId(e.target.value)}
              className={`${input} font-mono text-xs`}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-pub-price`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("market.publishPriceLabel")}
            </label>
            <SatsInput id={`${idPrefix}-pub-price`} testId="pls-pub-price" field={priceField} />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1.5 min-w-0">
            <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("market.publishTypeLabel")}</span>
            <Segmented<PlsMarketListingType>
              label={s("market.publishTypeLabel")}
              value={pubType}
              onChange={setPubType}
              options={[
                { value: "arbitrator", label: s("market.type_arbitrator") },
                { value: "offer", label: s("market.type_offer") },
                { value: "request", label: s("market.type_request") },
              ]}
            />
          </div>
          <div className="space-y-1.5 min-w-0">
            <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("market.publishStatusLabel")}</span>
            <Segmented<PlsMarketStatus>
              label={s("market.publishStatusLabel")}
              value={pubStatus}
              onChange={setPubStatus}
              options={[
                { value: "active", label: s("market.status_active") },
                { value: "closed", label: s("market.status_closed") },
              ]}
            />
          </div>
        </div>

        <div className="space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-pub-title`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("market.publishTitleLabel")}
          </label>
          <input
            id={`${idPrefix}-pub-title`}
            data-testid="pls-pub-title"
            type="text"
            maxLength={ESCROW_LIMITS.maxMarketTitleChars}
            value={shownPubTitle}
            onChange={(e) => setPubTitle(e.target.value)}
            className={input}
          />
        </div>

        <div className="space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-pub-summary`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("market.publishSummaryLabel")}
          </label>
          <input
            id={`${idPrefix}-pub-summary`}
            data-testid="pls-pub-summary"
            type="text"
            maxLength={ESCROW_LIMITS.maxMarketSummaryChars}
            value={shownPubSummary}
            onChange={(e) => setPubSummary(e.target.value)}
            className={input}
          />
        </div>

        <div className="space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-pub-desc`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("market.publishDescLabel")}
          </label>
          <textarea
            id={`${idPrefix}-pub-desc`}
            data-testid="pls-pub-desc"
            rows={2}
            maxLength={ESCROW_LIMITS.maxMarketDescriptionChars}
            value={shownPubDesc}
            onChange={(e) => setPubDesc(e.target.value)}
            className={`${input} resize-y`}
          />
        </div>

        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <label htmlFor={`${idPrefix}-pub-sk`} className="text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("market.publishSecretLabel")}
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button data-testid="pls-pub-secret-toggle" onClick={() => setShowSecret((v) => !v)}>
                {showSecret ? s("market.hideSecret") : s("market.showSecret")}
              </Button>
              <Button data-testid="pls-pub-gen-key" onClick={handleGenerateKey}>
                {s("market.generateTestKey")}
              </Button>
            </div>
          </div>
          <input
            id={`${idPrefix}-pub-sk`}
            data-testid="pls-pub-secret"
            type={showSecret ? "text" : "password"}
            autoComplete="off"
            dir="ltr"
            spellCheck={false}
            value={pubSecretHex}
            onChange={(e) => {
              setPubSecretHex(e.target.value);
              setSignedBlock(null);
            }}
            className={`${input} font-mono text-xs`}
          />
        </div>

        {composerError && (
          <div data-testid="pls-pub-error" className="min-w-0">
            <Notice
              tone="error"
              testId="pls-pub-error-notice"
              title={s("market.composerErrorTitle")}
              next={s("market.composerErrorNext")}
              details={composerError}
            />
          </div>
        )}

        {signedBlock && (
          <div
            data-testid="pls-pub-save-key-box"
            className="rounded-lg border border-test-money/50 bg-test-money/10 p-3 space-y-2 min-w-0"
          >
            <Notice
              tone="warning"
              testId="pls-pub-save-key-warning"
              title={s("market.saveKeyTitle")}
              next={s("market.saveKeyNext")}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <code
                dir="ltr"
                translate="no"
                data-testid="pls-pub-signed-key"
                className="flex-1 min-w-0 font-mono text-xs text-text-primary [overflow-wrap:anywhere]"
              >
                {showSecret ? pubSecretHex : "•".repeat(32)}
              </code>
              <CopyButton
                data-testid="pls-pub-copy-secret"
                onCopy={async () => {
                  // A refused sensitive copy is not made unmarked: the key is shown, to select and copy by hand.
                  const copied = await onCopySecret(pubSecretHex);
                  if (!copied) setShowSecret(true);
                  return copied;
                }}
              >
                {s("market.copySecretKey")}
              </CopyButton>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button variant="primary" data-testid="pls-pub-sign" disabled={priceField.problem !== null} onClick={handleSignListing}>
            {s("market.signListingButton")}
          </Button>
          {signedBlock && (
            <>
              <CopyButton data-testid="pls-pub-copy" onCopy={() => onCopyBlock(signedBlock)}>
                {s("market.copyMarketBlock")}
              </CopyButton>
              {canSendToChat && (
                <Button
                  variant="primary"
                  data-testid="pls-pub-send-chat"
                  loading={sendingToChat}
                  onClick={() => onSendBlockToChat(signedBlock, pubSecretHex)}
                >
                  {s("market.sendMarketToChat")}
                </Button>
              )}
            </>
          )}
        </div>

        {signedBlock && (
          <pre
            dir="ltr"
            translate="no"
            data-testid="pls-pub-preview"
            className="rounded-lg border border-border bg-surface-alt p-3 font-mono text-[11px] text-text-secondary whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0"
          >
            {signedBlock}
          </pre>
        )}
      </section>
    </div>
  );
}
