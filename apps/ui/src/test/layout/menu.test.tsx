import { useEffect, useRef, useState } from "react";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu, MenuItem, MenuSeparator } from "../../components/Menu";
import { useTabTrap } from "../../hooks/useDismiss";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.menus

/** The screen's safe area as `env(safe-area-inset-*)` gives it (happy-dom has none): none but where a test sets it. */
const safe = vi.hoisted(() => ({ insets: { top: 0, right: 0, bottom: 0, left: 0 } }));
vi.mock("../../hooks/useFloatingBox", async (actual) => ({ ...(await actual<typeof import("../../hooks/useFloatingBox")>()), safeAreaInsets: () => safe.insets }));

/** How wide the window is, as matchMedia and layout read it. */
const viewport = (width: number, height = 800) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

function Harness({ onPick = () => {}, portal, align, prefer, within }: { onPick?: () => void; portal?: boolean; align?: "start" | "end"; prefer?: "up" | "down"; within?: string }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  return <div ref={anchor} data-testid="anchor" className="relative">
    <button onClick={() => setOpen(o => !o)}>Options</button>
    <Menu testId="menu" open={open} onClose={() => setOpen(false)} anchorRef={anchor} portal={portal} align={align} prefer={prefer} within={within}>
      <MenuItem testId="short" onClick={() => { onPick(); setOpen(false); }}>Refresh</MenuItem>
      <MenuSeparator />
      <MenuItem testId="long" hint="Uma pessoa, com um convite" onClick={() => setOpen(false)}>Informações técnicas</MenuItem>
    </Menu>
  </div>;
}

afterEach(() => { viewport(1024, 768); vi.restoreAllMocks(); safe.insets = { top: 0, right: 0, bottom: 0, left: 0 }; });

describe("Menu: one line per row", () => {
  it("drops from its opener as wide as its longest row, and no row wraps", async () => {
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    expect(menu).toHaveAttribute("data-menu", "popover");
    expect(screen.getByTestId("anchor")).toContainElement(menu);
    // Sized by its content, between a floor and the window; the fixed widths that made rows wrap are gone.
    expect(menu.className).toMatch(/\bw-max\b/);
    expect(menu.className).toMatch(/max-w-\[min\(20rem,calc\(100vw-1rem\)\)\]/);
    for (const row of within(menu).getAllByRole("button")) expect(row.className).toMatch(/\bwhitespace-nowrap\b/);
    // Both lines of a row with a hint are one line each, cut rather than wrapped.
    for (const text of menu.querySelectorAll("[data-menu-text]")) expect(text.className).toMatch(/\btruncate\b/);
  });

  it("shows the whole text on hover only when a row had to cut it", async () => {
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const [short, long] = [screen.getByTestId("short"), screen.getByTestId("long")];
    const label = long.querySelector<HTMLElement>("[data-menu-text]")!;
    Object.defineProperty(label, "scrollWidth", { configurable: true, value: 400 });
    Object.defineProperty(label, "clientWidth", { configurable: true, value: 300 });
    fireEvent.pointerEnter(short);
    fireEvent.pointerEnter(long);
    expect(short).not.toHaveAttribute("title");
    expect(long).toHaveAttribute("title", expect.stringContaining("Informações técnicas"));
  });

  it("moves over to stay inside the window, and opens upward when there is no room below", async () => {
    viewport(800, 300);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // The opener sits low at the right edge; the menu, uncorrected, would run 60px past the window's right edge.
      const box = this.dataset.testid === "menu" ? { left: 660, right: 852, top: 280, bottom: 480 } : this.dataset.testid === "anchor" ? { left: 760, right: 792, top: 240, bottom: 276 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    expect(menu.style.translate).toBe(`${800 - 8 - 852}px 0`);
    expect(menu.className).toMatch(/\bbottom-full\b/);
  });

  it("with no room for it above or below, it takes the room of the side it opens on, and scrolls", async () => {
    // A phone on its side (874 × 402), a chat header's ⋮ at its top: the 380px menu ran off the screen's bottom edge,
    // its last row (Delete chat) half cut, and nothing scrolled to it.
    viewport(874, 402);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.testid === "menu" ? { left: 600, right: 790, top: 50, bottom: 430 } : this.dataset.testid === "anchor" ? { left: 760, right: 792, top: 10, bottom: 46 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    expect(menu.className).toMatch(/\btop-full\b/);
    expect(menu.style.maxHeight).toBe(`${402 - 46 - 4 - 8}px`);
    expect(menu.className).toMatch(/\boverflow-y-auto\b/);
  });

  it("portal: with no room above or below, it opens on the roomier side, as tall as that room", async () => {
    viewport(800, 400);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // A row's ⋮ low in the list: 300px above it, 60px below, a 380px menu.
      const box = this.dataset.testid === "menu" ? { left: 0, right: 192, top: 0, bottom: 380 } : this.dataset.testid === "anchor" ? { left: 700, right: 732, top: 304, bottom: 340 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness portal />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    const room = 304 - 4 - 8;
    expect(menu.style.maxHeight).toBe(`${room}px`);
    expect(menu.style.top).toBe(`${304 - 4 - room}px`);
  });

  it("portal: with no room, it scrolls to its last rows, and keeps where it was scrolled when the list scrolls", async () => {
    // A message's ⋮ in a short window: the menu, capped and scrolling, went back to its top at each scroll of its own
    // (the wheel, its scrollbar, End): Delete message and Delete for everyone could not be reached.
    viewport(800, 400);
    let opener = { left: 700, right: 732, top: 304, bottom: 340 };
    let scrolled = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // A layout of the menu without its cap has nothing to scroll: as the engines do, its scroll goes back to the top.
      if (this.dataset.testid === "menu" && !this.style.maxHeight) scrolled = 0;
      const box = this.dataset.testid === "menu" ? { left: 0, right: 192, top: 0, bottom: 380 } : this.dataset.testid === "anchor" ? opener : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness portal />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    Object.defineProperty(menu, "scrollTop", { configurable: true, get: () => scrolled, set: (value: number) => { scrolled = value; } });
    expect(menu.style.maxHeight).toBe(`${304 - 4 - 8}px`);

    menu.scrollTop = 88;
    act(() => { menu.dispatchEvent(new Event("scroll")); });
    expect(menu.scrollTop).toBe(88);

    // The list under it scrolls: it follows its opener, scrolled as it was.
    opener = { left: 700, right: 732, top: 300, bottom: 336 };
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(menu.style.top).toBe(`${300 - 4 - (300 - 4 - 8)}px`);
    expect(menu.scrollTop).toBe(88);
  });

  it("portal: drawn over the page by its opener, kept in the window, and following it when the list scrolls", async () => {
    viewport(800, 300);
    let opener = { left: 760, right: 792, top: 240, bottom: 276 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // A 192 × 200 menu; its opener low at the window's right edge, as a row's button in the chat list is.
      const box = this.dataset.testid === "menu" ? { left: 0, right: 192, top: 0, bottom: 200 } : this.dataset.testid === "anchor" ? opener : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const pick = vi.fn();
    const { user } = renderApp(<Harness portal onPick={pick} />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    expect(menu).toHaveAttribute("data-menu", "popover");
    expect(screen.getByTestId("anchor")).not.toContainElement(menu);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toMatch(/\bfixed\b/);
    // Its end on the opener's end; no room below, so above it (the gap is mt-1's 4px).
    expect(menu.style.left).toBe(`${792 - 192}px`);
    expect(menu.style.top).toBe(`${240 - 4 - 200}px`);

    // The list scrolls: the menu goes with its opener, now with room below.
    opener = { left: 760, right: 792, top: 40, bottom: 76 };
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(menu.style.top).toBe(`${76 + 4}px`);
    // A click in it is not a click outside it.
    await user.click(screen.getByTestId("short"));
    expect(pick).toHaveBeenCalledOnce();
  });

  it("portal: lined up with the opener's start, it moves over to stay inside the window", async () => {
    viewport(800, 600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.testid === "menu" ? { left: 0, right: 192, top: 0, bottom: 200 } : this.dataset.testid === "anchor" ? { left: 700, right: 732, top: 40, bottom: 76 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness portal align="start" />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    expect(screen.getByTestId("menu").style.left).toBe(`${800 - 8 - 192}px`);
    expect(screen.getByTestId("menu").style.top).toBe(`${76 + 4}px`);
  });

  it("within: kept inside the opener's list as well as the window, moving over and flipping there", async () => {
    viewport(1000, 760);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // A chat's message list right of a 400px sidebar; the ⋮ of a wide bubble of mine close to its left edge.
      const box = this.dataset.testid === "menu" ? { left: 0, right: 176, top: 0, bottom: 82 }
        : this.dataset.testid === "anchor" ? { left: 420, right: 452, top: 100, bottom: 136 }
        : this.dataset.testid === "list" ? { left: 400, right: 1000, top: 60, bottom: 700 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<div data-testid="list" data-list><Harness portal prefer="up" within="[data-list]" /></div>);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    // Its end on the opener's end would start it at 276px, over the sidebar: it starts inside the list instead.
    expect(menu.style.left).toBe(`${400 + 8}px`);
    // Above the opener it would cover the chat's header, which the window alone would allow: it opens below.
    expect(menu.style.top).toBe(`${136 + 4}px`);
  });

  it("portal: in use with the keyboard up, measured without its own cap from an earlier fit, so a later fit keeps it over its opener and capped", async () => {
    // The reaction picker's search on a phone on its side (874 × 402, a 200px keyboard): 202px left above it, and a
    // 370px picker that fits on neither side of its ⋮. While typing, index.css caps the picker to `--menu-room`: a
    // later fit measured that earlier room (186px), found it fits under a ⋮ scrolled just above the screen, and drew
    // the picker there at its full height, its field above the screen.
    viewport(874, 202);
    let opener = { left: 700, right: 732, top: 100, bottom: 136 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const room = this.dataset.testid === "menu" ? parseFloat(this.style.getPropertyValue("--menu-room")) : NaN;
      const box = this.dataset.testid === "menu" ? { left: 0, right: 352, top: 0, bottom: Number.isNaN(room) ? 370 : room }
        : this.dataset.testid === "anchor" ? opener : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    function Picker() {
      const [open, setOpen] = useState(false);
      const anchor = useRef<HTMLDivElement>(null);
      return <div ref={anchor} data-testid="anchor">
        <button onClick={() => setOpen(true)}>React</button>
        <Menu testId="menu" open={open} onClose={() => setOpen(false)} anchorRef={anchor} portal><input data-testid="search" aria-label="Search" /></Menu>
      </div>;
    }
    const { user } = renderApp(<Picker />);
    await user.click(screen.getByRole("button", { name: "React" }));
    const menu = screen.getByTestId("menu");
    try {
      document.documentElement.dataset.keyboard = "true";
      act(() => { screen.getByTestId("search").focus(); });
      act(() => { window.dispatchEvent(new Event("resize")); });
      expect(menu.style.top).toBe("8px");
      expect(menu.style.maxHeight).toBe(`${202 - 16}px`);
      expect(menu.style.getPropertyValue("--menu-room")).toBe(`${202 - 16}px`);

      // The list scrolls under it (a new message), the ⋮'s bottom 30px above the screen: fitted again at each scroll and
      // resize. Measured capped, it went to the ⋮'s bottom uncapped on one fit and back over it on the next.
      opener = { left: 700, right: 732, top: -66, bottom: -30 };
      for (const moved of ["scroll", "resize", "scroll"]) {
        act(() => { window.dispatchEvent(new Event(moved)); });
        expect(menu.style.top).toBe("8px");
        expect(menu.style.maxHeight).toBe(`${202 - 16}px`);
        expect(menu.style.getPropertyValue("--menu-room")).toBe(`${202 - 16}px`);
      }
    } finally {
      delete document.documentElement.dataset.keyboard;
    }
  });

  /**
   * An iPhone on its side (844 × 390): 47px each side for the notch and the rounded corners, 21px at the bottom for the
   * home indicator. With larger text a menu kept 8px from the window's edges reached into them: the chat's ⋮ ran 15px
   * under the home indicator, and in Japanese the composer's + 38px into the notch's side.
   */
  const SIDE = { width: 844, height: 390, insets: { top: 0, right: 47, bottom: 21, left: 47 } };

  it("on a phone on its side it stays clear of the notch's side and the home indicator", async () => {
    viewport(SIDE.width, SIDE.height);
    safe.insets = SIDE.insets;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // The composer's + low on the left of the chat; a 480px menu from it, uncorrected, to 961px.
      const box = this.dataset.testid === "menu" ? { left: 481, right: 961, top: 6, bottom: 312 } : this.dataset.testid === "anchor" ? { left: 481, right: 525, top: 316, bottom: 360 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness align="start" prefer="up" />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    expect(screen.getByTestId("menu").style.translate).toBe(`${844 - 47 - 8 - 961}px 0`);
  });

  it("portal: on a phone on its side its room ends above the home indicator, and its edge before the notch's side", async () => {
    viewport(SIDE.width, SIDE.height);
    safe.insets = SIDE.insets;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      // A chat header's ⋮ at the top right of the safe area; a 480 × 614px menu.
      const box = this.dataset.testid === "menu" ? { left: 0, right: 480, top: 0, bottom: 614 } : this.dataset.testid === "anchor" ? { left: 753, right: 797, top: 6, bottom: 50 } : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<Harness portal />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const menu = screen.getByTestId("menu");
    expect(menu.style.top).toBe(`${50 + 4}px`);
    expect(menu.style.maxHeight).toBe(`${390 - 21 - 50 - 4 - 8}px`);
    // Its end on the opener's end would be on the safe area's edge: it keeps 8px from it, as from the window's.
    expect(menu.style.left).toBe(`${844 - 47 - 8 - 480}px`);
  });

  it("is a sheet from the bottom on a phone, with full-width rows; the backdrop closes it", async () => {
    viewport(390, 844);
    const pick = vi.fn();
    const { user } = renderApp(<Harness onPick={pick} />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const sheet = screen.getByTestId("menu");
    expect(sheet).toHaveAttribute("data-menu", "sheet");
    expect(screen.getByTestId("anchor")).not.toContainElement(sheet);
    expect(sheet.className).toMatch(/\binset-x-0\b/);
    for (const row of within(sheet).getAllByRole("button")) expect(row.className).toMatch(/\bw-full\b/);
    await user.click(screen.getByTestId("short"));
    expect(pick).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Options" }));
    const backdrop = screen.getByTestId("menu-backdrop");
    act(() => { backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); backdrop.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
  });

  it("in a phone's sheet a row's hint wraps onto more lines instead of being cut: a touch screen never shows its title", async () => {
    // At a larger text size the French New menu cut "Un lien que tout le monde peut ou…", and nothing showed the rest.
    viewport(375, 667);
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const [label, hint] = screen.getByTestId("long").querySelectorAll<HTMLElement>("[data-menu-text]");
    expect(hint).toHaveTextContent("Uma pessoa, com um convite");
    expect(hint.className).not.toMatch(/\btruncate\b/);
    expect(hint.className).toMatch(/\bwhitespace-normal\b/);
    expect(hint.className).toMatch(/\bbreak-words\b/);
    // The name stays one line, as in the popover.
    expect(label.className).toMatch(/\btruncate\b/);
  });

  it("in a phone's sheet a row with no hint wraps its label: it alone says what the row does", async () => {
    // At 200 % text on a 320 px phone a device's ⋮ cut "Verifica la connes…" in Italian, and nothing showed the rest.
    viewport(320, 568);
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const label = screen.getByTestId("short").querySelector<HTMLElement>("[data-menu-text]")!;
    expect(label).toHaveTextContent("Refresh");
    expect(label.className).not.toMatch(/\btruncate\b/);
    expect(label.className).toMatch(/\bwhitespace-normal\b/);
    expect(label.className).toMatch(/\bbreak-words\b/);
  });

  it("in a popover a row with no hint keeps its label on one line, the whole of it in its title when cut", async () => {
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const label = screen.getByTestId("short").querySelector<HTMLElement>("[data-menu-text]")!;
    expect(label.className).toMatch(/\btruncate\b/);
  });

  it("on a phone the sheet keeps Tab: Tab and Shift+Tab go round its rows, never to the page behind its backdrop", async () => {
    // From the last row Tab went on to the page under the backdrop (the chat's Back, its messages, the composer), the
    // sheet still open over it; Shift+Tab from the first row went to the composer, whose + opened a second sheet.
    viewport(390, 844);
    const { user } = renderApp(<><Harness /><button>Behind</button></>);
    await user.click(screen.getByRole("button", { name: "Options" }));
    const [short, long] = [screen.getByTestId("short"), screen.getByTestId("long")];
    short.focus();
    await user.tab();
    expect(document.activeElement).toBe(long);
    await user.tab();
    expect(document.activeElement).toBe(short);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(long);
    expect(screen.getByTestId("menu")).toBeInTheDocument();
  });

  it("portal: Tab past its last row goes on from its button, and Shift+Tab before its first row goes back to it, closing it", async () => {
    // Hung on the page's body, the menu came last in the Tab order: from a call's Devices menu Tab went to the page
    // behind the whole-window call (Skip to content, New chat, Join chat), the menu still open, and Enter worked them unseen.
    function Trapped() {
      const box = useRef<HTMLDivElement>(null);
      useTabTrap(box);
      return <><button>Behind</button><div ref={box} role="dialog" aria-label="Call"><Harness portal /><button>After</button></div></>;
    }
    const { user } = renderApp(<Trapped />);
    const options = screen.getByRole("button", { name: "Options" });
    await user.click(options);
    screen.getByTestId("long").focus();
    await user.tab();
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After" }));

    await user.click(options);
    screen.getByTestId("short").focus();
    await user.tab({ shift: true });
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(options);

    // Between its rows Tab still goes from one to the next.
    await user.click(options);
    screen.getByTestId("short").focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId("long"));
  });

  it("closes on Escape", async () => {
    const { user } = renderApp(<Harness />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
  });

  it("writes a red row (Remove, Delete) in danger's ink, which reads at 4.5:1 on the menu and on a row under the pointer", () => {
    renderApp(<MenuItem testId="remove" danger onClick={() => {}}>Remove</MenuItem>);
    const row = screen.getByTestId("remove");
    // Danger's own red read 3.8:1 on Cyan dark's hovered or focused row (#ea4335 on #142840), 3.6:1 at rest on Classic dark.
    expect(row).toHaveClass("text-danger-ink");
    expect(row).not.toHaveClass("text-danger");
  });
});

/** A menu whose rows open a dialog, focus a field, or do nothing more; the dialog keeps what had the focus before it. */
function Opener() {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  const anchor = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  return <div ref={anchor}>
    <button onClick={() => setOpen(o => !o)}>Options</button>
    <input ref={field} aria-label="Field" />
    <Menu testId="menu" open={open} onClose={() => setOpen(false)} anchorRef={anchor}>
      <MenuItem testId="dialog" onClick={() => { setOpen(false); setDialog(true); }}>Show QR code</MenuItem>
      <MenuItem testId="field" onClick={() => { field.current?.focus(); setOpen(false); }}>Search</MenuItem>
      <MenuItem testId="plain" onClick={() => setOpen(false)}>Pin</MenuItem>
    </Menu>
    {dialog && <Dialog onClose={() => setDialog(false)} />}
  </div>;
}

function Dialog({ onClose }: { onClose(): void }) {
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    done.current?.focus();
    return () => { if (before?.isConnected) before.focus(); };
  }, []);
  return <div role="dialog" aria-label="QR code"><button ref={done} onClick={onClose}>Done</button></div>;
}

describe("Menu: the focus goes back to its button", () => {
  it("after a row is chosen with the keys, and after the dialog that row opened closes", async () => {
    const { user } = renderApp(<Opener />);
    const options = screen.getByRole("button", { name: "Options" });
    await user.click(options);
    screen.getByTestId("plain").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(options);

    await user.click(options);
    screen.getByTestId("dialog").focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(document.activeElement).toBe(options);
  });

  it("after Escape on a row", async () => {
    const { user } = renderApp(<Opener />);
    const options = screen.getByRole("button", { name: "Options" });
    await user.click(options);
    screen.getByTestId("plain").focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(options);
  });

  it("not when a row moved the focus elsewhere, nor to a field the menu opened from", async () => {
    const { user } = renderApp(<Opener />);
    await user.click(screen.getByRole("button", { name: "Options" }));
    screen.getByTestId("field").focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Field" }));

    // Opened while typing (a long press on a phone): closing does not focus the field again, which would bring the
    // keyboard back up.
    const field = screen.getByRole("textbox", { name: "Field" });
    field.focus();
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    expect(document.activeElement).toBe(field);
    screen.getByTestId("plain").focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("menu")).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(field);
  });
});

describe("Menu: the group's options speak the app's language", () => {
  it("in Portuguese", async () => {
    fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ status: "active", epoch: 1, isAdmin: true })] });
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1", language: "pt" });
    await user.click(screen.getByTitle("Opções"));
    const menu = screen.getByTestId("group-options-menu");
    expect(within(menu).getAllByRole("button").map(b => b.textContent)).toEqual(["Membros…", "Silenciar notificações…", "Mover para pasta…", "Buscar", "Renovar chaves", "Sair do grupo", "Apagar deste dispositivo"]);
  });
});
