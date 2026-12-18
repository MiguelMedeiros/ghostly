import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MessageReaction } from "@ghostly/browser/shared/types";
import { MessageBubble } from "../../components/MessageBubble";
import { loadEmoji } from "../../lib/emoji";
import { reactionChips, reactionNoteText } from "../../lib/reactions";
import { attentionOutcome } from "../../lib/chatMute";
import { isolate } from "../../lib/ownStatus";
import type { ChatMessage } from "../../lib/types";
import { renderApp } from "../render";

// covers: chat.reactions, groups.reactions

const WIRE = "A".repeat(22);
const r = (e: string, n = 1, at = n): MessageReaction => ({ e, n, at });
/** An old message (history: no entry animation) from the contact, unless the patch says otherwise. */
const message = (patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: `peer_${WIRE}`, text: "lunch at noon?", sender: "peer", timestamp: 1_700_000_000_000, ...patch });
const names = (by: string) => by === "peer" ? "Alice" : by === "k1" ? "Bo" : by === "k2" ? "Cy" : by;

// The emoji panel's data set, here before the picker opens (its loading: emojiPanel.test.tsx).
beforeAll(() => loadEmoji());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the quick bar", () => {
  it("a pointer finds a React button beside the message: six emoji and +", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    await user.click(screen.getByTestId("message-react-action"));
    const bar = screen.getByTestId("reaction-bar");
    expect(within(bar).getAllByTestId("reaction-quick").map(b => b.dataset.emoji)).toEqual(["👍", "❤️", "😂", "😮", "😢", "🙏"]);
    expect(within(bar).getByTestId("reaction-more")).toBeInTheDocument();
    // Pointer only: no Details row under it.
    expect(within(bar).queryByTestId("reaction-bar-details")).not.toBeInTheDocument();
    await user.click(within(bar).getAllByTestId("reaction-quick")[1]);
    expect(onReact).toHaveBeenCalledWith("❤️");
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
  });

  // `touch:` is under 768 px or a coarse pointer: a phone on its side (874 × 402) and a tablet are 768 px or wider, and
  // `max-md:` left them the mouse's 36 px. There the bar is a popover of at most 20rem (320 px): seven 44 px buttons,
  // the row's 2 × 4 px padding and the 2 px border make 318, so the 2 px gaps go on a wide touch screen or the
  // buttons shrink under 44. Under 768 px the bar is a full-width sheet and keeps its gap.
  it("on every touch screen, a phone on its side included, the six emoji and + take 44 px, in one row that fits; a mouse keeps 36", async () => {
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={vi.fn()} reactionName={names} />);
    await user.click(screen.getByTestId("message-react-action"));
    const bar = screen.getByTestId("reaction-bar");
    const buttons = [...within(bar).getAllByTestId("reaction-quick"), within(bar).getByTestId("reaction-more")];
    expect(buttons).toHaveLength(7);
    for (const button of buttons) {
      expect(button).toHaveClass("w-9", "h-9", "touch:w-[44px]", "touch:h-[44px]");
      expect(button.className).not.toMatch(/max-md:[wh]-/);
    }
    const row = within(bar).getByRole("toolbar");
    expect(row).toHaveClass("gap-0.5", "md:pointer-coarse:gap-0", "px-1");
    expect(row.className).not.toMatch(/(^|\s)(touch|max-md):gap-/);
  });

  it("the one I chose is marked, and choosing it again takes it back", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message({ reactions: { me: r("😂") } })} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    await user.click(screen.getByTestId("message-react-action"));
    const laugh = screen.getAllByTestId("reaction-quick").find(b => b.dataset.emoji === "😂")!;
    expect(laugh).toHaveAttribute("aria-pressed", "true");
    await user.click(laugh);
    expect(onReact).toHaveBeenCalledWith("");
  });

  it("+ opens the emoji panel, and any emoji picked there is the reaction", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    await user.click(screen.getByTestId("message-react-action"));
    await user.click(screen.getByTestId("reaction-more"));
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
    const picker = screen.getByTestId("reaction-picker");
    const cell = within(picker).getAllByRole("button").find(b => b.dataset.emoji === "🎉")!;
    await user.click(cell);
    expect(onReact).toHaveBeenCalledWith("🎉");
    expect(screen.queryByTestId("reaction-picker")).not.toBeInTheDocument();
  });

  it("a bubble taller than the list: the bar and the + panel open at the React button, inside the list", async () => {
    // The list from 60 to 700, scrolled to the middle of a bubble running from far above it to far below; the React
    // button in sight beside it. From the bubble's edges the bar opened 2000px above the list, out of sight.
    const list = { left: 400, right: 1000, top: 60, bottom: 700 };
    const sizes: Record<string, { width: number; height: number }> = { "reaction-bar": { width: 300, height: 44 }, "reaction-picker": { width: 320, height: 360 } };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const size = sizes[this.dataset.testid ?? ""];
      const box = size ? { left: 0, right: size.width, top: 0, bottom: size.height }
        : "messageList" in this.dataset ? list
        : "messageBubble" in this.dataset ? { left: 420, right: 860, top: -2000, bottom: 3000 }
        : this.firstElementChild?.getAttribute("data-testid") === "message-react-action" ? { left: 868, right: 892, top: 380, bottom: 404 }
        : { left: 0, right: 0, top: 0, bottom: 0 };
      return { ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box } as DOMRect;
    });
    const { user } = renderApp(<div data-message-list><MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} /></div>);
    await user.click(screen.getByTestId("message-react-action"));
    const bar = screen.getByTestId("reaction-bar");
    // Over the button (room there), its end on the button's end, towards the bubble.
    expect(bar.style.top).toBe(`${380 - 4 - 44}px`);
    expect(bar.style.left).toBe(`${892 - 300}px`);
    await user.click(screen.getByTestId("reaction-more"));
    const picker = screen.getByTestId("reaction-picker");
    // Too tall for either side of the button: on the roomier one (above), as tall as its room, still in the list.
    const room = 380 - 4 - list.top - 8;
    expect(picker.style.maxHeight).toBe(`${room}px`);
    expect(picker.style.top).toBe(`${list.top + 8}px`);
  });

  it("its ⋮ says React, after Reply", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReply={() => {}} onReact={onReact} reactionName={names} />);
    await user.click(screen.getByTestId("message-options"));
    const rows = within(screen.getByTestId("message-menu")).getAllByRole("button").map(b => b.dataset.testid);
    expect(rows.slice(0, 2)).toEqual(["message-reply", "message-react"]);
    await user.click(screen.getByTestId("message-react"));
    expect(screen.getByTestId("reaction-bar")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
    expect(onReact).not.toHaveBeenCalled();
  });

  it("from the keyboard, the bar takes the focus: Left/Right move between the six and +, Enter picks, Escape gives it back", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    const react = screen.getByTestId("message-react-action");
    react.focus();
    await user.keyboard("{Enter}");
    const quick = screen.getAllByTestId("reaction-quick");
    expect(quick[0]).toHaveFocus();
    // One stop for Tab: the others are reached with the arrows.
    expect(quick.map(b => b.tabIndex)).toEqual([0, -1, -1, -1, -1, -1]);
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByTestId("reaction-more")).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(quick[1]).toHaveFocus();
    expect(quick[1].tabIndex).toBe(0);
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
    expect(react).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowRight}{Enter}");
    expect(onReact).toHaveBeenCalledWith("❤️");
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
  });

  it("from the keyboard, the one I chose takes the focus", async () => {
    const { user } = renderApp(<MessageBubble message={message({ reactions: { me: r("😂") } })} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    screen.getByTestId("message-react-action").focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByTestId("reaction-quick").find(b => b.dataset.emoji === "😂")).toHaveFocus();
  });

  it("⋮ → React from the keyboard puts the focus on the bar, not back on ⋮", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReply={() => {}} onReact={onReact} reactionName={names} />);
    screen.getByTestId("message-options").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("message-reply")).toHaveFocus();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getAllByTestId("reaction-quick")[0]).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}{Enter}");
    expect(onReact).toHaveBeenCalledWith("😂");
  });

  it("a finger held on the message: Up/Down move between the emoji and the rows under them", () => {
    vi.useFakeTimers();
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    const row = container.querySelector<HTMLElement>("[data-message-row]")!;
    fireEvent.pointerDown(row, { pointerType: "touch", button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(row, { pointerType: "touch", clientX: 20, clientY: 20, pointerId: 1 });
    const bar = screen.getByTestId("reaction-bar");
    expect(screen.getAllByTestId("reaction-quick")[0]).toHaveFocus();
    const key = (k: string) => fireEvent.keyDown(document.activeElement!, { key: k });
    key("ArrowRight");
    key("ArrowDown");
    expect(within(bar).getByTestId("reaction-bar-copy")).toHaveFocus();
    key("ArrowDown");
    expect(within(bar).getByTestId("reaction-bar-details")).toHaveFocus();
    key("ArrowDown");
    // Back in the row of emoji, on the one left there.
    expect(screen.getAllByTestId("reaction-quick")[1]).toHaveFocus();
  });

  it("a finger held on the message opens the bar, with the details one tap under it", () => {
    vi.useFakeTimers();
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    const row = container.querySelector<HTMLElement>("[data-message-row]")!;
    fireEvent.pointerDown(row, { pointerType: "touch", button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(row, { pointerType: "touch", clientX: 20, clientY: 20, pointerId: 1 });
    expect(screen.getByTestId("reaction-bar")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("reaction-bar-details"));
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
    expect(container.querySelector("[data-details-open]")).not.toBeNull();
  });

  it("a finger held on a text message offers Copy: its text is not selectable on a touch screen", async () => {
    vi.useFakeTimers();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    const row = container.querySelector<HTMLElement>("[data-message-row]")!;
    fireEvent.pointerDown(row, { pointerType: "touch", button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(row, { pointerType: "touch", clientX: 20, clientY: 20, pointerId: 1 });
    const rows = within(screen.getByTestId("reaction-bar")).getAllByRole("button").map(b => b.dataset.testid).filter(id => id?.startsWith("reaction-bar-"));
    expect(rows).toEqual(["reaction-bar-copy", "reaction-bar-details"]);
    fireEvent.click(screen.getByTestId("reaction-bar-copy"));
    expect(writeText).toHaveBeenCalledWith("lunch at noon?");
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
  });

  const pressCopy = (container: HTMLElement) => {
    const row = container.querySelector<HTMLElement>("[data-message-row]")!;
    fireEvent.pointerDown(row, { pointerType: "touch", button: 0, clientX: 20, clientY: 20, pointerId: 1 });
    act(() => { vi.advanceTimersByTime(600); });
    fireEvent.pointerUp(row, { pointerType: "touch", clientX: 20, clientY: 20, pointerId: 1 });
    fireEvent.click(screen.getByTestId("reaction-bar-copy"));
  };

  it("the bar's Copy says Copied once the text is on the clipboard, and the focus goes back to the message", async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    pressCopy(container);
    await act(async () => {});
    expect(screen.getByTestId("message-copied")).toHaveAttribute("role", "status");
    expect(screen.queryByTestId("message-copy-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("message-options")).toHaveFocus();
    act(() => { vi.advanceTimersByTime(1600); });
    expect(screen.queryByTestId("message-copied")).not.toBeInTheDocument();
  });

  it("a refused copy says so, with the text in a field to select by hand", async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    // The test DOM has no execCommand: the old route is refused too.
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    pressCopy(container);
    await act(async () => {});
    expect(screen.getByTestId("message-copy-error")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("message-copy-text")).toHaveValue("lunch at noon?");
    expect(screen.queryByTestId("message-copied")).not.toBeInTheDocument();
    expect(screen.getByTestId("message-options")).toHaveFocus();
    // A long press on the field is the system's selection, not the quick bar again.
    fireEvent.pointerDown(screen.getByTestId("message-copy-text"), { pointerType: "touch", button: 0, clientX: 20, clientY: 20, pointerId: 2 });
    act(() => { vi.advanceTimersByTime(600); });
    expect(screen.queryByTestId("reaction-bar")).not.toBeInTheDocument();
  });

  it("a refused copy's note stays until the person closes it, and the focus goes back to the message", async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const { container } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    pressCopy(container);
    await act(async () => {});
    // Time to select the text and copy it by hand: it does not go by itself.
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    expect(screen.getByTestId("message-copy-text")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("message-copy-error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-copy-text")).not.toBeInTheDocument();
    expect(screen.getByTestId("message-options")).toHaveFocus();
  });

  it("the React button's bar (a pointer) has no Copy: the text is selectable there", async () => {
    const { user } = renderApp(<MessageBubble message={message()} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    await user.click(screen.getByTestId("message-react-action"));
    expect(screen.getByTestId("reaction-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("reaction-bar-copy")).not.toBeInTheDocument();
  });

  it("without onReact (a compatibility chat, a notice) there is none of it", async () => {
    const { user } = renderApp(<MessageBubble message={message({ reactions: { peer: r("👍") } })} peerPubKey="peer" />);
    expect(screen.queryByTestId("message-react-action")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("message-options"));
    expect(screen.queryByTestId("message-react")).not.toBeInTheDocument();
    // What came is still shown, but not a toggle.
    expect(screen.getByTestId("reaction-chip")).toBeDisabled();
  });
});

describe("chips under the bubble", () => {
  it("one per emoji, the most chosen first, mine marked; taken-back ones are not shown", () => {
    const chips = reactionChips({ me: r("❤️", 3, 3), peer: r("👍", 1, 1), k1: r("❤️", 2, 2), k2: r("", 9, 9) }, names, "You");
    expect(chips.map(c => [c.emoji, c.count, c.mine, c.who])).toEqual([["❤️", 2, true, ["You", "Bo"]], ["👍", 1, false, ["Alice"]]]);
    renderApp(<MessageBubble message={message({ reactions: { me: r("❤️", 3), peer: r("👍", 1), k1: r("❤️", 2), k2: r("", 9) } })} peerPubKey="peer" onReact={() => {}} reactionName={names} />);
    const shown = screen.getAllByTestId("reaction-chip");
    expect(shown.map(c => c.dataset.emoji)).toEqual(["❤️", "👍"]);
    expect(shown[0]).toHaveAttribute("aria-pressed", "true");
    expect(within(shown[0]).getByTestId("reaction-count")).toHaveTextContent("2");
    expect(within(shown[1]).queryByTestId("reaction-count")).not.toBeInTheDocument();
    expect(shown[0]).toHaveAccessibleName("❤️: You, Bo");
  });

  it("a click on mine takes it back; on another's emoji, reacts with the same", async () => {
    const onReact = vi.fn();
    const { user } = renderApp(<MessageBubble message={message({ reactions: { me: r("❤️"), peer: r("👍") } })} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    const [mine, theirs] = screen.getAllByTestId("reaction-chip");
    await user.click(mine);
    expect(onReact).toHaveBeenLastCalledWith("");
    await user.click(theirs);
    expect(onReact).toHaveBeenLastCalledWith("👍");
  });

  it("who reacted shows on hover, and on a long press, which is then no toggle", () => {
    vi.useFakeTimers();
    const onReact = vi.fn();
    renderApp(<MessageBubble message={message({ reactions: { peer: r("👍"), k1: r("👍", 2) } })} peerPubKey="peer" onReact={onReact} reactionName={names} />);
    const chip = screen.getByTestId("reaction-chip");
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(350); });
    expect(screen.getByTestId("reaction-who")).toHaveTextContent("Alice, Bo");
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
    expect(screen.queryByTestId("reaction-who")).not.toBeInTheDocument();
    fireEvent.pointerDown(chip, { pointerType: "touch", pointerId: 2 });
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.pointerUp(chip, { pointerType: "touch", pointerId: 2 });
    fireEvent.click(chip);
    expect(screen.getByTestId("reaction-who")).toHaveTextContent("Alice, Bo");
    expect(onReact).not.toHaveBeenCalled();
    // A short tap is the toggle.
    fireEvent.pointerDown(chip, { pointerType: "touch", pointerId: 3 });
    fireEvent.pointerUp(chip, { pointerType: "touch", pointerId: 3 });
    fireEvent.click(chip);
    expect(onReact).toHaveBeenCalledWith("👍");
  });

  // Who reacted was joined with ", " in every language: "أنت, Bo" read as English punctuation in a translated line.
  it.each([
    ["ar", "Alice وBo"],
    ["ja", "Alice、Bo"],
    ["en", "Alice, Bo"],
  ] as const)("lists who reacted the way %s lists them", async (language, who) => {
    renderApp(<MessageBubble message={message({ reactions: { peer: r("👍"), k1: r("👍", 2) } })} peerPubKey="peer" onReact={() => {}} reactionName={names} />, { language });
    const chip = await screen.findByTestId("reaction-chip");
    expect(chip).toHaveAccessibleName(new RegExp(`${who}$`));
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    expect(await screen.findByTestId("reaction-who")).toHaveTextContent(who);
  });

  // One plain string: in Arabic a Latin name ending in punctuation read backwards ("Bob!" as "!Bob").
  it("isolates each name in the list of who reacted", async () => {
    const named = (by: string) => by === "k1" ? "Bob!" : names(by);
    renderApp(<MessageBubble message={message({ reactions: { peer: r("👍"), k1: r("👍", 2) } })} peerPubKey="peer" onReact={() => {}} reactionName={named} />, { language: "ar" });
    const chip = await screen.findByTestId("reaction-chip");
    expect(chip).toHaveAccessibleName(/Alice وBob!$/);
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    const who = await screen.findByTestId("reaction-who");
    expect([...who.querySelectorAll("bdi")].map(b => b.textContent)).toEqual(["Alice", "Bob!"]);
    expect(who).toHaveTextContent("Alice وBob!");
  });
});

describe("the chat list and notices", () => {
  it("says who reacted to what", () => {
    const t = (key: string, vars?: Record<string, string>) => `${key}:${JSON.stringify(vars)}`;
    expect(reactionNoteText({ at: 1, by: "peer", emoji: "❤️", snippet: "hi", mine: true }, "Ana", t as never)).toBe(`chat.reactions.note:${JSON.stringify({ name: isolate("Ana"), emoji: "❤️", snippet: isolate("hi") })}`);
    expect(reactionNoteText({ at: 1, by: "me", emoji: "👍", snippet: "hi", mine: false }, "Ana", t as never)).toContain("chat.reactions.noteMine");
  });

  it("a reaction to my message never plays a sound, and gives a quiet notice only away and unmuted", () => {
    const on = { soundEnabled: true, systemEnabled: true } as Parameters<typeof attentionOutcome>[2];
    expect(attentionOutcome("reaction", false, on, true)).toEqual({ sound: false, notice: true });
    expect(attentionOutcome("reaction", false, on, false)).toEqual({ sound: false, notice: false });
    expect(attentionOutcome("reaction", true, on, true)).toEqual({ sound: false, notice: false });
  });
});
