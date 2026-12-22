// covers: calls.group.p2p
import "fake-indexeddb/auto";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOtherCalls } from "@ghostly/react";
import type { GroupP2PCallView, GroupView } from "@ghostly/browser/shared/types";
import type { GroupCall } from "../../hooks/useGroupCall";
import type { P2PGroupCallInboundSignal, P2PGroupCallPort } from "../../hooks/useP2PGroupCall";
import { P2PGroupCallHost } from "../../components/P2PGroupCallHost";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/**
 * A private group's call without a call node (WISP 603) in its page: Start call / Join call (N) in the header of every
 * private group with no call node, the call run over the engine's port (presence and signals to the engine, the signals
 * for this group from it), and the call going on in its small window while another chat is open, back whole when the
 * group opens again. The mesh itself (`useP2PGroupCall`) is a fake here: the test DOM has no WebRTC.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const mesh = vi.hoisted(() => ({ port: null as P2PGroupCallPort | null, starts: 0, ends: 0, leaves: 0, failed: false }));
vi.mock("../../hooks/useP2PGroupCall", async (load) => {
  const real = await load<typeof import("../../hooks/useP2PGroupCall")>();
  return {
    ...real,
    useP2PGroupCall: (port: P2PGroupCallPort | null): GroupCall => {
      mesh.port = port;
      const joined = !!port;
      // Left (`leave()`), its status turns `left` as the real call's does, until the next join.
      const [left, setLeft] = useState(false);
      useEffect(() => {
        if (!joined) return;
        mesh.starts++;
        setLeft(false);
        return () => { mesh.ends++; };
      }, [joined]);
      return {
        participants: [], activeSpeaker: null, status: !joined ? "idle" : mesh.failed ? "failed" : left ? "left" : "connected", reconnecting: false, error: null, removedByAdmin: false, joinedElsewhere: false, joinAsking: false, micTrack: null,
        local: { identity: ME, name: "Me", mic: true, camera: false, screen: false, speaking: false, tracks: {} },
        toggleMic: async () => {}, toggleCamera: async () => {}, toggleScreen: async () => {}, switchMicrophone: async () => {}, switchCamera: async () => {}, leave: async () => { mesh.leaves++; setLeft(true); },
      };
    },
  };
});

const ME = "me".padEnd(52, "y");
const ANA = "ana".padEnd(52, "k");
const call = (patch: Partial<GroupP2PCallView> = {}): GroupP2PCallView =>
  ({ occupants: [{ key: ANA, sessionId: "ana-session-1", mic: true, camera: false, screen: false }], full: false, ...patch });
const group = (patch: Partial<GroupView> = {}) => groupView({
  id: "mesh-1", name: "Friends", status: "active", epoch: 1, myKey: ME,
  members: [{ key: ME, role: "member", me: true, online: true, missing: 0 }, { key: ANA, role: "member", nick: "Ana", online: true, missing: 0 }],
  ...patch,
} as Partial<GroupView>);

/** Another chat opened: the group's page goes. */
function Away() {
  const navigate = useNavigate();
  return <button type="button" data-testid="go-away" onClick={() => navigate("/chat/other")}>away</button>;
}

function page() {
  return renderApp(<>
    <Routes>
      <Route path="/group/:groupId" element={<GroupChat />} />
      <Route path="/chat/:id" element={<p data-testid="other-chat">other</p>} />
    </Routes>
    <Away />
    <P2PGroupCallHost />
  </>, { route: "/group/mesh-1" });
}

beforeEach(() => {
  mesh.port = null;
  mesh.starts = 0;
  mesh.ends = 0;
  mesh.leaves = 0;
  mesh.failed = false;
  fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined)
    .on("sendGroupP2PCallPresence", () => true).on("sendGroupP2PCallSignal", () => true);
});

afterEach(() => endOtherCalls(Symbol("none")));

describe("a private group's call in its page", () => {
  it("shows Join call with who is in it, in a group without a call node, never where a call node is named", async () => {
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    const join = await screen.findByTestId("p2p-group-call-join");
    expect(join).toHaveAccessibleName("Join call (1)");
    expect(screen.getByTestId("p2p-group-call-in-call")).toHaveTextContent("Ana");

    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ full: true }) })] }));
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-join")).toHaveAttribute("aria-disabled", "true"));

    // A community whose admin named no call node calls the same way (WISP 603).
    act(() => fakeEngine.update({ groups: [group({ profile: "community", p2pCall: call() })] }));
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-join")).toHaveAccessibleName("Join call (1)"));

    // One that names a node calls through it (WISP 602): no P2P button.
    act(() => fakeEngine.update({ groups: [group({ profile: "community", call: { sfu: "https://sfu.example" }, p2pCall: call() } as Partial<GroupView>)] }));
    await waitFor(() => expect(screen.queryByTestId("p2p-group-call-join")).toBeNull());
  });

  it("in a private group on hubs, the header's button is off and says why: the app's host passes the hubs on", async () => {
    fakeEngine.update({ groups: [group({ hubs: { hub: false } })] });
    const { user } = page();
    const join = await screen.findByTestId("p2p-group-call-join");
    expect(join).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("p2p-group-call-info")).toBeInTheDocument();
    await user.click(join);
    expect(await screen.findByText("Calls aren't available in this group yet")).toBeInTheDocument();
    expect(mesh.starts).toBe(0);
  });

  it("runs the call over the engine, and keeps it in its small window while another chat is open", async () => {
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));

    // The port: this side and who is in the call, named as the group names them.
    const port = mesh.port!;
    expect(port.myKey).toBe(ME);
    expect(port.peers).toEqual([{ key: ANA, name: "Ana", sessionId: "ana-session-1", mic: true, camera: false, screen: false }]);
    port.sendPresence({ action: "join", sessionId: "my-session-1", mic: false, camera: false, screen: false });
    // What the engine answers goes back to the call: false (not sent) has the call send it again later.
    await expect(Promise.resolve(port.sendSignal({ to: ANA, fromSessionId: "my-session-1", signalType: "bye" }))).resolves.toBe(true);
    await waitFor(() => expect(fakeEngine.callsTo("sendGroupP2PCallSignal")).toHaveLength(1));
    expect(fakeEngine.callsTo("sendGroupP2PCallPresence")).toEqual([{ groupId: "mesh-1", presence: { action: "join", sessionId: "my-session-1", mic: false, camera: false, screen: false } }]);
    expect(fakeEngine.callsTo("sendGroupP2PCallSignal")).toEqual([{ groupId: "mesh-1", signal: { to: ANA, fromSessionId: "my-session-1", signalType: "bye" } }]);

    // Only this group's signals reach the call.
    const heard: P2PGroupCallInboundSignal[] = [];
    const stop = port.subscribeSignals((signal) => heard.push(signal));
    const signal = { from: ANA, fromSessionId: "ana-session-1", signalType: "bye" as const };
    act(() => {
      fakeEngine.emit({ kind: "group-call-p2p-signal", groupId: "other-group", signal });
      fakeEngine.emit({ kind: "group-call-p2p-signal", groupId: "mesh-1", signal });
    });
    await waitFor(() => expect(heard).toEqual([signal]));
    stop();

    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "false");
    // Another chat opened: the call goes on, in its small window, which leads back to the group.
    fireEvent.click(screen.getByTestId("go-away"));
    await screen.findByTestId("other-chat");
    await waitFor(() => expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true"));
    expect(mesh.ends).toBe(0);
    expect(screen.queryByTestId("group-name")).toBeNull();

    fireEvent.click(screen.getByTestId("group-call-minimize"));
    await screen.findByTestId("group-name");
    // The same call, its button back in the header.
    expect(mesh.starts).toBe(1);
    expect(mesh.ends).toBe(0);
    expect(screen.getByTestId("p2p-group-call-slot")).toContainElement(screen.getByTestId("p2p-group-call-join"));

    // Left from its window: the call ends.
    fireEvent.click(screen.getByTestId("group-call-leave"));
    await waitFor(() => expect(mesh.ends).toBe(1));
    expect(screen.queryByTestId("group-call")).toBeNull();
  });

  it("leaves the call when the engine keeps its join out (the call filled meanwhile), not a later join's", async () => {
    // The engine takes only the second join.
    fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.sessionId === "my-session-2");
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    const port = mesh.port!;

    // Refused, but another join went since: that one stays.
    port.sendPresence({ action: "join", sessionId: "my-session-1", mic: false, camera: false, screen: false });
    port.sendPresence({ action: "join", sessionId: "my-session-2", mic: false, camera: false, screen: false });
    await waitFor(() => expect(fakeEngine.callsTo("sendGroupP2PCallPresence")).toHaveLength(2));
    await act(async () => {});
    expect(mesh.leaves).toBe(0);

    // Refused, the newest: the call leaves.
    port.sendPresence({ action: "join", sessionId: "my-session-3", mic: false, camera: false, screen: false });
    await waitFor(() => expect(mesh.leaves).toBe(1));
  });

  it("leaves the call when a join that crossed its own took its place: a heartbeat refused, the others holding every place", async () => {
    // The engine takes the join, then no heartbeat.
    fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    const said = (action: "join" | "heartbeat") => mesh.port!.sendPresence({ action, sessionId: "my-session-1", mic: false, camera: false, screen: false });

    // Refused while this side still has its place (the group's secret not there for a moment): the call goes on.
    said("join");
    said("heartbeat");
    await waitFor(() => expect(fakeEngine.callsTo("sendGroupP2PCallPresence")).toHaveLength(2));
    await act(async () => {});
    expect(mesh.leaves).toBe(0);

    // The engine's view: 8 others in, so this side holds none of the places. Its next heartbeat refused, it leaves.
    const eight = Array.from({ length: 8 }, (_, n) => ({ key: `m${n}`.padEnd(52, "k"), sessionId: `m${n}-session-1`, mic: true, camera: false, screen: false }));
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: eight, full: true }) })] }));
    await waitFor(() => expect(mesh.port!.peers).toHaveLength(8));
    said("heartbeat");
    await waitFor(() => expect(mesh.leaves).toBe(1));
  });

  it("ends the call when the group moves onto hubs, where the engine refuses its heartbeat from then on, and says why", async () => {
    fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    mesh.port!.sendPresence({ action: "join", sessionId: "my-session-1", mic: false, camera: false, screen: false });
    await waitFor(() => expect(fakeEngine.callsTo("sendGroupP2PCallPresence")).toHaveLength(1));
    act(() => fakeEngine.update({ groups: [group({ hubs: { hub: false }, p2pCall: call({ here: { sessionId: "my-session-1" } }) })] }));
    mesh.port?.sendPresence({ action: "heartbeat", sessionId: "my-session-1", mic: false, camera: false, screen: false });
    await waitFor(() => expect(mesh.leaves).toBe(1));
    expect(await screen.findByText("Call ended: this group is past 16 members now")).toBeInTheDocument();
    expect(screen.getByTestId("p2p-group-call-join")).toHaveAttribute("aria-disabled", "true");
  });

  it("ends the call left behind when its window is left from another chat", async () => {
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    fireEvent.click(screen.getByTestId("go-away"));
    await screen.findByTestId("other-chat");
    fireEvent.click(await screen.findByTestId("group-call-leave"));
    await waitFor(() => expect(mesh.ends).toBe(1));
    await waitFor(() => expect(screen.queryByTestId("p2p-group-call-join")).toBeNull());
  });

  it("in a second tab of the same engine, says the call is on in another tab instead of Join call; the tab in it stays in it", async () => {
    // Another tab is in the call: this side is `here` with that tab's session.
    fakeEngine.update({ groups: [group({ p2pCall: call({ here: { sessionId: "other-tab-session" } }) })] });
    page();
    const join = await screen.findByTestId("p2p-group-call-join");
    expect(join).toHaveAccessibleName("In the call in another tab");
    expect(join).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(join);
    await act(async () => {});
    expect(mesh.starts).toBe(0);
    expect(fakeEngine.callsTo("sendGroupP2PCallPresence")).toEqual([]);

    // That tab left: Join call here, and the view then says this tab's own session.
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call() })] }));
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-join")).toHaveAccessibleName("Join call (1)"));
    fireEvent.click(screen.getByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    act(() => mesh.port!.sendPresence({ action: "join", sessionId: "my-session-1", mic: false, camera: false, screen: false }));
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ here: { sessionId: "my-session-1" } }) })] }));
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-join")).toHaveAttribute("data-call", "joined"));
    expect(mesh.ends).toBe(0);

    // Left here, the engine not yet told: its own session is no other tab's.
    fireEvent.click(screen.getByTestId("group-call-leave"));
    await waitFor(() => expect(mesh.ends).toBe(1));
    expect(screen.getByTestId("p2p-group-call-join")).toHaveAccessibleName("Join call (1)");
  });

  it("leaves the call when another tab took its place while the engine started again: a heartbeat refused, another session here", async () => {
    // The engine takes the join, then no heartbeat.
    fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    const said = (action: "join" | "heartbeat") => mesh.port!.sendPresence({ action, sessionId: "my-session-1", mic: false, camera: false, screen: false });
    said("join");
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ here: { sessionId: "my-session-1" } }) })] }));
    await waitFor(() => expect(screen.getByTestId("p2p-group-call-join")).toHaveAttribute("data-call", "joined"));

    // The engine started again (the extension's offscreen peer) and forgot this tab's place; before this tab's next
    // heartbeat, another tab joined and holds it. This tab's heartbeat is refused: it leaves, and says where the call is.
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ here: { sessionId: "other-tab-session" } }) })] }));
    await waitFor(() => expect(mesh.port!.peers).toHaveLength(1));
    said("heartbeat");
    await waitFor(() => expect(mesh.leaves).toBe(1));
  });

  /** In the call, then another chat opened: the call goes on in its small window, its button out of sight. */
  async function inCallElsewhere() {
    fakeEngine.update({ groups: [group({ p2pCall: call() })] });
    page();
    fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
    await waitFor(() => expect(mesh.starts).toBe(1));
    fireEvent.click(screen.getByTestId("go-away"));
    await screen.findByTestId("other-chat");
    await waitFor(() => expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true"));
  }

  it("says why the call in its small window ended when Hide my IP turns on with no TURN server", async () => {
    await inCallElsewhere();
    act(() => fakeEngine.update({ settings: { relayOnly: true } }));
    await waitFor(() => expect(mesh.ends).toBe(1));
    expect(screen.queryByTestId("group-call")).toBeNull();
    // Said where the person is (another chat, or Settings), not in the group's header out of sight.
    expect(await screen.findByText("Can't join while Hide my IP is on")).toBeVisible();
    expect(screen.getByText(/none is set\. Add one in Settings, Network/)).toBeVisible();
  });

  it("says why the call in its small window ended when it could not connect", async () => {
    await inCallElsewhere();
    mesh.failed = true;
    // A draw of the call with its status now failed.
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: [{ key: ANA, sessionId: "ana-session-1", mic: false, camera: false, screen: false }] }) })] }));
    await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
    expect(await screen.findByText("The call couldn't connect")).toBeVisible();
  });

  describe("says why the engine took the call out (WISP 603: the app that gives way tells its person)", () => {
    const said = (action: "join" | "heartbeat") => mesh.port!.sendPresence({ action, sessionId: "my-session-1", mic: false, camera: false, screen: false });
    const eight = Array.from({ length: 8 }, (_, n) => ({ key: `m${n}`.padEnd(52, "k"), sessionId: `m${n}-session-1`, mic: true, camera: false, screen: false }));
    const ended = async () => {
      await waitFor(() => expect(mesh.leaves).toBe(1));
      await waitFor(() => expect(screen.queryByTestId("group-call")).toBeNull());
      return screen.findByTestId("p2p-group-call-ended");
    };

    it("in its small window, a join that crossed its own took its place: the call is full", async () => {
      fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
      await inCallElsewhere();
      said("join");
      act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: eight, full: true }) })] }));
      await waitFor(() => expect(mesh.port!.peers).toHaveLength(8));
      said("heartbeat");
      const toast = await ended();
      expect(screen.getByTestId("p2p-group-call-ended-title")).toHaveTextContent("Call is full (8/8)");
      expect(toast).toHaveTextContent("no room for more");
    });

    it("in its small window, another tab holds the call: it says the call is on there", async () => {
      fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
      await inCallElsewhere();
      said("join");
      act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ here: { sessionId: "other-tab-session" } }) })] }));
      said("heartbeat");
      const toast = await ended();
      expect(screen.getByTestId("p2p-group-call-ended-title")).toHaveTextContent("The call is on in another tab");
      expect(toast).toHaveTextContent("Go to that tab to use it");
    });

    it("in its small window, a join refused as the call filled meanwhile: the call is full", async () => {
      fakeEngine.on("sendGroupP2PCallPresence", () => false);
      await inCallElsewhere();
      act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: eight, full: true }) })] }));
      await waitFor(() => expect(mesh.port!.peers).toHaveLength(8));
      said("join");
      await ended();
      expect(screen.getByTestId("p2p-group-call-ended-title")).toHaveTextContent("Call is full (8/8)");
    });

    it("in its small window, a join refused for another reason: it says it couldn't join", async () => {
      fakeEngine.on("sendGroupP2PCallPresence", () => false);
      await inCallElsewhere();
      said("join");
      const toast = await ended();
      expect(screen.getByTestId("p2p-group-call-ended-title")).toHaveTextContent("Couldn't join the call");
      expect(toast).toHaveTextContent("Try again in a moment.");
    });

    it("with its group open, says it under the button: no toast", async () => {
      fakeEngine.on("sendGroupP2PCallPresence", ({ presence }) => presence.action !== "heartbeat");
      fakeEngine.update({ groups: [group({ p2pCall: call() })] });
      page();
      fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
      await waitFor(() => expect(mesh.starts).toBe(1));
      said("join");
      act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: eight, full: true }) })] }));
      await waitFor(() => expect(mesh.port!.peers).toHaveLength(8));
      said("heartbeat");
      await waitFor(() => expect(mesh.leaves).toBe(1));
      expect(await screen.findByTestId("p2p-group-call-problem-notice")).toHaveTextContent("Call is full (8/8)");
      expect(screen.queryByTestId("p2p-group-call-ended")).toBeNull();
    });

    it("left by the person from its small window: nothing said", async () => {
      await inCallElsewhere();
      said("join");
      fireEvent.click(screen.getByTestId("group-call-leave"));
      await waitFor(() => expect(mesh.ends).toBe(1));
      await act(async () => {});
      expect(screen.queryByTestId("group-call")).toBeNull();
      expect(screen.queryByTestId("p2p-group-call-ended")).toBeNull();
    });
  });
});
