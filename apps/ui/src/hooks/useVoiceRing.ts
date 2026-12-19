import { useEffect, useRef } from "react";
import { voiceLevel } from "@ghostly/core";
import { useIsLocked } from "../contexts/LockScreenContext";
import type { LevelSource } from "../lib/voiceLevels";
import { usePageShown } from "./usePageShown";

/** From this level on, a side is speaking; a breath or a fan stays under it. */
export const SPEAKING = 0.06;
/** The mark stays this long after the last loud moment, so it does not blink between words. */
const HOLD_MS = 400;
/** The ring moves in tenths: a steady voice wavers by hundredths, and every write would repaint the call window. */
const STEP = 10;
/** A width of the ring stays at least this long: a voice swings at every tick, and every new width redraws the call window. */
const WIDTH_HOLD_MS = 320;

/** Reads `stream`'s loudness with an analyser: what gives the level now, and what closes it. None without sound, or in an engine with no analyser. */
export function analysed(stream: MediaStream | null): { read: () => number; stop: () => void } | null {
  if (!stream || stream.getAudioTracks().length === 0) return null;
  const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  let context: AudioContext | null = null;
  try {
    context = new Context();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    if (context.state === "suspended") void context.resume().catch(() => {});
    const samples = new Float32Array(analyser.fftSize);
    const made = context;
    return {
      read: () => {
        analyser.getFloatTimeDomainData(samples);
        return voiceLevel(samples);
      },
      stop: () => void made.close().catch(() => {}),
    };
  } catch {
    // No analyser in this engine: the call goes on, with no mark.
    void context?.close().catch(() => {});
    return null;
  }
}

/**
 * Who is speaking in a call: while `on`, the element holding the returned ref says `data-speaking` and carries
 * `--voice-level` (0 to 1, in tenths), read every 80 ms from an analyser on `stream`'s sound and written only when it
 * changes, each level held at least `WIDTH_HOLD_MS` (the first one, and 0 when they stop, at once). The sound is only measured,
 * here on this device: nothing of it is played or sent. Where the page cannot hear the call (a Linux Desktop call
 * keeps its sound in Rust), `source` says the level instead; with neither, nothing is marked. Nothing is read while the
 * page is hidden (the app out of sight in a call, a tab in the background), or while the lock screen covers the call:
 * the ring is drawn for nobody, and each side's analyser kept an audio context and its timer running for the whole call.
 */
export function useVoiceRing<T extends HTMLElement>(stream: MediaStream | null, on: boolean, source?: LevelSource) {
  const ref = useRef<T>(null);
  const shown = usePageShown();
  const locked = useIsLocked();
  const inSight = shown && !locked;
  useEffect(() => {
    const el = ref.current;
    if (!on || !inSight || !el) return;
    let told = 0;
    const meter = source ? { read: () => told, stop: source((level) => { told = level; }) } : analysed(stream);
    if (!meter) return;
    let heardAt = -Infinity;
    let shown = "";
    let shownAt = -Infinity;
    const timer = setInterval(() => {
      const level = meter.read();
      // On the monotonic clock: on the device's, a clock set back mid-call held the mark and the ring's width as they
      // were for as long as the step.
      const now = performance.now();
      if (level >= SPEAKING) heardAt = now;
      const speaking = now - heardAt < HOLD_MS;
      const said = speaking ? (Math.round(level * STEP) / STEP).toFixed(1) : "0";
      if (el.dataset.speaking !== String(speaking)) el.dataset.speaking = String(speaking);
      if (said !== shown && (said === "0" || now - shownAt >= WIDTH_HOLD_MS)) {
        el.style.setProperty("--voice-level", (shown = said));
        shownAt = said === "0" ? -Infinity : now;
      }
    }, 80);
    return () => {
      clearInterval(timer);
      meter.stop();
      delete el.dataset.speaking;
      el.style.removeProperty("--voice-level");
    };
  }, [stream, on, inSight, source]);
  return ref;
}
