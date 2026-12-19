// covers: chat.reactions, app.mobile-layout
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { useRef } from "react";
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageReaction } from "@ghostly/browser/shared/types";
import { MessageBubble } from "../../components/MessageBubble";
import { MenuItem } from "../../components/Menu";
import { ReactionBar } from "../../components/chat/Reactions";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";

/**
 * On a phone the chips under a bubble took a tap on about 30 × 24 px, 4 px apart, starting 6 px inside the bubble, and
 * the long press's Copy / Details / Select rows were 37 px tall where every menu row is 48. A chip is a toggle the
 * contact sees: a thumb a few px off took back mine or added the neighbour's.
 *
 * No browser here: the chips' phone boxes are laid out from the classes the app renders (Tailwind's 4 px unit, the
 * `touch:` value over the base one, `.tap-target`'s centred `max(box, 44px)` from index.css), as flex-wrap places
 * them in a bubble's column, for 1 to 12 chips at 320, 375 and 390 px. Each chip must take a tap on 44 × 44 px, no
 * chip's area may cover another's (across or between wrapped rows), and none may reach above the row's top (into the
 * bubble) or past its bottom margin (into the next message). The e2e (phone-touch-targets.spec.ts) measures the real one.
 */

const SRC = join(fileURLToPath(import.meta.url), "../../..");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

const WIRE = "A".repeat(22);
/** Twelve emoji a reaction carries, the quick six first. */
const EMOJI = ["👍", "❤️", "😂", "😮", "😢", "🙏", "🎉", "🔥", "👀", "💯", "✅", "🤔"];

/** A contact's message with `n` chips; chip i has 1, 2 or 3 people (a count on two of every three). */
function reacted(n: number): ChatMessage {
  const reactions: Record<string, MessageReaction> = {};
  let at = 1;
  for (let i = 0; i < n; i++) for (let k = 0; k <= i % 3; k++) reactions[`k${i}_${k}`] = { e: EMOJI[i], n: at, at: at++ };
  return { id: `peer_${WIRE}`, text: "lunch at noon?", sender: "peer", timestamp: 1_700_000_000_000, reactions };
}

/**
 * The width and height where a tap lands on a `.tap-target` under a thumb, read from index.css's rule. It grows under
 * 768 px or on a coarse pointer, as the `touch:` variant the chips' room is given with, or the two would part ways.
 */
function tapTarget(): { w: number; h: number } {
  expect(/@custom-variant touch \{\s*@media \(width < 768px\), \(pointer: coarse\) \{/.test(CSS), "the touch variant in index.css").toBe(true);
  const rule = /@media \(width < 768px\), \(pointer: coarse\) \{[^@]*?\.tap-target::after \{([^}]*)\}/.exec(CSS);
  expect(rule, ".tap-target's rule in index.css, under 768 px or a coarse pointer").not.toBeNull();
  const px = (prop: string) => Number(new RegExp(`(?:^|;|\\s)${prop}:\\s*max\\(100%,\\s*(\\d+)px\\)`).exec(rule![1])![1]);
  return { w: px("width"), h: px("height") };
}

/** A Tailwind length: `1.5` → 6 px, `[-6px]` → -6 (undefined for anything else: `gap-x-2` is no `gap-` length). */
const length = (value: string): number | undefined => {
  const arbitrary = /^\[(-?[\d.]+)px\]$/.exec(value);
  if (arbitrary) return Number(arbitrary[1]);
  return /^[\d.]+$/.test(value) ? Number(value) * 4 : undefined;
};

/** What `utility` comes to on a phone: its `touch:` value over the base one (undefined when neither is set). */
function phone(className: string, utility: string): number | undefined {
  const tokens = className.split(/\s+/);
  const pick = (prefix: string) => {
    for (const t of tokens) {
      if (!t.startsWith(prefix)) continue;
      const rest = t.slice(prefix.length), neg = rest.startsWith("-"), body = neg ? rest.slice(1) : rest;
      if (!body.startsWith(`${utility}-`)) continue;
      const v = length(body.slice(utility.length + 1));
      if (v !== undefined) return neg ? -v : v;
    }
    return undefined;
  };
  return pick("touch:") ?? pick("");
}

type Rect = { x: number; y: number; w: number; h: number; name: string };

/** The bubble's column on a phone (MessageBubble: `w-[min(420px,85%)]` of the list's width less its 20 px of padding). */
const column = (vw: number) => Math.floor(Math.min(420, (vw - 20) * 0.85));

/**
 * The chips' boxes and hit areas on a phone, from the rendered row: `y = 0` is the bubble's bottom edge. An emoji at
 * 13 px draws ~16 px wide, a count's digit at 11 px ~6.5 px.
 */
function layout(row: HTMLElement, vw: number, align: "start" | "end") {
  const hit = tapTarget();
  const rowClass = row.className;
  const gapX = phone(rowClass, "gap-x") ?? phone(rowClass, "gap")!, gapY = phone(rowClass, "gap-y") ?? phone(rowClass, "gap")!;
  const top = phone(rowClass, "mt") ?? 0, bottom = phone(rowClass, "mb") ?? 0;
  const width = column(vw);
  const chips = within(row).getAllByTestId("reaction-chip").map(button => {
    const c = button.className;
    const border = c.split(/\s+/).includes("border") ? 1 : 0, pad = phone(c, "px") ?? 0, inner = phone(c, "gap") ?? 0;
    const count = within(button).queryByTestId("reaction-count")?.textContent ?? "";
    const content = 16 + (count ? inner + count.length * 6.5 : 0);
    return {
      name: `${button.dataset.emoji}${count ? ` ${count}` : ""}`,
      w: Math.max(2 * border + 2 * pad + content, phone(c, "min-w") ?? 0),
      h: phone(c, "h")!,
      grows: c.split(/\s+/).includes("tap-target"),
    };
  });
  // flex-wrap: as many as fit a line, then the next line gap-y lower.
  const lines: (typeof chips)[] = [[]];
  let used = 0;
  for (const chip of chips) {
    const line = lines[lines.length - 1];
    const need = line.length ? used + gapX + chip.w : chip.w;
    if (line.length && need > width) { lines.push([chip]); used = chip.w; } else { line.push(chip); used = need; }
  }
  const boxes: Rect[] = [], hits: Rect[] = [];
  let y = top;
  for (const line of lines) {
    const tall = Math.max(...line.map(c => c.h)), total = line.reduce((s, c) => s + c.w, 0) + gapX * (line.length - 1);
    let x = align === "start" ? 0 : width - total;
    for (const c of line) {
      const cy = y + (tall - c.h) / 2;
      boxes.push({ x, y: cy, w: c.w, h: c.h, name: c.name });
      const w = c.grows ? Math.max(c.w, hit.w) : c.w, h = c.grows ? Math.max(c.h, hit.h) : c.h;
      hits.push({ x: x + (c.w - w) / 2, y: cy + (c.h - h) / 2, w, h, name: c.name });
      x += c.w + gapX;
    }
    y += tall + gapY;
  }
  const end = y - gapY + bottom;
  return { lines: lines.length, boxes, hits, end };
}

const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Every way the chips' phone hit areas fall short: under 44 px, over a neighbour, into the bubble or the next message. */
function problems(row: HTMLElement, vw: number, align: "start" | "end"): string[] {
  const { hits, end } = layout(row, vw, align);
  const out: string[] = [];
  for (const [i, a] of hits.entries()) {
    if (a.w < 44 || a.h < 44) out.push(`${a.name}: ${a.w}×${a.h}`);
    // A px clear of it at least: an area whose top met the bubble's edge took taps on its last pixel row (the e2e).
    if (a.y < 1) out.push(`${a.name}: ${-a.y} px into the bubble`);
    if (a.y + a.h > end) out.push(`${a.name}: ${a.y + a.h - end} px past the row into the next message`);
    for (const b of hits.slice(i + 1)) { const o = overlap(a, b); if (o > 0) out.push(`${a.name} and ${b.name}: ${o} px² shared`); }
  }
  return out;
}

const chipsOf = (n: number) => {
  const { unmount } = renderApp(<MessageBubble message={reacted(n)} peerPubKey="peer" onReact={() => {}} reactionName={by => by} />);
  return { row: screen.getByTestId("reaction-chips"), unmount };
};

describe("on a phone, a message's reaction chips", () => {
  it("are 32 px tall and 36 px wide at least, with .tap-target, 8 px apart and 12 px between rows, 8 px under the bubble; a desktop keeps its 24 px chips", () => {
    const { row } = chipsOf(2);
    // `touch:`, where `.tap-target` grows: a tablet's chips got 44 px areas too, so they need the same room.
    expect(row).toHaveClass("touch:gap-x-2", "touch:gap-y-3", "touch:mt-2", "touch:mb-1.5");
    for (const chip of within(row).getAllByTestId("reaction-chip")) expect(chip).toHaveClass("tap-target", "touch:h-8", "touch:min-w-9", "touch:justify-center");
    // A desktop's, as before: a pointer is precise.
    expect(row).toHaveClass("gap-1", "mt-[-6px]", "mb-1");
    expect(within(row).getAllByTestId("reaction-chip")[0]).toHaveClass("h-6", "px-1.5");
  });

  it("take a tap on 44 × 44 px each, none over another's, the bubble's or the next message's: 1 to 12 chips at 320, 375 and 390 px", () => {
    const found: string[] = [];
    let wrapped = 0;
    for (let n = 1; n <= EMOJI.length; n++) {
      const { row, unmount } = chipsOf(n);
      expect(within(row).getAllByTestId("reaction-chip")).toHaveLength(n);
      for (const vw of [320, 375, 390]) {
        for (const align of ["start", "end"] as const) for (const p of problems(row, vw, align)) found.push(`${n} chips at ${vw} px (${align}): ${p}`);
        if (layout(row, vw, "start").lines > 1) wrapped++;
      }
      unmount();
    }
    expect(found).toEqual([]);
    // Wrapped rows were laid out too (twelve chips take two lines at 320 px).
    expect(wrapped).toBeGreaterThan(0);
  });
});

function Bar() {
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <div data-message-list>
      <span ref={anchor}>anchor</span>
      <ReactionBar open onClose={() => {}} anchorRef={anchor} current="" onReact={() => {}} align="start"
        onCopy={() => {}} onCopyOriginal={() => {}} onDetails={() => {}} onSelect={() => {}} />
    </div>
  );
}

describe("on a phone, the long press's bar", () => {
  it("draws Copy, Copy original, Details and Select as every menu row (MenuItem): 48 px in a sheet, 44 on a wide touch screen", () => {
    renderApp(<MenuItem testId="menu-row" onClick={() => {}}>Row</MenuItem>);
    const menuRow = /(?:^|\s)(max-md:min-h-\S+)/.exec(screen.getByTestId("menu-row").className)?.[1];
    expect(menuRow).toBe("max-md:min-h-12");
    // A phone on its side or a tablet (768 px or wider) opens the bar as a popover, where a menu's row is 44 px.
    const wideTouchRow = /(?:^|\s)(md:pointer-coarse:min-h-\S+)/.exec(screen.getByTestId("menu-row").className)?.[1];
    expect(wideTouchRow).toBe("md:pointer-coarse:min-h-11");
    renderApp(<Bar />);
    const bar = screen.getByTestId("reaction-bar");
    const rows = ["reaction-bar-copy", "reaction-bar-copy-original", "reaction-bar-details", "reaction-bar-select"];
    for (const id of rows) {
      const row = within(bar).getByTestId(id);
      expect(row, id).toHaveClass(menuRow!, wideTouchRow!);
      // A desktop's, as before.
      expect(row, id).toHaveClass("py-2", "text-sm");
    }
  });
});
