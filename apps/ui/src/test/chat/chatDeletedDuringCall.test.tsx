import "fake-indexeddb/auto";
import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: calls.paired

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

/** The call's state, set by the test, and its hang-up, as the chat page gets them from the real hook. */
const hook = vi.hoisted(() => ({ callState: "idle", hangUp: (() => {}) as (send?: boolean, line?: boolean) => void }));
vi.mock("../../hooks/useWebRTC", async () => {
  const real = await vi.importActual<typeof import("../../hooks/useWebRTC")>("../../hooks/useWebRTC");
  return { useWebRTC: (options: Parameters<typeof real.useWebRTC>[0]) => ({ ...real.useWebRTC(options), callState: hook.callState, hangUp: hook.hangUp }) };
});

const KEY = "a".repeat(52);

/**
 * The chat deleted elsewhere while a call is on in it (another tab of the extension, one engine): its link goes, the
 * engine hangs the call up on its way out, and the call ends here too rather than talking on in a chat that is gone.
 */
describe("Chat deleted during a call", () => {
  beforeEach(() => { localStorage.clear(); hook.hangUp = vi.fn(); hook.callState = "idle"; });

  it.each([["connected", true], ["offering", true], ["incoming", false]] as const)("a call %s ends when its chat's link goes (as a hang-up: %s)", async (state, send) => {
    hook.callState = state;
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: KEY, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { engine } = renderApp(<UpdateProvider><Chat sessionId="a" visible onCallChange={() => {}} callLayer={null} /></UpdateProvider>);
    engine.on("ensureLink", () => ({ linkId: "link-a" })).on("setActiveLink", () => undefined);
    engine.update({ links: [linkView({ id: "link-a", peerPubKeyZ32: KEY, label: "Ana" })] });
    await screen.findByTestId("chat-options");
    expect(hook.hangUp).not.toHaveBeenCalled();
    engine.update({ links: [] });
    await waitFor(() => expect(hook.hangUp).toHaveBeenCalledTimes(1));
    expect(hook.hangUp).toHaveBeenCalledWith(send, send);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hook.hangUp).toHaveBeenCalledTimes(1);
  });

  it("a call in a chat whose link is not there yet goes on", async () => {
    hook.callState = "connected";
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: KEY, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { engine } = renderApp(<UpdateProvider><Chat sessionId="a" visible onCallChange={() => {}} callLayer={null} /></UpdateProvider>);
    engine.on("ensureLink", () => ({ linkId: "link-a" })).on("setActiveLink", () => undefined);
    engine.update({ links: [] });
    await screen.findByTestId("chat-options");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hook.hangUp).not.toHaveBeenCalled();
  });

  it("a call goes on when the peer starts again under it and its first state has not the chat yet", async () => {
    hook.callState = "connected";
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: KEY, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { engine } = renderApp(<UpdateProvider><Chat sessionId="a" visible onCallChange={() => {}} callLayer={null} /></UpdateProvider>);
    engine.on("ensureLink", () => ({ linkId: "link-a" })).on("setActiveLink", () => undefined);
    engine.update({ links: [linkView({ id: "link-a", peerPubKeyZ32: KEY, label: "Ana" })] });
    await screen.findByTestId("chat-options");
    // The extension's peer replaced: the page connects again, and the new peer's first state has not restored the chat.
    const connections = engine.connectedSince.length;
    engine.drop();
    engine.update({ links: [] });
    await waitFor(() => expect(engine.connectedSince).toHaveLength(connections + 1), { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    engine.update({ links: [linkView({ id: "link-a", peerPubKeyZ32: KEY, label: "Ana" })] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hook.hangUp).not.toHaveBeenCalled();
    // Then deleted on that peer: the call ends.
    engine.update({ links: [] });
    await waitFor(() => expect(hook.hangUp).toHaveBeenCalledTimes(1));
  });
});
