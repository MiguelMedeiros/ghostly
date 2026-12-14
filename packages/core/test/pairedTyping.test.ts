import { afterEach, describe, expect, it, vi } from "vitest";
import { GhostLink, type GhostLinkOptions } from "../src/ghostlink";
import { createLink } from "../src/invite";
import { createIdentity } from "../src/identity";
import { SessionCapabilities, TYPING_CAPABILITY } from "../src/pairedCapabilities";
import {
  TYPING_FRAME, TYPING_RATE_LIMIT, TYPING_RATE_WINDOW_MS, TYPING_REFRESH_MS, TYPING_SEND_LIMIT, TYPING_STATUS_MAX, TYPING_TIMEOUT_MS,
  TypingReceiver, TypingSender, parseTypingActivity, parseTypingFrame, sanitizeTypingStatus, typingActivity, typingFrame, type TypingActivity,
} from "../src/pairedTyping";
import type { BoundChannel, NativeBinding, NativeEndpoint } from "../src/pairedTransports";
import type { FrameChannel } from "../src/frames";
import { generateVapidKeys } from "../src/webPush";
import { newWakeToken, type WakeTarget } from "../src/pairedWake";
// covers: chat.typing, push.wake.exchange

afterEach(() => { vi.useRealTimers(); });

describe("paired-typing frames", () => {
  it("encodes and decodes start and stop, and refuses anything else", () => {
    expect(JSON.stringify(typingFrame("start"))).toBe('{"t":"paired-typing","s":"start"}');
    expect(parseTypingFrame(JSON.parse(JSON.stringify(typingFrame("stop"))))).toBe("stop");
    expect(parseTypingFrame({ t: TYPING_FRAME, s: "start" })).toBe("start");
    for (const bad of [{ t: TYPING_FRAME }, { t: TYPING_FRAME, s: true }, { t: TYPING_FRAME, s: "START" }, { t: "paired-nick", s: "start" }])
      expect(parseTypingFrame(bad as Record<string, unknown>)).toBeNull();
  });

  it("is a session capability both sides must list", () => {
    let offered = [TYPING_CAPABILITY] as const;
    const caps = new SessionCapabilities(() => offered);
    expect(caps.agreed(TYPING_CAPABILITY)).toBe(false);
    expect(caps.receive({ c: ["calls/1"] })).toEqual([]);
    expect(caps.agreed(TYPING_CAPABILITY)).toBe(false);
    expect(caps.receive({ c: ["typing/1"] })).toEqual([TYPING_CAPABILITY]);
    expect(caps.agreed(TYPING_CAPABILITY)).toBe(true);
    offered = [] as never;
    expect(caps.agreed(TYPING_CAPABILITY)).toBe(false);
  });
});

describe("what a start says: kind and status", () => {
  it("puts kind and status on a start only, and a plain start stays the frame older apps know", () => {
    expect(JSON.stringify(typingFrame("start", { kind: "typing" }))).toBe('{"t":"paired-typing","s":"start"}');
    expect(typingFrame("start", { kind: "recording" })).toEqual({ t: TYPING_FRAME, s: "start", kind: "recording" });
    expect(typingFrame("start", { kind: "thinking", status: "Transcribing your audio…" }))
      .toEqual({ t: TYPING_FRAME, s: "start", kind: "thinking", status: "Transcribing your audio…" });
    expect(typingFrame("stop", { kind: "thinking", status: "x" })).toEqual({ t: TYPING_FRAME, s: "stop" });
  });

  it("reads an older app's start as typing, and a kind it does not know as typing too", () => {
    expect(parseTypingActivity({ t: TYPING_FRAME, s: "start" })).toEqual({ kind: "typing" });
    expect(parseTypingActivity({ t: TYPING_FRAME, s: "start", kind: "recording" })).toEqual({ kind: "recording" });
    for (const kind of ["dancing", "RECORDING", 3, null, { x: 1 }])
      expect(parseTypingActivity({ t: TYPING_FRAME, s: "start", kind })).toEqual({ kind: "typing" });
    // A status with any kind is kept (a bot may say what it does while "typing").
    expect(parseTypingActivity({ t: TYPING_FRAME, s: "start", status: "Reading" })).toEqual({ kind: "typing", status: "Reading" });
  });

  it("an older app's reader still sees a start in a new frame", () => {
    // The #344 reader only looks at t and s: the new fields are extra keys it never reads.
    const oldParse = (frame: Record<string, unknown>) => frame?.t === "paired-typing" && (frame.s === "start" || frame.s === "stop") ? frame.s : null;
    const wire = JSON.parse(JSON.stringify(typingFrame("start", { kind: "thinking", status: "Thinking hard" })));
    expect(oldParse(wire)).toBe("start");
    expect(parseTypingFrame(wire)).toBe("start");
  });

  it("caps a status at 40 characters, on one line", () => {
    expect(TYPING_STATUS_MAX).toBe(40);
    expect(sanitizeTypingStatus("a".repeat(41))).toBe("a".repeat(40));
    expect([...(sanitizeTypingStatus("👻".repeat(50)) ?? "")]).toHaveLength(40);
    expect(sanitizeTypingStatus("Transcribing\nyour\r\n  audio\t…")).toBe("Transcribing your audio …");
    expect(sanitizeTypingStatus("  padded  ")).toBe("padded");
    // A huge status costs nothing: it is cut before it is looked at.
    expect(sanitizeTypingStatus("b".repeat(1_000_000))).toBe("b".repeat(40));
  });

  it("takes out invisible and direction-changing characters", () => {
    expect(sanitizeTypingStatus("safe‮txt.exe")).toBe("safetxt.exe");
    expect(sanitizeTypingStatus("a​b⁦c⁩")).toBe("abc");
    expect(sanitizeTypingStatus("\u0000\u0007")).toBeUndefined();
    // The two joiners stay: emoji and scripts need them.
    expect(sanitizeTypingStatus("👩‍💻 coding")).toBe("👩‍💻 coding");
  });

  it("drops a status that holds a link or markup, and anything not a string", () => {
    for (const bad of [
      "see https://evil.example", "HTTP://X.EXAMPLE", "go to www.evil.example", "nostr:npub1abc", "javascript:alert(1)",
      "pay lightning:lnbc1", "ftp://files", "<b>bold</b>", "</script>", "<img src=x>", "<!-- hi -->",
    ]) expect(sanitizeTypingStatus(bad), bad).toBeUndefined();
    for (const bad of [42, null, undefined, {}, ["x"], "", "   "]) expect(sanitizeTypingStatus(bad)).toBeUndefined();
    // Plain text with punctuation is fine.
    for (const good of ["Step 2: 50%", "Reading notes.md", "a < b", "Thinking… (3/5)"]) expect(sanitizeTypingStatus(good)).toBe(good);
    expect(typingActivity("thinking", "see https://x.example")).toEqual({ kind: "thinking" });
  });
});

describe("TypingSender", () => {
  it("says start at most once per refresh while typing goes on", () => {
    let now = 1_000;
    const sender = new TypingSender(() => now);
    expect(sender.typing()).toEqual(typingFrame("start"));
    now += 500; expect(sender.typing()).toBeNull();
    now += TYPING_REFRESH_MS - 501; expect(sender.typing()).toBeNull();
    now += 1; expect(sender.typing()).toEqual(typingFrame("start"));
  });

  it("says a new kind or status at once, not at the next refresh", () => {
    let now = 1_000;
    const sender = new TypingSender(() => now);
    expect(sender.typing()).toEqual(typingFrame("start"));
    now += 100; expect(sender.typing({ kind: "recording" })).toEqual(typingFrame("start", { kind: "recording" }));
    now += 100; expect(sender.typing({ kind: "recording" })).toBeNull();
    now += 100; expect(sender.typing({ kind: "thinking", status: "Reading" })).toEqual(typingFrame("start", { kind: "thinking", status: "Reading" }));
    now += 100; expect(sender.typing({ kind: "thinking", status: "Reading" })).toBeNull();
    now += 100; expect(sender.typing({ kind: "thinking", status: "Writing" })?.status).toBe("Writing");
    // The same word, cleaned, is the same word.
    now += 100; expect(sender.typing({ kind: "thinking", status: " Writing\n" })).toBeNull();
  });

  it("keeps under the reader's rate limit, and a stop always has room", () => {
    let now = 0;
    const sender = new TypingSender(() => now);
    const sent: unknown[] = [];
    for (let i = 0; i < 20; i++) { now += 10; const frame = sender.typing({ kind: "thinking", status: `step ${i}` }); if (frame) sent.push(frame); }
    expect(sent).toHaveLength(TYPING_SEND_LIMIT);
    expect(sender.stopped()).toEqual(typingFrame("stop"));
    // What the reader sees in the window stays under its limit.
    const receiver = new TypingReceiver(() => {}, () => 0);
    for (const frame of [...sent, typingFrame("stop")]) expect(receiver.receive(frame as Record<string, unknown>)).toBe(true);
    receiver.clear();
    // The window moves on: the word goes again.
    now += TYPING_RATE_WINDOW_MS;
    expect(sender.typing({ kind: "thinking", status: "step 20" })).not.toBeNull();
  });

  it("owes a stop only after a start, and once", () => {
    const sender = new TypingSender(() => 5_000);
    expect(sender.stopped()).toBeNull();
    sender.typing();
    expect(sender.active).toBe(true);
    expect(sender.stopped()).toEqual(typingFrame("stop"));
    expect(sender.stopped()).toBeNull();
    // After a stop, the next keystroke says start again at once.
    expect(sender.typing()).toEqual(typingFrame("start"));
    sender.reset();
    expect(sender.stopped()).toBeNull();
  });

  it("says a standing start again on the next session while the person is still at it, never one that stopped", () => {
    let now = 1_000;
    const sender = new TypingSender(() => now);
    expect(sender.resume()).toBeNull();
    expect(sender.typing({ kind: "recording" })).toEqual(typingFrame("start", { kind: "recording" }));
    // Already said on this session.
    expect(sender.resume()).toBeNull();
    // The session ends (a switch): the next one hears the same word, once.
    sender.reset(); now += 1_000;
    expect(sender.resume()).toEqual(typingFrame("start", { kind: "recording" }));
    expect(sender.resume()).toBeNull();
    // A keystroke between two sessions (nothing could carry it) goes on the next one.
    sender.reset(); now += 100; sender.want({ kind: "thinking", status: "Reading" });
    now += 100; expect(sender.resume()).toEqual(typingFrame("start", { kind: "thinking", status: "Reading" }));
    // Stopped between two sessions: nothing is said again.
    sender.reset(); expect(sender.stopped()).toBeNull();
    expect(sender.resume()).toBeNull();
    // Nothing from the person for as long as the contact would have shown it: not said again either.
    sender.typing(); sender.reset(); now += TYPING_TIMEOUT_MS;
    expect(sender.resume()).toBeNull();
    sender.want(); sender.reset(); now += TYPING_TIMEOUT_MS - 1;
    expect(sender.resume()).toEqual(typingFrame("start"));
  });

  it("counts its rate window across sessions, as the contact's reader does", () => {
    let now = 0;
    const sender = new TypingSender(() => now);
    for (let i = 0; i < TYPING_SEND_LIMIT; i++) { now += 10; expect(sender.typing({ kind: "thinking", status: `step ${i}` })).not.toBeNull(); }
    // A switch: the reader's window still holds these, so the start said again waits for room.
    sender.reset(); now += 10;
    expect(sender.resume()).toBeNull();
    now += TYPING_RATE_WINDOW_MS;
    sender.want({ kind: "thinking", status: "step 6" });
    expect(sender.resume()).toEqual(typingFrame("start", { kind: "thinking", status: "step 6" }));
  });

  it("a clock set back keeps saying start while typing goes on, and holds nothing for the length of the step", () => {
    let now = 1_800_000_000_000;
    const sender = new TypingSender(() => now);
    for (let i = 0; i < 4; i++) { expect(sender.typing()).toEqual(typingFrame("start")); now += TYPING_REFRESH_MS; }
    // An NTP step back by an hour while the person keeps typing: the start standing is not an hour "ahead".
    now -= 60 * 60_000;
    expect(sender.typing()).toBeNull();
    now += TYPING_REFRESH_MS; expect(sender.typing()).toEqual(typingFrame("start"));
    // The window counts what went before the step for one window at most, not for the hour.
    expect(sender.stopped()).toEqual(typingFrame("stop"));
    now += TYPING_RATE_WINDOW_MS;
    for (let i = 0; i < TYPING_SEND_LIMIT; i++) { expect(sender.typing({ kind: "thinking", status: `step ${i}` })).not.toBeNull(); now += 10; }
    expect(sender.typing({ kind: "thinking", status: "one more" })).toBeNull();
  });

  it("a clock set back with the window full lets no start past the limit until a window later", () => {
    let now = 1_800_000_000_000;
    const sender = new TypingSender(() => now);
    for (let i = 0; i < TYPING_SEND_LIMIT; i++) { expect(sender.typing({ kind: "thinking", status: `step ${i}` })).not.toBeNull(); now += 10; }
    now -= 60 * 60_000;
    // The window is still full right after the step: no burst past the reader's limit.
    expect(sender.typing({ kind: "thinking", status: "after the step" })).toBeNull();
    now += TYPING_RATE_WINDOW_MS;
    expect(sender.typing({ kind: "thinking", status: "a window later" })).toEqual(typingFrame("start", { kind: "thinking", status: "a window later" }));
  });
});

describe("TypingReceiver", () => {
  it("shows typing until stop, and says only changes", () => {
    const changes: boolean[] = [];
    const receiver = new TypingReceiver(typing => changes.push(typing));
    receiver.receive(typingFrame("start"));
    receiver.receive(typingFrame("start"));
    expect(receiver.peerTyping).toBe(true);
    receiver.receive(typingFrame("stop"));
    receiver.receive(typingFrame("stop"));
    expect(changes).toEqual([true, false]);
  });

  it("says a new kind or status while typing goes on, and nothing for the same word", () => {
    const changes: [boolean, TypingActivity | null][] = [];
    const receiver = new TypingReceiver((typing, activity) => changes.push([typing, activity]));
    receiver.receive(typingFrame("start"));
    receiver.receive(typingFrame("start", { kind: "recording" }));
    receiver.receive(typingFrame("start", { kind: "recording" }));
    expect(receiver.peerActivity).toEqual({ kind: "recording" });
    receiver.receive(typingFrame("start", { kind: "thinking", status: "Transcribing your audio…" }));
    receiver.receive({ t: TYPING_FRAME, s: "start", kind: "thinking", status: "Transcribing your audio…\u202E" });
    receiver.receive(typingFrame("stop"));
    expect(changes).toEqual([
      [true, { kind: "typing" }],
      [true, { kind: "recording" }],
      [true, { kind: "thinking", status: "Transcribing your audio…" }],
      [false, null],
    ]);
    expect(receiver.peerActivity).toBeNull();
  });

  it("times out when no start refreshes it, so a dropped link never leaves it on", () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const receiver = new TypingReceiver(typing => changes.push(typing));
    receiver.receive(typingFrame("start"));
    vi.advanceTimersByTime(TYPING_TIMEOUT_MS - 1_000);
    receiver.receive(typingFrame("start"));
    vi.advanceTimersByTime(TYPING_TIMEOUT_MS - 1);
    expect(receiver.peerTyping).toBe(true);
    vi.advanceTimersByTime(1);
    expect(receiver.peerTyping).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it("clears on a message from the contact, and the timer does not fire after", () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const receiver = new TypingReceiver(typing => changes.push(typing));
    receiver.receive(typingFrame("start"));
    receiver.clear();
    vi.advanceTimersByTime(TYPING_TIMEOUT_MS * 2);
    expect(changes).toEqual([true, false]);
  });

  it("drops frames past the rate limit until the window moves on", () => {
    let now = 0;
    const changes: boolean[] = [];
    const receiver = new TypingReceiver(typing => changes.push(typing), () => now);
    for (let i = 0; i < TYPING_RATE_LIMIT; i++) expect(receiver.receive(typingFrame(i % 2 ? "stop" : "start"))).toBe(true);
    const flips = changes.length;
    expect(receiver.receive(typingFrame("start"))).toBe(false);
    expect(receiver.receive(typingFrame("stop"))).toBe(false);
    expect(changes.length).toBe(flips);
    now += TYPING_RATE_WINDOW_MS;
    expect(receiver.receive(typingFrame("start"))).toBe(true);
    receiver.clear();
  });

  it("a clock set back drops frames for one window at most, not for the length of the step", () => {
    let now = 1_800_000_000_000;
    const receiver = new TypingReceiver(() => {}, () => now);
    for (let i = 0; i < TYPING_RATE_LIMIT; i++) expect(receiver.receive(typingFrame(i % 2 ? "stop" : "start"))).toBe(true);
    now -= 60 * 60_000;
    // Still full right after the step (no bypass of the limit)…
    expect(receiver.receive(typingFrame("start"))).toBe(false);
    // …and room again a window later, not an hour later.
    now += TYPING_RATE_WINDOW_MS;
    expect(receiver.receive(typingFrame("start"))).toBe(true);
    receiver.clear();
  });

  it("ignores a malformed frame", () => {
    const changes: boolean[] = [];
    const receiver = new TypingReceiver(typing => changes.push(typing));
    expect(receiver.receive({ t: TYPING_FRAME, s: "yes" })).toBe(false);
    expect(changes).toEqual([]);
  });
});

// Two GhostLinks over an in-memory stand-in for Iroh, each with a real PairedSession handshake
// (the harness of pairedCallsServices.test.ts).

const hex = (c: string) => c.repeat(64);

function channelPair(drop: { a?: (data: string) => boolean; b?: (data: string) => boolean } = {}, sent?: string[]): [FrameChannel, FrameChannel] {
  type End = FrameChannel & { peer?: End; closed: boolean; receive(data: string): void };
  const make = (filter?: (data: string) => boolean, log?: string[]): End => {
    let reader: FrameChannel["onMessage"] = null;
    const waiting: string[] = [];
    return {
      closed: false, bufferedAmount: 0, onClose: null, drained: () => Promise.resolve(),
      get onMessage() { return reader; },
      set onMessage(value) { reader = value; if (value) for (const data of waiting.splice(0)) value(data); },
      receive(data) { if (this.closed) return; if (reader) reader(data); else waiting.push(data); },
      send(data) {
        if (this.closed) throw new Error("Channel closed");
        if (typeof data !== "string") throw new Error("Text only");
        log?.push(data);
        if (filter?.(data)) return;
        queueMicrotask(() => this.peer?.receive(data));
      },
      close() { if (this.closed) return; this.closed = true; this.onClose?.(); this.peer?.close(); },
    };
  };
  const a = make(drop.a, sent), b = make(drop.b);
  a.peer = b; b.peer = a;
  return [a, b];
}

interface Side { link: GhostLink; endpoint: NativeEndpoint; typing: boolean[]; messages: string[]; sent: string[] }

const links: GhostLink[] = [];
afterEach(async () => { await Promise.all(links.splice(0).map(link => link.stop(false))); });

function pair(options: { a?: Partial<GhostLinkOptions>; b?: Partial<GhostLinkOptions>; drop?: { a?: (data: string) => boolean; b?: (data: string) => boolean } } = {}) {
  const invitation = createLink();
  const [ia, ib] = [createIdentity(), createIdentity()];
  const binding: NativeBinding = { transport: "iroh/1", context: hex("c"), identities: [hex("a"), hex("b")] };
  const endpoints: Record<"a" | "b", NativeEndpoint> = {} as never;
  const make = (name: "a" | "b", params: typeof invitation.mine, me: typeof ia, peer: typeof ia, extra: Partial<GhostLinkOptions> = {}): Side => {
    const typing: boolean[] = [], messages: string[] = [], sent: string[] = [];
    const endpoint: NativeEndpoint = {
      transport: "iroh/1", descriptor: { id: name.repeat(64), relay: null, addresses: ["127.0.0.1:1"] }, onConnection: null, onDescriptor: null,
      close: async () => {},
      connect: async (): Promise<BoundChannel> => {
        // Only "a" dials: what each side sends is logged on its own end.
        const [mine, theirs] = channelPair(options.drop, sent);
        const other = endpoints[name === "a" ? "b" : "a"];
        const theirsLogged = new Proxy(theirs, { get: (target, key) => key === "send"
          ? (data: string) => { sides[name === "a" ? "b" : "a"]?.sent.push(data); target.send(data); } : Reflect.get(target, key),
          set: (target, key, value) => Reflect.set(target, key, value) });
        queueMicrotask(() => other.onConnection?.({ channel: theirsLogged, binding }));
        return { channel: mine, binding };
      },
    };
    endpoints[name] = endpoint;
    const link = new GhostLink({
      params: { ...params, profile: "paired-chat/1" },
      rtcAvailable: false,
      native: { preferred: "iroh/1", fallback: false, peerDescriptors: { "iroh/1": { id: (name === "a" ? "b" : "a").repeat(64), relay: null, addresses: ["127.0.0.1:1"] } }, peerTransports: ["iroh/1"] },
      pairing: { credentials: { seedB64: me.seedB64, peerKey: peer.pubKeyZ32, requireSignedSignals: true }, pinPeer: async () => {}, trustOnFirstUse: true },
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "memory", relays: [] }) },
      createPeerConnection: () => { throw new Error("The chat runs on Iroh here: no WebRTC"); },
      localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
      typingSupport: true,
      ...extra,
      events: {
        onPeerTyping: on => typing.push(on),
        onMessage: message => { messages.push(message.text); },
        ...extra.events,
      },
    });
    links.push(link);
    link.registerEndpoint(endpoint);
    return { link, endpoint, typing, messages, sent };
  };
  const sides: Partial<Record<"a" | "b", Side>> = {};
  sides.a = make("a", invitation.mine, ia, ib, options.a);
  sides.b = make("b", invitation.invite, ib, ia, options.b);
  return { a: sides.a, b: sides.b };
}

async function live(a: Side, b: Side): Promise<void> {
  await a.link.connect(10_000);
  await vi.waitFor(() => expect(a.link.isDataLinkOpen && b.link.isDataLinkOpen).toBe(true));
}

const typingSent = (side: Side) => side.sent.filter(data => data.includes(`"t":"${TYPING_FRAME}"`));

describe("typing on a paired session (typing/1)", () => {
  it("A types, B sees it; A sends, it ends; the contact's message clears it too", async () => {
    const published = vi.fn(async () => {});
    const { a, b } = pair({ a: { transport: { publish: published, resolve: async () => null, describe: () => ({ protocol: "memory", relays: [] }) } } });
    // Not live: nothing is said, not even on the DHT (it goes once a session can carry it, if still that recent).
    a.link.setTyping(true);
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsTyping && b.link.supportsTyping).toBe(true));
    expect(a.link.sessionOffers.peer).toContain("typing/1");

    a.link.setTyping(true);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(true));
    // Throttled: the next keystrokes say nothing new.
    a.link.setTyping(true); a.link.setTyping(true);
    a.link.setTyping(false);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(false));
    expect(b.typing).toEqual([true, false]);
    expect(typingSent(a)).toEqual(['{"t":"paired-typing","s":"start"}', '{"t":"paired-typing","s":"stop"}']);

    // B sees typing; A's message arrives and ends it (no stop needed).
    a.link.setTyping(true);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(true));
    expect(await a.link.sendMessage("hello", Date.now())).toBeNull();
    await vi.waitFor(() => expect(b.messages).toEqual(["hello"]));
    expect(b.link.peerTyping).toBe(false);
    expect(JSON.stringify(published.mock.calls)).not.toContain("paired-typing");
  });

  it("B sees what A is doing: recording, then a bot's thinking with its status", async () => {
    const { a, b } = pair();
    const seen: (TypingActivity | null)[] = [];
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsTyping && b.link.supportsTyping).toBe(true));
    b.link["options"].events!.onPeerTyping = (_typing, activity) => { seen.push(activity); };
    a.link.setTyping(true, { kind: "recording" });
    await vi.waitFor(() => expect(b.link.peerTypingActivity).toEqual({ kind: "recording" }));
    a.link.setTyping(true, { kind: "thinking", status: "Transcribing your audio…" });
    await vi.waitFor(() => expect(b.link.peerTypingActivity).toEqual({ kind: "thinking", status: "Transcribing your audio…" }));
    a.link.setTyping(false);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(false));
    expect(seen).toEqual([{ kind: "recording" }, { kind: "thinking", status: "Transcribing your audio…" }, null]);
    expect(typingSent(a)).toEqual([
      '{"t":"paired-typing","s":"start","kind":"recording"}',
      '{"t":"paired-typing","s":"start","kind":"thinking","status":"Transcribing your audio…"}',
      '{"t":"paired-typing","s":"stop"}',
    ]);
  });

  it("ends when the session does", async () => {
    const { a, b } = pair();
    await live(a, b);
    await vi.waitFor(() => expect(b.link.supportsTyping).toBe(true));
    a.link.setTyping(true);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(true));
    await a.link.stop(false);
    await vi.waitFor(() => expect(b.link.peerTyping).toBe(false));
  });

  it("an app that does not offer typing/1 gets nothing, and what it sends is not shown", async () => {
    const { a, b } = pair({ b: { typingSupport: false } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.sessionOffers.peer).not.toBeNull());
    expect(a.link.supportsTyping).toBe(false);
    a.link.setTyping(true);
    b.link.setTyping(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(typingSent(a)).toEqual([]);
    expect(typingSent(b)).toEqual([]);
    expect(b.link.peerTyping).toBe(false);
    expect(a.link.peerTyping).toBe(false);
  });

  it("an older app that never says its capabilities gets nothing", async () => {
    const { a, b } = pair({ drop: { b: data => data.includes('"t":"paired-capabilities"') } });
    await live(a, b);
    await vi.waitFor(() => expect(b.link.supportsTyping).toBe(true));
    expect(a.link.supportsTyping).toBe(false);
    a.link.setTyping(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(typingSent(a)).toEqual([]);
  });

  it("ignores typing from a connection that never authenticated as the pinned contact", async () => {
    const { a } = pair();
    const [mine, theirs] = channelPair();
    a.endpoint.onConnection?.({ channel: theirs, binding: { transport: "iroh/1", context: hex("d"), identities: [hex("a"), hex("d")] } });
    for (let i = 0; i < 3; i++) mine.send(JSON.stringify(typingFrame("start")));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(a.typing).toEqual([]);
    expect(a.link.peerTyping).toBe(false);
  });

  it("is not offered on a legacy (unpaired) link", () => {
    const invitation = createLink();
    const link = new GhostLink({
      params: invitation.mine, rtcAvailable: false, typingSupport: true,
      transport: { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "memory", relays: [] }) },
      localFetch: vi.fn(), getServices: () => [], getHostedHttpService: () => undefined,
    } as unknown as GhostLinkOptions);
    link.setTyping(true);
    expect(link.supportsTyping).toBe(false);
  });
});

// The same harness carries wake/1 (WISP 401 § Wake-up push): another capability shared on the live session only.
describe("sharing a wake-up target on a paired session (wake/1)", () => {
  const target = (): WakeTarget => ({
    endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg", vapid: generateVapidKeys(), token: newWakeToken(),
  });

  it("once both offer it: B learns A's target, then that A stopped; each side is told when it can share", async () => {
    const seen: (WakeTarget | null)[] = [];
    const agreed: boolean[] = [];
    const { a, b } = pair({ a: { wakeSupport: true, events: { onWakeSupport: on => agreed.push(on) } }, b: { wakeSupport: true, events: { onPeerWake: t => seen.push(t) } } });
    const mine = target();
    // Not live: nothing goes.
    expect(a.link.sendWake(mine)).toBe(false);
    await live(a, b);
    await vi.waitFor(() => expect(a.link.supportsWake && b.link.supportsWake).toBe(true));
    expect(agreed).toContain(true);
    expect(a.link.sendWake(mine)).toBe(true);
    await vi.waitFor(() => expect(seen).toEqual([mine]));
    expect(a.link.sendWake(null)).toBe(true);
    await vi.waitFor(() => expect(seen).toEqual([mine, null]));
  });

  it("an app that does not offer wake/1 is sent nothing, and what arrives from it anyway is ignored", async () => {
    const seen: unknown[] = [];
    const { a, b } = pair({ a: { wakeSupport: true, events: { onPeerWake: t => seen.push(t) } } });
    await live(a, b);
    await vi.waitFor(() => expect(a.link.sessionOffers.peer).not.toBeNull());
    expect(a.link.supportsWake).toBe(false);
    expect(a.link.sendWake(target())).toBe(false);
    b.link["channel"]!.send(JSON.stringify({ t: "paired-wake", w: null }));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(seen).toEqual([]);
    expect(a.sent.some(data => data.includes('"paired-wake"'))).toBe(false);
  });
});
