// covers: app.mobile-layout, chat.status-cards, chat.status-cards.usage
import { act, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readStatusCard, type UsageCard } from "@ghostly/core";
import { TasksButton } from "../../components/chat/TasksButton";
import { UsageButton } from "../../components/chat/UsageMeter";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";
import type { CardRow } from "../../lib/statusCards";
import { renderApp } from "../render";

/** The window as wide as a phone or not, and a turn that changes it while a panel is open. */
function turnable(phone: boolean) {
  let matches = phone;
  const heard = new Set<() => void>();
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query !== MOBILE_QUERY ? matchMedia(query) : ({
    media: query, onchange: null, get matches() { return matches; },
    addEventListener: (_: string, listener: () => void) => heard.add(listener),
    removeEventListener: (_: string, listener: () => void) => heard.delete(listener),
  } as unknown as MediaQueryList));
  return (toPhone: boolean) => act(() => { matches = toPhone; heard.forEach((listener) => listener()); });
}

afterEach(() => vi.restoreAllMocks());

const rows: CardRow[] = [
  { id: "m1", sender: "peer", timestamp: 1_700_000_000_000, card: readStatusCard({ kind: "task", id: "t1", title: "Fix phone safe area", status: "running", progress: 50 })! },
  { id: "m2", sender: "peer", timestamp: 1_700_000_060_000, card: readStatusCard({ kind: "routine", id: "r1", name: "Nightly", schedule: "daily", state: "active" })! },
  { id: "m3", sender: "peer", timestamp: 1_700_000_120_000, card: readStatusCard({ kind: "routine", id: "r2", name: "Weekly", schedule: "weekly", state: "active" })! },
];

// An Android phone 412 px wide is 866 px on its side: the Tasks sheet becomes the popover. It stays the same panel, with
// the row that had the focus (and the screen reader's place) and the routines it had opened.
it.each([true, false])("the Tasks panel keeps its focused row and open routines when the window turns (from a phone: %s)", async (phone) => {
  const turn = turnable(phone);
  const { user } = renderApp(<TasksButton rows={rows} />);
  await user.click(screen.getByTestId("chat-tasks"));
  const panel = screen.getByTestId("chat-tasks-panel");
  await user.click(within(panel).getByTestId("chat-tasks-routines-toggle"));
  const routine = within(panel).getAllByTestId("chat-tasks-item").find((row) => row.dataset.cardId === "r2")!;
  act(() => routine.focus());
  turn(!phone);
  const after = screen.getByTestId("chat-tasks-panel");
  expect(after).toBe(panel);
  expect(after).toHaveAttribute("data-layout", phone ? "popover" : "sheet");
  expect(within(after).getByTestId("chat-tasks-routines-toggle")).toHaveAttribute("aria-expanded", "true");
  expect(routine).toHaveFocus();
});

const usage = {
  card: readStatusCard({ kind: "usage", id: "usage", label: "Claude Max", left: 14, window: "5 h", resetsAt: Date.now() + 3_600_000 }) as UsageCard,
  messageId: "m4",
  at: Date.now() - 60_000,
};

it.each([true, false])("the Usage panel keeps the focus where it was when the window turns (from a phone: %s)", async (phone) => {
  const turn = turnable(phone);
  const { user } = renderApp(<UsageButton entry={usage} />);
  await user.click(screen.getByTestId("chat-usage-open"));
  const panel = screen.getByTestId("chat-usage-panel");
  const info = within(panel).getByTestId("chat-usage-info");
  await user.click(info);
  expect(info).toHaveFocus();
  turn(!phone);
  const after = screen.getByTestId("chat-usage-panel");
  expect(after).toBe(panel);
  expect(after).toHaveAttribute("data-layout", phone ? "popover" : "sheet");
  expect(info).toHaveFocus();
});
