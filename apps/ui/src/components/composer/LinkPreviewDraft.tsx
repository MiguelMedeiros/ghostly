import type { LinkPreviewDraft } from "../../hooks/useLinkPreviewDraft";
import { useT } from "../../contexts/I18nContext";
import { labelMisleads } from "../../lib/parse";

/** The preview above the composer, with a × to send the link without it. */
export function LinkPreviewDraftCard({ draft, onRemove }: { draft: LinkPreviewDraft; onRemove: () => void }) {
  const host = (() => { try { return new URL(draft.key).hostname.replace(/^www\./, ""); } catch { return draft.link; } })();
  const preview = draft.preview;
  // The page's words the contact's card draws: none that reads as another address than the link's.
  const own = (text?: string) => (preview && text && !labelMisleads(text, preview.u) ? text : undefined);
  const title = own(preview?.t), description = own(preview?.d), site = own(preview?.s);
  const t = useT();
  return (
    <div data-testid="composer-link-preview" data-status={draft.status} role="status"
      className="mb-2 flex items-stretch gap-2 rounded-lg bg-surface-alt border-s-4 border-link overflow-hidden animate-fade-in">
      {preview?.i && <img src={preview.i} alt="" className="w-16 h-16 object-cover shrink-0 self-center" draggable={false} />}
      <div className="min-w-0 flex-1 py-1.5 ps-1">
        {draft.status === "loading" ? (
          <p className="text-[12.5px] text-text-secondary truncate">{t("composer.previewLoading", { host })}</p>
        ) : (
          <>
            {/* The page's words in their own direction, as on the card the message shows. */}
            <p dir="auto" className="text-[13px] font-semibold text-text-primary truncate" data-testid="composer-link-preview-title">{title ?? host}</p>
            {description && <p dir="auto" className="text-[12px] text-text-secondary line-clamp-2 leading-snug" data-testid="composer-link-preview-description">{description}</p>}
            {/* The site's name and the host each in their own direction on the app's line, the host left to right. */}
            <p className="text-[11px] text-text-muted truncate" data-testid="composer-link-preview-site">
              {site && <><bdi>{site}</bdi>{" · "}</>}<bdi dir="ltr">{host}</bdi>
            </p>
          </>
        )}
      </div>
      {/* 44px on a phone or a touch screen, as the reply bar's × (ReplyQuote): the row is overflow-hidden, so it grows its
          box, not a tap area past it; while the preview loads the row is that tall. */}
      <button type="button" data-testid="link-preview-remove" onClick={onRemove} aria-label={t("composer.previewRemove")} title={t("composer.previewWithout")}
        className="shrink-0 w-9 touch:w-[44px] touch:min-h-[44px] flex items-start justify-center pt-1.5 text-text-muted hover:text-text-primary cursor-pointer bg-transparent border-0 text-lg leading-none">
        &times;
      </button>
    </div>
  );
}
