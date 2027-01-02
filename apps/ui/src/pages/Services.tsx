import { useEffect, useId, useRef, useState } from "react";
import { usePlatformValue } from "../hooks/useServicesPlatform";
import { useEngineValue } from "../lib/engineState";
import { useStoredSessions } from "../hooks/useStoredSessions";
import { listShownSessions } from "../lib/storage";
import { sameValue } from "../lib/sameValue";
import { contactTag, publicKeyLabel } from "../lib/publicKeyLabel";
import { servicesPlatform, type SharedService } from "../lib/platform";
import { Block, Button, Notice, Row, Section, Switch, SwitchLook, input } from "../components/wallet/ui";
import { ButtonGroup, FieldGrid, Page } from "../components/layout";
import { externalLinkProps } from "../lib/externalLink";
import { useToast } from "../hooks/useToast";
import { useFocusLanding } from "../hooks/useFocusLanding";
import { Toast } from "../components/ui/Toast";
import { SecretGuardDialog } from "../components/SecretGuardDialog";
import { findSecret, type SecretFinding } from "../lib/parse/secrets";
import { useI18n, type Translate } from "../contexts/I18nContext";
import { draftDirection } from "../lib/documentLanguage";
import { problemLine, problemText, type Problem } from "../lib/problemText";
const GLOBE = <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>;

/**
 * The chats' keys and names, through the page's one cache of the stored chats: a chat's stored copy, messages and all,
 * is parsed only when it changed, not on every draw.
 */
const storedContacts = () => listShownSessions().map((s) => ({ key: s.peerPubKeyB64, label: s.label, nick: s.nick }));

/** Everyone this device has a chat with, by the key services are granted to. */
function useContacts() {
  const { t } = useI18n();
  return useStoredSessions(storedContacts, sameValue).map((s) => ({ key: s.key, name: s.label || s.nick || t("common.unnamedContact", { key: contactTag(s.key) }), short: publicKeyLabel(s.key) }));
}

/** What the page shows of the platform: drawn again when that changes, not on every engine state. */
const shown = () => servicesPlatform && {
  online: servicesPlatform.isOnline(),
  services: servicesPlatform.getSharedServices(),
  canShare: servicesPlatform.features.shareLocalServices,
};

/**
 * Where the focus goes once Share, Cancel or Remove took away the control that had it. `sharing`: Share is running (the
 * apps there before it); `shared`: it closed the form, and the new app's card can come a draw later.
 */
type Landing =
  | { sharing: ReadonlySet<string> }
  | { shared: ReadonlySet<string> }
  | { cancelled: true }
  | { removed: SharedService; next: string | null };

const ADD = "[data-testid=add-service]";
const cardOf = (id: string) => `[data-testid=service-item][data-id="${CSS.escape(id)}"]`;

/** The element `landing` waits for, once it is there to take the focus, and what the page says then. */
function landingGoal(landing: Landing | null, services: readonly SharedService[], t: Translate): { selector: string; said?: string } | null {
  if (!landing || "sharing" in landing) return null;
  if ("cancelled" in landing) return { selector: ADD };
  if ("shared" in landing) {
    const added = services.find((s) => !landing.shared.has(s.id));
    return added ? { selector: cardOf(added.id), said: t("services.added", { app: added.name }) } : null;
  }
  if (services.some((s) => s.id === landing.removed.id)) return null;
  const next = landing.next;
  return { selector: next && services.some((s) => s.id === next) ? cardOf(next) : ADD, said: t("services.removed", { app: landing.removed.name }) };
}

/**
 * Services, as a page beside the chat list like Settings and the wallet: the local web apps this
 * device shares and exactly who can reach each one, and the apps contacts share back.
 */
export function Services() {
  const platform = servicesPlatform;
  const { t } = useI18n();
  const contacts = useContacts();
  const view = usePlatformValue(shown);
  // The apps each listed contact shares back.
  const theirApps = usePlatformValue(() => contacts.map((c) => (servicesPlatform?.getPeer(c.key)?.services ?? []).filter((s) => s.type === "http")));
  const [adding, showForm] = useState(false);
  const [name, setName] = useState(""), [target, setTarget] = useState("");
  // Share, Cancel and Remove take away the control that had the focus: it goes to the app just shared, back to "Share a
  // local service", or to the next app, and the page's card says what was added or removed.
  const notice = useToast();
  const [landing, setLanding] = useState<Landing | null>(null);
  const goal = landingGoal(landing, view?.services ?? [], t);
  useFocusLanding(goal?.selector ?? null, () => {
    setLanding(null);
    if (goal?.said) notice.show(goal.said, { tone: "success" });
  });
  // Share closes the form only once the app is added: a close while it runs is that, not a Cancel.
  const setAdding = (open: boolean) => {
    showForm(open);
    if (!open) setLanding((was) => (was && "sharing" in was ? { shared: was.sharing } : { cancelled: true }));
  };
  const [error, setError] = useState("");
  // Said as a notice: a refusal's why (Hide my IP's) is behind its ⓘ. Kept by the contact and app it is about, and shown
  // only while that app is listed: not once the contact went offline, or came back with another app.
  const [openError, setOpenError] = useState<{ contact: string; id: string; problem: Problem } | null>(null);
  // Share waits on the host's permission (Chrome's prompt, Desktop's dialog): pressed again meanwhile, it added the app twice.
  const sharing = useRef(false);
  const [busy, setBusy] = useState(false);
  // Counted up once a card's Allow or Share asked for its address: every card reads its own again, as the address one
  // allowed may be another app's too.
  const [accessAsked, setAccessAsked] = useState(0);
  // A name that looks like a secret asks first, as a new group's does: every contact the app is shared with reads it.
  const [secret, setSecret] = useState<SecretFinding | null>(null);
  if (!platform || !view) return null;

  const { online, services, canShare } = view;
  const fromContacts = contacts
    .map((c, i) => ({ ...c, apps: theirApps[i] ?? [] }))
    .filter((c) => c.apps.length > 0);

  const share = async () => {
    if (sharing.current) return;
    sharing.current = true;
    setBusy(true);
    setError("");
    try { await platform.shareService(name, target); setName(""); setTarget(""); setAdding(false); }
    catch (e) { setError(problemLine(e, t)); }
    finally { sharing.current = false; setBusy(false); }
  };

  const shareThenLand = async (confirmed = false) => {
    const found = confirmed || sharing.current ? null : findSecret(name);
    if (found) { setSecret(found); return; }
    // A Share pressed again while one runs keeps the first one's apps.
    const mark = { sharing: new Set(services.map((s) => s.id)) };
    setLanding((was) => (was && "sharing" in was ? was : mark));
    await share();
    // Refused: the form stays open, with its error and the focus.
    setLanding((was) => (was === mark ? null : was));
  };
  const remove = (service: SharedService, next: string | null) => {
    setLanding({ removed: service, next });
    void platform.removeService(service.id);
  };

  return (
    <Page title={t("tabs.services")} testId="my-services" overlay={<Toast toast={notice.toast} onDismiss={notice.dismiss} place="page" />} trailing={
      // Ghostly's own network switch: off, every chat goes offline. Where nothing can be shared (the web) it says so,
      // with a name that stays put, rather than a state and a hint about shares.
      <button type="button" role="switch" aria-checked={online} data-testid="online-toggle" onClick={() => void platform.setOnline(!online)}
        title={!online ? t("services.goOnline") : canShare ? t("services.goOffline") : t("services.offDisconnectsChats")}
        className={`tap-target flex items-center gap-2 rounded-full px-3 min-h-9 text-sm border transition-colors cursor-pointer ${online ? "border-accent/40 bg-accent/10 text-accent" : "border-border bg-surface-alt text-text-muted"}`}>
        {canShare ? <span aria-hidden="true" className={`w-2 h-2 rounded-full ${online ? "bg-accent" : "bg-gray-500"}`} /> : <SwitchLook checked={online} className="scale-75 -mx-1.5" />}
        <span>{canShare ? (online ? t("services.online") : t("services.offline")) : t("services.ghostlyOnline")}</span>
      </button>
    }>
      <Section title={t("services.yourApps")} testId="your-apps">
        {services.length === 0 && !adding && <Block><Notice>{canShare ? t("services.nothingShared") : t("services.needsApp")}</Notice></Block>}
        {services.map((service, i) => <ServiceCard key={service.id} service={service} online={online} contacts={contacts} accessAsked={accessAsked} onAccessAsked={() => setAccessAsked((n) => n + 1)} onRemove={() => remove(service, (services[i + 1] ?? services[i - 1])?.id ?? null)} />)}
        {canShare && (adding ? (
          <Block>
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void shareThenLand(); }}>
              <FieldGrid>
                <input data-testid="service-name" aria-label={t("services.nameLabel")} autoFocus value={name} dir={draftDirection(name)} onChange={(e) => setName(e.target.value)} placeholder={t("services.namePlaceholder")} maxLength={48} className={input} />
                <input data-testid="service-target" aria-label={t("services.targetLabel")} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="localhost:3400" className={`${input} font-mono`} />
              </FieldGrid>
              <Notice>{t("services.nobodyYet")}</Notice>
              {error && <Notice tone="error">{error}</Notice>}
              <ButtonGroup>
                <Button type="submit" variant="primary" data-testid="service-save" disabled={!name.trim() || !target.trim()} loading={busy}>{t("services.share")}</Button>
                <Button onClick={() => { setAdding(false); setError(""); }}>{t("common.cancel")}</Button>
              </ButtonGroup>
            </form>
            {secret && <SecretGuardDialog finding={secret} onCancel={() => setSecret(null)} onConfirm={() => { setSecret(null); void shareThenLand(true); }} />}
          </Block>
        ) : (
          <button data-testid="add-service" onClick={() => setAdding(true)} className="w-full flex items-center justify-center gap-2 px-4 py-3.5 text-sm text-text-secondary hover:text-accent hover:bg-surface-alt transition-colors cursor-pointer rounded-b-xl">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
            {t("services.shareLocal")}
          </button>
        ))}
      </Section>

      <Section title={t("services.fromContacts")} testId="contact-services">
        {fromContacts.length === 0
          ? <Block><Notice>{t("services.fromContactsEmpty")}</Notice></Block>
          : fromContacts.map((contact) => (
            <Row key={contact.key} label={contact.name} hint={<span className="font-mono">{contact.short}</span>}>
              {contact.apps.map((app) => {
                const appName = app.name ?? app.id;
                // The verb around the name ("Open {{app}}", "{{app}} を開く") stays whole; the name alone is cut.
                const [before, after = ""] = t("services.open", { app: "\u0000" }).split("\u0000");
                return (
                  // At most the row's width, the name cut with an ellipsis in its own direction: a 46-character name went
                  // 51 px past a 375 px phone's edge, its start cut off in Arabic. The whole label is in the title.
                  <Button key={app.id} variant="primary" data-testid="contact-service-open" title={t("services.open", { app: appName })}
                    className="flex items-center max-w-full min-w-0" onClick={() => {
                      setOpenError(null);
                      const failed = (problem: Problem) => setOpenError({ contact: contact.key, id: app.id, problem });
                      if (!platform.features.openServices) { failed({ tone: "error", title: t("services.openNeedsApp") }); return; }
                      platform.openService(contact.key, app.id).catch((e) => failed(problemText(e, t)));
                    }}>
                    {before && <span className="whitespace-pre">{before}</span>}
                    <span data-testid="contact-service-name" className="truncate" dir="auto">{appName}</span>
                    {after && <span className="whitespace-pre">{after}</span>}
                  </Button>
                );
              })}
            </Row>
          ))}
        {openError && fromContacts.some((c) => c.key === openError.contact && c.apps.some((a) => a.id === openError.id))
          && <Block><Notice problem={openError.problem} /></Block>}
        {/* On the web the tab keeps an opened app's cookies (WISP 701): an app that reads one in its script, or sets
            one there for its server, fails there and works on Desktop. Said before the person finds out at a sign-in. */}
        {fromContacts.length > 0 && platform.features.appCookiesInPage
          && <Block><Notice testId="contact-services-cookies">{t("services.webCookies")}</Notice></Block>}
      </Section>
    </Page>
  );
}

function ServiceCard({ service, online, contacts, accessAsked, onAccessAsked, onRemove }: { service: SharedService; online: boolean; contacts: { key: string; name: string; short: string }[]; accessAsked: number; onAccessAsked: () => void; onRemove: () => void }) {
  const platform = servicesPlatform!;
  const { t } = useI18n();
  const [showPeople, setShowPeople] = useState(false);
  // Remove asks first, as an app store's Remove does: contacts may be using the app. The question takes the place of
  // the button, the focus goes to its Cancel, and Cancel or Escape gives it back to Remove.
  const [asking, setAsking] = useState(false), [asked, setAsked] = useState(false);
  // An address not yet allowed on this device (one that came with a restored or moved profile): its contacts are
  // refused until the person allows it here, from this click. Asked again when Share turns on or off: taking back
  // Chrome's site access turns the app off, and the card mounted before it would say "Shared" once it is on again.
  // And once any card asked (`accessAsked`): another app at the same address is allowed by that click too.
  const [needsAccess, setNeedsAccess] = useState(false);
  // A no in the browser's question, said where Allow was pressed: dropped, it left the same card and nothing said.
  const [refused, setRefused] = useState<Problem | null>(null);
  // Share on asks for the address as Allow does: a no there (or a refused turn) is said under the card while the app is
  // not yet as the switch was pressed. Dropped, the switch stayed as it was and nothing said why.
  const [notTurned, setNotTurned] = useState<{ on: boolean; problem: Problem } | null>(null);
  // Once the app is as the switch asked (turned there from anywhere), that turn's no is done: kept, it came back when
  // the app was turned on and off again outside this card.
  useEffect(() => { setNotTurned(null); }, [service.enabled]);
  const accessId = useId();
  // A grant the engine refused (that contact already has as many apps as it can see): said under its switch.
  const [notGranted, setNotGranted] = useState<{ contact: string; problem: Problem } | null>(null);
  useEffect(() => {
    let live = true;
    void platform.localAccessNeeded?.(service.target).then((needed) => { if (live) setNeedsAccess(needed); }, () => {});
    return () => { live = false; };
  }, [platform, service.target, service.enabled, accessAsked]);
  const granted = service.sharedWith ?? [];
  // A contact blocked here reaches none of the apps shared with it (the engine neither tells nor serves it): its grant
  // is kept for an unblock, but it is not counted among those the app is shared with.
  const blocked = useEngineValue((state) => state?.settings.blockedContacts ?? []);
  const reached = granted.filter((key) => !blocked.includes(key)).length;
  const shared = service.enabled && online && reached > 0 && !needsAccess;
  const status = needsAccess ? t("services.status.needsAccess", { app: service.name })
    : shared ? (reached === 1 ? t("services.status.sharedOne") : t("services.status.sharedCount", { count: reached }))
    : !service.enabled ? t("services.status.stopped")
    : reached === 0 ? t("services.status.notShared")
    : t("services.status.offline");
  const href = /^https?:\/\//.test(service.target) ? service.target : `http://${service.target}`;
  // What Allow asks the browser for: the whole host, as the extension's permission takes it, not only this port.
  const host = (() => { try { return new URL(href).hostname; } catch { return service.target; } })();
  // One no per card, from the latest ask: Allow takes the switch's away (and the switch Allow's), or the two stacked
  // with the same words, and the switch's still said to choose Allow once Allow was granted.
  const allow = () => {
    setRefused(null);
    setNotTurned(null);
    void platform.allowLocalAccess?.(service.target).catch((e) => setRefused(problemText(e, t))).finally(onAccessAsked);
  };
  return (
    // The card itself takes the focus once it is added, or once the one before it is removed: a screen reader says its name.
    <div data-testid="service-item" data-id={service.id} role="group" aria-label={service.name} tabIndex={-1}
      className="focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent">
      <Row leading={<span className={`grid place-items-center w-10 h-10 rounded-xl ${shared ? "bg-accent/15 text-accent" : "bg-surface-alt text-text-muted"}`}>{GLOBE}</span>}
        label={<>
          {/* Each in its own direction, on the box that cuts it and as wide as its words, as a contact's app below: in
              Arabic a Latin name or address keeps its start, and a short one stays at the line's start. */}
          <p className="font-medium"><span dir="auto" className="inline-block max-w-full truncate align-top">{service.name}</span></p>
          <a {...externalLinkProps(href)} title={service.target} dir="auto" className="inline-block max-w-full align-top text-xs font-mono text-text-muted hover:text-accent truncate">{service.target.replace(/^https?:\/\//, "")}</a>
        </>}
        hint={<span className={`flex flex-wrap items-center gap-x-1.5 mt-0.5 ${shared ? "text-accent" : "text-text-muted"}`}>
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${shared ? "bg-accent" : "bg-gray-500"}`} /><span id={`${accessId}-status`}>{status}</span>
          {service.requests > 0 && <span className="text-text-muted">{t("services.requestCount", { count: service.requests })}</span>}
          {needsAccess && <span id={`${accessId}-next`} className="basis-full">{t("services.allowNext", { host })}</span>}
        </span>}>
          {needsAccess && <Button variant="primary" data-testid="service-allow" aria-label={t("services.allowNamed", { app: service.name })} aria-describedby={`${accessId}-status ${accessId}-next`} onClick={allow}>{t("settings.media.allow")}</Button>}
          <Button onClick={() => setShowPeople(!showPeople)} data-testid="service-people" aria-expanded={showPeople}>{showPeople ? t("services.peopleDone") : t("services.people")}</Button>
          <Switch label={t("services.shareNamed", { app: service.name })} testId="service-sharing" checked={service.enabled} onChange={(on) => {
            setNotTurned(null);
            setRefused(null);
            void platform.setServiceEnabled(service.id, on).catch((e) => setNotTurned({ on, problem: problemText(e, t) })).finally(onAccessAsked);
          }} />
          {!asking && <button type="button" aria-label={t("services.removeNamed", { app: service.name })} title={t("services.remove")} autoFocus={asked} onClick={() => { setAsking(true); setAsked(true); }} className="grid place-items-center w-10 h-10 rounded-lg text-text-muted hover:text-danger hover:bg-surface-alt transition-colors cursor-pointer">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></svg>
          </button>}
      </Row>
      {needsAccess && refused && <Notice problem={refused} testId="service-allow-problem" className="mx-4 mb-4 text-xs" />}
      {notTurned && notTurned.on !== service.enabled && <Notice problem={notTurned.problem} testId="service-sharing-problem" className="mx-4 mb-4 text-xs" />}
      {asking && (
        <div role="group" aria-label={t("services.removeTitle", { app: service.name })} data-testid="service-remove-question" className="mx-4 mb-4 space-y-2"
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setAsking(false); } }}>
          <p dir="auto" className="text-sm text-text-primary [overflow-wrap:anywhere]">{t("services.removeTitle", { app: service.name })}</p>
          <p className="text-xs text-text-secondary">{t("services.removeText")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button autoFocus onClick={() => setAsking(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" data-testid="service-remove-confirm" onClick={onRemove}>{t("services.remove")}</Button>
          </div>
        </div>
      )}
      {showPeople && (
        <div className="mx-4 mb-4 rounded-xl bg-surface-alt divide-y divide-border" data-testid="service-grants">
          {contacts.length === 0 && <p className="px-4 py-3 text-xs text-text-muted">{t("services.noContacts")}</p>}
          {contacts.map((c) => {
            const on = granted.includes(c.key);
            return (
              <div key={c.key} className="px-4 py-2.5 space-y-2" data-testid="service-grant">
                <div className="flex items-center gap-3 min-h-7">
                  <div className="min-w-0 flex-1 flex flex-col items-start"><p dir="auto" className="max-w-full text-sm text-text-primary truncate">{c.name}</p><p dir="auto" className="max-w-full text-[11px] text-text-muted font-mono truncate">{c.short}</p>
                    {blocked.includes(c.key) && <p id={`${accessId}-blocked-${c.key}`} data-testid="service-grant-blocked" className="text-[11px] text-text-muted">{t("services.blockedContact")}</p>}</div>
                  <Switch label={t("services.letReach", { contact: c.name, app: service.name })} checked={on} describedBy={blocked.includes(c.key) ? `${accessId}-blocked-${c.key}` : undefined} onChange={(next) => {
                    setNotGranted(null);
                    platform.setServiceShared(service.id, c.key, next).catch((e) => setNotGranted({ contact: c.key, problem: problemText(e, t) }));
                  }} />
                </div>
                {notGranted?.contact === c.key && <Notice problem={notGranted.problem} testId="service-grant-problem" />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
