import { useContext } from "react";
import { providerOf } from "../../lib/identities";
import { providerIcon } from "./ProviderIcons";
import { StatusPillWraps } from "./StatusPillWraps";

/**
 * An identity provider's mark on a tile (ProviderIcons.tsx); anything unknown gets a key (self-custodied) or
 * a badge (attested). `subject` lets an "Account at a provider" proof show Google's, Apple's… mark.
 */
export function ProviderMark({ provider, subject, small = false }: { provider: string; subject?: string; small?: boolean }) {
  const icon = providerIcon(provider, subject);
  const box = small ? "h-5 w-5 rounded-md" : "h-10 w-10 rounded-xl";
  // forced-color-adjust-none: in a forced-colours (high-contrast) mode the tile keeps its colour, so a white mark stays visible.
  if (icon) return <span aria-hidden="true" data-icon={icon.key} className={`inline-flex shrink-0 items-center justify-center overflow-hidden forced-color-adjust-none ${box} ${icon.tile}`}>{icon.mark(Math.round((small ? 20 : 40) * (icon.fill ?? 0.6)))}</span>;
  const attested = providerOf(provider)?.category === "provider-attested";
  return (
    <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center ${box} bg-surface-alt text-text-secondary border border-border`}>
      <svg width={small ? 12 : 20} height={small ? 12 : 20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {attested ? <><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><path d="m9 12 2 2 4-4" /></>
          : <><circle cx="7.5" cy="15.5" r="5.5" /><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3" /></>}
      </svg>
    </span>
  );
}

/**
 * A small pill: "Verified" in the accent colour with a tick, a warning (expiring soon) in amber, anything else muted.
 * Muted is a muted tint with secondary words: muted words on it read under 4.5:1 over a sheet in the light themes.
 */
export function StatusPill({ children, ok = false, warn = false, onSentBubble = false, testId }: { children: React.ReactNode; ok?: boolean; warn?: boolean; onSentBubble?: boolean; testId?: string }) {
  const tone = ok ? "bg-accent/10 text-accent" : warn ? "bg-amber-500/15 text-warn-ink" : "bg-text-muted/10 text-text-secondary";
  const wraps = useContext(StatusPillWraps);
  const fit = wraps ? "max-w-full whitespace-normal rounded-lg [overflow-wrap:anywhere]" : "shrink-0 whitespace-nowrap rounded-full";
  return (
    <span data-testid={testId} data-on-sent-bubble={onSentBubble || undefined} className={`inline-flex items-center gap-1 ${fit} px-2 py-0.5 text-[11px] font-medium ${onSentBubble ? sentBubbleTone(tone) : tone}`}>
      {ok && <svg aria-hidden="true" className="shrink-0" width="11" height="11" viewBox="0 0 16 16" fill="none"><path d="m3 8 3 3 7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
      {/* Wrapping, the words are one flex item: "Proved by " and the name's <bdi> as two would each be squeezed into
          its own column ("Prov/ed/by" beside the name). */}
      {wraps ? <span className="min-w-0">{children}</span> : children}
    </span>
  );
}

/**
 * The pill inside a card on my own message: the card is a 5 % tint of the words' colour over the sent bubble's (dark
 * green, teal or violet in the dark themes), where the accent, amber and grey words read at 2.7-4.2:1. There they take
 * the bubble's own text colour, 5.3:1 or more on each tint in every theme; the tint and the tick still say which pill
 * it is. Only the words' colour changes, so `tone` stays the one place each pill's tint and colour are named.
 */
function sentBubbleTone(tone: string) { return tone.replace(/ text-[\w-]+$/, " text-text-primary"); }
