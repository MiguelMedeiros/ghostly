import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StartTimesRow } from "../../components/settings/StartTimes";
import { renderApp } from "../render";

// covers: app.boot

/*
 * Settings › About › Start-up time: how long the start took to show the chats, and each step of it behind the ⓘ, read
 * from the page's own `ghostly:` marks (packages/browser/src/shared/bootMarks.ts), so a slow start on a phone can be
 * read there. Step names and times only.
 */

function page(entries: Record<string, { name: string; startTime?: number; responseEnd?: number }[]>) {
  vi.spyOn(performance, "getEntriesByType").mockImplementation(((type: string) => entries[type] ?? []) as typeof performance.getEntriesByType);
}

afterEach(() => vi.restoreAllMocks());

describe("the start-up time in Settings › About", () => {
  it("says how long the chat list took, and each step behind the ⓘ", () => {
    page({
      paint: [{ name: "first-contentful-paint", startTime: 668.2 }],
      mark: [{ name: "ghostly:entry", startTime: 487 }, { name: "ghostly:shell", startTime: 676 }, { name: "ghostly:list", startTime: 1007 }, { name: "unrelated", startTime: 3 }],
    });
    renderApp(<StartTimesRow />);
    expect(screen.getByTestId("settings-about-start")).toHaveTextContent("Start-up time");
    expect(screen.getByTestId("settings-start-time")).toHaveTextContent("1.0 s");
    expect(screen.queryByTestId("settings-start-steps")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More info" }));
    expect(screen.getByTestId("settings-start-steps")).toHaveTextContent("entry 487 · first-contentful-paint 668 · shell 676 · list 1007");
    expect(screen.getByTestId("settings-start-steps")).toHaveAttribute("dir", "ltr");
  });

  it("shows the steps without a time while the list has not been drawn", () => {
    page({ mark: [{ name: "ghostly:entry", startTime: 487 }] });
    renderApp(<StartTimesRow />);
    expect(screen.getByTestId("settings-about-start")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-start-time")).toBeNull();
  });

  it("is not there where the start was not measured", () => {
    page({});
    renderApp(<StartTimesRow />);
    expect(screen.queryByTestId("settings-about-start")).toBeNull();
  });
});
