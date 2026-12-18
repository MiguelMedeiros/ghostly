import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout

/**
 * A file or a voice message on a touch screen 768 px wide or more (a phone on its side, 874 × 402; a tablet,
 * 1024 × 768): what a thumb presses is 44 px, as on a phone held upright. Sized with `max-md:` alone, a file offer's
 * Accept and Decline took taps on 61 × 24 and 65 × 24 px there, Pause, Resume and Cancel 21 px, the ⓘ beside the
 * status 33 × 33 and the speed pill 42 × 27. `touch:` is `(width < 768px), (pointer: coarse)` (index.css).
 * happy-dom lays nothing out, so these pin the classes; the measure is a browser's (e2e `smallTargets`).
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
/** The class strings in `file` that hold `marker`, quoted or in a template. */
function classesWith(file: string, marker: string): string[] {
  const found = [...read(file).matchAll(/["`]([^"`\n]*)["`]/g)].map(m => m[1]!).filter(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).not.toEqual([]);
  return found;
}

describe("a file's and a voice message's controls on a wide touch screen", () => {
  it("a file's Accept, Decline, Pause, Resume and Cancel are 44 px tall on any touch screen", () => {
    const [link] = classesWith("components/FileBubble.tsx", "text-xs px-2.5 py-0.5");
    const [answer] = classesWith("components/FileBubble.tsx", "text-xs px-3 py-1");
    for (const button of [link, answer]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).toContain("touch:px-4");
      expect(button).not.toContain("max-md:");
    }
  });

  it("a voice message's Download, Decline, Pause, Resume and Cancel are 44 px tall on any touch screen", () => {
    const [pill] = classesWith("components/voice/VoiceBubble.tsx", "text-xs px-2.5 py-0.5");
    const [download] = classesWith("components/voice/VoiceBubble.tsx", "text-xs px-3 py-1");
    for (const button of [pill, download]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).toContain("touch:px-4");
      expect(button).not.toContain("max-md:");
    }
  });

  it("an audio file's Download, Decline, Pause, Resume and Cancel are 44 px tall on any touch screen", () => {
    const [pill] = classesWith("components/audio/AudioBubble.tsx", "text-xs px-2.5 py-0.5");
    const [download] = classesWith("components/audio/AudioBubble.tsx", "text-xs px-3 py-1");
    for (const button of [pill, download]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).toContain("touch:px-4");
      expect(button).not.toContain("max-md:");
    }
  });

  it("a video's Download and Decline are 44 px tall on any touch screen, with no gap between them", () => {
    const [link] = classesWith("components/video/VideoBubble.tsx", "text-xs px-2.5 py-0.5");
    const [download] = classesWith("components/video/VideoBubble.tsx", "px-3 py-2");
    const [decline] = classesWith("components/video/VideoBubble.tsx", "text-[12px] text-white/90 underline");
    const [column] = classesWith("components/video/VideoBubble.tsx", "flex flex-col items-center justify-center gap-2");
    for (const button of [link, download, decline]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).not.toContain("max-md:");
    }
    // Both 44 px fit the shortest frame (96 px, less the bubble's edge) only with no gap.
    expect(column).toContain("touch:gap-0");
    expect(column).not.toContain("max-md:");
  });

  it("the ⓘ beside a file's status takes a 44 px tap on any touch screen", () => {
    const [why] = classesWith("components/chat/RoundRetry.tsx", "inline-grid place-items-center w-4 h-4");
    // 16 px and 14 px each way: 44.
    expect(why).toContain("touch:before:-inset-3.5");
    expect(why).not.toContain("max-md:");
  });

  it("the speed pill of a voice message or an audio file takes a 44 px tap on any touch screen", () => {
    const [pill] = classesWith("components/voice/VoiceBubble.tsx", "min-w-[34px] h-[18px]");
    expect(pill).toContain("touch:before:start-0");
    expect(pill).toContain("touch:before:-end-3");
    expect(pill).toContain("touch:before:-inset-y-[13px]");
    expect(pill).not.toContain("max-md:");
  });
});
