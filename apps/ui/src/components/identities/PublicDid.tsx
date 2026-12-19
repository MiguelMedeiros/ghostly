import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { sinceRepeat } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { DID_KEPT_MS, type EngineState } from "@ghostly/browser/shared/types";
import { Block, Button, Notice, Row, Switch } from "../wallet/ui";
import { useI18n } from "../../contexts/I18nContext";
import { formatAt } from "../../lib/time";
import { useCopyKey } from "../../hooks/useCopyKey";
import { useOnline } from "../../hooks/useOnline";
import { idCard } from "./idCard";
import { ProviderMark, StatusPill } from "./ProviderMark";
import { problemLine, problemText } from "../../lib/problemText";
import { textDirection } from "../../lib/documentLanguage";
import { InfoLine } from "../devices/DeviceDialog";

/**
 * The profile's public DID (did:dht, WISP 310-did-dht), in the Ghostly card's details: the identifier with
 * Copy and a QR code, whether it is published, and a switch per identity that lists it in the document for
 * everyone to see. Every switch starts off; chats never need any of this.
 */
export function PublicDid({ state }: { state: Pick<EngineState, "did" | "identityProofs"> & { settings: Pick<EngineState["settings"], "online"> } }) {
  const { t } = useI18n();
  const did = state.did;
  const { copied, failed, copy, status: copyStatus } = useCopyKey(did?.id ?? "");
  const [qr, setQr] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const deviceOnline = useOnline();
  if (!did) return null;

  const now = Date.now() / 1000;
  const listable = state.identityProofs.filter(p => p.publicUri);
  // Published and unchanged: still out there when only its refresh failed (offline, a relay hiccup), so it stays Published
  // while Mainline can still keep the last good put. After that, or for a document never published or changed and not out
  // yet, a failure is the red line while there is a network. A put dated after now (the clock went back) counts as long ago.
  const live = !!did.published && did.upToDate && (!did.error || sinceRepeat(did.published.at, Date.now()) < DID_KEPT_MS);
  const offline = !state.settings.online || !deviceOnline;
  const publishFailed = !!did.error && !live && !offline;
  // With the network turned off in Settings the engine does not try again, so no "trying again" there.
  const status = live ? t(did.error && state.settings.online ? "identities.did.refreshFailed" : "identities.did.published", { time: formatAt(did.published!.at, { dateStyle: "medium", timeStyle: "short" }, t.language) })
    : offline ? t("identities.did.offline")
    : publishFailed ? t("identities.did.failed", { error: problemText(did.error!, t).title.replace(/\.$/, "") })
    : did.published ? t("identities.did.updating") : t("identities.did.publishing");
  const list = (id: string, listed: boolean) => {
    setBusy(id); setError("");
    void engine.call("setDidListed", { id, listed }).catch(e => setError(problemLine(e, t))).finally(() => setBusy(""));
  };

  return (
    <div data-testid="did-section" className="divide-y divide-border">
      <Row label={<span className="flex flex-wrap items-center gap-2">{t("identities.did.title")}
        <StatusPill ok={live} testId="did-published">{live ? t("identities.did.live") : t("identities.did.notLive")}</StatusPill></span>}
        hint={t("identities.did.hint")} />
      <Block>
        <code dir="ltr" className="block text-left break-all select-all bg-surface-alt rounded-lg p-2 text-[11px] text-text-primary" data-testid="did-id">{did.id}</code>
        <div className="flex flex-wrap items-center gap-3">
          {copyStatus}
          <Button data-testid="did-copy" onClick={copy}>{copied ? t("identities.ghostly.copied") : t("identities.did.copy")}</Button>
          <Button data-testid="did-qr-toggle" aria-expanded={qr} onClick={() => setQr(v => !v)}>{qr ? t("identities.did.hideQr") : t("identities.did.showQr")}</Button>
        </div>
        {failed && <Notice tone="error" testId="did-copy-error">{t("identities.add.copyError")}</Notice>}
        {qr && <div data-testid="did-qr" className="bg-white p-3 rounded-xl w-fit max-w-full [&_svg]:max-w-full [&_svg]:h-auto">
          <QRCodeSVG value={did.id} size={200} marginSize={2} title={t("identities.did.qrTitle")} bgColor="#ffffff" fgColor="#0b0f1a" level="M" />
        </div>}
        <Notice tone={publishFailed ? "error" : "muted"} testId="did-status">{status}</Notice>
      </Block>
      <Block testId="did-links">
        <p className="text-xs font-medium text-text-secondary">{t("identities.did.listTitle")}</p>
        <InfoLine testId="did-warning" className="text-xs text-warn-ink" info={t("identities.did.warningInfo")}>{t("identities.did.warning")}<span className="block text-text-secondary">{t("identities.did.warningNext")}</span></InfoLine>
        {listable.length === 0 ? <p className="text-xs text-text-muted" data-testid="did-none">{t("identities.did.none")}</p>
          : listable.map(p => {
            const card = idCard(p, { now, t });
            const listed = did.listed.includes(p.id);
            const current = p.expiresAt > now;
            return (
              <div key={p.id} data-testid="did-identity" data-proof-id={p.id} className="flex items-center gap-3">
                <ProviderMark provider={p.provider} subject={card.bound} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-text-primary break-words">{card.label} <bdi dir="ltr" className="text-text-muted">{card.short}</bdi></p>
                  <p className="text-xs text-text-muted break-all">{current ? <bdi dir="ltr">{p.publicUri}</bdi> : t("identities.did.expired")}</p>
                </div>
                <Switch testId="did-list" checked={listed} disabled={(!!busy && busy !== p.id) || (!listed && !current)} busy={busy === p.id}
                  label={t("identities.did.listOne", { identity: textDirection(t.language ?? "en") === "rtl" ? `${card.label} \u2066${card.short}\u2069` : `${card.label} ${card.short}` })} onChange={next => list(p.id, next)} />
              </div>
            );
          })}
        {error && <Notice tone="error" testId="did-error">{error}</Notice>}
      </Block>
    </div>
  );
}
