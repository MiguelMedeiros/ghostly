import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEVICES_EVENT,
  EMPTY_DEVICES,
  canPickSpeaker,
  chooseDevice,
  deviceSource,
  listDevices,
  loadDeviceChoices,
  resolveDevice,
  trackDevice,
  watchDevices,
  type DeviceChoices,
  type DeviceKind,
  type DeviceList,
} from "../lib/mediaDevices";
import type { GroupCall } from "./useGroupCall";

/** What the call hook (`useWebRTC`, or a group call's `useGroupCall`) gives this one. */
interface CallMediaControls {
  callState: string;
  /** What the call captures now: only its tracks are read. */
  localStream: { getAudioTracks(): MediaStreamTrack[]; getVideoTracks(): MediaStreamTrack[] } | null;
  isVideoOff: boolean;
  isScreenSharing: boolean;
  canSwitchDevices: boolean;
  switchMicrophone: (deviceId: string | null) => Promise<void>;
  switchCamera: (deviceId: string | null) => Promise<void>;
}

/**
 * A device went away mid-call and the default took over (or none could), the chosen one came back, or one chosen in
 * the call could not be opened.
 */
export interface DeviceNotice {
  kind: DeviceKind;
  type: "lost" | "gone" | "back" | "failed";
  name: string;
  /** For "back": the device to switch back to. */
  id?: string;
}

export interface CallDevices {
  list: DeviceList;
  /** What each kind uses now: a device id, or "" for the default. */
  current: Record<DeviceKind, string>;
  /** The speaker the call plays on (undefined: the default), for `setSinkId`. */
  speaker: string | undefined;
  /** Whether a speaker can be chosen here. */
  speakers: boolean;
  choose: (kind: DeviceKind, deviceId: string) => void;
  notice: DeviceNotice | null;
  dismiss: () => void;
  switchBack: () => void;
  /** The keyboard focus or the pointer is on the notice (true) or left it (false): its time stops, then starts over. */
  hold: (held: boolean) => void;
}

/** How long a notice stays. */
export const DEVICE_NOTICE_MS = 10_000;

/** Browsers' "follow the system" entries, which are the default. */
const followsSystem = (id: string | undefined) => !id || id === "default" || id === "communications";

/**
 * The device menu of a call and what keeps it honest: switching the microphone, camera and speaker live (a
 * choice made here is this profile's from then on, and one made in Settings during the call reaches it too), and
 * following headsets in and out. When the device a call
 * uses disappears, the call goes on with the default and says so; when the chosen one comes back, it offers
 * to switch back. Null where the call's media cannot switch devices or no call is on.
 */
export function useCallDevices(webrtc: CallMediaControls): CallDevices | null {
  const active = webrtc.callState !== "idle" && webrtc.callState !== "incoming" && webrtc.canSwitchDevices;
  const [list, setList] = useState<DeviceList>(EMPTY_DEVICES);
  const [speaker, setSpeaker] = useState<string | undefined>();
  const [notice, setNoticeState] = useState<DeviceNotice | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noticeUp = useRef(false);
  /** The focus or the pointer is on the notice: it does not run out under someone reading it or about to Switch back. */
  const held = useRef(false);

  const startTimer = useCallback(() => {
    clearTimeout(timer.current);
    if (noticeUp.current && !held.current) timer.current = setTimeout(() => {
      noticeUp.current = false;
      setNoticeState(null);
    }, DEVICE_NOTICE_MS);
  }, []);
  const setNotice = useCallback((next: DeviceNotice | null) => {
    noticeUp.current = !!next;
    setNoticeState(next);
    startTimer();
  }, [startTimer]);
  const hold = useCallback((on: boolean) => {
    held.current = on;
    startTimer();
  }, [startTimer]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const audioTrack = webrtc.localStream?.getAudioTracks()[0];
  const cameraOn = !webrtc.isVideoOff && !webrtc.isScreenSharing;
  const videoTrack = cameraOn ? webrtc.localStream?.getVideoTracks()[0] : undefined;
  const micNow = trackDevice(audioTrack);
  const cameraNow = trackDevice(videoTrack);

  // What the call is using, read fresh by the device checks below.
  const state = useRef({ webrtc, micNow, cameraNow, audioTrack, videoTrack, speaker, cameraOn, list });
  state.current = { webrtc, micNow, cameraNow, audioTrack, videoTrack, speaker, cameraOn, list };
  /** The choices this call last followed: a change elsewhere (Settings, another page) is what differs from them. */
  const followed = useRef<DeviceChoices>({});
  /** A choice made in this call's menu, which switches by itself. */
  const choosing = useRef(false);
  /** A switch is under way: the device checks wait for it instead of starting another. */
  const busy = useRef(false);
  /** The devices changed while a switch was under way: they are checked again once it ends, with what it left on. */
  const missed = useRef(false);
  const [recheck, setRecheck] = useState(0);
  /** What was told this call (`<kind>:<id>` a device offered back, `<kind>:missing` a loss), so each is told once. */
  const offered = useRef(new Set<string>());
  /** Counts the calls that ended: a fall back that fails once its call is over has no call left to tell. */
  const callsEnded = useRef(0);

  const run = useCallback(async (work: () => Promise<void>) => {
    busy.current = true;
    try {
      await work();
    } catch {
      // The call goes on with what it had.
    } finally {
      busy.current = false;
      if (missed.current) {
        missed.current = false;
        setRecheck((n) => n + 1);
      }
    }
  }, []);

  /** After the devices changed: falls back from a device that went away, offers one that came back. */
  const check = useCallback(async (next: DeviceList) => {
    if (busy.current) {
      missed.current = true;
      return;
    }
    if (!next.named) return;
    const { webrtc: call, micNow: mic, cameraNow: camera, audioTrack: audio, videoTrack: video, speaker: sink, cameraOn: showing } = state.current;
    const gone = (kind: DeviceKind, id: string | undefined, track?: MediaStreamTrack) =>
      track?.readyState === "ended" || (!followsSystem(id) && !next[kind].some((d) => d.id === id));
    /** A loss is told now; the chosen device coming back is offered again, and not told missing on top. */
    const lost = (kind: DeviceKind, name: string) => {
      for (const key of [...offered.current]) if (key.startsWith(`${kind}:`)) offered.current.delete(key);
      offered.current.add(`${kind}:missing`);
      setNotice({ kind, type: "lost", name });
    };
    // Devices that went together (a webcam's camera and microphone, a headset's microphone and speaker) all fall back
    // in this one check: the next one, while the first switches, would find it busy, and a gone device says no more.
    // The notice names the first; when the default cannot be opened (it was the only one), that is said instead.
    const falls: { kind: DeviceKind; name: string; to: () => Promise<void> }[] = [];
    if (audio && gone("audioinput", mic, audio)) falls.push({ kind: "audioinput", name: audio.label, to: () => call.switchMicrophone(null) });
    if (showing && video && gone("videoinput", camera, video)) falls.push({ kind: "videoinput", name: video.label, to: () => call.switchCamera(null) });
    const sinkGone = !!sink && !next.audiooutput.some((d) => d.id === sink);
    if (sinkGone) {
      // The chosen speaker under the id it was saved with, which the browser no longer uses: found by its name, it
      // is still there, and the call plays on it with nothing to tell.
      const chosen = loadDeviceChoices().audiooutput;
      const found = chosen?.id === sink ? resolveDevice("audiooutput", next).id : undefined;
      if (found && found !== sink) setSpeaker(found);
      else {
        lost("audiooutput", chosen?.label ?? "");
        setSpeaker(undefined);
      }
    }
    for (const fall of [...falls].reverse()) lost(fall.kind, fall.name);
    if (falls.length) {
      let failed = false;
      const thisCall = callsEnded.current;
      await run(async () => {
        for (const fall of falls) {
          try {
            await fall.to();
          } catch {
            // Refused after the call ended (the Linux Desktop opens the default slowly): no call left to tell, and the
            // notice would come up in the next one, even one placed or answered meanwhile.
            if (!failed && callsEnded.current === thisCall) setNotice({ kind: fall.kind, type: "gone", name: fall.name });
            failed = true;
          }
        }
      });
    }
    if (sinkGone || falls.length) return;

    const choices = loadDeviceChoices();
    // The chosen device was not there when the call started: it began on the default, and says so once.
    for (const kind of ["audioinput", "videoinput", "audiooutput"] as const) {
      const { missing } = resolveDevice(kind, next, choices);
      if (!missing || (kind === "videoinput" && !showing) || (kind === "audiooutput" && !canPickSpeaker()) || offered.current.has(`${kind}:missing`)) continue;
      offered.current.add(`${kind}:missing`);
      setNotice({ kind, type: "lost", name: missing });
      return;
    }

    // The chosen device is back (it went, or was missing when the call started), and the call is not using it: offer
    // it, once. Only after a loss: a call still setting up its speaker has nothing to offer.
    const now: Partial<Record<DeviceKind, string | undefined>> = { audioinput: mic, videoinput: showing ? camera : undefined, audiooutput: sink };
    for (const kind of ["audioinput", "videoinput", "audiooutput"] as const) {
      const chosen = choices[kind];
      if (!chosen || !offered.current.has(`${kind}:missing`) || (kind === "videoinput" && !showing) || (kind === "audiooutput" && !canPickSpeaker())) continue;
      if (kind !== "audiooutput" && now[kind] === undefined) continue;
      const { id } = resolveDevice(kind, next, choices);
      if (!id || id === now[kind] || offered.current.has(`${kind}:${id}`)) continue;
      offered.current.add(`${kind}:${id}`);
      setNotice({ kind, type: "back", name: chosen.label, id });
      return;
    }
  }, [run, setNotice]);

  // The devices, while a call is on: now, at every plug and unplug, and after a switch that one came during.
  useEffect(() => {
    if (!active) return;
    let live = true;
    const update = () => {
      void listDevices().then((next) => {
        if (!live) return;
        setList(next);
        void check(next);
      });
    };
    update();
    const stop = watchDevices(update);
    return () => {
      live = false;
      stop();
    };
  }, [active, check, recheck]);

  // An unplugged microphone or camera may end its track before the device list says anything.
  useEffect(() => {
    if (!active) return;
    const tracks = [audioTrack, videoTrack].filter((t): t is NonNullable<typeof t> => !!t);
    // A list that comes after the call ended (unplugged as it hung up) is not checked: it would tell the next call.
    const ended = () => {
      const thisCall = callsEnded.current;
      void listDevices().then((next) => {
        if (callsEnded.current !== thisCall) return;
        setList(next);
        void check(next);
      });
    };
    tracks.forEach((t) => t.addEventListener?.("ended", ended));
    return () => tracks.forEach((t) => t.removeEventListener?.("ended", ended));
  }, [active, audioTrack, videoTrack, check]);

  // The speaker the profile chose, from the start of each call; the offers are made again in the next call.
  useEffect(() => {
    if (!active) {
      callsEnded.current++;
      setSpeaker(undefined);
      setNotice(null);
      offered.current.clear();
      return;
    }
    if (canPickSpeaker()) setSpeaker(loadDeviceChoices().audiooutput?.id);
  }, [active, setNotice]);

  // Where the call's sound plays outside the page (Linux Desktop's native calls), the speaker goes there too.
  useEffect(() => {
    if (active) deviceSource()?.playCallOn(speaker);
  }, [active, speaker]);
  // A device chosen in Settings (or on another page of the app) while the call is on: the call switches to it, the
  // same way as from its own menu.
  useEffect(() => {
    if (!active) return;
    followed.current = loadDeviceChoices();
    const follow = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== null && !event.key.endsWith("media_devices")) return;
      const was = followed.current;
      const next = loadDeviceChoices();
      followed.current = next;
      if (choosing.current) return;
      const changed = (["audioinput", "videoinput", "audiooutput"] as const).filter((kind) => (next[kind]?.id ?? "") !== (was[kind]?.id ?? ""));
      if (changed.length === 0) return;
      const { webrtc: call, micNow: mic, cameraNow: camera, cameraOn: showing, list: devices } = state.current;
      for (const kind of changed) for (const key of [...offered.current]) if (key.startsWith(`${kind}:`)) offered.current.delete(key);
      setNotice(null);
      /** The device to use now: the chosen one as this page knows it, or the default (null) when it is not here. */
      const target = (kind: DeviceKind) => (next[kind] ? resolveDevice(kind, devices, next).id ?? null : null);
      const using = (id: string | undefined) => (followsSystem(id) ? null : id);
      if (changed.includes("audiooutput") && canPickSpeaker()) setSpeaker(target("audiooutput") ?? undefined);
      const micTo = changed.includes("audioinput") ? target("audioinput") : undefined;
      const cameraTo = changed.includes("videoinput") && showing ? target("videoinput") : undefined;
      if ((micTo === undefined || micTo === using(mic)) && (cameraTo === undefined || cameraTo === using(camera))) return;
      void run(async () => {
        if (micTo !== undefined && micTo !== using(mic)) await call.switchMicrophone(micTo);
        if (cameraTo !== undefined && cameraTo !== using(camera)) await call.switchCamera(cameraTo);
      });
    };
    window.addEventListener(DEVICES_EVENT, follow);
    window.addEventListener("storage", follow);
    return () => {
      window.removeEventListener(DEVICES_EVENT, follow);
      window.removeEventListener("storage", follow);
    };
  }, [active, run, setNotice]);

  const choose = useCallback((kind: DeviceKind, deviceId: string) => {
    const device = list[kind].find((d) => d.id === deviceId);
    const was = loadDeviceChoices()[kind] ?? null;
    const save = (choice: typeof was) => {
      choosing.current = true;
      try {
        chooseDevice(kind, choice);
      } finally {
        choosing.current = false;
      }
    };
    save(deviceId ? { id: deviceId, label: device?.label ?? "" } : null);
    setNotice(null);
    const { webrtc: call } = state.current;
    if (kind === "audioinput" || kind === "videoinput") {
      const thisCall = callsEnded.current;
      void run(async () => {
        try {
          await (kind === "audioinput" ? call.switchMicrophone(deviceId || null) : call.switchCamera(deviceId || null));
        } catch (error) {
          // Held by another app, or refused: the call keeps the one it had, and so does the profile, unless another
          // choice was made since. Said, or the menu's click would seem to do nothing; not in a call placed or
          // answered since, which never asked for it.
          if ((loadDeviceChoices()[kind]?.id ?? "") === deviceId) save(was);
          if (callsEnded.current === thisCall) setNotice({ kind, type: "failed", name: device?.label ?? "" });
          throw error;
        }
      });
    } else setSpeaker(deviceId || undefined);
  }, [list, run, setNotice]);

  const switchBack = useCallback(() => {
    if (notice?.type === "back" && notice.id) choose(notice.kind, notice.id);
  }, [notice, choose]);

  // One object while what it says stays the same: a call's window (`GroupCallView`) is drawn again only when it changes.
  const choices: DeviceChoices = active ? loadDeviceChoices() : {};
  const shown = (id: string | undefined, kind: DeviceKind) => (id === undefined ? resolveDevice(kind, list, choices).id ?? "" : followsSystem(id) ? "" : id);
  const audioinput = active ? shown(micNow, "audioinput") : "";
  const videoinput = !active ? "" : cameraOn ? shown(cameraNow, "videoinput") : resolveDevice("videoinput", list, choices).id ?? "";
  const speakers = active && canPickSpeaker() && list.audiooutput.length > 0;
  return useMemo(() => !active ? null : {
    list,
    current: { audioinput, videoinput, audiooutput: speaker ?? "" },
    speaker,
    speakers,
    choose,
    notice,
    dismiss: () => setNotice(null),
    switchBack,
    hold,
  }, [active, list, audioinput, videoinput, speaker, speakers, choose, notice, setNotice, switchBack, hold]);
}

/**
 * A group call's devices, as a 1:1 call's (`useGroupCall` while `on`): its speaker, the Devices menu, a choice made in
 * Settings during the call, and the default taking over from an unplugged device. The microphone and camera switch in
 * the call's own LiveKit tracks; a shared screen is a track of its own there, so the camera is read beside it.
 */
export function useGroupCallDevices(call: GroupCall, on: boolean): CallDevices | null {
  const mic = call.micTrack;
  const camera = call.local.tracks.camera ?? null;
  const localStream = useMemo(() => ({ getAudioTracks: () => (mic ? [mic] : []), getVideoTracks: () => (camera ? [camera] : []) }), [mic, camera]);
  return useCallDevices({
    callState: on ? call.status : "idle",
    localStream,
    isVideoOff: !call.local.camera,
    isScreenSharing: false,
    canSwitchDevices: true,
    switchMicrophone: call.switchMicrophone,
    switchCamera: call.switchCamera,
  });
}
