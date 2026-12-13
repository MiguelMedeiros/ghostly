import type { ReactNode } from "react";
import { act, screen, waitFor, within, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { Sidebar } from "../../components/Sidebar";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { resetAppBadge, setAppBadgeTarget, useAppBadge } from "../../lib/appBadge";
import { areSessionsHydrated, HYDRATION_TIMEOUT_MS } from "../../lib/sessionHydration";
import { createChatInvite } from "@ghostly/core";
import { addMessage, isEngineBacked, loadSession, markEngineSession, markJoinAnnounced, saveInviteCode, saveSession, setStorageProfile as setProfile, updateSessionLabel } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { linkView, fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { ANNOUNCE_WINDOW_MS } from "../../components/chat/MessageAnnouncer";
import type { ChatMessage, ChatSession } from "../../lib/types";

/*
 * A message arriving in a long open chat had each part of the page read the chat again, one after the other on the same
 * `session-updated`: the session sync, the chat list with the app's badge, and the open chat, each parsing its stored
 * copy and merging it with the thousands of messages it leaves out. They read the chats through one cache: a chat that
 * changed is read once per arrival, for all of them.
 */

// The real sync (the setup stubs it out).
vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {}, playCue: vi.fn() }));

// covers: chat.paired.storage
describe("a message arriving in a long open chat", () => {
  const PEER = "peer".padEnd(52, "p");
  const LINK = "link-1";
  const NOW = Date.now();
  const N = 1_000;
  const row = (i: number): StoredMessage => ({ linkId: LINK, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW - (N - i) * 1_000 }) as StoredMessage;
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  function AppIcon({ children }: { children: ReactNode }) {
    useAppBadge();
    return children;
  }

  afterEach(() => { setAppBadgeTarget(null); vi.restoreAllMocks(); });

  it("is read once by the whole page: the sync, the chat list, the badge and the chat", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: NOW - N * 2_000 });
    resetAppBadge();
    setAppBadgeTarget({ setAppBadge: async () => {}, clearAppBadge: async () => {} });
    const { engine } = renderApp(
      <UpdateProvider><AppIcon><Sidebar /><Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} /></AppIcon></UpdateProvider>,
      { route: "/chat/chat-1" },
    );
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({
      links: [linkView({
        id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" },
        transportLog: [{ id: "t1", at: NOW - 3_000, event: { kind: "live", transport: "webrtc/1", started: true } }],
      } as never)],
    });
    engine.messages(LINK, Array.from({ length: N }, (_, i) => row(i)));
    await tick();
    await screen.findAllByText(`message ${N - 1}`);

    // Each read or write of the chat's stored copy, from here on: engine-backed arrivals stay in memory only.
    const parse = JSON.parse;
    let reads = 0;
    let writes = 0;
    vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (typeof text === "string" && text.includes('"id":"chat-1"') && text.includes('"messages"')) reads++;
      return parse(text, reviver);
    });
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key === "ghostly_chat-1") writes++;
      setItem(key, value);
    });
    for (let i = 0; i < 3; i++) {
      engine.emit({ kind: "message-changes", linkId: LINK, messages: [{ ...row(N + i), timestamp: NOW + i }], deleted: [] });
      await tick();
      await screen.findAllByText(`message ${N + i}`);
    }
    expect(reads).toBe(0);
    expect(writes).toBe(0);
    expect(loadSession("chat-1")!.messages).toHaveLength(N + 3);
  });

  it("renders sequential call lines in both the chat timeline and sidebar, and persists label renames to localStorage", async () => {
    saveSession({
      id: "chat-calls", profile: "paired-chat/1", mySeedB64: "c2VlZGM", peerPubKeyB64: PEER, encKeyB64: "a2V5", createdAt: NOW - 60_000,
      messages: [
        { id: "me_join", text: "👋 joined", sender: "system", timestamp: NOW - 2_000, systemEvent: { type: "join", pubKey: "me" } },
        { id: "peer_join", text: "👋 joined", sender: "system", timestamp: NOW - 1_000, systemEvent: { type: "join", pubKey: PEER } },
      ],
    });
    localStorage.setItem("ghostly_join_chat-calls", "true");
    markEngineSession("chat-calls");
    const { engine } = renderApp(
      <UpdateProvider><Sidebar /><Chat sessionId="chat-calls" visible onCallChange={() => {}} callLayer={null} /></UpdateProvider>,
      { route: "/chat/chat-calls" },
    );
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({
      links: [linkView({
        id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" },
        transportLog: [{ id: "t1", at: NOW - 3_000, event: { kind: "live", transport: "webrtc/1", started: true } }],
      } as never)],
    });
    engine.messages(LINK, [
      { linkId: LINK, id: "me_join", text: "👋 joined", sender: "me", timestamp: NOW - 2_000 } as StoredMessage,
      { linkId: LINK, id: "peer_join", text: "👋 joined", sender: "peer", timestamp: NOW - 1_000, joinLine: true } as StoredMessage,
    ]);
    await tick();
    await screen.findAllByText("You joined the chat");

    const addCallLine = (id: string, type: NonNullable<ChatMessage["callEvent"]>["type"], hasVideo: boolean, text: string, offset: number) => {
      act(() => {
        addMessage("chat-calls", { id, text, sender: "system", timestamp: NOW + offset, callEvent: { type, hasVideo, ...(type === "call_ended" && { duration: 12_000 }) } });
        window.dispatchEvent(new Event("session-updated"));
      });
    };

    addCallLine("call_1_start", "call_started", true, "Video call started", 1_000);
    addCallLine("call_1_conn", "call_connected", true, "Video call connected", 2_000);
    addCallLine("call_1_end", "call_ended", true, "Video call ended", 3_000);
    expect(screen.getByText("Video call started")).toBeInTheDocument();
    expect(screen.getByText("Video call connected")).toBeInTheDocument();
    expect(await screen.findAllByText("Video call ended")).toHaveLength(2);

    addCallLine("call_2_start", "call_started", false, "Audio call started", 4_000);
    addCallLine("call_2_conn", "call_connected", false, "Audio call connected", 5_000);
    addCallLine("call_2_end", "call_ended", false, "Audio call ended", 6_000);
    expect(screen.getByText("Audio call started")).toBeInTheDocument();
    expect(screen.getByText("Audio call connected")).toBeInTheDocument();
    expect(await screen.findAllByText("Audio call ended")).toHaveLength(2);
    expect(screen.getAllByText("Video call ended")).toHaveLength(1);

    updateSessionLabel("chat-calls", "Renamed");
    const persisted = JSON.parse(localStorage.getItem("ghostly_chat-calls")!) as ChatSession;
    expect(persisted.label).toBe("Renamed");
    expect(persisted.messages.map((m) => m.id)).toEqual([
      "call_1_start", "call_1_conn", "call_1_end",
      "call_2_start", "call_2_conn", "call_2_end",
    ]);
  });
});

// covers: app.accessibility, chat.paired.send
/**
 * A 1:1 chat draws once before its stored messages are read (an empty list): the messages they bring were there
 * before, and a screen reader is told nothing of them. Opening a chat said "2 new messages from Ana" every time. One
 * that comes after them is news, and is said.
 */

// The real sync (the setup stubs it out): a contact's message reaches the open chat as it does in the app.
describe("Chat: the stored messages of a 1:1 chat that opens", () => {
  const PEER = "peer".padEnd(52, "p");
  const LINK = "link-1";
  const NOW = Date.now();
  const row = (id: string, text: string, at: number): StoredMessage => ({ linkId: LINK, id, text, sender: "peer", timestamp: NOW + at }) as StoredMessage;
  const HISTORY = [row("peer_1", "Morning", -2_000), row("peer_2", "Coffee at ten?", -1_000)];

  /** Past the window in which messages that come together are read out as one line (on the fake clock: at once). */
  const pastWindow = () => act(() => vi.advanceTimersByTimeAsync(ANNOUNCE_WINDOW_MS + 200));
  afterEach(() => { vi.useRealTimers(); });

  it("are not read out as new messages; one that comes after them is", { timeout: 10_000 }, async () => {
    // The announcer's window runs on a fake clock that also keeps real time.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    saveSession({
      id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", createdAt: NOW - 60_000,
      messages: HISTORY.map(({ id, sender, text, timestamp }): ChatMessage => ({ id, sender, text, timestamp })),
    });
    const { engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/chat-1" });
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({
      links: [linkView({
        id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" },
        transportLog: [{ id: "t1", at: NOW - 3_000, event: { kind: "live", transport: "webrtc/1", started: true } }],
      } as never)],
    });
    engine.messages(LINK, HISTORY);
    // Every line the live region takes: what a screen reader is given to read.
    const heard: string[] = [];
    const region = screen.getByTestId("chat-announcement");
    new MutationObserver(() => { if (region.textContent) heard.push(region.textContent); }).observe(region, { childList: true, characterData: true, subtree: true });
    expect(await screen.findByText("Coffee at ten?")).toBeInTheDocument();
    await pastWindow();
    expect(heard).toEqual([]);

    engine.emit({ kind: "message-changes", linkId: LINK, messages: [row("peer_3", "See you there", 60_000)], deleted: [] });
    await act(() => new Promise(resolve => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));
    expect(await screen.findByText("See you there")).toBeInTheDocument();
    await pastWindow();
    expect(heard).toEqual(["Ana: See you there"]);
  });

  it("after a reload with metadata-only localStorage, waits for engine hydration without announcing history as new", { timeout: 10_000 }, async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    const peer2 = "q".repeat(52);
    const link2 = "link-2";
    const history2 = [
      { linkId: link2, id: "peer_1", text: "Morning", sender: "peer", timestamp: NOW - 2_000 } as StoredMessage,
      { linkId: link2, id: "peer_2", text: "Coffee at ten?", sender: "peer", timestamp: NOW - 1_000 } as StoredMessage,
    ];
    saveSession({
      id: "chat-2", profile: "paired-chat/1", mySeedB64: "c2VlZDI", peerPubKeyB64: peer2, encKeyB64: "a2V5", label: "Ana", createdAt: NOW - 60_000,
      messages: [],
    });
    localStorage.setItem("ghostly_read_chat-2", "2");
    const { engine } = renderApp(<Chat sessionId="chat-2" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/chat-2" });
    engine.on("ensureLink", () => ({ linkId: link2 })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ id: link2, peerPubKeyZ32: peer2, profile: "paired-chat/1", lastMessageAt: NOW - 1_000, pairing: { status: "ready" } } as never)] });
    const heard: string[] = [];
    const region = screen.getByTestId("chat-announcement");
    new MutationObserver(() => { if (region.textContent) heard.push(region.textContent); }).observe(region, { childList: true, characterData: true, subtree: true });
    await pastWindow();

    // Hydrate from engine after the page has already mounted.
    act(() => { engine.messages(link2, history2); });
    await act(() => new Promise(resolve => setTimeout(resolve, 80)));
    expect(await screen.findByText("Coffee at ten?")).toBeInTheDocument();
    await pastWindow();
    expect(heard).toEqual([]);

    engine.emit({ kind: "message-changes", linkId: link2, messages: [{ linkId: link2, id: "peer_3", text: "See you there", sender: "peer", timestamp: NOW + 60_000 } as StoredMessage], deleted: [] });
    await act(() => new Promise(resolve => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));
    expect(await screen.findByText("See you there")).toBeInTheDocument();
    await pastWindow();
    expect(heard).toEqual(["Ana: See you there"]);
  });
});

// covers: chat.paired.delete-message
/*
 * Delete for everyone of a message of mine in a long 1:1 chat. The engine tells the page the row went before it answers,
 * but the page hears it at the end of its change tick: the chat deleted the row from its session first, and that write
 * had the mirror's tick walk the whole history and save the chat again. The removal is mirrored when the engine answers,
 * from what changed only: the chat is saved once, and the delete after it finds the row gone.
 */

// The real sync (the setup stubs it out).
describe("delete for everyone in a long chat", () => {
  const NOW = 1_700_000_000_000;
  const N = 1_000;
  const PEER = "l".repeat(52);
  const LINK = "link-l";

  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  afterEach(() => { localStorage.clear(); setProfile(""); });

  it("in a long chat, the removal is saved once: no second write of the chat, nor a whole pass after it", async () => {
    const row = (i: number): StoredMessage => ({ linkId: LINK, id: `peer_${i}`, text: `message ${i}`, sender: "peer", timestamp: NOW + i * 1_000 }) as StoredMessage;
    const mine = { linkId: LINK, id: "me_w1", ref: "w1", text: "wrong chat", sender: "me", timestamp: NOW + N * 1_000, delivery: "delivered", via: "datalink" } as StoredMessage;
    saveSession({ id: "chat-l", profile: "paired-chat/1", mySeedB64: "seed-l", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: NOW - 1_000 });
    fakeEngine.update({ links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", dataLink: "open" } as never)] });
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    fakeEngine.messages(LINK, [...Array.from({ length: N }, (_, i) => row(i)), mine]);
    await tick();
    expect(loadSession("chat-l")!.messages).toHaveLength(N + 1);

    const { user, engine } = renderApp(<Chat sessionId="chat-l" visible onCallChange={() => {}} callLayer={null} />);
    // As the engine does (engine/node.ts removeMessage): the row's change is told, then the call answered.
    engine.on("removeMessage", ({ messageId }) => {
      engine.emit({ kind: "message-changes", linkId: LINK, messages: [], deleted: [messageId] });
      return { error: null };
    });
    const bubble = (await screen.findByText("wrong chat")).closest<HTMLElement>("[data-message-id]")!;
    await user.click(within(bubble).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-delete-everyone"));

    // Each time the chat is turned into its stored text (a save, written or not), from the confirm on.
    const stringify = JSON.stringify;
    let saves = 0;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const text = stringify(...args);
      if (typeof text === "string" && text.includes('"mySeedB64":"seed-l"')) saves++;
      return text;
    });
    try {
      await user.click(screen.getByTestId("message-delete-confirm"));
      await waitFor(() => expect(screen.queryByText("wrong chat")).not.toBeInTheDocument());
      await tick();
    } finally {
      spy.mockRestore();
    }
    expect(engine.callsTo("removeMessage")).toEqual([{ linkId: LINK, messageId: "me_w1" }]);
    expect(saves).toBe(1);
    const session = loadSession("chat-l")!;
    expect(session.messages).toHaveLength(N);
    expect(session.deletedIds).toContain("me_w1");
  });
});

// covers: chat.edit, chat.paired.delete-message
/*
 * The composer's edit bar follows the message as the chat has it, as the reply bar does: one of mine deleted while I
 * edit it (here from its ⋮, or for everyone from another of my devices) ends the edit, its words with it, and the
 * draft set aside comes back. Enter then sends that draft, not an edit of a message that is gone.
 */
describe("an edit bar on a message of mine that is deleted", () => {
  const PEER = "peer".padEnd(52, "p"), LINK = "link-heron";
  const WIRE = "M".repeat(22);
  const mine: StoredMessage = { linkId: LINK, id: `me_${WIRE}`, wireId: WIRE, text: "heron note 8812", sender: "me", timestamp: Date.now() - 60_000, delivery: "delivered", via: "datalink" };
  const hello: StoredMessage = { linkId: LINK, id: `peer_${"H".repeat(22)}`, text: "hello there", sender: "peer", timestamp: Date.now() - 120_000, via: "datalink" };
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  async function openChat() {
    saveSession({ id: "heron", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: Date.now() - 600_000 });
    const utils = renderApp(<Chat sessionId="heron" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/heron" });
    utils.engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }))
      .on("editMessage", () => ({ error: "Only your own text messages can be edited", refused: true }))
      .update({ links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    utils.engine.messages(LINK, [hello, mine]);
    await tick();
    await screen.findByText("heron note 8812");
    return utils;
  }

  const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");

  it("closes with its words, the draft comes back, and Enter sends the draft", async () => {
    const { engine, user } = await openChat();
    fireEvent.change(field(), { target: { value: "my draft" } });
    await user.click(within(row(mine.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-edit"));
    await tick();
    expect(screen.getByTestId("composer-edit")).toHaveTextContent("heron note 8812");
    expect(field()).toHaveValue("heron note 8812");
    fireEvent.change(field(), { target: { value: "heron note 8813" } });

    act(() => engine.emit({ kind: "message-changes", linkId: LINK, messages: [], deleted: [mine.id] }));
    await tick();
    expect(row(mine.id)).toBeNull();
    expect(screen.queryByTestId("composer-edit")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("heron note 8812");
    expect(field()).toHaveValue("my draft");

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await tick();
    expect(engine.callsTo("editMessage")).toEqual([]);
    expect(engine.callsTo("sendMessage").filter((c) => c.text === "my draft").length).toBe(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("deleted from its own ⋮ while it is edited: the edit ends as Cancel would", async () => {
    const { engine, user } = await openChat();
    engine.on("deleteMessage", ({ messageId }: { messageId: string }) => {
      setTimeout(() => engine.emit({ kind: "message-changes", linkId: LINK, messages: [], deleted: [messageId] }));
      return { everyone: false };
    });
    await user.click(within(row(mine.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-edit"));
    await tick();
    expect(screen.getByTestId("composer-edit")).toBeInTheDocument();

    await user.click(within(row(mine.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-delete"));
    await user.click(screen.getByTestId("message-delete-confirm"));
    await tick();
    expect(engine.callsTo("deleteMessage").length).toBe(1);
    expect(row(mine.id)).toBeNull();
    expect(screen.queryByTestId("composer-edit")).not.toBeInTheDocument();
    expect(field()).toHaveValue("");
  });
});

// covers: chat.paired.storage
describe("Sidebar & AppBadge: initial 1:1 hydration and search", () => {
  const NOW = Date.now();
  const PEER_A = "a".repeat(52);
  const PEER_B = "b".repeat(52);
  const LINK_A = "link-ana";
  const LINK_B = "link-bia";
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  function AppIcon({ children }: { children: ReactNode }) {
    useAppBadge();
    return children;
  }

  afterEach(() => { setAppBadgeTarget(null); vi.restoreAllMocks(); vi.useRealTimers(); });
  /** The 3 s refresh polls of the chat list and the badge (`REFRESH_MS = 3000`) run on fake time: the rest stays real. */
  const fakePolls = () => vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setInterval", "clearInterval"] });
  const pastPolls = () => act(() => vi.advanceTimersByTimeAsync(3_200));

  it("holds chat-list aria-busy and preserves appBadge until engine-backed 1:1 chats hydrate, never flashing 'No messages' or 0 unread", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    // Ana's chat was created earlier than Bia's, but Ana has the newest unread messages (`unread two zebra`).
    saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
    saveSession({ id: "bia", profile: "paired-chat/1", mySeedB64: "c2VlZEI", peerPubKeyB64: PEER_B, encKeyB64: "a2V5Qg", label: "Bia", messages: [], createdAt: NOW - 10_000 });
    localStorage.setItem("ghostly_read_ana", "1");
    localStorage.setItem("ghostly_read_bia", "1");
    localStorage.setItem("gb-sessions-imported", "1");

    const badgeCalls: number[] = [];
    resetAppBadge();
    setAppBadgeTarget({
      setAppBadge: async (count = 0) => { badgeCalls.push(count); },
      clearAppBadge: async () => { badgeCalls.push(0); },
    });

    startSessionSync();
    fakeEngine.update({
      groupsLoaded: undefined,
      groups: [],
      links: [],
    });
    const { engine } = renderApp(<UpdateProvider><AppIcon><Sidebar /></AppIcon></UpdateProvider>);

    // Engine posts initial `state` with `groupsLoaded: true` ~300 ms before `messages` arrive for each link.
    act(() => engine.update({
      groupsLoaded: true,
      groups: [],
      links: [
        linkView({ id: LINK_A, peerPubKeyZ32: PEER_A, profile: "paired-chat/1", lastMessageAt: NOW - 1_000 } as never),
        linkView({ id: LINK_B, peerPubKeyZ32: PEER_B, profile: "paired-chat/1", lastMessageAt: NOW - 50_000 } as never),
      ],
    }));

    expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(screen.queryByTestId("chat-row-name")).toBeNull();
    expect(badgeCalls).toEqual([]);

    const writeSpy = vi.spyOn(localStorage, "setItem");

    // Bia's history arrives first; Ana's is still in flight, so the list stays held rather than flashing Ana empty.
    act(() => engine.messages(LINK_B, [
      { linkId: LINK_B, id: "peer_b1", text: "earlier read message", sender: "peer", timestamp: NOW - 50_000, via: "datalink" },
    ]));
    await tick();
    expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(badgeCalls).toEqual([]);

    // Ana's history arrives with 2 unread messages: the list opens once with exact text, unread count, and order.
    act(() => engine.messages(LINK_A, [
      { linkId: LINK_A, id: "peer_a0", text: "hello", sender: "peer", timestamp: NOW - 80_000, via: "datalink" },
      { linkId: LINK_A, id: "peer_a1", text: "unread one", sender: "peer", timestamp: NOW - 2_000, via: "datalink" },
      { linkId: LINK_A, id: "peer_a2", text: "unread two zebra", sender: "peer", timestamp: NOW - 1_000, via: "datalink" },
    ]));
    await tick();

    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.queryByText("No messages")).toBeNull();
    const names = screen.getAllByTestId("chat-row-name").map((el) => el.textContent);
    expect(names).toEqual(["Ana", "Bia"]);
    expect(screen.getByText("unread two zebra")).toBeInTheDocument();
    expect(screen.getByText("earlier read message")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(badgeCalls).toEqual([2]);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("queries chatsFound when searching while a link's history is still on its way, without flashing 'No chats match'", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
    localStorage.setItem("gb-sessions-imported", "1");

    startSessionSync();
    fakeEngine.on("chatsFound", ({ query, linkIds }) => (query === "zebra" && linkIds.includes(LINK_A) ? [LINK_A] : []));
    fakeEngine.update({
      groupsLoaded: true,
      groups: [],
      links: [linkView({ id: LINK_A, peerPubKeyZ32: PEER_A, profile: "paired-chat/1", lastMessageAt: NOW - 1_000 } as never)],
    });

    const { user, engine } = renderApp(<UpdateProvider><Sidebar /></UpdateProvider>);
    await user.type(screen.getByPlaceholderText("Search chats..."), "zebra");
    await tick();

    expect(engine.callsTo("chatsFound").slice(-1)).toEqual([{ query: "zebra", linkIds: [LINK_A] }]);
    expect(screen.queryByText(/no chats match/i)).toBeNull();

    act(() => engine.messages(LINK_A, [
      { linkId: LINK_A, id: "peer_a1", text: "unread two zebra", sender: "peer", timestamp: NOW - 1_000, via: "datalink" },
    ]));
    await tick();

    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.getByText("Ana")).toBeInTheDocument();
  });

  it("latches after the initial draw so a chat added mid-run whose link reports activity before messages never sets aria-busy or hides rows", async () => {
    const PEER_C = "c".repeat(52);
    const LINK_C = "link-cara";
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
    localStorage.setItem("gb-sessions-imported", "1");

    const badgeCalls: number[] = [];
    resetAppBadge();
    setAppBadgeTarget({
      setAppBadge: async (count = 0) => { badgeCalls.push(count); },
      clearAppBadge: async () => { badgeCalls.push(0); },
    });

    fakePolls();
    startSessionSync();
    const linkAna = linkView({ id: LINK_A, peerPubKeyZ32: PEER_A, profile: "paired-chat/1", lastMessageAt: NOW - 1_000 } as never);
    fakeEngine.update({ groupsLoaded: true, groups: [], links: [linkAna] });
    const { engine } = renderApp(<UpdateProvider><AppIcon><Sidebar /></AppIcon></UpdateProvider>);
    engine.on("ensureLink", () => ({ linkId: LINK_C }));

    act(() => engine.messages(LINK_A, [
      { linkId: LINK_A, id: "peer_a1", text: "hello ana", sender: "peer", timestamp: NOW - 1_000, via: "datalink" },
    ]));
    await tick();
    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.getByText("hello ana")).toBeInTheDocument();
    expect(badgeCalls).toEqual([1]);

    // A new chat `cara` is created mid-run, and its link reports `lastMessageAt` and `identitySharedAt` before any
    // `messages` event arrives for `LINK_C`.
    act(() => {
      saveSession({ id: "cara", profile: "paired-chat/1", mySeedB64: "c2VlZEM", peerPubKeyB64: PEER_C, encKeyB64: "a2V5Qw", label: "Cara", messages: [], createdAt: NOW });
      window.dispatchEvent(new Event("session-updated"));
    });
    const linkCara = linkView({ id: LINK_C, peerPubKeyZ32: PEER_C, profile: "paired-chat/1", lastMessageAt: 0 } as never);
    act(() => engine.update({ groupsLoaded: true, groups: [], links: [linkAna, linkCara] }));
    act(() => engine.update({
      groupsLoaded: true,
      groups: [],
      links: [linkAna, { ...linkCara, lastMessageAt: NOW + 10, identitySharedAt: NOW + 10 }],
    }));

    // Past Sidebar's 3 s refresh poll.
    await pastPolls();

    expect(isEngineBacked("cara")).toBe(false);
    expect(areSessionsHydrated()).toBe(true);
    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.getByText("hello ana")).toBeInTheDocument();
    expect(screen.getByText("Cara")).toBeInTheDocument();

    // App badge continues updating normally while `cara` still has no `messages` event.
    act(() => engine.emit({
      kind: "message-changes",
      linkId: LINK_A,
      messages: [{ linkId: LINK_A, id: "peer_a2", text: "second from ana", sender: "peer", timestamp: NOW + 20, via: "datalink" }],
      deleted: [],
    }));
    await tick();
    expect(badgeCalls[badgeCalls.length - 1]).toBe(2);
  }, 15_000);

  it("does not latch when groupsLoaded arrives before 1:1 links are restored into engine state", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
    localStorage.setItem("ghostly_read_ana", "1");
    localStorage.setItem("gb-sessions-imported", "1");

    const badgeCalls: number[] = [];
    resetAppBadge();
    setAppBadgeTarget({
      setAppBadge: async (count = 0) => { badgeCalls.push(count); },
      clearAppBadge: async () => { badgeCalls.push(0); },
    });

    fakePolls();
    startSessionSync();
    fakeEngine.update({ groupsLoaded: undefined, groups: [], links: [] });
    const { engine } = renderApp(<UpdateProvider><AppIcon><Sidebar /></AppIcon></UpdateProvider>);

    // `node.start()` emits `groupsLoaded: true` before restoring 1:1 links into `state.links`.
    act(() => engine.update({ groupsLoaded: true, groups: [], links: [] }));
    await tick();

    expect(areSessionsHydrated()).toBe(false);
    expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(screen.queryByTestId("chat-row-name")).toBeNull();
    expect(badgeCalls).toEqual([]);

    // `restoreChat` then publishes Ana's live link with `lastMessageAt` set before `messages` arrives.
    const linkAna = linkView({ id: LINK_A, peerPubKeyZ32: PEER_A, profile: "paired-chat/1", lastMessageAt: NOW - 1_000 } as never);
    act(() => engine.update({ groupsLoaded: true, groups: [], links: [linkAna] }));
    await pastPolls();

    expect(areSessionsHydrated()).toBe(false);
    expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(badgeCalls).toEqual([]);

    // Once Ana's history arrives, the list opens and latches with the real unread count and message preview.
    act(() => engine.messages(LINK_A, [
      { linkId: LINK_A, id: "peer_a0", text: "already read", sender: "peer", timestamp: NOW - 50_000, via: "datalink" },
      { linkId: LINK_A, id: "peer_a1", text: "unread from ana", sender: "peer", timestamp: NOW - 1_000, via: "datalink" },
    ]));
    await tick();

    expect(areSessionsHydrated()).toBe(true);
    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(screen.getByText("unread from ana")).toBeInTheDocument();
    expect(badgeCalls).toEqual([1]);
  }, 15_000);

  it("unblocks the chat list and app badge after HYDRATION_TIMEOUT_MS if a listed session never gets a live link", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { startSessionSync } = await import("@ghostly/browser/platform/sync");
      saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
      localStorage.setItem("gb-sessions-imported", "1");

      const badgeCalls: number[] = [];
      resetAppBadge();
      setAppBadgeTarget({
        setAppBadge: async (count = 0) => { badgeCalls.push(count); },
        clearAppBadge: async () => { badgeCalls.push(0); },
      });

      startSessionSync();
      fakeEngine.update({ groupsLoaded: true, groups: [], links: [] });
      renderApp(<UpdateProvider><AppIcon><Sidebar /></AppIcon></UpdateProvider>);
      await tick();

      expect(areSessionsHydrated()).toBe(false);
      expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByTestId("chat-row-name")).toBeNull();
      expect(badgeCalls).toEqual([]);

      // Still held before the fallback deadline elapses.
      act(() => { vi.advanceTimersByTime(HYDRATION_TIMEOUT_MS - 500); });
      expect(areSessionsHydrated()).toBe(false);
      expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");
      expect(badgeCalls).toEqual([]);

      // Once `HYDRATION_TIMEOUT_MS` elapses, the fallback timer latches hydration and wakes Sidebar + AppBadge without any engine event.
      act(() => { vi.advanceTimersByTime(600); });
      await tick();

      expect(areSessionsHydrated()).toBe(true);
      expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
      expect(screen.getByText("Ana")).toBeInTheDocument();
      expect(badgeCalls).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the list on each chat's history as it is then, not as it was read before it came", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    saveSession({ id: "ana", profile: "paired-chat/1", mySeedB64: "c2VlZEE", peerPubKeyB64: PEER_A, encKeyB64: "a2V5QQ", label: "Ana", messages: [], createdAt: NOW - 100_000 });
    localStorage.setItem("gb-sessions-imported", "1");

    startSessionSync();
    fakeEngine.update({ groupsLoaded: true, groups: [], links: [linkView({ id: LINK_A, peerPubKeyZ32: PEER_A, profile: "paired-chat/1", lastMessageAt: NOW - 1_000 } as never)] });
    const ui = <UpdateProvider><Sidebar /></UpdateProvider>;
    const { engine, rerender } = renderApp(ui);
    expect(screen.getByTestId("chat-list")).toHaveAttribute("aria-busy", "true");

    // The history comes, and the list draws again for anything else (a group, a contact's presence) before the sync's
    // `session-updated` is out, 50 ms later: that first open draw already has the last message, never the
    // "No messages" of the chat as it was read before its history came.
    act(() => engine.messages(LINK_A, [{ linkId: LINK_A, id: "peer_a1", text: "hello ana", sender: "peer", timestamp: NOW - 1_000, via: "datalink" }]));
    rerender(ui);
    expect(screen.getByTestId("chat-list")).not.toHaveAttribute("aria-busy");
    expect(screen.queryByText("No messages")).toBeNull();
    expect(screen.getByText("hello ana")).toBeInTheDocument();
  });
});

// covers: chat.paired.storage
/*
 * After a reload an engine-backed 1:1 chat holds no rows in the page's storage: its history comes with the engine's
 * first `messages` for it. Until then the open chat drew its empty-chat hint ("Send a message or wait for your
 * contact"), so a chat with history said for a moment it had none. The hint waits for the chat's history to be read.
 */
describe("Chat: the empty-chat hint after a reload", () => {
  const NOW = Date.now();
  const PEER = "r".repeat(52);
  const LINK = "link-reload";
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  function open(lastMessageAt: number | undefined) {
    saveSession({ id: "chat-r", profile: "paired-chat/1", mySeedB64: "c2VlZFI", peerPubKeyB64: PEER, encKeyB64: "a2V5Ug", label: "Ana", messages: [], createdAt: NOW - 60_000 });
    localStorage.setItem("gb-sessions-imported", "1");
    // Announced when it was first opened, before the reload.
    markJoinAnnounced("chat-r");
    const { engine } = renderApp(<Chat sessionId="chat-r" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/chat-r" });
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    act(() => engine.update({
      groupsLoaded: true,
      groups: [],
      links: [linkView({
        id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", lastMessageAt, pairing: { status: "ready" }, peerParticipationKey: "p".repeat(52),
        transportLog: [{ id: "t1", at: NOW - 30_000, event: { kind: "live", transport: "webrtc/1", started: true } }],
      } as never)],
    }));
    return engine;
  }

  it("is never shown for a chat with history before the engine's first history for it", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    const engine = open(NOW - 1_000);
    await tick();
    expect(screen.queryByTestId("chat-empty")).toBeNull();

    act(() => engine.messages(LINK, [{ linkId: LINK, id: "peer_1", text: "Coffee at ten?", sender: "peer", timestamp: NOW - 1_000, via: "datalink" } as StoredMessage]));
    // Drawn with its rows in the same render: not "loaded" with no rows until the sync's `session-updated`.
    expect(screen.queryByTestId("chat-empty")).toBeNull();
    expect(await screen.findByText("Coffee at ten?")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-empty")).toBeNull();
  });

  it("is shown for a chat with no messages once its empty history came", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    const engine = open(undefined);
    await tick();
    expect(screen.queryByTestId("chat-empty")).toBeNull();

    act(() => engine.messages(LINK, []));
    expect(await screen.findByTestId("chat-empty")).toBeInTheDocument();
  });
});

// covers: invite.code
/*
 * The invite card beside that hint had no such wait: an unpaired chat whose first message went out before the contact
 * opened the invite showed the card after a reload, until its history came and the card faded out.
 */
describe("Chat: the invite card after a reload", () => {
  const NOW = Date.now();
  const PEER = "s".repeat(52);
  const LINK = "link-invite-reload";
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  function open(lastMessageAt: number | undefined) {
    saveSession({ id: "chat-i", profile: "paired-chat/1", mySeedB64: "c2VlZEk", peerPubKeyB64: PEER, encKeyB64: "a2V5SQ", label: "Ana", messages: [], createdAt: NOW - 60_000 });
    saveInviteCode("chat-i", createChatInvite().inviteCode);
    localStorage.setItem("gb-sessions-imported", "1");
    markJoinAnnounced("chat-i");
    const { engine } = renderApp(<Chat sessionId="chat-i" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/chat-i" });
    engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    act(() => engine.update({
      groupsLoaded: true,
      groups: [],
      links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", lastMessageAt, pairing: { status: "connecting" } } as never)],
    }));
    return engine;
  }

  it("is never shown for a chat with a message before the engine's first history for it", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    const engine = open(NOW - 1_000);
    await tick();
    expect(screen.queryByTestId("invite-card")).toBeNull();

    act(() => engine.messages(LINK, [{ linkId: LINK, id: "me_1", text: "Here is the invite", sender: "me", timestamp: NOW - 1_000, delivery: "queued" } as StoredMessage]));
    expect(await screen.findByText("Here is the invite")).toBeInTheDocument();
    expect(screen.queryByTestId("invite-card")).toBeNull();
  });

  it("is simply there for a chat with no messages yet", async () => {
    const { startSessionSync } = await import("@ghostly/browser/platform/sync");
    startSessionSync();
    open(undefined);
    await tick();
    expect(screen.getByTestId("invite-card")).toBeVisible();
    expect(screen.getByTestId("invite-card")).not.toHaveAttribute("data-returning");
  });
});
