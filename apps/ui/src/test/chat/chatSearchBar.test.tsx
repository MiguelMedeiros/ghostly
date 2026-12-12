import "fake-indexeddb/auto";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../../pages/Chat";
import { notifySessionsChanged } from "@ghostly/browser/platform/sync";
import { deleteMessage, loadSession, saveSession } from "../../lib/storage";
import type { ChatMessage } from "../../lib/types";
import { SEARCH_DEBOUNCE_MS } from "../../hooks/useChatSearch";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.search

const draws = vi.hoisted(() => ({ text: 0 }));
vi.mock("../../components/rich/RichText", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../components/rich/RichText")>();
  return { ...real, RichText: (props: Parameters<typeof real.RichText>[0]) => { draws.text++; return real.RichText(props); } };
});
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const PEER = "peer".padEnd(52, "p");
const COUNT = 300;
const AT = 1_700_000_000_000;

/**
 * `COUNT` texts ("Message 0" to "Message 299"), a "Café" and a file named "Relatório Final.pdf" among the last ones:
 * both are in the page as the chat opens, so finding them draws no other rows.
 */
function history(): ChatMessage[] {
  const list: ChatMessage[] = Array.from({ length: COUNT }, (_, i) => ({ id: `m${i}`, sender: i % 3 ? "peer" : "me", timestamp: AT + i * 60_000, text: `Message ${i}`, delivery: "delivered" }));
  list.splice(280, 0, { id: "cafe", sender: "peer", timestamp: AT + 280 * 60_000 - 1, text: "Um Café amanhã?" });
  list.splice(260, 0, { id: "doc", sender: "peer", timestamp: AT + 260 * 60_000 - 1, text: "📎 Relatório Final.pdf", file: { id: "f1", name: "Relatório Final.pdf", size: 1024, mime: "application/pdf" } });
  return list;
}

/** The last three texts: all the page needs for a test of the bar's own keys and focus, a thirtieth of the rows to draw. */
const short = () => history().slice(-3);

// Each of these draws the whole Chat page, a hundred rows of it where the history is the long one: seconds on a busy
// machine, with nothing in them that waits for a time.
vi.setConfig({ testTimeout: 30_000 });

function openChat(visible = true, messages = history()) {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages, createdAt: AT });
  const utils = renderApp(<Chat sessionId="chat-1" visible={visible} onCallChange={() => {}} callLayer={null} />);
  utils.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
  utils.engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
  return utils;
}

const settle = (ms = 50) => act(() => vi.advanceTimersByTimeAsync(ms));
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const field = () => screen.getByTestId<HTMLInputElement>("chat-search-input");
const count = () => screen.getByTestId("chat-search-count").textContent;
const said = () => screen.getByTestId("chat-search-said");
const ctrlF = () => fireEvent.keyDown(window, { key: "f", ctrlKey: true });
const marked = () => [...document.querySelectorAll("[data-search-match]")].map(mark => mark.textContent);
const type = async (text: string) => { fireEvent.change(field(), { target: { value: text } }); await settle(SEARCH_DEBOUNCE_MS + 10); };

let scrolledTo: string[];
const last = () => scrolledTo[scrolledTo.length - 1];
// New words jump to their newest match in a task of its own, queued once the render with those words commits; on a
// busy runner that commit can land after `type`'s settle is over.
const jumpedTo = (id: string) => vi.waitFor(() => expect(last()).toBe(id));
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  draws.text = 0;
  scrolledTo = [];
  Element.prototype.scrollIntoView = function (this: HTMLElement) { if (this.dataset.messageId) scrolledTo.push(this.dataset.messageId); };
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("search inside a chat", () => {
  it("opens with Ctrl/Cmd+F, and from the chat's ⋮", async () => {
    const { user } = openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    expect(screen.queryByTestId("chat-search")).toBeNull();
    const event = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(field()).toBeInTheDocument();
    await settle();
    expect(document.activeElement).toBe(field());

    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByTestId("chat-search")).toBeNull();
    await user.click(screen.getByTestId("chat-options"));
    await user.click(await screen.findByTestId("chat-search-open"));
    expect(field()).toBeInTheDocument();
  });

  it("opens with Ctrl/Cmd+F on a keyboard that types no Latin letters there (Arabic, Russian), and by the letter on Dvorak", async () => {
    openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    // Dvorak: the key at F's place types "u", which is not Find.
    fireEvent.keyDown(window, { key: "u", code: "KeyF", ctrlKey: true });
    expect(screen.queryByTestId("chat-search")).toBeNull();
    // Arabic: F's key types "ب"; the browser's own Find opened over the chat, not the chat's search.
    const event = new KeyboardEvent("keydown", { key: "ب", code: "KeyF", ctrlKey: true, cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(field()).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "Escape" });
    // Russian on a Mac: Cmd and F's key, "а".
    fireEvent.keyDown(window, { key: "а", code: "KeyF", metaKey: true });
    expect(field()).toBeInTheDocument();
  });

  it("gives its buttons a thumb's 44 px on a phone", async () => {
    openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    // 40 × 40 px before; in px, not rem, so a larger text size leaves the field its room. The measure is a browser's
    // (e2e/web/phone-touch-targets.spec.ts, e2e/web/chat-search.spec.ts).
    // On any touch screen: a phone on its side and a tablet left them 32 × 32 px.
    for (const id of ["chat-search-info", "chat-search-older", "chat-search-newer", "chat-search-close"]) expect(screen.getByTestId(id), id).toHaveClass("touch:w-[44px]", "touch:h-[44px]");
    // There the line takes the bar's padding, so the bar is no taller above a phone's keyboard on its side.
    expect(screen.getByRole("search")).toHaveClass("md:pointer-coarse:-my-1.5");
    // And the gaps go to the words, as on a phone. Under 22rem the count takes its line: a 768 px tablet upright (a
    // 324 px column) left "Nenhum resultado" a 20 px field. Under 20rem (an iPad on its side with the identities docked,
    // a 244 px column, where the field kept 0 px and ✕ ran out of the bar) the magnifier gives its room too.
    const line = field().parentElement!;
    expect(line).toHaveClass("md:pointer-coarse:gap-0", "md:pointer-coarse:@max-[22rem]:flex-wrap");
    expect(line).not.toHaveClass("md:pointer-coarse:@max-[20rem]:flex-wrap");
    expect(line.querySelector("svg")).toHaveClass("md:pointer-coarse:@max-[20rem]:hidden");
    expect(screen.getByTestId("chat-search-count")).toHaveClass("md:pointer-coarse:@max-[22rem]:order-last", "md:pointer-coarse:@max-[22rem]:basis-full", "md:pointer-coarse:@max-[22rem]:ps-5.5", "md:pointer-coarse:@max-[20rem]:ps-1.5");
  });

  it("on a phone held upright puts the count on a line of its own under the field, and keeps it beside the field when wider", async () => {
    openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    await type("nowhere to be found");
    const bar = screen.getByTestId("chat-search"), status = screen.getByTestId("chat-search-count");
    const line = field().parentElement!;
    // "Nenhum resultado" beside the field and the four 44 px buttons left the field 12 px wide at 320 px. The bar is
    // measured by its own width (a container), so the count moves only where it is narrow; the measure is a browser's
    // (e2e/web/phone-touch-targets.spec.ts).
    expect(bar).toHaveClass("@container");
    // Only under md, where the buttons are 44 px: two panes (a phone on its side, 874 px, a chat pane about 450 px)
    // keep one line with their 32 px buttons. Wrapped there, the taller bar hid the message found in the 162 px the
    // keyboard leaves (e2e/web/phone-landscape.spec.ts).
    expect(line).toHaveClass("max-md:@max-[28rem]:flex-wrap");
    expect(status).toHaveClass("max-md:@max-[28rem]:order-last", "max-md:@max-[28rem]:basis-full", "max-md:@max-[28rem]:ps-5.5", "max-md:@max-[20rem]:ps-1.5");
    expect(line.querySelector("svg")).toHaveClass("max-md:@max-[20rem]:hidden");
    for (const element of [line, status, line.querySelector("svg")!]) {
      for (const name of element.classList) if (name.startsWith("@max-")) expect.fail(`${name} applies in two panes too`);
    }
    // Wider, nothing changes: the count stays between the field and the buttons, on the same line.
    expect(line).not.toHaveClass("flex-wrap");
    expect(status).not.toHaveClass("order-last");
    expect(status).not.toHaveClass("basis-full");
    expect(status.previousElementSibling).toBe(field());
    // What is said is not the count seen but a live line of its own, which stays where it is either way: moving the
    // live region would have read the count twice or not at all.
    expect(status).toHaveAttribute("aria-hidden", "true");
    expect(status).not.toHaveAttribute("role");
    expect(said()).toHaveAttribute("role", "status");
    expect(said()).toHaveAttribute("aria-live", "polite");
    expect(said()).toHaveClass("sr-only");
    expect(count()).toBe("No results");
    expect(said().textContent).toBe("No results");
  });

  it("says the match with the count, who wrote it and the start of what it says, as Enter and Shift+Enter move", async () => {
    openChat();
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    await type("CAFE");
    // Before, only "1 of 1": a screen reader heard nothing of the message found, the focus staying in the field.
    expect(said().textContent).toBe("1 of 1: Ana, Um Café amanhã?");

    await type("message 29");
    expect(said().textContent).toBe("1 of 11: Ana, Message 299");
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.keyDown(field(), { key: "Enter" });
    // One of mine: "You", as a reply's quote names it.
    expect(said().textContent).toBe("3 of 11: You, Message 297");
    expect(count()).toBe("3 of 11");
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(said().textContent).toBe("2 of 11: Ana, Message 298");

    // A file is said as the chat list says it, by its name.
    await type("relatorio");
    expect(said().textContent).toMatch(/^1 of 1: Ana, .*Relatório Final\.pdf/);

    // The match gone (deleted): the count alone, where it stood.
    await type("message 29");
    fireEvent.keyDown(field(), { key: "Enter" });
    act(() => { deleteMessage("chat-1", "m298"); notifySessionsChanged(); });
    await vi.waitFor(() => expect(row("m298")).toBeNull());
    expect(said().textContent).toBe("2 of 10");
  });

  it("gives the focus back as it closes: to ⋮ when opened from its menu, to the composer after Ctrl+F there", async () => {
    const { user } = openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    const options = screen.getByTestId("chat-options");
    for (const how of ["escape", "close"] as const) {
      options.focus();
      await user.keyboard("{Enter}");
      screen.getByTestId("chat-search-open").focus();
      await user.keyboard("{Enter}");
      await settle();
      expect(document.activeElement).toBe(field());
      if (how === "escape") fireEvent.keyDown(field(), { key: "Escape" });
      else await user.click(screen.getByTestId("chat-search-close"));
      expect(screen.queryByTestId("chat-search")).toBeNull();
      expect(document.activeElement, how).toBe(options);
    }

    const composer = screen.getByPlaceholderText("Message…");
    composer.focus();
    ctrlF();
    await settle();
    expect(document.activeElement).toBe(field());
    // Ctrl+F again in the open bar: the place to go back to stays the composer.
    ctrlF();
    await settle();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(document.activeElement).toBe(composer);
  });

  it("keeps the keys typed before the next frame, and chooses the words only of a bar already open", async () => {
    const { user } = openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    // The frame after the bar opens comes late on a busy phone (a long chat folded for the search): keys typed by then
    // were chosen as the field's words, and the next key replaced them ("line" read "e").
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => { frames.push(frame); return frames.length; });
    const nextFrame = () => act(() => { for (const frame of frames.splice(0)) frame(performance.now()); });
    await user.click(screen.getByTestId("chat-options"));
    await user.click(await screen.findByTestId("chat-search-open"));
    expect(document.activeElement).toBe(field());
    await user.keyboard("li");
    nextFrame();
    await user.keyboard("ne");
    expect(field().value).toBe("line");

    // Ctrl+F in the open bar: back to its field with its words chosen, so typing replaces them, at once.
    screen.getByPlaceholderText("Message…").focus();
    ctrlF();
    expect(document.activeElement).toBe(field());
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 4]);
    nextFrame();
    await user.keyboard("cafe");
    expect(field().value).toBe("cafe");
  });

  it("leaves Ctrl+F to the browser while the chat is not on screen", async () => {
    openChat(false, short());
    await settle();
    const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
  });

  it("leaves Ctrl+F to the open dialog: no search opens behind it and the focus stays in it", async () => {
    openChat(true, short());
    await screen.findByText(`Message ${COUNT - 1}`);
    // A panel that says it is modal (Technical info, Send files, Tasks), and a <dialog> (a question, the lock screen).
    for (const tag of ["div", "dialog"] as const) {
      const dialog = document.body.appendChild(document.createElement(tag));
      if (dialog instanceof HTMLDialogElement) dialog.open = true;
      else { dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-modal", "true"); }
      const input = dialog.appendChild(document.createElement("input"));
      input.focus();
      const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
      act(() => { window.dispatchEvent(event); });
      await settle();
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByTestId("chat-search")).toBeNull();
      expect(document.activeElement).toBe(input);
      dialog.remove();
    }
  });

  it("counts the matches, marks them and goes to the newest; Enter goes older, Shift+Enter newer, round", async () => {
    openChat();
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    await type("message 29");
    // "Message 29" and "Message 290" to "Message 299".
    expect(count()).toBe("1 of 11");
    await jumpedTo("m299");
    expect(row("m299")).toHaveAttribute("data-reply-flash");
    // "Message 29" is far up the history, not in the page (useRowWindow): the ten in it are marked, and it is once a jump
    // brings it in.
    await vi.waitFor(() => expect(marked()).toHaveLength(10));
    expect(marked().every(text => text === "Message 29")).toBe(true);

    fireEvent.keyDown(field(), { key: "Enter" });
    expect(count()).toBe("2 of 11");
    expect(last()).toBe("m298");
    fireEvent.click(screen.getByTestId("chat-search-older"));
    expect(last()).toBe("m297");
    fireEvent.click(screen.getByTestId("chat-search-newer"));
    expect(last()).toBe("m298");
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(last()).toBe("m299");
    // Newer than the newest: round to the oldest. The one step here that draws other rows (the window around
    // "Message 29"): the steps before it stay in the page.
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(count()).toBe("11 of 11");
    expect(last()).toBe("m29");
    expect(row("m29")).toHaveAttribute("data-reply-flash");

    fireEvent.click(screen.getByTestId("chat-search-close"));
    await settle();
    expect(marked()).toEqual([]);
  });

  it("goes on from the match being read once it is gone (deleted, edited away), not from the newest", async () => {
    openChat();
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    await type("message 29");
    await jumpedTo("m299");
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(count()).toBe("3 of 11");
    expect(last()).toBe("m297");

    // Deleted here (or for everyone by the contact) while it is the one read: Older goes on to the one older than it.
    // Before, the search began again at the newest ("Message 299"), as if its words had just been typed.
    act(() => { deleteMessage("chat-1", "m297"); notifySessionsChanged(); });
    await vi.waitFor(() => expect(row("m297")).toBeNull());
    // The count keeps the place it stood at, as Older and Newer do. Before, it read "1 of 10" (and said so aloud).
    expect(count()).toBe("3 of 10");
    fireEvent.click(screen.getByTestId("chat-search-older"));
    expect(last()).toBe("m296");
    expect(count()).toBe("3 of 10");

    // Edited so it no longer matches: Newer goes on to the one newer than it.
    act(() => {
      const session = loadSession("chat-1")!;
      saveSession({ ...session, messages: session.messages.map(m => m.id === "m296" ? { ...m, text: "Something else" } : m) });
      notifySessionsChanged();
    });
    await vi.waitFor(() => expect(count()).toContain("of 9"));
    expect(count()).toBe("3 of 9");
    fireEvent.click(screen.getByTestId("chat-search-newer"));
    expect(last()).toBe("m298");
    expect(count()).toBe("2 of 9");

    // The oldest match gone: its place is past the end, the count stays on the last one rather than reading "9 of 8".
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(last()).toBe("m29");
    expect(count()).toBe("9 of 9");
    act(() => { deleteMessage("chat-1", "m29"); notifySessionsChanged(); });
    await vi.waitFor(() => expect(row("m29")).toBeNull());
    expect(count()).toBe("8 of 8");
    fireEvent.click(screen.getByTestId("chat-search-older"));
    expect(last()).toBe("m299");
    expect(count()).toBe("1 of 8");
  });

  it("finds whatever the case and accents, a file by its name, and says when nothing is found", async () => {
    openChat();
    await screen.findByText(`Message ${COUNT - 1}`);
    ctrlF();
    await type("CAFE");
    expect(count()).toBe("1 of 1");
    await jumpedTo("cafe");
    expect(marked()).toEqual(["Café"]);

    await type("relatorio");
    expect(count()).toBe("1 of 1");
    await jumpedTo("doc");
    expect(marked()).toEqual(["Relatório"]);

    await type("nowhere to be found");
    expect(count()).toBe("No results");
    expect(screen.getByTestId("chat-search-older")).toBeDisabled();
  });

  it("searches once typing rests, and draws again only the messages that match", async () => {
    openChat();
    await screen.findByText(`Message ${COUNT - 1}`);
    await settle();
    ctrlF();
    await settle();
    draws.text = 0;
    for (const text of ["m", "me", "mes", "mess", "messa", "messag", "message 29"]) {
      fireEvent.change(field(), { target: { value: text } });
      await settle(20);
    }
    expect(draws.text).toBe(0);
    expect(scrolledTo).toEqual([]);
    await settle(SEARCH_DEBOUNCE_MS);
    expect(count()).toBe("1 of 11");
    // The matches in the page: "Message 29" is far up the history, out of it.
    expect(draws.text).toBe(10);
  });
});
