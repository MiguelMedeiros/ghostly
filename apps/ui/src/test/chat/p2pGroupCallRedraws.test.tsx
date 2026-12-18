// covers: calls.group.p2p
import "fake-indexeddb/auto";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { useMemo, useState } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endOtherCalls } from "@ghostly/react";
import type { GroupMemberView, GroupP2PCallView, GroupView } from "@ghostly/browser/shared/types";
import type { GroupCall } from "../../hooks/useGroupCall";
import type { P2PGroupCallPort } from "../../hooks/useP2PGroupCall";
import { P2PGroupCallHost } from "../../components/P2PGroupCallHost";
import { GroupChat } from "../../pages/GroupChat";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

/**
 * A private group's call (WISP 603) is drawn again only for what it shows: a member typing, or a member's count of
 * missing messages moving, changes the group's engine state all through a call and nothing of the call. Counted here:
 * the call's button drawn, its port to the engine built, and its window (`GroupCallView`) drawn.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const counts = vi.hoisted(() => ({ buttons: 0, windows: 0, ports: new Set<object>(), port: null as P2PGroupCallPort | null }));

// The button, drawn as it is, counted.
vi.mock("../../components/P2PGroupCallButton", async (load) => {
  const real = await load<typeof import("../../components/P2PGroupCallButton")>();
  return {
    ...real,
    P2PGroupCallButton: (props: Parameters<typeof real.P2PGroupCallButton>[0]) => {
      counts.buttons++;
      return real.P2PGroupCallButton(props);
    },
  };
});

// The window calls this once on each of its draws (and nothing else on the page does): its draws, counted.
vi.mock("../../hooks/useCallModeration", async (load) => {
  const real = await load<typeof import("../../hooks/useCallModeration")>();
  return {
    ...real,
    useCallModeration: (...args: Parameters<typeof real.useCallModeration>) => {
      counts.windows++;
      return real.useCallModeration(...args);
    },
  };
});

// The mesh (the test DOM has no WebRTC): one call object while its microphone stays as it is, as the real hook's.
vi.mock("../../hooks/useP2PGroupCall", async (load) => {
  const real = await load<typeof import("../../hooks/useP2PGroupCall")>();
  return {
    ...real,
    useP2PGroupCall: (port: P2PGroupCallPort | null): GroupCall => {
      if (port) {
        counts.ports.add(port);
        counts.port = port;
      }
      const joined = !!port;
      const [mic, setMic] = useState(true);
      return useMemo(() => ({
        participants: [], activeSpeaker: null, status: joined ? "connected" : "idle", reconnecting: false, error: null, removedByAdmin: false, joinedElsewhere: false, joinAsking: false, micTrack: null,
        local: { identity: ME, name: "Me", mic, camera: false, screen: false, speaking: false, tracks: {} },
        toggleMic: async () => setMic((on) => !on), toggleCamera: async () => {}, toggleScreen: async () => {}, switchMicrophone: async () => {}, switchCamera: async () => {}, leave: async () => {},
      }), [joined, mic]);
    },
  };
});

const ME = "me".padEnd(52, "y");
const OTHERS = Array.from({ length: 7 }, (_, i) => `member${i}`.padEnd(52, "k"));
const occupant = (key: string, n: number) => ({ key, sessionId: `${key.slice(0, 7)}-session-${n}`, mic: true, camera: false, screen: false });
const call = (patch: Partial<GroupP2PCallView> = {}): GroupP2PCallView => ({ occupants: [occupant(OTHERS[0], 1)], full: false, ...patch });
/** A private group of 8, its call on, and `missing` and `typing` as given. */
const group = (patch: Partial<GroupView> = {}, missing = (_key: string) => 0) => groupView({
  id: "mesh-1", name: "Friends", status: "active", epoch: 1, myKey: ME, p2pCall: call(),
  members: [ME, ...OTHERS].map((key, i): GroupMemberView => ({ key, role: "member", me: key === ME, ...(key !== ME && { nick: `Member ${i}` }), online: true, missing: missing(key) })),
  ...patch,
} as Partial<GroupView>);

function page() {
  return renderApp(<>
    <Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>
    <P2PGroupCallHost />
  </>, { route: "/group/mesh-1" });
}

/** In the call, and every draw of joining it over: what is counted from here is what came after. */
async function inCall() {
  fakeEngine.update({ groups: [group()] });
  page();
  fireEvent.click(await screen.findByTestId("p2p-group-call-join"));
  await screen.findByTestId("group-call");
  await waitFor(() => expect(counts.port).not.toBeNull());
  // Settled: the devices read, the call's own effects run.
  await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
  const at = { buttons: counts.buttons, windows: counts.windows, ports: counts.ports.size };
  return () => ({ buttons: counts.buttons - at.buttons, windows: counts.windows - at.windows, ports: counts.ports.size - at.ports });
}

beforeEach(() => {
  counts.buttons = 0;
  counts.windows = 0;
  counts.ports.clear();
  counts.port = null;
  fakeEngine.on("groupMessages", () => []).on("updateSettings", () => undefined)
    .on("sendGroupP2PCallPresence", () => true).on("sendGroupP2PCallSignal", () => true);
});

afterEach(() => endOtherCalls(Symbol("none")));

describe("a private group's call, drawn again only for what it shows", () => {
  it("is not drawn again, nor its port built again, when members type or their missing counts move", async () => {
    const since = await inCall();
    for (let i = 0; i < 20; i++) {
      const who = OTHERS[i % OTHERS.length];
      act(() => fakeEngine.update({ groups: [group(i % 2 === 0 ? { typing: [{ key: who }] } : {}, (key) => (key === who ? i + 1 : 0))] }));
    }
    // The group's page reads them: they arrived.
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(since()).toEqual({ buttons: 0, windows: 0, ports: 0 });
    expect(screen.getByTestId("group-call")).toBeInTheDocument();
  });

  it("is drawn again for a change in the call: the microphone turned off, and a member joining it", async () => {
    const since = await inCall();
    const mic = screen.getByTestId("group-call-mic");
    expect(mic).toHaveAttribute("title", "Mute");
    fireEvent.click(mic);
    await waitFor(() => expect(screen.getByTestId("group-call-mic")).toHaveAttribute("title", "Unmute"));
    expect(since().windows).toBeGreaterThan(0);

    // Another member joins: the port names them, and the window is drawn with them.
    const before = since();
    act(() => fakeEngine.update({ groups: [group({ p2pCall: call({ occupants: [occupant(OTHERS[0], 1), occupant(OTHERS[1], 1)] }) })] }));
    await waitFor(() => expect(counts.port!.peers.map((p) => p.key)).toEqual([OTHERS[0], OTHERS[1]]));
    expect(counts.port!.peers[1]).toMatchObject({ name: "Member 2" });
    const after = since();
    expect(after.buttons).toBeGreaterThan(before.buttons);
    expect(after.ports).toBe(before.ports + 1);
    expect(after.windows).toBeGreaterThan(before.windows);
  });

  it("draws the button again, not its window, for a setting the window does not show", async () => {
    const since = await inCall();
    // The profile's own STUN server: the port's next connections use it, the window shows nothing of it.
    act(() => fakeEngine.update({ settings: { iceServers: [{ urls: "stun:stun.example.org:3478" }] } }));
    await waitFor(() => expect(JSON.stringify(counts.port!.iceServers)).toContain("stun.example.org"));
    expect(since()).toMatchObject({ ports: 1, windows: 0 });
    expect(since().buttons).toBeGreaterThan(0);
  });
});
