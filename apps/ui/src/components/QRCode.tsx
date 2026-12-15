import { QRCodeSVG } from "qrcode.react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../contexts/I18nContext";
import { useSameValue } from "../hooks/useSameValue";
import { copySecret } from "../lib/shareLink";
import { CopiedStatus } from "./chat/LinkQrDialog";

interface QRCodeDisplayProps {
  /** What Copy and Share hand over. */
  value: string;
  /** What the QR encodes, when not `value`: segments, each in the mode that fits it (an invite link in capitals). */
  qr?: string[];
  label?: string;
  /** What the Copy button says, when it does not copy an invite. */
  copyLabel?: string;
  /** What a screen reader names the QR image, when it is not an invite's (Add a device's code). */
  title?: string;
}

export function QRCodeDisplay({ value, qr, label, copyLabel, title }: QRCodeDisplayProps) {
  const { t } = useI18n();
  const currentValue = useRef(value); currentValue.current = value;
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const canShare = typeof navigator.share === "function";
  // A refused copy leaves the link on screen, to select and copy by hand.
  const [refused, setRefused] = useState(false);
  // qrcode.react encodes again for every other array, even one with the same segments: the invite card and Add device
  // (each second, for its time left) hand a new one at every draw.
  const encoded = useSameValue(qr ?? value);

  const handleCopy = async () => {
    setError(""); setCopied(false); clearTimeout(copiedTimer.current);
    try {
      // An invite or a device's link: a secret.
      await copySecret(value);
      if (currentValue.current !== value) return;
      setRefused(false); setCopied(true);
      copiedTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      if (currentValue.current !== value) return;
      setRefused(true);
      setError(t(canShare ? "invite.copyFailedShare" : "invite.copyFailed"));
    }
  };

  return (
    <div className="flex flex-col items-center gap-3">
      {label && (
        <span className="text-text-secondary text-xs uppercase tracking-wider font-bold">
          {label}
        </span>
      )}
      {/* An image: forced colors keep its white box, the quiet zone a scanner needs around the code's black modules. */}
      <div data-testid="invite-qr" className="bg-white p-4 rounded-xl max-w-full forced-color-adjust-none [&_svg]:max-w-full [&_svg]:h-auto">
        <QRCodeSVG
          value={encoded}
          size={232}
          marginSize={2}
          title={title ?? t("invite.qrTitle")}
          bgColor="#ffffff"
          fgColor="#0b0f1a"
          level="M"
        />
      </div>
      <button onClick={() => void handleCopy()}
        className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2.5 text-sm font-semibold text-panel-header cursor-pointer hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-alt">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
          <rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"/>
        </svg>
        {copied ? t("common.copied") : copyLabel ?? t("invite.copy")}
      </button>
      <CopiedStatus copied={copied} />
      {canShare && <button onClick={() => {
        setError("");
        void navigator.share({text: value}).catch((cause: unknown) => {
          // Points to the Copy button that is there: Add a device's copies a link, not an invite.
          if (!(cause instanceof DOMException && cause.name === "AbortError")) setError(t(copyLabel ? "invite.shareFailedLink" : "invite.shareFailed"));
        });
      }} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 text-xs text-text-muted cursor-pointer hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V3m0 0L7 8m5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>
        {t("tabs.share")}
      </button>}
      {error && <p role="alert" className="text-xs text-danger-ink">{error}</p>}
      {refused && <textarea readOnly value={value} dir="ltr" rows={3} aria-label={t("chat.entity.link")} data-testid="qr-copy-field" onFocus={(event) => event.currentTarget.select()}
        className="w-full min-w-0 resize-none break-all rounded-lg bg-input-bg px-3 py-2 font-mono text-xs text-text-secondary focus:outline-none focus:ring-1 focus:ring-accent" />}
    </div>
  );
}
