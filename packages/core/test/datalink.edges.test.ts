import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ANSWER_DTLS_STALL_MS, ANSWER_REFUSED_REDIALS, DataLink, GATHER_ATTEMPTS, GATHER_STALL_MS, REANSWERS, STALLED_EVIDENCE_MS, type DataLinkOptions, type DataLinkState } from "../src/datalink";
import { DATA_CHANNEL_ID, DATA_CHANNEL_LABEL, RTC_SIGNAL_FUTURE_MS, RTC_SIGNAL_MAX_AGE_MS, offerIsFresh, parseRtcSignal, type RtcSignal, type SignalSight } from "../src/signal";
import { LIMITS, type FrameChannel } from "../src/frames";

// covers: transport.webrtc, core.frames, chat.paired.clock-skew

const NOW = 1_800_000_000_000;
const CONNECT_TIMEOUT_MS = 90_000;
const DISCONNECT_GRACE_MS = 12_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => void vi.useRealTimers());

let fingerprintSeed = 0;
/** A local SDP that `extractRtcParams` understands, with a fingerprint unique to each connection. */
function sdp(setup: string, candidates = true) {
  const fingerprint = (++fingerprintSeed).toString(16).padStart(2, "0").repeat(32).match(/.{2}/g)!.join(":").toUpperCase();
  return [
    "v=0",
    "a=ice-ufrag:ufrag" + fingerprintSeed,
    "a=ice-pwd:passwordpasswordpassword",
    `a=fingerprint:sha-256 ${fingerprint}`,
    `a=setup:${setup}`,
    ...(candidates ? ["a=candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host"] : []),
    "",
  ].join("\r\n");
}

class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  bufferedAmount = 0;
  binaryType = "blob";
  bufferedAmountLowThreshold = 0;
  constructor(readonly label: string, readonly init: RTCDataChannelInit) {
    super();
  }
  send() {}
  close() {
    this.readyState = "closed";
  }
  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }
}

class FakePeerConnection extends EventTarget {
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  iceGatheringState: RTCIceGatheringState = "complete";
  iceConnectionState: RTCIceConnectionState = "new";
  connectionState: RTCPeerConnectionState = "new";
  closed = false;
  channel!: FakeDataChannel;
  failRemote = false;
  failOffer = false;
  /** Gathers nothing, ever: Chromium's rare stall under load. */
  stalls = false;
  getConfiguration() {
    return { iceServers: [] };
  }
  createDataChannel(label: string, init: RTCDataChannelInit) {
    this.channel = new FakeDataChannel(label, init);
    return this.channel as unknown as RTCDataChannel;
  }
  async createOffer() {
    if (this.failOffer) throw new Error("no offer");
    return { type: "offer" as const, sdp: sdp("actpass", !this.stalls) };
  }
  async createAnswer() {
    return { type: "answer" as const, sdp: sdp("active", !this.stalls) };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = description;
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    if (this.failRemote) throw new Error("bad sdp");
    this.remoteDescription = description;
  }
  close() {
    this.closed = true;
  }
  setConnectionState(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
  setIceConnectionState(state: RTCIceConnectionState) {
    this.iceConnectionState = state;
    this.dispatchEvent(new Event("iceconnectionstatechange"));
  }
}

function link(me: string, peer: string, configure: (pc: FakePeerConnection) => void = () => {}, extra: Partial<DataLinkOptions> = {}) {
  const pcs: FakePeerConnection[] = [];
  const states: DataLinkState[] = [];
  const options = {
    myPubKeyZ32: me,
    peerPubKeyZ32: peer,
    createPeerConnection: () => {
      const pc = new FakePeerConnection();
      configure(pc);
      pcs.push(pc);
      return pc as unknown as RTCPeerConnection;
    },
    publishSignal: vi.fn<(signal: string | null) => void>(),
    setFastPoll: vi.fn<(fast: boolean) => void>(),
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onState: (state: DataLinkState) => void states.push(state),
  } satisfies DataLinkOptions;
  const dl = new DataLink({ ...options, ...extra });
  const lastSignal = () => {
    const published = options.publishSignal.mock.calls.map(([s]) => s).filter((s): s is string => s !== null);
    return published.at(-1)!;
  };
  return { dl, pcs, states, options, lastSignal, pc: () => pcs.at(-1)! };
}

/** How a signal was seen to come: the read before it began at `since`; the peer's packet that read found was dated `after`. */
const seen = (since: number, after: number | null = null): SignalSight => ({ since, after });
const offerFrom = (patch: Partial<RtcSignal> = {}): RtcSignal => ({
  t: "o", ts: NOW, u: "peerufrag", p: "peerpasswordpasswordxx", f: "ab".repeat(32), s: "actpass", c: ["h,10.0.0.2,40000"], ...patch,
});

describe("DataLink handshake", () => {
  it("offers, answers and opens on both sides, publishing and clearing the signals", async () => {
    const a = link("aaaa", "bbbb");
    const b = link("bbbb", "aaaa");

    await a.dl.connect();
    expect(a.dl.state).toBe("offering");
    expect(a.options.setFastPoll).toHaveBeenLastCalledWith(true, true);
    const offer = parseRtcSignal(a.lastSignal())!;
    expect(offer).toMatchObject({ t: "o", ts: NOW, s: "actpass", c: ["h,192.168.1.2,50000"] });
    expect(a.pc().channel.label).toBe(DATA_CHANNEL_LABEL);
    expect(a.pc().channel.init).toEqual({ negotiated: true, id: DATA_CHANNEL_ID, ordered: true });

    vi.advanceTimersByTime(1);
    await b.dl.handleSignal(a.lastSignal());
    expect(b.dl.state).toBe("connecting");
    const answer = parseRtcSignal(b.lastSignal())!;
    expect(answer).toMatchObject({ t: "a", o: offer.ts, s: "active" });
    expect(b.pc().remoteDescription?.type).toBe("offer");

    await a.dl.handleSignal(b.lastSignal());
    expect(a.dl.state).toBe("connecting");
    expect(a.pc().remoteDescription?.type).toBe("answer");

    a.pc().channel.open();
    b.pc().channel.open();
    for (const side of [a, b]) {
      expect(side.dl.state).toBe("open");
      expect(side.options.onOpen).toHaveBeenCalledOnce();
      expect(side.options.publishSignal).toHaveBeenLastCalledWith(null);
      expect(side.options.setFastPoll).toHaveBeenLastCalledWith(false);
    }
    expect(a.states).toEqual(["offering", "connecting", "open"]);
    expect(b.states).toEqual(["answering", "connecting", "open"]);

    const [local, remote] = a.dl.fingerprints!;
    expect(local).toMatch(/^[0-9a-f]{64}$/);
    expect(b.dl.fingerprints).toEqual([remote, local]);
  });

  it("an offerer whose channel opens while it applies the answer stays open", async () => {
    const a = link("aaaa", "bbbb", pc => {
      const apply = pc.setRemoteDescription.bind(pc);
      pc.setRemoteDescription = async description => { await apply(description); pc.channel.open(); };
    });
    const b = link("bbbb", "aaaa");
    await a.dl.connect();
    vi.advanceTimersByTime(1);
    await b.dl.handleSignal(a.lastSignal());
    await a.dl.handleSignal(b.lastSignal());
    expect(a.dl.state).toBe("open");
    expect(a.states).toEqual(["offering", "open"]);
  });

  // Chrome shows the answer as `remoteDescription` only once setRemoteDescription resolves, and on a quick local path the
  // channel's open event can come first. The paired handshake binds to both fingerprints: without the remote one there,
  // the channel was closed as it opened, and a join through a link waited 20 s for the next dial (2026-09-29).
  it("an offerer whose channel opens before the answer shows as applied has both fingerprints", async () => {
    const a = link("aaaa", "bbbb", pc => {
      const apply = pc.setRemoteDescription.bind(pc);
      pc.setRemoteDescription = async description => { pc.channel.open(); await apply(description); };
    });
    const b = link("bbbb", "aaaa");
    const atOpen: ([string, string] | null)[] = [];
    a.options.onOpen.mockImplementation(() => void atOpen.push(a.dl.fingerprints));
    await a.dl.connect();
    vi.advanceTimersByTime(1);
    await b.dl.handleSignal(a.lastSignal());
    await a.dl.handleSignal(b.lastSignal());
    expect(a.dl.state).toBe("open");
    expect(atOpen).toEqual([a.dl.fingerprints]);
    expect(b.dl.fingerprints).toEqual([...a.dl.fingerprints!].reverse());
  });

  it("does not offer again while already busy", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    await a.dl.connect();
    expect(a.pcs).toHaveLength(1);
  });

  it("has no fingerprints before both descriptions are known", async () => {
    const a = link("aaaa", "bbbb");
    expect(a.dl.fingerprints).toBeNull();
    await a.dl.connect();
    expect(a.dl.fingerprints).toBeNull();
  });
});

describe("DataLink refuses signals it must not act on", () => {
  it.each([
    ["malformed JSON", "{"],
    ["an invalid signal", JSON.stringify({ ...offerFrom(), f: "zz" })],
    ["a stale offer", JSON.stringify(offerFrom({ ts: NOW - RTC_SIGNAL_MAX_AGE_MS - 1 }))],
    ["an offer from the future", JSON.stringify(offerFrom({ ts: NOW + RTC_SIGNAL_MAX_AGE_MS + 1 }))],
  ])("ignores %s", async (_, json) => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(json);
    expect(b.dl.state).toBe("idle");
    expect(b.pcs).toHaveLength(0);
  });

  it("accepts an offer right at the age limit", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - RTC_SIGNAL_MAX_AGE_MS })));
    expect(b.dl.state).toBe("connecting");
  });

  // Reported 2026-10-01: a first pairing between two clocks two minutes apart never went live over WebRTC. Every
  // signal of the other side was "older than 120 s" or "from the future", and dropped without a word.
  it.each([
    ["two minutes ahead", 2 * 60_000 + 500], ["ten minutes ahead", 10 * 60_000],
    ["two minutes behind", -2 * 60_000 - 500], ["ten minutes behind", -10 * 60_000], ["an hour behind", -60 * 60_000],
  ])("answers an offer from a clock %s that it saw come after a packet of the same clock, and a first contact up to ten minutes off", async (_, skew) => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + skew })), seen(NOW - 3_000, NOW + skew - 4_000));
    expect(b.dl.state).toBe("connecting");
    expect(parseRtcSignal(b.lastSignal())).toMatchObject({ t: "a", o: NOW + skew });
    // A first contact (the read before found nothing of the peer's): nothing to hold it against, so its own time has to be within ten minutes of this clock.
    const c = link("bbbb", "aaaa");
    await c.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + skew })), seen(NOW - 3_000));
    expect(c.dl.state).toBe(Math.abs(skew) <= RTC_SIGNAL_FUTURE_MS ? "connecting" : "idle");
  });

  it.each([
    ["a week old", -7 * 24 * 60 * 60_000], ["three minutes old", -3 * 60_000], ["a second older than the packet", -1_001],
  ])("an offer %s that shows up in the record after a read is not a new offer: it is dated before the packet that read found", async (_, age) => {
    // The record did not have it a moment ago, and its own time says it was made before what the record held then:
    // it was made earlier and put there again. Its maker's clock is on both sides of the comparison, so two clocks
    // apart change nothing.
    for (const skew of [0, 2 * 60_000, -10 * 60_000]) {
      const b = link("bbbb", "aaaa");
      const packetAt = NOW + skew - 1_000;
      await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + skew + age })), seen(NOW - 4_000, packetAt));
      expect(b.dl.state, `skew ${skew}`).toBe("idle");
      expect(b.pcs).toHaveLength(0);
    }
    expect(offerIsFresh(NOW + age, seen(NOW - 4_000, NOW - 1_000), NOW)).toBe(false);
    // With nothing of the maker's at that read, its own time is held against this clock, as at a first read.
    expect(offerIsFresh(NOW + age, undefined, NOW)).toBe(Math.abs(age) <= RTC_SIGNAL_MAX_AGE_MS);
  });

  it.each([["an offer", "o"], ["an answer", "a"]] as const)("does not take %s dated more than ten minutes ahead, and still takes the peer's next ones", async (_, t) => {
    // Taken, its time would be the latest this link knows of the peer: everything the peer made after would read as older.
    const far = NOW + RTC_SIGNAL_FUTURE_MS + 1;
    const a = link("aaaa", "bbbb"), b = link("bbbb", "aaaa");
    if (t === "o") {
      await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: far })), seen(NOW - 1_000));
      await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 24 * 60 * 60_000 })), seen(NOW - 1_000, NOW));
      expect(b.dl.state).toBe("idle");
      await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 5 })), seen(NOW - 1_000, NOW));
      expect(b.dl.state).toBe("connecting");
    } else {
      await a.dl.connect();
      await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: far, s: "active" }), o: NOW }));
      expect(a.dl.state).toBe("offering");
      await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 5, s: "active" }), o: NOW }));
      expect(a.dl.state).toBe("connecting");
    }
  });

  it("an offer right at ten minutes ahead is taken, and a frame on a live session is heard now whatever the record held", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + RTC_SIGNAL_FUTURE_MS })), seen(NOW - 1_000));
    expect(b.dl.state).toBe("connecting");
    expect(offerIsFresh(NOW - 5 * 60_000, { since: NOW, after: null, live: true }, NOW)).toBe(true);
  });

  it("still ignores an offer that may be older than the age limit: the read before it was that long ago, and its own time says so too", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - RTC_SIGNAL_MAX_AGE_MS - 1 })), seen(NOW - RTC_SIGNAL_MAX_AGE_MS - 5_000));
    expect(b.dl.state).toBe("idle");
    expect(b.pcs).toHaveLength(0);
    // Its own time is inside that span: it is as old as it says, whatever came before.
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - 30_000 })), seen(NOW - RTC_SIGNAL_MAX_AGE_MS - 5_000));
    expect(b.dl.state).toBe("connecting");
  });

  it("an offer the first read of a run finds is judged by its own time: nothing else dates it", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - RTC_SIGNAL_MAX_AGE_MS - 1 })));
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + RTC_SIGNAL_MAX_AGE_MS + 1 })));
    expect(b.pcs).toHaveLength(0);
  });

  it.each([["two minutes ahead", 2 * 60_000 + 500], ["an hour behind", -60 * 60_000]])("takes the answer to its own offer from a clock %s: an answer names the offer it is for", async (_, skew) => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + skew, s: "active" }), o: NOW }));
    expect(a.dl.state).toBe("connecting");
    // The same answer again, or an earlier one of that clock, is not applied twice.
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + skew - 1, s: "active" }), o: NOW }));
    expect(a.pcs).toHaveLength(1);
  });

  it("takes the answer to its new offer from a clock set back since its last signal: the answer names that offer", async () => {
    const a = link("aaaa", "bbbb");
    // The peer's clock ran five minutes ahead when its offer was taken, and the connection it made closed since.
    const ahead = NOW + 5 * 60_000;
    await a.dl.handleSignal(JSON.stringify(offerFrom({ ts: ahead })), seen(NOW - 1_000));
    a.pc().channel.open();
    a.pc().setConnectionState("failed");
    expect(a.dl.state).toBe("idle");
    // The peer's clock was set right; this side offers, and the peer answers it by its clock now.
    vi.advanceTimersByTime(60_000);
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 61_000, s: "active" }), o: offer.ts }));
    expect(a.dl.state).toBe("connecting");
    expect(a.pc().remoteDescription?.type).toBe("answer");
    // Applied, it is not applied twice, nor taken as one made again.
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 61_000, s: "active" }), o: offer.ts }));
    expect(a.dl.state).toBe("connecting");
    expect(a.pcs).toHaveLength(2);
    // The offer the clock made while it ran ahead, fed again, is still older than what this link knows.
    await a.dl.handleSignal(JSON.stringify(offerFrom({ ts: ahead })), seen(Date.now() - 1_000));
    expect(a.dl.state).toBe("connecting");
    expect(a.pcs).toHaveLength(2);
  });

  it("an answer fed again while the first copy is still being applied is dropped, not applied to a stable connection", async () => {
    // A real connection in `stable` refuses a second answer.
    const a = link("aaaa", "bbbb", (pc) => {
      const apply = pc.setRemoteDescription.bind(pc);
      pc.setRemoteDescription = async (description) => {
        if (description.type === "answer" && pc.remoteDescription?.type === "answer") throw new Error("wrong state: stable");
        await apply(description);
      };
    });
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    const answer = JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 1_000, s: "active" }), o: offer.ts });
    await Promise.all([a.dl.handleSignal(answer), a.dl.handleSignal(answer)]);
    expect(a.dl.state).toBe("connecting");
    expect(a.pcs).toHaveLength(1);
  });

  it("an offer from a clock nine minutes ahead does not let that clock's older offers back in", async () => {
    const b = link("bbbb", "aaaa");
    const ahead = NOW + 9 * 60_000;
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: ahead })), seen(NOW - 1_000));
    b.pc().channel.open();
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: ahead - 5_000 })), seen(NOW - 1_000));
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: ahead })), seen(NOW - 1_000));
    expect(b.pcs).toHaveLength(1);
    expect(b.dl.state).toBe("open");
  });

  it("answers again within the offerer's attempt however this device's clock is set meanwhile", async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    await b.dl.handleSignal(JSON.stringify(offerFrom()), seen(NOW - 1_000));
    // Set two minutes ahead, as an NTP step does: by the wall clock the offerer's attempt is over.
    vi.setSystemTime(Date.now() + 2 * 60_000);
    vi.advanceTimersByTime(30_000);
    b.pc().setConnectionState("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("connecting");
    expect(b.pcs).toHaveLength(2);
  });

  it("answers again within the offerer's attempt as this clock counts it, whatever the offer's own time", async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    // The offerer's clock is ten minutes behind: by its `ts` the attempt would have ended long ago.
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - 10 * 60_000 })), seen(NOW - 1_000));
    vi.advanceTimersByTime(30_000);
    b.pc().setConnectionState("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("connecting");
    expect(b.pcs).toHaveLength(2);
  });

  it("ignores a replayed or older offer once one was taken", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    b.pc().channel.open();
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW - 1 })));
    expect(b.pcs).toHaveLength(1);
    expect(b.dl.state).toBe("open");
    expect(b.options.onClose).not.toHaveBeenCalled();
  });

  it("ignores an answer to an offer it did not make, or when it is not offering", async () => {
    const a = link("aaaa", "bbbb");
    const answer = (o: number, ts = NOW + 5) => JSON.stringify({ ...offerFrom({ t: "a", ts, s: "active" }), o });
    await a.dl.handleSignal(answer(NOW));
    expect(a.dl.state).toBe("idle");

    await a.dl.connect();
    await a.dl.handleSignal(answer(NOW - 1));
    expect(a.dl.state).toBe("offering");
    expect(a.pc().remoteDescription).toBeNull();
    await a.dl.handleSignal(answer(NOW, NOW + 6));
    expect(a.dl.state).toBe("connecting");
  });

  // The offerer's own answer was refused (`ANSWER_REFUSED_REDIALS`) and it offered again at once, while this side was
  // answering its first offer again (`REANSWERS`). A signal is fed once: dropped, the new offer was never answered, and
  // the offerer waited its whole attempt for it (a group's edge, 90 s after the member was let in, 2026-10-09).
  it("answers a newer offer that comes while it is still answering an earlier one", async () => {
    const b = link("bbbb", "aaaa", (pc) => (pc.iceGatheringState = "gathering"));
    const first = b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("answering");
    const second = b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([first, second]);
    expect(b.pcs).toHaveLength(2);
    expect(b.pcs[0].closed).toBe(true);
    expect(b.pcs[1].closed).toBe(false);
    expect(b.dl.state).toBe("connecting");
    // One answer, for the offer that stands: none for the one it replaced.
    const answers = b.options.publishSignal.mock.calls.map(([s]) => s).filter((s): s is string => s !== null).map((s) => parseRtcSignal(s)!);
    expect(answers.map((s) => [s.t, s.o])).toEqual([["a", NOW + 1]]);
    expect(b.states).toEqual(["answering", "connecting"]);
  });

  it("goes on answering the newer offer when the connection for the earlier one fails as it is closed", async () => {
    // The first connection's answer is still being made when the newer offer closes it: making it then fails.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const b = link("bbbb", "aaaa", (pc) => {
      if (b.pcs.length) return;
      pc.createAnswer = async () => { await held; throw new Error("closed"); };
    });
    const first = b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("answering");
    const second = b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    await vi.advanceTimersByTimeAsync(0);
    release();
    await Promise.all([first, second]);
    expect(b.pcs).toHaveLength(2);
    expect(b.pcs[1].closed).toBe(false);
    expect(b.dl.state).toBe("connecting");
    expect(parseRtcSignal(b.lastSignal())).toMatchObject({ t: "a", o: NOW + 1 });
    expect(b.options.publishSignal.mock.calls.filter(([s]) => s === null)).toEqual([]);
  });
});

describe("DataLink glare", () => {
  it("keeps its own offer when its key is the lower one", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    await a.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    expect(a.dl.state).toBe("offering");
    expect(a.pcs).toHaveLength(1);
    expect(a.pc().closed).toBe(false);
  });

  it("drops its own offer and answers the peer's when its key is the higher one", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.connect();
    const own = b.pc();
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    expect(own.closed).toBe(true);
    expect(b.pcs).toHaveLength(2);
    expect(b.dl.state).toBe("connecting");
    expect(parseRtcSignal(b.lastSignal())).toMatchObject({ t: "a", o: NOW + 1 });
    // The dropped connection's events no longer count.
    own.channel.open();
    own.setConnectionState("failed");
    expect(b.dl.state).toBe("connecting");
    expect(b.options.onOpen).not.toHaveBeenCalled();
  });
});

describe("DataLink failures and teardown", () => {
  it("returns to idle when creating the offer fails", async () => {
    const a = link("aaaa", "bbbb", (pc) => (pc.failOffer = true));
    await a.dl.connect();
    expect(a.dl.state).toBe("idle");
    expect(a.pc().closed).toBe(true);
    expect(a.options.publishSignal).toHaveBeenLastCalledWith(null);
    expect(a.options.setFastPoll).toHaveBeenLastCalledWith(false);
  });

  it("returns to idle when the peer's offer cannot be applied", async () => {
    const b = link("bbbb", "aaaa", (pc) => (pc.failRemote = true));
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    expect(b.dl.state).toBe("idle");
    expect(b.options.publishSignal.mock.calls.filter(([s]) => s !== null)).toEqual([]);
  });

  it("returns to idle when the peer's answer cannot be applied", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    a.pc().failRemote = true;
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 1, s: "active" }), o: NOW }));
    expect(a.dl.state).toBe("idle");
    expect(a.pc().closed).toBe(true);
  });

  it("offers again at once when the peer's answer is refused as it goes in, a few times until one opens", async () => {
    // libdatachannel 0.24.5's race: the answerer's handshake ends inside setRemoteDescription, which throws (or the
    // connection fails while it runs). The answerer is there: the dial after it must not wait for its backoff.
    const onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onAnswerReplaced });
    const refuse = async (how: "throws" | "fails") => {
      await a.dl.connect();
      const pc = a.pc(), offer = parseRtcSignal(a.lastSignal())!;
      if (how === "throws") pc.failRemote = true;
      else pc.setRemoteDescription = async () => { pc.setConnectionState("failed"); };
      await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: offer.ts + 1, s: "active" }), o: offer.ts }));
      expect(a.dl.state).toBe("idle");
      expect(pc.closed).toBe(true);
      vi.advanceTimersByTime(1_000);
    };
    for (let n = 1; n <= ANSWER_REFUSED_REDIALS; n++) {
      await refuse(n % 2 ? "throws" : "fails");
      expect(onAnswerReplaced).toHaveBeenCalledTimes(n);
    }
    // Past them, the caller's own pace: an answer that never goes in must not become a stream of offers.
    await refuse("throws");
    expect(onAnswerReplaced).toHaveBeenCalledTimes(ANSWER_REFUSED_REDIALS);
    // A connection that opens counts them again from none.
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: offer.ts + 1, s: "active" }), o: offer.ts }));
    a.pc().channel.open();
    expect(a.dl.state).toBe("open");
    a.dl.close();
    vi.advanceTimersByTime(1_000);
    await refuse("throws");
    expect(onAnswerReplaced).toHaveBeenCalledTimes(ANSWER_REFUSED_REDIALS + 1);
  });

  // libdatachannel's race on a loaded core refused them all, and the next offer waited the caller's backoff, three
  // minutes, while the answerer was there (meshSignals on CI, 2026-10-11). The caller hears it once they run out.
  it("says when its answers were refused more times in a row than it offers again at once for", async () => {
    const onAnswersRefused = vi.fn(), onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", (pc) => (pc.failRemote = true), { onAnswerReplaced, onAnswersRefused });
    const refuse = async () => {
      await a.dl.connect();
      const offer = parseRtcSignal(a.lastSignal())!;
      await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: offer.ts + 1, s: "active" }), o: offer.ts }));
      vi.advanceTimersByTime(1_000);
    };
    for (let n = 1; n <= ANSWER_REFUSED_REDIALS; n++) await refuse();
    expect(onAnswerReplaced).toHaveBeenCalledTimes(ANSWER_REFUSED_REDIALS);
    expect(onAnswersRefused).not.toHaveBeenCalled();
    await refuse();
    expect(onAnswersRefused).toHaveBeenCalledOnce();
    expect(onAnswerReplaced).toHaveBeenCalledTimes(ANSWER_REFUSED_REDIALS);
  });

  it("traces an answer it drops as not for its offer, once each", async () => {
    const trace: string[] = [];
    (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace = true;
    const debug = vi.spyOn(console, "debug").mockImplementation((line: string) => void trace.push(line));
    onTestFinished(() => { debug.mockRestore(); delete (globalThis as { __ghostlyLinkTrace?: boolean }).__ghostlyLinkTrace; });
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    // The answer to an offer it made before this one (given up when that answer was refused).
    const stale = JSON.stringify({ ...offerFrom({ t: "a", ts: offer.ts + 1, s: "active" }), o: offer.ts - 5 });
    await a.dl.handleSignal(stale);
    await a.dl.handleSignal(stale);
    expect(a.dl.state).toBe("offering");
    const dropped = trace.filter((line) => line.includes('"answer-dropped"'));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('"state":"offering"');
    expect(dropped[0]).toContain('"offerMs":-5');
  });

  it("gives up on a connection that does not open in time", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(a.dl.state).toBe("offering");
    vi.advanceTimersByTime(1);
    expect(a.dl.state).toBe("idle");
    expect(a.options.onClose).not.toHaveBeenCalled();
  });

  it("gives an offer the relays held back its whole attempt from when it went out", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    // The relays were down: the offer reached them 60 s after it was made.
    vi.advanceTimersByTime(60_000);
    a.dl.signalWentOut();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(a.dl.state).toBe("offering");
    vi.advanceTimersByTime(1);
    expect(a.dl.state).toBe("idle");
    // Nothing to extend once the attempt is over, or before one began.
    a.dl.signalWentOut();
    expect(a.dl.state).toBe("idle");
  });

  it("does not time out a connection that opened", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    b.pc().channel.open();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS * 2);
    expect(b.dl.state).toBe("open");
  });

  it("closes an open link when the connection fails or closes", async () => {
    for (const state of ["failed", "closed"] as const) {
      const b = link("bbbb", "aaaa");
      await b.dl.handleSignal(JSON.stringify(offerFrom()));
      b.pc().channel.open();
      b.pc().setConnectionState(state);
      expect(b.dl.state).toBe("idle");
      expect(b.options.onClose).toHaveBeenCalledOnce();
    }
  });

  it("waits out a short disconnection and gives up on a long one", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    b.pc().channel.open();
    b.pc().setConnectionState("disconnected");
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
    b.pc().setConnectionState("connected");
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(b.dl.state).toBe("open");

    b.pc().setConnectionState("disconnected");
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(b.dl.state).toBe("idle");
    expect(b.options.onClose).toHaveBeenCalledOnce();
  });

  it("closes when the data channel closes", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    b.pc().channel.open();
    b.pc().channel.dispatchEvent(new Event("close"));
    expect(b.dl.state).toBe("idle");
    expect(b.options.onClose).toHaveBeenCalledOnce();
  });

  it("treats a fresh offer on an open link as the peer reconnecting", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    const first = b.pc();
    first.channel.open();
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    expect(first.closed).toBe(true);
    expect(b.options.onClose).toHaveBeenCalledOnce();
    expect(b.dl.state).toBe("connecting");
    expect(b.pcs).toHaveLength(2);
  });

  // node-datachannel does not always report a closed connection's channel closed, and its native handle kept the data
  // channel's listeners, and through them the session and the link, for good (a CLI member after 60 groups, 2026-10-20).
  it("lets go of the data channel of a connection it closed: the channel says closed after the link, and hears nothing more", async () => {
    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    const pc = b.pc();
    pc.channel.open();
    const channel = b.options.onOpen.mock.calls[0]![0] as FrameChannel;
    const order: string[] = [];
    b.options.onClose.mockImplementation(() => void order.push("link"));
    channel.onClose = () => void order.push("channel");
    const heard = vi.fn();
    channel.onMessage = heard;
    pc.channel.bufferedAmount = LIMITS.sendLowWaterMark + 1;
    pc.channel.readyState = "open";
    let drained = false;
    void channel.drained().then(() => (drained = true));

    // The connection closes and its channel never says so, as libdatachannel's sometimes does not.
    b.dl.close();
    expect(pc.closed).toBe(true);
    expect(order).toEqual(["link"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["link", "channel"]);
    // A send waiting for room goes on (to find the channel closed) rather than wait for good.
    expect(drained).toBe(true);

    const message = new Event("message") as Event & { data: unknown };
    message.data = "late";
    pc.channel.dispatchEvent(message);
    pc.channel.dispatchEvent(new Event("close"));
    expect(heard).not.toHaveBeenCalled();
    expect(order).toEqual(["link", "channel"]);
    expect(b.dl.state).toBe("idle");
  });

  it("does nothing when closed while idle, and says nothing twice", async () => {
    const a = link("aaaa", "bbbb");
    a.dl.close();
    expect(a.options.publishSignal).not.toHaveBeenCalled();
    expect(a.states).toEqual([]);

    await a.dl.connect();
    a.dl.close();
    a.dl.close();
    expect(a.states).toEqual(["offering", "idle"]);
    expect(a.options.publishSignal.mock.calls.filter(([s]) => s === null)).toHaveLength(1);
  });

  it("publishes nothing when closed while still gathering candidates", async () => {
    const a = link("aaaa", "bbbb", (pc) => (pc.iceGatheringState = "gathering"));
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(0);
    a.dl.close();
    await vi.advanceTimersByTimeAsync(5_000);
    await connecting;
    expect(a.options.publishSignal.mock.calls.filter(([s]) => s !== null)).toEqual([]);
    expect(a.dl.state).toBe("idle");
  });

  it("publishes no answer when closed while still gathering candidates", async () => {
    const b = link("bbbb", "aaaa", (pc) => (pc.iceGatheringState = "gathering"));
    const answering = b.dl.handleSignal(JSON.stringify(offerFrom()));
    await vi.advanceTimersByTimeAsync(0);
    b.dl.close();
    await vi.advanceTimersByTimeAsync(5_000);
    await answering;
    expect(b.options.publishSignal.mock.calls.filter(([s]) => s !== null)).toEqual([]);
  });
});

describe("DataLink connections that gather no candidate", () => {
  /** The first `n` connections made gather nothing (and stay `gathering`); the ones after gather as usual. */
  const stallingFirst = (n: number) => {
    let made = 0;
    return (pc: FakePeerConnection) => {
      if (++made > n) return;
      pc.stalls = true;
      pc.iceGatheringState = "gathering";
    };
  };
  const published = (side: ReturnType<typeof link>) => side.options.publishSignal.mock.calls.map(([s]) => s).filter((s): s is string => s !== null);

  it("an offerer makes a new connection in place of one that found no candidate, and offers that one", async () => {
    const a = link("aaaa", "bbbb", stallingFirst(1));
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(GATHER_STALL_MS - 1);
    expect(a.pcs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await connecting;
    expect(a.pcs).toHaveLength(2);
    expect(a.pcs[0].closed).toBe(true);
    expect(a.pcs[1].closed).toBe(false);
    const offers = published(a);
    expect(offers).toHaveLength(1);
    expect(parseRtcSignal(offers[0])).toMatchObject({ t: "o", c: ["h,192.168.1.2,50000"] });
    // The old connection closing reset nothing: the link is still offering, and says nothing of it.
    expect(a.states).toEqual(["offering"]);

    const b = link("bbbb", "aaaa");
    await b.dl.handleSignal(offers[0]);
    await a.dl.handleSignal(b.lastSignal());
    a.pc().channel.open();
    expect(a.dl.state).toBe("open");
    expect(a.pcs[1].remoteDescription?.type).toBe("answer");
  });

  it("an answerer makes a new connection for the same offer in place of one that found no candidate", async () => {
    const b = link("bbbb", "aaaa", stallingFirst(2));
    const answering = b.dl.handleSignal(JSON.stringify(offerFrom()));
    await vi.advanceTimersByTimeAsync(2 * GATHER_STALL_MS);
    await answering;
    expect(b.pcs).toHaveLength(3);
    expect(b.pcs.map((pc) => pc.closed)).toEqual([true, true, false]);
    for (const pc of b.pcs) expect(pc.remoteDescription?.type).toBe("offer");
    const answers = published(b);
    expect(answers).toHaveLength(1);
    expect(parseRtcSignal(answers[0])).toMatchObject({ t: "a", o: NOW, c: ["h,192.168.1.2,50000"] });
    expect(b.states).toEqual(["answering", "connecting"]);
  });

  it("gives up at once when no connection finds a candidate, instead of holding the attempt for its whole timeout", async () => {
    const a = link("aaaa", "bbbb", stallingFirst(GATHER_ATTEMPTS));
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(GATHER_ATTEMPTS * GATHER_STALL_MS);
    await connecting;
    expect(a.pcs).toHaveLength(GATHER_ATTEMPTS);
    expect(a.pcs.every((pc) => pc.closed)).toBe(true);
    expect(published(a)).toEqual([]);
    expect(a.dl.state).toBe("idle");
    expect(a.states).toEqual(["offering", "idle"]);
    // Idle again, it can be dialled at once.
    await a.dl.connect();
    expect(a.pcs).toHaveLength(GATHER_ATTEMPTS + 1);
    expect(published(a)).toHaveLength(1);
  });

  it("an answerer that finds no candidate answers nothing and is free for the next offer", async () => {
    const b = link("bbbb", "aaaa", stallingFirst(GATHER_ATTEMPTS));
    const answering = b.dl.handleSignal(JSON.stringify(offerFrom()));
    await vi.advanceTimersByTimeAsync(GATHER_ATTEMPTS * GATHER_STALL_MS);
    await answering;
    expect(published(b)).toEqual([]);
    expect(b.dl.state).toBe("idle");
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 1 })));
    expect(parseRtcSignal(b.lastSignal())).toMatchObject({ t: "a", o: NOW + 1 });
  });

  it("makes no new connection when closed while one is stalled", async () => {
    const a = link("aaaa", "bbbb", stallingFirst(GATHER_ATTEMPTS));
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(GATHER_STALL_MS / 2);
    a.dl.close();
    await vi.advanceTimersByTimeAsync(GATHER_ATTEMPTS * GATHER_STALL_MS);
    await connecting;
    expect(a.pcs).toHaveLength(1);
    expect(published(a)).toEqual([]);
    expect(a.states).toEqual(["offering", "idle"]);
  });

  it("keeps a connection that found candidates, however long its gathering takes", async () => {
    const a = link("aaaa", "bbbb", (pc) => (pc.iceGatheringState = "gathering"));
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    await connecting;
    expect(a.pcs).toHaveLength(1);
    expect(published(a)).toHaveLength(1);
  });
});

// A member's app back after a restart answers the hub's offer in a second; the hub's read of that answer can wait half a
// minute for its relays' budget, and by then the answerer's ICE has given up. Going idle left a standing offer this side
// had answered once and would not answer again: the edge waited for the offerer's 90 s attempt (110 s in all, 2026-09-30).
describe("DataLink answers a standing offer again when its answer did not connect", () => {
  const answers = (side: ReturnType<typeof link>) =>
    side.options.publishSignal.mock.calls.map(([s]) => s).filter((s): s is string => s !== null).map((s) => parseRtcSignal(s)!);

  it("answers the same offer again, and connects once the offerer reads the new answer", async () => {
    const a = link("aaaa", "bbbb");
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: (ts) => ts === offer.ts });
    vi.advanceTimersByTime(1);
    await b.dl.handleSignal(a.lastSignal());
    // The offerer does not read that answer (its relays' budget); the answerer's ICE gives up half a minute on.
    vi.advanceTimersByTime(30_000);
    b.pcs[0].setConnectionState("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("connecting");
    expect(b.pcs).toHaveLength(2);
    expect(b.pcs[0].closed).toBe(true);
    expect(answers(b).map((s) => [s.t, s.o])).toEqual([["a", offer.ts], ["a", offer.ts]]);
    // The answer is replaced, never cleared in between: the offerer reads one or the other.
    expect(b.options.publishSignal.mock.calls.filter(([s]) => s === null)).toEqual([]);
    expect(b.states).toEqual(["answering", "connecting", "answering", "connecting"]);

    await a.dl.handleSignal(b.lastSignal());
    expect(a.dl.state).toBe("connecting");
    a.pc().channel.open();
    b.pc().channel.open();
    expect([a.dl.state, b.dl.state]).toEqual(["open", "open"]);
  });

  it(`answers again at most ${REANSWERS} times, then goes idle`, async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    for (let i = 0; i < REANSWERS; i++) {
      vi.advanceTimersByTime(20_000);
      b.pc().setConnectionState("failed");
      await vi.advanceTimersByTimeAsync(0);
      expect(b.dl.state).toBe("connecting");
    }
    b.pc().setConnectionState("failed");
    expect(b.dl.state).toBe("idle");
    expect(answers(b)).toHaveLength(1 + REANSWERS);
    expect(b.options.publishSignal).toHaveBeenLastCalledWith(null);
  });

  it("goes idle when the offer no longer stands, the offerer's attempt is nearly over, or nothing says", async () => {
    const cases: [string, Partial<DataLinkOptions>, number][] = [
      ["no longer offered", { offerStanding: () => false }, 30_000],
      ["too late for the offerer", { offerStanding: () => true }, 80_000],
      ["no offerStanding", {}, 30_000],
    ];
    for (const [, extra, after] of cases) {
      vi.setSystemTime(NOW);
      const b = link("bbbb", "aaaa", () => {}, extra);
      await b.dl.handleSignal(JSON.stringify(offerFrom()));
      vi.advanceTimersByTime(after);
      b.pc().setConnectionState("failed");
      await vi.advanceTimersByTimeAsync(0);
      expect(b.dl.state).toBe("idle");
      expect(b.pcs).toHaveLength(1);
    }
  });

  it("does not answer again once the attempt timer ends it: too late for the offerer", async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    // A connection that neither fails nor opens: its attempt timer ends it, far too late to answer again.
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("idle");
    expect(b.pcs).toHaveLength(1);
  });

  it("never answers again after close(), nor when its own offer fails", async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    b.dl.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("idle");
    expect(b.pcs).toHaveLength(1);

    const a = link("aaaa", "bbbb", () => {}, { offerStanding: () => true });
    await a.dl.connect();
    a.pc().setConnectionState("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(a.dl.state).toBe("idle");
    expect(a.pcs).toHaveLength(1);
  });

  it("the offerer gives up at once on an answer the answerer made again, and never on one that connected", async () => {
    const onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onAnswerReplaced });
    await a.dl.connect();
    const offer = parseRtcSignal(a.lastSignal())!;
    const answer = (ts: number) => JSON.stringify({ ...offerFrom({ t: "a", ts, s: "active" }), o: offer.ts });
    // The first answer, read late: its connection on the answerer's side is already gone.
    await a.dl.handleSignal(answer(NOW + 1_000));
    expect(a.dl.state).toBe("connecting");
    // The same answer again, or an older one: nothing changes.
    await a.dl.handleSignal(answer(NOW + 1_000));
    await a.dl.handleSignal(answer(NOW + 500));
    expect(a.dl.state).toBe("connecting");
    // The answerer's new answer: this connection can never come up. Given up now, not 90 s on.
    await a.dl.handleSignal(answer(NOW + 32_000));
    expect(a.dl.state).toBe("idle");
    expect(a.pcs[0].closed).toBe(true);
    expect(a.options.publishSignal).toHaveBeenLastCalledWith(null);
    expect(a.options.onClose).not.toHaveBeenCalled();
    // The answerer is there: the caller dials again now.
    expect(onAnswerReplaced).toHaveBeenCalledOnce();

    // Open, a later answer is nothing to it.
    await a.dl.connect();
    const second = parseRtcSignal(a.lastSignal())!;
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 40_000, s: "active" }), o: second.ts }));
    a.pc().channel.open();
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 50_000, s: "active" }), o: second.ts }));
    expect(a.dl.state).toBe("open");
    expect(onAnswerReplaced).toHaveBeenCalledOnce();
  });

  it("takes a newer offer while it waits on an answer made again", async () => {
    const b = link("bbbb", "aaaa", () => {}, { offerStanding: () => true });
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW })));
    vi.advanceTimersByTime(30_000);
    b.pc().setConnectionState("failed");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.dl.state).toBe("connecting");
    // The offerer gave up and offers anew (or its app restarted): that offer is answered.
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: NOW + 31_000 })));
    expect(b.pcs).toHaveLength(3);
    expect(answers(b).at(-1)).toMatchObject({ t: "a", o: NOW + 31_000 });
  });
});

describe("DataLink says what each attempt showed about direct connections (directPath.ts)", () => {
  /** A connection whose local description lists these candidates beside its host one. */
  const gathering = (...lines: string[]) => (pc: FakePeerConnection) => {
    const describe = pc.setLocalDescription.bind(pc);
    pc.setLocalDescription = async description => describe({ ...description, sdp: description.sdp + lines.map(line => `a=candidate:${line}\r\n`).join("") });
  };
  const SRFLX = "2 1 udp 1677729535 203.0.113.7 40000 typ srflx raddr 0.0.0.0 rport 0";
  const SYMMETRIC = [40000, 40001, 40002].map(port => `2 1 udp 1677729535 203.0.113.7 ${port} typ srflx raddr 0.0.0.0 rport 0`);
  const answerTo = (offer: RtcSignal) => JSON.stringify({ ...offerFrom({ t: "a", ts: NOW + 1_000, s: "active" }), o: offer.ts });

  it("an attempt that opens says so, and says when that connection closes", async () => {
    const onDirect = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onDirect });
    await a.dl.connect();
    await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
    a.pc().channel.open();
    expect(onDirect.mock.calls).toEqual([["open"]]);
    a.pc().setConnectionState("failed");
    expect(onDirect.mock.calls).toEqual([["open"], ["closed"]]);
  });

  it("an answered offer that never connects: no public candidate of its own, a port per STUN server, or no path", async () => {
    for (const [candidates, evidence] of [[[], "no-public"], [SYMMETRIC, "symmetric"], [[SRFLX], "no-path"]] as const) {
      const onDirect = vi.fn();
      const a = link("aaaa", "bbbb", gathering(...candidates), { onDirect });
      await a.dl.connect();
      await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
      // ICE gives up half a minute on, as it does when no path connects.
      vi.advanceTimersByTime(30_000);
      a.pc().setConnectionState("failed");
      expect(onDirect.mock.calls, evidence).toEqual([[evidence]]);
      expect(a.dl.state).toBe("idle");
    }
  });

  it("an answered offer given up for another transport that went live says the same, once it had its seconds to connect", async () => {
    const onDirect = vi.fn();
    const a = link("aaaa", "bbbb", gathering(SRFLX), { onDirect });
    await a.dl.connect();
    await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
    vi.advanceTimersByTime(STALLED_EVIDENCE_MS);
    a.dl.close();
    expect(onDirect.mock.calls).toEqual([["no-path"]]);

    // Closed sooner (the other transport was simply quicker), or before any answer: nothing.
    const quick = vi.fn();
    const b = link("aaaa", "bbbb", gathering(SRFLX), { onDirect: quick });
    await b.dl.connect();
    b.dl.close();
    await b.dl.connect();
    await b.dl.handleSignal(answerTo(parseRtcSignal(b.lastSignal())!));
    vi.advanceTimersByTime(STALLED_EVIDENCE_MS - 1);
    b.dl.close();
    expect(quick).not.toHaveBeenCalled();
  });

  it("an offer nobody answered says nothing: the contact may be away", async () => {
    const onDirect = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onDirect });
    await a.dl.connect();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(a.dl.state).toBe("idle");
    expect(onDirect).not.toHaveBeenCalled();
  });

  it("an answerer says only what is its own: nothing when it had public candidates, once however often it answered again", async () => {
    const reachable = vi.fn();
    const b = link("bbbb", "aaaa", gathering(SRFLX), { onDirect: reachable });
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    b.pc().setConnectionState("failed");
    expect(b.dl.state).toBe("idle");
    expect(reachable).not.toHaveBeenCalled();

    const onDirect = vi.fn();
    const c = link("bbbb", "aaaa", () => {}, { onDirect, offerStanding: () => true });
    await c.dl.handleSignal(JSON.stringify(offerFrom()));
    for (let again = 0; again <= REANSWERS; again++) {
      c.pc().setConnectionState("failed");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(c.dl.state).toBe("idle");
    expect(onDirect.mock.calls).toEqual([["no-public"]]);
  });

  // What an edge between two CLIs did on one loaded core (groupCompat, 4 runs in 60): either of these was taken for a
  // network that lets no direct connection through, the edge gave WebRTC up for the run, and a member whose app has
  // WebRTC alone was never reached again.
  it("an answer whose connection fails as soon as it is in says nothing of the network: it was refused, and the offer goes again", async () => {
    const onDirect = vi.fn(), onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onDirect, onAnswerReplaced });
    await a.dl.connect();
    await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
    expect(a.dl.state).toBe("connecting");
    // libdatachannel's race, a moment later than inside setRemoteDescription: the connection closes right after it.
    vi.advanceTimersByTime(8);
    a.pc().setConnectionState("closed");
    expect(a.dl.state).toBe("idle");
    expect(onDirect).not.toHaveBeenCalled();
    expect(onAnswerReplaced).toHaveBeenCalledOnce();
  });

  // The spans this link waits on are its own, so a step of the device clock (an NTP step, automatic date and time
  // turned on) moves none of them: a minute back made every failure for the next minute a refused answer, offered
  // again at once with nothing said, and an answered offer given up then said nothing either.
  it("a clock set back while an answer connects changes nothing: a failure half a minute on is the network's, not a refused answer", async () => {
    const onDirect = vi.fn(), onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", gathering(SRFLX), { onDirect, onAnswerReplaced });
    await a.dl.connect();
    await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(30_000);
    a.pc().setConnectionState("failed");
    expect(a.dl.state).toBe("idle");
    expect(onAnswerReplaced).not.toHaveBeenCalled();
    expect(onDirect.mock.calls).toEqual([["no-path"]]);

    const closed = vi.fn();
    const b = link("aaaa", "bbbb", gathering(SRFLX), { onDirect: closed });
    await b.dl.connect();
    await b.dl.handleSignal(answerTo(parseRtcSignal(b.lastSignal())!));
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(STALLED_EVIDENCE_MS);
    b.dl.close();
    expect(closed.mock.calls).toEqual([["no-path"]]);
  });

  // Chromium's pre-answer DTLS race: an answerer answers this side's offer and sends its early `ClientHello`, then
  // reloads before this side reads that answer and answers the standing offer again. ICE connects at once, while the
  // DTLS server stays stuck on the first `ClientHello` for a minute without failing the connection.
  it("an answered offer whose ICE is connected while DTLS never opens offers again at once without blaming the network", async () => {
    const onDirect = vi.fn(), onAnswerReplaced = vi.fn();
    const a = link("aaaa", "bbbb", () => {}, { onDirect, onAnswerReplaced });

    // ICE already connected before the second answer goes in (the first answerer's STUN checks), or right after it.
    await a.dl.connect();
    a.pc().setIceConnectionState("connected");
    await a.dl.handleSignal(answerTo(parseRtcSignal(a.lastSignal())!));
    expect(a.dl.state).toBe("connecting");
    vi.advanceTimersByTime(ANSWER_DTLS_STALL_MS - 1);
    expect(a.dl.state).toBe("connecting");
    vi.advanceTimersByTime(1);
    expect(a.dl.state).toBe("idle");
    expect(a.pcs[0].closed).toBe(true);
    expect(onDirect).not.toHaveBeenCalled();
    expect(onAnswerReplaced).toHaveBeenCalledOnce();

    // ICE connecting after the answer is applied, then dropping out before the stall window ends, cancels the timer.
    await a.dl.connect();
    const second = parseRtcSignal(a.lastSignal())!;
    await a.dl.handleSignal(JSON.stringify({ ...offerFrom({ t: "a", ts: Date.now() + 1_000, s: "active" }), o: second.ts }));
    expect(a.dl.state).toBe("connecting");
    a.pc().setIceConnectionState("connected");
    vi.advanceTimersByTime(ANSWER_DTLS_STALL_MS - 1);
    a.pc().setIceConnectionState("disconnected");
    vi.advanceTimersByTime(10_000);
    expect(a.dl.state).toBe("connecting");
    expect(onAnswerReplaced).toHaveBeenCalledOnce();

    // Reconnecting ICE and opening the channel in time keeps the connection open.
    a.pc().setIceConnectionState("completed");
    vi.advanceTimersByTime(ANSWER_DTLS_STALL_MS - 1);
    a.pc().channel.open();
    vi.advanceTimersByTime(ANSWER_DTLS_STALL_MS * 2);
    expect(a.dl.state).toBe("open");
    expect(onAnswerReplaced).toHaveBeenCalledOnce();
    expect(onDirect.mock.calls).toEqual([["open"]]);
  });

  it("an answer to an offer the offerer gave up meanwhile says nothing of the network when its connection fails", async () => {
    let standing = true;
    const onDirect = vi.fn();
    const b = link("bbbb", "aaaa", () => {}, { onDirect, offerStanding: () => standing });
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    // The offerer's packet no longer carries that offer (the answer was refused there, and its redials are spent).
    standing = false;
    vi.advanceTimersByTime(39_500);
    b.pc().setConnectionState("failed");
    expect(b.dl.state).toBe("idle");
    expect(b.pcs).toHaveLength(1);
    expect(onDirect).not.toHaveBeenCalled();
  });

  // agents#1637: a hub's edges answered their members' offers while 12 chats' publishes took the relays' budget. No
  // answer got out, the attempts ended, and each was taken for a network with no public candidate: the edge went native
  // for the run, with no listener free, and the member was not reached again (~17 min).
  it("an answer the relays never took says nothing of the network when the attempt ends", async () => {
    const onDirect = vi.fn();
    let out = false;
    const b = link("bbbb", "aaaa", () => {}, { onDirect, offerStanding: () => true, signalOut: () => out });
    await b.dl.handleSignal(JSON.stringify(offerFrom()));
    for (let again = 0; again <= REANSWERS; again++) {
      b.pc().setConnectionState("failed");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(b.dl.state).toBe("idle");
    expect(onDirect).not.toHaveBeenCalled();
    // The same attempt with its answer out says what it always did.
    out = true;
    await b.dl.handleSignal(JSON.stringify(offerFrom({ ts: Date.now() + 1 })));
    for (let again = 0; again <= REANSWERS; again++) {
      b.pc().setConnectionState("failed");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(onDirect.mock.calls).toEqual([["no-public"]]);
  });

  it("a connection that gathers no candidate at all, every time, says this device has no public candidate", async () => {
    const onDirect = vi.fn();
    const a = link("aaaa", "bbbb", pc => { pc.stalls = true; pc.iceGatheringState = "gathering"; }, { onDirect });
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(GATHER_ATTEMPTS * GATHER_STALL_MS);
    await connecting;
    expect(onDirect.mock.calls).toEqual([["no-public"]]);
  });

  // A browser on a network that blocks direct connections gathers nothing, and its chat went live over Iroh while its
  // third connection was still gathering: the attempt said nothing, and the note waited on a later one (e2e, 2026-11-13).
  it("a gathering that found nothing but on its last connection says no public candidate when another transport takes over", async () => {
    const stalling = (pc: FakePeerConnection) => { pc.stalls = true; pc.iceGatheringState = "gathering"; };
    const onDirect = vi.fn();
    const a = link("aaaa", "bbbb", stalling, { onDirect });
    void a.dl.connect();
    await vi.advanceTimersByTimeAsync((GATHER_ATTEMPTS - 1) * GATHER_STALL_MS);
    expect(a.pcs).toHaveLength(GATHER_ATTEMPTS);
    a.dl.close();
    expect(onDirect.mock.calls).toEqual([["no-public"]]);
    expect(a.dl.state).toBe("idle");

    // One that has stalled once may be Chromium under load: nothing yet. Nor is anything said later for it.
    const once = vi.fn();
    const b = link("aaaa", "bbbb", stalling, { onDirect: once });
    void b.dl.connect();
    await vi.advanceTimersByTimeAsync(GATHER_STALL_MS);
    b.dl.close();
    await vi.advanceTimersByTimeAsync(GATHER_ATTEMPTS * GATHER_STALL_MS);
    expect(once).not.toHaveBeenCalled();
  });

  it("a gathering that found nothing but on its last connection says no public candidate when the contact's offer takes its place", async () => {
    const onDirect = vi.fn();
    const b = link("bbbb", "aaaa", pc => { pc.stalls = true; pc.iceGatheringState = "gathering"; }, { onDirect });
    void b.dl.connect();
    await vi.advanceTimersByTimeAsync((GATHER_ATTEMPTS - 1) * GATHER_STALL_MS);
    // The lower key's offer wins the glare: this side answers it, on a gathering of its own.
    void b.dl.handleSignal(JSON.stringify(offerFrom({ ts: Date.now() })));
    expect(onDirect.mock.calls).toEqual([["no-public"]]);
    expect(b.dl.state).toBe("answering");
  });
});

describe("DataLink.answerAgain: an answer or a crossing offer that never went out", () => {
  const stalling = (pc: FakePeerConnection) => { pc.stalls = true; pc.iceGatheringState = "gathering"; };
  const published = (side: ReturnType<typeof link>) => side.options.publishSignal.mock.calls.map(([s]) => s).filter((s): s is string => s !== null);
  const gatherOut = () => vi.advanceTimersByTimeAsync(GATHER_STALL_MS * GATHER_ATTEMPTS);

  it("makes an answer that found no candidate again while the offer stands, at most REANSWERS times", async () => {
    const b = link("bbbb", "aaaa", stalling, { offerStanding: () => true });
    const answering = b.dl.handleSignal(JSON.stringify(offerFrom()), seen(NOW - 1_000));
    await gatherOut(); await answering;
    expect(b.dl.state).toBe("idle");
    for (let i = 1; i <= REANSWERS; i++) {
      expect(b.dl.answerAgain()).toBe(true);
      expect(b.dl.state).toBe("answering");
      await gatherOut();
      expect(b.dl.state).toBe("idle");
    }
    expect(b.dl.answerAgain()).toBe(false);
    expect(b.pcs).toHaveLength(GATHER_ATTEMPTS * (REANSWERS + 1));
    expect(published(b)).toEqual([]);
  });

  it("does not answer again an offer the peer withdrew, nor one too close to the end of its attempt", async () => {
    let standing = false;
    const b = link("bbbb", "aaaa", stalling, { offerStanding: () => standing });
    const answering = b.dl.handleSignal(JSON.stringify(offerFrom()), seen(NOW - 1_000));
    await gatherOut(); await answering;
    expect(b.dl.answerAgain()).toBe(false);
    standing = true;
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS - 15_000 - GATHER_STALL_MS * GATHER_ATTEMPTS);
    expect(b.dl.answerAgain()).toBe(false);
    expect(b.pcs).toHaveLength(GATHER_ATTEMPTS);
  });

  it("the lower key answers the crossing offer it set aside once its own offer never went out", async () => {
    const offer = offerFrom({ ts: NOW + 1 });
    let made = 0;
    const a = link("aaaa", "bbbb", pc => { if (++made <= GATHER_ATTEMPTS) stalling(pc); }, { offerStanding: ts => ts === offer.ts });
    const connecting = a.dl.connect();
    await vi.advanceTimersByTimeAsync(1);
    await a.dl.handleSignal(JSON.stringify(offer), seen(NOW));
    expect(a.dl.state).toBe("offering");
    await gatherOut(); await connecting;
    expect(a.dl.state).toBe("idle");
    expect(published(a)).toEqual([]);
    expect(a.dl.answerAgain()).toBe(true);
    await vi.advanceTimersByTimeAsync(GATHER_STALL_MS);
    expect(a.dl.state).toBe("connecting");
    expect(parseRtcSignal(a.lastSignal())).toMatchObject({ t: "a", o: offer.ts });
  });
});
