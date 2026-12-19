import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// covers: app.mobile-layout

/**
 * A group call on a touch screen 768 px wide or more (a phone on its side, a tablet): the speaker and the ⋮ on another
 * person's tile, the volume slider they open, and the "removed" chip beside the call's name are 44 px, as on a phone
 * held upright. Sized with `max-md:` alone, the speaker and the ⋮ were 32 × 32 there and the slider and chip 32 tall.
 * `touch:` is `(width < 768px), (pointer: coarse)` (index.css). happy-dom lays nothing out, so these pin the classes.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
/** The class strings in `file` that hold `marker`, quoted or in a template. */
function classesWith(file: string, marker: string): string[] {
  const found = [...read(file).matchAll(/["`]([^"`\n]*)["`]/g)].map(m => m[1]!).filter(s => s.includes(marker));
  expect(found, `${file}: ${marker}`).not.toEqual([]);
  return found;
}

describe("a group call tile's controls on a wide touch screen", () => {
  it("the speaker and its volume slider are 44 px on any touch screen", () => {
    const [speaker] = classesWith("components/GroupCallVolume.tsx", "grid h-8 w-8");
    const [slider] = classesWith("components/GroupCallVolume.tsx", "accent-accent");
    expect(speaker).toContain("touch:h-[44px]");
    expect(speaker).toContain("touch:w-[44px]");
    expect(slider).toContain("touch:min-h-11");
    for (const control of [speaker, slider]) expect(control).not.toContain("max-md:");
  });

  it("the admin's ⋮ and the removed chip are 44 px on any touch screen", () => {
    const [dots] = classesWith("components/GroupCallModerationMenu.tsx", "grid h-8 w-8");
    const [removed] = classesWith("components/GroupCallModerationMenu.tsx", "min-h-8");
    expect(dots).toContain("touch:h-[44px]");
    expect(dots).toContain("touch:w-[44px]");
    expect(removed).toContain("touch:min-h-11");
    for (const control of [dots, removed]) expect(control).not.toContain("max-md:");
  });
});
