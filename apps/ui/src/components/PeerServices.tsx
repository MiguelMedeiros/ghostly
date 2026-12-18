import { useState } from "react";
import { usePlatformValue } from "../hooks/useServicesPlatform";
import { servicesPlatform } from "../lib/platform";
import { useI18n } from "../contexts/I18nContext";
import { isolate } from "../lib/ownStatus";
import { problemText, type Problem } from "../lib/problemText";
import { Notice } from "./ui/Notice";

/**
 * The chat's apps strip: what this contact lets you open, and how many of your apps you let them
 * open, with the way to change it. `showLink`: also the state of an older chat's data link.
 */
export function PeerServices({ peerPubKey, showLink = true, onManage }: { peerPubKey: string; showLink?: boolean; onManage: () => void }) {
  const platform = servicesPlatform;
  // Drawn again when this contact or the apps shared change, not on every engine state.
  usePlatformValue(() => [platform?.getPeer(peerPubKey), platform?.getSharedServices()]);
  const { t } = useI18n();
  // Said as a notice: a refusal's why (Hide my IP's) is behind its ⓘ. Kept by the app it is about, and shown only while
  // that app is listed: the strip stays mounted while the contact is away, and came back with another app.
  const [error, setError] = useState<{ id: string; problem: Problem } | null>(null);
  const peer = platform?.getPeer(peerPubKey);
  if (!platform || !peer) return null;

  const services = (peer.services ?? []).filter((s) => s.type === "http");
  const mine = platform.features.shareLocalServices ? platform.getSharedServices() : [];
  const granted = mine.filter((s) => s.enabled && s.sharedWith?.includes(peerPubKey));
  if (services.length === 0 && granted.length === 0 && (!showLink || peer.dataLink === "idle")) return null;

  return (
    <div data-testid="peer-services" className="flex flex-wrap items-center gap-2 max-md:gap-x-3 max-md:gap-y-3 px-4 py-2 bg-surface-alt border-b border-border shrink-0">
      {showLink && peer.dataLink !== "idle" && (
        <span data-testid="datalink-state" className={`flex items-center gap-1.5 text-[11px] shrink-0 ${peer.dataLink === "open" ? "text-accent" : "text-text-muted"}`}
          title={t("chat.services.p2pHint")}>
          <span className={`w-1.5 h-1.5 rounded-full ${peer.dataLink === "open" ? "bg-accent" : "bg-yellow-500 animate-pulse"}`} />
          {peer.dataLink === "open" ? t("chat.services.p2p") : t("connection.state.connectingDots")}
        </span>
      )}
      {services.length > 0 && <span className="text-[11px] text-text-muted shrink-0">{t("chat.services.canOpen")}</span>}
      {services.map((service) => (
        <button key={service.id} type="button" data-testid="open-service"
          onClick={() => {
            setError(null);
            if (!platform.features.openServices) { setError({ id: service.id, problem: { tone: "error", title: t("chat.services.openNeedsApp") } }); return; }
            platform.openService(peerPubKey, service.id).catch((e) => setError({ id: service.id, problem: problemText(e, t) }));
          }}
          // At most the strip's width, the name cut with an ellipsis: a 48-character name went 25 px past the strip's
          // edge on a 320 px phone, its start cut off in Arabic (agents#1629). The whole name is in the title. Forced
          // colors fill it with the page's colour: a border there, or it read as bold text beside "Apps you can open:".
          className="tap-target max-md:min-h-8 flex items-center gap-1.5 px-3 py-1 bg-accent text-on-accent rounded-full text-xs font-bold hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] transition-colors cursor-pointer max-w-full min-w-0"
          title={t("chat.services.openTheirs", { service: isolate(service.name ?? service.id) })}>
          <svg aria-hidden="true" className="shrink-0" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" /><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" /></svg>
          <span data-testid="open-service-name" className="truncate" dir="auto">{service.name ?? service.id}</span>
        </button>
      ))}
      <button type="button" data-testid="grant-services" onClick={onManage} className="tap-target max-md:min-h-8 ms-auto flex items-center gap-1.5 text-[11px] text-text-muted hover:text-text-primary transition-colors cursor-pointer max-w-full"
        title={t("chat.services.manageHint")}>
        {granted.length === 1 ? t("chat.services.sharingOne") : granted.length > 0 ? t("chat.services.sharingMany", { count: granted.length }) : t("chat.services.shareOne")} · {t("chat.services.manage")}
      </button>
      {error && services.some((s) => s.id === error.id) && <Notice problem={error.problem} className="text-xs shrink-0 w-full" />}
    </div>
  );
}
