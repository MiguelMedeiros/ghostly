import { act, fireEvent, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { GroupMemberView, StoredMessage } from "@ghostly/browser/shared/types";
import { PinnedBar } from "../../components/chat/PinnedBar";
import { replyIndex } from "../../lib/replies";
import { saveSession, setStorageProfile as setProfile } from "../../lib/storage";
import type { ChatMessage } from "../../lib/types";
import { Chat } from "../../pages/Chat";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.pins chat.replies chat.edit groups.pins

// The real sync (the setup stubs it out): the engine's messages reach the open 1:1 chat.
vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/**
 * The pinned message's ⓘ opens a few lines under its bar (six at a phone's 200 % text in French). It stayed open while
 * the chat went on: with a reply or an edit started under it, its lines, the reply or edit bar and the field took the
 * whole screen, the message list was 0 px tall and the field went past the screen's bottom. The explanation gives way
 * now: a reply or an edit that starts closes it, and Escape closes it with the focus back on the ⓘ.
 */

const info = () => screen.getByTestId("pinned-info");
const text = () => screen.queryByTestId("pinned-info-text");
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;

afterEach(() => { localStorage.clear(); setProfile(""); });

describe("a 1:1 chat with its pinned message's ⓘ open", () => {
  const PEER = "peer".padEnd(52, "p"), LINK = "link-pinned";
  const HELLO = "H".repeat(22), WIRE = "M".repeat(22);
  const hello: StoredMessage = { linkId: LINK, id: `peer_${HELLO}`, wireId: HELLO, text: "the door code is 4321", sender: "peer", timestamp: Date.now() - 120_000, via: "datalink" };
  const mine: StoredMessage = { linkId: LINK, id: `me_${WIRE}`, wireId: WIRE, text: "on my way", sender: "me", timestamp: Date.now() - 60_000, delivery: "delivered", via: "datalink" };
  const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));

  async function openChat() {
    saveSession({ id: "pinned", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: Date.now() - 600_000 });
    const utils = renderApp(<Chat sessionId="pinned" visible onCallChange={() => {}} callLayer={null} />, { route: "/chat/pinned" });
    utils.engine.on("ensureLink", () => ({ linkId: LINK })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }))
      .update({ links: [linkView({ id: LINK, peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" }, pin: { id: HELLO, by: "peer", at: Date.now() - 90_000, messageId: hello.id } } as never)] });
    utils.engine.messages(LINK, [hello, mine]);
    await tick();
    await screen.findByText("on my way");
    expect(await screen.findByTestId("pinned-snippet")).toHaveTextContent("the door code is 4321");
    await utils.user.click(info());
    expect(text()).toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-expanded", "true");
    return utils;
  }

  it("closes once a reply starts, and the pinned bar stays", async () => {
    const { user } = await openChat();
    await user.click(within(row(hello.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-reply"));
    expect(screen.getByTestId("composer-reply")).toBeInTheDocument();
    expect(text()).not.toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("pinned-bar")).toBeInTheDocument();
  });

  it("closes once an edit starts", async () => {
    const { user } = await openChat();
    await user.click(within(row(mine.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-edit"));
    expect(screen.getByTestId("composer-edit")).toBeInTheDocument();
    expect(text()).not.toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-expanded", "false");
  });

  it("opened again during the edit, it stays until closed; a reply started next closes it again", async () => {
    const { user } = await openChat();
    await user.click(within(row(mine.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-edit"));
    await user.click(info());
    expect(text()).toBeInTheDocument();
    await tick();
    expect(text()).toBeInTheDocument();
    await user.click(within(row(hello.id)).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-reply"));
    expect(screen.getByTestId("composer-reply")).toBeInTheDocument();
    expect(text()).not.toBeInTheDocument();
  });
});

describe("a group with its pinned message's ⓘ open", () => {
  const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
  const HERS = `${ALICE}:1:0`;
  const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
  const hers = { linkId: "group:group-1", id: HERS, text: "lunch at noon?", sender: "peer", senderKey: ALICE, timestamp: 1_700_000_000_000, via: "datalink" } as StoredMessage;

  it("closes once a reply starts", async () => {
    fakeEngine.on("groupMessages", () => [hers]).on("updateSettings", () => undefined);
    fakeEngine.update({ groups: [groupView({ status: "active", epoch: 1, myKey: ME, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice" })],
      pin: { id: HERS, by: ALICE, at: 1_700_000_000_500, messageId: HERS } })] } as never);
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(await screen.findByTestId("pinned-snippet")).toHaveTextContent("lunch at noon?");
    const bubble = row(HERS);
    await user.click(info());
    expect(text()).toBeInTheDocument();
    await user.click(within(bubble).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-reply"));
    expect(screen.getByTestId("composer-reply")).toBeInTheDocument();
    expect(text()).not.toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-expanded", "false");
  });
});

describe("the pinned message's ⓘ from the keyboard and by click", () => {
  const WIRE = "P".repeat(22);
  const message: ChatMessage = { id: `peer_${WIRE}`, text: "the door code is 4321", sender: "peer", timestamp: 1_700_000_000_000 };
  const bar = (onKeyDown = () => {}) => (
    <div onKeyDown={onKeyDown}>
      <PinnedBar pin={{ id: WIRE, messageId: message.id } as never} index={replyIndex([message])} onUnpin={() => {}} />
    </div>
  );

  it("Escape closes it and leaves the focus on the ⓘ, and goes no further", async () => {
    const outer = vi.fn();
    const { user } = renderApp(bar(outer));
    await user.click(info());
    expect(text()).toBeInTheDocument();
    expect(info()).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(text()).not.toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-expanded", "false");
    expect(info()).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
  });

  it("Escape on the bar's line closes it too, the focus going to the ⓘ that opened it", async () => {
    const { user } = renderApp(bar());
    await user.click(info());
    screen.getByTestId("pinned-open").focus();
    fireEvent.keyDown(screen.getByTestId("pinned-open"), { key: "Escape" });
    expect(text()).not.toBeInTheDocument();
    expect(info()).toHaveFocus();
  });

  it("with it closed, Escape is left to the page (a reply's or a dialog's own Escape)", async () => {
    const outer = vi.fn();
    const { user } = renderApp(bar(outer));
    info().focus();
    await user.keyboard("{Escape}");
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("still opens and closes by click", async () => {
    const { user } = renderApp(bar());
    await user.click(info());
    expect(text()).toBeInTheDocument();
    expect(info()).toHaveAttribute("aria-controls", text()!.id);
    await user.click(info());
    expect(text()).not.toBeInTheDocument();
    await user.click(info());
    expect(text()).toBeInTheDocument();
  });
});
