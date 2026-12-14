import { afterEach, expect, it, vi } from "vitest";
import { GhostLink, LIVENESS_MISSED_PINGS, LIVENESS_PING_MS, PONG_WAIT_MS, WAKE_ANSWER_GRACE_MS } from "../src/ghostlink";
import { LinkSession, RELAY_POLL_INTERVALS, AWAITING_PEER_MS } from "../src/link";
import { createLink } from "../src/invite";
import { createIdentity, identityFromSeedB64 } from "../src/identity";
import type { NativeEndpoint } from "../src/pairedTransports";
// covers: core.liveness, chat.paired.reconnect

afterEach(() => { vi.useRealTimers(); });

/** `paired`: the contact's key is known (a chat paired before), as for every chat a wake resumes. */
function pairedLink(paired = false) {
  return new GhostLink({ params: { ...createLink().mine, profile: "paired-chat/1" },
    pairing: { credentials: { seedB64: createIdentity().seedB64, ...(paired && { peerKey: createIdentity().pubKeyZ32 }) }, pinPeer: vi.fn() },
    transport: { publish: vi.fn(async () => {}), resolve: async () => null, describe: () => ({ protocol: "test", relays: [] }) },
    createPeerConnection: () => { throw new Error("no dial in this test"); }, localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined });
}
type Internals = { channel: unknown; startLiveness(c: unknown, answers?: boolean): void; peerAnswersPings: boolean; unansweredPings: number; disconnect(): void; heardFromPeer(): void };

it("a paired session that stops answering its pings is closed, so it can be dialled again", () => {
  vi.useFakeTimers();
  const link = pairedLink(), inner = link as unknown as Internals;
  const channel = { send: vi.fn(), close: vi.fn() };
  const disconnect = vi.spyOn(inner, "disconnect").mockImplementation(() => { inner.channel = null; });
  inner.channel = channel;
  inner.startLiveness(channel);
  inner.peerAnswersPings = true; // this peer answered before
  vi.advanceTimersByTime(LIVENESS_PING_MS * LIVENESS_MISSED_PINGS);
  expect(channel.send).toHaveBeenCalledWith(JSON.stringify({ t: "paired-ping" }));
  expect(disconnect).not.toHaveBeenCalled();
  vi.advanceTimersByTime(LIVENESS_PING_MS);
  expect(disconnect).toHaveBeenCalledOnce();
});

it("anything back from the peer keeps it alive, and a peer that never answers pings (an older app) is never cut off", () => {
  vi.useFakeTimers();
  const link = pairedLink(), inner = link as unknown as Internals;
  const channel = { send: vi.fn(), close: vi.fn() };
  const disconnect = vi.spyOn(inner, "disconnect").mockImplementation(() => {});
  inner.channel = channel;
  inner.startLiveness(channel);
  inner.peerAnswersPings = true;
  for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(LIVENESS_PING_MS); inner.unansweredPings = 0; }
  expect(disconnect).not.toHaveBeenCalled();

  const old = pairedLink() as unknown as Internals;
  const oldChannel = { send: vi.fn(), close: vi.fn() };
  const oldDisconnect = vi.spyOn(old, "disconnect").mockImplementation(() => {});
  old.channel = oldChannel;
  old.startLiveness(oldChannel);
  vi.advanceTimersByTime(LIVENESS_PING_MS * 20);
  expect(oldDisconnect).not.toHaveBeenCalled();
});

it("a ping with nothing back reads the relays at once, for a restarted contact's offer; not for a peer that never answers pings", () => {
  vi.useFakeTimers();
  const link = pairedLink(), inner = link as unknown as Internals;
  const poll = vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
  const channel = { send: vi.fn(), close: vi.fn() };
  inner.channel = channel;
  inner.startLiveness(channel, true);
  // The ping at the open is answered: nothing to look for.
  vi.advanceTimersByTime(PONG_WAIT_MS / 2);
  inner.heardFromPeer();
  vi.advanceTimersByTime(LIVENESS_PING_MS - PONG_WAIT_MS / 2 + PONG_WAIT_MS - 1);
  expect(poll).not.toHaveBeenCalled();
  // The next one is not (the contact crashed): the relays are read once, and the session is kept.
  vi.advanceTimersByTime(1);
  expect(poll).toHaveBeenCalledOnce();
  expect(inner.channel).toBe(channel);

  const old = pairedLink(), oldInner = old as unknown as Internals;
  const oldPoll = vi.spyOn(old.session, "pollNow").mockImplementation(() => {});
  const oldChannel = { send: vi.fn(), close: vi.fn() };
  oldInner.channel = oldChannel;
  oldInner.startLiveness(oldChannel);
  vi.advanceTimersByTime(LIVENESS_PING_MS * 5);
  expect(oldPoll).not.toHaveBeenCalled();
});

/** Every frame the session carried since `from`, by its kind. */
const sent = (channel: { send: ReturnType<typeof vi.fn> }, from = 0) => channel.send.mock.calls.slice(from).map(([frame]) => JSON.parse(String(frame)).t as string);

it("a text on the session is followed by a ping: nothing back within the wait reads the relays at once, not at the next liveness ping", async () => {
  vi.useFakeTimers();
  const link = pairedLink(true), inner = link as unknown as Internals & { paired: unknown };
  const poll = vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
  const channel = { send: vi.fn(), close: vi.fn() };
  // Live over WebRTC, the ping at the open answered: the contact's app then went with the session left half-open here.
  inner.channel = channel; inner.paired = { state: { status: "ready", transport: "webrtc/1" }, stop() {} };
  inner.startLiveness(channel, true);
  inner.heardFromPeer();
  vi.advanceTimersByTime(1_000);
  const before = channel.send.mock.calls.length;
  expect(await link.sendMessage("are you back?")).toBeNull();
  expect(sent(channel, before)).toEqual(["paired-message", "paired-ping"]);
  // A second text while the first one's ping waits: no second ping, one wait.
  expect(await link.sendMessage("hello?")).toBeNull();
  expect(sent(channel, before)).toEqual(["paired-message", "paired-ping", "paired-message"]);
  vi.advanceTimersByTime(PONG_WAIT_MS - 1);
  expect(poll).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(poll, "the contact's packet, read 4 s after the text: a restarted app's new one is there").toHaveBeenCalledOnce();
  expect(inner.channel, "kept: only what the contact's new packet starts, or the missed pings, let it go").toBe(channel);
  expect(inner.unansweredPings, "the ping after a text is no missed liveness ping").toBe(0);

  // Answered (the receipt, or the pong): nothing is read.
  inner.heardFromPeer();
  poll.mockClear();
  expect(await link.sendMessage("there you are")).toBeNull();
  vi.advanceTimersByTime(50);
  inner.heardFromPeer();
  vi.advanceTimersByTime(PONG_WAIT_MS * 2);
  expect(poll).not.toHaveBeenCalled();

  // A contact that never answers pings (an older app) gets none after a text, and nothing is read for it.
  const old = pairedLink(true), oldInner = old as unknown as Internals & { paired: unknown };
  const oldPoll = vi.spyOn(old.session, "pollNow").mockImplementation(() => {});
  const oldChannel = { send: vi.fn(), close: vi.fn() };
  oldInner.channel = oldChannel; oldInner.paired = { state: { status: "ready", transport: "webrtc/1" }, stop() {} };
  oldInner.startLiveness(oldChannel);
  expect(await old.sendMessage("hi")).toBeNull();
  expect(sent(oldChannel)).toEqual(["paired-message"]);
  vi.advanceTimersByTime(PONG_WAIT_MS * 2);
  expect(oldPoll).not.toHaveBeenCalled();
});

it("waking a chat looks now and starts the wait between attempts over", () => {
  const link = pairedLink(), inner = link as unknown as { autoConnectFailures: number; lastAutoConnectAt: number };
  const poll = vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
  inner.autoConnectFailures = 4; inner.lastAutoConnectAt = Date.now();
  link.wake();
  expect(poll).toHaveBeenCalled();
  expect(inner.autoConnectFailures).toBe(0);
  expect(inner.lastAutoConnectAt).toBe(0);
});

it("a wake with the session up pings it, and a session that does not answer is let go and resumed as after a restart", () => {
  vi.useFakeTimers();
  const link = pairedLink(true), inner = link as unknown as Internals & { paired: unknown; resuming?: string };
  vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
  const channel = { send: vi.fn(), close: vi.fn() };
  // Live over WebRTC, the contact answering pings, when the phone put the app to sleep.
  inner.channel = channel; inner.paired = { state: { status: "ready" }, stop() {} };
  inner.startLiveness(channel, true);
  inner.heardFromPeer();
  vi.advanceTimersByTime(1_000);
  channel.send.mockClear();
  link.wake();
  expect(channel.send, "a ping now, not at the next of every 15 s").toHaveBeenCalledWith(JSON.stringify({ t: "paired-ping" }));
  vi.advanceTimersByTime(PONG_WAIT_MS - 1);
  expect(inner.channel).toBe(channel);
  vi.advanceTimersByTime(1);
  expect(inner.channel, "dropped once the ping had no answer").toBeNull();
  expect(inner.resuming, "dials as a resume: whatever its key, knocking on the contact's other transports").toBe("webrtc/1");

  // A session that answers is kept.
  const kept = pairedLink(true), keptInner = kept as unknown as Internals & { paired: unknown; resuming?: string };
  vi.spyOn(kept.session, "pollNow").mockImplementation(() => {});
  const live = { send: vi.fn(), close: vi.fn() };
  keptInner.channel = live; keptInner.paired = { state: { status: "ready" }, stop() {} };
  keptInner.startLiveness(live, true);
  keptInner.heardFromPeer();
  kept.wake();
  vi.advanceTimersByTime(100);
  keptInner.heardFromPeer();
  vi.advanceTimersByTime(PONG_WAIT_MS * 2);
  expect(keptInner.channel).toBe(live);
  expect(keptInner.resuming).toBeUndefined();
});

it("an answer made while the app was away, still connecting after the wake, is let go so the resume dials", () => {
  vi.useFakeTimers();
  type Answering = { lastLiveOn?: string; answeringEpoch: number; connectionEpoch: number; channel: unknown; resuming?: string };
  /** A chat live over WebRTC before the absence, connecting on an answer to the contact's offer it took while away. */
  const answeringWhileAway = () => {
    const link = pairedLink(true), inner = link as unknown as Answering;
    vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
    vi.spyOn(link.session, "refreshAdvertisement").mockImplementation(async () => {});
    inner.lastLiveOn = "webrtc/1";
    inner.answeringEpoch = inner.connectionEpoch;
    link.dataLink.state = "connecting";
    const reset = vi.spyOn(link.dataLink as unknown as { reset(): void }, "reset").mockImplementation(() => {});
    return { link, inner, reset };
  };

  // Back in front (Android, 2026-10-29): the answer from the background sat connecting until ICE gave up, 15 s.
  const stale = answeringWhileAway();
  stale.link.wake();
  expect(stale.inner.resuming).toBe("webrtc/1");
  vi.advanceTimersByTime(WAKE_ANSWER_GRACE_MS - 1);
  expect(stale.reset, "given a moment to connect").not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(stale.reset, "let go for the resume's dial").toHaveBeenCalledOnce();

  // One that connects meanwhile is the session.
  const opened = answeringWhileAway();
  opened.link.wake();
  vi.advanceTimersByTime(1_000);
  opened.inner.channel = { send: vi.fn(), close: vi.fn() };
  vi.advanceTimersByTime(WAKE_ANSWER_GRACE_MS);
  expect(opened.reset).not.toHaveBeenCalled();
});

it("a chat whose contact was never seen keeps the active pace in the background for a while", () => {
  vi.useFakeTimers();
  const session = new LinkSession({ params: createLink().mine, pollIntervals: RELAY_POLL_INTERVALS,
    transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "test", relays: [] }) } });
  const next = () => (session as unknown as { nextInterval(): number }).nextInterval();
  session.setActive(false);
  expect(next()).toBe(RELAY_POLL_INTERVALS.active);
  (session as unknown as { presence: { lastPacketAt: number } }).presence.lastPacketAt = Date.now();
  expect(next(), "a contact seen before: background pace").toBe(RELAY_POLL_INTERVALS.background);
  (session as unknown as { presence: { lastPacketAt: number } }).presence.lastPacketAt = 0;
  vi.advanceTimersByTime(AWAITING_PEER_MS + 1);
  expect(next()).toBe(RELAY_POLL_INTERVALS.background);
});

it("a network wake clears discovery and signal publish errors from while away, and ignores in-flight pre-wake Load failed rejections", async () => {
  vi.useFakeTimers();
  let backgrounded = true;
  let rejectInFlightRead: ((error: Error) => void) | null = null;
  const resolve = vi.fn(() => {
    if (backgrounded) return Promise.reject(new TypeError("Load failed"));
    return Promise.resolve(null);
  });
  const publish = vi.fn(async () => {
    if (backgrounded) throw new TypeError("Load failed");
  });
  const onDiscoveryError = vi.fn();
  const onPairingState = vi.fn();
  const link = new GhostLink({
    params: { ...createLink().mine, profile: "paired-chat/1" },
    autoConnect: true,
    pairing: { credentials: { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 }, pinPeer: vi.fn() },
    transport: { publish, resolve, describe: () => ({ protocol: "test", relays: [] }) },
    createPeerConnection: () => { throw new Error("no dial yet"); },
    localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    events: { onDiscoveryError, onPairingState },
  });
  link.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(onDiscoveryError).toHaveBeenLastCalledWith(expect.stringContaining("Load failed"));

  // Simulate a WebRTC signal publish failing while backgrounded too.
  (link as unknown as { signalPublishFailed: boolean }).signalPublishFailed = true;
  (link as unknown as { sayPairingState(s: unknown): void }).sayPairingState({
    status: "error",
    error: "Could not publish connection details: TypeError: Load failed. Retrying.",
  });
  expect(onPairingState).toHaveBeenLastCalledWith(expect.objectContaining({ status: "error" }));

  // Start an in-flight read before wake that will reject with Load failed after the user returns.
  resolve.mockImplementationOnce(() => new Promise((_, reject) => { rejectInFlightRead = reject; }));
  link.session.pollNow();
  vi.advanceTimersByTime(50);

  // Foreground return: wake({ network: true }) clears both errors immediately, and the late background failure is ignored.
  backgrounded = false;
  link.wake({ network: true });
  expect(onDiscoveryError).toHaveBeenLastCalledWith(null);
  expect(onPairingState).toHaveBeenLastCalledWith({ status: "connecting" });

  rejectInFlightRead!(new TypeError("Load failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(onDiscoveryError).toHaveBeenLastCalledWith(null);

  // Security rejections stay untouched across network wakes.
  (link as unknown as { securityRejected: boolean }).securityRejected = true;
  (link as unknown as { sayPairingState(s: unknown): void }).sayPairingState({ status: "error", error: "Session frame too large" });
  onPairingState.mockClear();
  link.wake({ network: true, reconnect: true });
  expect(onPairingState).not.toHaveBeenCalled();

  await link.stop(false);
});

it("the higher key still resumes on wake after a background close, and an open pinned chat dials on wake({ reconnect: true })", async () => {
  vi.useFakeTimers();
  let pair = createLink();
  while (identityFromSeedB64(pair.mine.seedB64).pubKeyZ32 < pair.mine.peerPubKeyZ32) pair = createLink();

  const onPairingState = vi.fn();
  const link = new GhostLink({
    params: { ...pair.mine, profile: "paired-chat/1" },
    autoConnect: true,
    pairing: { credentials: { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 }, pinPeer: vi.fn() },
    transport: { publish: vi.fn(async () => {}), resolve: async () => null, describe: () => ({ protocol: "test", relays: [] }) },
    createPeerConnection: () => { throw new Error("stubbed"); },
    localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    events: { onPairingState },
  });
  vi.spyOn(link.session, "pollNow").mockImplementation(() => {});
  vi.spyOn(link.session, "refreshAdvertisement").mockResolvedValue();
  vi.spyOn(link.session, "peerPresence", "get").mockReturnValue({ online: true, lastPacketAt: 1, services: [] });

  // First dial while away fails (e.g. session closed while hidden in another app), then wake({ network: true }) still resumes.
  const dial = vi.spyOn(link.dataLink, "connect").mockRejectedValueOnce(new Error("Load failed")).mockResolvedValue();
  const inner = link as unknown as { channel: unknown; paired: unknown };
  inner.channel = { send: vi.fn(), close: vi.fn() };
  inner.paired = { state: { status: "ready" }, stop() {} };
  (link.dataLink as unknown as { options: { onClose(): void } }).options.onClose();
  await vi.advanceTimersByTimeAsync(0);
  expect(dial, "background close tried once").toHaveBeenCalledTimes(1);

  link.wake({ network: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(dial, "foreground wake still resumes for the higher key").toHaveBeenCalledTimes(2);

  // Even with lastLiveOn already spent and cached presence false, wake({ reconnect: true }) dials the open chat without setting error on failure.
  vi.spyOn(link.session, "peerPresence", "get").mockReturnValue({ online: false, lastPacketAt: 0, services: null });
  dial.mockRejectedValueOnce(new Error("Could not connect to the peer"));
  onPairingState.mockClear();
  link.wake({ network: true, reconnect: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(dial).toHaveBeenCalledTimes(3);
  expect(onPairingState).toHaveBeenCalledWith({ status: "connecting" });
  expect(onPairingState).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));

  // A contact that explicitly said goodbye is not redialled while its goodbye packet still stands.
  vi.spyOn(link.session, "peerPresence", "get").mockReturnValue({ online: false, lastPacketAt: 7, services: null });
  (link as unknown as { departed: { packet: number; until: number } }).departed = { packet: 7, until: Date.now() + 60_000 };
  link.wake({ network: true, reconnect: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(dial).toHaveBeenCalledTimes(3);

  await link.stop(false);
});

it("a native dial started online goes on to its end across wake({ network: true }), and is not torn down", async () => {
  vi.useFakeTimers();
  let made = createLink();
  while (identityFromSeedB64(made.mine.seedB64).pubKeyZ32 > made.mine.peerPubKeyZ32) made = createLink();
  const link = new GhostLink({
    params: { ...made.mine, profile: "paired-chat/1" }, rtcAvailable: false, autoConnect: true, offline: () => false,
    pairing: { credentials: { seedB64: createIdentity().seedB64, peerKey: createIdentity().pubKeyZ32 }, pinPeer: async () => {} },
    native: { fallback: true, automatic: true },
    transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "none", relays: [] }) },
    createPeerConnection: () => { throw new Error("no WebRTC here"); },
    localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
  });
  Object.defineProperty(link.session, "peerPresence", { get: () => ({ online: true, lastPacketAt: Date.now(), services: null }) });
  link.learnPeerTransports(["iroh/1"], { "iroh/1": { id: "a" } });
  const calls: number[] = [];
  const slowIroh: NativeEndpoint = {
    transport: "iroh/1", descriptor: { id: "iroh/1" }, onConnection: null, onDescriptor: null,
    connect: () => { calls.push(Date.now()); return new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 20_000)); },
    close: async () => {},
  };
  link.registerEndpoint(slowIroh);
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toHaveLength(1);

  // Three seconds into the online dial, the user switches apps and comes back: the dial keeps going instead of restarting.
  await vi.advanceTimersByTimeAsync(3_000);
  link.wake({ network: true, reconnect: true });
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toHaveLength(1);

  await link.stop(false);
});
