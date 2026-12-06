/**
 * Unicode's bidi formatting characters: the embeddings and overrides (U+202A to U+202E), the isolates (U+2066 to
 * U+2069) and the marks (U+200E, U+200F, U+061C). Drawn, they reorder the words around them, the ` ↗` after a link too.
 */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * The words a page shows for an outside link: the host it goes to, as the browser parses it (punycode, lower case),
 * then its path. Never the text as written, where a look-alike slash or dot (`github.com∕x.attacker.dev`) can spell
 * another host than the one the link opens. The parser percent-encodes a bidi control in the path, query or fragment;
 * an href it cannot parse is shown as written, without them. The words only: the link's href stays as it is.
 */
export function linkText(href: string): string {
  let url: URL;
  try { url = new URL(href); } catch { return href.replace(BIDI_CONTROLS, ""); }
  const rest = `${url.pathname}${url.search}${url.hash}`;
  return `${url.host}${rest === "/" ? "" : rest}`.replace(BIDI_CONTROLS, "");
}
