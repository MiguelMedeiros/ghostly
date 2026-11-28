import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryStatus } from "../../components/chat/DeliveryStatus";
import { SenderAvatar } from "../../components/chat/SenderAvatar";
import { LinkPreviewDraftCard } from "../../components/composer/LinkPreviewDraft";
import { LocationCard } from "../../components/LinkPreviewBubble";
import { MessageBubble } from "../../components/MessageBubble";
import { renderApp } from "../render";

// covers: app.accessibility

/*
 * Controls inside a bubble, a card and over the composer take a tap in 44 px on a phone or a touch screen (`touch:`,
 * under 768 px or a coarse pointer, as `tap-target`), as the bubble's file, voice and payment buttons there: a group
 * member's picture (24 px) and name (22 px), Show picture (20 px), a place's Show map and Open (19 px), a failed
 * message's mark (29 px) and the composer link preview's × (36 px wide) were left at their desktop size. The stylesheet
 * is not loaded here (vitest.ui.config.ts): what it says is read instead, and e2e/web/phone-touch-targets.spec.ts
 * measures them on a phone.
 */

const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8");
/** The rules inside the stylesheet's multi-line `@media (width < 768px), (pointer: coarse)` blocks: what a thumb gets. */
const phone = [...css.matchAll(/^@media \(width < 768px\), \(pointer: coarse\) \{\n([\s\S]*?)^\}$/gm)].map(m => m[1]).join("");
/** Phone-only (`max-md:`) classes: a phone on its side or a tablet, 768 px wide or more, would keep the small target. */
const phoneOnly = (el: HTMLElement) => el.className.split(/\s+/).filter(c => c.startsWith("max-md:"));

afterEach(() => vi.restoreAllMocks());

describe("a group member's picture and name on a phone", () => {
  const author = { key: "ana".padEnd(52, "y"), name: "Ana", first: true, last: true };

  it("the picture: a tap lands past its circle, out to the screen's side and up to the bubble, never on it", () => {
    renderApp(<SenderAvatar author={author} onOpen={() => {}} />);
    // Its ::before is the area; a box that clipped would cut it to the 24 px circle.
    const picture = screen.getByTestId("sender-avatar");
    expect(picture).toHaveClass("sender-avatar", "relative", "rounded-full");
    expect(picture).not.toHaveClass("overflow-hidden");
    // 10 px row padding + 24 + the 6 px to the bubble across, 10 + 24 + 10 down.
    expect(phone).toContain("button.sender-avatar::before { content: \"\"; position: absolute; top: -10px; bottom: -10px; inset-inline-start: -10px; inset-inline-end: -6px; }");
  });

  it("the picture's image is round by itself, now its button no longer clips", () => {
    renderApp(<SenderAvatar author={{ ...author, picture: "data:image/png;base64,AA==" }} onOpen={() => {}} />);
    expect(screen.getByTestId("sender-avatar").querySelector("img")).toHaveClass("rounded-full");
  });

  it("the name: 44 px tall and at least 44 wide, grown up over the bubble's top and the room between rows", () => {
    renderApp(<MessageBubble message={{ id: "m1", text: "hello", sender: "peer", timestamp: 1_700_000_000_000 }} peerPubKey="peer" peerNick="Al"
      author={{ ...author, name: "Al" }} onOpenAuthor={() => {}} />);
    const nick = screen.getByTestId("message-nick");
    const open = within(nick).getByTestId("message-nick-open");
    expect(open).toHaveClass("message-nick-open", "relative");
    // Nothing around it clips its ::before.
    expect(nick).not.toHaveClass("truncate");
    expect(open).not.toHaveClass("truncate");
    // 20 px up (the bubble's 6 + the 14 between rows) + its 22 px line + the 2 px under it: 44, the words under it untouched.
    expect(phone).toContain(".message-nick-open::before { content: \"\"; position: absolute; top: -20px; bottom: -2px; inset-inline-start: 0; width: max(100%, 44px); }");
    expect(phone).toContain("[data-card-row] .message-nick-open::before { top: -14px; }");
  });
});

describe("Show picture from … on a phone", () => {
  it("a tap lands in 44 px around it, without moving the bubble", () => {
    renderApp(<MessageBubble message={{ id: "m1", text: "https://cdn.example.com/photos/cat.png", sender: "peer", timestamp: 1_700_000_000_000 }} peerPubKey="peer" />);
    expect(screen.getByTestId("image-reveal")).toHaveClass("tap-target");
  });
});

describe("a place's card on a phone", () => {
  const place = { lat: 38.6936, lon: -9.2057, name: "Padrão dos Descobrimentos", source: "https://www.google.com/maps/@38.6936,-9.2057,17z" };

  it("Show map takes a tap in 44 px around it; Open and the source link are each 44 px boxes, side by side", () => {
    // On an iPhone Open goes to Apple Maps, and the link the place came from is beside it.
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)");
    renderApp(<LocationCard place={place} />);
    expect(screen.getByTestId("location-show-map")).toHaveClass("tap-target");
    // 12 px apart, a centred 44 px area of each would take the other's edge: they grow their own boxes instead, 44 px
    // wide in px (an icon-sized floor does not grow with the text size).
    for (const link of [screen.getByTestId("location-open"), screen.getByTestId("location-source-link")]) {
      expect(link).toHaveClass("touch:min-h-11", "touch:min-w-[44px]", "touch:py-3");
      expect(link).not.toHaveClass("tap-target");
      expect(phoneOnly(link)).toEqual([]);
    }
    const links = screen.getByTestId("location-links");
    expect(links).toHaveClass("touch:mt-0", "touch:-mb-2", "touch:gap-4");
    expect(phoneOnly(links)).toEqual([]);
  });
});

describe("a failed message's mark on a phone", () => {
  it("sends it again on a tap in 45 px around its 13 px glyph, as the ⓘ beside other statuses", () => {
    renderApp(<DeliveryStatus delivery="failed" onRetry={() => {}} />);
    const mark = screen.getByTestId("message-delivery");
    expect(mark.tagName).toBe("BUTTON");
    expect(mark).toHaveClass("before:-inset-2", "touch:before:-inset-4");
    expect(phoneOnly(mark)).toEqual([]);
  });
});

describe("the composer's link preview × on a phone", () => {
  it("is a 44 px box, as the reply bar's ×: its row clips, so no area past it", () => {
    renderApp(<LinkPreviewDraftCard draft={{ link: "https://news.example/a", key: "https://news.example/a", status: "loading", preview: null }} onRemove={() => {}} />);
    expect(screen.getByTestId("composer-link-preview")).toHaveClass("overflow-hidden");
    const remove = screen.getByTestId("link-preview-remove");
    expect(remove).toHaveClass("w-9", "touch:w-[44px]", "touch:min-h-[44px]");
    expect(phoneOnly(remove)).toEqual([]);
  });
});
