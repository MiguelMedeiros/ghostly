import { act, fireEvent, screen } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JumpToLatest } from "../../components/chat/JumpToLatest";
import { memo, useMemo } from "react";
import { forgetChatScroll, leftOn, NEW_ROW_TOP_PX, revealInChat, useChatScroll, type ScrollRow } from "../../hooks/useChatScroll";
import { MAX_ROWS, OPEN_ROWS, PAGE_ROWS, revealMessage, useRowWindow } from "../../hooks/useRowWindow";
import { jumpToMessage } from "../../lib/replies";
import { renderApp } from "../render";

// covers: chat.scroll

/**
 * happy-dom has no layout, so the list gets one here: a 300 px tall view over rows 50 px tall each (or what `heights`
 * says), stacked in order. Setting `scrollTop` clamps and fires `scroll`, as a browser does.
 */
const VIEW = 300;
/** The list's height now: shorter when something under it (the composer) grows. */
let view = VIEW;
const ROW = 50;
/** What the column holds above the rows (the pairing scene, the invite): shorter when the column gets wider. */
let above = 0;
const heights = new Map<string, number>();
/** Rows still in their entry animation, and how far down it draws them for now (a transform: the layout does not move). */
const entering = new Map<string, number>();
const positions = new WeakMap<Element, number>();
const isList = (el: Element) => el instanceof HTMLElement && el.dataset.testid === "list";
/**
 * What takes room in the list: the rows, and a folded run's own row (`data-fold`, a bot's routine cards) in place of
 * the rows folded in it: those are in `hidden`, display: none, with no box at all.
 */
const rowsIn = (el: Element) => [...el.querySelectorAll<HTMLElement>("[data-message-id], [data-fold]")].filter(row => !row.closest("[hidden]"));
const heightOf = (row: HTMLElement) => row.dataset.fold !== undefined ? ROW : heights.get(row.dataset.messageId!) ?? ROW;
const contentHeight = (el: Element) => rowsIn(el).reduce((sum, row) => sum + heightOf(row), above);
const maxTop = (el: Element) => Math.max(0, contentHeight(el) - view);

function inherited(name: string): PropertyDescriptor {
  for (let proto: object | null = Element.prototype; proto; proto = Object.getPrototypeOf(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (d) return d;
  }
  throw new Error(name);
}

let observed: ResizeObserverCallback[] = [];
/** A picture or a video changed a row's height: what the ResizeObserver would say. */
const resized = () => act(() => { for (const callback of observed) callback([], {} as ResizeObserver); });

/** The lists whose scroll events wait for the next frame (`inFrames`); null: each comes at once. */
let frame: Set<HTMLElement> | null = null;
/**
 * `fn` with scroll events as a browser sends them: at the next frame, one per list, after the code that moved it went
 * on (and noted where it put it). Then the frames go by until none is left.
 */
function inFrames(fn: () => void) {
  frame = new Set();
  try {
    fn();
    for (let i = 0; i < 10 && frame.size; i++) {
      const due = [...frame];
      frame.clear();
      act(() => { for (const el of due) el.dispatchEvent(new Event("scroll")); });
    }
  } finally {
    frame = null;
  }
}

beforeAll(() => {
  const top = inherited("scrollTop");
  const rect = Element.prototype.getBoundingClientRect;
  Object.defineProperties(HTMLElement.prototype, {
    scrollHeight: { configurable: true, get(this: HTMLElement) { return isList(this) ? Math.max(view, contentHeight(this)) : 0; } },
    clientHeight: { configurable: true, get(this: HTMLElement) { return isList(this) ? view : 0; } },
    scrollTop: {
      configurable: true,
      get(this: HTMLElement) { return isList(this) ? positions.get(this) ?? 0 : top.get!.call(this); },
      set(this: HTMLElement, value: number) {
        if (!isList(this)) { top.set!.call(this, value); return; }
        const next = Math.min(maxTop(this), Math.max(0, value));
        if (next === (positions.get(this) ?? 0)) return;
        positions.set(this, next);
        if (frame) frame.add(this);
        else this.dispatchEvent(new Event("scroll"));
      },
    },
    scrollTo: { configurable: true, value(this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top ?? 0; } },
    getBoundingClientRect: {
      configurable: true,
      value(this: HTMLElement) {
        if (isList(this)) return new DOMRect(0, 0, 400, view);
        const list = this.closest<HTMLElement>("[data-testid='list']");
        if (!list || (!this.dataset.messageId && this.dataset.fold === undefined)) return rect.call(this);
        if (this.closest("[hidden]")) return new DOMRect(0, 0, 0, 0);
        let y = above - list.scrollTop;
        for (const row of rowsIn(list)) {
          if (row === this) return new DOMRect(0, y + (entering.get(row.dataset.messageId!) ?? 0), 400, heightOf(row));
          y += heightOf(row);
        }
        return rect.call(this);
      },
    },
    getAnimations: {
      configurable: true,
      value(this: HTMLElement) {
        const id = this.dataset.messageId;
        return id && entering.has(id) ? [{ finish: () => { entering.delete(id); } }] : [];
      },
    },
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { observed.push(callback); }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterAll(() => {
  for (const name of ["scrollHeight", "clientHeight", "scrollTop", "scrollTo", "getBoundingClientRect", "getAnimations"]) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  vi.unstubAllGlobals();
});

beforeEach(() => { heights.clear(); entering.clear(); observed = []; view = VIEW; above = 0; forgetChatScroll(); });

/** `fold`: rows drawn folded into one row (a bot's routine run), in `hidden` as RoutineStack draws them. */
function Timeline({ rows, chat = "chat-1", fold = [] }: { rows: ScrollRow[]; chat?: string; fold?: string[] }) {
  const jump = useChatScroll({ rows, chat });
  const row = (r: ScrollRow) => <div key={r.id} data-message-id={r.id}>{r.id}</div>;
  const folded = rows.filter(r => fold.includes(r.id));
  return (
    <div>
      <div ref={jump.listRef} data-testid="list" data-message-list>
        <div ref={jump.columnRef}>{rows.map(r => !fold.includes(r.id) ? row(r)
          : r === folded[0] ? <div key="fold" data-fold data-testid="fold"><div hidden>{folded.map(row)}</div></div> : null)}</div>
      </div>
      <JumpToLatest count={jump.count} far={jump.far} onJump={jump.toNew} />
      <textarea data-testid="composer" />
    </div>
  );
}

const theirs = (from: number, n: number): ScrollRow[] => Array.from({ length: n }, (_, i) => ({ id: `peer_${from + i}`, mine: false }));
const list = () => screen.getByTestId("list");
const pill = () => screen.queryByTestId("jump-latest");
/** The user scrolls the list to `top`. */
const scrollTo = (top: number) => act(() => { list().scrollTop = top; });
const topOf = (id: string) => list().querySelector<HTMLElement>(`[data-message-id="${id}"]`)!.getBoundingClientRect().top;

describe("the chat timeline's scrolling", () => {
  it("opens at the bottom, and at the bottom a new message keeps it there", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    expect(list().scrollTop).toBe(200);
    rerender(<Timeline rows={[...rows, ...theirs(10, 1)]} />);
    expect(list().scrollTop).toBe(250);
    expect(pill()).toBeNull();
  });

  it("scrolled up, a new message leaves the view where it was and the pill counts it", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(60);
    const before = topOf("peer_2");
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    expect(list().scrollTop).toBe(60);
    expect(topOf("peer_2")).toBe(before);
    expect(pill()).toHaveAttribute("data-count", "3");
    expect(pill()).toHaveAccessibleName("3 new messages, scroll to bottom");
    expect(screen.getByTestId("jump-latest-label")).toHaveTextContent("3 new");
  });

  it("scrolled up, older history coming in above is not new, and the view stays on its message", () => {
    const rows = theirs(100, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(60);
    const before = topOf("peer_102");
    rerender(<Timeline rows={[...theirs(0, 100), ...rows, ...theirs(110, 1)]} />);
    resized();
    expect(topOf("peer_102")).toBe(before);
    expect(pill()).toHaveAttribute("data-count", "1");
  });

  it("scrolled up, a late catch-up of older messages (a group syncing after a reconnect) is not new and leaves the pill's target", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    const newer = theirs(10, 20);
    rerender(<Timeline rows={[...rows, ...newer]} />);
    expect(pill()).toHaveAttribute("data-count", "20");
    // Older than the last message seen: each goes in its place by time, not at the end.
    const late = [...rows.slice(0, 4), { id: "late_1", mine: false }, ...rows.slice(4), { id: "late_2", mine: false }, ...newer];
    rerender(<Timeline rows={late} />);
    expect(pill()).toHaveAttribute("data-count", "20");
    // A newer one still counts.
    rerender(<Timeline rows={[...late, ...theirs(30, 1)]} />);
    expect(pill()).toHaveAttribute("data-count", "21");
    // The pill still goes to the first new message, not to a late old one.
    await user.click(pill()!);
    expect(topOf("peer_10")).toBe(NEW_ROW_TOP_PX);
  });

  it("one new message is said in the singular", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 1)]} />);
    expect(pill()).toHaveAccessibleName("1 new message, scroll to bottom");
  });

  it("the pill goes down to the new messages and clears", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    await user.click(pill()!);
    expect(list().scrollTop).toBe(350);
    expect(pill()).toBeNull();
  });

  it("pressed from the keyboard, the pill leaves the focus on the list, and Tab goes on to the composer", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    pill()!.focus();
    await user.keyboard("{Enter}");
    expect(pill()).toBeNull();
    expect(list()).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId("composer")).toHaveFocus();
    // The list was a stop only while it held that focus.
    expect(list()).not.toHaveAttribute("tabindex");
  });

  it("pressed from the keyboard twice (the first new one, then the bottom), the focus stays on the pill and then goes to the list", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 20)]} />);
    pill()!.focus();
    await user.keyboard("{Enter}");
    expect(pill()).toHaveFocus();
    await user.keyboard(" ");
    expect(pill()).toBeNull();
    expect(list()).toHaveFocus();
  });

  it("pressed with a mouse, the pill moves no focus to the list", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    await user.click(pill()!);
    expect(pill()).toBeNull();
    expect(list()).not.toHaveFocus();
    expect(list()).not.toHaveAttribute("tabindex");
  });

  it("pressed from the keyboard and then left, the pill going away later moves no focus", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 20)]} />);
    pill()!.focus();
    await user.keyboard("{Enter}");
    expect(pill()).toHaveFocus();
    // The person's own move: out of the pill, to nothing.
    act(() => pill()!.blur());
    await act(() => new Promise(resolve => setTimeout(resolve)));
    scrollTo(1_200);
    expect(pill()).toBeNull();
    expect(list()).not.toHaveFocus();
  });

  it("with more new than a screen, the pill stops at the first new one", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 20)]} />);
    expect(pill()).toHaveAttribute("data-count", "20");
    await user.click(pill()!);
    // peer_10 starts at 500: it goes a little below the top of the view, under the date stuck there.
    expect(list().scrollTop).toBe(500 - NEW_ROW_TOP_PX);
    expect(topOf("peer_10")).toBe(NEW_ROW_TOP_PX);
    // Nothing counted any more; still far from the bottom, so the plain ↓ stays.
    expect(pill()).toHaveAttribute("data-count", "0");
    expect(pill()).toHaveAccessibleName("Scroll to bottom");
  });

  it("the pill goes to a bot's routine cards folded into one row, not up: their rows have no box", async () => {
    const rows = theirs(0, 10), cards = theirs(10, 3).map(r => ({ ...r, id: `card_${r.id}` }));
    const fold = cards.map(r => r.id);
    const { rerender, user } = renderApp(<Timeline rows={rows} fold={fold} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...cards, ...theirs(13, 20)]} fold={fold} />);
    expect(pill()).toHaveAttribute("data-count", "23");
    await user.click(pill()!);
    // The folded row starts at 500: it went up to the list's top, and the count was cleared.
    expect(list().scrollTop).toBe(500 - NEW_ROW_TOP_PX);
    expect(screen.getByTestId("fold").getBoundingClientRect().top).toBe(NEW_ROW_TOP_PX);
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("scrolled up with a folded run below the view's top, the view is held on its first row in view", () => {
    const rows = [...theirs(0, 10), ...theirs(10, 3).map(r => ({ ...r, id: `card_${r.id}` })), ...theirs(13, 10)];
    renderApp(<Timeline rows={rows} fold={["card_peer_10", "card_peer_11", "card_peer_12"]} />);
    scrollTo(100);
    const before = topOf("peer_2");
    // A picture loads in a row in view, under the first one: that first row stays where it is.
    heights.set("peer_3", 150);
    resized();
    expect(topOf("peer_2")).toBe(before);
  });

  it("reaching the bottom by hand clears the count", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 2)]} />);
    expect(pill()).toHaveAttribute("data-count", "2");
    scrollTo(10_000);
    expect(pill()).toBeNull();
  });

  it("what I send goes to the bottom, wherever I was", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 1)]} />);
    rerender(<Timeline rows={[...rows, ...theirs(10, 1), { id: "me_1", mine: true }]} />);
    expect(list().scrollTop).toBe(300);
    expect(pill()).toBeNull();
  });

  it("a reaction or an edit (the same ids) is not new and moves nothing", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(40);
    rerender(<Timeline rows={rows.map(row => ({ ...row }))} />);
    expect(list().scrollTop).toBe(40);
    expect(pill()).toBeNull();
  });

  it("a picture loading above keeps the message in view where it was; one below moves nothing", () => {
    const rows = theirs(0, 20);
    renderApp(<Timeline rows={rows} />);
    scrollTo(120);
    // peer_2 is the first row still in view, 20 px above its top edge.
    expect(topOf("peer_2")).toBe(-20);
    heights.set("peer_0", 250);
    resized();
    expect(topOf("peer_2")).toBe(-20);
    expect(list().scrollTop).toBe(320);
    heights.set("peer_15", 400);
    resized();
    expect(list().scrollTop).toBe(320);
    expect(topOf("peer_2")).toBe(-20);
  });

  it("scrolled up with only a sliver of a row at the top, that row laying out at its real size moves none of the rows in view", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    // peer_2 shows its last pixel; peer_3 is the first row read.
    scrollTo(149);
    expect(topOf("peer_3")).toBe(1);
    // peer_2 was drawn at the typical height until it came near the view (content-visibility): its real one is shorter.
    heights.set("peer_2", 22);
    resized();
    expect(topOf("peer_3")).toBe(1);
    // Taller, the same.
    heights.set("peer_2", 120);
    resized();
    expect(topOf("peer_3")).toBe(1);
  });

  it("at the bottom, a picture that loads keeps the view at the bottom", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    heights.set("peer_9", 300);
    resized();
    expect(list().scrollTop).toBe(450);
  });

  it("opening, pictures that load before the first scroll event still leave it at the last message", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(200);
    // A browser fires the open's own scroll event a frame later; by then pictures have loaded and the list is taller.
    heights.set("peer_7", 200);
    heights.set("peer_9", 300);
    act(() => { fireEvent.scroll(list()); });
    resized();
    expect(list().scrollTop).toBe(600);
    expect(pill()).toBeNull();
  });

  it("at the bottom, content that grows keeps it there until a hand scrolls up", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    heights.set("peer_9", 300);
    act(() => { fireEvent.scroll(list()); });
    resized();
    expect(list().scrollTop).toBe(450);
    scrollTo(100);
    heights.set("peer_8", 200);
    act(() => { fireEvent.scroll(list()); });
    resized();
    expect(list().scrollTop).toBe(100);
  });

  it("just opened, content growing again and again (pictures, previews, a voice bubble) keeps the last message in view", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    expect(list().scrollTop).toBe(700);
    for (const [id, height] of [["peer_19", 180], ["peer_12", 240], ["peer_18", 90], ["peer_3", 400]] as const) {
      heights.set(id, height);
      resized();
      expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
    }
    expect(pill()).toBeNull();
  });

  it("at the bottom, the list getting shorter (the composer growing with a draft) keeps the last message in view", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(200);
    view = 220;
    resized();
    expect(list().scrollTop).toBe(280);
    expect(list().scrollHeight - list().scrollTop - list().clientHeight).toBe(0);
  });

  it("at the bottom, a phone turned on its side (the list much shorter, the browser moving the view first) stays at the bottom", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(200);
    // The scroll event comes before the ResizeObserver's: the browser kept the view's top about where it was.
    act(() => { view = 120; list().scrollTop = 190; });
    expect(list().scrollTop).toBe(380);
    resized();
    expect(list().scrollTop).toBe(380);
    expect(pill()).toBeNull();
  });

  it("a tap on the list just before the phone turns (Play on a video) is not a hand scrolling it", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    fireEvent.pointerDown(list());
    fireEvent.pointerUp(window);
    act(() => { view = 120; list().scrollTop = 190; });
    expect(list().scrollTop).toBe(380);
  });

  it("the list resizing under a finger held on it: the view stays where the hand put it", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    fireEvent.pointerDown(list());
    act(() => { view = 120; list().scrollTop = 150; });
    fireEvent.pointerUp(window);
    expect(list().scrollTop).toBe(150);
  });

  it("scrolled up, the list resizing keeps the messages at its bottom edge in place", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    scrollTo(60);
    // peer_7 is the last message in view, its top 10 px above the view's bottom edge.
    expect(topOf("peer_7") - VIEW).toBe(-10);
    act(() => { view = 120; list().scrollTop = 70; });
    // A chat keeps its bottom, as it does at the bottom and when a keyboard comes up: the messages it was showing there
    // are still there, not scrolled out below a shorter view.
    expect(topOf("peer_7") - view).toBe(-10);
    expect(list().scrollTop).toBe(240);
    // And back: the same messages where they were.
    act(() => { view = VIEW; });
    resized();
    expect(topOf("peer_7") - VIEW).toBe(-10);
    expect(list().scrollTop).toBe(60);
  });

  it("scrolled up, a phone turned on its side while what is above the rows gets shorter stays on its messages, not at the top", () => {
    // The pairing scene above the first message, 350 px tall upright and 80 px on its side (two panes, wider).
    above = 350;
    renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(550);
    // A little up (Play on a video scrolled it into view): the first message 80 px below the view's top.
    fireEvent.wheel(list());
    scrollTo(270);
    expect(topOf("peer_0")).toBe(80);
    expect(topOf("peer_4") - VIEW).toBe(-20);
    fireEvent.pointerUp(window);
    // Turned: the list much shorter and the scene too, the scroll position unchanged (still in range, no scroll event).
    act(() => { above = 80; view = 120; });
    resized();
    expect(list().scrollTop).toBeGreaterThan(0);
    expect(topOf("peer_4") - view).toBe(-20);
    expect(list().scrollTop).toBe(180);
  });

  it("at the bottom, the browser pulling the view a little up with no hand on it goes back to the bottom", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(200);
    // The composer sizes itself to its text: for an instant the list is 66 px taller, and the browser clamps the view to
    // it. The list is its old height again by the time anything looks, so nothing reports a new size.
    act(() => { list().scrollTop = 134; });
    expect(list().scrollTop).toBe(200);
    expect(pill()).toBeNull();
  });

  it("at the bottom, the browser moving the view far up as rows lay out, with no hand on it, goes back to the bottom", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    expect(list().scrollTop).toBe(700);
    // WebKit, laying out a chat just opened (link pictures taking their placeholders' place, the pairing scene coming in
    // above the rows), moves the view 600 px up by itself, and says so before the ResizeObserver says the list grew.
    act(() => { above = 300; list().scrollTop = 100; });
    resized();
    expect(list().scrollHeight - list().scrollTop - list().clientHeight).toBe(0);
    expect(pill()).toBeNull();
    // With nothing laid out meanwhile, a move with no wheel or touch (a screen reader, find in page) stays where it went.
    scrollTo(300);
    resized();
    expect(list().scrollTop).toBe(300);
  });

  it("at the bottom, a hand's small scroll up stays where the hand put it", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    fireEvent.wheel(list());
    act(() => { list().scrollTop = 140; });
    expect(list().scrollTop).toBe(140);
    // A press on the list (dragging its scrollbar) is a hand too.
    fireEvent.pointerDown(list());
    act(() => { list().scrollTop = 150; });
    fireEvent.pointerUp(window);
    expect(list().scrollTop).toBe(150);
  });

  it("scrolled up by hand, content growing above and below keeps the message it shows in place", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    fireEvent.wheel(list());
    scrollTo(300);
    const before = topOf("peer_7");
    heights.set("peer_2", 300);
    heights.set("peer_19", 300);
    resized();
    expect(topOf("peer_7")).toBe(before);
    expect(list().scrollTop).toBe(550);
  });

  it("far from the bottom with nothing new, a plain ↓ shows; near it, nothing", async () => {
    const { user } = renderApp(<Timeline rows={theirs(0, 30)} />);
    expect(pill()).toBeNull();
    scrollTo(100);
    expect(pill()).toHaveAttribute("data-count", "0");
    expect(pill()).toHaveAccessibleName("Scroll to bottom");
    await user.click(pill()!);
    expect(list().scrollTop).toBe(1200);
    expect(pill()).toBeNull();
  });

  it("on the way down after ↓, a new message or a picture loading does not leave the view halfway", async () => {
    const rows = theirs(0, 30);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    // A smooth scroll still under way: it has only got halfway when the rest happens.
    const halfway = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      this.scrollTop = ((options as ScrollToOptions).top ?? 0) / 2;
    });
    await user.click(pill()!);
    halfway.mockRestore();
    expect(list().scrollTop).toBeLessThan(1200);
    rerender(<Timeline rows={[...rows, ...theirs(30, 1)]} />);
    expect(list().scrollTop).toBe(1250);
    expect(pill()).toBeNull();
  });

  it("scrolling by hand on the way down stops it there", async () => {
    const rows = theirs(0, 30);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    const halfway = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      this.scrollTop = ((options as ScrollToOptions).top ?? 0) / 2;
    });
    await user.click(pill()!);
    halfway.mockRestore();
    fireEvent.wheel(list());
    scrollTo(400);
    rerender(<Timeline rows={[...rows, ...theirs(30, 1)]} />);
    expect(list().scrollTop).toBe(400);
    expect(pill()).toHaveAttribute("data-count", "1");
  });

  it("a scrolling key on the way down stops it there, as a wheel does", async () => {
    const { user } = renderApp(<Timeline rows={theirs(0, 30)} />);
    scrollTo(0);
    const halfway = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      this.scrollTop = ((options as ScrollToOptions).top ?? 0) / 2;
    });
    await user.click(pill()!);
    halfway.mockRestore();
    fireEvent.keyDown(document.body, { key: "PageUp" });
    scrollTo(400);
    // A row laying out after it: the view stays where the key put it, not back on the way down.
    resized();
    expect(list().scrollTop).toBe(400);
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("End or Ctrl/Cmd+↓ jumps to the bottom, but not from a text field", () => {
    renderApp(<Timeline rows={theirs(0, 30)} />);
    scrollTo(0);
    fireEvent.keyDown(screen.getByTestId("composer"), { key: "End" });
    expect(list().scrollTop).toBe(0);
    fireEvent.keyDown(document.body, { key: "End" });
    expect(list().scrollTop).toBe(1200);
    scrollTo(0);
    fireEvent.keyDown(document.body, { key: "ArrowDown", metaKey: true });
    expect(list().scrollTop).toBe(1200);
    scrollTo(0);
    fireEvent.keyDown(document.body, { key: "ArrowDown", ctrlKey: true });
    expect(list().scrollTop).toBe(1200);
  });

  it("End or Ctrl/Cmd+↓ leaves the chat where it is behind a dialog (Members, Forward, Delete chat), and the key to the dialog", () => {
    const { rerender } = renderApp(<><Timeline rows={theirs(0, 30)} /><dialog open data-testid="dialog"><button type="button">Close</button></dialog></>);
    scrollTo(0);
    rerender(<><Timeline rows={theirs(0, 31)} /><dialog open data-testid="dialog"><button type="button">Close</button></dialog></>);
    expect(pill()).toHaveAttribute("data-count", "1");
    const button = screen.getByRole("button", { name: "Close" });
    for (const [target, init] of [[button, { key: "End" }], [button, { key: "ArrowDown", ctrlKey: true }], [document.body, { key: "End" }]] as const) {
      // Not taken: in the dialog, End scrolls what holds the focus.
      expect(fireEvent.keyDown(target, init)).toBe(true);
      expect(list().scrollTop).toBe(0);
    }
    expect(pill()).toHaveAttribute("data-count", "1");
  });

  it("a jump to a message (a quote's, a search's) from the bottom lands on it, not back at the bottom", () => {
    const { rerender } = renderApp(<Timeline rows={theirs(0, 40)} />);
    expect(list().scrollTop).toBe(1700);
    // A smooth scroll, a frame at a time, a picture laying out on the way; anyone else setting the scroll cancels it.
    let frames: number[] = [];
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => { frames = [1690, 1600, 900, 125]; });
    act(() => { jumpToMessage("peer_5", list()); });
    let at = list().scrollTop;
    for (const frame of frames) {
      if (list().scrollTop !== at) break;
      scrollTo(frame);
      at = frame;
      resized();
    }
    into.mockRestore();
    // In the middle of the view: (300 - 50) / 2.
    expect(topOf("peer_5")).toBe(125);
    // It stays there: the contact's next message is counted, not followed.
    rerender(<Timeline rows={[...theirs(0, 40), ...theirs(40, 1)]} />);
    expect(topOf("peer_5")).toBe(125);
    expect(pill()).toHaveAttribute("data-count", "1");
  });

  it("at the bottom, what a person opened inside the last message, above what they pressed (a request's review), shows from its top under the day's date, and stays there", () => {
    const { rerender } = renderApp(<Timeline rows={theirs(0, 10)} />);
    expect(list().scrollTop).toBe(200);
    // The review comes in 80 px down the last row and makes it 600 px tall. It is shown before the resize reaches the
    // list, which still has the view where it was: there the review is in view, until the view follows the bottom.
    heights.set("peer_9", 600);
    const row = list().querySelector<HTMLElement>('[data-message-id="peer_9"]')!;
    const review = document.createElement("section");
    Object.defineProperty(review, "getBoundingClientRect", { value: () => new DOMRect(0, row.getBoundingClientRect().top + 80, 400, 400) });
    row.append(review);
    expect(review.getBoundingClientRect().top).toBe(330);
    // The scroll event comes at the next frame, as a browser sends it: with no hand on the list, it is not a hand's.
    inFrames(() => { act(() => { revealInChat(review); }); });
    expect(review.getBoundingClientRect().top).toBe(NEW_ROW_TOP_PX);
    resized();
    expect(review.getBoundingClientRect().top).toBe(NEW_ROW_TOP_PX);
    // It stays there: a picture laying out above it, then the contact's next message, counted and not followed.
    heights.set("peer_2", 120);
    resized();
    expect(review.getBoundingClientRect().top).toBe(NEW_ROW_TOP_PX);
    rerender(<Timeline rows={[...theirs(0, 10), ...theirs(10, 1)]} />);
    expect(review.getBoundingClientRect().top).toBe(NEW_ROW_TOP_PX);
    expect(pill()).toHaveAttribute("data-count", "1");
  });

  it("what a person opened that already shows from its top under the day's date moves nothing", () => {
    renderApp(<Timeline rows={theirs(0, 10)} />);
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const review = document.createElement("section");
    Object.defineProperty(review, "getBoundingClientRect", { value: () => new DOMRect(0, NEW_ROW_TOP_PX, 400, 100) });
    list().querySelector('[data-message-id="peer_9"]')!.append(review);
    inFrames(() => { act(() => { revealInChat(review); }); });
    expect(list().scrollTop).toBe(200);
    // The chat took it: the browser is not asked to scroll it into view as well.
    expect(into).not.toHaveBeenCalled();
    into.mockRestore();
    // Still at the bottom: the contact's next message is followed.
    heights.set("peer_9", 100);
    resized();
    expect(list().scrollTop).toBe(250);
  });

  it("a jump gliding to a message glides all the way while rows on its way lay out, with no leap in one frame", () => {
    // Rows never drawn take a typical height (90 px, index.css's content-visibility), their real one once near the view.
    for (let i = 0; i < 40; i++) heights.set(`peer_${i}`, 90);
    renderApp(<Timeline rows={theirs(0, 40)} />);
    const drawNear = () => {
      for (const row of rowsIn(list())) {
        const box = row.getBoundingClientRect();
        if (box.bottom > -VIEW && box.top < 2 * VIEW) heights.delete(row.dataset.messageId!);
      }
    };
    drawNear();
    // The match itself was drawn before (the rows between it and the view were not).
    heights.delete("peer_25");
    resized();
    // The browser's smooth scroll: up to 100 px a frame toward where it was sent. Setting the scroll stops it; a smooth
    // scrollTo starts it again from where it is.
    let goal: number | null = null;
    let sent = 0;
    const into = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      goal = list().scrollTop + this.getBoundingClientRect().top - (VIEW - this.getBoundingClientRect().height) / 2;
    });
    const to = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      const top = typeof options === "object" ? options.top ?? 0 : 0;
      if (typeof options === "object" && options.behavior === "smooth") { goal = top; sent++; }
      else { goal = null; this.scrollTop = top; }
    });
    act(() => { jumpToMessage("peer_25", list()); });
    /** The most the match moved on screen in a frame. */
    let largest = 0;
    for (let frame = 0; frame < 100 && goal !== null; frame++) {
      const before = list().scrollTop, was = topOf("peer_25"), sentBefore = sent;
      const step = Math.max(-100, Math.min(100, goal - before));
      scrollTo(before + step);
      if (list().scrollTop === goal) goal = null;
      drawNear();
      resized();
      largest = Math.max(largest, Math.abs(topOf("peer_25") - was));
      // Set by someone else, and not sent on again: the glide stops where it was put.
      if (list().scrollTop !== before + step && sent === sentBefore) goal = null;
    }
    into.mockRestore();
    to.mockRestore();
    // A frame's glide, and a row above it taking its real height in that frame (90 - 50).
    expect(largest).toBeLessThanOrEqual(140);
    // In the middle of the view: (300 - 50) / 2.
    expect(topOf("peer_25")).toBe(125);
  });

  it("the pill is a button reached with Tab", async () => {
    const rows = theirs(0, 10);
    const { rerender, user } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    await user.tab();
    expect(pill()).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(list().scrollTop).toBe(350);
  });

  it("another chat opens at its bottom with nothing counted", () => {
    const rows = theirs(0, 10);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    scrollTo(0);
    rerender(<Timeline rows={[...rows, ...theirs(10, 3)]} />);
    expect(pill()).toHaveAttribute("data-count", "3");
    rerender(<Timeline chat="chat-2" rows={theirs(100, 12)} />);
    expect(list().scrollTop).toBe(300);
    expect(pill()).toBeNull();
  });

  it("a chat left scrolled up opens again on the same message, even with pictures loading above it", () => {
    const rows = theirs(0, 20);
    const { rerender, unmount } = renderApp(<Timeline rows={rows} />);
    scrollTo(130);
    expect(topOf("peer_2")).toBe(-30);
    // Another chat, then back: the same component, or a new one (the chat screen mounts again).
    rerender(<Timeline chat="chat-2" rows={theirs(100, 12)} />);
    expect(list().scrollTop).toBe(300);
    rerender(<Timeline rows={[...rows, ...theirs(20, 2)]} />);
    expect(topOf("peer_2")).toBe(-30);
    expect(pill()).toHaveAttribute("data-count", "0");
    unmount();
    renderApp(<Timeline rows={[...rows, ...theirs(20, 2)]} />);
    expect(topOf("peer_2")).toBe(-30);
    heights.set("peer_0", 250);
    act(() => { fireEvent.scroll(list()); });
    resized();
    expect(topOf("peer_2")).toBe(-30);
  });

  it("a chat left scrolled up opens exactly on its message while its bubbles still play their entry animation", () => {
    const rows = theirs(0, 20);
    const { unmount } = renderApp(<Timeline rows={rows} />);
    scrollTo(130);
    expect(topOf("peer_2")).toBe(-30);
    unmount();
    // Opened again seconds after a message came: each bubble starts its entry drawn 13 px down.
    for (const row of rows) entering.set(row.id, 13);
    renderApp(<Timeline rows={rows} />);
    entering.clear();
    expect(Math.abs(topOf("peer_2") + 30)).toBeLessThanOrEqual(1);
    expect(list().scrollTop).toBe(130);
  });

  it("a chat left at its bottom opens at its bottom, with what came meanwhile", () => {
    const rows = theirs(0, 20);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    rerender(<Timeline chat="chat-2" rows={theirs(100, 12)} />);
    rerender(<Timeline rows={[...rows, ...theirs(20, 5)]} />);
    expect(list().scrollTop).toBe(950);
    expect(pill()).toBeNull();
  });

  it("the message a chat was left on is gone: it opens at its bottom", () => {
    const rows = theirs(0, 20);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    // Left on peer_3, the first row that starts in the view.
    scrollTo(130);
    rerender(<Timeline chat="chat-2" rows={theirs(100, 12)} />);
    rerender(<Timeline rows={rows.slice(4)} />);
    expect(list().scrollTop).toBe(500);
  });

  it("a list taken off screen (a chat kept for a call) keeps its place", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    scrollTo(130);
    // display: none, as a browser does it: no size, and the scroll position back at 0.
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(0);
    scrollTo(0);
    resized();
    height.mockRestore();
    resized();
    expect(topOf("peer_2")).toBe(-30);
    expect(list().scrollTop).toBe(130);
  });
});

/**
 * A chat kept loaded while another one is on screen (it is on a call, or a mini-app runs in it), then shown again.
 * Chromium brings its list back where it was, with no event. WebKit (Safari, the macOS and Linux apps) brings it back
 * at the top and says so with a scroll event, at the list's full size, before anything says the size changed.
 */
describe("a list off screen and back, as WebKit brings it", () => {
  const awayAndBack = () => {
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(0);
    resized();
    height.mockRestore();
    scrollTo(0);
    resized();
  };

  it("left at its bottom, it is back at its bottom, and is still remembered there", () => {
    const rows = theirs(0, 20);
    const { rerender } = renderApp(<Timeline rows={rows} />);
    expect(list().scrollTop).toBe(700);
    awayAndBack();
    expect(list().scrollTop).toBe(700);
    expect(pill()).toBeNull();
    // What came while it was back keeps it at the bottom, and so does opening it again later.
    rerender(<Timeline rows={[...rows, ...theirs(20, 1)]} />);
    expect(list().scrollTop).toBe(750);
    rerender(<Timeline chat="chat-2" rows={theirs(100, 12)} />);
    rerender(<Timeline rows={[...rows, ...theirs(20, 1)]} />);
    expect(list().scrollTop).toBe(750);
  });

  it("left scrolled up, it is back on the same message", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    scrollTo(130);
    awayAndBack();
    expect(topOf("peer_2")).toBe(-30);
    expect(list().scrollTop).toBe(130);
  });

  it("a long chat is back on its last rows: none older come into the page", () => {
    renderApp(<WindowTimeline rows={theirs(0, 1_000)} />);
    awayAndBack();
    expect(rowsIn(list()).length).toBe(OPEN_ROWS);
    expect(list().scrollTop).toBe(OPEN_ROWS * ROW - VIEW);
    expect(pill()).toBeNull();
  });

  it("back on screen, a hand's scroll is still the hand's", () => {
    renderApp(<Timeline rows={theirs(0, 20)} />);
    awayAndBack();
    scrollTo(200);
    expect(list().scrollTop).toBe(200);
    // Off screen again and back where it was (Chromium): the same.
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(0);
    resized();
    height.mockRestore();
    resized();
    expect(list().scrollTop).toBe(200);
    scrollTo(700);
    scrollTo(450);
    expect(list().scrollTop).toBe(450);
  });
});

/**
 * Where a chat was left, when the rows it opens with are not its own yet. The group page stays mounted from one group to
 * the next, so for one render the next group opens on the last one's rows; a history can also come in two goes.
 */
describe("a chat opened again before its rows are there", () => {
  const mine = (from: number, n: number): ScrollRow[] => Array.from({ length: n }, (_, i) => ({ id: `me_${from + i}`, mine: true }));

  it("opened on the last chat's rows first, it still goes back on the message it was left on", () => {
    const one = theirs(0, 20), two = mine(100, 12);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    scrollTo(130);
    expect(topOf("peer_2")).toBe(-30);
    // To g2: one render still with g1's rows, then g2's own.
    rerender(<Timeline chat="g2" rows={one} />);
    rerender(<Timeline chat="g2" rows={two} />);
    expect(list().scrollTop).toBe(300);
    // Back to g1, the same way.
    rerender(<Timeline chat="g1" rows={two} />);
    rerender(<Timeline chat="g1" rows={one} />);
    expect(topOf("peer_2")).toBe(-30);
    expect(list().scrollTop).toBe(130);
    // Nothing counted: its rows were there before it was left.
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("an empty list in between is not a hand scrolling", () => {
    const one = theirs(0, 20);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    scrollTo(130);
    rerender(<Timeline chat="g2" rows={one} />);
    rerender(<Timeline chat="g2" rows={[]} />);
    rerender(<Timeline chat="g2" rows={theirs(100, 12)} />);
    rerender(<Timeline chat="g1" rows={theirs(100, 12)} />);
    rerender(<Timeline chat="g1" rows={[]} />);
    act(() => { fireEvent.scroll(list()); });
    rerender(<Timeline chat="g1" rows={one} />);
    expect(topOf("peer_2")).toBe(-30);
  });

  it("a history that comes in two goes: the first part opens at its bottom, the whole one on the message", () => {
    const all = theirs(0, 40);
    renderApp(<Timeline chat="g1" rows={all} />).unmount();
    // The first render opened at the bottom; the hand scrolls up before the chat is left.
    const first = renderApp(<Timeline chat="g1" rows={all} />);
    scrollTo(130);
    first.unmount();
    const { rerender } = renderApp(<Timeline chat="g1" rows={all.slice(30)} />);
    expect(list().scrollTop).toBe(200);
    // The open's own scroll event, a frame late: nothing moved, so not a hand.
    act(() => { fireEvent.scroll(list()); });
    rerender(<Timeline chat="g1" rows={all} />);
    expect(topOf("peer_2")).toBe(-30);
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("a hand that scrolls before the rows come keeps its own place", () => {
    const one = theirs(0, 20), two = theirs(100, 12);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    scrollTo(130);
    rerender(<Timeline chat="g2" rows={two} />);
    rerender(<Timeline chat="g1" rows={two} />);
    scrollTo(50);
    rerender(<Timeline chat="g1" rows={one} />);
    expect(list().scrollTop).toBe(50);
  });

  it("left again before its rows came, it is still remembered where it was first left", () => {
    const one = theirs(0, 20), two = theirs(100, 12);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    scrollTo(130);
    rerender(<Timeline chat="g2" rows={two} />);
    // Quickly: g1 opens on g2's rows, and is left for g2 before its own come.
    rerender(<Timeline chat="g1" rows={two} />);
    rerender(<Timeline chat="g2" rows={two} />);
    rerender(<Timeline chat="g1" rows={two} />);
    rerender(<Timeline chat="g1" rows={one} />);
    expect(topOf("peer_2")).toBe(-30);
  });

  it("what I send while it waits goes to the bottom, and the old place is let go", () => {
    const one = theirs(0, 20), two = theirs(100, 12);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    scrollTo(130);
    rerender(<Timeline chat="g2" rows={two} />);
    rerender(<Timeline chat="g1" rows={two} />);
    rerender(<Timeline chat="g1" rows={[...two, { id: "me_sent", mine: true }]} />);
    rerender(<Timeline chat="g1" rows={[...one, { id: "me_sent", mine: true }]} />);
    expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
  });

  it("a chat left at its bottom opens at its bottom even when its first rows are another chat's", () => {
    const one = theirs(0, 20), two = theirs(100, 12);
    const { rerender } = renderApp(<Timeline chat="g1" rows={one} />);
    rerender(<Timeline chat="g2" rows={two} />);
    rerender(<Timeline chat="g1" rows={two} />);
    rerender(<Timeline chat="g1" rows={[...one, ...theirs(20, 3)]} />);
    expect(list().scrollTop).toBe(23 * ROW - VIEW);
    expect(pill()).toBeNull();
  });
});

/** Rows drawn (a bubble's render) since the count was last reset. */
let draws = 0;
const Row = memo(function Row({ id }: { id: string }) {
  draws++;
  return <div data-message-id={id}>{id}</div>;
});

/** A timeline with a window of its rows in the page (useRowWindow), as Chat.tsx and GroupChat.tsx draw one. */
function WindowTimeline({ rows, chat = "chat-1" }: { rows: ScrollRow[]; chat?: string }) {
  const ids = useMemo(() => rows.map(row => row.id), [rows]);
  const win = useRowWindow(ids, chat, { opensOn: leftOn(chat) });
  // A new list when the window moves, as the pages give it (see Chat.tsx).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const all = useMemo(() => [...rows], [rows, win.from, win.to]);
  const jump = useChatScroll({ rows: all, chat, window: win });
  return (
    <div>
      <div ref={jump.listRef} data-testid="list" data-message-list>
        <div ref={jump.columnRef}>{rows.slice(win.from, win.to).map(row => <Row key={row.id} id={row.id} />)}</div>
      </div>
      <JumpToLatest count={jump.count} far={jump.far} onJump={jump.toNew} />
    </div>
  );
}

describe("a long timeline's window of rows", () => {
  const long = theirs(0, 1_000);
  const inPage = () => rowsIn(list()).length;
  const lastInPage = () => rowsIn(list()).slice(-1)[0].dataset.messageId;
  /** The row at the top of the view. */
  const atTop = () => rowsIn(list()).find(row => row.getBoundingClientRect().bottom > 0)!.dataset.messageId!;
  /** The user scrolls up near the top of the rows in the page, again and again. */
  const upTimes = (n: number) => { for (let i = 0; i < n; i++) scrollTo(ROW); };
  /** Pages up from the open rows that fill the window to its most. */
  const FILL = Math.ceil((MAX_ROWS - OPEN_ROWS) / PAGE_ROWS);

  it("opens on its last rows at the bottom, and scrolled near the top takes older ones in above without moving the view", () => {
    renderApp(<WindowTimeline rows={long} />);
    expect(inPage()).toBe(OPEN_ROWS);
    expect(list().scrollTop).toBe(OPEN_ROWS * ROW - VIEW);
    scrollTo(4 * ROW);
    const row = atTop();
    const was = topOf(row);
    // Older rows came in above; the row at the top of the view is where it was.
    expect(inPage()).toBe(OPEN_ROWS + PAGE_ROWS);
    expect(rowsIn(list())[0].dataset.messageId).toBe(`peer_${1_000 - OPEN_ROWS - PAGE_ROWS}`);
    expect(topOf(row)).toBe(was);
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("never holds more than its most rows: far up, the last ones leave the page and new messages are counted, not drawn", () => {
    const { rerender } = renderApp(<WindowTimeline rows={long} />);
    upTimes(FILL + 2);
    expect(inPage()).toBe(MAX_ROWS);
    const row = atTop();
    const was = topOf(row);
    rerender(<WindowTimeline rows={[...long, ...theirs(1_000, 2)]} />);
    expect(topOf(row)).toBe(was);
    expect(list().querySelector("[data-message-id=peer_1001]")).toBeNull();
    expect(pill()).toHaveAttribute("data-count", "2");
    // The pill: the first new one comes into the page with the last rows, and the view goes to it.
    fireEvent.click(pill()!);
    expect(list().querySelector("[data-message-id=peer_1000]")).not.toBeNull();
    expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
  });

  it("going down from up the history takes newer rows in below and lets the top ones go, the view on its row", () => {
    renderApp(<WindowTimeline rows={long} />);
    upTimes(FILL + 2);
    const firstBefore = rowsIn(list())[0].dataset.messageId;
    // Near the bottom of the rows in the page.
    scrollTo(MAX_ROWS * ROW - VIEW - ROW);
    const row = atTop();
    const was = topOf(row);
    expect(rowsIn(list())[0].dataset.messageId).not.toBe(firstBefore);
    expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
    expect(topOf(row)).toBe(was);
  });

  it("↓ from up the history brings the last rows back and lands at the bottom", () => {
    renderApp(<WindowTimeline rows={long} />);
    upTimes(FILL + 2);
    expect(pill()).not.toBeNull();
    fireEvent.click(pill()!);
    expect(lastInPage()).toBe("peer_999");
    expect(inPage()).toBe(OPEN_ROWS);
    expect(list().scrollTop).toBe(OPEN_ROWS * ROW - VIEW);
  });

  it("↓ taken the rest of the way at once by a row laying out, a move up with no wheel or touch shows ↓ again and stays up", () => {
    renderApp(<WindowTimeline rows={theirs(0, 300)} />);
    scrollTo(0);
    expect(pill()).toHaveAttribute("data-count", "0");
    // The glide down: halfway when a row on its way lays out at its real size.
    const halfway = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      this.scrollTop = ((options as ScrollToOptions).top ?? 0) / 2;
    });
    fireEvent.click(pill()!);
    halfway.mockRestore();
    expect(list().scrollTop).toBeLessThan(list().scrollHeight - VIEW);
    // The layout puts it at the bottom at once, and that frame's scroll event finds it where it was put.
    inFrames(resized);
    expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
    expect(pill()).toBeNull();
    // Up again with no wheel or touch on the list (a screen reader, find in page): the page above comes in, and the
    // view stays up on its row with ↓ shown. It went back down, ↓ never showing, while the way down still counted.
    scrollTo(0);
    expect(atTop()).toBe(`peer_${300 - OPEN_ROWS - PAGE_ROWS}`);
    expect(list().scrollTop).toBe(PAGE_ROWS * ROW);
    expect(pill()).toHaveAttribute("data-count", "0");
  });

  it("what I send from up the history brings the last rows back, at the bottom", () => {
    const { rerender } = renderApp(<WindowTimeline rows={long} />);
    upTimes(FILL + 2);
    rerender(<WindowTimeline rows={[...long, { id: "me_1", mine: true }]} />);
    expect(lastInPage()).toBe("me_1");
    expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
    expect(pill()).toBeNull();
  });

  it("a jump to a row not in the page brings the rows around it in and lands on it", () => {
    renderApp(<WindowTimeline rows={long} />);
    expect(list().querySelector("[data-message-id=peer_12]")).toBeNull();
    act(() => { expect(jumpToMessage("peer_12") || (revealMessage("peer_12") && jumpToMessage("peer_12"))).toBe(true); });
    expect(list().querySelector("[data-message-id=peer_12]")).toHaveAttribute("data-reply-flash");
    expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
    // Up the history now: the view is not at the bottom, and a ↓ takes it back there.
    expect(pill()).not.toBeNull();
  });

  it("open at its bottom while messages keep coming, the page never holds more than its most rows and the view stays at the bottom", () => {
    let rows = theirs(0, 40);
    const { rerender } = renderApp(<WindowTimeline rows={rows} />);
    for (let i = 0; i < MAX_ROWS + 60; i++) {
      rows = [...rows, ...theirs(40 + i, 1)];
      rerender(<WindowTimeline rows={rows} />);
      expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
    }
    expect(lastInPage()).toBe(`peer_${rows.length - 1}`);
    expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
    expect(pill()).toBeNull();
    // The rows that went are still there to scroll up to.
    upTimes(Math.ceil((rows.length - OPEN_ROWS) / PAGE_ROWS));
    expect(rowsIn(list())[0].dataset.messageId).toBe("peer_0");
  });

  it("scrolled up, messages that keep coming never take away the rows being read", () => {
    let rows = theirs(0, 40);
    const { rerender } = renderApp(<WindowTimeline rows={rows} />);
    scrollTo(0);
    const was = topOf("peer_0");
    for (let i = 0; i < MAX_ROWS + 60; i++) {
      rows = [...rows, ...theirs(40 + i, 1)];
      rerender(<WindowTimeline rows={rows} />);
    }
    expect(topOf("peer_0")).toBe(was);
    expect(pill()).toHaveAttribute("data-count", String(MAX_ROWS + 60));
  });

  it("open at its bottom, thousands of messages at its end in one change draw only its last rows, and it stays at the bottom", () => {
    const { rerender } = renderApp(<WindowTimeline rows={long} />);
    draws = 0;
    rerender(<WindowTimeline rows={[...long, ...theirs(1_000, 3_000)]} />);
    expect(draws).toBeLessThanOrEqual(OPEN_ROWS);
    expect(inPage()).toBe(OPEN_ROWS);
    expect(lastInPage()).toBe("peer_3999");
    expect(list().scrollTop).toBe(list().scrollHeight - VIEW);
    expect(pill()).toBeNull();
  });

  it("scrolled up, thousands of messages at its end in one change are counted, not drawn, and the view stays on its row", () => {
    const { rerender } = renderApp(<WindowTimeline rows={long} />);
    scrollTo(20 * ROW);
    const row = atTop();
    const was = topOf(row);
    draws = 0;
    rerender(<WindowTimeline rows={[...long, ...theirs(1_000, 3_000)]} />);
    expect(draws).toBe(0);
    expect(lastInPage()).toBe("peer_999");
    expect(topOf(row)).toBe(was);
    expect(pill()).toHaveAttribute("data-count", "3000");
    // The pill: the first new one comes into the page, never the whole batch.
    fireEvent.click(pill()!);
    expect(list().querySelector("[data-message-id=peer_1000]")).not.toBeNull();
    expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
  });

  it("left scrolled up and opened from a copy behind, the whole history arriving at once lands on its message, drawing a window", () => {
    const { unmount } = renderApp(<WindowTimeline rows={long} />);
    scrollTo(20 * ROW);
    const row = atTop();
    const was = topOf(row);
    unmount();
    const { rerender } = renderApp(<WindowTimeline rows={long.slice(0, 900)} />);
    act(() => { fireEvent.scroll(list()); });
    draws = 0;
    rerender(<WindowTimeline rows={[...long, ...theirs(1_000, 3_000)]} />);
    expect(draws).toBeLessThanOrEqual(MAX_ROWS + OPEN_ROWS);
    expect(inPage()).toBeLessThanOrEqual(MAX_ROWS);
    expect(topOf(row)).toBe(was);
  });

  it("left scrolled up far in the history, it opens on that message again", () => {
    const { unmount } = renderApp(<WindowTimeline rows={long} />);
    upTimes(FILL + 2);
    const row = atTop();
    const was = topOf(row);
    unmount();
    renderApp(<WindowTimeline rows={long} />);
    expect(topOf(row)).toBe(was);
  });
});
