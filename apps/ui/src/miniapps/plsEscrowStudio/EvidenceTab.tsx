import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import { flushSync } from "react-dom";
import { useI18n } from "../../contexts/I18nContext";
import { formatFileSize } from "../../lib/format";
import { isolate } from "../../lib/ownStatus";
import { Button, Notice, Segmented, input } from "../../components/wallet/ui";
import {
  ESCROW_LIMITS,
  MAX_EVIDENCE_FILE_BYTES,
  buildStudioDisputePreview,
  buildStudioEvidenceFromBytes,
  hashFileChunkedEvidence,
  sha256HexUtf8,
  studioUtf8Encode,
  type EscrowEvidenceWire,
} from "./codec";
import type { BuilderOutcome } from "./BuilderTab";
import type { StudioTranslate } from "./i18n";
import { CopyButton } from "./CopyButton";
import { SatsInput } from "./SatsInput";
import { useAmountText } from "../../hooks/useAmountText";
import type { Language } from "../../lib/settings";

export function EvidenceTab({
  outcome,
  onCopyText,
  s,
  language,
}: {
  outcome: BuilderOutcome;
  onCopyText: (text: string) => Promise<boolean>;
  s: StudioTranslate;
  language: Language;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  // Each row keeps the key it was added with: a Remove above it does not remount it (two equal statements share a fileId).
  const [rows, setRows] = useState<{ key: number; item: EscrowEvidenceWire }[]>([]);
  const nextRowKey = useRef(0);
  const items = useMemo(() => rows.map((row) => row.item), [rows]);
  const appendItems = (added: EscrowEvidenceWire[]) =>
    setRows((prev) =>
      [...prev, ...added.map((item) => ({ key: nextRowKey.current++, item }))].slice(0, ESCROW_LIMITS.maxEvidence),
    );
  const hashSectionRef = useRef<HTMLElement>(null);
  // A pick still hashing when the Studio closes (up to 8 files of 100 MiB) reads no further slice.
  const mounted = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => controller.abort();
  }, []);
  // Remove keeps the focus in the list: on the next item's Remove, else the previous one's, else on the file picker.
  const removeItem = (idx: number) => {
    const left = rows.length - 1;
    flushSync(() => setRows((prev) => prev.filter((_, i) => i !== idx)));
    hashSectionRef.current
      ?.querySelector<HTMLElement>(
        left > 0
          ? `[data-testid="pls-evidence-remove-${Math.min(idx, left - 1)}"]`
          : '[data-testid="pls-evidence-file-input"]',
      )
      ?.focus();
  };
  const [fileError, setFileError] = useState<string | null>(null);
  const [droppedNotice, setDroppedNotice] = useState<string | null>(null);
  const [statementText, setStatementText] = useState("");
  const [statementName, setStatementName] = useState("delivery-statement.txt");
  const [expectedHash, setExpectedHash] = useState("");

  const [openedBy, setOpenedBy] = useState<"buyer" | "seller">("buyer");
  const [reason, setReason] = useState<string | null>(null);
  const shownReason = reason ?? s("evidence.defaultDisputeReason");
  // Amounts ("2000"), shown and read the app language's way: "2.000" is never a split of 2 sats.
  const [buyerSplitInput, setBuyerSplitInput] = useState("");
  const [sellerSplitInput, setSellerSplitInput] = useState("");
  const buyerSplitField = useAmountText(buyerSplitInput, setBuyerSplitInput, language, 0, t);
  const sellerSplitField = useAmountText(sellerSplitInput, setSellerSplitInput, language, 0, t);
  const unclearSplit = buyerSplitField.problem !== null || sellerSplitField.problem !== null;

  const handleFilesSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const remainingSlots = Math.max(0, ESCROW_LIMITS.maxEvidence - items.length);
    const toProcess = files.slice(0, remainingSlots);
    const droppedCount = files.length - toProcess.length;

    for (const f of toProcess) {
      if (f.size <= 0 || f.size > MAX_EVIDENCE_FILE_BYTES) {
        setFileError(s("evidence.fileSizeError", { name: isolate(f.name || s("evidence.unnamedFile")) }));
        setDroppedNotice(null);
        e.target.value = "";
        return;
      }
    }
    if (remainingSlots === 0 && files.length > 0) {
      for (const f of files) {
        if (f.size <= 0 || f.size > MAX_EVIDENCE_FILE_BYTES) {
          setFileError(s("evidence.fileSizeError", { name: isolate(f.name || s("evidence.unnamedFile")) }));
          e.target.value = "";
          return;
        }
      }
    }

    setFileError(null);
    setDroppedNotice(
      droppedCount > 0
        ? s("evidence.filesDroppedNotice", { count: droppedCount, max: ESCROW_LIMITS.maxEvidence })
        : null,
    );

    // A file the browser can no longer read (moved or deleted since the pick, a cloud placeholder) is named, and the
    // pick's other files are kept.
    const built: EscrowEvidenceWire[] = [];
    let unreadable: File | null = null;
    const signal = mounted.current?.signal;
    for (const f of toProcess) {
      try {
        built.push(await hashFileChunkedEvidence(f, items.length + built.length, signal));
      } catch {
        if (signal?.aborted) return;
        unreadable ??= f;
      }
    }
    if (unreadable) {
      setFileError(s("evidence.fileReadError", { name: isolate(unreadable.name || s("evidence.unnamedFile")) }));
    }
    if (built.length > 0) {
      appendItems(built);
    }
    e.target.value = "";
  };

  const handleAddStatement = () => {
    const trimmed = statementText.trim();
    if (!trimmed) return;
    const bytes = studioUtf8Encode(trimmed);
    const entry = buildStudioEvidenceFromBytes(statementName.trim() || "statement.txt", bytes, items.length);
    appendItems([entry]);
    setStatementText("");
  };

  const normalizedExpected = expectedHash.trim().toLowerCase();
  const hasValidExpected = /^[0-9a-f]{64}$/.test(normalizedExpected);
  const expectedMatched = hasValidExpected && items.some((it) => it.sha256 === normalizedExpected);

  const evidenceBundleDigest = useMemo(() => {
    if (items.length === 0) return null;
    return sha256HexUtf8(items.map((it) => `${it.name}:${it.size}:${it.sha256}`).join("\n"));
  }, [items]);

  const disputePreview = useMemo(() => {
    const buyerSplit = buyerSplitInput.trim() ? Number(buyerSplitInput.trim()) : undefined;
    const sellerSplit = sellerSplitInput.trim() ? Number(sellerSplitInput.trim()) : undefined;
    return buildStudioDisputePreview({
      contractId: outcome.ok ? (outcome.envelope.propose?.id ?? `esc_${outcome.envelope.unsignedContractDigest.slice(0, 16)}`) : "esc_studio00000001",
      openedBy,
      reason: shownReason,
      evidence: items,
      ...(buyerSplit !== undefined && Number.isSafeInteger(buyerSplit) && buyerSplit > 0 ? { buyerSplitSats: buyerSplit } : {}),
      ...(sellerSplit !== undefined && Number.isSafeInteger(sellerSplit) && sellerSplit > 0 ? { sellerSplitSats: sellerSplit } : {}),
    });
  }, [outcome, openedBy, shownReason, items, buyerSplitInput, sellerSplitInput]);

  return (
    <div data-testid="pls-studio-panel-evidence" className="space-y-4 min-w-0">
      {/* Local SHA-256 Hasher & Expected Digest Verifier */}
      <section
        ref={hashSectionRef}
        aria-labelledby={`${idPrefix}-hash`}
        className="rounded-xl border border-border bg-surface p-4 space-y-3.5 min-w-0"
      >
        <div className="space-y-1 min-w-0">
          <h3 id={`${idPrefix}-hash`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
            {s("evidence.heading")}
          </h3>
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("evidence.help")}</p>
        </div>

        <div className="space-y-1.5 min-w-0">
          <label htmlFor={`${idPrefix}-file`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("evidence.filePickerLabel")}
          </label>
          <input
            id={`${idPrefix}-file`}
            data-testid="pls-evidence-file-input"
            type="file"
            multiple
            onChange={(e) => void handleFilesSelected(e)}
            className="block w-full min-w-0 max-md:min-h-[44px] text-xs text-text-secondary file:me-3 file:min-h-9 max-md:file:min-h-[44px] file:rounded-lg file:border file:border-border file:bg-surface-alt file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-text-primary hover:file:bg-surface-hover file:cursor-pointer"
          />
          {fileError && (
            <Notice tone="error" testId="pls-evidence-file-error">
              <span className="[overflow-wrap:anywhere]">{fileError}</span>
            </Notice>
          )}
          {droppedNotice && (
            <Notice tone="warning" testId="pls-evidence-dropped-notice">
              <span className="[overflow-wrap:anywhere]">{droppedNotice}</span>
            </Notice>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-stmt-name`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("evidence.statementNameLabel")}
            </label>
            <input
              id={`${idPrefix}-stmt-name`}
              data-testid="pls-evidence-stmt-name"
              type="text"
              dir="ltr"
              value={statementName}
              onChange={(e) => setStatementName(e.target.value)}
              className={input}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-expected`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("evidence.expectedHashLabel")}
            </label>
            <input
              id={`${idPrefix}-expected`}
              data-testid="pls-evidence-expected-hash"
              type="text"
              dir="ltr"
              spellCheck={false}
              placeholder={s("evidence.expectedHashPlaceholder")}
              value={expectedHash}
              onChange={(e) => setExpectedHash(e.target.value)}
              className={`${input} font-mono text-xs`}
            />
          </div>
        </div>

        <div className="space-y-1.5 min-w-0">
          <label htmlFor={`${idPrefix}-stmt`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("evidence.statementLabel")}
          </label>
          <textarea
            id={`${idPrefix}-stmt`}
            data-testid="pls-evidence-stmt-text"
            rows={3}
            placeholder={s("evidence.statementPlaceholder")}
            value={statementText}
            onChange={(e) => setStatementText(e.target.value)}
            className={`${input} resize-y`}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button
            variant="primary"
            data-testid="pls-evidence-add-stmt"
            disabled={!statementText.trim() || items.length >= ESCROW_LIMITS.maxEvidence}
            onClick={handleAddStatement}
          >
            {s("evidence.addStatementButton")}
          </Button>
          {hasValidExpected && items.length > 0 && (
            <span
              role="status"
              data-testid="pls-evidence-hash-check"
              data-matched={expectedMatched ? "true" : "false"}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold [overflow-wrap:anywhere] ${
                expectedMatched ? "bg-success/15 text-text-primary" : "bg-danger/15 text-danger-ink"
              }`}
            >
              {expectedMatched ? s("evidence.hashMatch") : s("evidence.hashMismatch")}
            </span>
          )}
        </div>

        {/* Hashed items list */}
        <div className="space-y-2 pt-1 min-w-0">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-text-secondary [overflow-wrap:anywhere]">
            {s("evidence.itemsHeading", { count: items.length, max: ESCROW_LIMITS.maxEvidence })}
          </h4>
          {items.length === 0 ? (
            <p data-testid="pls-evidence-empty" className="text-xs text-text-muted [overflow-wrap:anywhere]">
              {s("evidence.noItems")}
            </p>
          ) : (
            <ul data-testid="pls-evidence-list" className="space-y-2 min-w-0">
              {rows.map(({ key, item: it }, idx) => (
                <li
                  key={key}
                  data-testid="pls-evidence-item"
                  className="rounded-lg border border-border bg-surface-alt p-3 space-y-1.5 min-w-0"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                    <span dir="auto" className="text-sm font-medium text-text-primary [overflow-wrap:anywhere]">
                      {it.name} ({formatFileSize(it.size, t)})
                    </span>
                    <Button
                      data-testid={`pls-evidence-remove-${idx}`}
                      aria-label={s("evidence.removeItemNamed", { name: isolate(it.name) })}
                      onClick={() => removeItem(idx)}
                    >
                      {s("evidence.removeItem")}
                    </Button>
                  </div>
                  <code
                    dir="ltr"
                    translate="no"
                    data-testid={`pls-evidence-sha256-${idx}`}
                    className="block font-mono text-xs text-accent [overflow-wrap:anywhere]"
                  >
                    {it.sha256}
                  </code>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* 2-of-3 Dispute Frame Builder */}
      <section aria-labelledby={`${idPrefix}-dispute`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-dispute`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("evidence.disputeHeading")}
        </h3>

        <div className="space-y-1.5 min-w-0">
          <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.openedByLabel")}</span>
          <Segmented<"buyer" | "seller">
            label={s("evidence.openedByLabel")}
            value={openedBy}
            onChange={setOpenedBy}
            options={[
              { value: "buyer", label: s("evidence.role_buyer") },
              { value: "seller", label: s("evidence.role_seller") },
            ]}
          />
        </div>

        <div className="space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-reason`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("evidence.reasonLabel")}
          </label>
          <input
            id={`${idPrefix}-reason`}
            data-testid="pls-dispute-reason"
            type="text"
            maxLength={ESCROW_LIMITS.maxReasonChars}
            value={shownReason}
            onChange={(e) => setReason(e.target.value)}
            className={input}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-bsplit`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("evidence.buyerSplitLabel")}
            </label>
            <SatsInput id={`${idPrefix}-bsplit`} testId="pls-dispute-buyer-split" field={buyerSplitField} />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-ssplit`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("evidence.sellerSplitLabel")}
            </label>
            <SatsInput id={`${idPrefix}-ssplit`} testId="pls-dispute-seller-split" field={sellerSplitField} />
          </div>
        </div>

        {/* A split that reads as nothing clear offers no frame: its own hint, under it, says why. */}
        {unclearSplit ? null : disputePreview.ok ? (
          <div className="space-y-2 min-w-0">
            <CopyButton data-testid="pls-copy-dispute-frame" onCopy={() => onCopyText(disputePreview.encoded)}>
              {s("evidence.copyDisputeFrame")}
            </CopyButton>
          </div>
        ) : (
          <Notice
            tone="error"
            testId="pls-dispute-error-notice"
            title={s("evidence.disputeErrorTitle")}
            next={s("evidence.disputeErrorNext")}
            details={`${disputePreview.code}: ${disputePreview.reason}`}
          />
        )}
      </section>

      {/* Cryptographic Contract Hash Timeline */}
      <section aria-labelledby={`${idPrefix}-timeline`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-timeline`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("evidence.timelineHeading")}
        </h3>
        <ol data-testid="pls-hash-timeline" className="space-y-2.5 border-s-2 border-accent/50 ps-3 min-w-0">
          <li className="min-w-0">
            <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.stepTerms")}</span>
            <code dir="ltr" translate="no" className="block font-mono text-xs text-text-primary [overflow-wrap:anywhere]">
              {outcome.termsHash}
            </code>
          </li>
          {outcome.ok && (
            <>
              <li className="min-w-0">
                <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.stepMerkle")}</span>
                <code dir="ltr" translate="no" className="block font-mono text-xs text-text-primary [overflow-wrap:anywhere]">
                  {outcome.derived.merkleRootHex}
                </code>
              </li>
              <li className="min-w-0">
                <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.stepDigest")}</span>
                <code dir="ltr" translate="no" className="block font-mono text-xs text-text-primary [overflow-wrap:anywhere]">
                  {outcome.envelope.unsignedContractDigest}
                </code>
              </li>
              <li className="min-w-0">
                <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.stepLockbox")}</span>
                <code dir="ltr" translate="no" className="block font-mono text-xs text-accent font-semibold [overflow-wrap:anywhere]">
                  {outcome.derived.address}
                </code>
              </li>
            </>
          )}
          {evidenceBundleDigest && (
            <li className="min-w-0">
              <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("evidence.stepEvidence")}</span>
              <code dir="ltr" translate="no" data-testid="pls-timeline-evidence-digest" className="block font-mono text-xs text-text-primary [overflow-wrap:anywhere]">
                {evidenceBundleDigest}
              </code>
            </li>
          )}
        </ol>
      </section>
    </div>
  );
}
