// covers: chat.days
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaySections, FLOATING_DATE_MS } from "../../components/chat/DaySections";
import { rowDays } from "../../lib/chatDays";
import { renderApp } from "../render";

/**
 * A day's date that floats at the top of the list over its day's messages never sits on a message's text to read: it
 * shows while the list scrolls and fades once the list has rested a moment. A date in its own room at the top of its
 * day stays, at rest too.
 */

const at = (d: number, h: number) => new Date(2026, 9, d, h).getTime();
type Row = { id: string; at: number };
const rows: Row[] = [{ id: "m1", at: at(28, 10) }, { id: "m2", at: at(28, 11) }, { id: "m3", at: at(29, 10) }];

/** Where each day's section starts from the top of the view; its date sticks 8px down while its day goes on above. */
let tops: number[] = [];
function layout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const section = this.closest("section[data-day]");
    const index = section ? [...document.querySelectorAll("section[data-day]")].indexOf(section) : -1;
    const sectionTop = tops[index] ?? 0;
    const top = this === section ? sectionTop : Math.max(sectionTop, 8);
    return { top, bottom: top + 24, left: 0, right: 390, width: 390, height: 24, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
}

function show() {
  const page = (list: Row[]) => (
    <div data-testid="list" style={{ overflowY: "auto" }}>
      <DaySections rows={list} days={rowDays(list.map(row => row.at))} from={0} draw={row => <p key={row.id}>{row.id}</p>} />
    </div>
  );
  const utils = renderApp(page(rows));
  return { ...utils, rerender: (list: Row[]) => utils.rerender(page(list)) };
}

const hidden = () => screen.getAllByTestId("chat-day").map(day => day.classList.contains("opacity-0"));
const scroll = () => fireEvent.scroll(screen.getByTestId("list"));

beforeEach(() => { vi.useFakeTimers({ now: at(29, 15) }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("a chat's floating date", () => {
  it("is hidden at rest over its day's messages, and the next day's date in its own room stays", () => {
    tops = [-400, 300];
    layout();
    show();
    expect(hidden()).toEqual([true, false]);
  });

  it("shows while the list scrolls and fades once it has rested", () => {
    tops = [-400, 300];
    layout();
    show();
    scroll();
    expect(hidden()).toEqual([false, false]);
    act(() => { vi.advanceTimersByTime(FLOATING_DATE_MS - 100); });
    scroll();
    act(() => { vi.advanceTimersByTime(FLOATING_DATE_MS - 1); });
    expect(hidden()).toEqual([false, false]);
    act(() => { vi.advanceTimersByTime(1); });
    expect(hidden()).toEqual([true, false]);
  });

  it("stays at rest once the list is back where each date has its own room", () => {
    tops = [-400, 300];
    layout();
    show();
    scroll();
    tops = [40, 300];
    act(() => { vi.advanceTimersByTime(FLOATING_DATE_MS); });
    expect(hidden()).toEqual([false, false]);
  });

  it("is the newest day's once the list has scrolled into it, at rest", () => {
    tops = [-900, -300];
    layout();
    show();
    expect(hidden()).toEqual([true, true]);
    tops = [-900, 100];
    scroll();
    act(() => { vi.advanceTimersByTime(FLOATING_DATE_MS); });
    expect(hidden()).toEqual([true, false]);
  });

  it("is found again when a message comes in at rest", () => {
    tops = [-400, 300];
    layout();
    const { rerender } = show();
    expect(hidden()).toEqual([true, false]);
    // The new message pushed today's day up under the top of the view, the list kept still.
    tops = [-600, -100];
    rerender([...rows, { id: "m4", at: at(29, 14) }]);
    expect(hidden()).toEqual([true, true]);
  });

  it("ignores a scroll somewhere else on the page, and stops listening once the chat closes", () => {
    tops = [-400, 300];
    layout();
    const { unmount } = show();
    const other = document.createElement("textarea");
    document.body.append(other);
    fireEvent.scroll(other);
    expect(hidden()).toEqual([true, false]);
    const remove = vi.spyOn(document, "removeEventListener");
    unmount();
    expect(remove).toHaveBeenCalledWith("scroll", expect.any(Function), { capture: true });
    other.remove();
  });
});
