import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { readStatusCard, type StatusCard, type UsageCard } from "@ghostly/core";
import { TasksButton } from "../../components/chat/TasksButton";
import { UsageButton } from "../../components/chat/UsageMeter";
import type { CardRow } from "../../lib/statusCards";
import type { UsageEntry } from "../../lib/usage";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.accessibility, chat.status-cards, chat.status-cards.usage

const safe = vi.hoisted(() => ({ insets: { top: 0, right: 0, bottom: 0, left: 0 } }));
vi.mock("../../hooks/useFloatingBox", async (actual) => ({
  ...(await actual<typeof import("../../hooks/useFloatingBox")>()),
  safeAreaInsets: () => safe.insets,
}));

const viewport = (width: number, height = 800) =>
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

afterEach(() => {
  safe.insets = { top: 0, right: 0, bottom: 0, left: 0 };
  viewport(1024, 768);
});

const taskCard = (extra: Record<string, unknown> = {}): StatusCard =>
  readStatusCard({ kind: "task", id: "t1", title: "Fix phone safe area", status: "running", progress: 50, ...extra })!;

const taskRows: CardRow[] = [
  { id: "m1", sender: "peer", timestamp: 1_700_000_000_000, card: taskCard() },
  { id: "m2", sender: "peer", timestamp: 1_700_000_060_000, card: taskCard({ id: "t2", status: "done", progress: 100 }) },
];

const usageEntry: UsageEntry = {
  card: readStatusCard({
    kind: "usage",
    id: "usage",
    label: "Claude Max",
    account: "work",
    left: 14,
    window: "5 h",
    resetsAt: Date.now() + 3_600_000,
    windows: [{ window: "7d", left: 41, resetsAt: Date.now() + 86_400_000 }],
  }) as UsageCard,
  messageId: "m3",
  at: Date.now() - 60_000,
};

describe("Tasks and Usage panels on a phone: 44 px targets and safe-area insets", () => {
  it("gives the Tasks button, its sheet close button and its open Finished row 44 px phone targets and side safe-area padding", async () => {
    viewport(667, 375);
    safe.insets = { top: 0, right: 47, bottom: 21, left: 47 };
    const { user } = renderApp(<TasksButton rows={taskRows} />);
    const button = screen.getByTestId("chat-tasks");
    expect(button).toHaveClass("max-md:w-[44px]", "max-md:h-[44px]");

    await user.click(button);
    const panel = screen.getByTestId("chat-tasks-panel");
    expect(panel).toHaveAttribute("data-layout", "sheet");
    expect(panel.className).toContain("pl-[env(safe-area-inset-left)]");
    expect(panel.className).toContain("pr-[env(safe-area-inset-right)]");

    const close = within(panel).getByTestId("chat-tasks-close");
    expect(close).toHaveClass("tap-target");

    const finished = within(panel).getByTestId("chat-tasks-finished-toggle");
    await user.click(finished);
    expect(finished).toHaveAttribute("aria-expanded", "true");
    expect(finished).toHaveClass("max-md:min-h-11");
    expect(finished).not.toHaveClass("max-md:!min-h-0");
  });

  it("gives the Usage sheet close button a 44 px target clear of the info button, side safe-area padding and vertical scroll cap", async () => {
    viewport(667, 375);
    safe.insets = { top: 0, right: 47, bottom: 21, left: 47 };
    const { user } = renderApp(<UsageButton entry={usageEntry} />);
    await user.click(screen.getByTestId("chat-usage-open"));

    const panel = screen.getByTestId("chat-usage-panel");
    expect(panel).toHaveAttribute("data-layout", "sheet");
    expect(panel.className).toContain("pl-[env(safe-area-inset-left)]");
    expect(panel.className).toContain("pr-[env(safe-area-inset-right)]");
    expect(panel.className).toContain("max-h-[calc(100dvh_-_2.5rem_-_env(safe-area-inset-top))]");

    const close = within(panel).getByTestId("chat-usage-close");
    expect(close).toHaveClass("tap-target", "max-md:ms-3");
  });

  it("keeps the Usage and Tasks popovers clear of the side notch and home indicator on a wide landscape phone", async () => {
    viewport(844, 390);
    safe.insets = { top: 0, right: 62, bottom: 21, left: 47 };

    const { user, unmount } = renderApp(<UsageButton entry={usageEntry} />);
    const usageAnchor = screen.getByTestId("chat-usage-open").parentElement!;
    vi.spyOn(usageAnchor, "getBoundingClientRect").mockReturnValue({
      x: 740, y: 16, left: 740, right: 800, top: 16, bottom: 46, width: 60, height: 30, toJSON: () => ({}),
    });
    await user.click(screen.getByTestId("chat-usage-open"));
    const usagePopover = screen.getByTestId("chat-usage-panel");
    expect(usagePopover).toHaveAttribute("data-layout", "popover");
    // 844 - (62 + 8) - 300 = 474, clear of the 62 px right notch; maxHeight 390 - 50 - (21 + 8) = 311, clear of the home bar.
    expect(usagePopover.style.left).toBe("474px");
    expect(usagePopover.style.maxHeight).toBe("311px");
    unmount();

    const tasksView = renderApp(<TasksButton rows={taskRows} />);
    const tasksAnchor = screen.getByTestId("chat-tasks").parentElement!;
    vi.spyOn(tasksAnchor, "getBoundingClientRect").mockReturnValue({
      x: 760, y: 12, left: 760, right: 800, top: 12, bottom: 48, width: 40, height: 36, toJSON: () => ({}),
    });
    await tasksView.user.click(screen.getByTestId("chat-tasks"));
    const tasksPopover = screen.getByTestId("chat-tasks-panel");
    expect(tasksPopover).toHaveAttribute("data-layout", "popover");
    // 844 - (62 + 8) - 352 = 422, clear of the 62 px right notch; maxHeight 390 - 52 - (21 + 8) = 273 (70% of 390), <= 309.
    expect(tasksPopover.style.left).toBe("422px");
    expect(parseFloat(tasksPopover.style.maxHeight)).toBeLessThanOrEqual(390 - 52 - 21 - 8);
  });
});
