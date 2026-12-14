import { useId, useState, type FormEvent, type ReactNode, type Ref } from "react";
import { useOptionalI18n } from "../../contexts/I18nContext";

/** A titled group of rows on a card, like the sections of Settings. */
export function Section({ title, children, testId, ref }: { title: ReactNode; children: ReactNode; testId?: string; ref?: Ref<HTMLElement> }) {
  return (
    <section ref={ref} className="space-y-3" data-testid={testId}>
      <h2 className="text-sm font-semibold text-accent uppercase tracking-wide">{title}</h2>
      <div className="bg-surface rounded-xl divide-y divide-border">{children}</div>
    </section>
  );
}

/**
 * One line of a section: what it is (label, hint), optionally a value, and what can be done with it.
 *
 * It sizes itself from the space it gets, not from the window. The text keeps at least 12rem (8rem for a
 * bare label, without a hint); when the value and the controls do not fit beside that, they wrap under the
 * text, aligned with it, and a group of buttons wraps inside itself before anything is squeezed. A hint
 * never becomes a one-letter column, and a button is never pushed out of the card: one wider than the row (a phone at
 * 200% text size) wraps its label.
 */
export function Row({ label, hint, info, value, leading, leadingClassName = "", children, testId }: {
  label: ReactNode;
  /** One short line: what changing it does. */
  hint?: ReactNode;
  /** The longer story (a privacy trade-off, what a server sees), behind an ⓘ beside the label. */
  info?: ReactNode;
  /** A figure beside the label (a balance, a size): never shrinks, never wraps inside. */
  value?: ReactNode;
  /** An icon or avatar before the text. */
  leading?: ReactNode;
  /** Classes of the box around `leading`: hidden, it takes the gap before the text with it. */
  leadingClassName?: string;
  /** The row's controls: buttons, a switch, a select. */
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3.5">
      <div className={`flex items-center gap-3 min-w-0 ${hint ? "flex-[1_1_12rem]" : "flex-[1_1_8rem]"}`}>
        {leading && <div className={`shrink-0 ${leadingClassName}`}>{leading}</div>}
        <RowText label={label} hint={hint} info={info} />
      </div>
      {value !== undefined && <div className="shrink-0 whitespace-nowrap text-sm text-text-secondary tabular-nums">{value}</div>}
      {/* A button wider than the row (a long label, a larger text size) wraps its words instead of leaving the card. */}
      {children && <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full [&>button]:whitespace-normal [&>button]:wrap-anywhere">{children}</div>}
    </div>
  );
}

/**
 * The ⓘ mark: a round button that shows or hides the longer story beside a short line. Its hit area is larger than the
 * mark (40 px, a thumb's 44 on a phone), it says whether the text is open, and it names the text it opens (`controls`).
 */
export function InfoButton({ open, onToggle, controls, label, testId, className = "" }: { open: boolean; onToggle: () => void; controls: string; label?: string; testId?: string; className?: string }) {
  const i18n = useOptionalI18n();
  const more = label ?? i18n?.t("common.moreInfo") ?? "More info";
  return (
    <button type="button" data-testid={testId} aria-expanded={open} aria-controls={controls} aria-label={more} title={more} onClick={onToggle}
      className={`relative shrink-0 grid place-items-center w-5 h-5 rounded-full text-text-muted hover:text-accent aria-expanded:text-accent transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent before:absolute before:-inset-2.5 touch:before:-inset-3 before:content-[''] ${className}`}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5" /><path d="M12 11v5.5M12 7.5v.01" /></svg>
    </button>
  );
}

/** A row's words: the label (with an ⓘ when there is more to say), the hint, and the more once asked for. */
function RowText({ label, hint, info, htmlFor, trailing }: { label: ReactNode; hint?: ReactNode; info?: ReactNode; htmlFor?: string; trailing?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const more = useOptionalI18n()?.t("common.moreInfo") ?? "More info";
  const Label = htmlFor ? "label" : "div";
  return (
    <div className="min-w-0 flex-1">
      {/* `trailing` (a Reset) goes under the label when both do not fit: kept beside it, it squeezed the label until its
          words broke ("Rel / ais / Pka / rr" at 200% text size on a phone). The ⓘ stays with the label. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <div className="flex items-center gap-x-2 min-w-0">
          <Label htmlFor={htmlFor} className="text-text-primary text-sm break-words min-w-0">{label}</Label>
          {info && <InfoButton open={open} onToggle={() => setOpen(!open)} controls={id} label={more} testId="row-info" className="-my-1" />}
        </div>
        {trailing && <div className="ms-auto shrink-0">{trailing}</div>}
      </div>
      {hint && <div className="text-xs text-text-muted mt-0.5 break-words">{hint}</div>}
      {info && open && <div id={id} data-testid="row-info-text" className="text-xs text-text-secondary leading-relaxed mt-2 ps-3 border-s-2 border-border break-words">{info}</div>}
    </div>
  );
}

/**
 * A field that takes the card's whole width (a list of relays, an address): the same label, hint and ⓘ as a
 * `Row`, `trailing` beside the label (a Reset), and the field under them.
 */
export function Field({ label, hint, info, htmlFor, trailing, children, testId, id }: {
  label: ReactNode;
  hint?: ReactNode;
  info?: ReactNode;
  /** The id of the field the label names. */
  htmlFor?: string;
  trailing?: ReactNode;
  children: ReactNode;
  testId?: string;
  /** The block's own id: a link can name it for the page to go to (Settings' `field`). */
  id?: string;
}) {
  return (
    <div id={id} className="px-4 py-3.5 space-y-2.5 min-w-0 scroll-mt-2" data-testid={testId}>
      <RowText label={label} hint={hint} info={info} htmlFor={htmlFor} trailing={trailing} />
      {children}
    </div>
  );
}

/**
 * A block inside a section that is not a label/control pair: a list, a form, a phrase. With `onSubmit` it is a
 * `<form>` (its own checks, no browser bubbles), so Enter in any of its fields presses its `type="submit"` button.
 */
export function Block({ children, testId, onSubmit }: { children: ReactNode; testId?: string; onSubmit?: () => void }) {
  const className = "px-4 py-3.5 space-y-3 min-w-0";
  if (onSubmit) {
    const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); onSubmit(); };
    return <form noValidate className={className} data-testid={testId} onSubmit={submit}>{children}</form>;
  }
  return <div className={className} data-testid={testId}>{children}</div>;
}

/**
 * A row that goes somewhere: the whole line is one button, with a chevron at the end. Same parts as `Row`
 * (`leading`, `label`, `hint`, `value`), but no controls of its own.
 */
export function LinkRow({ label, hint, value, leading, onClick, testId }: {
  label: ReactNode;
  hint?: ReactNode;
  value?: ReactNode;
  leading?: ReactNode;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button type="button" data-testid={testId} onClick={onClick}
      className="w-full flex items-center gap-3 px-4 py-3 min-h-12 text-start hover:bg-surface-alt transition-colors cursor-pointer first:rounded-t-xl last:rounded-b-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">
      {leading && <span className="shrink-0">{leading}</span>}
      <span className="flex-1 min-w-0">
        <span className="block break-words text-sm text-text-primary">{label}</span>
        {hint && <span className="block text-xs text-text-muted mt-0.5 break-words">{hint}</span>}
      </span>
      {value !== undefined && <span className="shrink-0 whitespace-nowrap text-sm text-text-muted tabular-nums">{value}</span>}
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" className="shrink-0 text-text-muted rtl:-scale-x-100" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
    </button>
  );
}
