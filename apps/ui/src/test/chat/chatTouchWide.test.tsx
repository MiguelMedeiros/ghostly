import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CallButtons } from "../../components/CallButtons";
import { MenuItem } from "../../components/Menu";
import { renderApp } from "../render";

// covers: app.mobile-layout

/**
 * A 1:1 chat on a touch screen 768 px wide or more (a phone on its side, 874 × 402; a tablet, 1024 × 768): what a thumb
 * presses is 44 px, as on a phone held upright. Sized with `max-md:` alone, the Delete question's Cancel and Delete were
 * 22 px tall there, the header's calls and ⋮ 34 px, the select bar's Forward and Forward to…'s buttons 41, the menus'
 * rows 36 and the composer's + and smiley 40. `touch:` is `(max-width: 767px), (pointer: coarse)` (index.css). happy-dom
 * lays nothing out, so these pin the classes and rules; the measure is a browser's (e2e `smallTargets`).
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
/** The class strings in `file` that hold `marker`. */
function classesWith(file: string, marker: string): string[] {
  const found = [...read(file).matchAll(/"([^"\n]*)"/g)].map(m => m[1]!).filter(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).not.toEqual([]);
  return found;
}

describe("a 1:1 chat's controls on a wide touch screen", () => {
  it("the Delete question's Cancel and Delete are 44 px tall on any touch screen", () => {
    const [cancel, remove] = classesWith("components/MessageBubble.tsx", "px-2 py-0.5 rounded border");
    for (const button of [cancel, remove]) {
      expect(button).toContain("touch:min-h-11");
      expect(button).toContain("touch:px-4");
      expect(button).not.toContain("max-md:min-h-11");
    }
    // In the 210 px popover the French pair needs 187 of its 186 px: Cancel takes a line of its own, not the box's edge.
    expect(classesWith("components/MessageBubble.tsx", "items-center justify-end gap-2")).toContain("flex flex-wrap items-center justify-end gap-2");
  });

  it("the select bar's Forward and Forward to…'s Cancel and Send are 44 px tall on any touch screen", () => {
    const buttons = [...classesWith("hooks/useForwarding.tsx", "min-h-10"), ...classesWith("components/chat/ForwardDialog.tsx", "min-h-10")];
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button).toContain("touch:min-h-11");
      expect(button).not.toContain("max-md:min-h-11");
    }
  });

  it("the full header's voice and video calls are 44 × 44 px on any touch screen", () => {
    renderApp(<CallButtons blocked={null} busy={false} onCall={() => {}} />);
    for (const id of ["call-audio", "call-video"]) {
      expect(screen.getByTestId(id), id).toHaveClass("p-2", "touch:p-0", "touch:w-[44px]", "touch:h-[44px]");
      expect(screen.getByTestId(id).className, id).not.toMatch(/max-md:p[xy]-/);
    }
  });

  it("the full header's ⋮ and Back are 44 px", () => {
    const [options] = classesWith("pages/Chat.tsx", "p-2 touch:p-0");
    for (const name of ["touch:p-0", "touch:w-[44px]", "touch:h-[44px]", "touch:flex", "touch:items-center", "touch:justify-center"]) expect(options).toContain(name);
    expect(options).not.toMatch(/max-md:p[xy]-/);
    // Back shows under 768 px alone, where `touch:` always holds: a small phone on its side (667 × 375) left it 36 wide.
    const back = read("pages/Chat.tsx").match(/onClick=\{nav\.up\}\s+className=\{`md:hidden \$\{phoneHeader \? "([^"]*)" : "([^"]*)"\}/);
    expect(back, "Back's classes").not.toBeNull();
    expect(back![1]).toContain("w-[44px]");
    expect(back![1]).toContain("h-[44px]");
    expect(back![2]).toBe("w-[44px] h-[44px]");
  });

  it("a menu's row is 44 px tall in a wide touch screen's popover, and keeps its 48 in a phone's sheet", () => {
    renderApp(<MenuItem testId="row" onClick={() => {}}>Reply</MenuItem>);
    expect(screen.getByTestId("row")).toHaveClass("max-md:min-h-12", "md:pointer-coarse:min-h-11");
  });

  it("the composer's + and smiley are 44 px on any touch screen", () => {
    const css = read("components/composer/composer.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const block = [...css.matchAll(/@media ([^{]+)\{([\s\S]*?)\n\}/g)].find(m => /\.composer-icon-button \{ width: 44px; height: 44px; \}/.test(m[2]!));
    expect(block?.[1]?.trim()).toBe("(max-width: 767px), (pointer: coarse)");
    // That field is 48 px tall there: the send and mic buttons beside it are 48 too, not 4 px shorter.
    for (const [file, marker] of [["components/MessageInput.tsx", "composer-send "], ["components/voice/VoiceRecorderButton.tsx", "voice-record-button "]] as const) {
      const classes = read(file).match(new RegExp(`${marker}[^"\`]*`))?.[0] ?? "";
      expect(classes, file).toContain("touch:w-12 touch:h-12");
      expect(classes, file).not.toContain("max-md:w-12");
    }
  });
});
