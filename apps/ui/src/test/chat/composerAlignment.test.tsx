import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageInput } from "../../components/MessageInput";
import { TEXT_SCALE, TEXT_SIZES } from "../../lib/textSize";
import { renderApp } from "../render";

// covers: settings.text-size, app.mobile-layout

const CSS = readFileSync(
  join(fileURLToPath(import.meta.url), "../../../components/composer/composer.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** Declarations of a top-level (non-@media) rule in composer.css. */
function topRule(selector: string): Record<string, string> {
  const withoutMedia = CSS.replace(/@(?:media|container)[^{]+\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = withoutMedia.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v!.trim()]));
}

/** Declarations of a rule inside `@media (width < 768px), (pointer: coarse)` in composer.css. */
function touchRule(selector: string): Record<string, string> {
  const blocks = [...CSS.matchAll(/@media \(width < 768px\), \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = blocks.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v!.trim()]));
}

/** Evaluates the composer's CSS box formulas at `(scale, rootPx, touch)` to check vertical centres from the row bottom. */
function composerBoxes(scale: number, rootPx: number, touch: boolean) {
  const row = { ...topRule(".composer-row"), ...(touch ? touchRule(".composer-row") : {}) };
  const field = topRule(".composer-field");
  const inFieldBtn = topRule(".composer-field .composer-icon-button");
  const besideBtn = topRule(".composer-row > .composer-icon-button");
  const actionBtn = topRule(".composer-row > :is(.composer-send, .voice-record-button)");
  const textarea = { ...topRule(".composer-textarea"), ...(touch ? touchRule(".composer-textarea") : {}) };
  const voiceBar = topRule(".composer-row > .voice-bar");

  expect(row["--composer-line"]).toBe(
    touch ? "max(22px, calc(22rem / 16 * var(--chat-text-scale)))" : "calc(22rem / 16 * var(--chat-text-scale))",
  );
  expect(row["--composer-button"]).toBe(touch ? "44px" : "40px");
  expect(row["--composer-inner"]).toBe(
    touch ? "max(44px, calc(var(--composer-line) + 22px))" : "max(40px, calc(var(--composer-line) + 18px))",
  );
  expect(row["--composer-one-line"]).toBe("calc(var(--composer-inner) + 4px)");
  expect(field["min-height"]).toBe("var(--composer-one-line)");
  expect(field["border-radius"]).toBe("calc(var(--composer-one-line) / 2)");
  expect(inFieldBtn["margin-bottom"]).toBe("calc((var(--composer-inner) - var(--composer-button)) / 2)");
  expect(besideBtn["margin-bottom"]).toBe("calc((var(--composer-one-line) - var(--composer-button)) / 2)");
  expect(actionBtn.width).toBe("var(--composer-one-line)");
  expect(actionBtn.height).toBe("var(--composer-one-line)");
  expect(textarea["min-height"]).toBe("var(--composer-inner)");
  expect(textarea["line-height"]).toBe("var(--composer-line)");
  expect(textarea.padding).toBe("calc((var(--composer-inner) - var(--composer-line)) / 2) 8px");
  expect(voiceBar["inset-inline-end"]).toBe("calc(var(--composer-one-line) + 0.5rem)");
  expect(voiceBar["border-radius"]).toBe("calc(var(--composer-one-line) / 2)");

  const line = touch ? Math.max(22, (22 * rootPx) / 16 * scale) : (22 * rootPx) / 16 * scale;
  const button = touch ? 44 : 40;
  const inner = touch ? Math.max(44, line + 22) : Math.max(40, line + 18);
  const oneLine = inner + 4;
  const fieldPad = 2;
  const textPad = (inner - line) / 2;

  return {
    oneLine,
    pillMidFromBottom: oneLine / 2,
    bottomTextMidFromBottom: fieldPad + textPad + line / 2,
    inFieldBtnMidFromBottom: fieldPad + (inner - button) / 2 + button / 2,
    besideBtnMidFromBottom: (oneLine - button) / 2 + button / 2,
    actionBtnMidFromBottom: oneLine / 2,
  };
}

describe("the composer's alignment across text sizes and screen modes", () => {
  beforeEach(() => { vi.stubEnv("VITE_TRANSLATE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each(TEXT_SIZES)("keeps +, smiley, text, Translate and Mic/Send on the same vertical centre at %s", (size) => {
    for (const touch of [false, true]) {
      for (const rootPx of [16, 20, 24]) {
        const b = composerBoxes(TEXT_SCALE[size], rootPx, touch);
        expect(b.bottomTextMidFromBottom).toBeCloseTo(b.pillMidFromBottom, 5);
        expect(b.inFieldBtnMidFromBottom).toBeCloseTo(b.pillMidFromBottom, 5);
        expect(b.besideBtnMidFromBottom).toBeCloseTo(b.pillMidFromBottom, 5);
        expect(b.actionBtnMidFromBottom).toBeCloseTo(b.pillMidFromBottom, 5);
      }
    }
  });

  it("anchors Translate to the bottom line via composer.css rather than self-center", () => {
    renderApp(<MessageInput onSend={async () => null} translation={{ language: "pt", languages: [] }} />);
    fireEvent.change(screen.getByPlaceholderText("Message…"), { target: { value: "line one\nline two" } });
    const translate = screen.getByTestId("composer-translate");
    expect(translate).toHaveClass("composer-icon-button", "shrink-0");
    expect(translate).not.toHaveClass("self-center");
  });
});
