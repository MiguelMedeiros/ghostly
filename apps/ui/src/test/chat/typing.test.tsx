import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings as EngineSettings } from "@ghostly/browser/shared/types";
import { MessageInput } from "../../components/MessageInput";
import { Sidebar } from "../../components/Sidebar";
import { ChatSubtitle } from "../../components/TypingIndicator";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { TYPING_IDLE_MS, useTypingSender } from "../../hooks/useTyping";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { Settings } from "../../pages/Settings";
import { engineState, fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { installFakeAudio, installFakeMedia, removeFakeMedia } from "../voice/fakeMedia";

// covers: chat.typing, settings.send-typing

const key = (c: string) => c.repeat(52);
const chat = (id: string, over: Partial<ChatSession> = {}): ChatSession =>
  ({ id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: key(id), encKeyB64: "enc", messages: [], createdAt: 1, ...over });
const typingLink = (typing: boolean, more: { peerTypingKind?: "recording" | "thinking"; peerTypingStatus?: string } = {}) =>
  linkView({ id: "l-a", profile: "paired-chat/1", peerPubKeyZ32: key("a"), ...(typing ? { peerTyping: true, ...more } : {}) });

afterEach(() => { vi.useRealTimers(); });

describe("the contact typing", () => {
  it("the header's second line says typing… instead of the key, and back", () => {
    const { engine } = renderApp(<ChatSubtitle peerKey={key("a")} keyLabel="aaaa…aaaa" />);
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(screen.getByTestId("chat-subtitle")).toHaveTextContent("aaaa…aaaa");
    expect(screen.queryByTestId("chat-typing")).not.toBeInTheDocument();
    act(() => engine.update({ links: [typingLink(true)] }));
    expect(screen.getByTestId("chat-typing")).toHaveTextContent("typing…");
    expect(screen.getByTestId("chat-subtitle")).not.toHaveTextContent("aaaa");
    expect(screen.getByTestId("chat-typing")).toHaveClass("text-accent");
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(screen.queryByTestId("chat-typing")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-subtitle")).toHaveTextContent("aaaa…aaaa");
  });

  it("a screen reader is told what the contact is doing, never their key again each time they stop", () => {
    const { engine } = renderApp(<ChatSubtitle peerKey={key("a")} keyLabel="aaaa…aaaa" />);
    act(() => engine.update({ links: [typingLink(false)] }));
    // The key is there the whole time: it is not news, so it is outside the line's live region, which is empty.
    const live = screen.getByTestId("chat-subtitle").querySelector("[aria-live]")!;
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveTextContent("");
    expect(screen.getByTestId("chat-subtitle")).not.toHaveAttribute("aria-live");
    act(() => engine.update({ links: [typingLink(true)] }));
    expect(live).toHaveTextContent("typing…");
    expect(screen.getByTestId("chat-subtitle")).toHaveTextContent(/^typing…$/);
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(live).toHaveTextContent("");
    expect(screen.getByTestId("chat-subtitle")).toHaveTextContent("aaaa…aaaa");
  });

  it("the header says recording audio…, thinking…, or the bot's own status, in the same place", () => {
    const { engine } = renderApp(<ChatSubtitle peerKey={key("a")} keyLabel="aaaa…aaaa" />);
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "recording" })] }));
    expect(screen.getByTestId("chat-typing")).toHaveTextContent("recording audio…");
    expect(screen.getByTestId("chat-typing")).toHaveAttribute("data-kind", "recording");
    expect(screen.getByTestId("chat-typing")).toHaveClass("text-accent");
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "thinking" })] }));
    expect(screen.getByTestId("chat-typing")).toHaveTextContent("thinking…");
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "thinking", peerTypingStatus: "Transcribing your audio…" })] }));
    expect(screen.getByTestId("chat-typing")).toHaveTextContent("Transcribing your audio…");
    expect(screen.getByTestId("chat-typing")).not.toHaveTextContent("thinking…");
    // No wider than its line, so a long status ends in an ellipsis where the usage meter starts.
    expect(screen.getByTestId("chat-typing")).toHaveClass("max-w-full", "min-w-0");
    expect(screen.getByTestId("chat-typing-status")).toHaveClass("truncate");
    // The status is the contact's text: isolated, and never read as markup or a link.
    const status = screen.getByTestId("chat-typing-status");
    expect(status.tagName).toBe("BDI");
    act(() => engine.update({ links: [typingLink(true, { peerTypingStatus: "<b>not bold</b>" })] }));
    expect(screen.getByTestId("chat-typing-status")).toHaveTextContent("<b>not bold</b>");
    expect(screen.getByTestId("chat-typing").querySelector("b, a")).toBeNull();
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(screen.getByTestId("chat-subtitle")).toHaveTextContent("aaaa…aaaa");
  });

  it("an app that says no kind (an older one) reads as typing…", () => {
    const { engine } = renderApp(<ChatSubtitle peerKey={key("a")} keyLabel="aaaa…aaaa" />);
    act(() => engine.update({ links: [typingLink(true)] }));
    expect(screen.getByTestId("chat-typing")).toHaveAttribute("data-kind", "typing");
    expect(screen.getByTestId("chat-typing")).toHaveTextContent("typing…");
  });

  it("a chat that is not paired never shows it", () => {
    const { engine } = renderApp(<ChatSubtitle keyLabel="aaaa…aaaa" />);
    act(() => engine.update({ links: [typingLink(true)] }));
    expect(screen.queryByTestId("chat-typing")).not.toBeInTheDocument();
  });

  it("the chat list row shows typing… in its preview line, in the accent, then the last message again", () => {
    saveSession(chat("a", { nick: "Alice", nickSource: "profile", messages: [{ id: "m1", text: "see you at eight", sender: "peer", timestamp: Date.now() }] }));
    const { engine } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    const row = () => screen.getAllByTestId("chat-row").find(r => within(r).getByTestId("chat-row-name").textContent === "Alice")!;
    act(() => engine.update({ links: [typingLink(true)] }));
    expect(within(row()).getByTestId("chat-row-typing")).toHaveTextContent("typing…");
    expect(within(row()).getByTestId("chat-row-typing")).toHaveClass("text-accent");
    expect(row()).not.toHaveTextContent("see you at eight");
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(within(row()).queryByTestId("chat-row-typing")).not.toBeInTheDocument();
    expect(row()).toHaveTextContent("see you at eight");
  });

  it("the chat list row says recording audio…, thinking… or the status too", () => {
    saveSession(chat("a", { nick: "Alice", nickSource: "profile", messages: [{ id: "m1", text: "see you at eight", sender: "peer", timestamp: Date.now() }] }));
    const { engine } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    const row = () => screen.getAllByTestId("chat-row").find(r => within(r).getByTestId("chat-row-name").textContent === "Alice")!;
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "recording" })] }));
    expect(within(row()).getByTestId("chat-row-typing")).toHaveTextContent("recording audio…");
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "thinking" })] }));
    expect(within(row()).getByTestId("chat-row-typing")).toHaveTextContent("thinking…");
    act(() => engine.update({ links: [typingLink(true, { peerTypingKind: "thinking", peerTypingStatus: "Transcribing your audio…" })] }));
    expect(within(row()).getByTestId("chat-row-typing")).toHaveTextContent("Transcribing your audio…");
    expect(row()).not.toHaveTextContent("see you at eight");
    act(() => engine.update({ links: [typingLink(false)] }));
    expect(row()).toHaveTextContent("see you at eight");
  });
});

/** Chat.tsx's composer, wired to tell the engine when this side types. */
function Composer({ linkId = "l-a", active = true }: { linkId?: string; active?: boolean }) {
  const onTyping = useTypingSender(linkId, active);
  return <MessageInput onSend={async () => null} onTyping={onTyping} />;
}

/** What the engine was told, once the calls in flight reached it (a call waits for the connection first). */
const told = async () => {
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  return fakeEngine.callsTo("setTyping").map(c => c.typing);
};
const box = () => screen.getByRole("textbox");

describe("this side typing", () => {
  const answering = () => fakeEngine.on("setTyping", () => undefined);

  it("says typing on a keystroke, at most once a second, and stops when the text is cleared", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    answering();
    renderApp(<Composer />);
    fireEvent.change(box(), { target: { value: "h" } });
    fireEvent.change(box(), { target: { value: "he" } });
    fireEvent.change(box(), { target: { value: "hel" } });
    expect(await told()).toEqual([true]);
    act(() => { vi.advanceTimersByTime(1_000); });
    fireEvent.change(box(), { target: { value: "hell" } });
    expect(await told()).toEqual([true, true]);
    fireEvent.change(box(), { target: { value: "" } });
    expect(await told()).toEqual([true, true, false]);
    // Clearing again says nothing more.
    fireEvent.change(box(), { target: { value: " " } });
    expect(await told()).toEqual([true, true, false]);
  });

  it("goes on saying typing after the device clock is set back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    answering();
    renderApp(<Composer />);
    fireEvent.change(box(), { target: { value: "h" } });
    expect(await told()).toEqual([true]);
    // An NTP step or a wrong date set right: the last word reads as said a minute "ahead" of now.
    vi.setSystemTime(Date.now() - 60_000);
    fireEvent.change(box(), { target: { value: "he" } });
    expect(await told()).toEqual([true]);
    // A second later the engine is told again, as it would be without the step: its `start` keeps the contact's on.
    act(() => { vi.advanceTimersByTime(1_000); });
    fireEvent.change(box(), { target: { value: "hel" } });
    expect(await told()).toEqual([true, true]);
  });

  it("stops after a few seconds without a keystroke, even with text left", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    answering();
    renderApp(<Composer />);
    fireEvent.change(box(), { target: { value: "draft" } });
    act(() => { vi.advanceTimersByTime(TYPING_IDLE_MS - 1); });
    expect(await told()).toEqual([true]);
    act(() => { vi.advanceTimersByTime(1); });
    expect(await told()).toEqual([true, false]);
  });

  it("stops when the message is sent", async () => {
    answering();
    const { user } = renderApp(<Composer />);
    await user.type(box(), "hello");
    await user.keyboard("{Enter}");
    const calls = await told();
    expect(calls[calls.length - 1]).toBe(false);
    expect(box()).toHaveValue("");
  });

  it("stops when the chat is left, the page is hidden, or the composer goes", async () => {
    answering();
    const { rerender, unmount } = renderApp(<Composer />);
    fireEvent.change(box(), { target: { value: "a" } });
    rerender(<Composer active={false} />);
    expect(await told()).toEqual([true, false]);
    // Not on screen: keystrokes say nothing.
    fireEvent.change(box(), { target: { value: "ab" } });
    expect(await told()).toEqual([true, false]);
    rerender(<Composer />);
    fireEvent.change(box(), { target: { value: "abc" } });
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expect(await told()).toEqual([true, false, true, false]);
    fireEvent.change(box(), { target: { value: "abcd" } });
    unmount();
    expect(await told()).toEqual([true, false, true, false, true, false]);
  });

  it("an emoji put in the field says typing, but not while editing a sent message", async () => {
    answering();
    function Editing({ editing }: { editing: boolean }) {
      const onTyping = useTypingSender("l-a", true);
      return <LockScreenProvider><MessageInput onSend={async () => null} onTyping={onTyping}
        edit={editing ? { key: "me_1", text: "see you at 8", snippet: "see you at 8", onSave: async () => null, onClose: () => {} } : undefined} /></LockScreenProvider>;
    }
    const pick = async (user: ReturnType<typeof renderApp>["user"]) => {
      await user.click(screen.getByTestId("composer-expressions"));
      await waitFor(() => expect(screen.getByTestId("emoji-grid").querySelector("[data-emoji]")).not.toBeNull());
      await user.click(within(screen.getByTestId("emoji-grid")).getAllByRole("button", { name: "😀" })[0]);
    };
    const editing = renderApp(<Editing editing />);
    await pick(editing.user);
    expect(box()).toHaveValue("see you at 8😀");
    // Typed words during the edit say nothing either.
    fireEvent.change(box(), { target: { value: "see you at 9😀" } });
    expect(await told()).toEqual([]);
    editing.unmount();
    // A new message: the emoji says typing.
    const writing = renderApp(<Editing editing={false} />);
    await pick(writing.user);
    expect(box()).toHaveValue("😀");
    expect(await told()).toEqual([true]);
  });
});

describe("this side recording a voice note", () => {
  /** The composer with the mic: a paired chat that can send files. */
  function Recorder() {
    const onTyping = useTypingSender("l-a", true);
    return <MessageInput onSend={async () => null} onSendFile={async () => null} onTyping={onTyping} />;
  }
  const said = async () => {
    await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
    return fakeEngine.callsTo("setTyping").map(c => (c.typing ? c.kind ?? "typing" : "stop"));
  };
  const mic = () => screen.getByTestId("voice-record");
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const touch = { pointerId: 1, pointerType: "touch", button: 0, clientX: 300, clientY: 500 };
  const mouse = { ...touch, pointerType: "mouse" };

  beforeEach(() => { vi.useFakeTimers(); installFakeMedia(); installFakeAudio(); fakeEngine.on("setTyping", () => undefined); });
  afterEach(() => { removeFakeMedia(); vi.restoreAllMocks(); });

  it("holding the mic says recording, kept said with no idle stop, and sending ends it", async () => {
    renderApp(<Recorder />);
    fireEvent.pointerDown(mic(), touch);
    await wait(0);
    expect(await said()).toEqual(["recording"]);
    // Longer than the typing idle stop: still recording, said again so the contact's 6 s never runs out.
    await wait(TYPING_IDLE_MS + 2_000);
    const during = await said();
    expect(during).not.toContain("stop");
    expect(during.length).toBeGreaterThan(3);
    expect(new Set(during)).toEqual(new Set(["recording"]));
    fireEvent.pointerUp(mic(), touch);
    await wait(0);
    expect((await said()).slice(-1)).toEqual(["stop"]);
    const after = (await said()).length;
    await wait(3_000);
    expect(await said()).toHaveLength(after);
  });

  it("hands-free (locked) recording says recording until it is thrown away", async () => {
    renderApp(<Recorder />);
    fireEvent.pointerDown(mic(), mouse);
    await wait(0);
    fireEvent.pointerUp(mic(), mouse);
    await wait(1_500);
    expect(screen.getByTestId("voice-bar")).toHaveAttribute("data-mode", "locked");
    expect(await said()).toContain("recording");
    expect(await said()).not.toContain("stop");
    // Another tab: the recording goes on, and so does the word.
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const told = (await said()).length;
    await wait(3_000);
    hidden.mockRestore();
    expect(await said()).not.toContain("stop");
    expect((await said()).length).toBeGreaterThan(told);
    fireEvent.click(screen.getByTestId("voice-delete"));
    await wait(0);
    expect((await said()).slice(-1)).toEqual(["stop"]);
  });

  it("typing after a recording says typing again at once", async () => {
    renderApp(<Recorder />);
    fireEvent.pointerDown(mic(), mouse);
    await wait(0);
    fireEvent.pointerUp(mic(), mouse);
    await wait(500);
    fireEvent.click(screen.getByTestId("voice-delete"));
    await wait(0);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "h" } });
    expect((await said()).slice(-2)).toEqual(["stop", "typing"]);
  });
});

describe("Settings: Send typing indicator", () => {
  it("is on by default, with a one-line hint, and switches off and on for this profile", async () => {
    const { user, engine } = renderApp(
      <LockScreenProvider><UpdateProvider><Routes><Route path="/settings" element={<Settings />} /></Routes></UpdateProvider></LockScreenProvider>,
      { route: "/settings" },
    );
    engine.on("updateSettings", ({ settings }) => { act(() => engine.update({ settings: { ...engine.state.settings, ...settings as Partial<EngineSettings> } })); });
    const toggle = screen.getByTestId("settings-send-typing");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveAccessibleName("Send typing indicator");
    expect(screen.getByTestId("settings-send-typing-row")).toHaveTextContent("Contacts see when you're writing. Off, you still see theirs.");
    await user.click(toggle);
    expect(engine.callsTo("updateSettings")).toContainEqual({ settings: { sendTyping: false } });
    expect(await screen.findByTestId("settings-send-typing")).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByTestId("settings-send-typing"));
    expect(engine.callsTo("updateSettings")).toContainEqual({ settings: { sendTyping: true } });
    expect(engineState().settings.sendTyping).toBeUndefined();
  });
});
