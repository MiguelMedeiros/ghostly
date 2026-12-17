import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../contexts/I18nContext";
import { raiseDialog, raisedOver, useBackCloses, useTabTrap } from "../hooks/useDismiss";
import { useFocusKept } from "../hooks/useFocusKept";
import { initial } from "../lib/initial";
import { callWindowShown } from "../lib/serviceWindows";

interface IncomingCallNotificationProps {
  peerName: string;
  hasVideo: boolean;
  /**
   * Answered. `overDialog`: the card was raised over a dialog that is open still (Add a device, with its code): the page
   * under it stays, since leaving it would close the dialog and end what runs in it.
   */
  onAcceptAudio: (overDialog: boolean) => void;
  onAcceptVideo: (overDialog: boolean) => void;
  onReject: () => void;
  /**
   * You are on a call in another chat. The choices are then End and answer (that call ends, then this one is answered
   * as it came: with the camera for a video call) and Decline. Never two calls at once (WISP 601, "On a call already").
   */
  onCall?: boolean;
  /**
   * Delete chat, as in the chat's ⋮ (it asks first, then declines the ring and deletes the chat): a contact who rings
   * again after each Decline can still be removed for good, without a dialog to reach first (agents#8557).
   */
  onDelete?: () => void;
  /**
   * Block contact, as in the chat's ⋮ (it asks first; blocked, the ring stops with nothing sent to the caller, and the
   * contact never rings again). Absent for a contact blocked already, or a chat with no contact's key.
   */
  onBlock?: () => void;
}

const ICON = { width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const DeclineIcon = () => (
  <svg {...ICON} aria-hidden="true">
    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
    <line x1="23" y1="1" x2="1" y2="23" />
  </svg>
);

export const PhoneIcon = () => (
  <svg {...ICON} aria-hidden="true">
    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);

export const VideoIcon = () => (
  <svg {...ICON} aria-hidden="true">
    <path d="M23 7l-7 5 7 5V7z" />
    <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
  </svg>
);

const ROUND = "w-14 h-14 max-md:w-[72px] max-md:h-[72px] shrink-0 rounded-full flex items-center justify-center transition-colors cursor-pointer";
/** The round Decline and Accept buttons, shared with the lock screen's ringing card (LockScreen.tsx). */
export const DECLINE = `${ROUND} bg-danger-fill text-white hover:bg-danger-fill/80`;
export const ACCEPT = `${ROUND} bg-accent text-on-accent hover:bg-accent-hover`;

/**
 * Each card's box, and where its focus goes back to. Two chats can ring at once: the second card's target is then the
 * first's box, and once that one is gone the focus goes on to where the first's would have, never to the page.
 */
const focusBackOf = new WeakMap<HTMLElement, HTMLElement | null>();

export function IncomingCallNotification({
  peerName,
  hasVideo,
  onAcceptAudio,
  onAcceptVideo,
  onReject,
  onCall = false,
  onDelete,
  onBlock,
}: IncomingCallNotificationProps) {
  const { t } = useI18n();
  const box = useRef<HTMLDialogElement>(null);
  const nameId = useId(), kindId = useId(), hintId = useId();
  // Over a contact's app too (the web draws it over everything): it closes first, so the call is seen and can take the keys.
  useEffect(callWindowShown, []);
  // A call over everything: said at once, and the keys stay in it. The focus goes to the box, not to Accept, so an
  // Enter typed into the message a moment later does not answer; it goes back where it was once the ringing stops.
  useTabTrap(box);
  // Back (Android's back gesture) answers nothing either: it would move the page hidden under the ringing, or leave the
  // app. The call takes an entry again.
  useBackCloses(() => {});
  // Where the focus was as it began to ring, read before the card opens: showModal() moves it into the card.
  const opener = useRef<Element | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = document.activeElement;
  // A modal <dialog> of its own, last in the browser's top layer: over an open dialog (Delete chat?, Forward, Add a
  // device, Join profile) that stays as it was, inert under the card, with what runs in it (a pairing's code, its
  // digits): a ring is no Close. Once the card goes, the dialog under it takes the keys again. A close the page can't
  // refuse (Back, Escape pressed again with no other input) shows it again at once, as the lock screen does.
  useLayoutEffect(() => {
    const card = box.current;
    if (!card) return;
    const show = () => {
      if (card.open || !card.isConnected) return;
      try { raiseDialog(card); } catch { card.setAttribute("open", ""); }
    };
    show();
    card.addEventListener("close", show);
    return () => card.removeEventListener("close", show);
  }, []);
  useEffect(() => {
    const before = opener.current as HTMLElement | null;
    const card = box.current;
    if (card) focusBackOf.set(card, before);
    card?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement && document.activeElement !== document.body) return;
      let back = before;
      // The target may be a button inside a card gone (the user had tabbed to it): the card that held it has the entry.
      while (back && !back.isConnected) back = focusBackOf.get(back.closest<HTMLElement>(".incoming-call") ?? back) ?? null;
      back?.focus({ preventScroll: true });
    };
  }, []);
  // A newer offer of the contact's can take the ringing call's place as the other kind (useWebRTC): the card stays and
  // its kind changes. That change is said once, politely; one of the same kind says nothing. Accept video goes with a
  // video call: had it the focus, the focus goes to Accept audio, never to the page under the card (Enter would do
  // nothing). The focus is never moved onto Accept video: an Enter meant for audio must not turn the camera on.
  // On a call, End and answer is the one Accept and stays across the change, but it now answers as the new kind: going
  // to video, the focus leaves it for the card. Going to audio it stays, since it then answers with no camera.
  const [kind, setKind] = useState({ video: hasVideo, changed: false });
  if (kind.video !== hasVideo) setKind({ video: hasVideo, changed: true });
  const acceptAudio = useRef<HTMLButtonElement>(null);
  const endAndAnswer = useRef<HTMLButtonElement>(null);
  const focusWasInside = useRef(false);
  focusWasInside.current = !!box.current?.contains(document.activeElement);
  const shownVideo = useRef(hasVideo);
  useLayoutEffect(() => {
    if (shownVideo.current === hasVideo) return;
    shownVideo.current = hasVideo;
    if (!focusWasInside.current) return;
    if (!box.current?.contains(document.activeElement)) (acceptAudio.current ?? box.current)?.focus({ preventScroll: true });
    else if (hasVideo && endAndAnswer.current && document.activeElement === endAndAnswer.current) box.current.focus({ preventScroll: true });
  }, [hasVideo]);
  // Its choices change while it rings (the call that was on ends: End and answer becomes Accept): the focus on the one
  // that went stays in the box, not on the page under it. After the kind's effect above (effects run in order), which
  // sends the focus of an Accept video gone with the kind to Accept audio first.
  useFocusKept(box);
  // Escape is taken at its keydown, so the browser makes no close request of it: the card answers nothing to it.
  const escape = (event: KeyboardEvent<HTMLDialogElement>) => { if (event.key === "Escape") event.preventDefault(); };
  const acceptAudioCall = () => onAcceptAudio(!!box.current && raisedOver(box.current));
  const acceptVideoCall = () => onAcceptVideo(!!box.current && raisedOver(box.current));
  return (
    // A plain dimmed backdrop: a backdrop blur is drawn again with every frame anything under it moves. Centred on the
    // whole window, not in the card a dialog draws (`dialog:modal` in index.css shrinks it below the notch).
    <dialog ref={box} role="alertdialog" aria-modal="true" aria-labelledby={nameId} aria-describedby={onCall ? `${kindId} ${hintId}` : kindId} tabIndex={-1}
      data-testid="incoming-call" data-on-call={onCall || undefined} onKeyDown={escape} onCancel={(event) => event.preventDefault()}
      style={{ top: 0, bottom: 0, maxHeight: "none" }}
      className="incoming-call m-auto w-[calc(100%_-_2rem)] max-w-sm border-0 bg-surface-alt text-text-primary rounded-2xl p-8 shadow-2xl text-center space-y-6 focus:outline-none animate-fade-in backdrop:bg-black/60 max-md:backdrop:bg-chat-bg">
      {/* Avatar */}
      <div className="flex flex-col items-center gap-3">
        <div aria-hidden="true" className="w-20 h-20 rounded-full bg-surface-hover flex items-center justify-center animate-ring-pulse">
          <span className="text-text-muted text-2xl">
            {initial(peerName)}
          </span>
        </div>
        {/* A long name with no space in it (a contact's name takes 30 characters) breaks anywhere, inside the card. */}
        <div className="max-w-full">
          <p id={nameId} dir="auto" className="text-text-primary text-lg font-medium [overflow-wrap:anywhere]">{peerName}</p>
          <p id={kindId} className="text-text-muted text-sm">
            {hasVideo ? t("calls.incomingVideo") : t("calls.incomingAudio")}
          </p>
          {onCall && <p id={hintId} className="text-text-secondary text-sm mt-1">{t("calls.endsCurrent")}</p>}
        </div>
      </div>

      {/* The answers, and under them Block contact and Delete chat, kept together: on a phone they sit at the bottom, in thumb reach. */}
      <div className="incoming-call-answers flex flex-col items-center gap-4">
        {onCall ? (
          // On a call already: two choices, each named under its button, since no icon says "End and answer".
          <div className="flex items-start justify-center gap-10 max-md:gap-6">
            <div className="flex w-24 flex-col items-center gap-2">
              <button onClick={onReject} className={DECLINE} title={t("calls.decline")} aria-label={t("calls.decline")}>
                <DeclineIcon />
              </button>
              <span aria-hidden="true" className="text-text-secondary text-xs">{t("calls.decline")}</span>
            </div>
            <div className="flex w-24 flex-col items-center gap-2">
              <button ref={endAndAnswer} onClick={hasVideo ? acceptVideoCall : acceptAudioCall} className={ACCEPT} data-testid="end-and-answer"
                title={t("calls.endAndAnswer")} aria-label={t("calls.endAndAnswer")}>
                {hasVideo ? <VideoIcon /> : <PhoneIcon />}
              </button>
              <span aria-hidden="true" className="text-text-secondary text-xs">{t("calls.endAndAnswer")}</span>
            </div>
          </div>
        ) : (
          // On a phone the gap gives way first (the screen less its 2rem sides and three 72px buttons), so on a
          // 320-375px phone the buttons stay round instead of being squeezed into ovals.
          <div className="flex items-center justify-center gap-4 max-md:gap-[clamp(0.5rem,calc((100vw-4rem-216px)/2),3rem)]">
            <button onClick={onReject} className={DECLINE} title={t("calls.decline")} aria-label={t("calls.decline")}>
              <DeclineIcon />
            </button>
            <button ref={acceptAudio} onClick={acceptAudioCall} className={ACCEPT} title={t("calls.acceptAudio")} aria-label={t("calls.acceptAudio")}>
              <PhoneIcon />
            </button>
            {hasVideo && (
              <button onClick={acceptVideoCall} className={ACCEPT} title={t("calls.acceptVideo")} aria-label={t("calls.acceptVideo")}>
                <VideoIcon />
              </button>
            )}
          </div>
        )}
        {/* Block contact and Delete chat side by side, wrapping on a narrow phone or in a long language. */}
        {(onBlock || onDelete) && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {onBlock && (
              <button type="button" onClick={onBlock} data-testid="incoming-call-block"
                className="min-h-11 rounded-lg px-4 text-sm text-danger-ink hover:bg-danger/15 focus-visible:ring-2 focus-visible:ring-danger">
                {t("chat.menu.block")}
              </button>
            )}
            {onDelete && (
              <button type="button" onClick={onDelete} data-testid="incoming-call-delete-chat"
                className="min-h-11 rounded-lg px-4 text-sm text-danger-ink hover:bg-danger/15 focus-visible:ring-2 focus-visible:ring-danger">
                {t("sidebar.deleteChat")}
              </button>
            )}
          </div>
        )}
      </div>
      {/* In the card from the start, empty until a newer offer changes the call's kind: a region added with its text
          is not read by every screen reader. */}
      <p role="status" className="sr-only" data-testid="incoming-call-kind-said">
        {kind.changed ? t(kind.video ? "calls.nowVideo" : "calls.nowAudio") : ""}
      </p>
    </dialog>
  );
}
