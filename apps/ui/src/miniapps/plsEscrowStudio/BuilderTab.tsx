import { useId } from "react";
import { formatAmount } from "../../lib/amount";
import { useFittedNameField } from "../../hooks/useGroupNameField";
import { Button, Notice, Segmented, Switch, chosenInForcedColors, input } from "../../components/wallet/ui";
import {
  ESCROW_LIMITS,
  STUDIO_NETWORKS,
  STUDIO_TEMPLATES,
  fitsContractTitle,
  type EscrowCollateralType,
  type EscrowErrorCode,
  type PlsEscrowBlockEnvelope,
  type PlsEscrowTaprootTree,
  type PlsUnsignedContract,
  type StudioNetwork,
  type StudioTemplateId,
} from "./codec";
import type { StudioTranslate } from "./i18n";
import { CopyButton } from "./CopyButton";
import type { Language } from "../../lib/settings";

export interface BuilderDraftState {
  templateId: StudioTemplateId;
  network: StudioNetwork;
  collateralType: EscrowCollateralType;
  title: string;
  amountSatsInput: string;
  sellerBondSatsInput: string;
  minConfirmationsInput: string;
  timelockBlocksInput: string;
  termsText: string;
  customTermsHashMode: boolean;
  customTermsHash: string;
  buyerXonly: string;
  buyerPayoutAddress: string;
  sellerXonly: string;
  sellerPayoutAddress: string;
  arbitratorXonly: string;
  arbitratorPayoutAddress: string;
  arbitratorFeeInput: string;
}

export interface DerivedContractOutcome {
  ok: true;
  block: string;
  contractJson: string;
  envelope: PlsEscrowBlockEnvelope;
  derived: PlsEscrowTaprootTree;
  contract: PlsUnsignedContract;
  termsHash: string;
}

export interface DerivedContractFailure {
  ok: false;
  code: EscrowErrorCode;
  reason: string;
  mainnetField?: string;
  missingRoleKeys?: boolean;
  termsHash: string;
}

export type BuilderOutcome = DerivedContractOutcome | DerivedContractFailure;

export function BuilderTab({
  draft,
  onPatch,
  onSelectTemplate,
  onLoadGolden,
  onFillDemoKeys,
  outcome,
  usesSampleKey,
  canSendToChat,
  sendingToChat,
  onCopyBlock,
  onCopyContractJson,
  onSendBlockToChat,
  onOpenInspector,
  s,
  language,
}: {
  draft: BuilderDraftState;
  onPatch: (patch: Partial<BuilderDraftState>) => void;
  onSelectTemplate: (id: StudioTemplateId) => void;
  onLoadGolden: () => void;
  onFillDemoKeys: () => void;
  outcome: BuilderOutcome;
  usesSampleKey: boolean;
  canSendToChat: boolean;
  sendingToChat: boolean;
  onCopyBlock: (text: string) => Promise<boolean>;
  onCopyContractJson: (text: string) => Promise<boolean>;
  onSendBlockToChat: (text: string) => void;
  onOpenInspector: () => void;
  s: StudioTranslate;
  language: Language;
}) {
  const idPrefix = useId();
  // Kept to the 120 characters the card's title holds, cut between whole characters: maxLength counted UTF-16 units.
  const titleField = useFittedNameField(draft.title, (title) => onPatch({ title }), fitsContractTitle);

  return (
    <div data-testid="pls-studio-panel-builder" className="space-y-4 min-w-0">
      {/* Quick-start presets */}
      <section aria-labelledby={`${idPrefix}-templates`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <h3 id={`${idPrefix}-templates`} className="text-sm font-semibold text-text-primary min-w-0 [overflow-wrap:anywhere]">
            {s("builder.templatesHeading")}
          </h3>
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Button data-testid="pls-load-golden" onClick={onLoadGolden}>
              {s("builder.loadGolden")}
            </Button>
            <Button data-testid="pls-fill-demo-keys" onClick={onFillDemoKeys}>
              {s("builder.fillDemoKeys")}
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
          {STUDIO_TEMPLATES.map((tpl) => {
            const active = draft.templateId === tpl.id;
            const titleKey = `builder.template_${tpl.id}` as const;
            const hintKey = `builder.template_${tpl.id}_hint` as const;
            return (
              <button
                key={tpl.id}
                type="button"
                data-testid={`pls-template-${tpl.id}`}
                aria-pressed={active}
                onClick={() => onSelectTemplate(tpl.id)}
                className={`min-w-0 min-h-11 rounded-lg border px-3 py-2.5 text-start transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  active
                    ? `border-accent bg-accent/15 text-text-primary ${chosenInForcedColors}`
                    : "border-border bg-surface-alt text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                }`}
              >
                <span className="block text-sm font-medium text-text-primary [overflow-wrap:anywhere]">{s(titleKey)}</span>
                <span className="block text-xs text-text-muted mt-0.5 [overflow-wrap:anywhere]">{s(hintKey)}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Network, collateral profile, amounts, and terms */}
      <section aria-labelledby={`${idPrefix}-terms`} className="rounded-xl border border-border bg-surface p-4 space-y-3.5 min-w-0">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1.5 min-w-0">
            <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("builder.networkLabel")}</span>
            <Segmented<StudioNetwork>
              label={s("builder.networkLabel")}
              value={draft.network}
              onChange={(network) => onPatch({ network })}
              options={STUDIO_NETWORKS.map((net) => ({
                value: net,
                label: s(`builder.network_${net}`),
              }))}
            />
          </div>
          <div className="space-y-1.5 min-w-0">
            <span className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">{s("builder.collateralLabel")}</span>
            <Segmented<EscrowCollateralType>
              label={s("builder.collateralLabel")}
              value={draft.collateralType}
              onChange={(collateralType) =>
                onPatch({
                  collateralType,
                  ...(collateralType === "taproot-v0"
                    ? { timelockBlocksInput: "0" }
                    : { sellerBondSatsInput: "0", timelockBlocksInput: draft.timelockBlocksInput === "0" ? "144" : draft.timelockBlocksInput }),
                })
              }
              options={[
                { value: "taproot-v0", label: s("builder.collateral_v0") },
                { value: "taproot-csv-v1", label: s("builder.collateral_csv") },
              ]}
            />
          </div>
        </div>

        <div className="space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-title`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("builder.contractTitleLabel")}
          </label>
          <input
            id={`${idPrefix}-title`}
            data-testid="pls-input-title"
            type="text"
            ref={titleField.ref}
            value={draft.title}
            onChange={titleField.onChange}
            onCompositionStart={titleField.onCompositionStart}
            onCompositionEnd={titleField.onCompositionEnd}
            placeholder={s("builder.contractTitlePlaceholder")}
            className={input}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-amount`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.amountSatsLabel")}
            </label>
            <input
              id={`${idPrefix}-amount`}
              data-testid="pls-input-amount"
              type="number"
              inputMode="numeric"
              dir="ltr"
              min={ESCROW_LIMITS.dustSats}
              step={100}
              value={draft.amountSatsInput}
              onChange={(e) => onPatch({ amountSatsInput: e.target.value })}
              className={input}
            />
          </div>

          {draft.collateralType === "taproot-v0" ? (
            <div className="space-y-1 min-w-0">
              <label htmlFor={`${idPrefix}-bond`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
                {s("builder.sellerBondSatsLabel")}
              </label>
              <input
                id={`${idPrefix}-bond`}
                data-testid="pls-input-bond"
                type="number"
                inputMode="numeric"
                dir="ltr"
                min={0}
                step={100}
                value={draft.sellerBondSatsInput}
                onChange={(e) => onPatch({ sellerBondSatsInput: e.target.value })}
                className={input}
              />
            </div>
          ) : (
            <div className="space-y-1 min-w-0">
              <label htmlFor={`${idPrefix}-timelock`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
                {s("builder.timelockBlocksLabel", { max: formatAmount(ESCROW_LIMITS.maxTimelockBlocks, language) })}
              </label>
              <input
                id={`${idPrefix}-timelock`}
                data-testid="pls-input-timelock"
                type="number"
                inputMode="numeric"
                dir="ltr"
                min={1}
                max={ESCROW_LIMITS.maxTimelockBlocks}
                value={draft.timelockBlocksInput}
                onChange={(e) => onPatch({ timelockBlocksInput: e.target.value })}
                className={input}
              />
            </div>
          )}

          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-confs`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.minConfirmationsLabel")}
            </label>
            <input
              id={`${idPrefix}-confs`}
              data-testid="pls-input-confs"
              type="number"
              inputMode="numeric"
              dir="ltr"
              min={ESCROW_LIMITS.minMinConfirmations}
              max={ESCROW_LIMITS.maxMinConfirmations}
              value={draft.minConfirmationsInput}
              onChange={(e) => onPatch({ minConfirmationsInput: e.target.value })}
              className={input}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 pt-1 min-w-0">
          <span id={`${idPrefix}-terms`} className="text-xs font-medium text-text-secondary min-w-0 [overflow-wrap:anywhere]">
            {s("builder.termsHashModeLabel")}
          </span>
          <Switch
            testId="pls-custom-terms-switch"
            checked={draft.customTermsHashMode}
            onChange={(customTermsHashMode) =>
              onPatch({
                customTermsHashMode,
                ...(customTermsHashMode && !draft.customTermsHash ? { customTermsHash: outcome.termsHash } : {}),
              })
            }
            label={s("builder.termsHashModeLabel")}
          />
        </div>

        {draft.customTermsHashMode ? (
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-terms-hash`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.termsHashLabel")}
            </label>
            <input
              id={`${idPrefix}-terms-hash`}
              data-testid="pls-input-terms-hash"
              type="text"
              dir="ltr"
              spellCheck={false}
              value={draft.customTermsHash}
              onChange={(e) => onPatch({ customTermsHash: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>
        ) : (
          <div className="space-y-1.5 min-w-0">
            <label htmlFor={`${idPrefix}-terms-doc`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.termsLabel")}
            </label>
            <textarea
              id={`${idPrefix}-terms-doc`}
              data-testid="pls-input-terms-text"
              rows={3}
              value={draft.termsText}
              onChange={(e) => onPatch({ termsText: e.target.value })}
              className={`${input} resize-y`}
            />
            <div className="text-xs text-text-muted min-w-0">
              <span className="font-medium">{s("builder.termsHashLabel")}: </span>
              <code dir="ltr" translate="no" data-testid="pls-computed-terms-hash" className="font-mono [overflow-wrap:anywhere]">
                {outcome.termsHash}
              </code>
            </div>
          </div>
        )}
      </section>

      {/* 2-of-3 Parties */}
      <section aria-labelledby={`${idPrefix}-parties`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-parties`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("builder.partiesHeading")}
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-buyer-key`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.buyerKeyLabel")}
            </label>
            <input
              id={`${idPrefix}-buyer-key`}
              data-testid="pls-input-buyer-key"
              type="text"
              dir="ltr"
              spellCheck={false}
              value={draft.buyerXonly}
              onChange={(e) => onPatch({ buyerXonly: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-buyer-addr`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.buyerAddressLabel")}
            </label>
            <input
              id={`${idPrefix}-buyer-addr`}
              data-testid="pls-input-buyer-address"
              type="text"
              dir="ltr"
              spellCheck={false}
              placeholder={s("builder.addressPlaceholder")}
              value={draft.buyerPayoutAddress}
              onChange={(e) => onPatch({ buyerPayoutAddress: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>

          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-seller-key`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.sellerKeyLabel")}
            </label>
            <input
              id={`${idPrefix}-seller-key`}
              data-testid="pls-input-seller-key"
              type="text"
              dir="ltr"
              spellCheck={false}
              value={draft.sellerXonly}
              onChange={(e) => onPatch({ sellerXonly: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-seller-addr`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.sellerAddressLabel")}
            </label>
            <input
              id={`${idPrefix}-seller-addr`}
              data-testid="pls-input-seller-address"
              type="text"
              dir="ltr"
              spellCheck={false}
              placeholder={s("builder.addressPlaceholder")}
              value={draft.sellerPayoutAddress}
              onChange={(e) => onPatch({ sellerPayoutAddress: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>

          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-arb-key`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.arbitratorKeyLabel")}
            </label>
            <input
              id={`${idPrefix}-arb-key`}
              data-testid="pls-input-arbitrator-key"
              type="text"
              dir="ltr"
              spellCheck={false}
              value={draft.arbitratorXonly}
              onChange={(e) => onPatch({ arbitratorXonly: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>
          <div className="space-y-1 min-w-0">
            <label htmlFor={`${idPrefix}-arb-addr`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
              {s("builder.arbitratorAddressLabel")}
            </label>
            <input
              id={`${idPrefix}-arb-addr`}
              data-testid="pls-input-arbitrator-address"
              type="text"
              dir="ltr"
              spellCheck={false}
              placeholder={s("builder.addressPlaceholder")}
              value={draft.arbitratorPayoutAddress}
              onChange={(e) => onPatch({ arbitratorPayoutAddress: e.target.value })}
              className={`${input} font-mono text-xs`}
            />
          </div>
        </div>

        <div className="max-w-xs space-y-1 min-w-0">
          <label htmlFor={`${idPrefix}-arb-fee`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("builder.arbitratorFeeLabel")}
          </label>
          <input
            id={`${idPrefix}-arb-fee`}
            data-testid="pls-input-arbitrator-fee"
            type="number"
            inputMode="numeric"
            dir="ltr"
            min={0}
            step={100}
            value={draft.arbitratorFeeInput}
            onChange={(e) => onPatch({ arbitratorFeeInput: e.target.value })}
            className={input}
          />
        </div>
      </section>

      {/* Sample-key warning whenever any role uses a golden-vector or seeded demo key */}
      {usesSampleKey && (
        <Notice tone="warning" testId="pls-sample-key-warning">
          <span className="[overflow-wrap:anywhere]">{s("builder.sampleKeyWarning")}</span>
        </Notice>
      )}

      {/* Validation status OR Derived Lockbox output */}
      {!outcome.ok ? (
        outcome.missingRoleKeys ? (
          <Notice testId="pls-enter-keys-prompt">
            <span className="[overflow-wrap:anywhere]">{s("builder.enterKeysPrompt")}</span>
          </Notice>
        ) : (
          <div data-testid="pls-builder-error" data-error-code={outcome.code} className="min-w-0">
            {outcome.code === "mainnet_disabled" && outcome.mainnetField ? (
              <Notice
                tone="error"
                testId="pls-builder-error-notice"
                title={s("builder.mainnetBlockedAlert", { field: outcome.mainnetField })}
                next={s("builder.mainnetBlockedNext")}
                details={`${outcome.code}: ${outcome.reason}`}
              />
            ) : (
              <Notice
                tone="error"
                testId="pls-builder-error-notice"
                title={s("builder.validationErrorTitle")}
                next={s("builder.validationErrorNext")}
                details={`${outcome.code}: ${outcome.reason}`}
              />
            )}
          </div>
        )
      ) : (
        <section
          aria-labelledby={`${idPrefix}-derived`}
          data-testid="pls-builder-derived"
          className="rounded-xl border border-accent/50 bg-surface p-4 space-y-3 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <h3 id={`${idPrefix}-derived`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
              {s("builder.readyHeading")}
            </h3>
            <span className="text-xs font-medium text-test-money-ink [overflow-wrap:anywhere]">
              {s("builder.totalCollateralLabel", {
                sats: formatAmount(outcome.derived.totalCollateralSats, language),
              })}
            </span>
          </div>

          <div className="rounded-lg bg-surface-alt border border-border p-3 space-y-2 min-w-0">
            <div className="min-w-0">
              <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("builder.lockboxAddressLabel")}</span>
              <code
                dir="ltr"
                translate="no"
                data-testid="pls-derived-address"
                className="block font-mono text-xs sm:text-sm font-semibold text-accent mt-0.5 [overflow-wrap:anywhere]"
              >
                {outcome.derived.address}
              </code>
            </div>
            <div className="min-w-0">
              <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("builder.contractDigestLabel")}</span>
              <code
                dir="ltr"
                translate="no"
                data-testid="pls-derived-digest"
                className="block font-mono text-xs text-text-primary mt-0.5 [overflow-wrap:anywhere]"
              >
                {outcome.envelope.unsignedContractDigest}
              </code>
            </div>
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <CopyButton
          variant="primary"
          data-testid="pls-copy-escrow-block"
          disabled={!outcome.ok || usesSampleKey}
          onCopy={() => (outcome.ok && !usesSampleKey ? onCopyBlock(outcome.block) : Promise.resolve(false))}
        >
          {s("builder.copyEscrowBlock")}
        </CopyButton>
        {canSendToChat && (
          <Button
            variant="primary"
            data-testid="pls-send-escrow-chat"
            disabled={!outcome.ok || usesSampleKey || sendingToChat}
            loading={sendingToChat}
            onClick={() => {
              if (outcome.ok && !usesSampleKey) onSendBlockToChat(outcome.block);
            }}
          >
            {s("builder.sendEscrowToChat")}
          </Button>
        )}
        <CopyButton
          data-testid="pls-copy-contract-json"
          disabled={!outcome.ok || usesSampleKey}
          onCopy={() => (outcome.ok && !usesSampleKey ? onCopyContractJson(outcome.contractJson) : Promise.resolve(false))}
        >
          {s("builder.copyContractJson")}
        </CopyButton>
        <Button data-testid="pls-jump-inspector" onClick={onOpenInspector}>
          {s("builder.openInInspector")}
        </Button>
      </div>
    </div>
  );
}
