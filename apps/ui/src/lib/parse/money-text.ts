import { LINK_RUN, linkEnd, uriEnd } from "@ghostly/core";

/** The message without what was found in it, for the text shown above the card. */
export function cut(text: string, index: number, length: number): string {
  return (text.slice(0, index) + text.slice(index + length)).trim();
}

/**
 * The text above the card for a bare address found in it: among other words the address stays where it was written
 * ("send to bc1q… please" reads whole), and a message that is only the address shows the card alone. A link or an
 * invoice is still cut out (`cut`): its card says all it holds, and the text would only repeat it at length.
 */
export function aroundAddress(text: string, index: number, length: number): string {
  return cut(text, index, length) ? text.trim() : "";
}

/** Characters of a payment link worth reading: longer is no link anyone shares, and is left as text. */
export const URI_MAX_CHARS = 4 * 1024;

/**
 * A link's own characters, without the sentence's closing punctuation or an unbalanced bracket around it (the web
 * links' rule, linear however many ")" end it).
 */
export const trimUriEnd = uriEnd;

/** The web links of the last text asked about, as [start, end) in order: every scanner asks once per word it found. */
let urlSpans: { text: string; spans: [number, number][] } | null = null;

/** A web link's run as the bubble reads it (`LINK_RUN`): a payment link after a link's "。", with no space, is outside it. */
const WEB_LINK = new RegExp(String.raw`\b${LINK_RUN}`, "gi");

/**
 * Whether `index` falls inside a web link (`https://mempool.space/address/bc1q…`): an address there is part of
 * the link, which stays a link, not money. The links are found once per text, so a message full of words that look
 * like money costs its length, not its length per word.
 */
export function insideUrl(text: string, index: number): boolean {
  if (urlSpans?.text !== text) {
    const spans: [number, number][] = [];
    const run = new RegExp(WEB_LINK);
    for (let url = run.exec(text); url; url = run.exec(text)) {
      // The link ends as the bubble ends it: a payment link after a closing quote it did not open is outside it.
      run.lastIndex = url.index + (linkEnd(url[0]).length || url[0].length);
      spans.push([url.index, run.lastIndex]);
    }
    urlSpans = { text, spans };
  }
  const { spans } = urlSpans;
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (spans[mid][1] <= index) low = mid + 1;
    else high = mid;
  }
  return low < spans.length && spans[low][0] <= index;
}
