import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Chat } from "../../pages/Chat";
import { saveSession, setStorageProfile as setProfile } from "../../lib/storage";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.reactions, chat.pins, devices.turn.limited

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/**
 * A reaction or a pin the engine refuses in a 1:1 chat (limited mode: engine/node.ts LIMITED_MODE_METHODS has neither):
 * the page said nothing, so no chip, no pin, and no word why. The refusal is said in the chat's notice, as a group's is.
 */
const LIMITED = "Ghostly could not check which device is active yet. This works once it can.";
const SAID = "Can't check which device is active";
const PEER = "peer".padEnd(52, "p");
const WIRE = "A".repeat(22), HERS = `peer_${WIRE}`;

function openChat(pinned = false) {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", createdAt: 1_700_000_000_000,
    messages: [{ id: HERS, text: "lunch at noon?", sender: "peer", timestamp: 1_700_000_000_500 } as never] });
  const utils = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
  utils.engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", dataLink: "open",
    ...(pinned && { pin: { id: WIRE, by: "peer", at: 1_700_000_001_000, messageId: HERS } }) } as never)] });
  return utils;
}

const bubble = async () => (await screen.findByText("lunch at noon?")).closest<HTMLElement>("[data-message-id]")!;
const notice = () => screen.findByTestId("chat-notice");

afterEach(() => { localStorage.clear(); setProfile(""); });

describe("a reaction or a pin the engine refuses in a 1:1 chat", () => {
  it("a refused reaction says why", async () => {
    const { user, engine } = openChat();
    engine.on("react", () => ({ error: LIMITED, refused: true }));
    await user.click(within(await bubble()).getByTestId("message-react-action"));
    await user.click(screen.getAllByTestId("reaction-quick")[0]);
    expect(await notice()).toHaveTextContent(SAID);
    expect(engine.callsTo("react")).toHaveLength(1);
  });

  it("a reaction that fails says why, and one taken next clears it", async () => {
    const { user, engine } = openChat();
    engine.on("react", () => { throw new Error(LIMITED); });
    const row = await bubble();
    await user.click(within(row).getByTestId("message-react-action"));
    await user.click(screen.getAllByTestId("reaction-quick")[0]);
    expect(await notice()).toHaveTextContent(SAID);
    engine.on("react", () => ({ error: null }));
    await user.click(within(row).getByTestId("message-react-action"));
    await user.click(screen.getAllByTestId("reaction-quick")[1]);
    await waitFor(() => expect(screen.queryByTestId("chat-notice")).not.toBeInTheDocument());
  });

  it("a refused pin from ⋮ says why", async () => {
    const { user, engine } = openChat();
    engine.on("pinMessage", () => ({ error: LIMITED, refused: true }));
    await user.click(within(await bubble()).getByTestId("message-options"));
    await user.click(screen.getByTestId("message-pin"));
    expect(await notice()).toHaveTextContent(SAID);
    expect(engine.callsTo("pinMessage")).toHaveLength(1);
  });

  it("a refused unpin from the pinned bar's ✕ says why", async () => {
    const { user, engine } = openChat(true);
    engine.on("pinMessage", () => { throw new Error(LIMITED); });
    await user.click(await screen.findByTestId("pinned-unpin"));
    expect(await notice()).toHaveTextContent(SAID);
    expect(engine.callsTo("pinMessage")).toEqual([expect.objectContaining({ remove: true })]);
  });

  // The page is kept for each chat opened (App's `loaded`): a refusal said once stayed there, hours later, until the
  // next reaction or pin. A group's is gone once the group is left.
  it("a refusal is gone once the chat is left", async () => {
    const { user, engine, rerender } = openChat();
    engine.on("react", () => ({ error: LIMITED, refused: true }));
    await user.click(within(await bubble()).getByTestId("message-react-action"));
    await user.click(screen.getAllByTestId("reaction-quick")[0]);
    expect(await notice()).toHaveTextContent(SAID);
    rerender(<Chat sessionId="chat-1" visible={false} onCallChange={() => {}} callLayer={null} />);
    rerender(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    await bubble();
    expect(screen.queryByTestId("chat-notice")).not.toBeInTheDocument();
  });

  // The engine answered after the chat was left (a slow storage write): the refusal was kept, and said on the way back.
  it("a refusal that comes once the chat was left is not said on the way back", async () => {
    const { user, engine, rerender } = openChat();
    let answer!: (result: { error: string; refused: true }) => void;
    engine.on("react", () => new Promise(resolve => { answer = resolve; }));
    await user.click(within(await bubble()).getByTestId("message-react-action"));
    await user.click(screen.getAllByTestId("reaction-quick")[0]);
    await waitFor(() => expect(engine.callsTo("react")).toHaveLength(1));
    rerender(<Chat sessionId="chat-1" visible={false} onCallChange={() => {}} callLayer={null} />);
    answer({ error: LIMITED, refused: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    rerender(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    await bubble();
    expect(screen.queryByTestId("chat-notice")).not.toBeInTheDocument();
  });
});
