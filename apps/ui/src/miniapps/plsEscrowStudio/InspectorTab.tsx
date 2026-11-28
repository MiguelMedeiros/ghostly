import { useId, useMemo, useState } from "react";
import { Button, Notice, input } from "../../components/wallet/ui";
import { formatAmount } from "../../lib/amount";
import { isolate } from "../../lib/ownStatus";
import {
  PLS_INTERNAL_PUBKEY_XONLY,
  parsePlsEscrowBlock,
  tryNormalizeStudioXonly,
  type ParsePlsEscrowBlockResult,
  type PlsTapLeafKind,
} from "./codec";
import type { BuilderDraftState, BuilderOutcome } from "./BuilderTab";
import type { StudioTranslate } from "./i18n";

function networkLabel(network: string, s: StudioTranslate): string {
  if (network === "signet" || network === "mutinynet" || network === "testnet4") {
    return isolate(s(`builder.network_${network}`));
  }
  if (network === "testnet") return isolate("Testnet");
  if (network === "regtest") return isolate("Regtest");
  return isolate(network);
}

function leafTitle(kind: PlsTapLeafKind, timelockBlocks: number, s: StudioTranslate): string {
  if (kind === "cooperative") return s("inspector.leaf_cooperative");
  if (kind === "buyer_dispute") return s("inspector.leaf_buyer_dispute");
  if (kind === "seller_dispute") return s("inspector.leaf_seller_dispute");
  // Said for its count ("after 1 block", Arabic's dual for 2), the number written as the language writes it ("52.560").
  return s("inspector.leaf_csv_recovery", { count: timelockBlocks, blocks: formatAmount(timelockBlocks, s.language) });
}

export function InspectorTab({
  outcome,
  draft,
  s,
}: {
  outcome: BuilderOutcome;
  draft: Pick<BuilderDraftState, "buyerXonly" | "sellerXonly" | "arbitratorXonly">;
  s: StudioTranslate;
}) {
  const idPrefix = useId();
  const [pasteText, setPasteText] = useState("");
  const [verifyResult, setVerifyResult] = useState<ParsePlsEscrowBlockResult | null>(null);

  const draftKeySet = useMemo(() => {
    const out = new Set<string>();
    for (const raw of [draft.buyerXonly, draft.sellerXonly, draft.arbitratorXonly]) {
      const norm = tryNormalizeStudioXonly(raw);
      if (norm) out.add(norm);
    }
    return out;
  }, [draft.buyerXonly, draft.sellerXonly, draft.arbitratorXonly]);

  const tree = outcome.ok ? outcome.derived : null;

  const handleLoadCurrent = () => {
    if (!outcome.ok) return;
    setPasteText(outcome.block);
    setVerifyResult(parsePlsEscrowBlock(outcome.block));
  };

  const handleVerify = () => {
    setVerifyResult(parsePlsEscrowBlock(pasteText));
  };

  return (
    <div data-testid="pls-studio-panel-inspector" className="space-y-4 min-w-0">
      {/* Live Taproot Script-Tree & Address Inspector */}
      <section aria-labelledby={`${idPrefix}-tree`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <h3 id={`${idPrefix}-tree`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
          {s("inspector.treeHeading")}
        </h3>

        <div className="rounded-lg bg-surface-alt border border-border p-3 space-y-2.5 min-w-0">
          <div className="min-w-0">
            <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.numsKeyLabel")}</span>
            <code dir="ltr" translate="no" data-testid="pls-inspector-nums" className="block font-mono text-xs text-text-primary mt-0.5 [overflow-wrap:anywhere]">
              {PLS_INTERNAL_PUBKEY_XONLY}
            </code>
          </div>

          {outcome.ok ? (
            <>
              <div className="min-w-0">
                <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.merkleRootLabel")}</span>
                <code dir="ltr" translate="no" data-testid="pls-inspector-merkle-root" className="block font-mono text-xs text-text-primary mt-0.5 [overflow-wrap:anywhere]">
                  {outcome.derived.merkleRootHex}
                </code>
              </div>
              <div className="min-w-0">
                <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">
                  {s("inspector.tweakedKeyLabel", { parity: outcome.derived.outputParity })}
                </span>
                <code dir="ltr" translate="no" data-testid="pls-inspector-output-key" className="block font-mono text-xs text-text-primary mt-0.5 [overflow-wrap:anywhere]">
                  {outcome.derived.outputPubkeyHex}
                </code>
              </div>
              <div className="min-w-0">
                <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.scriptPubKeyLabel")}</span>
                <code dir="ltr" translate="no" data-testid="pls-inspector-spk" className="block font-mono text-xs text-text-primary mt-0.5 [overflow-wrap:anywhere]">
                  {outcome.derived.scriptPubKeyHex}
                </code>
              </div>
              <div className="min-w-0">
                <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">
                  {s("inspector.derivedAddressLabel", { network: networkLabel(outcome.derived.network, s) })}
                </span>
                <code dir="ltr" translate="no" data-testid="pls-inspector-address" className="block font-mono text-xs sm:text-sm font-semibold text-accent mt-0.5 [overflow-wrap:anywhere]">
                  {outcome.derived.address}
                </code>
              </div>
            </>
          ) : outcome.missingRoleKeys ? (
            <Notice>
              <span className="[overflow-wrap:anywhere]">{s("builder.enterKeysPrompt")}</span>
            </Notice>
          ) : (
            <Notice
              tone="error"
              title={s("builder.validationErrorTitle")}
              next={s("builder.validationErrorNext")}
              details={`${outcome.code}: ${outcome.reason}`}
            />
          )}
        </div>

        {tree && (
          <div className="space-y-2.5 pt-1 min-w-0">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-text-secondary [overflow-wrap:anywhere]">
              {s("inspector.leavesHeading", { count: tree.leaves.length })}
            </h4>
            <div className="space-y-2.5 min-w-0">
              {tree.leaves.map((leaf) => (
                <div
                  key={`${leaf.index}-${leaf.kind}`}
                  data-testid={`pls-leaf-${leaf.kind}`}
                  className="rounded-lg border border-border bg-surface-alt p-3 space-y-2 min-w-0"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
                    <span className="text-sm font-medium text-text-primary [overflow-wrap:anywhere]">
                      {leafTitle(leaf.kind, tree.timelockBlocks, s)}
                    </span>
                    <span className="text-xs text-text-muted [overflow-wrap:anywhere]">
                      {s("inspector.leafMeta", {
                        index: leaf.index,
                        weight: leaf.weight,
                        depth: leaf.merkleProof.length,
                      })}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.leafSigners")}</span>
                    <div className="space-y-0.5 mt-0.5 min-w-0">
                      {leaf.keys.map((k, idx) => (
                        <code key={`${k}-${idx}`} dir="ltr" translate="no" className="block font-mono text-[11px] text-text-secondary [overflow-wrap:anywhere]">
                          {k}
                        </code>
                      ))}
                    </div>
                  </div>

                  <div className="min-w-0">
                    <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.leafHashLabel")}</span>
                    <code dir="ltr" translate="no" className="block font-mono text-[11px] text-text-primary mt-0.5 [overflow-wrap:anywhere]">
                      {leaf.leafHashHex}
                    </code>
                  </div>

                  <div className="min-w-0">
                    <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">{s("inspector.leafScriptLabel")}</span>
                    <code dir="ltr" translate="no" className="block font-mono text-[11px] text-text-secondary mt-0.5 [overflow-wrap:anywhere]">
                      {leaf.scriptHex}
                    </code>
                  </div>

                  <div className="min-w-0">
                    <span className="block text-xs text-text-muted [overflow-wrap:anywhere]">
                      {s("inspector.leafControlLabel", { bytes: leaf.controlBlock.length })}
                    </span>
                    <code dir="ltr" translate="no" className="block font-mono text-[11px] text-text-secondary mt-0.5 [overflow-wrap:anywhere]">
                      {leaf.controlBlockHex}
                    </code>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Independent Paste-to-Verify Shield */}
      <section aria-labelledby={`${idPrefix}-verify`} className="rounded-xl border border-border bg-surface p-4 space-y-3 min-w-0">
        <div className="space-y-1 min-w-0">
          <h3 id={`${idPrefix}-verify`} className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
            {s("inspector.verifyHeading")}
          </h3>
          <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">{s("inspector.verifyHelp")}</p>
        </div>

        <div className="space-y-1.5 min-w-0">
          <label htmlFor={`${idPrefix}-verify-input`} className="block text-xs font-medium text-text-secondary [overflow-wrap:anywhere]">
            {s("inspector.verifyInputLabel")}
          </label>
          <textarea
            id={`${idPrefix}-verify-input`}
            data-testid="pls-verify-textarea"
            rows={5}
            dir="ltr"
            spellCheck={false}
            placeholder={s("inspector.verifyPlaceholder")}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            className={`${input} font-mono text-xs resize-y`}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button variant="primary" data-testid="pls-verify-submit" disabled={!pasteText.trim()} onClick={handleVerify}>
            {s("inspector.verifyButton")}
          </Button>
          {outcome.ok && (
            <Button data-testid="pls-verify-load-current" onClick={handleLoadCurrent}>
              {s("inspector.loadCurrentBlock")}
            </Button>
          )}
        </div>

        {verifyResult && (
          <div
            role={verifyResult.ok ? "status" : undefined}
            data-testid="pls-verify-result"
            data-verified={verifyResult.ok ? "true" : "false"}
            data-error-code={!verifyResult.ok ? verifyResult.code : undefined}
            className={`rounded-lg border p-3 space-y-2.5 min-w-0 ${
              verifyResult.ok ? "border-success/50 bg-success/10" : "border-danger/60 bg-danger/10"
            }`}
          >
            {verifyResult.ok ? (
              <>
                <p className="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">
                  {s("inspector.verifyOkTitle")}
                </p>
                <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">
                  {s("inspector.verifyOkBody", {
                    address: isolate(verifyResult.derived.address),
                    network: networkLabel(verifyResult.derived.network, s),
                    digest: isolate(verifyResult.unsignedContractDigest),
                  })}
                </p>
                <dl
                  data-testid="pls-verify-role-keys"
                  className="rounded-lg border border-border bg-surface p-2.5 space-y-2 min-w-0"
                >
                  {(
                    [
                      ["buyer", s("inspector.roleBuyer"), verifyResult.derived.buyerXonly],
                      ["seller", s("inspector.roleSeller"), verifyResult.derived.sellerXonly],
                      ...verifyResult.derived.arbitrators.map(
                        (arb, idx) =>
                          [
                            idx === 0 ? "arbitrator" : `arbitrator-${idx}`,
                            s("inspector.roleArbitrator"),
                            arb,
                          ] as const,
                      ),
                    ] as const
                  ).map(([roleKey, roleLabel, pubkey]) => {
                    const matched = draftKeySet.has(pubkey);
                    return (
                      <div key={roleKey} className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                          <dt className="text-[11px] font-medium text-text-secondary [overflow-wrap:anywhere]">
                            {roleLabel}
                          </dt>
                          <span
                            data-testid={`pls-verify-key-status-${roleKey}`}
                            data-matched={matched ? "true" : "false"}
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              matched ? "bg-success/20 text-text-primary" : "bg-test-money/20 text-test-money-ink"
                            }`}
                          >
                            {matched ? s("inspector.matchesBuilderBadge") : s("inspector.notInBuilderBadge")}
                          </span>
                        </div>
                        <dd className="m-0 min-w-0">
                          <code
                            dir="ltr"
                            translate="no"
                            data-testid={`pls-verify-key-${roleKey}`}
                            className="block font-mono text-[11px] text-text-primary [overflow-wrap:anywhere]"
                          >
                            {pubkey}
                          </code>
                        </dd>
                      </div>
                    );
                  })}
                </dl>
                <p
                  data-testid="pls-verify-check-keys-note"
                  className="text-xs font-medium text-test-money-ink [overflow-wrap:anywhere]"
                >
                  {s("inspector.verifyCheckKeysNote")}
                </p>
              </>
            ) : (
              <Notice
                tone="error"
                testId="pls-verify-error-notice"
                // A paste with no escrow payload has no address to warn about; a recognised block keeps the warning.
                title={s(verifyResult.noBlock ? "inspector.notABlockTitle" : "inspector.verifyFailTitle")}
                next={s(verifyResult.noBlock ? "inspector.notABlockNext" : "inspector.verifyFailNext")}
                details={[
                  `${verifyResult.code}: ${verifyResult.reason}`,
                  verifyResult.claimedAddress && verifyResult.recomputedAddress
                    ? `claimed=${verifyResult.claimedAddress} recomputed=${verifyResult.recomputedAddress}`
                    : null,
                ]
                  .filter(Boolean)
                  .join("\n")}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}
