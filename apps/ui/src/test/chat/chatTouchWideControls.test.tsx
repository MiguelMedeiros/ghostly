import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cardButton, cardQuiet } from "../../components/chat/EntityCardFrame";

// covers: app.mobile-layout

/**
 * A chat on a touch screen 768 px wide or more (a phone on its side, 874 × 402; a tablet, 1024 × 768): what a thumb
 * presses is 44 px, as on a phone held upright. Sized with `max-md:` alone, jump-to-latest was 40 px there, Unblock a
 * 20 px link, the composer notice's action and a video's Cancel 32 and 24, the Tasks rows 32 and the cards', files
 * still coming and attachment sheet's buttons under 44. `touch:` is `(max-width: 767px), (pointer: coarse)`
 * (index.css). happy-dom lays nothing out, so these pin the classes; the measure is a browser's (e2e `smallTargets`).
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
/** The class strings in `file` that hold `marker`, quoted or in a template. */
function classesWith(file: string, marker: string): string[] {
  const found = [...read(file).matchAll(/["`]([^"`\n]*)["`]/g)].map(m => m[1]!).filter(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).not.toEqual([]);
  return found;
}

describe("a chat's controls on a wide touch screen", () => {
  it("jump-to-latest is 44 px tall and at least 44 wide on any touch screen, round only on a phone", () => {
    const [button] = classesWith("components/chat/JumpToLatest.tsx", "absolute bottom-3 end-4");
    expect(button).toContain("touch:h-[44px]");
    expect(button).toContain("touch:min-w-[44px]");
    expect(button).not.toContain("max-md:h-[44px]");
    // "↓ 3 new" keeps its words at 768 px and wider: the round 44 px button with a badge is a phone's.
    expect(button).toContain("max-md:w-[44px]");
  });

  it("Unblock is 44 px tall on any touch screen, its line no taller for it", () => {
    const [line] = classesWith("components/chat/ChatBlockedLine.tsx", "bg-panel-header/60");
    const [unblock] = classesWith("components/chat/ChatBlockedLine.tsx", "underline text-accent");
    expect(unblock).toContain("touch:min-h-11");
    expect(unblock).toContain("touch:px-2");
    expect(line).toContain("touch:py-0");
    expect(`${line} ${unblock}`).not.toContain("max-md:");
  });

  it("the composer notice's action and a video's Cancel are 44 px tall on any touch screen", () => {
    const buttons = classesWith("components/MessageInput.tsx", "text-[13px] font-medium text-accent hover:underline");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toContain("touch:min-h-[44px]");
      expect(button).not.toContain("max-md:min-h-[44px]");
    }
  });

  it("a Tasks row and the sticky name and Finished lines are 44 px tall on any touch screen", () => {
    const file = "components/chat/TasksButton.tsx";
    const [row] = classesWith(file, "snap-start flex-col");
    const [sticky] = classesWith(file, "sticky top-0 z-10");
    const [under] = classesWith(file, "scroll-pt-8");
    expect(row).toContain("touch:min-h-11");
    expect(row).toContain("touch:justify-center");
    expect(sticky).toContain("touch:min-h-11");
    expect(sticky).toContain("touch:h-auto");
    // The list keeps as much room above a row it scrolls to as the sticky lines take.
    expect(under).toContain("touch:scroll-pt-11");
    expect(`${row} ${sticky} ${under}`).not.toContain("max-md:");
  });

  it("a card's buttons, files still coming's and the attachment sheet's are 44 px tall on any touch screen", () => {
    const [files] = classesWith("components/chat/FilesStillComing.tsx", "rounded-full bg-black/20");
    const [sheet] = classesWith("components/composer/AttachmentSheet.tsx", "rounded-full text-sm font-medium");
    for (const button of [cardButton, cardQuiet, files, sheet]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).not.toContain("max-md:min-h-11");
    }
    expect(files).toContain("touch:px-4");
    expect(files).not.toContain("max-md:px-4");
  });
});
