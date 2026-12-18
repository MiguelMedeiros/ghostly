import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { CallState } from "../lib/types";
import { CORNERS, useFloatingBox, type Corner } from "../hooks/useFloatingBox";
import type { CallDevices } from "../hooks/useCallDevices";
import { applySpeaker, type DeviceKind } from "../lib/mediaDevices";
import { useI18n } from "../contexts/I18nContext";
import { useIsLocked } from "../contexts/LockScreenContext";
import { useBackCloses, useTabTrap } from "../hooks/useDismiss";
import { useFocusCameFrom } from "../hooks/useFocusCameFrom";
import { useFocusKept } from "../hooks/useFocusKept";
import { MOBILE_QUERY } from "../hooks/useIsMobile";
import { canTakeFocus } from "../lib/focus";
import { useVoiceRing } from "../hooks/useVoiceRing";
import { callLevels } from "../lib/voiceLevels";
import { Menu, MenuItem } from "./Menu";
import { initial } from "../lib/initial";
import { errorText } from "../lib/errorText";
import { readingTime } from "../lib/readingTime";
import { fillNames } from "../lib/fillNodes";
import { callWindowShown, watchWindowFilled, windowFilledNow } from "../lib/serviceWindows";
// `mm:ss`, or `h:mm:ss` past the hour (an hour and five minutes read 65:00 before); the lock screen shows it too.
import { callTime as formatDuration } from "../lib/callUnderLock";

interface CallOverlayProps {
  callState: CallState;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  isMuted: boolean;
  /** We are sending no picture at all: an audio call, or a camera turned off. */
  isVideoOff: boolean;
  /** We are sending our screen instead of the camera. */
  isScreenSharing?: boolean;
  /** The shared screen's sound goes with it, or not (the picture alone): the sharing notice says which. */
  screenSound?: boolean;
  /** Offer the camera button: the call has a video lane our side may send on. */
  canSendVideo?: boolean;
  /** The share button works: that lane, in a browser that can capture the screen. */
  canShareScreen?: boolean;
  /**
   * The share button shows, turned off, with this reason: the screen could be captured, but this call cannot carry it.
   * In English, as the call hook and the Desktop media layer say it; shown in the app's language (lib/errorText.ts).
   */
  screenShareUnavailable?: string | null;
  /** Why sharing the screen just failed, in English as the call hook says it; shown in the app's language. */
  screenShareError?: string | null;
  /** The peer is sending a picture. */
  remoteHasVideo: boolean;
  /** The peer's picture is its screen. */
  remoteIsScreenSharing?: boolean;
  callStartedAt: number | null;
  /** The connected call lost its path and is getting it back: it says so in place of its clock. */
  reconnecting?: boolean;
  peerName: string;
  onHangUp: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onToggleScreenShare?: () => void;
  /** The chat is off screen. The call rides along in its small window until you go back to it. */
  pinned?: boolean;
  onReturnToChat?: () => void;
  /**
   * Where the focus goes when the call ends and what had it before is gone: a call answered by a ringing card's End and
   * answer (the card and the call that was on both gone) had no button of its own to go back to. Null off screen.
   */
  returnFocus?: () => HTMLElement | null;
  /** Where to hang the call window, so it does not go off screen with its chat. */
  layer?: HTMLElement | null;
  /** The microphone, camera and speaker menu, where the call can switch them (`useCallDevices`). */
  devices?: CallDevices | null;
  /**
   * What the chat says about the call while it is on (a camera refused mid-call, the system pausing the microphone):
   * inside the whole window, which a screen reader reads alone (`aria-modal`); beside the small one, which is not modal.
   */
  notices?: ReactNode;
}

const MINI_KEY = "ghostly_call_mini";

/**
 * A call's round button at rest (microphone and camera on, share, devices, the small window's), in the 1:1 call and the
 * group call. Their window follows the theme (`bg-chat-bg`), so the button does too: the theme's raised surface under
 * its ink, inside an edge in the muted ink, 3:1 or more on the window, on a tile and over a picture in every colour
 * theme. White on a 10 % white tint was about 1.0:1 on a light theme's pale window: the buttons all but vanished.
 */
export const CALL_BUTTON = "border border-field-border bg-surface-hover text-text-primary";

/**
 * A ref for one of the call's <video>s or its <audio> that takes the stream back from the element as it leaves the page:
 * the call ends, or the camera is turned off. Left holding the stream, WebKitGTK kept its player for as long as the
 * page lived, with its GStreamer threads and sockets: two threads and nine sockets more after each video call on Linux.
 */
function useMediaRef<T extends HTMLMediaElement>(ref: RefObject<T | null>): (element: T | null) => (() => void) | undefined {
  return useCallback((element: T | null) => {
    ref.current = element;
    if (!element) return undefined;
    return () => {
      element.srcObject = null;
      if (ref.current === element) ref.current = null;
    };
  }, [ref]);
}

/** Corner grips of a floating box; they show when the pointer is over it. */
function Grips({ handleProps }: { handleProps: (corner: Corner) => Record<string, unknown> }) {
  return (
    <>
      {CORNERS.map((corner) => (
        <div key={corner} className={`float-grip float-grip-${corner}`} {...handleProps(corner)} />
      ))}
    </>
  );
}

export function CallOverlay({
  callState,
  localStream,
  remoteStream,
  isMuted,
  isVideoOff,
  isScreenSharing = false,
  screenSound = true,
  canSendVideo = false,
  canShareScreen = false,
  screenShareUnavailable = null,
  screenShareError = null,
  remoteHasVideo,
  remoteIsScreenSharing = false,
  callStartedAt,
  reconnecting = false,
  peerName,
  onHangUp,
  onToggleMute,
  onToggleVideo,
  onToggleScreenShare,
  pinned = false,
  onReturnToChat,
  returnFocus,
  layer,
  devices = null,
  notices,
}: CallOverlayProps) {
  const { t, language } = useI18n();
  // A shared screen has to be seen whole; a face can be cropped to fill the window. A screen is one whatever its size:
  // a window or a busy link's 960 × 540 was cropped to its middle, 26% of it on a phone held upright.
  const [remoteIsWide, setRemoteIsWide] = useState(false);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const localVideo = useMediaRef(localVideoRef);
  const remoteVideo = useMediaRef(remoteVideoRef);
  const remoteAudio = useMediaRef(remoteAudioRef);
  const [duration, setDuration] = useState(0);

  // The call can shrink into a floating window, so the chat underneath stays usable.
  // Away from its own chat it has no choice: the small window is all there is.
  const [miniPreference, setMiniState] = useState(() => localStorage.getItem(MINI_KEY) === "1");
  const mini = pinned || miniPreference;
  const setMini = (next: boolean) => {
    setMiniState(next);
    try {
      localStorage.setItem(MINI_KEY, next ? "1" : "0");
    } catch {
      // only a preference
    }
  };
  // The layout's own query: `innerWidth` is whole, and a 767.5 px window (a zoom, a display scale) rounds to 768.
  const phone = window.matchMedia(MOBILE_QUERY).matches;
  // On a touch screen the small window's buttons take a thumb on 44 px (index.css): five of them, Hang up apart, and
  // the row clear of the corner grips below it need 264 × 168. At 190 × 136 they were 32 px, 5 px apart.
  const touch = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const miniWindow = useFloatingBox(
    "ghostly_call_window_box",
    () => (phone
      ? touch ? { x: window.innerWidth - 280, y: window.innerHeight - 272, w: 264, h: 168 } : { x: window.innerWidth - 206, y: window.innerHeight - 240, w: 190, h: 136 }
      : { x: window.innerWidth - 364, y: window.innerHeight - 316, w: 340, h: 220 }),
    // With a phone's keyboard up the window keeps to what it leaves: above the message field, or a one-line bar over
    // the chat's header (`compact`) where there is no room for it (a phone on its side). It covered the field's end and
    // its Send, or stood behind the keyboard with Mute and End call.
    { enabled: mini, minWidth: touch ? 264 : 190, minHeight: touch ? 168 : 128, keyboard: touch },
  );
  const compact = mini && miniWindow.compact;

  // Whole-screen, the call covers its chat: the focus comes into it and Tab stays in it, as with a ringing call. Not in
  // the small window: the chat beside it is in use. Either way, what had the focus (the button that started the call)
  // has it back when the call ends with the focus gone with it: a call ended from the small window's own End call, or
  // by the contact while the focus was on its Mute, left it on the page body. With no such button left (End and
  // answer), the chat's own call button has it, as after a call started from there. With another chat open, both are in
  // its hidden chat and take nothing: the place the focus came into the small window from (that chat's message field).
  const box = miniWindow.boxProps.ref;
  const opener = useRef<HTMLElement | null>(null);
  const fallback = useRef(returnFocus);
  fallback.current = returnFocus;
  const cameFrom = useFocusCameFrom(box);
  // Over a contact's app too (the web draws it over everything): it closes first, so Mute and End call are in reach.
  useEffect(callWindowShown, []);
  // A video made to fill the window after it (Desktop on Linux) is drawn over everything: the small window stays over
  // it, and so does the whole one its Back to full screen opens.
  const overVideo = useSyncExternalStore(watchWindowFilled, windowFilledNow);
  const stack = overVideo ? "z-[2147483001]" : "z-50";
  useTabTrap(box, !mini);
  // Back (Android's back gesture) takes it to the small window, as a phone's own call screen does: the chat under it
  // stays where it was. It went back under the call (a chat to the list), and the next Back left the app mid-call. For
  // this call only: the window's button is the choice kept; stored, one Back opened every later call small.
  useBackCloses(() => setMiniState(true), !mini);
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    if (box.current && !box.current.contains(active)) {
      if (active && active !== document.body) opener.current = active;
      if (!mini) box.current.focus({ preventScroll: true });
    }
    return () => {
      const before = [opener.current, fallback.current?.(), cameFrom.current].find(canTakeFocus);
      if (before && (!document.activeElement || document.activeElement === document.body)) before.focus({ preventScroll: true });
    };
  }, [mini, box, cameFrom]);
  // The device notice goes by its Switch back, its close or its time, maybe with the focus on it: the focus goes to
  // the Devices button it is about, not to the page's body.
  useFocusKept(box, () => box.current?.querySelector<HTMLElement>("[data-testid=call-devices]") ?? null);

  // Your own picture keeps the shape of what it shows (camera or screen), so there are never bars around it.
  const [selfAspect, setSelfAspect] = useState(4 / 3);
  const selfView = useFloatingBox(
    "ghostly_call_self_view_box",
    () => (phone ? { x: window.innerWidth - 136, y: 64, w: 120, h: 90 } : { x: window.innerWidth - 256, y: 16, w: 240, h: 180 }),
    { enabled: !mini, aspect: selfAspect, minWidth: phone ? 96 : 140 },
  );

  // Under the lock screen nobody sees either picture: the videos let go of their streams, and have them back at the
  // unlock. The contact's voice is the <audio>'s, which goes on. Kept, both drew 20 frames a second under it all call.
  const locked = useIsLocked();
  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) return;
    if (locked) {
      if (video.srcObject) video.srcObject = null;
    } else if (localStream) {
      // The picture only: the self view is muted anyway. On Linux the microphone's track is a silent stand-in
      // (the sound stays in Rust), and with it in the stream WebKitGTK never loaded the picture: paused, 0 frames.
      video.srcObject = new MediaStream(localStream.getVideoTracks());
    }
    // The element is recreated when the camera is turned back on, so it needs its stream again.
  }, [localStream, isVideoOff, locked]);

  useEffect(() => {
    const video = remoteVideoRef.current;
    if (!video) return;
    if (locked) {
      if (video.srcObject) video.srcObject = null;
    } else if (remoteStream && video.srcObject !== remoteStream) {
      video.srcObject = remoteStream;
    }
  }, [remoteStream, locked]);

  useEffect(() => {
    if (!remoteStream || !remoteAudioRef.current) return;
    
    if (remoteAudioRef.current.srcObject !== remoteStream) {
      remoteAudioRef.current.srcObject = remoteStream;
    }
  }, [remoteStream]);

  // The peer's sound plays from the <audio> alone (the picture is muted), on the chosen speaker.
  const speaker = devices?.speaker;
  useEffect(() => {
    void applySpeaker(remoteAudioRef.current, speaker).catch(() => {});
  }, [speaker, remoteStream]);

  useEffect(() => {
    if (callState !== "connected" || !callStartedAt) {
      setDuration(0);
      return;
    }
    // Under the lock screen its own clock is the one seen (`callUnderLock`): this one rests, and reads the call's time
    // again as soon as the lock is gone.
    if (locked) return;
    // Counted on the monotonic clock from what had passed when the window started counting: the device's clock put
    // forward or back mid-call moves the time of day, not the call's length. From the wall clock, an hour ahead read
    // 1:00:06 six seconds in, and an hour back -1:-59:-54.
    const from = performance.now() - Math.max(0, Date.now() - callStartedAt);
    const count = () => setDuration(Math.floor((performance.now() - from) / 1000));
    count();
    const interval = setInterval(count, 1000);
    return () => clearInterval(interval);
  }, [callState, callStartedAt, locked]);

  const statusText = {
    offering: t("calls.outgoing"),
    answering: t("calls.connecting"),
    connecting: t("calls.connecting"),
    connected: reconnecting ? t("calls.reconnecting") : formatDuration(duration),
    idle: "",
    incoming: "",
    ended: t("calls.ended"),
  }[callState];

  const showRemoteVideo = remoteHasVideo && remoteStream && callState === "connected";
  // Who is speaking: the contact's avatar wears a ring as wide as their voice is loud.
  // A Linux Desktop call keeps its sound in Rust: the page hears neither side, and the call says both levels.
  const told = callLevels(localStream);
  const peerRing = useVoiceRing<HTMLDivElement>(remoteStream, callState === "connected" && !showRemoteVideo, told?.peer);
  // And yours, beside it, in a call where no picture of you shows: your own ring, quiet while you are muted.
  const showSelf = callState === "connected" && !showRemoteVideo && isVideoOff;
  const selfRing = useVoiceRing<HTMLDivElement>(localStream, showSelf && !isMuted, told?.own);
  // A screen in place of the camera leaves the camera off, and its button says so.
  const cameraOn = !isVideoOff && !isScreenSharing;
  // Sharing is never a surprise, to either side. The contact's name its own <bdi>: "Ana (2)" keeps its brackets on its side in Arabic.
  // The share button pressed while it is off says why on screen, as the chat header's call buttons do: its title shows
  // only on hover, which a keyboard, a screen reader and a phone never give. It goes once read (`readingTime`).
  const [shareOff, setShareOff] = useState<{ id: number; text: string } | null>(null);
  const shareOffText = !canShareScreen && screenShareUnavailable ? errorText(screenShareUnavailable, t) : null;
  useEffect(() => {
    if (!shareOff) return;
    const timer = setTimeout(() => setShareOff(null), readingTime(shareOff.text, language, 5_000));
    return () => clearTimeout(timer);
  }, [shareOff, language]);
  const sharingNotice = callState !== "connected" ? null
    : isScreenSharing && remoteIsScreenSharing ? fillNames(t("calls.sharing.both"), { name: peerName })
    : isScreenSharing ? t("calls.sharing.you")
    : remoteIsScreenSharing ? fillNames(t("calls.sharing.peer"), { name: peerName }) : null;

  // Hung outside the chat, which may be off screen; the call is not. Whole-screen it is modal to a screen reader too:
  // its browse mode walked out of it into the chat list, the chat and the composer it covers, which Tab cannot reach.
  const callWindow = createPortal(
    <div
      {...miniWindow.boxProps}
      data-testid="call-window"
      data-mini={mini}
      data-compact={compact || undefined}
      {...(mini ? {} : { role: "dialog", "aria-modal": true, "aria-label": peerName, tabIndex: -1 })}
      className={
        mini
          ? `call-mini floating fixed ${stack} bg-chat-bg flex flex-col items-center justify-center rounded-xl border border-border shadow-2xl`
          : `fixed inset-0 ${stack} bg-chat-bg/95 max-md:bg-chat-bg flex flex-col items-center justify-center focus:outline-none`
      }
    >
      {mini && !compact && <Grips handleProps={miniWindow.handleProps} />}
      {/* The one-line bar's who (index.css): the contact's picture or avatar, which says it otherwise, has no room there. */}
      {compact && <p dir="auto" title={peerName} className="call-compact-name min-w-0 truncate text-text-primary text-sm font-medium">{peerName}</p>}
      {/* Shrink to a floating window, or back to the whole screen */}
      <button
        onClick={() => (pinned ? onReturnToChat?.() : setMini(!mini))}
        className={`call-resize absolute top-4 left-4 z-20 w-11 h-11 rounded-full ${CALL_BUTTON} hover:bg-border-bright flex items-center justify-center cursor-pointer transition-colors`}
        title={pinned ? t("calls.window.chat") : mini ? t("calls.window.full") : t("calls.window.small")}
        data-testid="call-minimize"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          {mini ? <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /> : <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />}
        </svg>
      </button>

      {/* What a screen reader hears as the call moves on: the state line below says Calling... and Connecting... itself,
          and once connected this says so, while the line turns into the clock, which is never read out as it runs. */}
      <p role="status" className="sr-only" data-testid="call-state-spoken">{callState !== "connected" ? "" : reconnecting ? t("calls.reconnecting") : t("calls.connected")}</p>

      {/* Remote audio: the only element that plays the peer's sound */}
      <audio ref={remoteAudio} autoPlay playsInline className="hidden" data-testid="remote-audio" />

      {/* Remote video (always rendered, visibility controlled). Muted: it shows the same stream as the <audio>, and
          with both playing it the peer's voice came out twice. */}
      <video
        ref={remoteVideo}
        autoPlay
        playsInline
        muted
        data-testid="remote-video"
        onResize={(e) => setRemoteIsWide(e.currentTarget.videoWidth >= 1000)}
        className={`absolute inset-0 w-full h-full bg-black ${remoteIsWide || remoteIsScreenSharing ? "object-contain" : "object-cover"} ${showRemoteVideo ? "" : "hidden"}`}
      />
      
      {/* Placeholder when no remote video */}
      {!showRemoteVideo && (
        <div className="call-sides flex items-end justify-center gap-10 max-w-full px-4">
          <div className="call-peer min-w-0 flex flex-col items-center gap-4">
            <div ref={peerRing} data-testid="call-peer-avatar" className="call-avatar shrink-0 w-24 h-24 rounded-full bg-surface-hover flex items-center justify-center">
              <span className="text-text-muted text-3xl">
                {initial(peerName)}
              </span>
            </div>
            {/* Cut with "…" when long: its title shows it whole, as the ringing card does. */}
            <p dir="auto" title={peerName} className="call-name max-w-full truncate text-text-primary text-lg font-medium">{peerName}</p>
          </div>
          {showSelf && (
            <div className="call-peer call-self flex flex-col items-center gap-4">
              <div ref={selfRing} data-testid="call-self-avatar" data-muted={isMuted} className="call-avatar shrink-0 w-16 h-16 rounded-full bg-surface-hover flex items-center justify-center">
                <span className="text-text-muted text-xl">{initial(t("calls.you"))}</span>
              </div>
              <p className="call-name text-text-muted text-lg">{t("calls.you")}</p>
            </div>
          )}
        </div>
      )}

      {/* Status. Over the contact's picture (`data-over-picture`) it is white with a shadow (index.css). The whole window
          keeps it clear of the corner button (44 px at 1rem past the safe area) on both sides, so it stays centred: on
          a 320 px phone "Llamada de audio  Reconectando..." started at 49 px, under the button, which ends at 60. */}
      <div className={`call-top absolute top-8 left-0 right-0 text-center z-10 ${mini ? "" : "px-[calc(3.75rem+env(safe-area-inset-left))]"}`}>
        <p className="text-text-muted text-sm" data-testid="call-status" data-over-picture={showRemoteVideo ? true : undefined} data-state={callState} data-reconnecting={reconnecting || undefined} role={callState === "connected" ? undefined : "status"}>
          {!remoteHasVideo && isVideoOff && callState === "connected" && (
            <span className="inline-block text-accent">{t("calls.audio")}</span>
          )}
          {/* Each part a block of its own: wrapped, the line breaks between "Llamada de voz" and "Reconectando...". */}
          {statusText && (
            <span className={`inline-block ${callState === "connected" ? "ms-2" : ""}`}>
              {statusText}
            </span>
          )}
        </p>
      </div>

      {/* On a phone your own picture starts at the top right, 64 px down and 120 px wide (`selfView` above), as high as
          its shape makes it: 90 px for a camera held sideways (4:3), 160 px held upright (3:4). The notice goes 16 px
          below that, and over it when the picture is dragged or grown there, or "… is sharing their screen" lost its
          end. A fixed 10.5rem put it 48 px into an upright camera's picture (agents#1630). */}
      {sharingNotice && (
        <p
          role="status"
          data-testid="call-sharing"
          data-self={isScreenSharing}
          data-peer={remoteIsScreenSharing}
          style={phone && !mini ? { top: `calc(${64 + Math.round(120 / selfAspect) + 16}px + env(safe-area-inset-top))` } : undefined}
          className="call-share-notice absolute top-16 left-1/2 -translate-x-1/2 z-20 w-max max-w-[calc(100%-2rem)] flex items-center gap-1.5 rounded-2xl px-3 py-1 text-xs font-medium bg-accent text-on-accent shadow-lg"
        >
          <svg className="shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="4" width="20" height="13" rx="2" />
            <path d="M8 21h8M12 17v4" />
          </svg>
          {/* The whole sentence, on two lines if need be: cut to one, "… está compartiendo su p…" lost what is shared. */}
          <span className="call-notice-words min-w-0 break-words">
            {sharingNotice}
            {/* What your contact gets of your screen's sound: all the system plays (but this page), or nothing when the
                browser gave the picture alone (or the sound was left unticked). Inside the sentence's words, it follows
                them: a box of its own stood beside them as a column, and the small window cut each with its own "…". */}
            {isScreenSharing && (
              <span data-testid="call-sharing-sound" data-sound={screenSound}>
                {` · ${t(screenSound ? "calls.sharing.withSound" : "calls.sharing.noSound")}`}
              </span>
            )}
          </span>
        </p>
      )}

      {/* Local video (picture-in-picture) */}
      {!isVideoOff && localStream && (
        <div
          {...selfView.boxProps}
          onDoubleClick={selfView.reset}
          data-testid="call-self-view"
          title={mini ? undefined : t("calls.selfView")}
          className={`call-preview absolute rounded-lg overflow-hidden border border-border/50 shadow-lg z-10 bg-black ${
            mini ? "top-4 right-4 w-36 h-28" : "floating"
          }`}
        >
          {!mini && <Grips handleProps={selfView.handleProps} />}
          <video
            ref={localVideo}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={(e) => e.currentTarget.videoWidth > 0 && setSelfAspect(e.currentTarget.videoWidth / e.currentTarget.videoHeight)}
            onResize={(e) => e.currentTarget.videoWidth > 0 && setSelfAspect(e.currentTarget.videoWidth / e.currentTarget.videoHeight)}
            className={`w-full h-full object-cover pointer-events-none ${isScreenSharing ? "" : "mirror"}`}
            style={isScreenSharing ? undefined : { transform: "scaleX(-1)" }}
          />
        </div>
      )}

      {screenShareError && (
        <p role="alert" data-testid="share-screen-error"
          className="call-share-error absolute bottom-32 max-md:bottom-[calc(8.5rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-10 w-max max-w-[calc(100%-2rem)] rounded-lg bg-black/70 px-3 py-2 text-center text-xs text-white">
          {errorText(screenShareError, t)}
        </p>
      )}

      {/* Why the share button is off, where a failed share is explained: said again at each press (a new alert). */}
      {shareOff && shareOffText && !screenShareError && (
        <p key={shareOff.id} role="alert" data-testid="share-screen-off"
          className="call-share-error absolute bottom-32 max-md:bottom-[calc(8.5rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-10 w-max max-w-[calc(100%-2rem)] rounded-lg bg-black/70 px-3 py-2 text-center text-xs text-white">
          {shareOffText}
        </p>
      )}

      {!mini && notices}

      {/* Where a failed share is explained: that goes first, for its few seconds, and so does why sharing is off. */}
      {devices?.notice && !screenShareError && !(shareOff && shareOffText) && <DeviceNoticeBar devices={devices} />}

      {/* Controls */}
      <div className="call-controls absolute bottom-12 left-0 right-0 flex items-center justify-center gap-6 max-md:gap-8 z-10">
        {/* Mute */}
        <button
          onClick={onToggleMute}
          className={`call-compact-keep w-14 h-14 max-md:w-16 max-md:h-16 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
            isMuted
              ? "bg-danger/30 text-danger"
              : `${CALL_BUTTON} hover:bg-border-bright`
          }`}
          data-testid="call-mute"
          title={isMuted ? t("calls.unmute") : t("calls.mute")}
        >
          {isMuted ? (
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="1" y1="1" x2="23" y2="23" />
              <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
              <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.49-.35 2.17" />
              <line x1="12" y1="19" x2="12" y2="23" />
              <line x1="8" y1="23" x2="16" y2="23" />
            </svg>
          ) : (
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="23" />
              <line x1="8" y1="23" x2="16" y2="23" />
            </svg>
          )}
        </button>

        {/* Camera: an audio call can turn into a video one right here. */}
        {canSendVideo && (
          <button
            onClick={onToggleVideo}
            className={`w-14 h-14 max-md:w-16 max-md:h-16 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
              !cameraOn
                ? "bg-danger/30 text-danger"
                : `${CALL_BUTTON} hover:bg-border-bright`
            }`}
            data-testid="call-camera"
            title={cameraOn ? t("calls.turnCameraOff") : t("calls.turnCameraOn")}
          >
            {!cameraOn ? (
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="1" y1="1" x2="23" y2="23" />
                <path d="M21 21H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3m3-3h6l2 3h4a2 2 0 0 1 2 2v9.34m-7.72-2.06a4 4 0 1 1-5.56-5.56" />
              </svg>
            ) : (
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M23 7l-7 5 7 5V7z" />
                <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
              </svg>
            )}
          </button>
        )}

        {devices && <DeviceMenu devices={devices} overVideo={overVideo} host={mini ? null : box} />}

        {/* Screen share: in any connected call, voice or video. Where no screen can be captured (phones) it is not here at all. */}
        {(canShareScreen || screenShareUnavailable) && onToggleScreenShare && (
          <button
            onClick={() => (canShareScreen ? onToggleScreenShare() : shareOffText && setShareOff({ id: Date.now(), text: shareOffText }))}
            // `aria-disabled`, not `disabled`: off, it stays in Tab's round, its reason (the title) is its description,
            // and a press says it (above). Disabled, it was skipped, and the reason showed only on hover.
            aria-disabled={!canShareScreen || undefined}
            data-testid="share-screen"
            // Named for what it does next, as the camera and microphone buttons: "Stop sharing, pressed" read as stopped.
            aria-label={isScreenSharing ? t("calls.stopSharing") : t("calls.shareScreen")}
            className={`w-14 h-14 max-md:w-16 max-md:h-16 rounded-full flex items-center justify-center transition-colors cursor-pointer aria-disabled:opacity-40 aria-disabled:cursor-not-allowed ${
              // Its icon is the same on and off: in forced colors, where the accent goes, Highlight tells you are sharing.
              isScreenSharing ? "bg-accent text-on-accent forced-colors:forced-color-adjust-none forced-colors:bg-[color:Highlight] forced-colors:text-[color:HighlightText]" : `${CALL_BUTTON} ${canShareScreen ? "hover:bg-border-bright" : ""}`
            }`}
            title={isScreenSharing ? t("calls.stopSharing") : shareOffText ?? t("calls.shareScreen")}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="4" width="20" height="13" rx="2" />
              <path d="M8 21h8M12 17v4M12 13V8m0 0l-2.5 2.5M12 8l2.5 2.5" />
            </svg>
          </button>
        )}

        {/* Hang up */}
        <button
          onClick={onHangUp}
          className="call-compact-keep w-16 h-16 max-md:w-[72px] max-md:h-[72px] rounded-full bg-danger-fill flex items-center justify-center text-white hover:bg-danger-fill/80 transition-colors cursor-pointer"
          data-testid="call-hang-up"
          title={t("calls.end")}
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
            <line x1="23" y1="1" x2="1" y2="23" />
          </svg>
        </button>
      </div>
    </div>,
    layer ?? document.body,
  );
  return mini && notices ? <>{callWindow}{createPortal(notices, layer ?? document.body)}</> : callWindow;
}

const DEVICE_KINDS_SHOWN: readonly DeviceKind[] = ["audioinput", "videoinput", "audiooutput"];
const KIND_NAME = { audioinput: "settings.media.microphone", videoinput: "settings.media.camera", audiooutput: "settings.media.speaker" } as const;
const NOTICE_TEXT = { lost: "calls.devices.lost", gone: "calls.devices.gone", failed: "calls.devices.failed", back: "calls.devices.back" } as const;

/**
 * The call's device menu: which microphone, camera and speaker, switched without leaving the call. Over a video filling
 * the window (`overVideo`) the call is drawn over it, and so is its menu: at the menus' usual height it opened under both.
 * It hangs in the whole window (`host`), which a screen reader reads alone; on the page's body it was out of its reach.
 * `overPicture`: its button sits on a shared screen, so on a black backing (white at 10% vanished over a bright one).
 */
export function DeviceMenu({ devices, overVideo, overPicture = false, host }: { devices: CallDevices; overVideo: boolean; overPicture?: boolean; host: RefObject<HTMLElement | null> | null }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const label = t("calls.devices.menu");
  const kinds = DEVICE_KINDS_SHOWN.filter((kind) => kind !== "audiooutput" || devices.speakers);
  return (
    <div ref={anchor} className="relative">
      <button
        onClick={() => setOpen(!open)}
        data-testid="call-devices"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="true"
        title={label}
        className={`w-14 h-14 max-md:w-16 max-md:h-16 rounded-full flex items-center justify-center transition-colors cursor-pointer ${overPicture ? (open ? "bg-black/80 text-white" : "bg-black/70 text-white hover:bg-black/80") : open ? "border border-field-border bg-border-bright text-text-primary" : `${CALL_BUTTON} hover:bg-border-bright`}`}
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
          <circle cx="15" cy="6" r="2" />
          <circle cx="9" cy="12" r="2" />
          <circle cx="17" cy="18" r="2" />
        </svg>
      </button>
      <Menu open={open} onClose={() => setOpen(false)} anchorRef={anchor} testId="call-devices-menu" label={label} prefer="up" align="start" portal focusFirst
        stack={overVideo ? "z-[2147483002]" : "z-50"} host={host?.current}>
        {kinds.map((kind, i) => {
          const devicesOfKind = devices.list[kind];
          if (kind !== "audioinput" && devicesOfKind.length === 0) return null;
          const options = [{ id: "", label: t("settings.media.systemDefault") }, ...devicesOfKind.map((d, n) => ({ id: d.id, label: d.label || `${t(KIND_NAME[kind])} ${n + 1}` }))];
          return (
            <div key={kind} role="radiogroup" aria-label={t(KIND_NAME[kind])} className={i > 0 ? "mt-1 pt-1 border-t border-border" : ""}>
              <p className="px-3 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-text-muted">{t(KIND_NAME[kind])}</p>
              {options.map((option) => {
                const chosen = devices.current[kind] === option.id;
                return (
                  <MenuItem key={option.id || "default"} testId={`call-device-${kind}`} radio checked={chosen} data={{ "data-device-id": option.id, "data-chosen": String(chosen) }}
                    icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className={chosen ? "text-accent" : "invisible"}><path d="M5 12l5 5L20 7" /></svg>}
                    onClick={() => { setOpen(false); if (!chosen) devices.choose(kind, option.id); }}>
                    {option.label}
                  </MenuItem>
                );
              })}
            </div>
          );
        })}
      </Menu>
    </div>
  );
}

/** A device went away and the default took over (or none could), the chosen one is back (with the way to switch to it), or one chosen could not be used.
 *  On a phone its buttons take a tap on 44 px (`.tap-target`): the ×'s grows into the 12 px gap, up to Switch back. */
export function DeviceNoticeBar({ devices }: { devices: CallDevices }) {
  const { t } = useI18n();
  const notice = devices.notice!;
  const name = notice.name || t(KIND_NAME[notice.kind]);
  // Its time stops while the keyboard focus or the pointer is on it, or Switch back (offered once) could go from under
  // someone who Tabbed to it or is reading it; it starts over when both have left, or when it goes.
  const on = useRef({ focus: false, pointer: false });
  const { hold } = devices;
  const set = (what: "focus" | "pointer", value: boolean) => {
    on.current[what] = value;
    hold(on.current.focus || on.current.pointer);
  };
  useEffect(() => () => hold(false), [hold]);
  // A newer notice can take its place with the focus on Switch back, which leaves with no blur (a removed element says
  // none): where the focus is, is read again, or the new notice would never run out.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    on.current.focus = !!bar.current?.contains(document.activeElement);
    hold(on.current.focus || on.current.pointer);
  }, [notice, hold]);
  return (
    <div ref={bar} role="status" data-testid="call-device-notice" data-type={notice.type} data-kind={notice.kind}
      onFocus={() => set("focus", true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) set("focus", false); }}
      onPointerEnter={() => set("pointer", true)} onPointerLeave={() => set("pointer", false)}
      className="call-share-error absolute bottom-32 max-md:bottom-[calc(8.5rem+env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 z-10 w-max max-w-[calc(100%-2rem)] flex items-center gap-3 rounded-lg bg-black/70 px-3 py-2 text-xs text-white">
      {/* On two lines if need be: cut to one on a phone, "… desconectado. Usand…" never said what the call uses now. */}
      {/* The device's name its own <bdi>: "HD Pro Webcam C920 (046d:082d)" reads as in the system's list, in Arabic too. */}
      <span className="call-notice-words min-w-0 break-words">{fillNames(t(NOTICE_TEXT[notice.type]), { name })}</span>
      {notice.type === "back" && (
        <button type="button" data-testid="call-device-switch-back" onClick={devices.switchBack}
          className="tap-target shrink-0 rounded-full bg-accent forced-colors:border forced-colors:border-[color:ButtonText] text-on-accent px-2.5 py-1 font-medium cursor-pointer hover:bg-accent-hover">
          {t("calls.devices.switchBack")}
        </button>
      )}
      <button type="button" onClick={devices.dismiss} aria-label={t("common.close")} title={t("common.close")}
        className="tap-target shrink-0 grid place-items-center w-5 h-5 rounded-full text-white/70 hover:text-white cursor-pointer">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </div>
  );
}
