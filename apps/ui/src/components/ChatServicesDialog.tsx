import { useRef, useState } from "react";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { useServicesPlatform } from "../hooks/useServicesPlatform";
import { Notice, Switch } from "./wallet/ui";
import { problemText, type Problem } from "../lib/problemText";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { servicesUnavailable } from "../lib/servicesAvailability";
import { useI18n } from "../contexts/I18nContext";
import { fillNames } from "../lib/fillNodes";
import { isolate } from "../lib/ownStatus";

const GLOBE = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>;

/**
 * Which of your web apps this one contact can reach, chosen in the chat itself, and the apps the
 * contact lets you open. Apps are added on the Services page; granting happens per contact.
 */
export function ChatServicesDialog({ peerPubKey, name, onClose }: { peerPubKey: string; name: string; onClose: () => void }) {
  const platform = useServicesPlatform();
  const nav = useAppNavigation();
  const { t } = useI18n();
  const backdrop = useBackdropDismiss(onClose);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [refused, setRefused] = useState<{ id: string; problem: Problem } | null>(null);
  // A grant the engine refused (this contact already has as many apps as it can see): said under the app's switch.
  const [notGranted, setNotGranted] = useState<{ id: string; problem: Problem } | null>(null);
  useDialogFocus(dialogRef, onClose);
  if (!platform) return null;
  const online = platform.isOnline();
  const mine = platform.features.shareLocalServices ? platform.getSharedServices() : [];
  const peer = platform.getPeer(peerPubKey);
  const theirs = (peer?.services ?? []).filter((s) => s.type === "http");
  const unavailable = servicesUnavailable(peer, name, t);
  // Padded clear of the notch, the home bar and the sides, as Set status is (StatusPicker.tsx).
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 animate-fade-in" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="chat-services-title" data-testid="chat-services" className="focus:outline-none w-full max-w-md bg-panel-header border border-border rounded-2xl shadow-2xl p-5 space-y-4 max-h-[min(85dvh,100%)] overflow-y-auto">
        <div>
          <h2 id="chat-services-title" className="text-lg font-medium text-text-primary">{fillNames(t("chat.services.titleShared"), { name })}</h2>
          <p className="text-xs text-text-muted mt-1">{fillNames(t("chat.services.pick"), { name })}</p>
          {unavailable && <p data-testid="chat-services-unavailable" className="text-xs text-text-secondary mt-2">{unavailable}</p>}
        </div>

        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-accent uppercase tracking-wide">{t("chat.services.yours")}</h3>
          <div className="bg-surface rounded-xl divide-y divide-border">
            {!platform.features.shareLocalServices ? (
              <p className="px-4 py-3 text-xs text-text-muted">{t("chat.services.needsApp")}</p>
            ) : mine.length === 0 ? (
              <p className="px-4 py-3 text-xs text-text-muted">{t("chat.services.none")}</p>
            ) : mine.map((service) => {
              const on = service.sharedWith?.includes(peerPubKey) ?? false;
              const note = !service.enabled ? t("chat.services.paused") : !online ? t("connection.state.offline") : on ? t("chat.services.shared") : t("chat.services.notShared");
              return (
                <div key={service.id} className="px-4 py-3 space-y-2" data-testid="chat-service-grant">
                  <div className="flex items-center gap-3">
                    <span className={`shrink-0 grid place-items-center w-9 h-9 rounded-lg ${on && service.enabled ? "bg-accent/15 text-accent" : "bg-surface-alt text-text-muted"}`}>{GLOBE}</span>
                    {/* Name and address in their own direction, each as wide as its words: in Arabic a Latin one keeps its start. */}
                    <div className="min-w-0 flex-1 flex flex-col items-start">
                      <p dir="auto" className="max-w-full text-sm text-text-primary truncate">{service.name}</p>
                      <p dir="auto" className="max-w-full text-[11px] text-text-muted font-mono truncate">{service.target.replace(/^https?:\/\//, "")}</p>
                      <p className="text-[11px] text-text-secondary">{note}</p>
                    </div>
                    <Switch label={t("chat.services.let", { name: isolate(name), service: isolate(service.name) })} testId="chat-service-toggle" checked={on} onChange={(next) => {
                      setNotGranted(null);
                      platform.setServiceShared(service.id, peerPubKey, next).catch((e) => setNotGranted({ id: service.id, problem: problemText(e, t) }));
                    }} />
                  </div>
                  {notGranted?.id === service.id && <Notice problem={notGranted.problem} testId="chat-service-grant-problem" />}
                </div>
              );
            })}
            {platform.features.shareLocalServices && (
              <button type="button" onClick={() => { onClose(); nav.open("/services"); }} className="w-full px-4 py-3 text-sm text-text-secondary hover:text-accent hover:bg-surface-alt text-start cursor-pointer rounded-b-xl">
                {t("chat.services.add")}
              </button>
            )}
          </div>
        </section>

        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-accent uppercase tracking-wide">{fillNames(t("chat.services.from"), { name })}</h3>
          <div className="bg-surface rounded-xl divide-y divide-border">
            {theirs.length === 0 ? <p className="px-4 py-3 text-xs text-text-muted">{t("chat.services.nothing")}</p>
              : theirs.map((service) => (
                <div key={service.id} data-testid="chat-service-from" className="px-4 py-3 space-y-2">
                  <div className="flex items-center gap-3">
                    <span className="shrink-0 grid place-items-center w-9 h-9 rounded-lg bg-accent/15 text-accent">{GLOBE}</span>
                    <p className="flex-1 min-w-0 flex"><span dir="auto" className="min-w-0 text-sm text-text-primary truncate">{service.name ?? service.id}</span></p>
                    {platform.features.openServices
                      // Named with its app: a screen reader reaching each by Tab heard only "Open", whichever app it opens.
                      ? <button type="button" data-testid="chat-service-open" aria-label={t("chat.services.openTheirs", { service: isolate(service.name ?? service.id) })} onClick={() => {
                        setRefused(null);
                        // A refusal (a call on screen on the web, a window Desktop could not open) is said under its app.
                        platform.openService(peerPubKey, service.id).catch((e) => setRefused({ id: service.id, problem: problemText(e, t) }));
                      }}
                        className="px-4 py-2 max-md:min-h-11 rounded-lg text-sm font-semibold bg-accent text-on-accent hover:bg-accent-hover forced-colors:border forced-colors:border-[color:ButtonText] cursor-pointer">{t("chat.services.open")}</button>
                      : <span className="text-[11px] text-text-muted text-end">{t("chat.services.openElsewhere")}</span>}
                  </div>
                  {refused?.id === service.id && <Notice problem={refused.problem} testId="chat-service-problem" />}
                </div>
              ))}
          </div>
        </section>

        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="px-4 py-2 max-md:min-h-11 rounded-lg text-sm bg-surface-alt text-text-primary border border-border hover:bg-surface-hover cursor-pointer">{t("chat.services.done")}</button>
        </div>
      </div>
    </div>
  );
}
