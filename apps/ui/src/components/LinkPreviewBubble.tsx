import { useEffect, useMemo, useRef, useState } from "react";
import { previewImageSize, type LinkPreview } from "@ghostly/core";
import { labelMisleads, unspoiledText } from "../lib/parse";
import { shownPreview, videoSite } from "../lib/parse/linkPreview";
import { formatCoordinates, locationIn, mapTiles, mapsUrl, openStreetMapUrl, type Place } from "../lib/parse/location";
import { externalLinkProps, mapsPlatform } from "../lib/externalLink";
import { useT } from "../contexts/I18nContext";

const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

/**
 * A host on one line, cut at its START when it does not fit ("…secure-login.attacker.example"): its end says whose it
 * is, and the start is whatever its owner chose. It reads left to right on its own, and the whole of it is the
 * `title`, the link's long-press menu, and what a screen reader reads.
 */
function HostLine({ host, className, testId }: { host: string; className: string; testId: string }) {
  return (
    <span data-testid={testId} title={host} className={`${className} overflow-hidden text-ellipsis whitespace-nowrap [direction:rtl] text-left rtl:text-right`}>
      <bdi dir="ltr">{host}</bdi>
    </span>
  );
}

function PlayIcon() {
  return (
    <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
      <span className="w-12 h-12 rounded-full bg-[rgba(11,20,26,0.6)] flex items-center justify-center">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="white"><path d="M8 5v14l11-7z" /></svg>
      </span>
    </span>
  );
}

/**
 * A link preview, drawn from what the sender's app sent with the message (WISP 401 § Link previews): nothing here
 * contacts the site. The thumbnail is the sender's own redrawn JPEG. YouTube and Vimeo get a video card; tapping
 * opens the link outside the app, and nothing is ever embedded.
 */
export function LinkPreviewCard({ preview }: { preview: LinkPreview }) {
  const video = videoSite(preview.u);
  // The sender's words, each unless it reads as another address than the link's (or hides characters): a title of
  // "https://paypal.com/signin" on another site's link is not drawn, and the site line is the host then.
  const own = (text?: string) => (text && !labelMisleads(text, preview.u) ? text : undefined);
  const site = own(preview.s), title = own(preview.t), description = own(preview.d);
  // Its box from the JPEG's header, so the card is its full height before the picture decodes (the chat does not move).
  const size = useMemo(() => previewImageSize(preview.i), [preview.i]);
  return (
    <a {...externalLinkProps(preview.u)} data-testid="link-preview-card" data-video={video ?? undefined}
      className="mt-1.5 mb-1 block w-[min(300px,68vw)] rounded-md overflow-hidden bg-text-primary/6 border-s-4 border-link no-underline text-text-primary hover:bg-text-primary/10 transition-colors">
      {preview.i && (
        <span className="relative block bg-text-primary/5">
          <img src={preview.i} alt="" data-testid="link-preview-image" className="block w-full max-h-[170px] object-cover" draggable={false}
            style={size ? { aspectRatio: `${size.width} / ${size.height}` } : undefined} />
          {video && <PlayIcon />}
        </span>
      )}
      <span className="block px-2.5 py-2">
        {/* The page's words read in their own direction, as the message's text does (the card keeps the app's): in Arabic
            an English title was drawn "!Hello world", and in English an Arabic one had its "!" at the far end. Lined up
            with the app instead (`match-parent`), a cut Arabic title in English lost its "…" past the card's edge. */}
        {site ? <span dir="auto" className="block chat-text-preview-site text-text-secondary truncate" data-testid="link-preview-site">{site}</span>
          : <HostLine host={hostOf(preview.u)} testId="link-preview-site" className="block chat-text-preview-site text-text-secondary" />}
        {/* Two lines at most, a long word broken inside the card: `line-clamp` makes them boxes, so no `block` (built after it, it won). */}
        {title && <span dir="auto" className="chat-text-preview-title font-semibold leading-snug line-clamp-2 [overflow-wrap:anywhere]" data-testid="link-preview-title">{title}</span>}
        {description && <span dir="auto" className="chat-text-preview-description text-text-secondary leading-snug line-clamp-2 [overflow-wrap:anywhere] mt-0.5" data-testid="link-preview-description">{description}</span>}
        <HostLine host={hostOf(preview.u)} testId="link-preview-url" className="block text-[11px] text-link mt-1" />
      </span>
    </a>
  );
}

function PinIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s7-6.1 7-12a7 7 0 0 0-14 0c0 5.9 7 12 7 12z" />
      <circle cx="12" cy="10" r="2.5" />
    </svg>
  );
}

/**
 * The map, from OpenStreetMap's tile server: 2×2 tiles, moved so the place sits in the middle of the frame. Its
 * frame (map or failure line) takes the focus when asked: Show map, used from the keyboard, is gone once it shows.
 */
function MapTiles({ place, label, focus }: { place: Place; label: string; focus: boolean }) {
  const [failed, setFailed] = useState(false);
  const t = useT();
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focus) frame.current?.focus(); }, [focus]);
  const { tiles, point } = useMemo(() => mapTiles(place), [place]);
  const width = 280, height = 150;
  return (
    <div ref={frame} tabIndex={-1} role="group" aria-label={label} className="w-fit max-w-full rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-accent">
      {failed ? <p className="text-[12px] text-text-secondary mt-1.5" role="status">{t("chat.location.mapFailed")}</p> : (
        <div className="relative mt-1.5 rounded-md overflow-hidden bg-text-primary/5" style={{ width: `min(${width}px, 66vw)`, height }} data-testid="location-map">
          <div className="absolute" style={{ left: `calc(50% - ${point.x}px)`, top: height / 2 - point.y, width: 512, height: 512 }}>
            {tiles.map(tile => (
              // Tiles need a Referer by OpenStreetMap's usage policy: the app's origin, never the chat.
              <img key={tile.src} src={tile.src} alt="" width={256} height={256} referrerPolicy="origin" draggable={false}
                onError={() => setFailed(true)} className="absolute block max-w-none" style={{ left: tile.dx * 256, top: tile.dy * 256 }} />
            ))}
          </div>
          <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-full text-danger drop-shadow"><PinIcon size={28} /></span>
          <a {...externalLinkProps("https://www.openstreetmap.org/copyright")} className="absolute end-0 bottom-0 px-1 text-[9px] bg-[rgba(255,255,255,0.8)] text-[#333] no-underline">
            © OpenStreetMap
          </a>
        </div>
      )}
    </div>
  );
}

/**
 * A place named by the message's text (a `geo:` URI, a Google, Apple or OpenStreetMap link), read from the text
 * alone. The map is not loaded until asked for: loading it tells OpenStreetMap this device's address.
 */
export function LocationCard({ place }: { place: Place }) {
  const [showMap, setShowMap] = useState(false);
  // Show map had the focus when used (Enter, Space, or a click that focused it): the map takes it over.
  const [mapFocus, setMapFocus] = useState(false);
  const t = useT();
  const name = place.name ?? t("chat.location.title");
  const open = mapsUrl(place, mapsPlatform());
  return (
    <div data-testid="location-card" className="mt-1.5 mb-1 w-[min(300px,68vw)] rounded-md bg-text-primary/6 border-s-4 border-accent px-2.5 py-2">
      <div className="flex items-start gap-2">
        <span className="text-accent mt-0.5 shrink-0"><PinIcon /></span>
        {/* The place's name in its own direction, on the box that cuts it and as wide as it: a Latin name in Arabic
            keeps its start, and a short one stays at the line's start. The coordinates read left to right in every
            language: in Arabic each minus was drawn after its number ("46.63330- ,23.55050-"). */}
        <span className="min-w-0 flex flex-col items-start">
          <span dir="auto" className="max-w-full text-[13.5px] font-semibold leading-snug truncate" data-testid="location-name">{name}</span>
          <span dir="ltr" className="block text-[12px] text-text-secondary font-mono" data-testid="location-coordinates">{formatCoordinates(place)}</span>
        </span>
      </div>
      {showMap ? <MapTiles place={place} label={name} focus={mapFocus} /> : (
        <>
          <button type="button" data-testid="location-show-map"
            onClick={(e) => { setMapFocus(document.activeElement === e.currentTarget); setShowMap(true); }}
            className="tap-target mt-1.5 text-[12.5px] text-link underline decoration-dotted cursor-pointer">
            {t("chat.location.showMap")}
          </button>
          <span className="block text-[11px] text-text-secondary leading-snug">{t("chat.location.showMapHint")}</span>
        </>
      )}
      {/* On a phone or a touch screen (`touch:`) each link is 44px tall and at least as wide, side by side (a centred 44px
          area of each would take the other's edge): the row takes the room under the hint and the card's bottom padding,
          and grows by the rest. */}
      <div data-testid="location-links" className="mt-1.5 flex gap-3 text-[12.5px] touch:mt-0 touch:-mb-2 touch:gap-4">
        <a {...externalLinkProps(open)} data-testid="location-open" className="text-link underline touch:min-h-11 touch:min-w-[44px] touch:py-3">{t("chat.location.open")}</a>
        {open !== openStreetMapUrl(place) && /^https?:/.test(place.source) && hostOf(place.source) !== hostOf(open) && (
          <a {...externalLinkProps(place.source)} data-testid="location-source-link" className="min-w-0 text-link underline touch:min-h-11 touch:min-w-[44px] touch:py-3">
            <HostLine host={hostOf(place.source)} testId="location-source" className="block" />
          </a>
        )}
      </div>
    </div>
  );
}

/**
 * What a text message shows under its words: the link preview the sender attached, and a location card for a
 * place its text names. Nothing when there is neither.
 */
export function MessageLinkCards({ text, preview: sent }: { text: string; preview?: LinkPreview }) {
  // A link or place the bubble keeps under a spoiler gets no card: its title, picture or coordinates would say what the
  // spoiler hides.
  const place = useMemo(() => locationIn(unspoiledText(text)), [text]);
  const preview = useMemo(() => shownPreview(text, sent), [text, sent]);
  if (!preview && !place) return null;
  return (
    <div data-testid="message-link-cards">
      {preview && <LinkPreviewCard preview={preview} />}
      {/* By its point: Show map (and a map that failed) was for that place, and a contact's edit to another one asks again. */}
      {place && <LocationCard key={`${place.lat},${place.lon}`} place={place} />}
    </div>
  );
}
