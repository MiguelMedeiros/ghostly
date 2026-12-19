import { Fragment, useEffect, useRef, useState, type RefObject } from "react";
import { QUICK_REACTIONS, reactionEmoji } from "@ghostly/core";
import { useI18n } from "../../contexts/I18nContext";
import { Menu } from "../Menu";
import { EmojiTab } from "../composer/EmojiTab";
import { SmileIcon } from "../composer/icons";
import type { ReactionChip } from "../../lib/reactions";
import { touchOnly } from "../../lib/touchOnly";
import { listParts, listText } from "../../lib/listText";

/*
 * Reactions to a message (WISP 400 § Reactions), as the chat shows them: a quick bar of six and "+" for any emoji,
 * and chips under the bubble, one per emoji, with who reacted.
 */

/** How long a pointer rests on a chip before its names show; a touch held this long shows them instead of a toggle. */
const WHO_DELAY = 300, WHO_PRESS = 450;

/** What a reaction carries: the + panel offers only these (a kiss with a skin tone is past its 32 bytes). */
const isReaction = (emoji: string) => reactionEmoji(emoji) !== null;

/**
 * The chips under a bubble. A click on mine takes it back; on another's emoji, reacts with the same. The names show
 * on hover, on focus, or on a long press (whose click is then not a toggle). Mine is marked by the accent's edge and
 * tint, which forced colors (Windows Contrast themes) replace with the page's: there it is filled with Highlight, as
 * the quick bar's chosen emoji is, or it looked like everyone else's. Not adjusted there, or the browser draws a square
 * of the page's colour behind the emoji (its backplate for text on a fill) and hides it. Its keyboard focus (a Highlight
 * outline, index.css) stands 2px off the fill there, or the two were one; a hover keeps the fill.
 * Under a thumb (`touch:`, where `.tap-target` grows: a phone, a tablet) a chip is a thumb's 44 × 44 px where a tap
 * lands (centred on a 36 × 32 px chip at least) and those areas only meet: 8 px between chips, 12 px between wrapped
 * rows, and the row 8 px under the bubble instead of over its edge (6 px left the areas' top on the bubble's last
 * pixel), so a tap aimed at one chip never toggles its neighbour, nor one a few px low the bubble's.
 */
export function ReactionChips({ chips, onReact, align }: { chips: ReactionChip[]; onReact?: (emoji: string) => void; align: "start" | "end" }) {
  const { t } = useI18n();
  const [who, setWho] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!chips.length) return null;
  const later = (emoji: string, ms: number, then?: () => void) => { clearTimeout(timer.current); timer.current = setTimeout(() => { then?.(); setWho(emoji); }, ms); };
  const hide = () => { clearTimeout(timer.current); setWho(null); };
  return (
    <div data-testid="reaction-chips" className={`relative flex flex-wrap gap-1 mt-[-6px] mb-1 z-[1] touch:gap-x-2 touch:gap-y-3 touch:mt-2 touch:mb-1.5 ${align === "end" ? "justify-end" : "justify-start"}`}>
      {chips.map(chip => {
        const label = t("chat.reactions.chipLabel", { emoji: chip.emoji, names: listText(chip.who, t) });
        return (
          <span key={chip.emoji} className="relative">
            <button type="button" data-testid="reaction-chip" data-emoji={chip.emoji} data-mine={chip.mine || undefined} aria-pressed={chip.mine} aria-label={label}
              disabled={!onReact}
              onPointerEnter={e => { if (e.pointerType === "mouse") later(chip.emoji, WHO_DELAY); }}
              onPointerLeave={e => { if (e.pointerType === "mouse") hide(); }}
              onPointerDown={e => { if (e.pointerType !== "mouse") { held.current = false; later(chip.emoji, WHO_PRESS, () => { held.current = true; }); } }}
              onPointerUp={e => { if (e.pointerType !== "mouse") clearTimeout(timer.current); }}
              onFocus={e => { try { if (e.currentTarget.matches(":focus-visible")) setWho(chip.emoji); } catch { setWho(chip.emoji); } }}
              onBlur={hide}
              onContextMenu={e => { if (held.current) e.preventDefault(); }}
              onClick={e => {
                // A long press showed the names: that is all it did.
                if (held.current) { held.current = false; e.preventDefault(); return; }
                hide();
                onReact?.(chip.mine ? "" : chip.emoji);
              }}
              className={`tap-target inline-flex items-center gap-1 h-6 px-1.5 touch:h-8 touch:min-w-9 touch:justify-center rounded-full border text-[13px] leading-none shadow-sm transition-colors cursor-pointer disabled:cursor-default ${
                chip.mine ? "border-accent bg-accent/20 text-text-primary forced-colors:forced-color-adjust-none forced-colors:border-[color:Highlight] forced-colors:bg-[color:Highlight] forced-colors:text-[color:HighlightText] forced-colors:focus-visible:outline-offset-2" : "border-border bg-surface-alt text-text-secondary hover:bg-surface-hover"}`}>
              <span aria-hidden="true">{chip.emoji}</span>
              {chip.count > 1 && <span data-testid="reaction-count" aria-hidden="true" className="chat-text-tag tabular-nums">{chip.count}</span>}
            </button>
            {who === chip.emoji && (
              <span role="tooltip" data-testid="reaction-who" className={`absolute bottom-full mb-1 z-20 w-max max-w-[14rem] rounded-md border border-border bg-surface-alt px-2 py-1 text-xs text-text-primary shadow-lg whitespace-normal ${align === "end" ? "end-0" : "start-0"}`}>
                <span aria-hidden="true" className="me-1">{chip.emoji}</span>
                {/* Each name in its own direction: "Bob!" in an Arabic list is not "!Bob". */}
                {listParts(chip.who, t).map((part, i) => part.item ? <bdi key={i}>{part.text}</bdi> : <Fragment key={i}>{part.text}</Fragment>)}
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}

/** React, beside a message, for a pointer: shown while the message is hovered or the button has the focus. */
export function ReactAction({ onOpen, anchorRef, open }: { onOpen: () => void; anchorRef: RefObject<HTMLSpanElement | null>; open: boolean }) {
  const { t } = useI18n();
  return (
    <span ref={anchorRef} className="self-center shrink-0 relative max-md:hidden">
      <button type="button" data-testid="message-react-action" onClick={onOpen} title={t("chat.reactions.react")} aria-label={t("chat.reactions.react")}
        aria-haspopup="true" aria-expanded={open}
        className={`p-1 rounded-full text-text-muted hover:text-text-primary transition-all cursor-pointer md:group-hover:opacity-100 md:focus-visible:opacity-100 ${open ? "opacity-100" : "md:opacity-0"}`}>
        <SmileIcon size={16} />
      </button>
    </span>
  );
}

/**
 * The quick bar: six reactions and "+" for any emoji (the composer's emoji panel). The one I chose is marked, and
 * choosing it again takes it back. `onDetails`: a Details button too (a long press opens the bar on phones, where it
 * used to open the details). The Copy / Details / Select rows are a menu's rows (MenuItem): 48 px tall in a phone's
 * sheet, 44 in a wide touch screen's popover.
 */
export function ReactionBar(props: ReactionBarProps) {
  // Closed, it is nothing: every message that takes a reaction has one.
  return props.open ? <OpenReactionBar {...props} /> : null;
}

type ReactionBarProps = {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  /** My reaction now ("" for none). */
  current: string;
  onReact: (emoji: string) => void;
  align: "start" | "end";
  onDetails?: () => void;
  /**
   * A Copy button above Details (a long press, on phones): a message's text is not selectable on a touch screen, where
   * a long press opens this bar instead.
   */
  onCopy?: () => void;
  /** Copy original under Copy: a message I sent translated, whose original this device kept (lib/sentOriginals.ts). */
  onCopyOriginal?: () => void;
  /** A Select button under Details: starts choosing messages with this one (to forward several, WISP 400 § Forwards). */
  onSelect?: () => void;
};

function OpenReactionBar({ open, onClose, anchorRef, current, onReact, align, onDetails, onCopy, onCopyOriginal, onSelect }: ReactionBarProps) {
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  useEffect(() => { if (!open) setMore(false); }, [open]);
  // The one stop of the row of emoji (a toolbar's roving focus): the menu's focus lands there as the bar opens, on the
  // one I chose if any, and its Up/Down take the whole row as one line above the Copy / Details / Select rows.
  const [stop, setStop] = useState(() => Math.max(0, QUICK_REACTIONS.findIndex(e => e === current)));
  const choose = (emoji: string) => {
    const e = reactionEmoji(emoji);
    if (!e) return;
    onClose();
    onReact(e === current ? "" : e);
  };
  const roving = (i: number) => ({ tabIndex: i === stop ? 0 : -1, "data-menu-item": i === stop ? "" : undefined, onFocus: () => setStop(i) });
  return <>
    <Menu open={open && !more} onClose={onClose} anchorRef={anchorRef} testId="reaction-bar" align={align} prefer="up" portal within="[data-message-list]" focusFirst label={t("chat.reactions.react")}>
      {/* A thumb's 44 px on every touch screen (`touch:`, not `max-md:`: a phone on its side and a tablet are 768 px or
          wider, and got 36). There the row is a popover at most 20rem wide: seven 44 px buttons fit it only with no gap
          between them (a phone under 768 px opens it as a full-width sheet and keeps its gap). */}
      <div role="toolbar" aria-label={t("chat.reactions.react")} className="flex items-center gap-0.5 md:pointer-coarse:gap-0 px-1"
        onKeyDown={e => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          const all = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
          const at = all.indexOf(document.activeElement as HTMLElement), rtl = getComputedStyle(e.currentTarget).direction === "rtl";
          const step = (e.key === "ArrowRight") !== rtl ? 1 : -1;
          all[(at + step + all.length) % all.length]?.focus();
          e.preventDefault();
        }}>
        {QUICK_REACTIONS.map((emoji, i) => (
          <button key={emoji} type="button" data-testid="reaction-quick" data-emoji={emoji} aria-pressed={current === emoji} aria-label={emoji} title={emoji}
            {...roving(i)} onClick={() => choose(emoji)}
            className={`w-9 h-9 touch:w-[44px] touch:h-[44px] rounded-full text-[22px] leading-none flex items-center justify-center transition-transform hover:scale-125 hover:bg-surface-hover cursor-pointer ${current === emoji ? "bg-accent/25 forced-colors:forced-color-adjust-none forced-colors:bg-[color:Highlight] forced-colors:hover:bg-[color:Highlight] forced-colors:text-[color:HighlightText] forced-colors:focus-visible:outline-offset-2" : ""}`}>
            {emoji}
          </button>
        ))}
        <button type="button" data-testid="reaction-more" aria-label={t("chat.reactions.more")} title={t("chat.reactions.more")} {...roving(QUICK_REACTIONS.length)} onClick={() => setMore(true)}
          className="w-9 h-9 touch:w-[44px] touch:h-[44px] rounded-full flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </div>
      {onCopy && (
        <button type="button" data-testid="reaction-bar-copy" data-menu-item onClick={() => { onClose(); onCopy(); }}
          className="mt-1 w-full px-3 py-2 max-md:min-h-12 md:pointer-coarse:min-h-11 text-start text-sm text-text-secondary hover:bg-surface-hover cursor-pointer border-t border-border">
          {t("common.copy")}
        </button>
      )}
      {onCopy && onCopyOriginal && (
        <button type="button" data-testid="reaction-bar-copy-original" data-menu-item onClick={() => { onClose(); onCopyOriginal(); }}
          className="w-full px-3 py-2 max-md:min-h-12 md:pointer-coarse:min-h-11 text-start text-sm text-text-secondary hover:bg-surface-hover cursor-pointer border-t border-border">
          {t("chat.sentTranslation.copyOriginal")}
        </button>
      )}
      {onDetails && (
        <button type="button" data-testid="reaction-bar-details" data-menu-item onClick={() => { onClose(); onDetails(); }}
          className={`${onCopy ? "" : "mt-1 "}w-full px-3 py-2 max-md:min-h-12 md:pointer-coarse:min-h-11 text-start text-sm text-text-secondary hover:bg-surface-hover cursor-pointer border-t border-border`}>
          {t("chat.message.details")}
        </button>
      )}
      {onSelect && (
        <button type="button" data-testid="reaction-bar-select" data-menu-item onClick={() => { onClose(); onSelect(); }}
          className="w-full px-3 py-2 max-md:min-h-12 md:pointer-coarse:min-h-11 text-start text-sm text-text-secondary hover:bg-surface-hover cursor-pointer border-t border-border">
          {t("chat.forward.select")}
        </button>
      )}
    </Menu>
    <Menu open={open && more} onClose={onClose} anchorRef={anchorRef} testId="reaction-picker" align={align} prefer="up" portal within="[data-message-list]" label={t("chat.reactions.more")}>
      <div className="expression-panel reaction-picker" style={{ width: "min(20rem, calc(100vw - 1rem))", height: 360, border: 0, boxShadow: "none" }}>
        {/* Its search field only where the caret costs nothing: on a touch screen the keyboard would hide the emoji. */}
        <EmojiTab onPick={choose} autoFocus={!touchOnly()} fits={isReaction} />
      </div>
    </Menu>
  </>;
}
