import { useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { automaticTransport, type PairedTransport } from "@ghostly/core";
import type { LinkView } from "@ghostly/browser/shared/types";
import { TransportIcon } from "./TransportIcon";
import { focus, transportName } from "../lib/connection";
import { liveTransport, namedReason, ownTransports, transportOptions } from "../lib/transportEvents";
import { useI18n } from "../contexts/I18nContext";
import { radioGroupKeys, radioTabStop } from "../lib/radioGroup";

/** A choice for the chat's connection: Automatic, a transport, or DHT only (WISP 400). */
export type ConnectionChoice = PairedTransport | "auto" | "dht";

/**
 * The chat's connection choices, in its connection panel, one short line each: Automatic, each transport, and DHT
 * only, which every app can choose (it travels as the DHT envelope's mode). The one chosen is checked; the one in use
 * carries "In use · N ms", since a chat set to WebRTC can be live over Iroh while Fallback is on. A transport this
 * app or the contact's lacks is listed, off, with the reason in its tooltip (and under its name on a phone). Choosing a transport moves the live
 * session without reconnecting, and one that cannot connect yet is waited for (WISP 100); choosing one while on DHT
 * only leaves it. The choice is kept for the next reconnect. `onChoose` is only asked for a change.
 *
 * `dhtBlocked`: why DHT only cannot be chosen now (a call on in the chat: its hang-up crosses the live link DHT only
 * closes). The option is off and says so on screen, at every width.
 *
 * `relayOnly`: "Hide my IP from contacts" is on, which is why the Desktop's own Iroh and HyperDHT are off.
 *
 * `live`: the chat is live as its connection says (the device online, an extension tab's peer there, the link open).
 * Only then is a row "In use": from the link alone, a session the network had not dropped yet, or a tab that lost its
 * peer, kept "In use · 40 ms" under a panel that said Offline or Connecting.
 */
export function TransportOptions({ link, live, disabled = false, dhtBlocked, relayOnly = false, onChoose }: {
  link: LinkView; live: boolean; disabled?: boolean; dhtBlocked?: string; relayOnly?: boolean; onChoose(choice: ConnectionChoice): void;
}) {
  const { t } = useI18n();
  const group = useRef<HTMLDivElement>(null), dhtRow = useRef<HTMLButtonElement>(null), dhtFocused = useRef(false), autoFocused = useRef(false);
  const options = transportOptions(link, t, relayOnly);
  const own = ownTransports(link), local = options.filter(o => own.includes(o.transport));
  // One transport in this app (web, the extension): nothing to choose between, only to know why.
  const single = local.length <= 1;
  const dht = link.deliveryMode === "dht";
  const current = liveTransport(link), automatic = link.transportAutomatic ?? link.preferredTransport === undefined;
  const peerDht = link.dhtDelivery?.peerMode === "dht";
  const dhtOff = !dht ? dhtBlocked : undefined;
  const toTabStop = () => group.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus({ preventScroll: true });
  // DHT only turned off under the focus (a call rang in meanwhile): a browser drops the focus to the page, and Tab
  // and Escape leave the panel. It goes to the group's Tab stop instead.
  useLayoutEffect(() => {
    if (!dhtOff || !dhtFocused.current) return;
    dhtFocused.current = false;
    const active = document.activeElement;
    if (active === dhtRow.current || !active || active === document.body) toTabStop();
  }, [dhtOff]);
  // Automatic chosen out of DHT only with a native transport out of reach (the web, Iroh's relay down): this app now
  // runs one transport, so the Automatic row goes from under the focus. The same: the Tab stop, the one now checked.
  useLayoutEffect(() => {
    if (!single || !autoFocused.current) return;
    autoFocused.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) toTabStop();
  }, [single]);
  // Iroh where this app runs it, else WebRTC, else HyperDHT; WebRTC first with Fallback off (`automaticTransport`).
  const automaticHint = t("connection.option.automaticFirst", { transport: transportName(automaticTransport(own, link.transportFallback ?? true)) });
  function choose(choice: ConnectionChoice) {
    // A single transport here: choosing it means leaving DHT only, back to the app's rule.
    if (single && choice !== "dht") choice = "auto";
    // Already so: nothing to ask the engine.
    const already = choice === "dht" ? dht : !dht && (choice === "auto" ? automatic : !automatic && link.preferredTransport === choice && current === choice);
    if (!already) onChoose(choice);
  }
  // In the order shown: Automatic (with a choice to make), each transport, DHT only. One of them is the group's Tab stop.
  const rows = [
    ...(single ? [] : [{ checked: automatic && !dht, disabled }]),
    ...options.map(o => ({ checked: !dht && (single ? o.available : !automatic && link.preferredTransport === o.transport), disabled: disabled || !o.available })),
    { checked: dht, disabled: disabled || !!dhtOff },
  ];
  const stop = radioTabStop(rows), offset = single ? 0 : 1;
  const tabIndex = (row: number) => (row === stop ? 0 : -1);
  return (
    <div ref={group} role="radiogroup" aria-label={t("connection.option.group")} data-testid="transport-options" onKeyDown={radioGroupKeys}>
      {/* A browser that blurs a row as it goes says where to: nowhere (no `relatedTarget`) keeps the mark. */}
      {!single && <Option testId="connection-option-auto" {...rows[0]} tabIndex={tabIndex(0)} onClick={() => choose("auto")}
        onFocus={() => { autoFocused.current = true; }} onBlur={to => { if (to) autoFocused.current = false; }}
        icon={<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3" /><path d="M18 3v4h-4M6 21v-4h4" /></svg>}
        hint={automaticHint} label={t("connection.option.automatic")} />}
      {/* Every transport, what this app lacks too: off, and why. */}
      {options.map((o, i) => {
        const inUse = live && current === o.transport && o.available, waiting = link.transportWait?.transport === o.transport && !dht;
        const using = [t("connection.option.inUse"), ...(o.relayed ? [t("connection.relayed")] : []), ...(link.transportRttMs !== undefined ? [t("connection.ms", { ms: link.transportRttMs })] : [])].join(" · ");
        return <Option key={o.transport} testId={`connection-option-${o.transport.replace("/1", "")}`} icon={<TransportIcon transport={o.transport} />}
          {...rows[offset + i]} tabIndex={tabIndex(offset + i)} inUse={inUse}
          mark={inUse ? using : waiting && o.available ? t("connection.option.waiting") : undefined}
          off={!o.available ? o.reason : undefined} hint={!o.available ? o.reason : inUse ? using : waiting ? t("connection.option.chosenWaiting") : !automatic && link.preferredTransport === o.transport ? t("connection.option.chosenNotInUse") : o.relayed ? t("connection.option.throughRelay") : undefined}
          onClick={() => choose(o.transport)} label={transportName(o.transport)} />;
      })}
      <Option ref={dhtRow} testId="connection-option-dht" {...rows[rows.length - 1]} tabIndex={tabIndex(rows.length - 1)} onClick={() => choose("dht")} label={t("connection.dhtOnly")}
        onFocus={() => { dhtFocused.current = true; }} onBlur={() => { if (!dhtRow.current?.disabled) dhtFocused.current = false; }}
        icon={<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m3 7 9-4 9 4-9 4Z" /><path d="m3 12 9 4 9-4M3 17l9 4 9-4" /></svg>}
        off={dhtOff} offShown={!!dhtOff}
        hint={dhtOff ?? (peerDht && !dht ? t("connection.option.dhtContactChose") : dht ? t("connection.option.dhtOn") : t("connection.option.dhtOff"))} />
    </div>
  );
}

function Option({ ref, label, hint, off, offShown = false, mark, icon, checked, inUse = false, disabled, tabIndex, onClick, onFocus, onBlur, testId }: {
  ref?: Ref<HTMLButtonElement>; label: string; hint?: string; off?: string; offShown?: boolean; mark?: string; icon: ReactNode; checked: boolean; inUse?: boolean; disabled: boolean; tabIndex: number;
  onClick(): void; onFocus?(): void; onBlur?(to: Element | null): void; testId: string;
}) {
  return (
    // One line: the radio is what is chosen; the mark ("In use · 42 ms") is what carries the chat now, which may be
    // another row. The longer word on a row (why it is off, what it does) is its tooltip and accessible description;
    // on a narrow screen, with no hover to show a tooltip, why an option is off is a second line too (`offShown`: at
    // every width, for a reason that passes, as a call does).
    <button ref={ref} type="button" role="radio" aria-checked={checked} aria-label={label} aria-description={hint} disabled={disabled} tabIndex={tabIndex} data-testid={testId} data-in-use={inUse ? "" : undefined} onClick={onClick} onFocus={onFocus} onBlur={onBlur && (e => onBlur(e.relatedTarget))}
      title={hint ? namedReason(label, hint) : undefined}
      className={`flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1 text-start text-xs transition-colors enabled:hover:bg-surface-hover focus-visible:bg-surface-hover ${focus} disabled:cursor-default max-md:min-h-11 ${checked ? "text-text-primary" : "text-text-secondary"} ${disabled && !checked ? "opacity-60" : ""}`}>
      <span aria-hidden="true" className={`flex shrink-0 ${checked ? "text-accent" : ""}`}>{icon}</span>
      {/* The name never shrinks for a mark: the mark goes beside it while its longest word fits there, else under it,
          as an off option's reason does (a long "In use · 13 ms" in Arabic at a larger text size). Sharing one line cut
          the name to "W…", and in Arabic at 200% to "…RTC". No min-w-0 on the mark: its longest word is what decides
          the line, or it would stay beside the name and spill toward it. */}
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5">
        <span className={`flex min-w-0 max-w-full flex-col ${mark ? "shrink-0" : "flex-1"}`}>
          <span className="truncate">{label}</span>
          {off && <span aria-hidden="true" className={`text-[11px] text-text-muted ${offShown ? "" : "md:hidden"}`}>{off}</span>}
        </span>
        {mark && <span data-testid={`${testId}-mark`} className={`flex flex-1 items-center justify-end gap-1 text-end text-[11px] ${inUse ? "text-accent" : "text-text-muted"}`}>
          {inUse && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />}{mark}
        </span>}
      </span>
      <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${checked ? "border-accent" : "border-border"}`}>
        {checked && <span className="h-2 w-2 rounded-full bg-accent forced-colors:forced-color-adjust-none forced-colors:bg-[color:Highlight]" />}
      </span>
    </button>
  );
}
