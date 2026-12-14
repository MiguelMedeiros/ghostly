// covers: chat.replies, chat.edit, app.mobile-layout
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EditBar, ReplyBar } from "../../components/chat/ReplyQuote";
import { renderApp } from "../render";

/**
 * The ✕ on the Reply and Edit bars above the message field. `touch:` is under 768 px or a coarse pointer: a phone on its
 * side (874 × 402) and a tablet are 768 px or wider, and `max-md:` left them a 36 px ✕. happy-dom lays nothing out, so
 * these pin the classes, as the pinned bar's, Select's and the status picker's tests do.
 */
describe("the Reply and Edit bars' ✕ on a touch screen", () => {
  const bars = [
    ["reply", () => <ReplyBar name="Alice" snippet="Hello" mine={false} onCancel={() => {}} />, "composer-reply-cancel"],
    ["edit", () => <EditBar snippet="Hello" onCancel={() => {}} />, "composer-edit-cancel"],
  ] as const;

  it.each(bars)("the %s bar's ✕ is 44 px wide on every touch screen, a phone on its side included, and 36 px with a mouse", (_, Bar, id) => {
    renderApp(<Bar />);
    const close = screen.getByTestId(id);
    expect(close).toHaveClass("w-9", "touch:w-[44px]");
    expect(close.className).not.toMatch(/max-md:[wh]-/);
  });

  it.each(bars)("the %s bar's ✕ takes the bar's height and sets none of its own, so the bar is no taller", (_, Bar, id) => {
    renderApp(<Bar />);
    const close = screen.getByTestId(id);
    expect(close.parentElement).toHaveClass("items-stretch");
    expect(close.className).not.toMatch(/(?:^|\s)(?:[a-z-]+:)*(?:min-)?h-/);
  });
});
