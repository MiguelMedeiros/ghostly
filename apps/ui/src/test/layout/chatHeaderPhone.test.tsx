import "fake-indexeddb/auto";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStatusCard, statusCardText } from "@ghostly/core";
import { Chat } from "../../pages/Chat";
import { saveSession } from "../../lib/storage";
import type { ChatMessage } from "../../lib/types";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.menus, chat.status-cards

/**
 * A chat's header on a phone held upright: the name, the connection, a voice call and ⋮. The video call and the
 * contact's identities were a button and marks beside the name, which was cut to eight letters; they are rows of ⋮ now.
 * The connection stays in the row: it changes by itself, and a failure has to be seen without opening a menu.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const PEER = "peer".padEnd(52, "p");
/** How wide the window is, as matchMedia reads it. */
const viewport = (width: number, height = 800) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });
afterEach(() => viewport(1024, 768));

function openChat() {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Cérebro (Mac)", messages: [], createdAt: 1_700_000_000_000 });
  const utils = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
  utils.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
  utils.engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
  return utils;
}

const MOVED = ["call-video", "chat-identity-badges"];

describe("a chat's header on a phone", () => {
  it("keeps the name, the connection, a voice call and ⋮, and has the rest as rows of ⋮", async () => {
    viewport(390, 844);
    const { user } = openChat();
    const options = await screen.findByTestId("chat-options");
    expect(screen.getByTestId("chat-name")).toHaveTextContent("Cérebro (Mac)");
    for (const id of ["connection-options", "call-audio"]) expect(screen.getByTestId(id), id).toBeInTheDocument();
    for (const id of MOVED) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();

    await user.click(options);
    const menu = within(screen.getByTestId("chat-options-menu"));
    for (const id of MOVED) expect(menu.getByTestId(id), id).toHaveAttribute("data-menu-item");
    // The connection is not a row of it: it is the header's own button, and says its state.
    expect(menu.queryByTestId("connection-options")).not.toBeInTheDocument();
    expect(screen.getByTestId("connection-options")).toHaveAccessibleName(/^Connection options: ./);
    expect(menu.getByTestId("chat-identity-badges")).toHaveTextContent("Identities with Cérebro (Mac)");
  });

  it("says on the ⋮ row why a video call cannot start, as the voice call says it to a screen reader", async () => {
    viewport(390, 844);
    const { user } = openChat();
    const voice = await screen.findByTestId("call-audio");
    const reason = voice.getAttribute("title") ?? "";
    expect(reason, "the chat cannot call here").not.toBe("Audio call");
    expect(voice).toHaveAttribute("aria-disabled", "true");
    expect(voice).toHaveAccessibleDescription(reason);

    await user.click(screen.getByTestId("chat-options"));
    const row = within(screen.getByTestId("chat-options-menu")).getByTestId("call-video");
    expect(row).toBeDisabled();
    // A phone has no hover: the reason is the row's second line, not only its title.
    expect(row).toHaveTextContent(`Video call${reason}`);
  });

  it("opens the connection's panel from its button in the header, and gives the focus back to it as it closes", async () => {
    viewport(390, 844);
    const { user } = openChat();
    const control = await screen.findByTestId("connection-options");
    await user.click(control);
    const panel = screen.getByTestId("connection-menu");
    expect(panel).toHaveAttribute("open");
    await user.keyboard("{Escape}");
    expect(panel).not.toHaveAttribute("open");
    expect(document.activeElement).toBe(control);
  });

  it("names the contact in the connection's panel as the header does, by the name given on this device", async () => {
    const { user, engine } = openChat();
    engine.on("connect", () => undefined);
    // The contact shared a name of their own; the chat was named here, which the engine's link does not carry.
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "connecting" }, dataLink: "idle",
      peerParticipationKey: "saved", liveDialer: "contact", peerNick: "Bea" } as never)] });
    const trigger = await screen.findByTestId("connection-options");
    await user.click(trigger);
    await user.click(trigger);
    expect(screen.getByTestId("connection-not-live")).toHaveTextContent("Cérebro (Mac)'s app connects to this one: this app answers.");
  });

  it("says your contact in the connection's panel of a chat that has only the contact's key", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null })).on("connect", () => undefined);
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "connecting" }, dataLink: "idle",
      peerParticipationKey: "saved", liveDialer: "contact", peerNick: "" } as never)] });
    const trigger = await screen.findByTestId("connection-options");
    await user.click(trigger);
    await user.click(trigger);
    // Not the header's "Contact · peerpp" dropped into the sentence.
    expect(screen.getByTestId("connection-not-live")).toHaveTextContent("Your contact's app connects to this one: this app answers.");
  });

  it("gives the name its room before the status's emoji: it does not shrink beside it, and is cut only alone", async () => {
    viewport(375, 667);
    const { engine } = openChat();
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" }, peerPresence: "active", peerStatus: { emoji: "🍕", text: "At lunch" } } as never)] });
    const emoji = await screen.findByTestId("chat-presence-status-emoji");
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toContainElement(screen.getByTestId("chat-name"));
    // The heading keeps its whole width (`shrink-0`) up to the row's (`max-w-full`), where the name is cut at its end.
    expect(heading).toHaveClass("shrink-0", "max-w-full", "min-w-0");
    expect(screen.getByTestId("chat-name")).toHaveClass("min-w-0", "truncate");
    // The emoji is in the line beside it, which gives way (wraps out of sight) when the name leaves it no room.
    const line = screen.getByTestId("chat-presence");
    expect(line).toContainElement(emoji);
    expect(heading).not.toContainElement(emoji);
    expect(line).toHaveClass("min-w-0", "max-md:flex-wrap", "max-md:overflow-hidden");
  });

  it("wider than a phone, the name shrinks with what is beside it, as before", async () => {
    viewport(1024, 768);
    openChat();
    const name = await screen.findByTestId("chat-name");
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toContainElement(name);
    expect(heading).not.toHaveClass("shrink-0");
    expect(heading).not.toHaveClass("max-w-full");
  });

  it("wider than a phone, every button is in the header as before", async () => {
    viewport(1024, 768);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of ["connection-options", "call-audio", ...MOVED]) expect(screen.getByTestId(id), id).toBeInTheDocument();
  });
});

// A phone on its side (844x390 with an iPhone's safe areas) left the chat a 330 px column beside the list: the header
// followed the window, had every button, and cut the name to "Con…". On a touch screen it follows the column now.
describe("a chat's header in a column as narrow as a phone, in a wide window", () => {
  let columnWidth = 330;
  /** The chat's pane: as wide as its column, unless a mini-app or the identities dock beside it. */
  let paneWidth: number | undefined;
  const resized: (() => void)[] = [];
  /** A touch screen with no mouse (`any-pointer` coarse, never fine), or a mouse. */
  function pointer(touch: boolean) {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query === "(any-pointer: coarse)" || query === "(any-pointer: fine)"
        ? ({ ...matchMedia(query), matches: query === "(any-pointer: coarse)" ? touch : !touch } as MediaQueryList)
        : matchMedia(query));
  }
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-column") ? columnWidth : this.classList.contains("chat-pane") ? paneWidth ?? columnWidth : 0;
    });
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) { if (target.classList.contains("chat-column")) resized.push(() => this.callback([], this as never)); }
      unobserve() {}
      disconnect() {}
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resized.length = 0; columnWidth = 330; paneWidth = undefined; });

  it("is the phone's on a touch screen: the name, the connection, a voice call and ⋮, and the rest in ⋮", async () => {
    pointer(true);
    viewport(844, 390);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of ["connection-options", "call-audio"]) expect(screen.getByTestId(id), id).toBeInTheDocument();
    for (const id of MOVED) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("shrink-0", "max-w-full");
  });

  // A Desktop window at its default 900x700 leaves the chat a 479 px column beside the 420 px list: with a mouse, the
  // video call stays in the row (the macOS calls e2e starts one there).
  it("keeps every button with a mouse, a Desktop window at its default size", async () => {
    pointer(false);
    columnWidth = 479;
    viewport(900, 700);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of MOVED) expect(screen.getByTestId(id), id).toBeInTheDocument();
  });

  it("has every button again as the column grows past a phone's, and the phone's as it narrows", async () => {
    pointer(true);
    viewport(1024, 768);
    openChat();
    await screen.findByTestId("chat-options");
    expect(screen.queryByTestId("call-video")).not.toBeInTheDocument();
    columnWidth = 604;
    act(() => resized.forEach(resize => resize()));
    for (const id of MOVED) expect(screen.getByTestId(id), id).toBeInTheDocument();
    // Hidden (a chat kept loaded off screen, or under a full-width app) it is 0 wide: the header stays as it was.
    columnWidth = 0;
    act(() => resized.forEach(resize => resize()));
    expect(screen.getByTestId("call-video")).toBeInTheDocument();
    columnWidth = 480;
    act(() => resized.forEach(resize => resize()));
    expect(screen.queryByTestId("call-video")).not.toBeInTheDocument();
  });

  // An iPad on its side (1024x768) with a mini-app docked beside the chat: the pane is 604 px, the app takes 360 and
  // the header's column has 244. The header follows the column, not the pane.
  it("is the phone's in a wide pane whose column is narrow, a mini-app docked beside it", async () => {
    pointer(true);
    paneWidth = 604;
    columnWidth = 244;
    viewport(1024, 768);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of MOVED) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
  });
});

describe("a chat's name in the header, in Arabic", () => {
  // agents#3088: the button cut the name in the page's direction with the name in a <bdi> inside it, so a Latin name
  // too long for a phone lost its start ("…a Maria Fernanda d"). The box that cuts it reads it in its own direction,
  // as the group header's name does, and the rename pencil stays beside it.
  it("is cut by a box in the name's own direction, so a Latin name keeps its start", async () => {
    viewport(375, 667);
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana Maria Fernanda de Souza", messages: [], createdAt: 1_700_000_000_000 });
    const { engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { language: "ar" });
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    const name = await screen.findByTestId("chat-name");
    expect(name).toHaveTextContent("Ana Maria Fernanda de Souza");
    expect(name).toHaveAttribute("dir", "auto");
    expect(name).toHaveClass("min-w-0", "truncate");
    // The button around it lays the name out and does not cut it in the page's direction itself.
    expect(name.closest("button")).not.toHaveClass("truncate");
  });
});

/** The menu's rows and separators top to bottom: a row by its test id (or its text), a separator as "—". */
const layout = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>("[data-menu-item], [role=separator]")]
  .map(el => el.getAttribute("role") === "separator" ? "—" : el.dataset.testid ?? el.textContent);

describe("a chat's ⋮ menu, in groups", () => {
  it("on a phone: the actions, the conversation, More…, and Delete chat apart; no Move up or Move down", async () => {
    viewport(390, 844);
    const { user } = openChat();
    await user.click(await screen.findByTestId("chat-options"));
    const menu = screen.getByTestId("chat-options-menu");
    expect(menu).toHaveAttribute("data-menu", "sheet");
    expect(layout(menu)).toEqual(["call-video", "chat-search-open", "chat-mute-open", "chat-pin-toggle", "—", "chat-identity-badges", "—", "chat-more-open", "—", "chat-block", "Delete chat"]);
    expect(within(menu).getByTestId("chat-more-open")).toHaveTextContent("More…");
    // Without a bot's task going, no Tasks row and no count on ⋮.
    expect(within(menu).queryByTestId("chat-tasks")).not.toBeInTheDocument();
    expect(screen.queryByTestId("chat-tasks-count")).not.toBeInTheDocument();
  });

  it("More… opens a second sheet with the rarer rows, focused on its first; Escape gives the focus back to ⋮", async () => {
    viewport(390, 844);
    const { user } = openChat();
    const options = await screen.findByTestId("chat-options");
    await user.click(options);
    await user.click(screen.getByTestId("chat-more-open"));
    expect(screen.queryByTestId("chat-options-menu")).not.toBeInTheDocument();
    const more = screen.getByTestId("chat-more-menu");
    expect(more).toHaveAttribute("data-menu", "sheet");
    expect(more).toHaveAccessibleName("More options");
    expect(layout(more).filter(row => row !== "chat-hold-open")).toEqual(["chat-folder-open", "chat-refresh", "chat-tech-info"]);
    expect(within(more).getByTestId("chat-folder-open")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("chat-more-menu")).not.toBeInTheDocument();
    expect(options).toHaveFocus();

    // A row of it does what it did in the one long list: Tech Info opens, and the sheet is gone.
    await user.click(options);
    await user.click(screen.getByTestId("chat-more-open"));
    await user.click(screen.getByTestId("chat-tech-info"));
    expect(screen.queryByTestId("chat-more-menu")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Tech Info" })).toBeInTheDocument();
  });

  it("on a wide screen: the same order in one popover, with no More…", async () => {
    viewport(1024, 768);
    const { user } = openChat();
    await user.click(await screen.findByTestId("chat-options"));
    const menu = screen.getByTestId("chat-options-menu");
    expect(menu).toHaveAttribute("data-menu", "popover");
    expect(layout(menu).filter(row => row !== "chat-hold-open")).toEqual(["chat-search-open", "chat-mute-open", "chat-pin-toggle", "—", "chat-folder-open", "chat-refresh", "chat-tech-info", "—", "chat-block", "Delete chat"]);
  });
});

// agents#1704: a chat kept loaded (on a call) when another opens closes what it opened over the page.
describe("a chat that goes off screen", () => {
  it("closes its Tech Info, which does not stay over the chat opened", async () => {
    viewport(1024, 768);
    const { user, rerender } = openChat();
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(screen.getByTestId("chat-tech-info"));
    expect(screen.getByRole("heading", { name: "Tech Info" })).toBeInTheDocument();
    rerender(<Chat sessionId="chat-1" visible={false} onCallChange={() => {}} callLayer={null} />);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Tech Info" })).not.toBeInTheDocument());
  });
});

describe("a bot's Tasks in a phone's ⋮", () => {
  const cardMessage = (id: string, card: Record<string, unknown>): ChatMessage => {
    const c = readStatusCard(card)!;
    return { id, text: statusCardText(c), sender: "peer", timestamp: 1_700_000_000_000 + Number(id.slice(1)), card: c };
  };
  function openWith(messages: ChatMessage[]) {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Cérebro (Mac)", messages, createdAt: 1_700_000_000_000 });
    const utils = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    utils.engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    utils.engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    return utils;
  }
  const finished = cardMessage("m1", { kind: "task", id: "done", title: "Shipped", status: "done" });
  const paused = cardMessage("m2", { kind: "routine", id: "weekly", name: "Weekly", schedule: "every week", state: "paused" });

  it("counts on ⋮ only the tasks going and the routines not paused, and has Tasks with that count under the conversation", async () => {
    viewport(390, 844);
    const running = cardMessage("m3", { kind: "task", id: "relay", title: "Fix relay", status: "running" });
    const nightly = cardMessage("m4", { kind: "routine", id: "nightly", name: "Nightly", schedule: "every day 01:00", state: "active" });
    const { user } = openWith([finished, paused, running, nightly]);
    expect(await screen.findByTestId("chat-tasks-count")).toHaveTextContent("2");
    await user.click(screen.getByTestId("chat-options"));
    const menu = screen.getByTestId("chat-options-menu");
    expect(layout(menu).slice(4, 8)).toEqual(["—", "chat-identity-badges", "chat-tasks", "—"]);
    expect(within(menu).getByTestId("chat-tasks")).toHaveTextContent("Tasks, 2 active");
    await user.click(within(menu).getByTestId("chat-tasks"));
    expect(screen.getByTestId("chat-tasks-panel")).toBeInTheDocument();
  });

  it("has no Tasks row and no count when the cards are only finished tasks and paused routines", async () => {
    viewport(390, 844);
    const { user } = openWith([finished, paused]);
    await screen.findAllByTestId("status-card");
    expect(screen.queryByTestId("chat-tasks-count")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("chat-options"));
    expect(within(screen.getByTestId("chat-options-menu")).queryByTestId("chat-tasks")).not.toBeInTheDocument();
  });
});

describe("a chat's Tech Info", () => {
  it("is a dialog for the keyboard: the focus goes in, Tab stays in it, Escape closes it and gives the focus back to ⋮", async () => {
    viewport(390, 844);
    const { user } = openChat();
    const options = await screen.findByTestId("chat-options");
    await user.click(options);
    await user.click(screen.getByTestId("chat-more-open"));
    await user.click(screen.getByTestId("chat-tech-info"));
    const dialog = screen.getByRole("dialog", { name: "Tech Info" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement), `Tab ${i + 1}`).toBe(true);
    }
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Tech Info" })).not.toBeInTheDocument();
    expect(options).toHaveFocus();
  });

  it("closed by its ✕, on a wide screen too, gives the focus back to ⋮", async () => {
    viewport(1024, 768);
    const { user } = openChat();
    const options = await screen.findByTestId("chat-options");
    await user.click(options);
    await user.click(screen.getByTestId("chat-tech-info"));
    const dialog = screen.getByRole("dialog", { name: "Tech Info" });
    // 32 px drawn; on a phone a thumb gets 44 (`.tap-target`, index.css) without the header growing.
    expect(within(dialog).getByRole("button", { name: "Close" })).toHaveClass("tap-target");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Tech Info" })).not.toBeInTheDocument();
    expect(options).toHaveFocus();
  });

  /** Tech Info of a chat whose link is open, polled every 59.996 s, in `language`. */
  async function techInfo(language: "ar" | "en") {
    viewport(1024, 768);
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Cérebro (Mac)", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { language });
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" }, status: "online", poll: { polling: false, nextAt: 0, interval: 59_996 } } as never)] });
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(screen.getByTestId("chat-tech-info"));
    // The connection's panel is a dialog too; Tech Info is the modal one.
    return screen.getAllByRole("dialog").find(dialog => dialog.getAttribute("aria-modal") === "true")!;
  }

  // agents#1701: the status was the engine's English word and the network line English in every language.
  it("says the status and the network in the reader's language", async () => {
    const dialog = await techInfo("ar");
    expect(dialog).toHaveTextContent("الحالة" + "متصل");
    expect(dialog.textContent).not.toMatch(/online|peer to peer|for discovery/);
    expect(dialog).toHaveTextContent("WebRTC DataChannel");
  });

  // agents#1701: Polls, My ACK and Pending were constants (0, none, 0) the engine never filled.
  it("shows no row the engine has no value for, and the poll interval in whole seconds", async () => {
    const dialog = await techInfo("en");
    expect(dialog).toHaveTextContent("Statusonline");
    expect(dialog).toHaveTextContent("NetworkWebRTC DataChannel (peer to peer) · Pkarr for discovery");
    expect(dialog).toHaveTextContent("Poll Interval60s");
    for (const gone of ["Polls", "My ACK", "Pending"]) expect(dialog.textContent, gone).not.toContain(gone);
    expect(dialog).toHaveTextContent("Peer ACK");
  });
});

// A 768-880 px window with a mouse and a 24 px browser font: the desktop's header, sized in rem, grew 1.5x in the chat's
// 348-460 px column beside the list and cut a 52 px name to 0-8 px. With a mouse it follows the column in rem.
describe("a chat's header with a mouse and a larger browser font", () => {
  let columnWidth = 348;
  beforeEach(() => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query === "(any-pointer: coarse)" || query === "(any-pointer: fine)" ? ({ ...matchMedia(query), matches: query === "(any-pointer: fine)" } as MediaQueryList) : matchMedia(query));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-column") ? columnWidth : 0;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.documentElement.style.fontSize = ""; columnWidth = 348; });

  it.each([[768, 348], [880, 460]])("is the phone's at a 24 px font in a %i px window's %i px column", async (width, column) => {
    document.documentElement.style.fontSize = "24px";
    columnWidth = column;
    viewport(width, 800);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of ["connection-options", "call-audio"]) expect(screen.getByTestId(id), id).toBeInTheDocument();
    for (const id of MOVED) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
  });

  it("keeps every button at a 24 px font where the column has the room, and at 16 px beside the list", async () => {
    document.documentElement.style.fontSize = "24px";
    columnWidth = 600;
    viewport(1020, 800);
    const { unmount } = openChat();
    await screen.findByTestId("chat-options");
    for (const id of MOVED) expect(screen.getByTestId(id), id).toBeInTheDocument();
    unmount();

    document.documentElement.style.fontSize = "";
    columnWidth = 348;
    viewport(768, 800);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of MOVED) expect(screen.getByTestId(id), id).toBeInTheDocument();
  });

  // The list beside the column is in px: the browser's font made larger with the window left as it is keeps the column
  // 348 px wide, and only a box sized in rem sees the change.
  it("is the phone's once the browser's font grows to 24 px, the window and its column as they were", async () => {
    const resizedElse: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) { if (!target.classList.contains("chat-column")) resizedElse.push(() => this.callback([], this as never)); }
      unobserve() {}
      disconnect() {}
    });
    viewport(768, 800);
    openChat();
    await screen.findByTestId("chat-options");
    for (const id of MOVED) expect(screen.getByTestId(id), id).toBeInTheDocument();
    document.documentElement.style.fontSize = "24px";
    act(() => resizedElse.forEach(resize => resize()));
    for (const id of MOVED) expect(screen.queryByTestId(id), id).not.toBeInTheDocument();
  });
});
