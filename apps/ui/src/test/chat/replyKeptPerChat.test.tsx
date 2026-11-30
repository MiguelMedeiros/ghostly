// covers: chat.replies, groups.replies
import { act, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { MESSAGE_CHANGES_TICK_MS } from "@ghostly/browser/platform/engine";
import type { GroupMemberView, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { deleteSession, saveSession } from "../../lib/storage";
import { forgetGroupLocal } from "../../lib/groups";
import { keptReply } from "../../lib/keptReplies";
import { Chat } from "../../pages/Chat";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The message a chat's composer answers is kept per chat with the draft typed for it, as an edit is: another chat
 * opened meanwhile, the Reply bar is there again on return and Send quotes it. It used to go with the page while the
 * draft came back, so the answer went out as a plain message and nothing said so. It still goes with its original
 * (deleted while away), and a message still queued in a group left never answers the reply chosen in another group.
 */

vi.unmock("@ghostly/browser/platform/sync");
vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, MESSAGE_CHANGES_TICK_MS * 2)));
const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const replyBar = () => screen.queryByTestId("composer-reply");

describe("a 1:1 chat's reply, another chat opened meanwhile", () => {
  const ZEBRA = "zebra".padEnd(52, "z"), YAK = "yak".padEnd(52, "y");
  const WIRE = "Z".repeat(22);
  const zebra: StoredMessage = { linkId: "link-zebra", id: `peer_${WIRE}`, text: "zebra secret 4472", sender: "peer", timestamp: Date.now() - 60_000, via: "datalink" };
  const hello: StoredMessage = { linkId: "link-zebra", id: `peer_${"H".repeat(22)}`, text: "hello there", sender: "peer", timestamp: Date.now() - 120_000, via: "datalink" };
  const yakHi: StoredMessage = { linkId: "link-yak", id: `peer_${"Y".repeat(22)}`, text: "yak says hi", sender: "peer", timestamp: Date.now() - 90_000, via: "datalink" };

  /** The app's chat pane: one chat at a time, a new page for each (`key`), as the shell opens them. */
  function Pane() {
    const [id, setId] = useState("zebra");
    return <>
      <button onClick={() => setId("zebra")}>to zebra</button>
      <button onClick={() => setId("yak")}>to yak</button>
      <Chat key={id} sessionId={id} visible onCallChange={() => {}} callLayer={null} />
    </>;
  }

  async function open() {
    for (const [id, peer] of [["zebra", ZEBRA], ["yak", YAK]] as const)
      saveSession({ id, profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: peer, encKeyB64: "a2V5", messages: [], createdAt: Date.now() - 600_000 });
    const utils = renderApp(<Pane />, { route: "/chat/zebra" });
    utils.engine.on("ensureLink", (params) => ({ linkId: params.peerPubKeyZ32 === ZEBRA ? "link-zebra" : "link-yak" }))
      .on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }))
      .update({ links: [
        linkView({ id: "link-zebra", peerPubKeyZ32: ZEBRA, profile: "paired-chat/1", pairing: { status: "ready" } } as never),
        linkView({ id: "link-yak", peerPubKeyZ32: YAK, profile: "paired-chat/1", pairing: { status: "ready" } } as never),
      ] });
    utils.engine.messages("link-zebra", [hello, zebra]);
    utils.engine.messages("link-yak", [yakHi]);
    await tick();
    await screen.findByText(zebra.text);
    fireEvent.click(within(row(zebra.id)!).getByTestId("message-reply-action"));
    await tick();
    fireEvent.change(field(), { target: { value: "my answer to zebra" } });
    return utils;
  }
  const field = () => screen.getByPlaceholderText<HTMLTextAreaElement>("Message…");
  const go = async (name: string) => { fireEvent.click(screen.getByRole("button", { name })); await tick(); };
  const sent = () => fakeEngine.callsTo("sendMessage").filter((c) => c.text === "my answer to zebra").map((c) => [c.text, c.replyTo]);

  it("is there again on return, over its draft, and Send quotes it", async () => {
    await open();
    await go("to yak");
    expect(await screen.findByText(yakHi.text)).toBeInTheDocument();
    expect(replyBar()).not.toBeInTheDocument();

    await go("to zebra");
    expect(field()).toHaveValue("my answer to zebra");
    expect(within(screen.getByTestId("composer-reply")).getByTestId("reply-quote-snippet")).toHaveTextContent("zebra secret 4472");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await tick();
    expect(sent()).toEqual([["my answer to zebra", zebra.id]]);
    expect(replyBar()).not.toBeInTheDocument();
  });

  it("goes when its original was deleted while away: the draft stays and goes as a plain message", async () => {
    const { engine } = await open();
    await go("to yak");
    act(() => engine.emit({ kind: "message-changes", linkId: "link-zebra", messages: [], deleted: [zebra.id] }));
    await tick();

    await go("to zebra");
    expect(field()).toHaveValue("my answer to zebra");
    expect(replyBar()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await tick();
    expect(sent()).toEqual([["my answer to zebra", undefined]]);
  });

  it("goes with its chat when the chat is deleted", async () => {
    await open();
    await go("to yak");
    expect(keptReply("zebra")).not.toBeNull();
    deleteSession("zebra");
    expect(keptReply("zebra")).toBeNull();
  });
});

describe("a group's reply, another group opened meanwhile", () => {
  const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
  const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
  const group = (id: string, name: string, other: string): GroupView =>
    groupView({ id, name, status: "active", epoch: 1, members: [member({ key: ME, me: true }), member({ key: other, nick: other.slice(0, 5), role: "admin" })] });
  const stored = (patch: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:group-1", id: "g1", text: "", sender: "peer", timestamp: 1_700_000_000_000, via: "datalink", ...patch });
  const LUNCH = `${ALICE}:1:0`, HIKE = `${BOB}:1:0`;
  const lunch = stored({ id: LUNCH, text: "lunch at noon?", member: ALICE });
  const hike = stored({ linkId: "group:group-2", id: HIKE, text: "hike on sunday?", member: BOB });

  function Go() {
    const navigate = useNavigate();
    return <><button onClick={() => navigate("/group/group-1")}>one</button><button onClick={() => navigate("/group/group-2")}>two</button></>;
  }
  let lists: Record<string, StoredMessage[]>;
  function open() {
    lists = { "group-1": [lunch], "group-2": [hike] };
    fakeEngine.on("groupMessages", ({ groupId }) => lists[groupId] ?? []).on("updateSettings", () => undefined).on("sendGroupMessage", () => ({ error: null }));
    fakeEngine.update({ groups: [group("group-1", "Lunch club", ALICE), group("group-2", "Hikers", BOB)] });
    return renderApp(<><Go /><Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes></>, { route: "/group/group-1" });
  }
  const field = () => screen.getByRole<HTMLTextAreaElement>("textbox");
  const go = async (name: string) => { await act(async () => screen.getByRole("button", { name }).click()); await act(() => new Promise(resolve => setTimeout(resolve))); };

  it("is there again on return, and Send answers it", async () => {
    const { user, engine } = open();
    await screen.findByText("lunch at noon?");
    await user.click(within(row(LUNCH)!).getByTestId("message-reply-action"));
    fireEvent.change(field(), { target: { value: "count me in" } });

    await go("two");
    expect(await screen.findByText("hike on sunday?")).toBeInTheDocument();
    expect(replyBar()).not.toBeInTheDocument();
    await go("one");
    await vi.waitFor(() => expect(row(LUNCH)).not.toBeNull());
    expect(field()).toHaveValue("count me in");
    expect(within(screen.getByTestId("composer-reply")).getByTestId("reply-quote-snippet")).toHaveTextContent("lunch at noon?");

    await user.type(field(), "{Enter}");
    expect(engine.callsTo("sendGroupMessage")).toEqual([{ groupId: "group-1", text: "count me in", replyTo: LUNCH }]);
    expect(replyBar()).not.toBeInTheDocument();
  });

  it("goes when its original was deleted while away", async () => {
    const { user, engine } = open();
    await screen.findByText("lunch at noon?");
    await user.click(within(row(LUNCH)!).getByTestId("message-reply-action"));

    await go("two");
    await screen.findByText("hike on sunday?");
    lists["group-1"] = [];
    act(() => fakeEngine.messages("group:group-1", [], [LUNCH]));
    await go("one");
    expect(replyBar()).not.toBeInTheDocument();
    await user.type(field(), "ok{Enter}");
    expect(engine.callsTo("sendGroupMessage")).toEqual([{ groupId: "group-1", text: "ok" }]);
  });

  it("a message still queued in the group left answers nothing chosen in the group open now", async () => {
    const { user, engine } = open();
    let release!: (result: { error: null }) => void;
    engine.on("sendGroupMessage", ({ text }) => text === "first" ? new Promise((resolve) => { release = resolve; }) : { error: null });
    await screen.findByText("lunch at noon?");
    // Sent, the first still on its way: the second waits its turn in group 1's composer.
    await user.type(field(), "first{Enter}");
    await user.type(field(), "second{Enter}");

    await go("two");
    await screen.findByText("hike on sunday?");
    await user.click(within(row(HIKE)!).getByTestId("message-reply-action"));
    expect(within(screen.getByTestId("composer-reply")).getByTestId("reply-quote-snippet")).toHaveTextContent("hike on sunday?");

    await act(async () => { release({ error: null }); await new Promise(resolve => setTimeout(resolve)); });
    expect(engine.callsTo("sendGroupMessage")).toEqual([{ groupId: "group-1", text: "first" }, { groupId: "group-1", text: "second" }]);
    // Group 2's reply is still there, for what is sent in group 2.
    expect(within(screen.getByTestId("composer-reply")).getByTestId("reply-quote-snippet")).toHaveTextContent("hike on sunday?");
    await user.type(field(), "sure{Enter}");
    const calls = engine.callsTo("sendGroupMessage");
    expect(calls[calls.length - 1]).toEqual({ groupId: "group-2", text: "sure", replyTo: HIKE });
  });

  it("goes with the group when it is forgotten here", async () => {
    const { user } = open();
    await screen.findByText("lunch at noon?");
    await user.click(within(row(LUNCH)!).getByTestId("message-reply-action"));
    await go("two");
    expect(keptReply("group:group-1")).not.toBeNull();
    forgetGroupLocal("group-1");
    expect(keptReply("group:group-1")).toBeNull();
  });
});
