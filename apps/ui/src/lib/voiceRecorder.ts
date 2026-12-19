import { VOICE_LIMITS, VOICE_METER, downsamplePeaks, recordingMime, voiceFileName, voiceLevel, type VoiceMeta } from "@ghostly/core";
import { holdAudioFocus } from "./audioSession";
import { preferredDevice } from "./mediaDevices";

/**
 * One voice recording: the microphone, a MediaRecorder in a type every Ghostly can play,
 * and a level meter whose readings become the waveform sent with the file. The microphone
 * is released the moment recording stops, is cancelled or fails, so the system's
 * microphone indicator goes out with it.
 */
export type MicrophoneProblem = "denied" | "unavailable" | "unsupported";

export class MicrophoneError extends Error {
  constructor(readonly problem: MicrophoneProblem, message: string) {
    super(message);
    this.name = "MicrophoneError";
  }
}

export const MICROPHONE_MESSAGES: Record<MicrophoneProblem, string> = {
  denied: "No access to the microphone. Allow it in your browser or system settings.",
  unavailable: "No microphone found. Connect one, or close the app using it.",
  unsupported: "This browser can't record voice messages.",
};

export interface Recording {
  file: File;
  voice: VoiceMeta;
}

/** Shorter than this is a slip of the finger, not a message. */
export const MIN_RECORDING_MS = 500;

function recorderType(): { recorder: string; file: string } | null {
  if (typeof MediaRecorder === "undefined") return null;
  return recordingMime((type) => MediaRecorder.isTypeSupported(type));
}

/** Whether this page can record at all: a microphone API and a type to record in. */
export function canRecordVoice(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && recorderType() !== null;
}

function micError(error: unknown): MicrophoneError {
  const name = error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException) ? (error as Error).name : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return new MicrophoneError("denied", MICROPHONE_MESSAGES.denied);
  return new MicrophoneError("unavailable", MICROPHONE_MESSAGES.unavailable);
}

export class VoiceRecorder {
  /** The latest level, 0-1, while recording. */
  onLevel?: (level: number) => void;
  /** The recording reached the longest a voice message may be; it is paused until the caller decides. */
  onLimit?: () => void;
  /** The microphone went (unplugged, taken away) and the recorder stopped by itself: what was recorded is kept, to send or discard. */
  onEnded?: () => void;
  /** Set by `stop` when it gave nothing back because the microphone heard nothing at all: every reading was silence. */
  silent = false;

  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private context: AudioContext | null = null;
  private meter: ReturnType<typeof setInterval> | null = null;
  private chunks: Blob[] = [];
  private readonly levels: number[] = [];
  private type: { recorder: string; file: string } | null = null;
  /** On the monotonic clock (`performance.now()`): the device's clock being set mid-recording changes nothing. */
  private startedAt = 0;
  private before = 0;
  private closed = false;
  /** Running now (not paused): the time since `startedAt` counts. */
  private running = false;
  /** Stop or cancel asked the recorder to stop: its `stop` is not the microphone going. */
  private stopping = false;
  private endedAlone = false;
  /**
   * Readings measured by a running analyser, and whether any of them heard a sound. A suspended AudioContext (one made
   * outside a tap on iOS) reads silence whatever the microphone takes in: those readings tell nothing.
   */
  private measured = 0;
  private heard = false;
  /** The audio this recording holds, from the microphone's ask until it is let go of (lib/audioSession.ts). */
  private focus: (() => void) | null = null;

  /** Asks for the microphone and starts recording. Rejects with a `MicrophoneError`. */
  async start(): Promise<void> {
    this.type = recorderType();
    if (!this.type || !navigator.mediaDevices?.getUserMedia) throw new MicrophoneError("unsupported", MICROPHONE_MESSAGES.unsupported);
    this.focus ??= holdAudioFocus();
    let stream: MediaStream;
    try {
      // The microphone chosen in Settings → Audio & video, or the default when it is not connected.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: preferredDevice("audioinput") } });
    } catch (error) {
      this.focus?.();
      this.focus = null;
      throw micError(error);
    }
    // Cancelled while the permission prompt was up: give the microphone straight back.
    if (this.closed) { for (const track of stream.getTracks()) track.stop(); this.focus?.(); this.focus = null; return; }
    this.stream = stream;
    try {
      const recorder = new MediaRecorder(stream, { mimeType: this.type.recorder, audioBitsPerSecond: VOICE_LIMITS.audioBitsPerSecond });
      recorder.ondataavailable = (event) => { if (event.data.size > 0) this.chunks.push(event.data); };
      // Every track ended (the microphone unplugged, or taken by the system): the recorder stops by itself, with its
      // last data. The time recorded until then is kept, and the recording waits to be sent or discarded.
      recorder.addEventListener("stop", () => {
        if (this.stopping) return;
        if (this.running) this.before += performance.now() - this.startedAt;
        this.running = false;
        this.endedAlone = true;
        this.release();
        this.onEnded?.();
      });
      // A timeslice keeps what is recorded so far playable for the preview.
      recorder.start(1000);
      this.recorder = recorder;
    } catch (error) {
      this.release();
      throw new MicrophoneError("unsupported", error instanceof Error ? error.message : MICROPHONE_MESSAGES.unsupported);
    }
    this.startedAt = performance.now();
    this.running = true;
    this.startMeter(stream);
  }

  get recording(): boolean {
    return this.recorder?.state === "recording";
  }

  /** The microphone ended under the recording (see `onEnded`): it can be sent or discarded, not resumed. */
  get ended(): boolean {
    return this.endedAlone;
  }

  get paused(): boolean {
    return this.recorder?.state === "paused";
  }

  /** Milliseconds recorded, pauses left out. */
  elapsed(): number {
    return this.before + (this.recording ? performance.now() - this.startedAt : 0);
  }

  /** The waveform so far, for the preview of a paused recording. */
  peaks(bars?: number): number[] {
    return downsamplePeaks(this.levels, bars);
  }

  /** The last `count` levels, oldest first: the live waveform. */
  recentLevels(count: number): number[] {
    return this.levels.slice(-count);
  }

  pause(): void {
    if (!this.recording) return;
    this.before += performance.now() - this.startedAt;
    this.running = false;
    this.recorder!.pause();
  }

  resume(): void {
    if (!this.paused || this.before >= VOICE_LIMITS.maxDurationMs) return;
    this.startedAt = performance.now();
    this.running = true;
    this.recorder!.resume();
  }

  /** What is recorded so far, playable, without stopping. */
  async preview(): Promise<Blob> {
    const recorder = this.recorder;
    if (recorder && recorder.state !== "inactive") {
      await new Promise<void>((resolve) => {
        const done = () => { recorder.removeEventListener("dataavailable", done); resolve(); };
        recorder.addEventListener("dataavailable", done);
        try { recorder.requestData(); } catch { done(); }
        // Some engines have nothing new to hand over while paused, and say nothing.
        setTimeout(done, 400);
      });
    }
    return new Blob(this.chunks, { type: this.type?.file });
  }

  /** Stops, lets go of the microphone, and returns the recording (null when too short to be one). */
  async stop(): Promise<Recording | null> {
    const recorder = this.recorder;
    const duration = Math.min(this.elapsed(), VOICE_LIMITS.maxDurationMs);
    if (recorder && recorder.state !== "inactive") {
      this.stopping = true;
      await new Promise<void>((resolve) => {
        recorder.addEventListener("stop", () => resolve(), { once: true });
        recorder.stop();
      });
    }
    const peaks = this.peaks();
    this.release();
    const type = this.type?.file;
    if (!type || duration < MIN_RECORDING_MS || this.chunks.length === 0) return null;
    // A microphone that handed over only silence (muted, or held by the system): nothing in it to listen to.
    if (this.measured > 0 && this.measured === this.levels.length && !this.heard) { this.silent = true; return null; }
    const timestamp = Date.now();
    const file = new File(this.chunks, voiceFileName(type, timestamp), { type, lastModified: timestamp });
    this.chunks = [];
    return { file, voice: { duration: Math.round(duration), peaks } };
  }

  /** Throws the recording away and lets go of the microphone. */
  cancel(): void {
    const recorder = this.recorder;
    if (recorder && recorder.state !== "inactive") {
      recorder.ondataavailable = null;
      this.stopping = true;
      try { recorder.stop(); } catch { /* already stopping */ }
    }
    this.chunks = [];
    this.release();
  }

  private startMeter(stream: MediaStream): void {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    let analyser: AnalyserNode | null = null;
    let samples: Float32Array<ArrayBuffer> | null = null;
    try {
      if (Context) {
        this.context = new Context();
        analyser = this.context.createAnalyser();
        analyser.fftSize = VOICE_METER.window;
        this.context.createMediaStreamSource(stream).connect(analyser);
        samples = new Float32Array(analyser.fftSize);
      }
    } catch {
      // No meter: the recording still works, drawn flat.
      analyser = null;
    }
    this.meter = setInterval(() => {
      if (this.elapsed() >= VOICE_LIMITS.maxDurationMs && this.recording) {
        this.pause();
        this.onLimit?.();
      }
      if (!this.recording) return;
      let level = 0;
      if (analyser && samples) {
        analyser.getFloatTimeDomainData(samples);
        level = voiceLevel(samples);
        if (this.context?.state === "running") {
          this.measured += 1;
          if (level > 0) this.heard = true;
        }
      }
      this.levels.push(level);
      this.onLevel?.(level);
    }, VOICE_METER.intervalMs);
  }

  private release(): void {
    this.closed = true;
    if (this.meter) clearInterval(this.meter);
    this.meter = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    void this.context?.close().catch(() => {});
    this.context = null;
    this.focus?.();
    this.focus = null;
  }
}
