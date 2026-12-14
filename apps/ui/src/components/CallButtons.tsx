import type { Ref } from "react";
import { useI18n } from "../contexts/I18nContext";
import { useToast } from "../hooks/useToast";
import { Toast } from "./ui/Toast";

interface CallButtonsProps {
  /** Why calls cannot start in this chat right now (the title and description of both buttons), or null when they can. */
  blocked: string | null;
  /** A call is already ringing or running. */
  busy: boolean;
  onCall: (withVideo: boolean) => void;
  /** A phone's header: the voice call alone, as large as ⋮ beside it; the video call is a row of the ⋮ menu. */
  phone?: boolean;
  /** The voice call button: where the focus goes back when a call answered from elsewhere ends (CallOverlay's returnFocus). */
  audioRef?: Ref<HTMLButtonElement>;
}

/**
 * The chat header's call buttons: a voice call and a video call. There is no button for the screen here: it is
 * shared from inside a call, voice or video (CallOverlay).
 */
export function CallButtons({ blocked, busy, onCall, phone, audioRef }: CallButtonsProps) {
  const { t } = useI18n();
  // `aria-disabled`, not `disabled`: a disabled button gives up the keyboard focus, and the call that ends has nowhere
  // to give it back; nor is it reached at all, so the reason in its title (its description, the label being its name)
  // is never heard, and a phone has no hover to show it.
  const off = !!blocked || busy;
  // A press on a button that is off says why on screen: a title shows only on hover, which a phone does not have.
  const why = useToast();
  const press = (withVideo: boolean) => {
    if (blocked) why.show(blocked);
    else if (!busy) onCall(withVideo);
  };
  // The full header (a desktop, a wide column): a thumb's 44 px on any touch screen, a phone on its side or a tablet
  // too, where `max-md` alone left them 34 px.
  const wide = "p-2 touch:p-0 touch:w-[44px] touch:h-[44px] touch:flex touch:items-center touch:justify-center";
  const offLook = "aria-disabled:opacity-30 aria-disabled:cursor-not-allowed aria-disabled:hover:text-text-secondary aria-disabled:hover:bg-transparent";
  return (
    <>
      {/* Audio call button */}
      <button
        ref={audioRef}
        onClick={() => press(false)}
        aria-disabled={off || undefined}
        className={`${phone ? "w-[44px] h-[44px] flex items-center justify-center" : wide} text-text-secondary hover:text-accent rounded-full hover:bg-surface-hover transition-colors cursor-pointer ${offLook}`}
        title={blocked ?? t("calls.audio")}
        aria-label={t("calls.audio")}
        data-testid="call-audio"
      >
        <svg
          width={phone ? 20 : 18}
          height={phone ? 20 : 18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
      </button>
      {/* Video call button */}
      {!phone && <button
        onClick={() => press(true)}
        aria-disabled={off || undefined}
        className={`${wide} text-text-secondary hover:text-accent rounded-full hover:bg-surface-hover transition-colors cursor-pointer ${offLook}`}
        title={blocked ?? t("calls.video")}
        aria-label={t("calls.video")}
        data-testid="call-video"
      >
        <svg
          width="18"
          height="18"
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
      </button>}
      {/* Under the header, near the button pressed: at the bottom of the window it sat over the message field's + and emoji. */}
      <Toast toast={why.toast} onDismiss={why.dismiss} place="header" testId="call-blocked" />
    </>
  );
}
