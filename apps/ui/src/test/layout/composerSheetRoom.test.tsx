import { act, fireEvent, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerSheet } from "../../components/ComposerSheet";
import { Deck } from "../../components/deck/Deck";
import { FlipTurnButton } from "../../components/deck/Flip";
import * as floatingBox from "../../hooks/useFloatingBox";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.responsive, payments.chat.cards, proofs.composer

class FakeVisualViewport extends EventTarget {
  width = 874;
  height = 402;
}

describe("ComposerSheet room above the composer on two-pane touch screens", () => {
  let vv: FakeVisualViewport;

  beforeEach(() => {
    vv = new FakeVisualViewport();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    vi.spyOn(floatingBox, "safeAreaInsets").mockReturnValue({ top: 24, right: 62, bottom: 21, left: 47 });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "visualViewport");
    vi.restoreAllMocks();
  });

  it("subtracts top safe area, updates on visualViewport resize without a 180px floor, and scrolls a focused input into view", async () => {
    let bottom = 324;
    const top = 32;
    renderApp(
      <ComposerSheet data-testid="test-composer-sheet">
        <input data-testid="sheet-input" />
      </ComposerSheet>,
    );
    const sheet = screen.getByTestId("test-composer-sheet");
    const input = screen.getByTestId("sheet-input");
    sheet.getBoundingClientRect = () => ({ top, bottom, left: 480, right: 800, width: 320, height: bottom - top, x: 480, y: top, toJSON() {} });
    let inputTop = 180;
    input.getBoundingClientRect = () => ({ top: inputTop, bottom: inputTop + 40, left: 490, right: 790, width: 300, height: 40, x: 490, y: inputTop, toJSON() {} });
    input.scrollIntoView = vi.fn();

    // At rest: 324 - (24 + 8) = 292px.
    act(() => { window.dispatchEvent(new Event("resize")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(sheet.style.getPropertyValue("--sheet-room")).toBe("292px");

    // Keyboard opens (200px): composer moves up so sheet bottom is 141px -> 141 - (24 + 8) = 109px (no 180px floor).
    input.focus();
    bottom = 141;
    vv.height = 202;
    act(() => { vv.dispatchEvent(new Event("resize")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(sheet.style.getPropertyValue("--sheet-room")).toBe("109px");
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // Input already within the sheet bounds is not scrolled again.
    vi.mocked(input.scrollIntoView).mockClear();
    inputTop = 60;
    act(() => { vv.dispatchEvent(new Event("scroll")); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(input.scrollIntoView).not.toHaveBeenCalled();
  });

  it("uses coarse-pointer touch targets on deck arrows, turn-back button, and identity manage link", () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/composer-sheet.css"), "utf8");
    expect(css).toMatch(/@media\s*\(width\s*<\s*768px\),\s*\(pointer:\s*coarse\)\s*\{[\s\S]*\.composer-sheet\s+\.composer-identities-manage\s*\{[^}]*min-height:\s*44px;[^}]*min-width:\s*44px/);

    const onSelect = vi.fn();
    renderApp(
      <>
        <Deck
          cards={[{ id: "a" }, { id: "b" }]}
          selected="a"
          onSelect={onSelect}
          kind="radios"
          label="Cards"
          testId={(c) => `card-${c.id}`}
          face={(c) => <div data-deck="face">{c.id}</div>}
          mark={() => <span />}
          tone={() => "id-card-add"}
          name="sample-deck"
          className="id-deck"
        />
        <FlipTurnButton testId="turn-back" label="Back to cards" onClick={() => {}} />
      </>,
    );
    expect(screen.getByTestId("sample-deck-prev")).toHaveClass("touch:min-h-[44px]", "touch:min-w-[44px]");
    expect(screen.getByTestId("sample-deck-next")).toHaveClass("touch:min-h-[44px]", "touch:min-w-[44px]");
    expect(screen.getByTestId("turn-back")).toHaveClass("touch:min-h-[44px]");
    fireEvent.click(screen.getByTestId("sample-deck-next"));
    expect(onSelect).toHaveBeenCalledWith("b");
  });
});
