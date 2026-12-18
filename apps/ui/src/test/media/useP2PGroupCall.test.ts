// covers: calls.group, calls.group.screen

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_RELAY } from "../../hooks/useGroupCall";
import {
  cameraBitrate,
  HEARTBEAT_MS,
  MAX_P2P_GROUP_CALL_PEERS,
  MAX_RESENDS,
  meshPeers,
  RESEND_MS,
  RESTART_AFTER_MS,
  REACH_AGAIN_MS,
  REACH_MS,
  useP2PGroupCall,
  type P2PGroupCallInboundSignal,
  type P2PGroupCallPeer,
  type P2PGroupCallPort,
  type P2PGroupCallPresence,
  type P2PGroupCallSignal,
} from "../../hooks/useP2PGroupCall";
import { FakeMediaDevices, FakeMediaStream, FakeTrack } from "../../../../../packages/react/test/fakes";

/** Who offers on a pair is core's rule (WISP 603): one test turns it around, and the mesh must follow. */
const offererRule = vi.hoisted(() => ({ turned: false }));
vi.mock("@ghostly/core", async (load) => {
  const real = await load<typeof import("@ghostly/core")>();
  return { ...real, isP2PCallOfferer: (mine: string, theirs: string) => (offererRule.turned ? real.isP2PCallOfferer(theirs, mine) : real.isP2PCallOfferer(mine, theirs)) };
});

/** Whether the lock screen covers the app: one test locks it over the call. */
const lock = vi.hoisted(() => ({ on: false }));
vi.mock("../../contexts/LockScreenContext", async (load) => ({
  ...(await load<typeof import("../../contexts/LockScreenContext")>()),
  useIsLocked: () => lock.on,
}));

/**
 * `useP2PGroupCall` over fake connections: the test DOM has no WebRTC. Each hook gets a port on one in-memory group
 * (`Group`): presences become the others' `peers`, signals reach the one they name. The fake connection keeps what
 * the hook reads: its transceivers in order, their senders' tracks and parameters, and its ICE state.
 */

class FakeSender {
  track: MediaStreamTrack | null = null;
  params: RTCRtpSendParameters = { encodings: [{}], transactionId: "t", codecs: [], headerExtensions: [], rtcp: {} };
  readonly replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
    this.track = track;
  });
  getParameters() { return structuredClone(this.params); }
  readonly setParameters = vi.fn(async (params: RTCRtpSendParameters) => {
    this.params = params;
  });
}

class FakeTransceiver {
  direction: RTCRtpTransceiverDirection;
  readonly sender = new FakeSender();
  readonly receiver: { track: MediaStreamTrack };
  constructor(readonly kind: "audio" | "video", direction: RTCRtpTransceiverDirection) {
    this.direction = direction;
    this.receiver = { track: new FakeTrack(kind) as unknown as MediaStreamTrack };
  }
}

let pcIds = 0;

class FakePC extends EventTarget {
  readonly id = ++pcIds;
  readonly transceivers: FakeTransceiver[] = [];
  readonly offers: RTCOfferOptions[] = [];
  readonly candidates: RTCIceCandidateInit[] = [];
  iceConnectionState: RTCIceConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: { candidate: { candidate: string } | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  readonly close = vi.fn();
  constructor(readonly config: RTCConfiguration, readonly owner: string) { super(); }
  addTransceiver(kind: "audio" | "video", init: RTCRtpTransceiverInit = {}) {
    const t = new FakeTransceiver(kind, init.direction ?? "sendrecv");
    this.transceivers.push(t);
    return t;
  }
  getTransceivers() { return [...this.transceivers]; }
  private sdp(type: string) { return `v=0 pc${this.id} ${type} ${this.transceivers.map((t) => `m=${t.kind}`).join(" ")}`; }
  async createOffer(options: RTCOfferOptions = {}) {
    this.offers.push(options);
    return { type: "offer" as const, sdp: this.sdp(options.iceRestart ? "restart" : "offer") };
  }
  async createAnswer() { return { type: "answer" as const, sdp: this.sdp("answer") }; }
  async setLocalDescription(d: RTCSessionDescriptionInit) {
    this.localDescription = d;
    this.signalingState = d.type === "offer" ? "have-local-offer" : "stable";
    this.iceGatheringState = "complete";
  }
  async setRemoteDescription(d: RTCSessionDescriptionInit) {
    // As in browsers: an answer only to an offer of this side's that is out.
    if (d.type === "answer" && this.signalingState !== "have-local-offer") throw new DOMException(`Called in wrong state: ${this.signalingState}`, "InvalidStateError");
    this.remoteDescription = d;
    this.signalingState = d.type === "offer" ? "have-remote-offer" : "stable";
    // As in browsers: each offered section gets a receive-only transceiver, in the offer's order.
    if (d.type === "offer" && !this.transceivers.length) {
      for (const [, kind] of d.sdp!.matchAll(/m=(audio|video)/g)) this.addTransceiver(kind as "audio" | "video", { direction: "recvonly" });
    }
  }
  async addIceCandidate(c: RTCIceCandidateInit) { this.candidates.push(c); }
  setIce(state: RTCIceConnectionState) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
  sending(slot: number) { return this.transceivers[slot].sender.track; }
}

const asPC = (pc: FakePC) => pc as unknown as RTCPeerConnection;
const last = <T>(list: readonly T[]): T | undefined => list[list.length - 1];

/** One group: whoever joined it, what each said last, and the signals between them. */
class Group {
  readonly pcs: FakePC[] = [];
  readonly presences: Array<P2PGroupCallPresence & { from: string }> = [];
  readonly signals: Array<P2PGroupCallSignal & { from: string }> = [];
  readonly said = new Map<string, P2PGroupCallPeer>();
  private readonly handlers = new Map<string, (msg: P2PGroupCallInboundSignal) => void>();
  private readonly listeners = new Set<() => void>();
  /** Signals held back from delivery while true. */
  hold = false;
  readonly held: Array<() => void> = [];
  /** Signals lost on the way (sent, never delivered) while this says so. */
  dropIf: ((s: P2PGroupCallSignal & { from: string }) => boolean) | null = null;
  readonly dropped: Array<P2PGroupCallSignal & { from: string }> = [];

  port(key: string, more: Partial<P2PGroupCallPort> = {}): P2PGroupCallPort {
    return {
      myKey: key,
      myName: key.toUpperCase(),
      peers: [...this.said.values()].filter((p) => p.key !== key),
      sendPresence: (state) => {
        this.presences.push({ ...state, from: key });
        if (state.action === "leave") this.said.delete(key);
        else this.said.set(key, { key, name: key.toUpperCase(), sessionId: state.sessionId, mic: state.mic, camera: state.camera, screen: state.screen, screenSound: state.screenSound });
        queueMicrotask(() => this.listeners.forEach((l) => l()));
      },
      sendSignal: ({ to, ...rest }) => {
        this.signals.push({ to, ...rest, from: key });
        if (this.dropIf?.({ to, ...rest, from: key })) {
          this.dropped.push({ to, ...rest, from: key });
          return;
        }
        const deliver = () => this.handlers.get(to)?.({ ...rest, from: key });
        if (this.hold) this.held.push(deliver);
        else queueMicrotask(deliver);
      },
      subscribeSignals: (handler) => {
        this.handlers.set(key, handler);
        return () => this.handlers.delete(key);
      },
      createPeerConnection: (config) => {
        const pc = new FakePC(config, key);
        this.pcs.push(pc);
        return asPC(pc);
      },
      ...more,
    };
  }

  /** A member in the call: their hook, re-rendered with the group's newest presences. */
  join(key: string, more: Partial<P2PGroupCallPort> = {}) {
    const view = renderHook(({ port }) => useP2PGroupCall(port), { initialProps: { port: this.port(key, more) as P2PGroupCallPort | null } });
    let mounted = true;
    const update = () => {
      if (mounted) act(() => view.rerender({ port: this.port(key, more) }));
    };
    this.listeners.add(update);
    const unmount = () => {
      if (!mounted) return;
      mounted = false;
      view.unmount();
    };
    mountedViews.push({ unmount });
    return { ...view, unmount, update, unlisten: () => this.listeners.delete(update) };
  }

  /** The connection `owner` holds to `other`: the one whose own offer or answer went to them. */
  pc(owner: string, other: string): FakePC {
    const sent = (pc: FakePC) => this.signals.some((s) => s.from === owner && s.to === other && s.sdp?.startsWith(`v=0 pc${pc.id} `));
    const found = last(this.pcs.filter((pc) => pc.owner === owner && sent(pc)));
    if (!found) throw new Error(`no connection from ${owner} to ${other}`);
    return found;
  }
}

let devices: FakeMediaDevices;

beforeEach(() => {
  devices = new FakeMediaDevices();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  vi.stubGlobal("MediaStream", FakeMediaStream);
});

const mountedViews: Array<{ unmount: () => void }> = [];

afterEach(() => {
  offererRule.turned = false;
  lock.on = false;
  Reflect.deleteProperty(document, "visibilityState");
  for (const view of mountedViews.splice(0)) view.unmount();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (navigator as { mediaDevices?: unknown }).mediaDevices;
});

/** Grants every microphone and camera request waiting now. */
const grantAll = async () => {
  await act(async () => {
    for (const req of devices.userMedia.splice(0)) req.grant();
  });
};

async function threeInCall() {
  const group = new Group();
  const a = group.join("aaa");
  const b = group.join("bbb");
  const c = group.join("ccc");
  await grantAll();
  await waitFor(() => {
    for (const who of [a, b, c]) expect(who.result.current.participants.map((p) => p.identity).sort()).toHaveLength(2);
    expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(3);
  });
  return { group, a, b, c };
}

describe("useP2PGroupCall", () => {
  it("connects three people in a full mesh, the smaller key offering on each pair", async () => {
    const { group, a, b, c } = await threeInCall();
    expect(group.pcs).toHaveLength(6);
    const offers = group.signals.filter((s) => s.signalType === "offer").map((s) => `${s.from}>${s.to}`).sort();
    expect(offers).toEqual(["aaa>bbb", "aaa>ccc", "bbb>ccc"]);
    const answers = group.signals.filter((s) => s.signalType === "answer").map((s) => `${s.from}>${s.to}`).sort();
    expect(answers).toEqual(["bbb>aaa", "ccc>aaa", "ccc>bbb"]);
    // Every offer carries the four transceivers in their fixed order: mic, camera, screen, screen sound.
    for (const pc of group.pcs) expect(pc.transceivers.map((t) => t.kind)).toEqual(["audio", "video", "video", "audio"]);
    // Each signal names the session it goes to.
    const sessionOf = (key: string) => group.presences.find((p) => p.from === key)!.sessionId;
    for (const s of group.signals) expect(s.toSessionId).toBe(sessionOf(s.to));
    // The last to join, the others there already, is connected once a connection of its own is up, not at the join.
    expect(c.result.current.status).toBe("connecting");
    act(() => group.pc("ccc", "aaa").setIce("connected"));
    expect(c.result.current.status).toBe("connected");
    // The first one joined alone: in the call at once, as a call node's room is.
    expect(a.result.current.status).toBe("connected");
    expect(c.result.current.participants.map((p) => p.name)).toEqual(["AAA", "BBB"]);
    // Everyone's microphone goes out on transceiver 0 of every connection, and the others hear it.
    await waitFor(() => {
      for (const pc of group.pcs) expect(pc.sending(0)).not.toBeNull();
      expect(b.result.current.participants.every((p) => p.mic && p.tracks.audio)).toBe(true);
    });
    expect(a.result.current.micTrack).toBe(group.pcs.find((pc) => pc.owner === "aaa")!.sending(0));
  });

  it("offers by core's rule of who offers on a pair, so the rule its tests pin is the one the call runs", async () => {
    offererRule.turned = true;
    const { group } = await threeInCall();
    const offers = group.signals.filter((s) => s.signalType === "offer").map((s) => `${s.from}>${s.to}`).sort();
    expect(offers).toEqual(["bbb>aaa", "ccc>aaa", "ccc>bbb"]);
  });

  it("takes an offer that comes before its sender's presence once the presence comes", async () => {
    const group = new Group();
    const b = group.join("bbb");
    b.unlisten();
    const a = group.join("aaa");
    await grantAll();
    await waitFor(() => expect(group.signals.some((s) => s.signalType === "offer")).toBe(true));
    // bbb has not read aaa's presence yet: no answer.
    expect(group.signals.some((s) => s.signalType === "answer")).toBe(false);
    b.update();
    await waitFor(() => expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(1));
    expect(a.result.current.participants.map((p) => p.identity)).toEqual(["bbb"]);
  });

  it("shares the camera and the screen with its sound at once, each on its own transceiver", async () => {
    const { group, a, b } = await threeInCall();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await act(async () => {
      const shared = a.result.current.toggleScreen();
      await waitFor(() => expect(devices.displayMedia).toHaveLength(1));
      devices.displayMedia[0].grant();
      await shared;
    });
    const toOthers = [group.pc("aaa", "bbb"), group.pc("aaa", "ccc")];
    const [cam] = devices.streams.flatMap((s) => s.getVideoTracks()).filter((t) => t.kind === "video");
    const screenStream = last(devices.streams)!;
    for (const pc of toOthers) {
      expect(pc.sending(1)).toBe(cam);
      expect(pc.sending(2)).toBe(screenStream.getVideoTracks()[0]);
      expect(pc.sending(3)).toBe(screenStream.getAudioTracks()[0]);
      expect(pc.transceivers[1].sender.replaceTrack).toHaveBeenCalledWith(cam);
    }
    expect(a.result.current.local).toMatchObject({ camera: true, screen: true, screenSound: true });
    // The others see both, and hear the screen.
    await waitFor(() => {
      const seen = b.result.current.participants.find((p) => p.identity === "aaa")!;
      expect(seen).toMatchObject({ camera: true, screen: true, screenSound: true });
      expect(seen.tracks.camera).toBeTruthy();
      expect(seen.tracks.screen).toBeTruthy();
      expect(seen.tracks.screenAudio).toBeTruthy();
    });
    // The screen goes down alone; the camera stays.
    await act(() => a.result.current.toggleScreen());
    for (const pc of toOthers) {
      expect(pc.sending(1)).toBe(cam);
      expect(pc.sending(2)).toBeNull();
      expect(pc.sending(3)).toBeNull();
    }
    expect(screenStream.getTracks().every((t) => t.readyState === "ended")).toBe(true);
    expect(last(group.presences)).toMatchObject({ from: "aaa", camera: true, screen: false });
  });

  it("asks for the screen with its sound, and takes the picture alone where the browser gives no sound", async () => {
    const group = new Group();
    const a = group.join("aaa");
    await grantAll();
    let shared!: Promise<void>;
    await act(async () => {
      shared = a.result.current.toggleScreen();
      await waitFor(() => expect(devices.displayMedia).toHaveLength(1));
    });
    expect(devices.displayMedia[0].constraints).toMatchObject({ video: expect.anything(), audio: expect.anything() });
    await act(async () => {
      devices.displayMedia[0].deny(new DOMException("no sound", "NotSupportedError"));
      await waitFor(() => expect(devices.displayMedia).toHaveLength(2));
      expect(devices.displayMedia[1].constraints.audio).toBeFalsy();
      devices.displayMedia[1].grant();
      await shared;
    });
    expect(a.result.current.local).toMatchObject({ screen: true, screenSound: false });
  });

  it("lowers the camera's bitrate as people come in", async () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(cameraBitrate)).toEqual([500_000, 300_000, 300_000, 180_000, 180_000, 120_000, 120_000]);
    const group = new Group();
    const a = group.join("aaa");
    group.join("bbb");
    await grantAll();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    const camera = () => group.pcs.find((pc) => pc.owner === "aaa")!.transceivers[1].sender;
    await waitFor(() => expect(camera().params.encodings[0].maxBitrate).toBe(500_000));
    group.join("ccc");
    await grantAll();
    await waitFor(() => {
      for (const pc of group.pcs.filter((p) => p.owner === "aaa")) expect(pc.transceivers[1].sender.params.encodings[0].maxBitrate).toBe(300_000);
    });
  });

  it("closes the connection to someone who leaves, and keeps the others", async () => {
    const { group, a, b, c } = await threeInCall();
    const toC = group.pc("aaa", "ccc");
    const toB = group.pc("aaa", "bbb");
    await act(() => c.result.current.leave());
    expect(group.signals.filter((s) => s.from === "ccc" && s.signalType === "bye").map((s) => s.to).sort()).toEqual(["aaa", "bbb"]);
    await waitFor(() => expect(a.result.current.participants.map((p) => p.identity)).toEqual(["bbb"]));
    expect(toC.close).toHaveBeenCalled();
    expect(group.pc("bbb", "ccc").close).toHaveBeenCalled();
    expect(toB.close).not.toHaveBeenCalled();
    expect(b.result.current.participants.map((p) => p.identity)).toEqual(["aaa"]);
    expect(c.result.current.status).toBe("left");
  });

  it("refuses to connect under Hide my IP without a TURN server, before any connection", async () => {
    const group = new Group();
    const a = group.join("aaa", { relayOnly: true, iceServers: [{ urls: "stun:stun.example.org" }] });
    expect(a.result.current.status).toBe("failed");
    expect(a.result.current.error).toMatchObject({ action: "join", message: NO_RELAY });
    expect(group.pcs).toHaveLength(0);
    expect(group.presences).toHaveLength(0);
    expect(devices.userMedia).toHaveLength(0);
  });

  it("connects through TURN alone under Hide my IP", async () => {
    const group = new Group();
    const turn = { relayOnly: true, iceServers: [{ urls: ["stun:stun.example.org", "turn:turn.example.org"], username: "u", credential: "c" }] };
    group.join("aaa", turn);
    group.join("bbb", turn);
    await grantAll();
    await waitFor(() => expect(group.pcs).toHaveLength(2));
    for (const pc of group.pcs) {
      expect(pc.config.iceTransportPolicy).toBe("relay");
      expect(pc.config.iceServers).toEqual([{ urls: ["turn:turn.example.org"], username: "u", credential: "c" }]);
    }
  });

  it("joins again through TURN alone when Hide my IP is turned on during the call", async () => {
    const group = new Group();
    const a = group.join("aaa");
    group.join("bbb");
    await grantAll();
    await waitFor(() => expect(group.pcs).toHaveLength(2));
    const direct = group.pc("aaa", "bbb");
    expect(direct.config.iceTransportPolicy).toBeUndefined();
    const turn = { relayOnly: true, iceServers: [{ urls: "turn:turn.example.org", username: "u", credential: "c" }] };
    a.unlisten();
    act(() => a.rerender({ port: group.port("aaa", turn) }));
    expect(direct.close).toHaveBeenCalled();
    await grantAll();
    await waitFor(() => expect(group.pc("aaa", "bbb").config.iceTransportPolicy).toBe("relay"));
    expect(group.presences.filter((p) => p.from === "aaa").map((p) => p.action)).toContain("leave");
  });

  it("stops every capture and closes every connection at leave", async () => {
    const { group, a } = await threeInCall();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await act(async () => {
      const shared = a.result.current.toggleScreen();
      await waitFor(() => expect(devices.displayMedia).toHaveLength(1));
      devices.displayMedia[0].grant();
      await shared;
    });
    const mine = group.pcs.filter((pc) => pc.owner === "aaa");
    // The microphone, the camera, the screen and its sound.
    const own = new Set([a.result.current.micTrack, ...mine.flatMap((pc) => pc.transceivers.map((x) => x.sender.track))].filter(Boolean));
    expect(own.size).toBe(4);
    await act(() => a.result.current.leave());
    expect(a.result.current.status).toBe("left");
    for (const t of own) expect(t!.readyState).toBe("ended");
    for (const pc of mine) expect(pc.close).toHaveBeenCalled();
    expect(last(group.presences)).toMatchObject({ from: "aaa", action: "leave" });
  });

  it("opens one camera for two clicks while its prompt is up, and none is left on after leave", async () => {
    const group = new Group();
    const a = group.join("aaa");
    await grantAll();
    await act(async () => {
      void a.result.current.toggleCamera();
      void a.result.current.toggleCamera();
    });
    expect(devices.userMedia).toHaveLength(1);
    await grantAll();
    expect(a.result.current.local.camera).toBe(true);
    await act(() => a.result.current.leave());
    expect(devices.liveTracks()).toEqual([]);
  });

  it("shares the join's microphone prompt with a click on the mic, and none is left on after leave", async () => {
    const group = new Group();
    const a = group.join("aaa");
    await act(async () => { void a.result.current.toggleMic(); });
    expect(devices.userMedia).toHaveLength(1);
    await grantAll();
    await waitFor(() => expect(a.result.current.local.mic).toBe(true));
    await act(() => a.result.current.leave());
    expect(devices.liveTracks()).toEqual([]);
  });

  it("opens one microphone for two clicks after the join's capture failed", async () => {
    const group = new Group();
    const a = group.join("aaa");
    await act(async () => { devices.userMedia.splice(0)[0].deny(new DOMException("denied", "NotAllowedError")); });
    await waitFor(() => expect(a.result.current.error).toMatchObject({ action: "mic" }));
    await act(async () => {
      void a.result.current.toggleMic();
      void a.result.current.toggleMic();
    });
    expect(devices.userMedia).toHaveLength(1);
    await grantAll();
    await waitFor(() => expect(a.result.current.local.mic).toBe(true));
    await act(() => a.result.current.leave());
    expect(devices.liveTracks()).toEqual([]);
  });

  it("turns the camera off when the only camera is unplugged and none opens in its place, as a 1:1 call does", async () => {
    const { group, a } = await threeInCall();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await waitFor(() => expect(a.result.current.local.camera).toBe(true));
    const [cam] = devices.liveTracks().filter((t) => t.kind === "video");
    cam.stop();
    let switched!: Promise<void>;
    await act(async () => {
      switched = a.result.current.switchCamera(null);
      switched.catch(() => {});
      await waitFor(() => expect(devices.userMedia).toHaveLength(1));
      devices.userMedia.splice(0)[0].deny(new DOMException("no camera", "NotFoundError"));
    });
    // Still told to the caller: the device checks say the camera is gone.
    await expect(switched).rejects.toMatchObject({ name: "NotFoundError" });
    expect(a.result.current.local.camera).toBe(false);
    expect(last(group.presences.filter((p) => p.from === "aaa"))).toMatchObject({ camera: false });
    for (const pc of [group.pc("aaa", "bbb"), group.pc("aaa", "ccc")]) expect(pc.sending(1)).toBeNull();
    // One press turns it on again.
    await act(() => { void a.result.current.toggleCamera(); });
    expect(devices.userMedia).toHaveLength(1);
    await grantAll();
    await waitFor(() => expect(a.result.current.local.camera).toBe(true));
  });

  it("keeps the camera on with the one it had when another camera will not open", async () => {
    const { group, a } = await threeInCall();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await waitFor(() => expect(a.result.current.local.camera).toBe(true));
    const [cam] = devices.liveTracks().filter((t) => t.kind === "video");
    const told = group.presences.filter((p) => p.from === "aaa").length;
    let switched!: Promise<void>;
    await act(async () => {
      switched = a.result.current.switchCamera("other");
      switched.catch(() => {});
      await waitFor(() => expect(devices.userMedia).toHaveLength(1));
      devices.userMedia.splice(0)[0].deny(new DOMException("denied", "NotAllowedError"));
    });
    await expect(switched).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(a.result.current.local.camera).toBe(true);
    expect(cam.readyState).toBe("live");
    for (const pc of [group.pc("aaa", "bbb"), group.pc("aaa", "ccc")]) expect(pc.sending(1)).toBe(cam);
    expect(group.presences.filter((p) => p.from === "aaa")).toHaveLength(told);
  });

  it("turns an unplugged camera off once for two switches that fail, and leaves off one turned off meanwhile", async () => {
    const { group, a } = await threeInCall();
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await waitFor(() => expect(a.result.current.local.camera).toBe(true));
    devices.liveTracks().filter((t) => t.kind === "video")[0].stop();
    let told = group.presences.filter((p) => p.from === "aaa").length;
    const switches: Promise<void>[] = [];
    await act(async () => {
      switches.push(a.result.current.switchCamera(null), a.result.current.switchCamera(null));
      for (const s of switches) s.catch(() => {});
      await waitFor(() => expect(devices.userMedia).toHaveLength(2));
      for (const req of devices.userMedia.splice(0)) req.deny(new DOMException("no camera", "NotFoundError"));
    });
    for (const s of switches) await expect(s).rejects.toMatchObject({ name: "NotFoundError" });
    expect(a.result.current.local.camera).toBe(false);
    expect(group.presences.filter((p) => p.from === "aaa").slice(told)).toEqual([expect.objectContaining({ camera: false })]);

    // On again, unplugged, and turned off with its button while the switch waits.
    await act(() => { void a.result.current.toggleCamera(); });
    await grantAll();
    await waitFor(() => expect(a.result.current.local.camera).toBe(true));
    devices.liveTracks().filter((t) => t.kind === "video")[0].stop();
    told = group.presences.filter((p) => p.from === "aaa").length;
    let switched!: Promise<void>;
    await act(async () => {
      switched = a.result.current.switchCamera(null);
      switched.catch(() => {});
      await waitFor(() => expect(devices.userMedia).toHaveLength(1));
      await a.result.current.toggleCamera();
      devices.userMedia.splice(0)[0].deny(new DOMException("no camera", "NotFoundError"));
    });
    await expect(switched).rejects.toMatchObject({ name: "NotFoundError" });
    expect(a.result.current.local.camera).toBe(false);
    expect(group.presences.filter((p) => p.from === "aaa").slice(told)).toEqual([expect.objectContaining({ camera: false })]);
  });

  it("stops its captures when unmounted", async () => {
    const group = new Group();
    const a = group.join("aaa");
    await grantAll();
    const [mic] = devices.liveTracks();
    a.unmount();
    expect(mic.readyState).toBe("ended");
    expect(last(group.presences)).toMatchObject({ from: "aaa", action: "leave" });
  });

  it("leaves when its page is reloaded or closed, which runs no unmount", async () => {
    const group = new Group();
    const a = group.join("aaa");
    const b = group.join("bbb");
    await grantAll();
    await waitFor(() => expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(1));
    const mics = devices.liveTracks();
    // One window holds both hooks here: both pages go.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(group.presences.filter((p) => p.action === "leave").map((p) => p.from).sort()).toEqual(["aaa", "bbb"]);
    expect(group.signals.filter((s) => s.signalType === "bye").map((s) => `${s.from}>${s.to}`).sort()).toEqual(["aaa>bbb", "bbb>aaa"]);
    for (const mic of mics) expect(mic.readyState).toBe("ended");
    for (const pc of group.pcs) expect(pc.close).toHaveBeenCalled();
    expect(a.result.current.status).toBe("left");
    expect(b.result.current.status).toBe("left");
  });

  it("restarts ICE from the offerer after 3 s disconnected, and at once when failed", async () => {
    const { group } = await threeInCall();
    vi.useFakeTimers();
    const offerer = group.pc("aaa", "bbb");
    act(() => offerer.setIce("disconnected"));
    await act(async () => { await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS - 100); });
    expect(offerer.offers.filter((o) => o.iceRestart)).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(offerer.offers.filter((o) => o.iceRestart)).toHaveLength(1);
    expect(group.signals.filter((s) => s.signalType === "restart" && s.from === "aaa" && s.sdp)).toHaveLength(1);
    // The other side answers the restart offer.
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(4);

    // The answering side does not offer: it asks the offerer, which restarts.
    const answerer = group.pc("ccc", "aaa");
    act(() => answerer.setIce("failed"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(answerer.offers).toHaveLength(0);
    expect(group.signals.some((s) => s.signalType === "restart" && s.from === "ccc" && !s.sdp)).toBe(true);
    expect(group.pc("aaa", "ccc").offers.filter((o) => o.iceRestart)).toHaveLength(1);
  });

  it("connects again when the answerer lost the offerer for a while and the offerer kept its connection", async () => {
    const group = new Group();
    const a = group.join("aaa");
    const b = group.join("bbb");
    await grantAll();
    await waitFor(() => expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(1));
    const before = group.pc("bbb", "aaa");
    const offerer = group.pc("aaa", "bbb");
    // bbb heard nothing from aaa for 30 s (its heartbeats were lost one way): aaa leaves bbb's call, not bbb aaa's.
    act(() => b.rerender({ port: { ...group.port("bbb"), peers: [] } }));
    expect(before.close).toHaveBeenCalled();
    expect(b.result.current.participants).toEqual([]);
    // aaa's next heartbeat gets through: the same session is back in bbb's call, and they connect again.
    b.update();
    await waitFor(() => expect(group.signals.filter((s) => s.from === "bbb" && s.signalType === "answer")).toHaveLength(2));
    const after = group.pc("bbb", "aaa");
    expect(after).not.toBe(before);
    expect(offerer.offers.filter((o) => o.iceRestart)).toHaveLength(1);
    expect(offerer.remoteDescription?.sdp).toBe(after.localDescription?.sdp);
    await waitFor(() => expect(b.result.current.participants).toMatchObject([{ identity: "aaa", tracks: { audio: after.transceivers[0].receiver.track } }]));
    expect(a.result.current.participants.map((p) => p.identity)).toEqual(["bbb"]);
  });

  it("answers the offerer's ICE restart with a new connection when it has none to it", async () => {
    const group = new Group();
    group.join("aaa");
    const b = group.join("bbb");
    await grantAll();
    await waitFor(() => expect(group.signals.filter((s) => s.signalType === "answer")).toHaveLength(1));
    const offerer = group.pc("aaa", "bbb");
    group.hold = true;
    act(() => b.rerender({ port: { ...group.port("bbb"), peers: [] } }));
    b.update();
    // aaa mutes and unmutes while the ask is unanswered: bbb asks once, not at each new presence.
    const muted = group.port("bbb").peers.map((p) => ({ ...p, mic: !p.mic }));
    act(() => b.rerender({ port: { ...group.port("bbb"), peers: muted } }));
    b.update();
    expect(group.signals.filter((s) => s.signalType === "restart" && s.from === "bbb" && !s.sdp)).toHaveLength(1);
    // bbb's ask is lost; aaa's ICE fails on its own and its restart offer reaches bbb, which has no connection to it.
    group.held.splice(0);
    group.hold = false;
    act(() => offerer.setIce("failed"));
    await waitFor(() => expect(group.signals.filter((s) => s.from === "bbb" && s.signalType === "answer")).toHaveLength(2));
    expect(offerer.remoteDescription?.sdp).toBe(group.pc("bbb", "aaa").localDescription?.sdp);
  });

  it("makes one restart offer when both sides of a connection go down together, and takes its answer", async () => {
    const { group } = await threeInCall();
    vi.useFakeTimers();
    const offerer = group.pc("aaa", "bbb");
    const answerer = group.pc("bbb", "aaa");
    // A phone's network switch: both ends see it, and the offerer's restart offer and the answerer's ask cross.
    group.hold = true;
    act(() => {
      offerer.setIce("disconnected");
      answerer.setIce("disconnected");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS + 10); });
    expect(group.signals.filter((s) => s.signalType === "restart" && s.from === "bbb" && !s.sdp)).toHaveLength(1);
    group.hold = false;
    await act(async () => {
      for (const deliver of group.held.splice(0)) deliver();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(offerer.offers.filter((o) => o.iceRestart)).toHaveLength(1);
    // Both ends on the same restart: the offerer holds the answer the answerer gave last.
    const answers = group.signals.filter((s) => s.signalType === "answer" && s.from === "bbb" && s.to === "aaa");
    expect(offerer.signalingState).toBe("stable");
    expect(offerer.remoteDescription?.sdp).toBe(last(answers)?.sdp);
    expect(answerer.remoteDescription?.sdp).toBe(offerer.localDescription?.sdp);
  });

  it("says it is still there every 10 s, and what it sends as soon as it changes", async () => {
    const group = new Group();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const a = group.join("aaa");
    await grantAll();
    const beats = () => group.presences.filter((p) => p.action === "heartbeat").length;
    const before = beats();
    await act(async () => { await vi.advanceTimersByTimeAsync(HEARTBEAT_MS); });
    expect(beats()).toBe(before + 1);
    await act(() => a.result.current.toggleMic());
    expect(last(group.presences)).toMatchObject({ action: "heartbeat", mic: false });
    // Muted, the capture is kept for the device checks.
    expect(a.result.current.micTrack?.enabled).toBe(false);
    expect(a.result.current.local.mic).toBe(false);
  });

  it("ignores signals for another session of this device, and adds the candidates it is sent", async () => {
    const { group, b } = await threeInCall();
    const fromA = group.pc("bbb", "aaa");
    const sessionA = group.presences.find((p) => p.from === "aaa")!.sessionId;
    const port = group.port("aaa");
    await act(async () => {
      port.sendSignal({ to: "bbb", fromSessionId: sessionA, toSessionId: "an-old-session", signalType: "candidates", candidates: ["candidate:9 1 udp 1 198.51.100.1 1 typ relay"] });
      port.sendSignal({ to: "bbb", fromSessionId: sessionA, signalType: "candidates", candidates: ["candidate:1 1 udp 1 198.51.100.2 2 typ relay"] });
      await Promise.resolve();
    });
    await waitFor(() => expect(fromA.candidates).toEqual([{ candidate: "candidate:1 1 udp 1 198.51.100.2 2 typ relay", sdpMLineIndex: 0 }]));
    expect(b.result.current.participants).toHaveLength(2);
  });

  /** Every audio context the call opens (one per voice it measures), each giving its own `level`. */
  function audioContexts() {
    const contexts: Array<{ close: ReturnType<typeof vi.fn>; level: number; reads: number }> = [];
    class FakeAudioContext {
      state = "running";
      level = 0;
      reads = 0;
      readonly close = vi.fn(async () => {});
      constructor() { contexts.push(this); }
      createAnalyser() {
        return { fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => { this.reads++; samples.fill(this.level); } };
      }
      createMediaStreamSource() { return { connect: () => {} }; }
      async resume() {}
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    return contexts;
  }

  it("marks who speaks from an analyser on each voice, and closes the analysers at leave", async () => {
    const contexts = audioContexts();
    const group = new Group();
    const a = group.join("aaa");
    const b = group.join("bbb");
    await grantAll();
    // A meter on aaa's own voice, and one on what aaa hears of bbb: four in all.
    await waitFor(() => expect(contexts).toHaveLength(4));
    expect(a.result.current.activeSpeaker).toBeNull();
    for (const c of contexts) c.level = 0.5;
    await waitFor(() => {
      expect(a.result.current.participants[0].speaking).toBe(true);
      expect(a.result.current.local.speaking).toBe(true);
      expect(b.result.current.activeSpeaker).not.toBeNull();
    });
    await act(() => a.result.current.leave());
    expect(contexts.filter((c) => c.close.mock.calls.length)).toHaveLength(2);
  });

  /** Waits past a few of the meters' reads: nothing measured meanwhile opens or reads a context. */
  const pastReads = () => act(() => new Promise((done) => setTimeout(done, 700)));

  it.each([
    ["the page is hidden", (hidden: boolean) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
      document.dispatchEvent(new Event("visibilitychange"));
    }],
    ["the app is locked over the call", (locked: boolean) => {
      lock.on = locked;
    }],
  ] as const)("measures nobody's voice while %s, and again once the call is in sight", async (_, hide) => {
    // Nobody sees the speaking marks then: each voice kept its own audio context read 5 times a second, and every
    // change of who speaks drew the call's window again, for the whole call.
    const contexts = audioContexts();
    const group = new Group();
    const a = group.join("aaa");
    const b = group.join("bbb");
    await grantAll();
    await waitFor(() => expect(contexts).toHaveLength(4));
    for (const c of contexts) c.level = 0.5;
    await waitFor(() => expect(a.result.current.activeSpeaker).not.toBeNull());
    act(() => hide(true));
    a.update();
    b.update();
    // Every meter closed, and nobody is marked as speaking any more.
    await waitFor(() => expect(contexts.every((c) => c.close.mock.calls.length === 1)).toBe(true));
    expect(a.result.current.activeSpeaker).toBeNull();
    expect(a.result.current.local.speaking).toBe(false);
    expect(a.result.current.participants[0].speaking).toBe(false);
    const reads = contexts.map((c) => c.reads);
    await pastReads();
    expect(contexts).toHaveLength(4);
    expect(contexts.map((c) => c.reads)).toEqual(reads);
    act(() => hide(false));
    a.update();
    b.update();
    // In sight again: each voice is measured anew.
    await waitFor(() => expect(contexts).toHaveLength(8));
    for (const c of contexts) c.level = 0.5;
    await waitFor(() => expect(a.result.current.participants[0].speaking).toBe(true));
  });

  it("drops the speaking mark once a voice falls silent, even after the device's clock is set back", async () => {
    // The mark was held while the wall clock's now minus the last loud read stayed under the hold: set back an hour,
    // whoever spoke last stayed marked, and the active speaker, for that hour.
    const contexts = audioContexts();
    const group = new Group();
    const a = group.join("aaa");
    group.join("bbb");
    await grantAll();
    await waitFor(() => expect(contexts).toHaveLength(4));
    for (const c of contexts) c.level = 0.5;
    await waitFor(() => expect(a.result.current.participants[0].speaking).toBe(true));
    const wall = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => wall() - 3_600_000);
    for (const c of contexts) c.level = 0;
    await pastReads();
    expect(a.result.current.participants[0].speaking).toBe(false);
    expect(a.result.current.local.speaking).toBe(false);
    expect(a.result.current.activeSpeaker).toBeNull();
  });

  it("connects to the first seven others by key at most", () => {
    const peers = Array.from({ length: 10 }, (_, i) => ({ key: `k${9 - i}`, name: "", sessionId: "s", mic: true, camera: false, screen: false }));
    expect(meshPeers({ myKey: "k5", peers }).map((p) => p.key)).toEqual(["k0", "k1", "k2", "k3", "k4", "k6", "k7"]);
    expect(MAX_P2P_GROUP_CALL_PEERS).toBe(8);
  });

  it("batches trickled ICE candidates within 25 ms, slices past 32, and flushes on end-of-candidates", async () => {
    const { group } = await threeInCall();
    vi.useFakeTimers();
    const offerer = group.pc("aaa", "bbb");
    offerer.iceGatheringState = "gathering";
    const sent = () => group.signals.filter((s) => s.from === "aaa" && s.to === "bbb" && s.signalType === "candidates");
    act(() => {
      offerer.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host" } });
      offerer.onicecandidate?.({ candidate: { candidate: "candidate:2 1 udp 1 192.0.2.2 5001 typ host" } });
    });
    expect(sent()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(25); });
    expect(sent()).toHaveLength(1);
    expect(sent()[0].candidates).toEqual([
      "candidate:1 1 udp 1 192.0.2.1 5000 typ host",
      "candidate:2 1 udp 1 192.0.2.2 5001 typ host",
    ]);

    // 35 candidates in one burst split into a full frame of 32 at once, then the remaining 3 on end-of-candidates.
    act(() => {
      for (let i = 0; i < 35; i++) offerer.onicecandidate?.({ candidate: { candidate: `candidate:b${i} 1 udp 1 192.0.2.3 ${6000 + i} typ host` } });
    });
    expect(sent()).toHaveLength(2);
    expect(sent()[1].candidates).toHaveLength(32);
    act(() => { offerer.onicecandidate?.({ candidate: null }); });
    expect(sent()).toHaveLength(3);
    expect(sent()[2].candidates).toHaveLength(3);
  });

  it("buffers early candidates arriving before presence or remoteDescription and drains them once set", async () => {
    const group = new Group();
    const b = group.join("bbb");
    b.unlisten();
    await grantAll();
    let handlerB!: (msg: P2PGroupCallInboundSignal) => void;
    // Deliver candidates before presence AND before offer on the answerer.
    const a = group.join("aaa", {
      createPeerConnection: (config) => {
        const pc = new FakePC(config, "aaa");
        pc.iceGatheringState = "gathering";
        group.pcs.push(pc);
        return asPC(pc);
      },
    });
    await grantAll();
    await waitFor(() => expect(group.signals.some((s) => s.from === "aaa" && s.signalType === "offer")).toBe(true));
    const offerMsg = group.signals.find((s) => s.from === "aaa" && s.signalType === "offer")!;
    // Send trickled candidates from aaa while bbb still has not seen aaa's presence.
    const aPort = group.port("aaa");
    await act(async () => {
      aPort.sendSignal({ to: "bbb", fromSessionId: offerMsg.fromSessionId, signalType: "candidates", candidates: ["candidate:early1 1 udp 1 192.0.2.10 5000 typ host"] });
      await Promise.resolve();
    });
    expect(group.pcs.filter((pc) => pc.owner === "bbb")).toHaveLength(0);

    // Also test candidates arriving before offer for a second offerer ("aa0").
    const customGroup = new Group();
    const origSub = customGroup.port("bbb").subscribeSignals;
    const makePort = (peers: P2PGroupCallPeer[]): P2PGroupCallPort => ({
      ...customGroup.port("bbb"),
      peers,
      subscribeSignals: (h) => {
        handlerB = h;
        return origSub(h);
      },
    });
    const cView = renderHook(({ port }: { port: P2PGroupCallPort }) => useP2PGroupCall(port), {
      initialProps: { port: makePort([]) },
    });
    mountedViews.push({ unmount: () => cView.unmount() });
    await grantAll();
    act(() => {
      handlerB({ from: "aa0", fromSessionId: "sess-aa0", signalType: "candidates", candidates: ["candidate:before-offer 1 udp 1 192.0.2.11 5001 typ host"] });
      handlerB({ from: "aa0", fromSessionId: "sess-aa0", signalType: "offer", sdp: "v=0 pc99 offer m=audio m=video m=video m=audio" });
    });
    act(() => {
      cView.rerender({
        port: makePort([{ key: "aa0", name: "AA0", sessionId: "sess-aa0", mic: true, camera: false, screen: false }]),
      });
    });
    await waitFor(() => {
      const bPc = customGroup.pcs.find((pc) => pc.owner === "bbb");
      expect(bPc?.candidates).toEqual([{ candidate: "candidate:before-offer 1 udp 1 192.0.2.11 5001 typ host", sdpMLineIndex: 0 }]);
    });

    // Now let bbb in the first group see aaa's presence: both the buffered offer and the early candidate apply.
    b.update();
    await waitFor(() => {
      const bPc = group.pc("bbb", "aaa");
      expect(bPc.candidates).toEqual([{ candidate: "candidate:early1 1 udp 1 192.0.2.10 5000 typ host", sdpMLineIndex: 0 }]);
    });
    // Still in the call, its connection to bbb not up yet.
    expect(a.result.current.status).toBe("connecting");
  });

  it("prefers Opus, VP8 and baseline H.264 with RTX when codec capabilities are available", async () => {
    const audioCodecs = [
      { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
      { mimeType: "audio/CN", clockRate: 8000 },
    ];
    const videoCodecs = [
      { mimeType: "video/AV1", clockRate: 90000 },
      { mimeType: "video/VP8", clockRate: 90000 },
      { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "profile-level-id=64001f" },
      { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "profile-level-id=42e01f" },
      { mimeType: "video/rtx", clockRate: 90000 },
    ];
    vi.stubGlobal("RTCRtpReceiver", {
      getCapabilities: (kind: string) => ({ codecs: kind === "audio" ? audioCodecs : videoCodecs }),
    });
    const chosen: Array<{ kind: string; codecs: unknown[] }> = [];
    const group = new Group();
    group.join("bbb");
    group.join("aaa", {
      createPeerConnection: (config) => {
        const pc = new FakePC(config, "aaa");
        const orig = pc.addTransceiver.bind(pc);
        pc.addTransceiver = (kind, init) => {
          const t = orig(kind, init) as FakeTransceiver & { setCodecPreferences?: (c: unknown[]) => void };
          t.setCodecPreferences = (c) => { chosen.push({ kind, codecs: c }); };
          return t;
        };
        group.pcs.push(pc);
        return asPC(pc);
      },
    });
    await grantAll();
    await waitFor(() => expect(chosen).toHaveLength(4));
    expect(chosen[0]).toEqual({ kind: "audio", codecs: [audioCodecs[0]] });
    expect(chosen[1]).toEqual({ kind: "video", codecs: [videoCodecs[1], videoCodecs[3], videoCodecs[4]] });
    expect(chosen[2]).toEqual({ kind: "video", codecs: [videoCodecs[1], videoCodecs[3], videoCodecs[4]] });
    expect(chosen[3]).toEqual({ kind: "audio", codecs: [audioCodecs[0]] });
  });

  describe("an offer or answer that does not get through", () => {
    const sigs = (group: Group, from: string, to: string, type: P2PGroupCallSignal["signalType"]) =>
      group.signals.filter((s) => s.from === from && s.to === to && s.signalType === type);
    const tick = async (ms = 10) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await tick(5);
      expect(check()).toBe(true);
    };
    const restartOffers = (group: Group) => group.signals.filter((s) => s.from === "aaa" && s.to === "bbb" && s.signalType === "restart" && s.sdp);

    async function pair(group: Group) {
      vi.useFakeTimers();
      const a = group.join("aaa");
      const b = group.join("bbb");
      await grantAll();
      return { a, b };
    }

    it("sends the offer again until its answer comes, and the answerer the same answer again, when the answer was lost", async () => {
      const answers = vi.spyOn(FakePC.prototype, "createAnswer");
      const group = new Group();
      let lost = 0;
      group.dropIf = (s) => s.signalType === "answer" && lost++ === 0;
      await pair(group);
      await until(() => group.dropped.length === 1);
      const offerer = group.pcs.find((pc) => pc.owner === "aaa")!;
      expect(offerer.signalingState).toBe("have-local-offer");
      await tick(RESEND_MS - 100);
      expect(sigs(group, "aaa", "bbb", "offer")).toHaveLength(1);
      await tick(200);
      await until(() => offerer.signalingState === "stable");
      const offers = sigs(group, "aaa", "bbb", "offer");
      expect(offers).toHaveLength(2);
      expect(offers[1].sdp).toBe(offers[0].sdp);
      // The same connection and the same answer: nothing made again on the answering side.
      expect(group.pcs.filter((pc) => pc.owner === "bbb")).toHaveLength(1);
      expect(answers).toHaveBeenCalledTimes(1);
      const sent = sigs(group, "bbb", "aaa", "answer");
      expect(sent).toHaveLength(2);
      expect(sent[1].sdp).toBe(sent[0].sdp);
      expect(offerer.remoteDescription?.sdp).toBe(sent[0].sdp);
      // Answered: it goes no more.
      await tick(2 * 60_000);
      expect(sigs(group, "aaa", "bbb", "offer")).toHaveLength(2);
      answers.mockRestore();
    });

    it("sends the offer again when the offer was lost", async () => {
      const group = new Group();
      let lost = 0;
      group.dropIf = (s) => s.signalType === "offer" && lost++ === 0;
      const { a, b } = await pair(group);
      await until(() => group.dropped.length === 1);
      expect(group.pcs.filter((pc) => pc.owner === "bbb")).toHaveLength(0);
      await tick(RESEND_MS + 10);
      const offerer = group.pcs.find((pc) => pc.owner === "aaa")!;
      await until(() => offerer.signalingState === "stable");
      expect(sigs(group, "aaa", "bbb", "offer")).toHaveLength(2);
      expect(group.pcs.filter((pc) => pc.owner === "bbb")).toHaveLength(1);
      expect(sigs(group, "bbb", "aaa", "answer")).toHaveLength(1);
      expect(a.result.current.participants.map((p) => p.identity)).toEqual(["bbb"]);
      expect(b.result.current.participants.map((p) => p.identity)).toEqual(["aaa"]);
    });

    it("sends a lost restart offer again, and at once when the other side asks for a restart meanwhile", async () => {
      const group = new Group();
      await pair(group);
      await until(() => sigs(group, "bbb", "aaa", "answer").length === 1);
      const offerer = group.pc("aaa", "bbb");
      const answerer = group.pc("bbb", "aaa");
      await until(() => offerer.signalingState === "stable");
      group.dropIf = (s) => s.signalType === "restart" && !!s.sdp;
      act(() => offerer.setIce("failed"));
      await tick();
      expect(restartOffers(group)).toHaveLength(1);
      // Still failed, no new state comes: the timer sends it again (lost again here).
      await tick(RESEND_MS);
      expect(restartOffers(group)).toHaveLength(2);
      expect(offerer.signalingState).toBe("have-local-offer");
      // The answering side asks for a restart: the restart offer that is out goes at once, no second one is made.
      group.dropIf = null;
      act(() => answerer.setIce("failed"));
      await tick();
      expect(group.signals.filter((s) => s.from === "bbb" && s.signalType === "restart" && !s.sdp)).toHaveLength(1);
      expect(restartOffers(group)).toHaveLength(3);
      expect(new Set(restartOffers(group).map((s) => s.sdp)).size).toBe(1);
      expect(offerer.offers.filter((o) => o.iceRestart)).toHaveLength(1);
      await until(() => offerer.signalingState === "stable");
      expect(answerer.remoteDescription?.sdp).toBe(offerer.localDescription?.sdp);
      await tick(2 * 60_000);
      expect(restartOffers(group)).toHaveLength(3);
    });

    it("sends again an answer the group said did not go, and answers the same offer with the same answer", async () => {
      vi.useFakeTimers();
      const answers = vi.spyOn(FakePC.prototype, "createAnswer");
      const group = new Group();
      const base = group.port("bbb");
      let handler!: (msg: P2PGroupCallInboundSignal) => void;
      const tries: Array<boolean | undefined> = [false];
      const sent: P2PGroupCallSignal[] = [];
      const port: P2PGroupCallPort = {
        ...base,
        peers: [{ key: "aa0", name: "AA0", sessionId: "sess-aa0", mic: true, camera: false, screen: false }],
        // The engine's answer: false while the edge to that member is not up.
        sendSignal: (msg) => {
          sent.push(msg);
          return Promise.resolve(msg.signalType === "answer" ? tries.shift() ?? true : true);
        },
        subscribeSignals: (h) => {
          handler = h;
          return () => {};
        },
      };
      const view = renderHook(() => useP2PGroupCall(port));
      mountedViews.push({ unmount: () => view.unmount() });
      await grantAll();
      const sdp = "v=0 pc99 offer m=audio m=video m=video m=audio\r\na=ice-ufrag:first1\r\n";
      const offer = (text: string) => act(() => handler({ from: "aa0", fromSessionId: "sess-aa0", signalType: "offer", sdp: text }));
      const answered = () => sent.filter((s) => s.signalType === "answer");
      offer(sdp);
      await until(() => answered().length === 1);
      await tick(RESEND_MS - 100);
      expect(answered()).toHaveLength(1);
      await tick(200);
      expect(answered()).toHaveLength(2);
      expect(answered()[1].sdp).toBe(answered()[0].sdp);
      // The same offer again, with a candidate found since: the same answer, and the candidate taken.
      offer(`${sdp}a=candidate:1 1 udp 1 192.0.2.7 5000 typ host\r\n`);
      await until(() => answered().length === 3);
      const pc = group.pcs.find((p) => p.owner === "bbb")!;
      expect(pc.candidates).toEqual([{ candidate: "candidate:1 1 udp 1 192.0.2.7 5000 typ host", sdpMLineIndex: 0 }]);
      expect(answers).toHaveBeenCalledTimes(1);
      // A restart offer has new credentials: answered anew.
      act(() => handler({ from: "aa0", fromSessionId: "sess-aa0", signalType: "restart", sdp: "v=0 pc99 restart m=audio m=video m=video m=audio\r\na=ice-ufrag:second2\r\n" }));
      await until(() => answered().length === 4);
      expect(answers).toHaveBeenCalledTimes(2);
      await tick(2 * 60_000);
      expect(answered()).toHaveLength(4);
      answers.mockRestore();
    });

    it(`stops sending an offer again after ${MAX_RESENDS} times, and as soon as the other side leaves`, async () => {
      const group = new Group();
      group.dropIf = (s) => s.signalType === "offer";
      await pair(group);
      await until(() => group.dropped.length === 1);
      await tick(10 * 60_000);
      expect(sigs(group, "aaa", "bbb", "offer")).toHaveLength(1 + MAX_RESENDS);

      const again = new Group();
      again.dropIf = (s) => s.signalType === "offer";
      const second = await pair(again);
      await until(() => again.dropped.length === 1);
      await tick(RESEND_MS + 10);
      expect(sigs(again, "aaa", "bbb", "offer")).toHaveLength(2);
      await act(() => second.b.result.current.leave());
      await tick();
      await tick(10 * 60_000);
      expect(sigs(again, "aaa", "bbb", "offer")).toHaveLength(2);
    });
  });

  /**
   * In a community a call's signals go to every member, and each member takes 10 frames a second from each other one
   * (WISP 603 § Rate). A member saying join after join with a new session each time had every other member make a new
   * connection to each, an offer and its candidates (or an answer to each new offer), with no pause: their own rate
   * was spent on it, and their real signals refused.
   */
  describe("a member who joins again and again with a new session", () => {
    const CHURN_MS = 30_000;
    const WINDOW_MS = 10_000;
    // 2 connections at most every 10 s, the first window's included.
    const BOUND = 2 * (CHURN_MS / WINDOW_MS + 1);
    const tick = async (ms = 10) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const churner = (key: string, n: number): P2PGroupCallPeer => ({ key, name: key.toUpperCase(), sessionId: `${key}-session-${n}`, mic: true, camera: false, screen: false });

    it("costs this side at most 2 offers to them every 10 s, and the others' connections go on", async () => {
      vi.useFakeTimers();
      const group = new Group();
      let n = 0;
      // aaa offers to both: bbb says a new session every 100 ms, ccc is in the call as anyone is.
      const portOf = () => {
        const base = group.port("aaa");
        return { ...base, peers: [...base.peers, churner("bbb", n)] };
      };
      const view = renderHook(({ port }) => useP2PGroupCall(port), { initialProps: { port: portOf() } });
      mountedViews.push({ unmount: () => view.unmount() });
      group.join("ccc");
      await grantAll();
      for (let t = 0; t < CHURN_MS; t += 100) {
        n++;
        act(() => view.rerender({ port: portOf() }));
        await tick(100);
      }
      const toB = group.signals.filter((s) => s.from === "aaa" && s.to === "bbb");
      expect(toB.filter((s) => s.signalType === "offer").length).toBeLessThanOrEqual(BOUND);
      // ccc was offered once, and answered: nothing of bbb's churn reached that connection.
      expect(group.signals.filter((s) => s.from === "aaa" && s.to === "ccc" && s.signalType === "offer")).toHaveLength(1);
      expect(group.pc("aaa", "ccc").signalingState).toBe("stable");
      expect(group.pc("aaa", "ccc").close).not.toHaveBeenCalled();
      // bbb's churn over, its last session is offered within the window.
      await tick(WINDOW_MS);
      expect(last(group.signals.filter((s) => s.from === "aaa" && s.to === "bbb" && s.signalType === "offer"))?.toSessionId).toBe(`bbb-session-${n}`);
    });

    it("connects a rejoin at once after the clock is set back", async () => {
      vi.useFakeTimers();
      const group = new Group();
      let n = 1;
      const portOf = () => ({ ...group.port("aaa"), peers: [churner("bbb", n)] });
      const view = renderHook(({ port }) => useP2PGroupCall(port), { initialProps: { port: portOf() } });
      mountedViews.push({ unmount: () => view.unmount() });
      await grantAll();
      await tick();
      // bbb rejoins once 20 minutes later: the second connection, at once.
      await tick(20 * 60_000);
      n = 2;
      act(() => view.rerender({ port: portOf() }));
      await tick();
      expect(last(group.signals.filter((s) => s.to === "bbb" && s.signalType === "offer"))?.toSessionId).toBe("bbb-session-2");
      // The clock goes back an hour (NTP after it ran ahead), and bbb rejoins again.
      vi.setSystemTime(Date.now() - 3_600_000);
      n = 3;
      act(() => view.rerender({ port: portOf() }));
      await tick();
      expect(last(group.signals.filter((s) => s.to === "bbb" && s.signalType === "offer"))?.toSessionId).toBe("bbb-session-3");
    });

    it("answers at most 2 of their new offers every 10 s, and their last one once they stop", async () => {
      vi.useFakeTimers();
      const group = new Group();
      let n = 0;
      let handler!: (msg: P2PGroupCallInboundSignal) => void;
      const portOf = (): P2PGroupCallPort => ({
        ...group.port("bbb"),
        // aa0 sorts first: it offers, bbb answers.
        peers: [churner("aa0", n)],
        subscribeSignals: (h) => {
          handler = h;
          return () => {};
        },
      });
      const view = renderHook(({ port }) => useP2PGroupCall(port), { initialProps: { port: portOf() } });
      mountedViews.push({ unmount: () => view.unmount() });
      await grantAll();
      const sdp = (i: number) => `v=0 pc${1000 + i} offer m=audio m=video m=video m=audio\r\na=ice-ufrag:churn${i}\r\n`;
      for (let t = 0; t < CHURN_MS; t += 100) {
        n++;
        act(() => view.rerender({ port: portOf() }));
        act(() => handler({ from: "aa0", fromSessionId: `aa0-session-${n}`, signalType: "offer", sdp: sdp(n) }));
        await tick(100);
      }
      const answers = () => group.signals.filter((s) => s.from === "bbb" && s.to === "aa0" && s.signalType === "answer");
      expect(answers().length).toBeLessThanOrEqual(BOUND);
      await tick(WINDOW_MS);
      expect(last(answers())?.toSessionId).toBe(`aa0-session-${n}`);
    });
  });

  describe("a microphone or camera switch that something else overtakes", () => {
    const device = (kind: MediaDeviceKind, deviceId: string) => ({ kind, deviceId, label: deviceId, groupId: "", toJSON: () => ({}) }) as MediaDeviceInfo;
    const videos = () => devices.liveTracks().filter((t) => t.kind === "video");
    const mics = () => devices.liveTracks().filter((t) => t.kind === "audio");

    beforeEach(() => {
      devices.devices = [device("videoinput", "cam2"), device("audioinput", "m1"), device("audioinput", "m2")];
    });

    it("keeps the camera off when it is turned off while another camera opens", async () => {
      const group = new Group();
      const a = group.join("aaa");
      await grantAll();
      await act(() => { void a.result.current.toggleCamera(); });
      await grantAll();
      let switched!: Promise<void>;
      await act(async () => { switched = a.result.current.switchCamera("cam2"); });
      await act(() => a.result.current.toggleCamera());
      await grantAll();
      await act(() => switched);
      expect(a.result.current.local.camera).toBe(false);
      expect(videos()).toEqual([]);
    });

    it("keeps the camera turned off and on again, and stops the one the switch opened", async () => {
      const group = new Group();
      const a = group.join("aaa");
      await grantAll();
      await act(() => { void a.result.current.toggleCamera(); });
      await grantAll();
      let switched!: Promise<void>;
      await act(async () => { switched = a.result.current.switchCamera("cam2"); });
      const [toCam2] = devices.userMedia.splice(0);
      await act(() => a.result.current.toggleCamera());
      await act(async () => { void a.result.current.toggleCamera(); });
      await grantAll();
      await act(async () => {
        toCam2.grant();
        await switched;
      });
      expect(a.result.current.local.camera).toBe(true);
      expect(videos()).toHaveLength(1);
      expect(videos()[0].deviceId).toBe("default");
      await act(() => a.result.current.leave());
      expect(devices.liveTracks()).toEqual([]);
    });

    it("keeps the camera picked last on when the unplugged one's earlier switch fails", async () => {
      const group = new Group();
      const a = group.join("aaa");
      await grantAll();
      await act(() => { void a.result.current.toggleCamera(); });
      await grantAll();
      videos()[0].stop();
      let first!: Promise<void>;
      let second!: Promise<void>;
      await act(async () => {
        first = a.result.current.switchCamera(null);
        first.catch(() => {});
        second = a.result.current.switchCamera("cam2");
      });
      const [toDefault, toCam2] = devices.userMedia.splice(0);
      await act(async () => {
        toDefault.deny(new DOMException("no camera", "NotFoundError"));
        await expect(first).rejects.toMatchObject({ name: "NotFoundError" });
      });
      await act(async () => {
        toCam2.grant();
        await second;
      });
      expect(a.result.current.local.camera).toBe(true);
      expect(videos().map((t) => t.deviceId)).toEqual(["cam2"]);
    });

    it("uses the microphone picked last of two quick picks, whichever opens first, and leaves none open", async () => {
      for (const order of [[0, 1], [1, 0]]) {
        const group = new Group();
        const a = group.join("aaa");
        await grantAll();
        let first!: Promise<void>;
        let second!: Promise<void>;
        await act(async () => {
          first = a.result.current.switchMicrophone("m1");
          second = a.result.current.switchMicrophone("m2");
        });
        const asked = devices.userMedia.splice(0);
        await act(async () => {
          for (const i of order) asked[i].grant();
          await Promise.all([first, second]);
        });
        expect(mics().map((t) => t.deviceId)).toEqual(["m2"]);
        expect(a.result.current.micTrack).toBe(mics()[0]);
        await act(() => a.result.current.leave());
        expect(devices.liveTracks()).toEqual([]);
      }
    });
  });
});

/**
 * Who this device reaches: each other member's `reaching`, from its own connection to them, and the call's status
 * from those ("connected" once anyone is reached, "failed" when nobody could be), not from the join alone.
 */
describe("who is reached", () => {
  const tick = async (ms = 10) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await tick(5);
    expect(check()).toBe(true);
  };
  type View = ReturnType<Group["join"]>;
  const reaching = (view: View, key: string) => view.result.current.participants.find((p) => p.identity === key)?.reaching;
  const ice = (pc: FakePC, state: RTCIceConnectionState) => act(() => pc.setIce(state));

  /**
   * `keys` in one call, the first joining last (the others there already, so it is not alone at its join), with fake
   * timers from the join (each member's `REACH_MS` starts there), every offer answered.
   */
  async function inCall(...keys: string[]) {
    vi.useFakeTimers();
    const group = new Group();
    const views = [...keys].reverse().map((key) => group.join(key)).reverse();
    await grantAll();
    await until(() => group.signals.filter((s) => s.signalType === "answer").length === (keys.length * (keys.length - 1)) / 2);
    return { group, views };
  }

  it("stays connecting, with each face saying so, while every connection is still checking; connected once one is up", async () => {
    const { group, views: [a] } = await inCall("aaa", "bbb", "ccc");
    ice(group.pc("aaa", "bbb"), "checking");
    ice(group.pc("aaa", "ccc"), "checking");
    expect(a.result.current.status).toBe("connecting");
    expect(reaching(a, "bbb")).toBe("connecting");
    expect(reaching(a, "ccc")).toBe("connecting");
    await tick(REACH_MS - 1_000);
    expect(a.result.current.status).toBe("connecting");
    ice(group.pc("aaa", "bbb"), "connected");
    expect(a.result.current.status).toBe("connected");
    expect(reaching(a, "bbb")).toBe("connected");
    expect(reaching(a, "ccc")).toBe("connecting");
  });

  it("says who can't be reached while another is, the call still connected, and that one again once an ICE restart gets through", async () => {
    const { group, views: [a] } = await inCall("aaa", "bbb", "ccc");
    ice(group.pc("aaa", "bbb"), "connected");
    const toC = group.pc("aaa", "ccc");
    ice(toC, "checking");
    ice(toC, "failed");
    await tick();
    // Restarted at once, still not through.
    expect(toC.offers.filter((o) => o.iceRestart)).toHaveLength(1);
    expect(reaching(a, "ccc")).toBe("connecting");
    await tick(REACH_MS);
    expect(reaching(a, "ccc")).toBe("failed");
    expect(reaching(a, "bbb")).toBe("connected");
    expect(a.result.current.status).toBe("connected");
    ice(toC, "connected");
    expect(reaching(a, "ccc")).toBe("connected");
  });

  it("fails when nobody in the call can be reached", async () => {
    const { group, views: [a] } = await inCall("aaa", "bbb", "ccc");
    ice(group.pc("aaa", "bbb"), "checking");
    ice(group.pc("aaa", "ccc"), "failed");
    await tick(REACH_MS - 100);
    expect(a.result.current.status).toBe("connecting");
    await tick(200);
    expect(reaching(a, "bbb")).toBe("failed");
    expect(reaching(a, "ccc")).toBe("failed");
    expect(a.result.current.status).toBe("failed");
  });

  it("is connected alone, as a call node's room is, and stays in its call when the first who comes can't be reached; the one who came fails", async () => {
    vi.useFakeTimers();
    const group = new Group();
    const a = group.join("aaa");
    await grantAll();
    expect(a.result.current.status).toBe("connected");
    expect(a.result.current.participants).toEqual([]);
    const b = group.join("bbb");
    await grantAll();
    await until(() => reaching(a, "bbb") === "connecting");
    expect(a.result.current.status).toBe("connected");
    expect(b.result.current.status).toBe("connecting");
    await tick(REACH_MS);
    // Their face says so; the one waiting keeps the call they had.
    expect(reaching(a, "bbb")).toBe("failed");
    expect(a.result.current.status).toBe("connected");
    // The one who came reached nobody in the call: theirs could not connect.
    expect(reaching(b, "aaa")).toBe("failed");
    expect(b.result.current.status).toBe("failed");
  });

  it("says a reached member lost only after they stay lost, and keeps the call connected", async () => {
    const { group, views: [a] } = await inCall("aaa", "bbb");
    const toB = group.pc("aaa", "bbb");
    ice(toB, "connected");
    expect(a.result.current.status).toBe("connected");
    // Disconnected often comes back by itself: nothing said, nothing drawn.
    const before = a.result.current;
    ice(toB, "disconnected");
    expect(a.result.current).toBe(before);
    expect(reaching(a, "bbb")).toBe("connected");
    // Failed: a restart is on its way, the face says it is connecting again, and can't reach them once that runs out.
    ice(toB, "failed");
    expect(reaching(a, "bbb")).toBe("connecting");
    await tick(REACH_AGAIN_MS);
    expect(reaching(a, "bbb")).toBe("failed");
    expect(a.result.current.status).toBe("connected");
    ice(toB, "connected");
    expect(reaching(a, "bbb")).toBe("connected");
  });

  it("draws nothing again for an ICE change that moves no face", async () => {
    const { group, views: [a] } = await inCall("aaa", "bbb");
    const before = a.result.current;
    ice(group.pc("aaa", "bbb"), "checking");
    expect(a.result.current).toBe(before);
  });
});
