import { useCallback, useEffect, useId, useRef, useState } from "react";
import { engine } from "@ghostly/browser/platform/engine";
import { sanitizeDisplayText } from "@ghostly/core";
import type { CompanionPeerDeviceView, CompanionStatusView } from "@ghostly/browser/shared/types";
import { useI18n } from "../../contexts/I18nContext";
import { useSettings } from "../../contexts/SettingsContext";
import { useFocusKept } from "../../hooks/useFocusKept";
import { useFocusLanding } from "../../hooks/useFocusLanding";
import { namesText } from "../../lib/listText";
import { tryLockPassword, waitSeconds } from "../../lib/lockAttempts";
import { problemText, type Problem } from "../../lib/problemText";
import { rawError } from "../../lib/errorText";
import { focusToRetype } from "../../lib/focus";
import { activeProfileId } from "../../lib/profiles";
import { copySecret, copyText } from "../../lib/shareLink";
import { CopiedStatus } from "../ui/CopiedStatus";
import { FieldError } from "../ui/FieldError";
import { Block, Button, Notice, Row, Section, Switch, input } from "../wallet/ui";
import { DeviceGlyph } from "./DeviceGlyph";

const REFRESH_MS = 5_000;
type ProtectedAction = "pair" | "reveal" | "copy";
/** What Pair companion refuses in what was typed (engine/companionPeer.ts): said under the field, not under the section. */
const TYPED_REFUSAL = /^companion-(?:bad-key|bad-code|bad-name|bad-secret|secret-hidden|self-key): /;
type PairRefusal = { at: "code" | "secret"; problem: Problem };
/** What Save companion asks before it pairs: the device and what it gets, then a replaced secret or a revoked device. */
type PairConfirm = "pair" | "secret" | "revoked";
type PairFlags = { replaceSecret?: boolean; readmitRevoked?: boolean };

const CODE_PREFIX = "ghostly-companion:v1:";

/** The name a pasted pairing code carries, to show before pairing; null when it has none or is not a code. */
function nameInCode(text: string): string | null {
  try {
    if (text.startsWith("{")) {
      const name = (JSON.parse(text) as { name?: unknown }).name;
      return typeof name === "string" ? sanitizeDisplayText(name, 64) ?? null : null;
    }
    // `ghostly-companion:v1:<secret>:<key>:<role>[:<name>]` (engine/companionPeer.ts `encodeCompanionPairingCode`).
    if (!text.startsWith(CODE_PREFIX)) return null;
    const parts = text.slice(CODE_PREFIX.length).split(":");
    const encoded = parts.length === 4 ? parts[3] : undefined;
    if (!encoded) return null;
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    return sanitizeDisplayText(new TextDecoder().decode(bytes), 64) ?? null;
  } catch {
    return null;
  }
}

/**
 * `takeFocus`: Profile's Pair companion opened it, and that button went with it: the focus goes to the code field once
 * the form opens (to Pair companion here when it doesn't), not to the page.
 */
export function CompanionSyncSection({ takeFocus = false }: { takeFocus?: boolean }) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const passwordHash = settings.lockScreen.passwordHash || null;
  const fieldId = useId();

  const [status, setStatus] = useState<CompanionStatusView | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [revealedCode, setRevealedCode] = useState<string | null>(null);
  const [unlockedForHash, setUnlockedForHash] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<ProtectedAction | null>(null);
  const [lockPassword, setLockPassword] = useState("");
  const [lockError, setLockError] = useState<string | null>(null);

  const [pairingOpen, setPairingOpen] = useState(false);
  const [codeOrKey, setCodeOrKey] = useState("");
  const [sharedSecret, setSharedSecret] = useState("");
  const [peerName, setPeerName] = useState("");
  // While a confirm step is open, or the password step it led to, the fields are read-only: its answer is for the code it
  // asked about.
  const [pairConfirm, setPairConfirm] = useState<PairConfirm | null>(null);
  const pairFlags = useRef<PairFlags>({});
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  // Which Copy said Copied, or Not copied (`failed`): on its label, and by the CopiedStatus beside them.
  const [copied, setCopied] = useState<{ which: "cli" | "code"; failed: boolean } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const [syncDone, setSyncDone] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const [refusal, setRefusal] = useState<PairRefusal | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const secretInputRef = useRef<HTMLInputElement>(null);
  const didInitRef = useRef(false);
  const lockInputRef = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLElement>(null);
  const focusOnLoad = useRef(takeFocus);
  const [landing, setLanding] = useState<string | null>(null);
  useFocusLanding(landing, () => setLanding(null));
  // Save companion gives way to its confirm step and that step's Cancel back to it; pairing, Cancel and Confirm revoke
  // close the form or take its row: the focus goes to Pair companion.
  useFocusKept(box, () => {
    for (const id of ["companion-pair-confirm-submit", "companion-pair-submit", "companion-pair-open"]) {
      const el = box.current?.querySelector<HTMLElement>(`[data-testid=${id}]`);
      if (el) return el;
    }
    return null;
  });

  const needsPassword = Boolean(passwordHash && unlockedForHash !== passwordHash);
  // The lock-password step waiting to pair keeps the form as confirmed: the password pairs the code that was asked about.
  const pairWaiting = pendingAction === "pair";
  const pairFrozen = pairConfirm !== null || pairWaiting;

  // The error a 5 s background refresh put up: the next one that works takes it away. An error an action put up
  // (pair, sync, toggle, ...) is another object and stays until the person does something else.
  const refreshError = useRef<Problem | null>(null);
  const loadStatus = useCallback(async (includeSecret = false, background = false) => {
    try {
      const next = await engine.call("companionStatus", includeSecret ? { showSecret: true } : {});
      setStatus(next);
      if (background && refreshError.current) {
        const was = refreshError.current;
        refreshError.current = null;
        setError((shown) => (shown === was ? null : shown));
      }
      if (includeSecret) {
        setRevealedCode(next.pairingCode);
      }
      return next;
    } catch (cause) {
      const problem = problemText(cause, t);
      if (background) refreshError.current = problem;
      setError(problem);
      return null;
    }
  }, [t]);

  useEffect(() => {
    void loadStatus(false).then((loaded) => {
      if (!didInitRef.current && loaded) {
        didInitRef.current = true;
        if (loaded.companions.length === 0 && !loaded.enabled) {
          setPairingOpen(true);
        }
      }
      if (focusOnLoad.current) {
        focusOnLoad.current = false;
        setLanding(loaded?.companions.length === 0 && !loaded.enabled ? "#companion-code-field" : "[data-testid=companion-pair-open]");
      }
    });
  }, [loadStatus]);

  useEffect(() => {
    if (!status?.enabled) return;
    // Never refetch secrets on background status polls; keep `revealedCode` in component state until hidden or rotated.
    const timer = setInterval(() => {
      void loadStatus(false, true);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [status?.enabled, loadStatus]);

  useEffect(() => {
    if (pendingAction) lockInputRef.current?.focus();
  }, [pendingAction]);

  // A refused pairing: the field it is about takes the focus back, its text selected, once it points at the line.
  useEffect(() => {
    if (refusal) focusToRetype((refusal.at === "secret" ? secretInputRef : codeInputRef).current);
  }, [refusal]);

  const toggleEnabled = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await engine.call("companionSetEnabled", { enabled });
      setStatus(next);
      if (!enabled) {
        setShowSecret(false);
        setRevealedCode(null);
      }
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const clearPairForm = () => {
    setCodeOrKey("");
    setSharedSecret("");
    setPeerName("");
    setPairConfirm(null);
    pairFlags.current = {};
    if (pairWaiting) {
      setPendingAction(null);
      setLockPassword("");
      setLockError(null);
    }
  };

  const executePair = async () => {
    const trimmed = codeOrKey.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setRefusal(null);
    setSyncDone(false);
    try {
      const looksLikeCode = trimmed.startsWith("ghostly-companion:") || trimmed.startsWith("{");
      const next = await engine.call("pairCompanion", {
        ...(looksLikeCode ? { pairingCode: trimmed } : { peerKey: trimmed }),
        ...(sharedSecret.trim() ? { deviceSetSecret: sharedSecret.trim() } : {}),
        ...(peerName.trim() ? { name: peerName.trim() } : {}),
        ...(showSecret ? { showSecret: true } : {}),
        ...pairFlags.current,
      });
      setStatus(next);
      if (showSecret) setRevealedCode(next.pairingCode);
      clearPairForm();
      setPairingOpen(false);
    } catch (cause) {
      // The engine pairs over what is already paired only once asked: ask, then Save again with the answer.
      const message = cause instanceof Error ? cause.message : String(cause);
      const ask: PairConfirm | null = message.startsWith("companion-replaces-secret:")
        ? "secret"
        : message.startsWith("companion-revoked-device:") ? "revoked" : null;
      if (ask) {
        setPairConfirm(ask);
        setLanding("[data-testid=companion-pair-confirm-submit]");
      } else if (TYPED_REFUSAL.test(rawError(cause))) {
        // A bad secret is the Shared secret field's when one was typed there, else the pasted code's.
        setPairConfirm(null);
        const at = /^companion-bad-secret: /.test(rawError(cause)) && sharedSecret.trim() ? "secret" : "code";
        setRefusal({ at, problem: problemText(cause, t) });
      } else {
        setPairConfirm(null);
        setError(problemText(cause, t));
      }
    } finally {
      setBusy(false);
    }
  };

  const closePairing = () => {
    setPairingOpen(false);
    // A password step still waiting for this pairing would otherwise pair it after all.
    if (pendingAction === "pair") {
      setPendingAction(null);
      setLockPassword("");
      setLockError(null);
    }
  };

  const submitPair = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || pairWaiting) return;
    if (!codeOrKey.trim()) return;
    pairFlags.current = {};
    setError(null);
    setPairConfirm("pair");
    setLanding("[data-testid=companion-pair-confirm-submit]");
  };

  const confirmPair = async () => {
    if (pairConfirm === "secret") pairFlags.current = { ...pairFlags.current, replaceSecret: true };
    if (pairConfirm === "revoked") pairFlags.current = { ...pairFlags.current, readmitRevoked: true };
    if (needsPassword) {
      setPairConfirm(null);
      setLockError(null);
      setPendingAction("pair");
      return;
    }
    await executePair();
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
      await loadStatus(false);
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
      setRevealedCode(null);
      if (next.rePairNeeded && next.rePairNeeded.length > 0 && !needsPassword) {
        const fresh = await loadStatus(true);
        setShowSecret(Boolean(fresh?.pairingCode));
      } else {
        setShowSecret(false);
      }
    } catch (cause) {
      setError(problemText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const performCopyCode = async (existingCode: string | null) => {
    setError(null);
    let target = existingCode;
    if (!target) {
      const loaded = await loadStatus(true);
      target = loaded?.pairingCode ?? null;
    }
    if (!target) return;
    try {
      await copySecret(target);
      settleCopy("code", false);
    } catch {
      settleCopy("code", true);
      setShowSecret(true);
      setError({ title: t("devices.companion.copyCodeFailed"), tone: "warning" });
    }
  };

  const settleCopy = (which: "cli" | "code", failed: boolean) => {
    setCopied({ which, failed });
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), failed ? 4_000 : 2_000);
  };

  const handleCopy = async (which: "cli" | "code", value: string | null) => {
    // Emptied at each click, so a second Copied is said again.
    setError(null); setCopied(null);
    if (which === "code") {
      if (needsPassword) {
        setLockError(null);
        setPendingAction("copy");
        return;
      }
      await performCopyCode(value);
      return;
    }
    if (!value) return;
    await copyText(value).then(() => settleCopy("cli", false), () => settleCopy("cli", true));
  };
  const copyLabel = (which: "cli" | "code") =>
    copied?.which !== which ? t("common.copy") : copied.failed ? t("common.notCopied") : t("common.copied");

  const revealSecretNow = async () => {
    setError(null);
    const loaded = await loadStatus(true);
    if (loaded?.pairingCode) {
      setShowSecret(true);
    }
  };

  const toggleRevealSecret = async () => {
    if (showSecret) {
      setShowSecret(false);
      setRevealedCode(null);
      setStatus((was) => (was ? { ...was, deviceSetSecret: null, pairingCode: null } : was));
      return;
    }
    if (needsPassword) {
      setLockError(null);
      setPendingAction("reveal");
      return;
    }
    await revealSecretNow();
  };

  const submitLockPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !passwordHash || !lockPassword) return;
    setBusy(true);
    setLockError(null);
    const tried = await tryLockPassword(activeProfileId(), lockPassword, passwordHash);
    setBusy(false);
    if (tried.waited) {
      setLockError(t("lockScreen.tooManyAttempts", { seconds: waitSeconds(tried.retryAt!) }));
      return;
    }
    if (!tried.ok) {
      setLockError(t("devices.password.wrong"));
      return;
    }
    const action = pendingAction;
    setUnlockedForHash(passwordHash);
    setLockPassword("");
    setLockError(null);
    setPendingAction(null);
    if (action === "pair") {
      await executePair();
    } else if (action === "reveal") {
      await revealSecretNow();
    } else if (action === "copy") {
      await performCopyCode(revealedCode);
    }
  };

  const peers: CompanionPeerDeviceView[] = status?.companions ?? [];
  const confirmName = pairConfirm === "pair" ? sanitizeDisplayText(peerName.trim(), 64) ?? nameInCode(codeOrKey.trim()) : null;
  const scopeCount = status ? Object.keys(status.scopes).length : 0;

  return (
    <Section ref={box} title={t("devices.companion.title")} testId="profile-companion">
      {/* A sync done, said: its notice has no role. Mounted before it, first in the card (a last child would draw a line
          under the one before it). */}
      <p role="status" className="sr-only" data-testid="companion-sync-said">{syncDone ? t("devices.companion.syncDone") : ""}</p>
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
            busy={busy}
            onChange={(next) => void toggleEnabled(next)}
          />
        ) : null}
        <Button
          data-testid="companion-pair-open"
          disabled={busy}
          onClick={() => {
            setError(null);
            if (pairingOpen) closePairing();
            else setPairingOpen(true);
          }}
        >
          {t("devices.companion.pairButton")}
        </Button>
      </Row>

      {status?.rePairNeeded && status.rePairNeeded.length > 0 && (
        <div className="px-4 py-3">
          <Notice tone="warning" testId="companion-repair-notice">
            {t("devices.companion.rePairNotice", { devices: namesText(status.rePairNeeded, t) })}
          </Notice>
        </div>
      )}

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

      {pendingAction && needsPassword && (
        <Block>
          <form onSubmit={(e) => void submitLockPassword(e)} data-testid="companion-password-gate" className="space-y-3 text-start">
            <div className="space-y-1">
              <label htmlFor={`${fieldId}-lock`} className="block text-xs font-medium text-text-secondary">
                {t("devices.password.typeTitle")}
              </label>
              <input
                ref={lockInputRef}
                id={`${fieldId}-lock`}
                type="password"
                autoComplete="current-password"
                data-testid="companion-lock-password"
                placeholder={t("devices.password.current")}
                aria-invalid={lockError ? true : undefined}
                aria-describedby={lockError ? `${fieldId}-lock-error` : undefined}
                className={`${input} w-full`}
                value={lockPassword}
                onChange={(e) => {
                  setLockPassword(e.target.value);
                  if (lockError) setLockError(null);
                }}
              />
              <FieldError id={`${fieldId}-lock-error`} testId="companion-lock-password-error">
                {lockError}
              </FieldError>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="primary"
                data-testid="companion-lock-submit"
                disabled={busy || !lockPassword}
              >
                {t("devices.password.next")}
              </Button>
              <Button
                type="button"
                data-testid="companion-lock-cancel"
                disabled={busy}
                onClick={() => {
                  setPendingAction(null);
                  setLockPassword("");
                  setLockError(null);
                }}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        </Block>
      )}

      {pairingOpen && (
        <Block>
          <form onSubmit={(e) => void submitPair(e)} data-testid="companion-pair-form" className="space-y-3 text-start">
            <div className="space-y-1">
              <label htmlFor="companion-code-field" className="block text-xs font-medium text-text-secondary">
                {t("devices.companion.codeLabel")}
              </label>
              <input
                ref={codeInputRef}
                id="companion-code-field"
                data-testid="companion-input-code"
                readOnly={pairFrozen}
                className={`${input} w-full`}
                placeholder={t("devices.companion.codePlaceholder")}
                aria-invalid={refusal?.at === "code" ? true : undefined}
                aria-describedby={refusal?.at === "code" ? `${fieldId}-code-error` : undefined}
                value={codeOrKey}
                onChange={(e) => {
                  setCodeOrKey(e.target.value);
                  if (refusal) setRefusal(null);
                }}
                autoComplete="off"
                spellCheck={false}
              />
              {/* As Take over's: the line in the app's language, the engine's English behind its ⓘ (errorText.ts). */}
              {refusal?.at === "code" && (
                <div id={`${fieldId}-code-error`} data-testid="companion-code-error" className="mt-1">
                  <Notice problem={refusal.problem} testId="companion-code-refusal" />
                </div>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="companion-secret-field" className="block text-xs font-medium text-text-secondary">
                  {t("devices.companion.secretLabel")}
                </label>
                <input
                  ref={secretInputRef}
                  id="companion-secret-field"
                  type="password"
                  data-testid="companion-input-secret"
                  readOnly={pairFrozen}
                  className={`${input} w-full`}
                  placeholder={t("devices.companion.secretPlaceholder")}
                  aria-invalid={refusal?.at === "secret" ? true : undefined}
                  aria-describedby={refusal?.at === "secret" ? `${fieldId}-secret-error` : undefined}
                  value={sharedSecret}
                  onChange={(e) => {
                    setSharedSecret(e.target.value);
                    if (refusal) setRefusal(null);
                  }}
                  autoComplete="off"
                />
                {refusal?.at === "secret" && (
                  <div id={`${fieldId}-secret-error`} data-testid="companion-secret-error" className="mt-1">
                    <Notice problem={refusal.problem} testId="companion-secret-refusal" />
                  </div>
                )}
              </div>
              <div className="space-y-1">
                <label htmlFor="companion-name-field" className="block text-xs font-medium text-text-secondary">
                  {t("devices.companion.nameLabel")}
                </label>
                <input
                  id="companion-name-field"
                  data-testid="companion-input-name"
                  readOnly={pairFrozen}
                  className={`${input} w-full`}
                  placeholder={t("devices.companion.namePlaceholder")}
                  value={peerName}
                  onChange={(e) => setPeerName(e.target.value)}
                  maxLength={64}
                />
              </div>
            </div>
            <p className="text-xs text-text-muted">{t("devices.companion.walletSafetyNote")}</p>
            {pairConfirm ? (
              <div data-testid="companion-pair-confirm" data-step={pairConfirm} className="space-y-3">
                <Notice
                  tone="warning"
                  testId="companion-pair-confirm-notice"
                  title={
                    pairConfirm === "pair"
                      ? confirmName
                        ? <>{t("devices.companion.confirmPairNamed")} <bdi data-testid="companion-pair-confirm-name">{confirmName}</bdi></>
                        : t("devices.companion.confirmPairUnnamed")
                      : pairConfirm === "secret"
                        ? t("devices.companion.confirmReplaceSecret")
                        : t("devices.companion.confirmRevoked")
                  }
                  next={
                    pairConfirm === "pair"
                      ? t("devices.companion.confirmPairBody")
                      : pairConfirm === "secret"
                        ? t("devices.companion.confirmReplaceSecretNext")
                        : t("devices.companion.confirmRevokedNext")
                  }
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant={pairConfirm === "pair" ? "primary" : "danger"}
                    data-testid="companion-pair-confirm-submit"
                    disabled={busy}
                    onClick={() => void confirmPair()}
                  >
                    {pairConfirm === "pair"
                      ? t("devices.companion.confirmPairSubmit")
                      : pairConfirm === "secret"
                        ? t("devices.companion.confirmReplaceSecretSubmit")
                        : t("devices.companion.confirmRevokedSubmit")}
                  </Button>
                  <Button
                    type="button"
                    data-testid="companion-pair-confirm-cancel"
                    disabled={busy}
                    onClick={() => {
                      setPairConfirm(null);
                      setLanding("[data-testid=companion-pair-submit]");
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  data-testid="companion-pair-submit"
                  disabled={busy || pairWaiting || !codeOrKey.trim()}
                >
                  {t("devices.companion.pairSubmit")}
                </Button>
                <Button
                  type="button"
                  data-testid="companion-pair-cancel"
                  disabled={busy}
                  onClick={() => {
                    clearPairForm();
                    closePairing();
                  }}
                >
                  {t("common.cancel")}
                </Button>
              </div>
            )}
          </form>
        </Block>
      )}

      {status?.cliEnrollCommand && (
        <Block>
          <div className="space-y-2 text-start">
            <p className="text-xs font-medium text-text-secondary">{t("devices.companion.cliHint")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <CopiedStatus copied={copied?.failed === false} failed={copied?.failed === true} />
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
                {copyLabel("cli")}
              </Button>
              <Button
                data-testid="companion-toggle-secret"
                onClick={() => void toggleRevealSecret()}
              >
                {showSecret ? t("devices.companion.hideCode") : t("devices.companion.showCode")}
              </Button>
            </div>
            {showSecret && revealedCode && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <code
                  data-testid="companion-pairing-code"
                  dir="ltr"
                  className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-surface-alt px-2.5 py-1.5 text-xs text-text-primary"
                >
                  {revealedCode}
                </code>
                <Button
                  data-testid="companion-copy-code"
                  onClick={() => void handleCopy("code", revealedCode)}
                >
                  {copyLabel("code")}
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
