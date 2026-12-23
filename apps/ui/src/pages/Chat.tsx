import { contactTag, publicKeyLabel } from "../lib/publicKeyLabel";
import { usePeerAvatar, usePeerNick, useShareProfile } from "../hooks/useAvatars";
import { PeerAvatar } from "../components/Avatar";
import { AvatarOpener } from "../components/AvatarViewer";
import { useBackdropDismiss, useDialogFocus } from "../hooks/useDismiss";
import { useComposition } from "../hooks/useComposition";
import { useOpenedHeading } from "../hooks/useOpenedHeading";
import { useCopyKey } from "../hooks/useCopyKey";
import { draftDirection } from "../lib/documentLanguage";
import { DeleteChatDialog } from "../components/DeleteChatDialog";
import { isolate } from "../lib/ownStatus";
import { setChatOnCall, setChatRingsIn } from "../lib/chatsOnCall";
import { callHoldsService, useCallService } from "../lib/callService";
import { setCallNoPath, useCallNoPath } from "../lib/callNoPath";
import { asksEachAlone } from "../desktop/androidMediaDenied";
import { createPortal } from "react-dom";
import { ChatHoldDialog, ChatHoldLine } from "../components/ChatHoldDialog";
import { lazyPart } from "../components/LazyPart";
const ContactIdentitiesPanel = lazyPart(
  () => import("../components/identities/ContactIdentitiesPanel").then(m => m.ContactIdentitiesPanel),
  { dialog: true, closeOf: p => p.onClose },
);
import { FaceCorner, IdentityMenuItem, IdentityStack } from "../components/identities/ContactMarks";
import { shownContactName, useChosenProfile, useContactFace } from "../components/identities/contactFace";
import { providerLabel } from "../lib/identities";
import { IdentityShareLine } from "../components/identities/IdentityShareLine";
import { ChatServicesDialog } from "../components/ChatServicesDialog";
const ChatAppsDialog = lazyPart(() => import("../components/apps/ChatAppsDialog").then((m) => m.ChatAppsDialog), { dialog: true, closeOf: (p) => p.onClose });
const LazyPlsEscrowStudioHost = lazy(() => import("../miniapps/PlsEscrowStudioHost").then((m) => ({ default: m.PlsEscrowStudioHost })));
import { ChatAppResumeSlot, ChatAppSlot } from "../components/apps/ChatAppSlot";
import { StudioLoading } from "../components/apps/StudioLoading";
import { appWithContact, chatAppOver, takeOpenRequest, useChatAppCovers, useOpenRequested } from "../lib/apps/running";
import { useToast } from "../hooks/useToast";
import { Toast } from "../components/ui/Toast";
import { openAppInChat, useInstalledApps } from "../lib/apps/installed";
import { rowDaysReader } from "../lib/chatDays";
import { readContactNick, rowPicker, type NickRead } from "../lib/chatRows";
import { useAppsAvailable } from "../lib/apps/flag";
import { appsComposerHint } from "../lib/apps/availability";
import { PinIcon } from "../components/PinIcon";
import { Menu, MenuItem, MenuSeparator } from "../components/Menu";
import { openOnArrow } from "../lib/menuButton";
import { fillNames } from "../lib/fillNodes";
import { useI18n } from "../contexts/I18nContext";
import { InviteCard } from "../components/InviteCard";
import { CopiedStatus, LinkQrDialog } from "../components/chat/LinkQrDialog";
import { CallNoPathNotice } from "../components/CallNoPathNotice";
import { ChatConnection } from "../components/ChatConnection";
import { focus } from "../lib/connection";
import { PairingScene } from "../components/pairing/PairingScene";
import { usePairingProgress } from "../hooks/usePairingProgress";
import { contactArrived } from "../lib/pairingProgress";
import { lazy, memo, Suspense, useEffect, useId, useRef, useState, useCallback, useMemo } from "react";
import { InfoButton } from "../components/layout/Section";
import { Navigate } from "react-router-dom";
import { useChat } from "../hooks/useChat";
import { useComposerTranslation } from "../hooks/useComposerTranslation";
import { forgetSentOriginal, keepSentOriginal } from "../lib/sentOriginals";
import { leftOn, useChatScroll, type ScrollRow } from "../hooks/useChatScroll";
import { useRowWindow } from "../hooks/useRowWindow";
import { JumpToLatest } from "../components/chat/JumpToLatest";
import { DaySections } from "../components/chat/DaySections";
import { useZone } from "../hooks/useZone";
import { useWebRTC } from "../hooks/useWebRTC";
import { useCallDevices } from "../hooks/useCallDevices";
import { preferredDevice } from "../lib/mediaDevices";
import { CallMediaProblem } from "../components/CallMediaProblem";
import { useSettings } from "../contexts/SettingsContext";
import { MessageBubble, sameMessageRow } from "../components/MessageBubble";
import { MessageInput } from "../components/MessageInput";
import { heldOriginal, messageSnippet, quoteFor, replyIndexer, replyTarget, sentReply, type NameOf } from "../lib/replies";
import { useKeptEdit } from "../lib/keptEdits";
import { readReply, replyNow, useKeptReply } from "../lib/keptReplies";
import { buttonsViews, compactPresses } from "../lib/buttons";
import { ChatOnScreen } from "../lib/chatOnScreen";
import { DHT_EDIT_FITS, DHT_TEXT_FITS, replySnippet, type RoutineCard } from "@ghostly/core";
import { composerServices } from "../components/composer/servicesRow";
import { CallButtons } from "../components/CallButtons";
import { CallOverlay } from "../components/CallOverlay";
import { IncomingCallNotification } from "../components/IncomingCallNotification";
import { useIsLocked, useRingOnLockScreen, useSayOnLockScreen } from "../contexts/LockScreenContext";
import { useCallOnLockScreen } from "../lib/callUnderLock";
import { handOverCall, ringingCall, takeHandedCall } from "../lib/lockedRing";
import { contactStatus } from "../lib/contactStatus";
import { othersName } from "../lib/groups";
import { callEventText, callLineId, callsBlockedText, callsWaitForLive } from "../lib/callLines";
import { PeerServices } from "../components/PeerServices";
import { formatFileSize } from "../lib/format";
import { playSound, startRinging } from "../lib/sounds";
import { CueChat } from "../lib/cues";
import { NowPlayingChat, pauseForCall, stopPlayingFrom, stopPlayingMessages } from "../lib/nowPlaying";
import { usePlatformValue } from "../hooks/useServicesPlatform";
import {
  isSessionPinned,
  setSessionPinned,
  markSessionAsRead,
  getInviteCode,
  deleteSession,
  loadSession,
  loadShownSession,
  peerDisplayName,
  updateSessionLabel,
  chatLabelOf,
} from "../lib/storage";
import { chatPath, inviteShareText } from "../lib/url";
import { copySecret } from "../lib/shareLink";
import { continueInNewChat } from "../lib/continueChat";
import { engine } from "@ghostly/browser/platform/engine";
import { usableIceServers } from "@ghostly/browser/shared/ice";
import { fileMessageText, inviteQrSegments, isPlayableVideoType, PAIRED_CALL_CANDIDATES, type VoiceMeta } from "@ghostly/core";
import { videoMetaOf } from "../lib/videoPoster";
import type { ChatParams, CallEventType, ChatMessage } from "../lib/types";
import { servicesPlatform, type WalletNetwork } from "../lib/platform";
import { useAppNavigation } from "../hooks/useAppNavigation";
import { MuteMenu, MuteMenuItem } from "../components/ChatMute";
import { TranslateMenu, TranslateMenuItem } from "../components/ChatTranslate";
import { ChatFolderMenu, FolderMenuItem } from "../components/chat/ChatFolderMenu";
import { setChatFolder } from "../lib/chatFolders";
import { MUTE_SILENCES, callRings, useChatMute } from "../lib/chatMute";
import { useWakeCall } from "../hooks/useWakeCall";
import { focusLost } from "../lib/focus";
import { useOnline } from "../hooks/useOnline";
import { useIncomingCallNotice } from "../hooks/useIncomingCallNotice";
import { useChatLink } from "../hooks/useChatLink";
import { useSameValue } from "../hooks/useSameValue";
import { useHandler } from "../hooks/useHandler";
import { Notice } from "../components/ui/Notice";
import { useEngineValue } from "../lib/engineState";
import { useTypingSender } from "../hooks/useTyping";
import { ChatSubtitle } from "../components/TypingIndicator";
import { PeerPresenceLine } from "../components/PresenceMarks";
import { TransportLine } from "../components/TransportTimeline";
import { timelineMerger, type TimelineRow } from "../lib/transportEvents";
import { walletCards } from "../components/walletCardData";
import { cardOn } from "../lib/chatPayments";
import { formatAt } from "../lib/time";
import { useForwarding } from "../hooks/useForwarding";
import { useChatSearch } from "../hooks/useChatSearch";
import { ChatSearchBar, SearchIcon } from "../components/chat/ChatSearch";
import { PinnedBar } from "../components/chat/PinnedBar";
import { EscrowBarSlot } from "../components/chat/EscrowBarSlot";
import { ChatBlockedLine } from "../components/chat/ChatBlockedLine";
import { OfflineBanner } from "../components/OfflineBanner";
import { ReconnectingBanner } from "../components/ReconnectingBanner";
import { TasksButton } from "../components/chat/TasksButton";
import { appCardsShown, cardEntries, goingCardCount, isHiddenPlsEscrowProtocolMessage, panelCard, routineStacksReader } from "../lib/statusCards";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePhoneHeader } from "../hooks/usePhoneHeader";
import { UsageButton } from "../components/chat/UsageMeter";
import { useUsageOf } from "../hooks/useUsage";
import { WorkingLine } from "../components/chat/WorkingMark";
import { useWorkingOf } from "../hooks/useWorking";
import { useJumpTo } from "../hooks/useJumpTo";
import { RoutineStack } from "../components/chat/RoutineCard";
import { scrollIntoViewGently } from "../lib/motion";
import { MessageAnnouncer } from "../components/chat/MessageAnnouncer";
import { usePageShown } from "../hooks/usePageShown";
import { clearChatNotification } from "../lib/notifications";
import { forgetChatNotices } from "../lib/chatNotices";
import { closeWakeNotices } from "../lib/wakePush";
import { useWindowAway, windowAway } from "../lib/windowAway";
import { showChatOnScreen } from "../lib/appBadge";
import { setSaved, useSavedIn } from "../hooks/useSavedMessages";
import { problemText, type Problem, problemLine } from "../lib/problemText";
import { mediaProblemKeys } from "../lib/mediaProblemText";
import { dhtOverLine, refusalLine } from "../lib/delivery";

/** What a call captures from: the devices the profile chose, read when it asks. */
const callDevicePreferences = () => ({ audio: preferredDevice("audioinput"), video: preferredDevice("videoinput") });

/** The lines a call ends with that are said as it ends (`callEndSaid`); "no answer" has its own notice. */
const CALL_END_LINES: ReadonlySet<CallEventType> = new Set(["call_ended", "call_missed", "call_cancelled", "call_rejected", "call_failed"]);
/** How long a call's end stays in its region, so the same words after the next call are a change again. */
const CALL_END_SAID_MS = 5000;
/** No call just ended: nothing to say. */
const NOTHING_SAID = { text: "", notice: false } as const;

/** Tech Info's Status (the engine's word for the link) in the reader's language. A word not here stays as it is. */
const STATUS_TEXT = {
  connecting: "chat.connecting",
  online: "chat.online",
  offline: "chat.offline",
  error: "connection.state.discoveryUnavailable",
} as const;

interface ChatProps {
  /** The stored session this chat is. `App` reads it off the address. */
  sessionId: string;
  /** False while the chat is off screen: it stays loaded, only for the call it holds. */
  visible: boolean;
  /** Tells `App` whether this chat is on a call, so it stays loaded wherever you go. */
  onCallChange: (sessionId: string, onCall: boolean) => void;
  /** Where the call window hangs, outside this chat. `App` owns it. */
  callLayer: HTMLElement | null;
  /**
   * Loaded before the first unlock, only to ring (`PreUnlockRing`): Answer hands the call to the chat the app opens
   * once unlocked, since this one goes with the lock.
   */
  holdForUnlock?: boolean;
}

/**
 * A text of mine this chat can edit (WISP 400 § Edits): one the engine sent under its wire id, not a file, a payment or a
 * notice, nor a status card, which only its bot updates (WISP 405 · Status Cards).
 */
function editableText(message: ChatMessage): boolean {
  return message.sender === "me" && !!message.ref && message.id === `me_${message.ref}` && !message.file && !message.paymentId && !message.systemEvent && !message.callEvent && !message.card;
}

/**
 * A message of mine this chat can delete for everyone (WISP 400 § Delete for everyone): one that went to the contact (a
 * text, a card, a file or a voice message), not a payment, a request, a notice or a call line, nor one still waiting.
 */
function removableForEveryone(message: ChatMessage): boolean {
  // By the id the contact knows it by (`replyTarget`), as Reply, React and Pin read it: a file or a voice message sent
  // from this page has a row the page made itself, with no `ref`, and its id is in its file's. One that never left this
  // device (no room for its copy) is the bubble's to leave out: it reads the transfer (`fileNeverSent`).
  return message.sender === "me" && !!replyTarget(message) && message.delivery !== "waiting" && !message.paymentId && !message.systemEvent && !message.callEvent;
}

/**
 * A message row, drawn again only when what it shows changes: the page is drawn again for much that changes no row (a
 * message arriving, a pin, the composer), and each of the 100 to 150 rows it draws was drawn with it. Its callbacks count
 * only by whether they are there: the page's own are one function each for its life (`useHandler`), and the rest close
 * over the row's message and setters.
 */
const MessageRow = memo(MessageBubble, sameMessageRow);

export function Chat({ sessionId, visible, onCallChange, callLayer, holdForUnlock = false }: ChatProps) {
  const nav = useAppNavigation();
  const { t, language } = useI18n();
  const { settings } = useSettings();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);

  const session = useMemo(() => (sessionId ? loadSession(sessionId) : null), [sessionId]);
  const sharedNick = useShareProfile() ? settings.defaultNickname : "";
  const params: ChatParams | null = useMemo(
    () =>
      session
        ? {
            profile: session.profile,
            deliveryMode: session.deliveryMode,
            sessionId: session.id,
            seedB64: session.mySeedB64,
            peerPubKeyB64: session.peerPubKeyB64,
            encKeyB64: session.encKeyB64,
            nick: sharedNick || undefined,
          }
        : null,
    [session, sharedNick],
  );

  const {
    messages: rawMessages,
    loaded,
    status,
    sendMessage,
    techInfo,
    peerAck,
    forceRefresh,
    incomingCallSignal,
    callHandledElsewhere,
    setCallSignal,
    callOfferHeld,
    setChatFastPoll,
    addSystemMessage,
    addMissedCallMessage,
    uncountMissedCall,
    deleteMessage,
    setNick,
  } = useChat(params);
  const peerKeyForEscrows = params?.peerPubKeyB64;
  const ingestedEscrowKey = useEngineValue((s) => {
    if (!peerKeyForEscrows || !s?.escrows?.length) return "";
    const linkId = s.links.find((l) => l.peerPubKeyZ32 === peerKeyForEscrows)?.id;
    if (!linkId) return "";
    return s.escrows
      .filter((e) => e.linkId === linkId)
      .map((e) => e.id)
      .sort()
      .join(",");
  });
  const ingestedEscrowIds = useMemo(
    () => new Set(ingestedEscrowKey ? ingestedEscrowKey.split(",") : []),
    [ingestedEscrowKey],
  );
  const pickVisibleMessage = useMemo(
    () => rowPicker<ChatMessage, ChatMessage>((m) => (isHiddenPlsEscrowProtocolMessage(m, ingestedEscrowIds) ? undefined : m)),
    [ingestedEscrowIds],
  );
  const messages = useMemo(() => pickVisibleMessage(rawMessages), [pickVisibleMessage, rawMessages]);
  // The composer's Translate, in a chat that translates and has a language of its own.
  const { translation: composerTranslation, question: translateQuestion } = useComposerTranslation(sessionId);

  // Only what contacts may see: the join notice names nobody while this profile does not share its name.
  useEffect(() => {
    setNick(sharedNick);
  }, [sharedNick, setNick]);

  // A missed call counted on another line: taking it back (a held call that rang after all) takes one off that line.
  const countedOnRef = useRef(new Map<string, string>());
  // The chat is on screen: a missed line the person already read may still count the next call (they see it change).
  const seenRef = useRef(false);
  /** The chat's last call line, said as its call ends (`callEndSaid`). */
  const lastCallLineRef = useRef<{ type: CallEventType; hasVideo: boolean } | null>(null);
  const addCallEventMessage = useCallback(
    (type: CallEventType, hasVideo: boolean, duration?: number, call?: number) => {
      lastCallLineRef.current = { type, hasVideo };
      // Kept in English in the history: the call line is worded in the person's language where it is drawn (MessageBubble).
      const textMap: Record<CallEventType, string> = {
        call_started: hasVideo ? "Video call started" : "Audio call started",
        call_received: hasVideo ? "Incoming video call" : "Incoming audio call",
        call_connected: hasVideo ? "Video call connected" : "Audio call connected",
        call_ended: hasVideo ? "Video call ended" : "Audio call ended",
        call_missed: hasVideo ? "Missed video call" : "Missed audio call",
        call_unanswered: hasVideo ? "Video call, no answer" : "Audio call, no answer",
        call_cancelled: hasVideo ? "Video call cancelled" : "Audio call cancelled",
        call_rejected: hasVideo ? "Video call declined" : "Audio call declined",
        call_failed: hasVideo ? "Video call couldn't connect" : "Audio call couldn't connect",
      };

      const msg: ChatMessage = {
        id: callLineId(type, call),
        text: textMap[type],
        sender: "system",
        timestamp: Date.now(),
        callEvent: {
          type,
          hasVideo,
          duration,
        },
      };

      if (type === "call_missed") {
        // A burst of missed calls from the contact is one line ("12 missed calls"), its rung calls' Incoming lines
        // gone with it (agents#992).
        const line = addMissedCallMessage(msg, { rang: call !== undefined ? callLineId("call_received", call) : undefined, seen: seenRef.current });
        if (line && line !== msg.id) countedOnRef.current.set(msg.id, line);
        return msg.id;
      }
      addSystemMessage?.(msg);
      return msg.id;
    },
    [addSystemMessage, addMissedCallMessage],
  );
  const removeCallEventMessage = useCallback((id: string) => {
    const line = countedOnRef.current.get(id);
    if (line === undefined) { deleteMessage(id); return; }
    countedOnRef.current.delete(id);
    uncountMissedCall(line);
  }, [deleteMessage, uncountMissedCall]);

  const platform = servicesPlatform;
  // What this page reads of the platform and the engine's settings as it draws, compared by content: drawn again when
  // that changes, not on every engine state (up to 20 a second while a file moves), which drew the open chat and every
  // chat kept loaded off screen for its call or mini-app each time.
  usePlatformValue(() => {
    const peerKey = params?.peerPubKeyB64 ?? "";
    const settings = engine.state?.settings;
    return [platform?.getPeer(peerKey), platform?.wallet?.getState(), platform?.getSharedServices(), settings?.online, settings?.iceServers, settings?.relayOnly];
  });
  const webrtc = useWebRTC({
    incomingCallSignal,
    callHandledElsewhere,
    publishCallSignal: setCallSignal,
    offerHeld: callOfferHeld,
    setFastPoll: setChatFastPoll,
    addCallEventMessage,
    // Only a line of this side's own (a call that lost a glare): the contact never had it, so nothing goes out.
    removeCallEventMessage,
    media: platform?.callMedia?.(),
    // The profile's ICE servers (a TURN relay) serve calls too; a signal on the chat session carries every path. One the
    // settings refuse is left out, as the engine's connections leave it out: the browser would refuse the call with it.
    iceServers: usableIceServers(engine.state?.settings.iceServers),
    // "Hide my IP from contacts" (Settings → Network): through that TURN server only.
    relayOnly: engine.state?.settings.relayOnly === true,
    // The Android app shows a dialog per device at each request: a video call asks each alone, once.
    asksEachAlone: asksEachAlone(),
    maxCandidates: session?.profile === "paired-chat/1" ? PAIRED_CALL_CANDIDATES : undefined,
    // The microphone and camera this profile chose in Settings → Audio & video.
    devices: callDevicePreferences,
    // A burst of the contact's calls rings once though this chat, off screen, is let go between them (App's loaded chats).
    chatId: sessionId,
  });
  const callDevices = useCallDevices(webrtc);

  const callState = webrtc.callState;
  const offerSent = webrtc.offerSent;
  const previousCallState = useRef(callState);
  // A call's window and its ring say "Calling..." and "Connected" to a screen reader, and go as the call ends: the
  // line the call left ("Audio call declined", "Missed audio call") is said then, once, since the chat's call lines
  // are not read out (MessageAnnouncer). Not what a notice of its own says (`notice`): No answer, the no-path note, a
  // media problem. Under the lock those are not heard (the media one is not drawn, the no-path note is outside the lock
  // screen's modal dialog): the lock screen says the notice's title then, as it says No answer.
  const [callEndSaid, setCallEndSaid] = useState<{ text: string; notice: boolean }>(NOTHING_SAID);
  const callEnd = useRef({ t, notice: false, title: "" });
  // The camera's own notice (a video call that went on as a voice call) is not why the call ended: its end is said.
  const cameraOff = webrtc.mediaProblemOf === "camera" && (webrtc.mediaProblem === "denied" || webrtc.mediaProblem === "unavailable");
  const mediaFailed = !!webrtc.mediaProblem && !cameraOff;
  callEnd.current = {
    t,
    notice: webrtc.noAnswer || webrtc.noPath || mediaFailed,
    // The media problem's notice covers the no-path note, as on screen. No answer is said while it shows (below).
    title: mediaFailed ? t(mediaProblemKeys(webrtc.mediaProblem!, webrtc.mediaProblemOf).title) : webrtc.noPath ? t("calls.noPath") : "",
  };
  useEffect(() => {
    if (!callEndSaid.text) return;
    const timer = setTimeout(() => setCallEndSaid(NOTHING_SAID), CALL_END_SAID_MS);
    return () => clearTimeout(timer);
  }, [callEndSaid]);
  useEffect(() => {
    const before = previousCallState.current;
    previousCallState.current = callState;
    if (callState !== "idle") setCallEndSaid(NOTHING_SAID);
    else if (before !== "idle" && callEnd.current.notice) setCallEndSaid({ text: callEnd.current.title, notice: true });
    else if (before !== "idle" && lastCallLineRef.current) {
      const { type, hasVideo } = lastCallLineRef.current;
      if (CALL_END_LINES.has(type)) setCallEndSaid({ text: callEventText(callEnd.current.t, type, hasVideo) ?? "", notice: false });
    }
    // A call starting (placed, or answered) pauses a voice message or audio file that plays, here or held by the app.
    const quiet = (state: string) => state === "idle" || state === "incoming" || state === "ended";
    if (!quiet(callState) && quiet(before)) pauseForCall();
    // A muted chat still rings (lib/chatMute.ts, MUTE_SILENCES).
    if (callState === "incoming") return callRings(sessionId) ? startRinging("ring") : undefined;
    // Ours rings back once its offer went out (`offerSent`): not while the microphone or camera prompt is open, when
    // nothing rings the contact yet. The call window says "Calling..." meanwhile.
    if (callState === "offering") return offerSent ? startRinging("ringback") : undefined;
    if (callState === "idle" && before !== "idle") playSound("hangup");
  }, [callState, offerSent, sessionId]);
  // Out of sight, a ringing call is a system notification too: one for every tab that rings it (its offer's time).
  // The call that rings is its offer's, not the contact's latest signal (lib/lockedRing.ts, `ringingCall`).
  const ringing = ringingCall(webrtc.ringingOffer);
  useIncomingCallNotice(callState === "incoming" && callRings(sessionId), sessionId, t("pwa.wakeCall"), ringing.ts);
  // The no-path note outlives this page (lib/callNoPath.ts): a chat off screen is let go once its call ends. It goes
  // when closed, or when the chat's next call starts.
  useEffect(() => { if (webrtc.noPath) setCallNoPath(sessionId, true); }, [webrtc.noPath, sessionId]);
  useEffect(() => { if (callState === "offering" || callState === "incoming") setCallNoPath(sessionId, false); }, [callState, sessionId]);
  const noPathShown = useCallNoPath(sessionId);

  useEffect(() => () => { onCallChange(sessionId, false); setChatOnCall(sessionId, false); setChatRingsIn(sessionId, null); }, [onCallChange, sessionId]);

  const incomingHasVideo = ringing.video;

  const paired = session?.profile === "paired-chat/1";
  // A chat made with a v0.4 code (WISP 402): kept working both ways, never created by this app.
  const compat = !!session && !paired;
  const deliveryPeer = platform?.getPeer(session?.peerPubKeyB64 ?? "");
  const pairedReady = deliveryPeer?.pairing?.status === "ready";
  // A paired chat calls over its live session (`calls/1`); why it cannot right now, if it cannot. With Hide my IP on,
  // media that cannot keep to the relay makes no call at all, live or not: that first.
  const callsBlocked = webrtc.relayOnlyCallsOff ? t("calls.relayOnlyOff")
    : paired ? callsBlockedText(t, deliveryPeer?.callsUnavailable) : null;
  // The one chat (WISP 400): live over layer 1, or not; what cannot go now waits (a clock beside its time) or is held.
  const chatLive = pairedReady && deliveryPeer?.dataLink === "open";
  // A security rejection (a stream authenticated another key than the pinned one) stops the chat on both layers until the person acts.
  // The hints say it in the app's language; the engine's English sentence (pairing.error) is the connection panel's.
  const chatStop = paired && deliveryPeer?.pairing?.keyMismatch ? t("chat.keyChanged") : undefined;
  // A chat made here (it has an invite to give) is the inviter's side of the pairing; read once, before the
  // invite code is forgotten when the contact shows up.
  const createdHere = useMemo(() => !!getInviteCode(sessionId), [sessionId]);
  const muted = useChatMute(sessionId) !== undefined;
  const pairing = usePairingProgress(paired ? session?.peerPubKeyB64 : undefined, {
    inviter: createdHere,
    // A DHT-only chat has no live link to wait for: its messages go over the DHT from the start.
    enabled: paired && (deliveryPeer?.deliveryMode ?? session?.deliveryMode) !== "dht",
    createdAt: session?.createdAt,
    muted: muted && MUTE_SILENCES.connected,
  });
  const pairingSceneId = `pairing-${sessionId}`;
  // Once the contact has arrived with the invite (their packet seen, or past the wait), the invite has done its job:
  // its card goes and the scene alone tells the rest. It comes back if the state says nobody is there any more.
  const invitePast = contactArrived(pairing.progress);
  const peerKey = params?.peerPubKeyB64;
  // Read without its older messages (just started, the engine's history not in yet): a quote's original may be among them.
  const [readReplies] = useState(() => replyIndexer());
  const quoteIndex = useMemo(() => readReplies(rawMessages, !!(sessionId && loadShownSession(sessionId)?.older)), [rawMessages, sessionId, readReplies]);
  /**
   * The message the composer answers (WISP 400 § Replies): a paired chat's only. Read as the chat has it now: the
   * contact's edit shows in the bar, and a message deleted (here, or for everyone) lets the bar go, its words with it.
   * Kept per chat with its draft (lib/keptReplies.ts): another chat opened meanwhile, the bar is there again on return,
   * also before the chat's messages are read again (none yet), and goes then if its original went meanwhile.
   */
  const [chosenReply, setReplyingTo, repliedIn] = useKeptReply<ChatMessage>(sessionId);
  const replyingTo = useMemo(() => (chosenReply && (messages.length ? heldOriginal(chosenReply, quoteIndex) : chosenReply)) ?? null,
    [chosenReply, quoteIndex, messages.length]);
  useEffect(() => { if (chosenReply && !replyingTo) setReplyingTo(null); }, [chosenReply, replyingTo, setReplyingTo]);
  /**
   * The reply as it is when something is sent, not as a render's closure saw it: a recording or a sheet of files
   * started earlier goes with the reply set now. The first thing sent after Reply carries it (a text, a voice note, a
   * file; of several files, the first), and nothing after it does: a caption after its files does not quote again.
   * Read for the chat it is sent in (`replyNow`): what is still queued in a chat left answers that chat's reply.
   */
  readReply(sessionId, replyingTo);
  /** Sent with the reply: the bar goes, unless another message was chosen meanwhile (an edit is the same one). */
  const replied = useCallback((chat: string, answering: ChatMessage) => repliedIn(chat, answering.id), [repliedIn]);
  const sendFile = useCallback(
    async (source: File, voice?: VoiceMeta): Promise<string | null> => {
      if (!platform || !peerKey) return null;
      // The platform says it in English, as sendFile throws it: the same words in the app's language.
      const refused = platform.fileTooLarge?.(peerKey, source.size);
      const tooLarge = platform.fileTooLarge ? refused && problemLine(refused, t)
        : source.size > platform.maxFileBytes ? t("chat.fileTooLarge", { size: formatFileSize(platform.maxFileBytes, t) }) : null;
      if (tooLarge) return tooLarge;
      // A file answers as a text does: the engine keeps the reply and sends it with the file (files/2, files/3, held).
      const answering = paired ? replyNow<ChatMessage>(sessionId) : null;
      const reply = answering ? sentReply(answering) : undefined;
      try {
        // A video goes with its length, size and first frame, so the contact sees it before it arrives.
        const video = !voice && isPlayableVideoType(source.type) ? await videoMetaOf(source).catch(() => undefined) : undefined;
        const { timestamp, file } = await platform.sendFile(peerKey, source, { voice, ...(video && { video }), ...(answering && reply && { replyTo: answering.id }) });
        // This side's copy quotes it at once, as the engine keeps it: the engine's own row of a file is not copied here.
        addSystemMessage({ id: `me_${timestamp}`, text: fileMessageText(file), sender: "me", timestamp, file, ...(reply && { replyTo: reply }) });
        if (answering) replied(sessionId, answering);
        return null;
      } catch (e) {
        return problemLine(e, t);
      }
    },
    [platform, peerKey, paired, sessionId, addSystemMessage, replied, t],
  );

  /**
   * Forgets a message here: the chat history first, so the bubble goes at
   * once, then the peer's own copy of it and the bytes of any file it carried.
   * Nothing is sent — the contact keeps what it has.
   *
   * A message of mine still waiting to be sent (Cancel sending) is the engine's to send: it goes from the chat only
   * once the engine took the delete. One refused (limited mode) stays, and the rejection says why under it. So does any
   * message the engine keeps while it is in limited mode, which refuses every delete (`kept`: not a line of the page's
   * own, as a call's): gone here only, the engine's row stayed, found by the chat list's search and kept in an export.
   *
   * This and the other actions of a message row are one function each for the page's life, doing what the page says when
   * pressed: a row is drawn again only when what it shows changes (`MessageRow`), so it holds them from an earlier draw.
   */
  const forgetMessage = useHandler(async (messageId: string, waiting = false, kept = false): Promise<void> => {
    // What plays from it stops with it, before its bubble leaves the screen and would hand it to the bar.
    stopPlayingMessages([messageId]);
    if (waiting || (kept && engine.state?.limited)) {
      if (peerKey && platform) await platform.deleteMessage(peerKey, messageId);
      deleteMessage(messageId);
      forgetSentOriginal(sessionId, messageId);
      return;
    }
    deleteMessage(messageId);
    forgetSentOriginal(sessionId, messageId);
    if (peerKey) void platform?.deleteMessage(peerKey, messageId).catch(() => {});
  });

  const wallet = platform?.wallet;
  const walletState = wallet?.getState() ?? null;
  const pay = useCallback(
    async (kind: "send" | "request", amount: number, memo: string, method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark", network?: WalletNetwork, confirmedReal?: boolean, lightningCard?: string): Promise<string | Problem | null> => {
      if (!wallet || !peerKey) return null;
      // The card's own wallet: the request or the ecash is of its network, a request's invoice of its Lightning card.
      const onNetwork = network ? wallet.forNetwork(network) : wallet;
      const card = lightningCard ? onNetwork.forLightning(lightningCard) : onNetwork;
      try {
        const { timestamp, paymentId } = await (kind === "request" ? card.request(peerKey, amount, memo || undefined, method) : card.send(peerKey, amount, memo || undefined, confirmedReal));
        // The engine's English line (payments.ts), its digits too: the bubble reads it back in the app's language.
        const sats = `${amount.toLocaleString("en-US")} ${network === "testnet" ? "test sats" : "sats"}`;
        const text = method === "usdt" ? "Token payment request" : kind === "send" ? `⚡ ${sats}` : `⚡ Requested ${sats}`;
        addSystemMessage({ id: `me_${timestamp}`, text, sender: "me", timestamp, paymentId });
        return null;
      } catch (e) {
        return problemText(e, t, "generic", network);
      }
    },
    [wallet, peerKey, addSystemMessage, t],
  );
  const paySend = useCallback((amount: number, memo: string, network?: WalletNetwork, confirmedReal?: boolean) => pay("send", amount, memo, undefined, network, confirmedReal), [pay]);
  const payRequest = useCallback((amount: number, memo: string, method?: "cashu" | "arkade" | "usdt" | "bark" | "bitcoin" | "fedimint" | "spark", _rail?: unknown, network?: WalletNetwork, lightningCard?: string) => pay("request", amount, memo, method, network, undefined, lightningCard), [pay]);

  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [chatLabel, setChatLabel] = useState<string>("");
  const [peerNick, setPeerNick] = useState<string>("");
  const profileNick = usePeerNick(params?.peerPubKeyB64);
  // The identity the contact is shown as, when one was chosen and its proof still stands (identities/contactFace.ts).
  const face = useContactFace(params?.peerPubKeyB64);
  const peerAvatar = usePeerAvatar(params?.peerPubKeyB64);
  useChosenProfile(params?.peerPubKeyB64);
  const [isEditingLabel, setIsEditingLabel] = useState(false);
  const labelComposition = useComposition();
  const [labelDraft, setLabelDraft] = useState("");
  /** Ways of paying are chosen per chat; the ⚡ works while this device allows at least one. */
  const chatPeer = platform?.getPeer(params?.peerPubKeyB64 ?? "");
  // The chat's link as the engine shows it: its transport lines in the timeline.
  const chatLink = useChatLink(params?.peerPubKeyB64 ?? "");
  // The open chat shows, searches and jumps over its whole history: where the engine sent this page only its newest page
  // (the extension's pages), the rest is asked for while the chat is open.
  const chatLinkId = chatLink?.id;
  useEffect(() => (chatLinkId ? engine.keepWhole(chatLinkId) : undefined), [chatLinkId]);

  /**
   * Deletes a message of mine for everyone: the engine sends its removal, and the chat's copy goes once it took it. One
   * refused (limited mode) rejects, and the bubble says why under it. The engine told of the row gone before it answered:
   * the mirror takes it out now, from what changed only, and the delete here finds it gone (no read or write of a long
   * chat again). One written here first would have the mirror walk the whole history after it.
   */
  const removeForEveryone = useHandler(async (messageId: string): Promise<void> => {
    if (!chatLink) return;
    const result = await engine.call("removeMessage", { linkId: chatLink.id, messageId });
    if (result.error) throw new Error(result.error);
    engine.tellChangesNow();
    stopPlayingMessages([messageId]);
    deleteMessage(messageId);
    forgetSentOriginal(sessionId, messageId);
  });

  // Saved messages: kept on this device, never sent; the Saved view lists them.
  const savedHere = useSavedIn(chatLink?.id);
  // What tells the contact when this side writes (WISP 401 § Typing): 1:1 paired chats only.
  const onTyping = useTypingSender(paired ? chatLink?.id : undefined, visible);
  // A new copy of the same lines comes with each engine state (four a second while a file moves): the timeline goes over
  // the whole history, so it is put together again only when its messages or its lines change.
  const transportLog = useSameValue(paired ? chatLink?.transportLog : undefined);
  const identityTimeline = useSameValue(paired ? chatLink?.identityTimeline : undefined);
  // A new list puts together only the rows after those it has the same as the list before.
  const [mergeRows] = useState(() => timelineMerger<ChatMessage>());
  const timeline = useMemo(() => mergeRows(messages, transportLog ?? [], identityTimeline ?? []), [mergeRows, messages, transportLog, identityTimeline]);
  // Forward, and Select then Forward (WISP 400 § Forwards): texts and files, to other chats and groups.
  const forwarding = useForwarding(chatLink?.id, messages);
  // On while one of this profile's wallets has its card on here; with no wallet yet, while a way of paying is on.
  // Live, and the contact's app says no to payments here (no wallet, off, or too old): its side, not this chat's.
  const contactRefusesPay = paired && chatLive && !chatPeer?.capabilities?.payments;
  const paymentsOn = walletState?.wallets?.length ? walletCards(walletState).some((c) => cardOn(chatPeer ?? undefined, c.rail, c.network)) : !chatPeer?.paymentMethods || Object.values(chatPeer.paymentMethods).some(Boolean);
  const [showHold, setShowHold] = useState(false);
  const [showInviteQr, setShowInviteQr] = useState(false);
  const [showIdentities, setShowIdentities] = useState(false);
  /** The card the identities panel opens on: a share tapped in the timeline. */
  const [identityCard, setIdentityCard] = useState<{ side: "mine" | "theirs"; id: string }>();
  /** One of mine tapped in the timeline: the composer's picker opens on it. */
  const [myIdentity, setMyIdentity] = useState<{ id: string; at: number }>();
  const [showServices, setShowServices] = useState(false);
  // Mini-apps in this 1:1 chat (WISP 1200), where Apps shows: + → Apps.
  const appsOn = useAppsAvailable();
  // An app card shows as a card here, so its quote and the pinned bar read it as one; else its text (appCardsShown).
  const appCards = appCardsShown(paired ? chatLink?.id : undefined, appsOn);
  // They name an app installed here as its card does, read again when the list is (ChatRow's line, Saved).
  const hasAppCard = useMemo(() => appCards && rawMessages.some((m) => m.card?.kind === "app"), [appCards, rawMessages]);
  const installed = useInstalledApps(hasAppCard);
  const [showApps, setShowApps] = useState(false);
  const [showEscrowStudio, setShowEscrowStudio] = useState(false);
  // The app open in this chat, if one is: beside the chat, or over its whole width (ChatAppPanel.tsx; a full-screen
  // app always is).
  const appHere = paired && appsOn && chatLink?.id ? chatLink.id : undefined;
  const appCovers = useChatAppCovers(appHere);
  // An app the person opened here from the Apps page (its chat picker): opened once this chat shows, as + → Apps opens
  // one. What went wrong shows in + → Apps; while an app covers the chat (+ → Apps with it), on a card over that app.
  // Each failure is its own object: + → Apps, open meanwhile, says the same reason again for another open that failed.
  const [appsError, setAppsError] = useState<{ why: string } | null>(null);
  const { toast: appWhy, show: showAppWhy, dismiss: dismissAppWhy } = useToast();
  const sayAppWhy = useCallback((why: string, title: string) => {
    if (appHere) showAppWhy(why, { title: appWithContact(title, appHere, t) });
  }, [appHere, showAppWhy, t]);
  const openRequested = useOpenRequested(appHere);
  // Nothing opens with a blocked contact, nor in a chat stopped on a key change (`chatStop`): + → Apps says why.
  const appsStopped = !!chatLink?.blocked || !!chatStop;
  const blockedNow = useRef(appsStopped);
  blockedNow.current = appsStopped;
  useEffect(() => {
    if (!visible || !appHere || !openRequested) return;
    const request = takeOpenRequest(appHere);
    if (!request) return;
    if (appsStopped) { setShowApps(true); return; }
    void openAppInChat(request.app, appHere, request.options).catch(async (e: unknown) => {
      // Refused as the contact was blocked meanwhile (the chat did not close): + → Apps says only that.
      if (blockedNow.current) { setShowApps(true); return; }
      const { appErrorText } = await import("../lib/apps/errors");
      const why = appErrorText(e, t);
      if (chatAppOver(appHere)) sayAppWhy(why, request.app.title);
      else { setAppsError({ why }); setShowApps(true); }
    });
  }, [visible, appHere, openRequested, appsStopped, t, sayAppWhy]);
  /**
   * The message of mine the composer edits (WISP 400 § Edits): a paired chat's only. Only while the chat has it: deleted
   * meanwhile (from its own ⋮, or for everyone), the edit ends, its words with it, and the draft set aside comes back.
   * Kept while this page is away (the Share to… picker, another chat: lib/keptEdits.ts), so it is open again on return,
   * also before the chat's messages are read again (none yet): it is looked for in them once they are.
   */
  const [chosenEdit, setEditing] = useKeptEdit<ChatMessage>(sessionId);
  const editing = chosenEdit && (!messages.length || heldOriginal(chosenEdit, quoteIndex)) ? chosenEdit : null;
  useEffect(() => { if (chosenEdit && !editing) setEditing(null); }, [chosenEdit, editing, setEditing]);
  // Opened from the Tasks board: on the card's message, once it is here.
  useJumpTo(visible, id => messages.some(m => m.id === id));
  // A bot's buttons (WISP 406 · Message Buttons): which one was chosen, and whether I may still press, from my replies.
  // Both read only the questions with buttons and the replies, found in the rows that changed.
  const [pickButtonRow] = useState(() => rowPicker<ChatMessage, ChatMessage>(m => m.card?.kind === "buttons" || m.replyTo ? m : undefined));
  const buttonRows = useMemo(() => pickButtonRow(rawMessages), [pickButtonRow, rawMessages]);
  const buttonsOf = useMemo(() => buttonsViews(buttonRows, m => m.ref), [buttonRows]);
  const presses = useMemo(() => compactPresses(buttonRows, m => m.ref), [buttonRows]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showMute, setShowMute] = useState(false);
  const [showTranslate, setShowTranslate] = useState(false);
  const [showFolders, setShowFolders] = useState(false);
  const [showTechInfo, setShowTechInfo] = useState(false);
  // Off screen (another chat opened while this one stays loaded), its Tech info closes, as a message's details do (`ChatOnScreen`).
  useEffect(() => { if (!visible) setShowTechInfo(false); }, [visible]);
  const labelInputRef = useRef<HTMLInputElement>(null), nameRef = useRef<HTMLButtonElement>(null);
  // On a touch screen the focus goes to the chat's name as it opens, not to the page (hooks/useOpenedHeading.ts).
  const headingRef = useRef<HTMLHeadingElement>(null);
  useOpenedHeading(headingRef, visible ? sessionId : null);
  const menuRef = useRef<HTMLDivElement>(null), optionsRef = useRef<HTMLButtonElement>(null), callButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (sessionId) {
      setInviteCode(getInviteCode(sessionId));
      const stored = loadSession(sessionId);
      setChatLabel(stored?.label || "");
      setPeerNick(stored?.nick || "");
    }
  }, [sessionId]);

  const nickRead = useRef<NickRead | undefined>(undefined);
  useEffect(() => {
    nickRead.current = readContactNick(rawMessages, nickRead.current);
    const nick = nickRead.current.nick && peerDisplayName(nickRead.current.nick);
    if (nick && nick !== peerNick) setPeerNick(nick);
  }, [rawMessages, peerNick]);

  const startEditLabel = () => {
    setLabelDraft(chatLabel);
    setIsEditingLabel(true);
    setTimeout(() => labelInputRef.current?.focus(), 0);
  };

  const saveLabel = () => {
    if (!sessionId) return;
    const label = chatLabelOf(labelDraft) ?? "";
    updateSessionLabel(sessionId, label);
    setChatLabel(label);
    setIsEditingLabel(false);
    window.dispatchEvent(new Event("session-updated"));
  };

  // The invite is a secret: copied marked, as the invite card's Copy. A refused copy shows the link (the invite's QR
  // dialog) to copy by hand, never copied unmarked. A copy empties the last Copied first, so a second one is said again.
  const handleCopyCode = async (text: string) => {
    setCodeCopied(false);
    try {
      await copySecret(text);
    } catch {
      setShowInviteQr(true);
      return;
    }
    setCodeCopied(true);
    setTimeout(() => setCodeCopied(false), 2000);
  };

  useEffect(() => {
    setConfirmDelete(false);
    setCodeCopied(false);
    setMenuOpen(false);
  }, [sessionId]);

  const closeMenu = () => setMenuOpen(false);
  // A sheet (a phone): its rarer rows are behind More…, a second sheet. A popover lists them all.
  const sheetMenu = useIsMobile();
  const [showMore, setShowMore] = useState(false);

  // A bot's routines in a row: one row, opened on a tap (WISP 405 · Status Cards). Found over the whole timeline, so a
  // run is the same whichever of its rows are in the page.
  const [readStacks] = useState(() => routineStacksReader<TimelineRow<ChatMessage>, ChatMessage>(r => r.kind === "message" ? r.message : undefined));
  const stacks = useMemo(() => readStacks(timeline), [readStacks, timeline]);
  const stackHeads = useMemo(() => new Map([...stacks.values()].flatMap(run => run.slice(1).map(m => [m.id, run[0].id] as const))), [stacks]);
  // A long chat has a window of its rows in the page, never the whole history (useRowWindow): its last ones, or those
  // around the message it was left on, and more as the view goes up or down.
  // Read, as the days below, only from the rows a new timeline does not have the same as the one before.
  const [pickRowId] = useState(() => rowPicker<TimelineRow<ChatMessage>, string>(row => row.kind === "message" ? row.message.id : `${row.kind}:${row.entry.id}`));
  const rowIds = useMemo(() => pickRowId(timeline), [pickRowId, timeline]);
  const rowWindow = useRowWindow(rowIds, sessionId, { opensOn: leftOn(sessionId), heads: stackHeads });
  // The day each row goes under, over the whole timeline: a day keeps one date whichever of its rows are in the page.
  const [readDays] = useState(() => rowDaysReader<TimelineRow<ChatMessage>>(row => row.kind === "message" ? row.message.timestamp : row.kind === "transport" ? row.entry.since ?? row.entry.at : row.entry.at));
  // Found again when the page comes back in another time zone: the reader drops the old zone's days itself.
  const zone = useZone();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the zone: see above
  const days = useMemo(() => readDays(timeline), [readDays, timeline, zone]);
  // At the bottom a new message keeps the view there; scrolled up, nothing moves it and the ↓ pill counts the contact's.
  // A notice (joined, a call) is not a message to count. Always every message, in the page or not; a new list when the
  // window moves, so the view is put back in the same commit, before a scroll can see the rows moved.
  const [pickScrollRow] = useState(() => rowPicker<ChatMessage, ScrollRow>(m => m.sender === "system" ? undefined : { id: m.id, mine: m.sender === "me" }));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the window's edges: see above
  const scrollRows = useMemo(() => pickScrollRow(messages).slice(), [pickScrollRow, messages, rowWindow.from, rowWindow.to]);
  const jump = useChatScroll({ rows: scrollRows, chat: sessionId, keys: visible, window: rowWindow });
  const search = useChatSearch({ messages, chat: sessionId, active: visible, t, returnFocus: optionsRef });

  // A chat still pairing opens on its scene, not on the bottom of an empty history.
  const sceneOn = pairing.scene;
  useEffect(() => {
    if (sceneOn && messages.length === 0) document.getElementById(pairingSceneId)?.scrollIntoView({ block: "nearest" });
  }, [sceneOn, messages.length, pairingSceneId]);

  // Only what is on screen has been read; a chat kept alive by a call has not, nor one in a hidden window (usePageShown),
  // nor one under the lock screen: the app stays mounted there (LockGate), and only the lock screen is seen. Unlocked
  // with the chat in front, it is read then.
  const pageShown = usePageShown();
  // (Under the lock a ringing call would only hold the keys here too: the lock screen shows the call instead.)
  const locked = useIsLocked();
  // Under the lock, the call's end is said by the lock screen: the region below is outside its modal dialog. So is
  // "No answer" (our call rang out with the lock on, Lock Now): its card went with nothing said, and its notice was gone
  // by the unlock. So are the no-path note and a microphone's notice (a call answered here that failed for them).
  useSayOnLockScreen(webrtc.noAnswer ? t("calls.noAnswer") : callEndSaid.text, locked);
  const seen = visible && pageShown && !locked;
  useEffect(() => {
    seenRef.current = seen;
    if (!seen) return;
    markSessionAsRead(sessionId);
  }, [seen, sessionId, rawMessages.length]);
  // Its notification goes once the window has the focus too: one on screen behind another app's has just been told of
  // the message (AttentionFeedback), and taking it back then would take it back before anyone saw it. The window is
  // asked as it is now (`useWindowAway` runs this again when it comes back): its watch may start after this mounts.
  const away = useWindowAway();
  // Under the lock they stay: nothing of the chat has been seen.
  useEffect(() => {
    if (!visible || locked || windowAway()) return;
    clearChatNotification(sessionId);
    // The installed web app: this chat's wake-up notices too (a ringing call's stays).
    closeWakeNotices(chatPath(sessionId));
  }, [visible, locked, away, sessionId, rawMessages.length]);
  // Nor does the icon count it meanwhile: a message landing here would show on it until the line above ran (appBadge).
  useEffect(() => (seen ? showChatOnScreen(sessionId) : undefined), [seen, sessionId]);

  // The contact's app is closed but it shared how to wake it (WISP 401 § Wake-up push): a call wakes it, then rings.
  // Not offline (Ghostly's switch or the device): no wake-up goes out, and the buttons say why instead of "did not open".
  // Nor with calls off under Hide my IP: the contact would be shown "Incoming call" for a call that never starts.
  const deviceOnline = useOnline();
  const canWakeForCall = paired && !chatLive && !!chatLink?.peerWakes && !!chatLink.id && !chatStop && !webrtc.relayOnlyCallsOff
    && deviceOnline && engine.state?.settings.online !== false && callsWaitForLive(deliveryPeer?.callsUnavailable);
  const placeCall = webrtc.startCall;
  // Never placed to a contact blocked meanwhile (here, in Settings or on another device): its answer is not heard.
  const wakeCall = useWakeCall(chatLink?.id, paired && !callsBlocked && !chatLink?.blocked, placeCall);
  // Cancel goes with the wait, pressed or given up, and the focus it had fell to the page: it goes back to the call
  // button that started the wait, or to ⋮ when that was a row of its menu, unless it went elsewhere meanwhile. Once:
  // coming back to the chat while it still says it gave up does not move it again.
  const wokeFrom = useRef<Element | null>(null), wakeCancelled = useRef(false);
  const cancelWake = () => { wakeCancelled.current = true; wakeCall.cancel(); };
  useEffect(() => {
    if (wakeCall.waking || !wokeFrom.current || !(wakeCancelled.current || wakeCall.gaveUp)) return;
    const from = wokeFrom.current;
    wokeFrom.current = null;
    wakeCancelled.current = false;
    if (!visible || !focusLost()) return;
    (from instanceof HTMLElement && from.isConnected ? from : optionsRef.current)?.focus({ preventScroll: true });
  }, [wakeCall.waking, wakeCall.gaveUp, visible]);

  // A chat on a call is kept loaded by `App` wherever the person goes next,
  // so the call itself — and the signaling that ends it — survives the trip.
  // So is one waking its contact for a call: the wait, and the call it places, go on there too.
  // Nor is it deleted under its call, from here or from the chat list (lib/chatsOnCall.ts); a call that only rings in
  // does not hold it: deleting the chat declines that call first.
  const onCall = callState !== "idle" || wakeCall.waking;
  const ringsIn = callState === "incoming" && !wakeCall.waking;
  const callHoldsChat = onCall && !ringsIn;
  const rejectCall = webrtc.rejectCall;
  useEffect(() => {
    onCallChange(sessionId, onCall);
    setChatOnCall(sessionId, callHoldsChat);
  }, [onCallChange, sessionId, onCall, callHoldsChat]);
  useEffect(() => { setChatRingsIn(sessionId, ringsIn ? rejectCall : null); }, [sessionId, ringsIn, rejectCall]);
  // Blocked during a call: nothing of the contact is heard any more (its hang-up included), so the call ends here. One
  // that rings in stops with nothing sent, no decline and no line in the chat, as if this app were closed; one that is
  // on, or rings on their side, ends as a hang-up does. Nor is a call that waits for the contact's app to wake placed.
  const endCallOfBlocked = useHandler(() => {
    if (webrtc.callState !== "idle") webrtc.hangUp(!ringsIn, !ringsIn);
    wakeCall.cancel();
  });
  // So also when the block comes from elsewhere: another tab of the extension (one engine), an engine client.
  const blockedOnCall = !!chatLink?.blocked && onCall;
  useEffect(() => { if (blockedOnCall) endCallOfBlocked(); }, [blockedOnCall, endCallOfBlocked]);
  // And when the chat is deleted elsewhere during the call (another tab of the extension, whose check cannot see this
  // page's call): its link goes, the engine hangs the call up on its way out (`removeLink`), and the call ends here too
  // rather than talking on in a chat that is gone. A link not there yet (the chat still opening) is not one gone, nor
  // one missing from a peer started again under the call (the extension's): its first states have not every chat yet.
  // So only gone from the state of the same peer that showed it.
  const linkSeenOn = useRef<number | null>(null);
  if (chatLinkId) linkSeenOn.current = engine.stateLost;
  const linkGoneOnCall = linkSeenOn.current === engine.stateLost && !chatLinkId && onCall;
  useEffect(() => { if (linkGoneOnCall) endCallOfBlocked(); }, [linkGoneOnCall, endCallOfBlocked]);

  // What the contact last said on the session wins over a name read out of an older message.
  const contactNick = profileNick !== undefined ? profileNick : peerNick;
  // A nickname given here wins, then the chosen identity's name, then the contact's own, then their key.
  const shown = shownContactName({ nickname: chatLabel, face, nick: contactNick, fallback: t("common.unnamedContact", { key: contactTag(params?.peerPubKeyB64 ?? "") }) });
  const isAnonymous = shown.from === "key";
  const shownName = shown.name;
  // The name in the lines that have a twin of mine ("You reacted…", a reply's "You", "You chose WebRTC"): a contact
  // named as the app calls me is quoted there (`othersName`).
  const lineName = useMemo(() => othersName(shownName, t), [shownName, t]);
  // What the now-playing bar names, for a voice message from here that plays on in another chat.
  const playingChat = useMemo(() => ({ path: chatPath(sessionId), name: lineName, contact: true }), [sessionId, lineName]);
  // The Android app keeps the call going out of sight, with its "Call with …" notification (lib/callService.ts): no
  // name in it while the app lock is on.
  useCallService(
    callHoldsService(callState, webrtc.localStream) ? { name: shownName, video: !webrtc.isVideoOff && !webrtc.isScreenSharing } : null,
    webrtc.hangUp,
    settings.lockScreen.enabled && !!settings.lockScreen.passwordHash,
  );
  // While locked, the lock screen shows who calls, as this chat shows them, and nothing else of it (WISP 601 § Locked).
  useRingOnLockScreen(params && callState === "incoming" ? {
    id: sessionId, name: shownName, named: !isAnonymous, peerPubKey: params.peerPubKeyB64, photo: face?.photo,
    hasVideo: incomingHasVideo, onCall: webrtc.otherCallOn,
    answer: holdForUnlock
      // The offer goes back to the engine for the chat the unlocked app opens, which answers it at once (lib/lockedRing).
      ? () => { if (chatLink?.id && ringing.signal) engine.keepCallOffer(chatLink.id, ringing.signal); handOverCall(sessionId, ringing.signal, incomingHasVideo); nav.conversation(chatPath(sessionId)); }
      // A dialog left open under the lock (Add a device, Delete chat?) keeps its page, as with the card (`overDialog` below). The card
      // only counts the dialogs it was raised over; no card is drawn while locked, so this reads every dialog open but
      // the lock screen's own, which under the lock comes to the same ones.
      : () => { webrtc.acceptCall(incomingHasVideo); if (!visible && !document.querySelector("dialog[open]:not([data-lock-screen])")) nav.conversation(chatPath(sessionId)); },
    decline: webrtc.rejectCall,
    // Not answered, the call turned into the other kind: the offer goes back the same way, and rings there.
    ringOn: holdForUnlock
      ? () => { if (chatLink?.id && ringing.signal) engine.keepCallOffer(chatLink.id, ringing.signal); nav.conversation(chatPath(sessionId)); }
      : undefined,
  } : null);
  // On a call while locked, the lock screen shows whom with (as this chat's header names them), its time, and Mute and
  // End call through this call's own controls, with no password (WISP 601 § Locked).
  const callOnState = callState === "offering" ? "calling" as const
    : callState === "answering" || callState === "connecting" ? "connecting" as const
    : callState === "connected" ? (webrtc.reconnecting ? "reconnecting" as const : "connected" as const)
    : null;
  useCallOnLockScreen(params && !holdForUnlock && callOnState ? {
    id: sessionId, name: shownName, named: !isAnonymous, peerPubKey: params.peerPubKeyB64, photo: face?.photo,
    state: callOnState, startedAt: webrtc.callStartedAt, muted: webrtc.isMuted,
    toggleMute: webrtc.toggleMute, end: () => webrtc.hangUp(),
  } : null);
  // A call answered from the lock screen before the first unlock, handed over to this chat: answered as it came.
  useEffect(() => {
    if (holdForUnlock || callState !== "incoming") return;
    const video = takeHandedCall(sessionId, ringing.signal);
    if (video !== undefined) webrtc.acceptCall(video);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per ring, for the offer that rings; `webrtc` changes with every render
  }, [callState, sessionId, holdForUnlock]);
  // A bot's usage card (WISP 405 § Usage): the meter in the header.
  const usage = useUsageOf(params?.peerPubKeyB64);
  // Whether the bot is working (WISP 405 § Showing a card): a line in the header that opens the Tasks panel.
  const working = useWorkingOf(params?.peerPubKeyB64);
  const [tasksOpen, setTasksOpen] = useState(false);
  // A phone held upright: the header keeps the name, the connection, a voice call and ⋮; the video call, the bot's
  // Tasks and the contact's identities are rows of the ⋮ menu, and the running tasks are counted on ⋮.
  // The connection stays in the row: it is the one mark that changes by itself, and a failure has to be seen.
  // So is a chat's column as narrow on a touch screen: beside the chat list (a phone on its side, a tablet upright), or
  // beside a docked mini-app or the identities (a tablet on its side). The column, not the pane: they dock in the pane.
  // With a mouse too, in a column of 20 rem or less (a 768-880 px window at a 24 px browser font).
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  const phoneHeader = usePhoneHeader(column, { mouse: true });
  // The tasks still going and the routines not paused: a phone's ⋮ counts them, and has Tasks while there is one.
  const [pickCardRow] = useState(() => rowPicker<ChatMessage, ChatMessage>(m => panelCard(m.card) ? m : undefined));
  const cardRows = useMemo(() => pickCardRow(messages), [pickCardRow, messages]);
  const goingCards = useMemo(() => goingCardCount(cardEntries(cardRows)), [cardRows]);
  useEffect(() => { setTasksOpen(false); setShowMore(false); }, [sessionId]);
  // A reaction or a pin the engine refuses (limited mode, a compatibility chat) shows nothing on the row: why is said
  // in the chat's notice, as a group's, for the chat it was about (another chat opened on this page shows none).
  const [refused, setRefused] = useState<{ sessionId: string; problem: Problem } | null>(null);
  const refusal = refused?.sessionId === sessionId ? refused.problem : null;
  // Gone once the chat is left, as a group's: the page stays for each chat opened, and said it again hours later.
  useEffect(() => { if (!visible) setRefused(null); }, [visible]);
  // So is one the engine answers once the chat was left: nobody saw it asked, and it came back with the chat.
  const onScreen = useRef(visible);
  onScreen.current = visible;
  const sayRefusal = (call: Promise<{ error?: string | null }>) => {
    const about = sessionId;
    setRefused(null);
    void call.then(result => { if (result.error) throw new Error(result.error); })
      .catch(e => { if (onScreen.current) setRefused({ sessionId: about, problem: problemText(e, t) }); });
  };
  // Reactions (WISP 400 § Reactions): the engine keeps them and tells the contact; a failure leaves the chips as they were.
  const react = useHandler((messageId: string, emoji: string) => {
    if (chatLink?.id) sayRefusal(engine.call("react", { linkId: chatLink.id, messageId, emoji }));
  });
  const reactionName = useCallback((by: string) => by === "peer" ? lineName : by.slice(0, 8), [lineName]);
  // The pinned message (WISP 400 § Pinned message): one per chat; the engine keeps it and tells the contact.
  const pin = paired ? chatLink?.pin : undefined;
  const pinMessage = useHandler((messageId: string | undefined, remove: boolean = false) => {
    if (chatLink?.id) sayRefusal(engine.call("pinMessage", { linkId: chatLink.id, messageId, remove }));
  });
  const pinRow = useHandler((message: ChatMessage) => pinMessage(message.id, replyTarget(message) === pin?.id));
  const saveRow = useHandler((messageId: string) => {
    if (chatLink?.id) void setSaved(chatLink.id, messageId, savedHere.has(messageId)).catch(() => {});
  });
  // Why a Block contact or an Unblock did not go through (`setBlocked` below).
  const { toast: blockWhy, show: showBlockWhy, dismiss: dismissBlockWhy } = useToast();

  if (!params) {
    // A chat still on a call has nowhere better to be; only the one on screen leaves.
    return visible ? <Navigate to="/" replace /> : null;
  }
  // Before the first unlock only the call is wanted of this chat (its hooks: the ring, the timeout, Decline): nothing
  // of it is drawn, no message, preview or name. The lock screen shows who calls.
  if (holdForUnlock) return null;

  const handleDelete = () => {
    if (callHoldsChat) return;
    if (confirmDelete) {
      if (ringsIn) webrtc.rejectCall();
      deleteSession(params.sessionId);
      setChatFolder(params.sessionId, undefined);
      // Its notifications stay in the system's list past the page (the chat may be off screen, under a ringing card):
      // a tap on one opened a chat that is not there.
      forgetChatNotices(params.sessionId, chatPath(params.sessionId));
      stopPlayingFrom(chatPath(params.sessionId), true);
      // The chat list keeps its own copy: without this it shows the deleted chat until its next refresh.
      window.dispatchEvent(new Event("session-updated"));
      // From a ringing card over another chat (or Settings), the person stays where they are.
      if (visible) nav.home();
    } else {
      setConfirmDelete(true);
    }
  };

  // Block contact (the engine's `setContactBlocked`): by the contact's key, so every chat with it; the chat stays and
  // nothing tells the contact. Unblocking asks nothing: it only lets the contact be heard again.
  const blockKey = chatLink && params.peerPubKeyB64 ? params.peerPubKeyB64 : undefined;
  const setBlocked = (blocked: boolean) => {
    setConfirmBlock(false);
    if (!blockKey) return;
    // Blocked during a call (⋮, or the ringing card's Block contact): it ends at once, before the engine says so.
    if (blocked) endCallOfBlocked();
    // One the device could not save (no room left) is not kept: the engine left it as it was, so the menu offers it again.
    void engine.call("setContactBlocked", { peerPubKeyZ32: blockKey, blocked })
      .catch((e: unknown) => showBlockWhy(problemLine(e, t), { title: t(blocked ? "chat.block.failed" : "chat.block.unblockFailed") }));
  };

  const statusLabel = contactStatus(deliveryPeer, paired, status);

  const truncatedPeerKey = publicKeyLabel(params.peerPubKeyB64);
  // A reply's quote and the composer's bar name the author as this chat does.
  const nameOf: NameOf = (from) => from === "me" ? t("chat.reply.you") : from === "peer" ? lineName : undefined;
  const replyBar = replyingTo ? { key: replyingTo.id, name: nameOf(replyingTo.sender === "me" ? "me" : "peer"), snippet: messageSnippet(replyingTo, t, appCards, installed),
    mine: replyingTo.sender === "me", onCancel: () => setReplyingTo(null) } : undefined;
  // Until live: the connection icon tells the pairing; the "connected" moment belongs to the scene.
  const pairingShown = pairing.show && !!pairing.progress && pairing.progress.stage !== "live";

  // The call buttons, in the header and (the video call on a phone) in the ⋮ menu: why they are off, and what they start.
  // A blocked contact's answer is never heard: calling it would only ring it.
  const callBlocked = chatLink?.blocked ? t("chat.block.blocked")
    : webrtc.otherCallOn && webrtc.callState === "idle" ? t("calls.onAnother") : canWakeForCall ? null : callsBlocked;
  const callBusy = webrtc.callState !== "idle" || wakeCall.waking;
  const startCall = (withVideo: boolean) => {
    if (chatLink?.blocked) return;
    if (!(callsBlocked && canWakeForCall)) return webrtc.startCall(withVideo);
    wokeFrom.current = document.activeElement;
    void wakeCall.ring(withVideo);
  };
  // Waking the contact for a call, or why it gave up. In the chat's column while it is on screen; elsewhere over whatever
  // is (`callLayer`), as a call's own window is, with its Cancel: the column is hidden then.
  const wakeNotice = (wakeCall.waking || wakeCall.gaveUp) && (
    <div role="status" data-testid="wake-call" data-state={wakeCall.waking ? "waking" : "gave-up"}
      className="top-notice flex items-center gap-3 rounded-lg border border-border bg-panel-header px-4 py-2 text-sm text-text-primary shadow-xl">
      <span>{fillNames(t(wakeCall.waking ? "calls.waking" : "calls.wakeGaveUp"), { name: shownName })}</span>
      {wakeCall.waking && <button type="button" onClick={cancelWake} data-testid="wake-call-cancel" className="tap-target text-accent hover:text-accent-hover cursor-pointer">{t("common.cancel")}</button>}
    </div>
  );
  // A call could not use the microphone or camera (refused, or none there), or "Hide my IP from contacts" kept it from
  // starting (the TURN server did not answer, or this app's calls cannot keep to it): it says why, and how to fix it.
  // A call refused again while it shows is a new alert, said again. Like the wake notice, over whatever is on screen
  // when the chat is not: Camera pressed in a call's small window over Settings or another chat.
  const mediaNotice = webrtc.mediaProblem && (
    <CallMediaProblem key={webrtc.mediaProblemId} problem={webrtc.mediaProblem} of={webrtc.mediaProblemOf} />
  );
  // While the call's window is up it covers the chat's column, whose notices stack only inside it (a container): the
  // note hangs where the window does. Camera pressed in it, refused for good, said nothing anyone could see.
  const callWindowUp = callState === "offering" || callState === "answering" || callState === "connecting" || callState === "connected";
  const mediaNoticeInLayer = !visible || callWindowUp;
  // The system paused our microphone in a call (an iPhone's Home Screen app while the screen is locked): the contact
  // hears nothing until Ghostly is back on screen, and the call is still on. Only ever said while the call's window is up.
  const micPausedNotice = webrtc.micPaused && !webrtc.mediaProblem && (
    <div role="status" data-testid="call-mic-paused"
      className="top-notice rounded-lg border border-border bg-panel-header px-4 py-2 text-center text-sm text-text-primary shadow-xl">
      {t("calls.micPaused")}
    </div>
  );
  // Both go in the call's window, which a screen reader reads alone while it fills the screen: beside it, they went unsaid.
  const callNotices = !locked && (mediaNotice || micPausedNotice) ? <>{mediaNotice}{micPausedNotice}</> : null;
  /** The ⋮ menu's rarer rows: in it on a wide screen, in its More… sheet on a phone. `close` closes the menu they are in. */
  const rarerRows = (close: () => void) => <>
    <FolderMenuItem chat={sessionId} onChoose={() => { close(); setShowFolders(true); }} />
    {paired && platform?.getPeer(params.peerPubKeyB64) && (
      <MenuItem testId="chat-hold-open" onClick={() => { setShowHold(true); close(); }}
        icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8v13H3V8" /><path d="M1 3h22v5H1z" /><path d="M10 12h4" /></svg>}>
        {t("chat.menu.hold")}
      </MenuItem>
    )}
    <MenuItem testId="chat-refresh" onClick={() => { forceRefresh(); close(); }}
      icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" /><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10" /><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14" /></svg>}>
      {t("chat.menu.refresh")}
    </MenuItem>
    <MenuItem testId="chat-tech-info" onClick={() => { setShowTechInfo(true); close(); }}
      icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" /></svg>}>
      {t("chat.menu.techInfo")}
    </MenuItem>
  </>;

  return (
    // The chat's column, and beside it (over it when narrow) the contact's identities: the page is their container.
    <ChatOnScreen.Provider value={visible}>
    <CueChat.Provider value={sessionId}>
    <NowPlayingChat.Provider value={playingChat}>
    <div className="chat-pane flex-1 h-full">
    {/* A message that comes while the chat is open, read out once to a screen reader. */}
    <MessageAnnouncer chat={sessionId} linkId={paired ? chatLink?.id : undefined} messages={messages} nameOf={() => shownName} active={visible} ready={loaded} />
    {/* Files dropped anywhere on the column go to the composer (`data-file-drop`). */}
    <div ref={setColumn} data-file-drop className={`chat-column relative flex-1 ${appCovers ? "hidden" : "flex"} flex-col h-full min-w-0 bg-chat-bg`}>
      {visible && wakeNotice}
      {/* Our call rang out (RING_MS): it ended by itself, and says why. */}
      {webrtc.noAnswer && (
        <div role="status" data-testid="call-no-answer"
          className="top-notice rounded-lg border border-border bg-panel-header px-4 py-2 text-sm text-text-primary shadow-xl">
          {t("calls.noAnswer")}
        </div>
      )}
      {!mediaNoticeInLayer && mediaNotice}
      {/* Chat Header. On a phone held upright (`phoneHeader`) it is the back button, the avatar, the name with the room
          it needs, the connection, a voice call and ⋮, and one quiet line under the name; the video call, a bot's Tasks
          and the contact's identities are in the ⋮ menu; so in a column as narrow on a touch screen (most phones on their
          side, a tablet upright, a tablet on its side with a mini-app docked), and with a mouse in a column of 20 rem or
          less (a 768-880 px window at a 24 px browser font). Wider (a Pro Max on its side), or with a mouse in a wider
          column (a Desktop window at its default 900x700, a 479 px column at 16 px), every button is in the row, a
          little narrower than on a desktop. On the narrowest phone (320px) the back button gives 8px to
          the name, so "Cérebro (Mac)" and a bot's status under it still fit beside three buttons; its tap still lands on
          44 × 44 px (`.tap-target`). Its buttons and the avatar are sized in px, as the name is: in rem they grew with the
          browser's text size and left the name 33px at 150%. */}
      <div className="h-14 header-safe flex items-center justify-between px-4 max-md:ps-1 max-md:pe-1 bg-panel-header border-b border-border shrink-0">
        <div className="flex items-center gap-3 max-md:gap-1 min-w-0">
          <button
            onClick={nav.up}
            className={`md:hidden ${phoneHeader ? "w-[44px] max-[340px]:w-[36px] h-[44px] tap-target" : "w-[44px] h-[44px]"} flex items-center justify-center text-text-secondary rounded-full active:bg-surface-hover cursor-pointer shrink-0`}
            title={t("common.back")}
            data-testid="chat-back"
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="rtl:-scale-x-100">
              <path d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          {/* With a picture, a click opens it large (AvatarViewer.tsx). */}
          <AvatarOpener src={face?.photo ?? peerAvatar} name={shownName} testId="chat-avatar-open"
            className="relative w-10 h-10 max-md:w-[36px] max-md:h-[36px] rounded-full bg-surface-hover flex items-center justify-center shrink-0 [--ring:var(--theme-panel-header)]">
            <PeerAvatar peerPubKey={params?.peerPubKeyB64} label={shownName} named={!isAnonymous} photo={face?.photo} testId="chat-avatar" presence={paired} />
            {face && <FaceCorner face={face} />}
            {inviteCode && !pairedReady && (
              <span className="absolute -bottom-0.5 -end-0.5 w-[16px] h-[16px] flex items-center justify-center rounded-full text-[8px] bg-accent text-on-accent z-10 group/star">
                {/* Its meaning is the words beside it, read though they show only on hover. */}
                <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
                  <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" />
                </svg>
                <span className="absolute top-1/2 -translate-y-1/2 start-full ms-2 px-2 py-1 bg-surface-alt text-text-primary text-[10px] rounded whitespace-nowrap opacity-0 group-hover/star:opacity-100 transition-opacity pointer-events-none shadow-lg border border-border">
                  {t("chat.createdHere")}
                </span>
              </span>
            )}
          </AvatarOpener>
          <div className="min-w-0">
            {isEditingLabel ? (
              <input
                ref={labelInputRef}
                type="text"
                value={labelDraft}
                dir={draftDirection(labelDraft)}
                onChange={(e) => setLabelDraft(e.target.value)}
                {...labelComposition.inputProps}
                onKeyDown={(e) => {
                  if (labelComposition.composing(e)) return;
                  if (e.key === "Enter") saveLabel();
                  // Spent: a notice at the top that also answers Escape stays.
                  if (e.key === "Escape") { e.preventDefault(); setIsEditingLabel(false); }
                  // Done from the keyboard: the focus goes back to the name, not to the page. A click elsewhere keeps its own.
                  if (e.key === "Enter" || e.key === "Escape") setTimeout(() => nameRef.current?.focus(), 0);
                }}
                onBlur={saveLabel}
                placeholder={t("chat.setName")}
                className="bg-input-bg border-none rounded px-2 py-0.5 text-[15px] text-text-primary placeholder-text-muted focus:outline-none focus:ring-1 focus:ring-accent w-full max-w-[200px]"
                maxLength={30}
              />
            ) : (
              <div className="flex items-center gap-1.5 max-md:gap-1 min-w-0">
              {/* The one way to rename the chat: a button, so the keyboard reaches it too. Inside the screen's heading,
                  as a menu page's title is (layout/Page.tsx), focusable by the page alone, never by Tab.
                  On a phone the name has its room first: it does not shrink beside the status's emoji, which gives way
                  (PeerPresenceLine's `emojiOnPhone`), and is cut only when it alone is wider than the row. */}
              <h1 ref={headingRef} tabIndex={-1} className={`m-0 flex min-w-0 ${phoneHeader ? "shrink-0 max-w-full" : ""} text-[15px] font-normal leading-tight outline-none`}>
              <button
                type="button"
                ref={nameRef}
                onClick={startEditLabel}
                className={`group/name relative flex items-center min-w-0 max-md:before:absolute max-md:before:inset-x-0 max-md:before:-top-3 max-md:before:-bottom-5 max-md:before:content-[''] text-start text-[15px] font-normal m-0 leading-tight cursor-pointer rounded hover:text-accent transition-colors ${focus} ${isAnonymous ? "text-text-muted italic" : "text-text-primary"}`}
                title={t("chat.setNameHint")}
              >
                {/* With no name, the word alone: the start of their key ("Contact · 1kwb54" elsewhere) is on the line
                    right under it, and the whole of it was cut to "Contac…" on a 320px phone. Cut in its own direction,
                    as the group header's name is: in Arabic a Latin name cut by the page's direction lost its start. */}
                <span data-testid="chat-name" dir="auto" className="min-w-0 truncate">{isAnonymous ? t("common.unnamedContactShort") : shownName}</span>
                {!chatLabel && (
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="shrink-0 ms-1.5 text-text-muted opacity-0 group-hover/name:opacity-100 group-focus-visible/name:opacity-100 max-md:hidden"
                  >
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                  </svg>
                )}
              </button>
              </h1>
              {/* The contact's status (WISP 401 § Presence and status), and the dot's words for a screen reader; a phone shows the emoji. */}
              {paired && <PeerPresenceLine peerKey={params.peerPubKeyB64} testId="chat-presence" emojiOnPhone className="max-w-[40%] text-xs" />}
              {paired && !phoneHeader && <IdentityStack peerKey={params.peerPubKeyB64} name={shownName} open={showIdentities} onOpen={() => { setIdentityCard(undefined); setShowIdentities(open => !open); }}
                footer={face ? t("chat.shownWith", { provider: providerLabel(face.provider, t), key: truncatedPeerKey }) : undefined} />}
              {compat && <span data-testid="compat-chat" title={t("chat.compat.hint")}
                className="shrink-0 rounded bg-surface-hover px-1.5 py-0.5 text-[10px] leading-none text-text-muted whitespace-nowrap max-md:hidden">{t("chat.compat.label")}</span>}
              </div>
            )}
            {/* The contact's key, or "typing…" while they write (presence, not connection). Everything about the
                connection, pairing included, is the icon beside the calls. */}
            <div className="flex min-w-0 items-center gap-1.5">
              {/* A bot's line on a phone is its meter and what it is doing: its key is in the ⋮ menu, with its identities. */}
              <ChatSubtitle peerKey={paired ? params.peerPubKeyB64 : undefined} keyLabel={phoneHeader && paired && (usage || working) ? "" : truncatedPeerKey} />
              {/* A bot's usage (WISP 405 § Usage): what is left of its quota and when it resets; a tap says more. */}
              {usage && <UsageButton entry={usage} />}
              {/* What the bot is working on, from its running tasks; it opens the Tasks panel while the chat shows a card. */}
              {working && <WorkingLine entry={working} open={tasksOpen} onToggle={messages.some((m) => panelCard(m.card)) ? setTasksOpen : undefined} />}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 max-md:gap-0 shrink-0">
          {/* The chat's one connection control: its icon, and one panel with the choice and the rest under Details. */}
          <ChatConnection key={sessionId} peerKey={params.peerPubKeyB64} contact={isAnonymous ? undefined : shownName} paired={paired} myKey={techInfo?.myPubKey} status={statusLabel}
            pairing={pairingShown && pairing.progress ? { progress: pairing.progress, onShow: pairing.scene
              ? () => scrollIntoViewGently(document.getElementById(pairingSceneId)) : undefined } : undefined}
            scene={pairing.scene && !!pairing.progress} phone={phoneHeader} callOn={callState !== "idle" && !ringsIn}
            declineRingIn={ringsIn ? rejectCall : undefined} />
          <CallButtons audioRef={callButtonRef} phone={phoneHeader} blocked={callBlocked} busy={callBusy} onCall={startCall} />
          {/* Only while a bot's card is here (WISP 405 · Status Cards). */}
          <TasksButton rows={cardRows} open={tasksOpen} onOpenChange={setTasksOpen} returnFocus={phoneHeader ? optionsRef : undefined} />
          {/* Options dropdown. With every button in the row, a thumb's 44 px on a touch screen (`touch:`: a phone on its
              side, a tablet). */}
          <div className="relative" ref={menuRef}>
            <button
              ref={optionsRef}
              onClick={() => setMenuOpen(!menuOpen)}
              onKeyDown={openOnArrow(() => setMenuOpen(true))}
              className={`relative ${phoneHeader ? "w-[44px] h-[44px] flex items-center justify-center" : "p-2 touch:p-0 touch:w-[44px] touch:h-[44px] touch:flex touch:items-center touch:justify-center"} text-text-secondary hover:text-accent rounded-full hover:bg-surface-hover transition-colors cursor-pointer`}
              title={t("chat.options")}
              aria-haspopup="true"
              aria-expanded={menuOpen}
              data-testid="chat-options"
            >
              <svg
                width={phoneHeader ? 20 : 18}
                height={phoneHeader ? 20 : 18}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="1" />
                <circle cx="12" cy="5" r="1" />
                <circle cx="12" cy="19" r="1" />
              </svg>
              {/* The bot's tasks still going and its routines not paused, counted where its Tasks are on a phone. */}
              {phoneHeader && goingCards > 0 && (
                <span data-testid="chat-tasks-count" aria-hidden="true"
                  className="absolute top-1 end-1 min-w-4 h-4 px-1 rounded-full bg-accent text-on-accent text-[10px] font-bold leading-4 text-center">{goingCards > 99 ? "99+" : goingCards}</span>
              )}
            </button>
            {/* In groups, top to bottom: what is done to the chat now (on a phone a video call first), the conversation
                (the contact's identities, a bot's Tasks while one is going), the rarer rows (on a phone behind More…,
                a second sheet), and Delete chat apart at the end. A pinned chat's place is the chat list's: dragged
                there, or Alt+↑/↓ on its row (hooks/useRowReorder.ts). */}
            <Menu testId="chat-options-menu" open={menuOpen} onClose={closeMenu} anchorRef={menuRef} focusFirst>
              {phoneHeader && (
                <MenuItem testId="call-video" disabled={!!callBlocked || callBusy} title={callBlocked ?? undefined} hint={callBlocked} onClick={() => { closeMenu(); startCall(true); }}
                  icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M23 7l-7 5 7 5V7z" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>}>
                  {t("calls.video")}
                </MenuItem>
              )}
              <MenuItem testId="chat-search-open" onClick={() => { closeMenu(); search.show(); }} icon={<SearchIcon />}>{t("chat.search.open")}</MenuItem>
              <MuteMenuItem chat={sessionId} onChoose={() => { closeMenu(); setShowMute(true); }} onDone={closeMenu} />
              <TranslateMenuItem chat={sessionId} onChoose={() => { closeMenu(); setShowTranslate(true); }} />
              <MenuItem testId="chat-pin-toggle" onClick={() => { setSessionPinned(sessionId, !isSessionPinned(sessionId)); closeMenu(); }} icon={<PinIcon active={isSessionPinned(sessionId)} />}>
                {isSessionPinned(sessionId) ? t("chat.menu.unpin") : t("chat.menu.pin")}
              </MenuItem>
              {/* Until the contact's session is ready, not just while the card is up: the card goes as soon as the
                  contact arrives, and this stays the way to copy the invite again until the chat is live. */}
              {inviteCode && !pairedReady && (
                <MenuItem testId="chat-copy-invite" onClick={() => { handleCopyCode(inviteShareText(inviteCode)); closeMenu(); }}
                  icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>}>
                  {t("sidebar.copyInvite")}
                </MenuItem>
              )}
              {/* The invite card and its QR go with the first message: until the chat is live this shows the QR again. */}
              {inviteCode && !pairedReady && (
                <MenuItem testId="chat-invite-qr" onClick={() => { setShowInviteQr(true); closeMenu(); }}
                  icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3h-3zM21 14v.01M21 21v.01M17 21h.01M21 17.5v.01" /></svg>}>
                  {t("invite.qrTitle")}
                </MenuItem>
              )}
              {((phoneHeader && (paired || goingCards > 0)) || compat) && <>
                <MenuSeparator />
                {phoneHeader && paired && <IdentityMenuItem peerKey={params.peerPubKeyB64} name={shownName} keyLabel={truncatedPeerKey}
                  onOpen={() => { closeMenu(); setIdentityCard(undefined); setShowIdentities(true); }} />}
                {phoneHeader && goingCards > 0 && (
                  <MenuItem testId="chat-tasks" onClick={() => { closeMenu(); setTasksOpen(true); }}
                    icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6h11M9 12h11M9 18h11" /><path d="m3.5 6 1.2 1.2L7 5M3.5 12l1.2 1.2L7 11M3.5 18l1.2 1.2L7 17" /></svg>}>
                    {t("cards.panel.buttonCount", { count: goingCards })}
                  </MenuItem>
                )}
                {compat && (
                  <MenuItem testId="chat-continue-new" onClick={() => {
                    closeMenu();
                    void continueInNewChat(sessionId).then(next => {
                      if (next) void sendMessage(next.message).finally(() => nav.conversation(chatPath(next.sessionId)));
                    }, () => {});
                  }}
                    icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 11V6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v15l4-4h5" /><path d="M16 19h6m-3-3 3 3-3 3" /></svg>}>
                    {t("chat.menu.continueNew")}
                  </MenuItem>
                )}
              </>}
              <MenuSeparator />
              {sheetMenu
                ? <MenuItem testId="chat-more-open" onClick={() => { closeMenu(); setShowMore(true); }}
                    icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></svg>}>
                    {t("chat.menu.more")}
                  </MenuItem>
                : rarerRows(closeMenu)}
              <MenuSeparator />
              {blockKey && (chatLink?.blocked
                ? <MenuItem testId="chat-unblock" onClick={() => { closeMenu(); setBlocked(false); }}
                    icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /></svg>}>
                    {t("chat.menu.unblock")}
                  </MenuItem>
                : <MenuItem testId="chat-block" danger onClick={() => { setConfirmBlock(true); closeMenu(); }}
                    icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" /></svg>}>
                    {t("chat.menu.block")}
                  </MenuItem>)}
              <MenuItem danger onClick={() => { setConfirmDelete(true); closeMenu(); }}
                icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></svg>}>
                {t("sidebar.deleteChat")}
              </MenuItem>
            </Menu>
            <Menu testId="chat-more-menu" open={showMore} onClose={() => setShowMore(false)} anchorRef={menuRef} focusFirst label={t("chat.menu.moreTitle")}>
              {rarerRows(() => setShowMore(false))}
            </Menu>
            <MuteMenu chat={sessionId} open={showMute} onClose={() => setShowMute(false)} anchorRef={menuRef} />
            <TranslateMenu chat={sessionId} open={showTranslate} onClose={() => setShowTranslate(false)} anchorRef={menuRef} />
            <ChatFolderMenu chat={sessionId} open={showFolders} onClose={() => setShowFolders(false)} anchorRef={menuRef} returnFocus={optionsRef} />
            {/* ⋮ → Copy invite closes the menu on the same click: its Copied is said out here. */}
            <CopiedStatus copied={codeCopied} />
          </div>
        </div>
      </div>

      {/* On a phone the chat list's notices are on another screen: what is written here waits too. */}
      <OfflineBanner inChat />
      <ReconnectingBanner inChat />
      {/* Our call found no path to the contact (a VPN or firewall that blocks UDP, on either side): where a TURN server
          is set, and the guide. It stays until closed, so it is a line under the header, never over its controls. */}
      {(webrtc.noPath || noPathShown) && !webrtc.mediaProblem && (
        <CallNoPathNotice iceServers={engine.state?.settings.iceServers} returnFocus={optionsRef} onClose={() => { webrtc.dismissNoPath(); setCallNoPath(sessionId, false); }} />
      )}
      <ChatSearchBar search={search} nameOf={m => nameOf(m.sender === "me" ? "me" : "peer") ?? shownName} appCards={appCards} />
      {appHere && <ChatAppResumeSlot linkId={appHere} />}
      <PinnedBar pin={pin} index={quoteIndex} onUnpin={() => pinMessage(undefined, true)} returnFocus={optionsRef} appCards={appCards} installed={installed}
        giveWayTo={editing ? `edit:${editing.id}` : replyingTo ? `reply:${replyingTo.id}` : undefined} />
      {refusal && <div role="status" data-testid="chat-notice" className="px-4 py-2 text-xs bg-surface-alt text-text-secondary border-b border-border">
        <Notice problem={refusal} className="text-xs" />
      </div>}
      <EscrowBarSlot linkId={paired ? chatLink?.id : undefined} returnFocus={optionsRef} />

      <PeerServices peerPubKey={params.peerPubKeyB64} showLink={!paired} onManage={() => setShowServices(true)} />

      {chatLink?.blocked && blockKey && <ChatBlockedLine onUnblock={() => setBlocked(false)} returnFocus={optionsRef} />}

      {compat && session?.continuedIn && (
        <div data-testid="compat-continued" className="flex items-center justify-center gap-2 bg-panel-header/60 px-4 py-1.5 text-xs text-text-secondary">
          <span>{t("chat.compat.continued")}</span>
          <button type="button" className="underline text-accent cursor-pointer" onClick={() => nav.conversation(chatPath(session.continuedIn!))}>{t("chat.compat.open")}</button>
        </div>
      )}

      {/* Messages */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div ref={jump.listRef} data-message-list className="flex-1 overflow-y-auto [overflow-anchor:none] chat-wallpaper">
        {/* A bubble arriving slides in from its side: clipped here, it never makes the list scroll sideways (a scrollbar, and a jump). */}
        <div ref={jump.columnRef} className="max-w-3xl mx-auto py-3 overflow-x-clip">
          {session?.createdAt && Number.isFinite(session.createdAt) && session.createdAt > 0 && (
            <p data-testid="chat-created" className="mb-3 px-4 text-center chat-text-note text-text-muted">
              <time dateTime={new Date(session.createdAt).toISOString()}>
                {t("common.chatCreated", {date: formatAt(session.createdAt, { dateStyle: "medium", timeStyle: "short" }, language)})}
              </time>
            </p>
          )}
          {/* The scene and the invite it waits on: side by side where the column has room for both. */}
          <div className="pairing-invite"><div className="pairing-invite-row">
          {pairing.scene && pairing.progress && (
            <PairingScene id={pairingSceneId} progress={pairing.progress} contact={shownName}
              retry={() => void pairing.retry()} retrying={pairing.retrying} retryError={pairing.retryError} />
          )}
          {/* Only once the chat's history was read too (`loaded`, as the empty-chat hint below): a chat whose first
              message went out before the contact came had no rows for a moment after a reload, and showed the card. */}
          {inviteCode && loaded && (
            <InviteCard code={inviteCode} shown={!pairedReady && !invitePast && rawMessages.length === 0} />
          )}
          </div></div>
          {/* Only once the chat's history was read: after a reload an engine-backed chat has no rows until the engine's
              first history for it, and a chat with history said it had none for a moment (`loaded`). */}
          {loaded && !inviteCode && !pairing.show && rawMessages.length === 0 && (
            <div className="flex items-center justify-center min-h-[200px]">
              <div className="bg-surface-alt/90 rounded-lg px-4 py-2 text-center">
                <p data-testid="chat-empty" className="text-text-muted chat-text-system">
                  {t("chat.empty")}
                </p>
              </div>
            </div>
          )}
          {(() => {
            const drawn = timeline.slice(rowWindow.from, rowWindow.to);
            const draw = (row: (typeof drawn)[number]) => row.kind === "transport"
              ? <TransportLine key={`transport:${row.entry.id}`} entry={row.entry} earlier={row.earlier} contact={lineName} />
              : row.kind === "identity"
              ? <IdentityShareLine key={`identity:${row.entry.id}`} entry={row.entry} link={chatLink} contact={lineName}
                onOpen={e => {
                  // Theirs: the contact's panel on that card. Mine: the composer's picker on it, where mine are shared.
                  if (e.side === "mine") { setShowIdentities(false); setMyIdentity({ id: e.proof, at: Date.now() }); return; }
                  setIdentityCard({ side: e.side, id: e.proof }); setShowIdentities(true);
                }} />
              : (
              <MessageRow
                key={row.message.id}
                message={row.message}
                peerAck={peerAck}
                peerPubKey={params.peerPubKeyB64}
                peerNick={contactNick}
                contactName={isAnonymous ? "" : lineName}
                onDelete={() => forgetMessage(row.message.id, row.message.sender === "me" && row.message.delivery === "waiting", row.message.sender !== "system")}
                onDeleteForEveryone={paired && chatLink && removableForEveryone(row.message) ? () => removeForEveryone(row.message.id) : undefined}
                // Only a paired chat carries replies; a compatibility chat's contact would see the text alone.
                onReply={paired && replyTarget(row.message) ? () => { setEditing(null); setReplyingTo(row.message); } : undefined}
                onEdit={paired && chatLink && editableText(row.message) ? () => { setReplyingTo(null); setEditing(row.message); } : undefined}
                quote={paired && row.message.replyTo ? quoteFor(row.message.replyTo, quoteIndex, nameOf, t, appCards, installed) : undefined}
                // A press is a reply: only a paired chat carries one.
                buttons={paired ? buttonsOf.get(row.message.id) : undefined}
                compactPress={paired && presses.has(row.message.id)}
                linkId={paired ? chatLink?.id : undefined}
                // The same: a compatibility chat has no room for a reaction.
                onReact={paired && replyTarget(row.message) ? emoji => react(row.message.id, emoji) : undefined}
                onPin={paired && replyTarget(row.message) ? () => pinRow(row.message) : undefined}
                pinned={!!pin && replyTarget(row.message) === pin.id}
                onSave={chatLink?.id ? () => saveRow(row.message.id) : undefined}
                saved={savedHere.has(row.message.id)}
                reactionName={reactionName}
                highlight={search.highlight(row.message.id)}
                {...forwarding.rowProps(row.message)}
              />
            );
            return <DaySections rows={drawn} days={days} from={rowWindow.from} draw={row => {
              if (row.kind !== "message") return draw(row);
              if (stackHeads.has(row.message.id)) return null;
              const run = stacks.get(row.message.id);
              if (!run) return draw(row);
              return <RoutineStack key={`stack:${row.message.id}`} mine={row.message.sender === "me"} cards={run.map(m => m.card as RoutineCard)}>
                {run.map(message => draw({ kind: "message", message }))}
              </RoutineStack>;
            }} />;
          })()}
        </div>
      </div>
      <JumpToLatest count={jump.count} far={jump.far} onJump={jump.toNew} />
      </div>

      {chatPeer?.hold && <ChatHoldLine hold={chatPeer.hold} name={shownName} />}

      {/* Input; while messages are chosen, what to do with them. */}
      {forwarding.bar}
      {forwarding.dialog}
      <div className={forwarding.selecting ? "hidden" : "contents"}>
      <MessageInput draftId={sessionId}
        key={sessionId}
        onScreen={visible}
        // Said to the contact on the live session only; stops when the text goes, the chat is left or the page is hidden.
        onTyping={paired ? onTyping : undefined}
        // A paired chat has no mentions; a link preview made in the composer goes with the text, and so does a reply.
        onSend={async (text, _mentions, extra) => {
          const answering = replyNow<ChatMessage>(sessionId);
          // A translation sent: its original is kept beside it, on this device only.
          const { translated, ...rest } = extra ?? {};
          const options = translated ? { ...rest, onSent: (id: string) => keepSentOriginal(sessionId, id, translated) } : extra;
          const error = await sendMessage(text, answering ? { ...options, replyTo: answering.id } : options);
          if (!error && answering) replied(sessionId, answering);
          // The engine says why in English: said here in the app's language (lib/errorText.ts), as a group's composer does.
          // A text the DHT packet cannot carry in a chat on DHT only, as the count said it before Send (lib/delivery.ts).
          return error && refusalLine(error, t, deliveryPeer, false);
        }}
        reply={replyBar}
        translation={composerTranslation}
        // Editing one of mine (WISP 400 § Edits): the new text shows here at once and reaches the contact when it can.
        edit={editing && chatLink ? { key: editing.id, text: editing.text, snippet: replySnippet(editing.text), preview: editing.preview, onClose: () => setEditing(null),
          onSave: async (text, extra) => (await engine.call("editMessage", { linkId: chatLink.id, messageId: editing.id, text, ...(extra?.preview && { preview: extra.preview }) })
            .then(result => ({ error: result.error && refusalLine(result.error, t, deliveryPeer, true) }), (e: unknown) => ({ error: e instanceof Error ? problemLine(e, t) : t("chat.editFailed") }))).error } : undefined}
        onEditLast={paired && chatLink ? () => {
          const last = [...messages].reverse().find(editableText);
          if (last) { setReplyingTo(null); setEditing(last); }
        } : undefined}
        // Ghostly offline, or a security stop: nothing can go. Otherwise what cannot go now waits. Never closed while a
        // message goes: off the live link that is the DHT publication, seconds, and what was typed then went nowhere.
        // The composer sends one at a time itself, and an Enter pressed meanwhile goes next.
        disabled={paired && (!!chatStop || engine.state?.settings.online === false)}
        disabledPlaceholder={t("chat.disabledPlaceholder")}
        // The DHT carries a few hundred characters, fewer for an edit; the direct link has room for long invoices and ecash tokens.
        softBytes={paired && !chatLive ? editing ? DHT_EDIT_FITS : DHT_TEXT_FITS : undefined}
        softTitle={paired && !chatLive ? dhtOverLine(t, deliveryPeer, !!editing) : undefined}
        maxLength={paired ? 16_384 : platform?.getPeer(params.peerPubKeyB64)?.dataLink === "open" ? 4000 : undefined}
        // The engine's limit is 16 KiB of UTF-8, not characters: "é" counts two, an emoji four.
        textBytes={paired ? 16_384 : undefined}
        onSendFile={platform ? sendFile : undefined}
        fileUnavailable={paired ? chatStop ?? (chatLive && !platform?.getPeer(params.peerPubKeyB64)?.capabilities?.files ? t("chat.filesNeedUpdate") : undefined) : undefined}
        // The + → Payment row still opens on these: its Accept side is where this chat's ways of paying are chosen.
        paymentsUnavailable={!paymentsOn ? t("chat.payments.off") : chatStop ? chatStop : contactRefusesPay ? (chatPeer?.capabilities?.networks && !Object.keys(chatPeer.capabilities.networks).length ? t("chat.payments.noWallet") : t("chat.payments.offOrOld")) : undefined}
        paymentsUnavailableContact={paymentsOn && !chatStop && contactRefusesPay}
        payments={
          walletState && wallet && peerKey
            ? { balance: walletState.balance, contact: isAnonymous ? undefined : shownName, onSend: paySend, onRequest: payRequest,
              // Paying needs live: a bearer token never waits in a queue or a hold. A request can wait.
              sendUnavailable: paired && !chatLive ? t("chat.payments.needLive") : undefined, reviewContext:platform?.getPeer(peerKey)?.id ? {wallet,peer:peerKey,linkId:platform.getPeer(peerKey)!.id!}:undefined,
              // Which ways this chat accepts: chosen on the composer's Accept side, for this chat only.
              onSaveMethods: chatPeer && platform ? ({ methods, networks }) => platform.setChatPaymentMethods(peerKey, methods, networks) : undefined }
            : undefined
        }
        identities={paired ? { peerKey: params.peerPubKeyB64, contact: shownName, open: myIdentity } : undefined}
        // Made on this device and sent with the text; the contact's app never contacts the site (WISP 401).
        linkPreviews={paired && settings.linkPreviews}
        // The apps this contact and you share, chosen per chat: always reachable here, even before anything is shared.
        services={composerServices(t, platform, params.peerPubKeyB64, shownName, () => setShowServices(true))}
        apps={appsOn && paired && chatLink ? { onOpen: () => setShowApps(true), hint: appsComposerHint(platform?.getPeer(params.peerPubKeyB64), shownName, t) ?? undefined } : undefined}
        escrow={paired && chatLink && !chatLink.blocked ? { onOpen: () => setShowEscrowStudio(true), unavailable: chatStop ?? undefined } : undefined}
      />
      </div>
      {/* Translate's question for a model that is not here yet. */}
      {translateQuestion}

      {/* Incoming call notification */}
      {/* Incoming call notification: over whatever is on screen, since this chat may not be. */}
      {webrtc.callState === "incoming" && !locked && createPortal(
        <IncomingCallNotification
          peerName={shownName}
          hasVideo={incomingHasVideo}
          // Answered over a dialog left open, the page it was opened from stays under it: a question asked in the chat on
          // screen (Delete chat?, Forward) would be left open in a page now hidden. The call's own window, pinned, is
          // there once the dialog is closed.
          onAcceptAudio={(overDialog) => { webrtc.acceptCall(false); if (!visible && !overDialog) nav.conversation(chatPath(sessionId)); }}
          onAcceptVideo={(overDialog) => { webrtc.acceptCall(true); if (!visible && !overDialog) nav.conversation(chatPath(sessionId)); }}
          onReject={webrtc.rejectCall}
          // On a call in another chat: End and answer ends it first (useWebRTC), or Decline. Never two calls at once.
          onCall={webrtc.otherCallOn}
          onDelete={() => setConfirmDelete(true)}
          onBlock={blockKey && !chatLink?.blocked ? () => setConfirmBlock(true) : undefined}
        />,
        callLayer ?? document.body,
      )}

      {!visible && wakeNotice && !locked && createPortal(wakeNotice, callLayer ?? document.body)}
      {!callWindowUp && mediaNoticeInLayer && mediaNotice && !locked && createPortal(mediaNotice, callLayer ?? document.body)}

      {/* How the call ended, said once (`callEndSaid`): where the call's window hangs, since this chat may be off screen. */}
      {!locked && createPortal(<p role="status" className="sr-only" data-testid="call-end-spoken">{callEndSaid.notice ? "" : callEndSaid.text}</p>, callLayer ?? document.body)}

      {/* Active call overlay */}
      {(webrtc.callState === "offering" ||
        webrtc.callState === "answering" ||
        webrtc.callState === "connecting" ||
        webrtc.callState === "connected") && (
        <CallOverlay
          layer={callLayer}
          pinned={!visible}
          onReturnToChat={() => nav.conversation(chatPath(sessionId))}
          // Answered by End and answer, the call has no button of its own to give the focus back to: this chat's has it.
          returnFocus={() => (visible ? callButtonRef.current : null)}
          callState={webrtc.callState}
          localStream={webrtc.localStream}
          remoteStream={webrtc.remoteStream}
          isMuted={webrtc.isMuted}
          isVideoOff={webrtc.isVideoOff}
          isScreenSharing={webrtc.isScreenSharing}
          screenSound={webrtc.screenSound}
          canSendVideo={webrtc.canSendVideo}
          canShareScreen={webrtc.canShareScreen}
          screenShareUnavailable={webrtc.screenShareUnavailable}
          screenShareError={webrtc.screenShareError}
          remoteHasVideo={webrtc.remoteHasVideo}
          remoteIsScreenSharing={webrtc.remoteIsScreenSharing}
          callStartedAt={webrtc.callStartedAt}
          reconnecting={webrtc.reconnecting}
          peerName={shownName}
          onHangUp={() => webrtc.hangUp()}
          onToggleMute={webrtc.toggleMute}
          onToggleVideo={webrtc.toggleVideo}
          onToggleScreenShare={webrtc.toggleScreenShare}
          devices={callDevices}
          notices={callNotices}
        />
      )}

      {showApps && appsOn && chatLink && params && (
        <ChatAppsDialog linkId={chatLink.id} name={shownName} blocked={appsStopped} error={appsError} onClose={() => { setShowApps(false); setAppsError(null); }} onCovered={sayAppWhy}
          waiting={appsComposerHint(platform?.getPeer(params.peerPubKeyB64), shownName, t)} />
      )}
      {showEscrowStudio && paired && chatLink && (
        <Suspense fallback={<StudioLoading onClose={() => setShowEscrowStudio(false)} />}>
          <LazyPlsEscrowStudioHost
            chat={{ linkId: chatLink.id, contactName: shownName, blocked: !!chatLink.blocked }}
            onClose={() => setShowEscrowStudio(false)}
          />
        </Suspense>
      )}
      {showServices && params && (
        <ChatServicesDialog peerPubKey={params.peerPubKeyB64} name={shownName} onClose={() => setShowServices(false)} />
      )}
      {showInviteQr && inviteCode && !pairedReady && (
        <LinkQrDialog title={t("invite.title")} url={inviteShareText(inviteCode)} qr={inviteQrSegments(inviteCode)} onClose={() => setShowInviteQr(false)} />
      )}
      {showHold && chatPeer && params && platform && (
        <ChatHoldDialog peer={chatPeer} name={shownName} onClose={() => setShowHold(false)}
          onSave={(enabled) => platform.setChatHold(params.peerPubKeyB64, enabled)} />
      )}
      {confirmDelete && <DeleteChatDialog name={`${shownName} · ${truncatedPeerKey}`} onClose={()=>setConfirmDelete(false)} onConfirm={handleDelete} callOn={callHoldsChat} peerKey={params.peerPubKeyB64} />}
      {confirmBlock && blockKey && <DeleteChatDialog name={shownName} title={t("chat.block.title", { name: isolate(shownName) })} body={t("chat.block.body")}
        confirm={t("chat.block.confirm")} onClose={() => setConfirmBlock(false)} onConfirm={() => setBlocked(true)} returnFocus={optionsRef} />}
      {showTechInfo && techInfo && (
        <TechInfoDialog onClose={() => setShowTechInfo(false)} returnFocus={optionsRef}>
        <div className="p-4 space-y-4 text-sm">
          <TechInfoSection title={t("chat.tech.identity")}>
            <TechInfoRow label={t("chat.tech.sessionId")} value={techInfo.sessionId} mono copyable />
            <TechInfoRow label={t("chat.tech.myKey")} value={techInfo.myPubKey} mono copyable />
            <TechInfoRow label={t("chat.tech.peerKey")} value={techInfo.peerPubKey} mono copyable />
            <TechInfoRow label={t("chat.tech.encKey")} value={techInfo.encKeyPreview} mono />
          </TechInfoSection>
          <TechInfoSection title={t("chat.tech.protocol")}>
            <TechInfoRow label={t("chat.tech.network")}
              value={techInfo.peerToPeer ? t("chat.tech.networkPeerToPeer", { webrtc: "WebRTC DataChannel", pkarr: "Pkarr" }) : techInfo.protocol} />
            <TechInfoRow label={t("chat.tech.encryption")} value={techInfo.encryption} />
            {paired && deliveryPeer?.dhtDelivery?.forwardSecrecy && <ForwardSecrecyRow state={deliveryPeer.dhtDelivery.forwardSecrecy} />}
            <TechInfoRow label="TTL" value={`${techInfo.messageTtl}s`} />
            <TechInfoRow label={t("chat.tech.created")} value={formatAt(techInfo.createdAt, { dateStyle: "short", timeStyle: "medium" }, language)} />
          </TechInfoSection>
          <TechInfoSection title={t("chat.tech.sync")}>
            <TechInfoRow label={t("chat.tech.status")} value={status in STATUS_TEXT ? t(STATUS_TEXT[status]) : status} />
            <TechInfoRow label={t("chat.tech.pollInterval")} value={`${Math.round(techInfo.currentPollInterval / 1000)}s`} />
            <LastSyncRow peerKey={params.peerPubKeyB64} />
            <TechInfoRow label={t("chat.tech.messages")} value={messages.length.toString()} />
          </TechInfoSection>
          <TechInfoSection title={t("chat.tech.ackStatus")}>
            <TechInfoRow
              label={t("chat.tech.peerAck")}
              value={techInfo.peerAck > 0 ? formatAt(techInfo.peerAck, { timeStyle: "medium" }, language) : t("chat.tech.none")}
            />
          </TechInfoSection>
        </div>
        </TechInfoDialog>
      )}
    </div>
    {/* A mini-app opened here (WISP 1200): beside the chat, over it on a phone. Always here while Apps is, so its frame
        never moves. */}
    {appHere && params && (
      <ChatAppSlot linkId={appHere} sessionId={sessionId} contact={{ name: shownName, named: !isAnonymous }}
        peerKey={params.peerPubKeyB64} photo={face?.photo} myKey={techInfo?.myPubKey} status={statusLabel} callOn={callState !== "idle" && !ringsIn}
        declineRingIn={ringsIn ? rejectCall : undefined} />
    )}
    {/* Why an app did not open here, over the app that covers the chat: over the whole window, above its panel. */}
    <Toast toast={appWhy} onDismiss={dismissAppWhy} testId="chat-app-why" />
    <Toast toast={blockWhy} onDismiss={dismissBlockWhy} testId="chat-block-why" />
    {showIdentities && params && (
      <ContactIdentitiesPanel key={identityCard ? `${identityCard.side}:${identityCard.id}` : "panel"} peerKey={params.peerPubKeyB64} name={shownName}
        card={identityCard} onClose={() => setShowIdentities(false)} />
    )}
    </div>
    </NowPlayingChat.Provider>
    </CueChat.Provider>
    </ChatOnScreen.Provider>
  );
}

/**
 * The chat's Tech Info, a dialog: the focus goes into it, Tab stays in it, Escape or its ✕ closes it, and the focus goes
 * back to ⋮ (the menu's row that opened it is gone by then).
 */
function TechInfoDialog({ onClose, returnFocus, children }: { onClose: () => void; returnFocus: React.RefObject<HTMLElement | null>; children: React.ReactNode }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog, onClose, () => true, returnFocus);
  const backdrop = useBackdropDismiss(onClose);
  // Padded clear of the notch, the home bar and the sides, as Set status is (StatusPicker.tsx), and no taller than that
  // leaves: 80% of a small phone's height reached under its notch.
  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] [[data-keyboard=true]_&]:pb-2 animate-fade-in" {...backdrop}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="chat-tech-info-title"
        className="focus:outline-none bg-surface-alt rounded-xl max-w-md w-full max-h-[min(80vh,100%)] overflow-y-auto shadow-2xl animate-fade-in"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-border">
          <h2 id="chat-tech-info-title" className="text-lg font-semibold text-text-primary">{t("chat.menu.techInfo")}</h2>
          <button
            onClick={onClose}
            aria-label={t("common.close")}
            className="tap-target p-1.5 text-text-muted hover:text-text-primary hover:bg-surface-hover rounded-full transition-colors"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function TechInfoSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-bold text-accent uppercase tracking-wider">{title}</h3>
      <div className="bg-surface rounded-lg p-3 space-y-1.5">
        {children}
      </div>
    </div>
  );
}

/**
 * Whether what this chat sends while the contact is away (DHT text, held messages) has keys used once (WISP 4xx): On or
 * Off, and why behind ⓘ. A live connection has fresh keys either way, which the ⓘ says too.
 */
function ForwardSecrecyRow({ state }: { state: "on" | "starting" | "unsupported" | "stopped" }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  const why = ({ on: "chat.tech.forwardSecrecyOnInfo", starting: "chat.tech.forwardSecrecyStartingInfo", unsupported: "chat.tech.forwardSecrecyOldAppInfo", stopped: "chat.tech.forwardSecrecyStoppedInfo" } as const)[state];
  return (
    <div data-testid="tech-forward-secrecy" data-state={state} className="text-xs">
      <div className="flex justify-between items-center gap-3">
        <span className="text-text-muted shrink-0 flex items-center gap-1.5">{t("chat.tech.forwardSecrecy")}
          <InfoButton open={open} onToggle={() => setOpen(!open)} controls={id} testId="tech-forward-secrecy-info" className="-my-1" /></span>
        <span className={state === "on" ? "text-text-primary" : "text-text-secondary"}>{t(state === "on" ? "chat.tech.forwardSecrecyOn" : "chat.tech.forwardSecrecyOff")}</span>
      </div>
      {open && <p id={id} className="mt-1.5 text-text-secondary leading-relaxed">{t(why)} {t("chat.tech.forwardSecrecyLive")}</p>}
    </div>
  );
}

/** The tech panel's last sync, read where it shows: each poll of the open chat draws this row, not the page. */
function LastSyncRow({ peerKey }: { peerKey: string }) {
  const { t, language } = useI18n();
  const lastSync = useEngineValue((state) => state?.links.find(l => l.peerPubKeyZ32 === peerKey)?.lastSyncAt || null);
  return <TechInfoRow label={t("chat.tech.lastSync")} value={lastSync ? formatAt(lastSync, { timeStyle: "medium" }, language) : "—"} />;
}

/** A copyable row says Copied only once the key is copied, and Not copied when refused: `status` says it too. */
function TechInfoRow({ label, value, mono, copyable }: { label: string; value: string; mono?: boolean; copyable?: boolean }) {
  const { copied, failed, copy, status } = useCopyKey(value, { sayFailed: true });
  const { t } = useI18n();

  return (
    <div className="flex justify-between gap-3 text-xs">
      <span className="text-text-muted shrink-0">{label}</span>
      {copyable ? (<>
        {status}
        <button
          type="button"
          onClick={copy}
          className={`text-end break-all bg-transparent border-none p-0 cursor-pointer hover:text-accent transition-colors max-md:min-h-6 ${mono ? "font-mono" : ""} ${copied ? "text-accent" : "text-text-secondary"}`}
          title={t("chat.message.copyHint")}
        >
          {copied ? t("common.copied") : failed ? t("common.notCopied") : value}
        </button>
      </>) : (
        <span className={`text-text-secondary text-end break-all ${mono ? "font-mono" : ""}`}>
          {value}
        </span>
      )}
    </div>
  );
}
