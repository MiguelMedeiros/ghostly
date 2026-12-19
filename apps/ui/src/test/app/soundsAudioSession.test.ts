import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// covers: app.attention.sounds

/**
 * On an iPhone, a message's sound paused the video or music another app played (YouTube), and it did not start again.
 * The app's sounds are "ambient" where the engine lets the page say (WebKit's `navigator.audioSession`): they mix with
 * other apps' audio. A call, a recording or a player the person starts still takes the audio.
 */
class FakeAudioContext {
  static made: FakeAudioContext[] = [];
  state: AudioContextState = "suspended";
  currentTime = 0;
  destination = {};
  /** The session's type each time the context was resumed: what WebKit decides the audio by. */
  resumedAs: string[] = [];
  constructor() { FakeAudioContext.made.push(this); }
  resume() { this.resumedAs.push(session.type); this.state = "running"; return Promise.resolve(); }
  suspend() { this.state = "suspended"; return Promise.resolve(); }
  close() { this.state = "closed"; return Promise.resolve(); }
  decodeAudioData() { return Promise.reject(new Error("no decoder")); }
  createGain() { return { connect: (to: unknown) => to, gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
  createOscillator() { return { type: "sine", connect: (to: unknown) => to, frequency: { setValueAtTime() {} }, start() {}, stop() {} }; }
  createBufferSource() { return { buffer: null, connect: (to: unknown) => to, start() {}, stop() {} }; }
}

let session: { type: string };
let sounds: typeof import("../../lib/sounds");
let audioSession: typeof import("../../lib/audioSession");
let uninstall: () => void;
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
/** Past the gate's gap between two notices (soundGate.ts), which drops a second one sooner. */
const NOTICE_GAP = 1_500;

beforeEach(async () => {
  vi.useFakeTimers();
  FakeAudioContext.made = [];
  session = { type: "auto" };
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
  Object.defineProperty(navigator, "audioSession", { value: session, configurable: true });
  vi.resetModules();
  sounds = await import("../../lib/sounds");
  audioSession = await import("../../lib/audioSession");
  uninstall = sounds.installAudioGestures();
  document.dispatchEvent(new Event("pointerdown"));
  await vi.advanceTimersByTimeAsync(sounds.SOUNDS_IDLE_MS);
});

afterEach(() => {
  uninstall();
  delete (navigator as { audioSession?: unknown }).audioSession;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the app's sounds and the audio other apps play", () => {
  it("mix with it: a message's sound wakes the output as ambient, and the type is put back once it is let go of", async () => {
    const context = FakeAudioContext.made[0]!;
    expect(context.resumedAs).toEqual(["ambient"]);
    expect(session.type).toBe("auto");
    sounds.playSound("message");
    await flush();
    expect(context.resumedAs).toEqual(["ambient", "ambient"]);
    await vi.advanceTimersByTimeAsync(sounds.SOUNDS_IDLE_MS + 2_000);
    expect(context.state).toBe("suspended");
    expect(session.type).toBe("auto");
  });

  it("leave a call's (or a player's) audio alone: no ambient while one holds it, and a hold takes it back at once", async () => {
    const context = FakeAudioContext.made[0]!;
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
    const release = audioSession.holdAudioFocus();
    expect(session.type).toBe("auto");
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("mention");
    await flush();
    expect(session.type).toBe("auto");
    release();
    await vi.advanceTimersByTimeAsync(sounds.SOUNDS_IDLE_MS + NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(context.resumedAs[context.resumedAs.length - 1]).toBe("ambient");
  });

  it("are no ambient while a call is on, and are again once it ends", async () => {
    const calls = await import("@ghostly/react");
    const call = Symbol("call");
    sounds.playSound("message");
    await flush();
    calls.setCallOn(call, () => {});
    expect(session.type).toBe("auto");
    await vi.advanceTimersByTimeAsync(sounds.SOUNDS_IDLE_MS + 2_000);
    sounds.playSound("hangup");
    await flush();
    expect(session.type).toBe("auto");
    const { resumedAs } = FakeAudioContext.made[0]!;
    expect(resumedAs[resumedAs.length - 1]).toBe("auto");
    calls.setCallOn(call, null);
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
  });

  it("are no ambient while a voice message, audio file or video plays", async () => {
    const playback = await import("../../lib/voicePlayback");
    playback.claimPlayback("voice-1");
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("auto");
    // Another one taking its place still holds it.
    playback.claimPlayback("voice-2");
    playback.releasePlayback("voice-1");
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("auto");
    playback.releasePlayback("voice-2");
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
  });
});

describe("a call ringing in", () => {
  it("rings as before, not mixed under another app's audio, and the sounds mix again once it stops", async () => {
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
    const stop = sounds.startRinging("ring");
    await flush();
    expect(session.type).toBe("auto");
    await vi.advanceTimersByTimeAsync(3_500);
    expect(session.type).toBe("auto");
    stop();
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
  });
});

describe("a voice recording", () => {
  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported() { return true; }
    state: RecordingState = "inactive";
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.dispatchEvent(new Event("stop")); }
  }
  const stream = { getTracks: () => [{ stop() {} }] } as unknown as MediaStream;
  const microphone = (getUserMedia: () => Promise<MediaStream>) =>
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });

  beforeEach(() => { vi.stubGlobal("MediaRecorder", FakeMediaRecorder); });
  afterEach(() => { delete (navigator as { mediaDevices?: unknown }).mediaDevices; });

  it("holds the audio while it records, and the sounds mix again once it stops", async () => {
    microphone(async () => stream);
    const { VoiceRecorder } = await import("../../lib/voiceRecorder");
    const recorder = new VoiceRecorder();
    await recorder.start();
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("auto");
    await recorder.stop();
    await vi.advanceTimersByTimeAsync(NOTICE_GAP);
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
  });

  it("lets the audio go when the microphone is refused", async () => {
    microphone(() => Promise.reject(new DOMException("no", "NotAllowedError")));
    const { VoiceRecorder } = await import("../../lib/voiceRecorder");
    await expect(new VoiceRecorder().start()).rejects.toMatchObject({ problem: "denied" });
    sounds.playSound("message");
    await flush();
    expect(session.type).toBe("ambient");
  });
});
