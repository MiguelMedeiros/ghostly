import { useCallback, useEffect, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import type { CompanionPeerDeviceView, CompanionStatusView } from "@ghostly/browser/shared/types";
import { useI18n } from "../../contexts/I18nContext";
import { problemText, type Problem } from "../../lib/problemText";
import { copySecret, copyText } from "../../lib/shareLink";
import { Block, Button, Notice, Row, Section, Switch, input } from "../wallet/ui";
import { DeviceGlyph } from "./DeviceGlyph";

const REFRESH_MS = 5_000;

export function CompanionSyncSection() {
  const { t } = useI18n();
  const [status, setStatus] = useState<CompanionStatusView | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [codeOrKey, setCodeOrKey] = useState("");
  const [sharedSecret, setSharedSecret] = useState("");
  const [peerName, setPeerName] = useState("");
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [copied, setCopied] = useState<"cli" | "code" | null>(null);
  const [syncDone, setSyncDone] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const didInitRef = useRef(false);

  const loadStatus = useCallback(async (reveal = showSecret) => {
    try {
      const next = await engine.call("companionStatus", reveal ? { showSecret: true } : {});
      setStatus(next);
      return next;
    } catch (cause) {
      setError(problemText(cause, t));
      return null;
    }
  }, [showSecret, t]);

  useEffect(() => {
    void loadStatus(showSecret).then((loaded) => {
      if (!didInitRef.current && loaded) {
        didInitRef.current = true;
        if (loaded.companions.length === 0 && !loaded.enabled) {
          setPairingOpen(true);
        }
      }
    });
  }, [loadStatus, showSecret]);

  useEffect(() => {
    if (!status?.enabled) return;
    const timer = setInterval(() => {
      void loadStatus(showSecret);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [status?.enabled, showSecret, loadStatus]);

  const toggleEnabled = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await engine.call("companionSetEnabled", { enabled });
      setStatus(next);
      if (!enabled) setShowSecret(false);
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const submitPair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = codeOrKey.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setSyncDone(false);
    try {
      const looksLikeCode = trimmed.startsWith("ghostly-companion:") || trimmed.startsWith("{");
      const next = await engine.call("pairCompanion", {
        ...(looksLikeCode ? { pairingCode: trimmed } : { peerKey: trimmed }),
        ...(sharedSecret.trim() ? { deviceSetSecret: sharedSecret.trim() } : {}),
        ...(peerName.trim() ? { name: peerName.trim() } : {}),
        ...(showSecret ? { showSecret: true } : {}),
      });
      setStatus(next);
      setCodeOrKey("");
      setSharedSecret("");
      setPeerName("");
      setPairingOpen(false);
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async (deviceId?: string) => {
    setSyncingId(deviceId ?? "__all__");
    setError(null);
    setSyncDone(false);
    try {
      await engine.call("syncCompanionNow", {
        ...(deviceId ? { device: deviceId } : {}),
        timeoutSeconds: 10,
      });
      await loadStatus(showSecret);
      setSyncDone(true);
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setSyncingId(null);
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await engine.call("revokeCompanion", { device: deviceId });
      setStatus(next);
      setConfirmRevoke(null);
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (which: "cli" | "code", value: string | null) => {
    setError(null);
    let target = value;
    if (!target && which === "code") {
      const loaded = await loadStatus(true);
      target = loaded?.pairingCode ?? null;
    }
    if (!target) return;
    try {
      if (which === "code") {
        await copySecret(target);
      } else {
        await copyText(target);
      }
      setCopied(which);
      setTimeout(() => setCopied((was) => (was === which ? null : was)), 2_000);
    } catch {
      if (which === "code") {
        setShowSecret(true);
        if (!status?.pairingCode) await loadStatus(true);
        setError({ title: t("devices.companion.copyCodeFailed"), tone: "warning" });
      }
    }
  };

  const toggleRevealSecret = async () => {
    const nextReveal = !showSecret;
    setShowSecret(nextReveal);
    await loadStatus(nextReveal);
  };

  const peers: CompanionPeerDeviceView[] = status?.companions ?? [];
  const scopeCount = status ? Object.keys(status.scopes).length : 0;

  return (
    <Section title={t("devices.companion.title")} testId="profile-companion">
      <Row
        label={t("devices.companion.lead")}
        hint={t("devices.companion.leadHint")}
        info={t("devices.companion.info")}
      >
        {status ? (
          <Switch
            testId="companion-enable-switch"
            label={t("devices.companion.lead")}
            checked={status.enabled}
            disabled={busy}
            onChange={(next) => void toggleEnabled(next)}
          />
        ) : null}
        <Button
          data-testid="companion-pair-open"
          disabled={busy}
          onClick={() => {
            setError(null);
            setPairingOpen((was) => !was);
          }}
        >
          {t("devices.companion.pairButton")}
        </Button>
      </Row>

      {status?.enabled && peers.length > 0 && (
        <Row
          testId="companion-summary-row"
          label={t("devices.companion.summary", {
            scopes: String(scopeCount),
            buffered: String(status.bufferedDeltas),
          })}
        >
          <Button
            data-testid="companion-sync-all"
            disabled={busy || syncingId !== null}
            onClick={() => void handleSyncNow()}
          >
            {syncingId === "__all__" ? t("devices.companion.syncing") : t("devices.companion.syncNow")}
          </Button>
        </Row>
      )}

      {peers.map((peer) => {
        const displayName = peer.name || peer.deviceId.slice(0, 12);
        const ackedCount = Object.keys(peer.ackedCursors).length;
        const isRevoking = confirmRevoke === peer.deviceId;
        return (
          <div key={peer.deviceId} data-testid="companion-peer-row">
            <Row
              leading={<DeviceGlyph name={displayName} active={peer.connected} />}
              label={<bdi>{displayName}</bdi>}
              hint={
                <>
                  <span
                    data-testid="companion-peer-status"
                    data-connected={peer.connected ? "true" : "false"}
                    className="inline-flex items-center gap-1"
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block h-1.5 w-1.5 rounded-full ${peer.connected ? "bg-accent" : "bg-text-muted"}`}
                    />
                    {peer.connected ? t("devices.companion.connected") : t("devices.companion.offline")}
                  </span>
                  <span aria-hidden="true"> · </span>
                  <span data-testid="companion-peer-cursors">
                    {t("devices.companion.peerStats", {
                      pending: String(peer.pendingDeltas),
                      scopes: String(ackedCount),
                    })}
                  </span>
                </>
              }
            >
              {isRevoking ? (
                <>
                  <Button
                    variant="danger"
                    data-testid="companion-revoke-confirm"
                    disabled={busy}
                    onClick={() => void handleRevoke(peer.deviceId)}
                  >
                    {t("devices.companion.revokeConfirm")}
                  </Button>
                  <Button
                    data-testid="companion-revoke-cancel"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(null)}
                  >
                    {t("common.cancel")}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    data-testid="companion-sync-peer"
                    disabled={busy || syncingId !== null || !status?.enabled}
                    onClick={() => void handleSyncNow(peer.deviceId)}
                  >
                    {syncingId === peer.deviceId ? t("devices.companion.syncing") : t("devices.companion.syncNow")}
                  </Button>
                  <Button
                    data-testid="companion-revoke"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(peer.deviceId)}
                  >
                    {t("devices.companion.revokeButton")}
                  </Button>
                </>
              )}
            </Row>
          </div>
        );
      })}

      {pairingOpen && (
        <Block>
          <form onSubmit={(e) => void submitPair(e)} data-testid="companion-pair-form" className="space-y-3 text-start">
            <div className="space-y-1">
              <label htmlFor="companion-code-field" className="block text-xs font-medium text-text-secondary">
                {t("devices.companion.codeLabel")}
              </label>
              <input
                id="companion-code-field"
                data-testid="companion-input-code"
                className={`${input} w-full`}
                placeholder={t("devices.companion.codePlaceholder")}
                value={codeOrKey}
                onChange={(e) => setCodeOrKey(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="companion-secret-field" className="block text-xs font-medium text-text-secondary">
                  {t("devices.companion.secretLabel")}
                </label>
                <input
                  id="companion-secret-field"
                  type="password"
                  data-testid="companion-input-secret"
                  className={`${input} w-full`}
                  placeholder={t("devices.companion.secretPlaceholder")}
                  value={sharedSecret}
                  onChange={(e) => setSharedSecret(e.target.value)}
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="companion-name-field" className="block text-xs font-medium text-text-secondary">
                  {t("devices.companion.nameLabel")}
                </label>
                <input
                  id="companion-name-field"
                  data-testid="companion-input-name"
                  className={`${input} w-full`}
                  placeholder={t("devices.companion.namePlaceholder")}
                  value={peerName}
                  onChange={(e) => setPeerName(e.target.value)}
                  maxLength={64}
                />
              </div>
            </div>
            <p className="text-xs text-text-muted">{t("devices.companion.walletSafetyNote")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                data-testid="companion-pair-submit"
                disabled={busy || !codeOrKey.trim()}
              >
                {t("devices.companion.pairSubmit")}
              </Button>
              <Button
                type="button"
                data-testid="companion-pair-cancel"
                disabled={busy}
                onClick={() => setPairingOpen(false)}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        </Block>
      )}

      {status?.cliEnrollCommand && (
        <Block>
          <div className="space-y-2 text-start">
            <p className="text-xs font-medium text-text-secondary">{t("devices.companion.cliHint")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <code
                data-testid="companion-cli-command"
                dir="ltr"
                className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-surface-alt px-2.5 py-1.5 text-xs text-text-primary"
              >
                {status.cliEnrollCommand}
              </code>
              <Button
                data-testid="companion-copy-cli"
                onClick={() => void handleCopy("cli", status.cliEnrollCommand)}
              >
                {copied === "cli" ? t("common.copied") : t("common.copy")}
              </Button>
              <Button
                data-testid="companion-toggle-secret"
                onClick={() => void toggleRevealSecret()}
              >
                {showSecret ? t("devices.companion.hideCode") : t("devices.companion.showCode")}
              </Button>
            </div>
            {showSecret && status.pairingCode && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <code
                  data-testid="companion-pairing-code"
                  dir="ltr"
                  className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-surface-alt px-2.5 py-1.5 text-xs text-text-primary"
                >
                  {status.pairingCode}
                </code>
                <Button
                  data-testid="companion-copy-code"
                  onClick={() => void handleCopy("code", status.pairingCode)}
                >
                  {copied === "code" ? t("common.copied") : t("common.copy")}
                </Button>
              </div>
            )}
          </div>
        </Block>
      )}

      {syncDone && (
        <div className="px-4 py-3">
          <Notice tone="success" testId="companion-sync-done">
            {t("devices.companion.syncDone")}
          </Notice>
        </div>
      )}

      {error && (
        <div className="px-4 py-3">
          <Notice problem={error} testId="companion-error" />
        </div>
      )}
    </Section>
  );
}
