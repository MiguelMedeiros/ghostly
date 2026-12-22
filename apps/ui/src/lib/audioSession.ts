import { anyCallOn, subscribeCalls } from "@ghostly/react";

/**
 * How the page's sound meets what other apps play, where the engine lets the page say (WebKit's
 * `navigator.audioSession`, Safari 16.4+). The app's cues (lib/sounds.ts) are "ambient": they mix with a video or music
 * playing in another app, which paused for each message on an iPhone and did not start again. A call (and its ring), a
 * recording and a voice message, audio file or video the person plays take the audio as before: while one holds it
 * (`holdAudioFocus`), the type is the engine's own again, and the cues leave it alone.
 */
type AudioSessionType = "auto" | "playback" | "transient" | "transient-solo" | "ambient" | "play-and-record";

const audioSession = (): { type: AudioSessionType } | undefined =>
  typeof navigator === "undefined" ? undefined : (navigator as { audioSession?: { type: AudioSessionType } }).audioSession;

let holds = 0;
/** The type the cues put "ambient" in place of, while theirs is the one set; null when they set none. */
let before: AudioSessionType | null = null;

function set(type: AudioSessionType): void {
  const session = audioSession();
  try { if (session && session.type !== type) session.type = type; } catch { /* the engine keeps its own */ }
}

/** A cue is about to wake the sounds' output: it mixes with other apps' audio, unless a call or a player holds it. */
export function cueAudioSession(): void {
  const session = audioSession();
  if (!session || holds) return;
  if (before === null) before = session.type;
  set("ambient");
}

/** The sounds' output is let go of: the type is put back to what it was before the cues. */
export function cuesQuiet(): void {
  if (before === null) return;
  set(before);
  before = null;
}

/**
 * Every call on (the app's call registry: a 1:1 call from the moment it is placed or answered, a group call while
 * joined) holds the audio until it ends. Returns what stops following them.
 */
export function holdAudioForCalls(): () => void {
  let release: (() => void) | null = null;
  const follow = () => {
    if (anyCallOn()) release ??= holdAudioFocus();
    else { release?.(); release = null; }
  };
  follow();
  const stop = subscribeCalls(follow);
  return () => { stop(); release?.(); release = null; };
}

/** A call, a recording or a player takes the audio until the returned function is called (once). */
export function holdAudioFocus(): () => void {
  holds++;
  cuesQuiet();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holds--;
  };
}
