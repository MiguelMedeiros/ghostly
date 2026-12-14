import { hasVisible } from "./store-core/text";

/**
 * A publisher's description as an app page draws it (components/apps/AppPage.tsx): a paragraph wherever the text has a
 * blank line, the lines between kept as line breaks inside it. A line is blank when nothing in it shows (`hasVisible`),
 * as on the install screen (apps/ui AppDescription): a manifest's text refuses only control characters, so lines of
 * spaces, NBSPs or zero-width spaces were each an empty paragraph, and so was a trailing line break. Split at every line
 * break, a blank line the publisher left between two paragraphs read as no break at all.
 */
export function descriptionParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  let lines: string[] = [];
  for (const line of text.replace(/\r\n?|[\v\f\x85\p{Zl}\p{Zp}]/gu, "\n").split("\n")) {
    if (hasVisible(line)) {
      lines.push(line);
    } else if (lines.length) {
      paragraphs.push(lines.join("\n"));
      lines = [];
    }
  }
  if (lines.length) paragraphs.push(lines.join("\n"));
  return paragraphs;
}
