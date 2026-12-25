import { memo, useCallback, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { PeerAvatar } from "./Avatar";
import { GroupAvatar } from "./GroupAvatar";
import { answerable, InvitationButtons, InvitationRefusal, LinkTryAgain, TakenBackDelete, invitationStatus, useInvitationAnswer } from "./GroupInvitation";
import { ContactMarks, FaceCorner } from "./identities/ContactMarks";
import { useChosenProfile, type ContactFace } from "./identities/contactFace";
import { PinIcon } from "./PinIcon";
import { DeliveryIcon } from "./chat/DeliveryStatus";
import { TypingText } from "./TypingIndicator";
import { usePeerTypingActivity } from "../hooks/useTyping";
import { presenceWords, usePeerPresence } from "../lib/presence";
import { PeerStatusMark, PresenceDot } from "./PresenceMarks";
import { BellIcon, MuteMenu } from "./ChatMute";
import { useI18n } from "../contexts/I18nContext";
import { filePreview, formatListTime, previewText } from "../lib/chatList";
import { appCardLine, appCardsShown, cardLine, isPurePlsEscrowEnvelope, plsEscrowPreviewLine, showsCard } from "../lib/statusCards";
import { useAppsAvailable } from "../lib/apps/flag";
import { useInstalledApps } from "../lib/apps/installed";
import { deliveryShape, useDeliveryWords, useDhtOnly, waitsForLive, type DhtOnlyBy } from "../lib/delivery";
import { groupChat, mentionsNotify, muteEndText, useChatMute } from "../lib/chatMute";
import { authorName, groupReadAt, groupStatusText, groupUnreadAt, invitationRow, othersName } from "../lib/groups";
import { reactionNoteText } from "../lib/reactions";
import { problemText } from "../lib/problemText";
import { sameValue } from "../lib/sameValue";
import type { ChatListDensity } from "../lib/settings";
import type { ChatMessage } from "../lib/types";
import { servicesPlatform } from "../lib/platform";
import { canRetryFile, fileNeverSent } from "../lib/fileStatus";
import { useTransferValue } from "../hooks/useServicesPlatform";
import { paymentLine, storedPaymentLine } from "./paymentWords";
import { callEventText } from "../lib/callLines";
import { refusedRowText } from "../lib/refusedLine";
import { callLineCount } from "../lib/storage";
import type { Translate } from "../locales/translate";
import type { UsageEntry } from "../lib/usage";
import { UsagePill } from "./chat/UsageMeter";
import type { WorkingEntry } from "../lib/working";
import { WorkingDot, WorkingGap } from "./chat/WorkingMark";
import { unreadDot } from "./unreadDot";
import { REORDER_KEYS } from "../hooks/useRowReorder";
import { useEngineValue } from "../lib/engineState";

/*
 * The rows of the chat list, drawn the way messengers draw theirs: the name and the time on one line, the last
 * message (with its delivery mark) and the unread count on the next. `compact` (the default) keeps the contact's
 * key out of the row — it is in the row's tooltip and the chat's header; `comfortable` gives it its own line.
 * What the chat is set to (muted, pinned) is a quiet mark just before the time, in the time's own tone; on a pointer
 * device the row's actions (mute, pin, delete) take the marks' and the time's place while it is hovered.
 * A bot's usage meter keeps one place on every row, whatever else the row shows: right after the key when the key has
 * its line, else at the start of a trailing column of one width (USAGE_COLUMN). The mark that says the bot is working
 * goes just before the meter when the key has its line, in a place of one width that a row with a meter keeps when it
 * has no mark; else right after the name, where it is beside what it is about and moves nothing but the name's end.
 */

const AVATAR = { compact: 46, comfortable: 52 } as const;
/** How long a group invitation's row says why its answer did not go. */
export { REFUSAL_SHOWN_MS } from "./GroupInvitation";
const ROW = { compact: "min-h-[66px] py-2.5", comfortable: "min-h-[80px] py-3" } as const;
/**
 * Compact has no key line, so a bot's meter stays on the last line, where nothing but the row's end is fixed: it starts
 * a column as wide as the widest meter ("100%") with the widest unread count ("99+") after it, the count at the row's
 * end as on any row. The meter so starts at the same place with or without a count, whatever the count says.
 */
const USAGE_COLUMN = "flex min-w-[105px] items-center justify-between gap-1.5";

/**
 * Where my last message is, with the chat's marks: a clock, one tick, two ticks or the red circle. `acked`: a message
 * without a delivery state (a compatibility chat's text) that the contact's acknowledgement covers, as its bubble says.
 */
export function DeliveryMark({ delivery, acked, live }: { delivery?: ChatMessage["delivery"]; acked?: boolean; live?: DhtOnlyBy }) {
  const words = useDeliveryWords();
  const shape = deliveryShape(delivery, acked);
  const state = delivery ?? (acked ? "delivered" : "sent");
  return (
    <span role="img" data-testid="chat-row-delivery" data-delivery={state} aria-label={words.label(state, live)}
      className={`inline-flex shrink-0 align-middle -mt-0.5 ${shape === "sent" || shape === "delivered" ? "me-0.5" : "me-1"} ${shape === "failed" ? "text-danger" : shape === "delivered" ? "text-link" : "text-text-muted"}`}>
      <DeliveryIcon shape={shape} cutout="var(--color-sidebar-bg)" />
    </span>
  );
}

/** The unread count; grey in a muted chat, a quiet cue rather than a call for attention. The row's button says it (rowLabel). */
function UnreadBadge({ count, muted }: { count: number; muted: boolean }) {
  return (
    <span aria-hidden="true" data-testid="chat-row-unread" data-muted={muted || undefined} className={`min-w-5 h-5 inline-flex items-center justify-center rounded-full px-1.5 text-[11px] font-bold leading-none ${muted ? "bg-text-secondary text-sidebar-bg" : "bg-accent text-on-accent"}`}>
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * A quiet mark for what the chat is set to, sized like the delivery ticks. Marks sit together in `status`, before
 * the time: the per-chat mute bell goes first, then the pin. Hidden from a screen reader: the row's button says them
 * (rowLabel), so they are not read a second time outside it.
 */
function StatusMark({ testId, children }: { testId: string; children: ReactNode }) {
  return <span aria-hidden="true" data-testid={testId} className="inline-flex h-3 w-3 items-center justify-center">{children}</span>;
}

/** A muted chat's bell, first among the status marks. */
function MutedMark() {
  return <StatusMark testId="chat-row-muted"><BellIcon muted size={12} /></StatusMark>;
}

/**
 * What the row's button is called: the name shown first (so a voice command saying it still finds the row, WCAG
 * 2.5.3), then, in words, what the row's badges and marks show, which are hidden from a screen reader: "Alice, 3 unread
 * messages, notifications muted, pinned". Moving row by row, a screen reader so hears which chats have something new.
 */
function rowLabel(t: Translate, name: string, state: (string | false | undefined)[]): string {
  return [name, ...state.filter((part): part is string => !!part)].join(t("sidebar.row.separator"));
}

/** A button in the row's actions: a round target that lights up under the pointer, and in the accent while it is on. */
const rowAction = (hover = "hover:text-accent") =>
  `flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors cursor-pointer hover:bg-text-primary/10 ${hover} data-[pinned]:text-accent aria-expanded:bg-text-primary/10 aria-expanded:text-accent data-[muted]:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`;

/**
 * The row's actions, laid over its marks and time (RowText's `timeCover`). Pointer devices only: a touch screen of any
 * width (a phone, one on its side, a tablet) opens the chat on a tap, and mutes and pins from the chat's ⋮. Hidden there,
 * not only see-through: under 768 px alone, a tap on the row's time on a wider touch screen landed on an unseen Pin,
 * Mute or Delete and the chat did not open. Hover or keyboard focus on one of them shows them, a click's
 * leftover focus does not (else the layer would hide the new mark once the pointer leaves); an open menu keeps them up.
 * Keyboard focus elsewhere in the row (the identity marks, whose card it opens) leaves them down.
 */
function RowActions({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <div data-testid="chat-row-actions" className={`touch:hidden absolute top-1/2 end-0 flex min-w-full -translate-y-1/2 items-center justify-end gap-1 rounded-md ps-1 opacity-0 transition-opacity group-hover:opacity-100 has-[:focus-visible]:opacity-100 has-[[aria-expanded=true]]:opacity-100 ${active ? "bg-surface-hover" : "bg-surface-alt"}`}>
      {children}
    </div>
  );
}

/**
 * The row's bell: mutes the chat for a while, or, muted, says until when and turns it back on, through the chat's own
 * menu of durations. A muted chat's mark so turns into this button in place. Nothing from here reaches the row, which
 * would open the chat.
 */
function RowMute({ chat, mentions }: { chat: string; mentions?: boolean }) {
  const { t, language } = useI18n();
  const until = useChatMute(chat);
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const label = until === undefined ? t("mute.open") : until === "forever" ? t("mute.bell") : t("mute.bellUntil", { time: muteEndText(until, language) });
  const close = () => {
    // Chosen or dismissed from inside the menu (the keys): back to the bell, so the row's actions stay where the keys are.
    if (document.activeElement?.closest("[data-menu]")) button.current?.focus();
    setOpen(false);
  };
  return (
    <div ref={wrapper} className="flex" onClick={e => e.stopPropagation()}>
      <button ref={button} type="button" data-testid="chat-row-mute" data-muted={until === undefined ? undefined : until === "forever" ? "forever" : "until"}
        aria-haspopup="true" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(o => !o)} className={rowAction()}>
        <BellIcon muted={until !== undefined} />
      </button>
      <MuteMenu chat={chat} open={open} onClose={close} anchorRef={wrapper} portal mentions={mentions} />
    </div>
  );
}

/** The two (or, comfortable, three) lines beside the avatar, shared by chats and groups. */
function RowText({ name, nameClass, nameId, marks, status, time, timeClass = "text-text-muted", sub, preview, previewId, trailing, timeCover }: {
  name: ReactNode; nameClass: string;
  /** The name's id: what the buttons beside the row's open button (an invitation's Accept, Decline...) are described by. */
  nameId?: string;
  /** The preview line's id: what the row's button is described by. */
  previewId?: string;
  /** After the name: the contact's verified identities (identities/ContactMarks.tsx), which give way before the time does. */
  marks?: ReactNode;
  /** Before the time: what the chat is set to (StatusMark), muted, never at the time's expense. */
  status?: ReactNode;
  time?: string; timeClass?: string; sub?: ReactNode; preview: ReactNode; trailing?: ReactNode;
  /** Laid over the marks and the time while the row is hovered: the row's actions, which so never move anything. */
  timeCover?: ReactNode;
}) {
  return (
    <div className="flex-1 min-w-0">
      <div className="contact-row relative flex items-baseline gap-2">
        <span className="flex flex-1 min-w-0 items-center gap-1.5">
          {/* In its own direction, on the box that cuts it: a Latin name in Arabic is cut at its end, not its start. */}
          <span id={nameId} data-testid="chat-row-name" dir="auto" className={`min-w-0 truncate chat-text-row-name ${nameClass}`}>{name}</span>
          {marks}
        </span>
        {(status || time || timeCover) && <span className="relative flex shrink-0 items-baseline gap-2">
          {status && <span data-testid="chat-row-status" className="flex h-5 items-center gap-1.5 self-center text-text-muted">{status}</span>}
          {time && <span data-testid="chat-row-time" className={`text-xs leading-5 ${timeClass}`}>{time}</span>}
          {timeCover}
        </span>}
      </div>
      {sub}
      <div className="mt-0.5 flex items-center gap-2">
        {/* The last message in its own direction: an English one in the Arabic app, cut at its own end. */}
        <p id={previewId} dir="auto" data-testid="chat-row-preview" className="flex-1 min-w-0 truncate m-0 chat-text-row-preview">{preview}</p>
        {trailing && <div className="flex shrink-0 items-center gap-1.5">{trailing}</div>}
      </div>
    </div>
  );
}

/**
 * What opens the row from the keyboard: a button over the whole row, first in it, so Tab reaches every chat and group
 * and Enter or Space opens it (the click it makes is the row's own). The pointer goes through it to the row and to the
 * buttons laid over it, as before; its ring is the row's edge. A row that can be put in order says so with its keys
 * (Alt+↑/↓, hooks/useRowReorder.ts).
 */
function RowOpen({ label, active, describedBy, testId, reorders }: { label: string; active: boolean; describedBy: string; testId: string; reorders?: boolean }) {
  return <button type="button" data-testid={testId} aria-label={label} aria-describedby={describedBy} aria-current={active ? "page" : undefined} aria-keyshortcuts={reorders ? REORDER_KEYS : undefined}
    className="current-mark pointer-events-none absolute inset-0 rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent" />;
}

/** `chat-list-row`: drawn only near the list's view (index.css), every row still in the page. */
const rowClass = (active: boolean, density: ChatListDensity) =>
  `chat-list-row chat-list-row-${density} group relative flex items-center gap-3 ps-3 pe-3 cursor-pointer transition-colors ${ROW[density]} ${active ? "bg-surface-hover" : "hover:bg-surface-alt has-[:focus-visible]:bg-surface-alt has-[[aria-expanded=true]]:bg-surface-alt"}`;

export interface ChatRowProps {
  /** The chat's session id: what its mute is kept under. */
  chatId: string;
  /**
   * A paired chat (`paired-chat/1`), whose bubbles draw an app card as a card where Apps shows; a v0.4 chat's show its
   * text (`appCardsShown`), and so does its row.
   */
  paired?: boolean;
  density: ChatListDensity;
  active: boolean;
  /** What the contact goes by here (identities/contactFace.ts `shownContactName`), or the "Contact · xxxxxx" fallback when `named` is false. */
  label: string;
  /** The identity the contact is shown as: its photo on the avatar, its provider on the avatar's corner. */
  face?: ContactFace;
  named: boolean;
  /** The contact's key, shortened (both ends kept). */
  keyLabel: string;
  peerPubKey: string;
  lastMessage?: ChatMessage;
  /** Something newer than the last message, said in its place: the contact shared an identity. */
  note?: string;
  time: string;
  unread: number;
  pinned: boolean;
  syncing: boolean;
  creator: boolean;
  onOpen(): void;
  onTogglePin(): void;
  onDelete(e: React.MouseEvent): void;
  deleteLabel: string;
  /**
   * A pinned chat that can be dragged to another place among the pinned ones (hooks/useRowReorder.ts): what the row
   * listens to, whether it is the one in the hand, and the line on its edge when the dragged row would land there.
   */
  reorder?: { props: Record<string, unknown>; dragging: boolean; drop?: "before" | "after" };
  /**
   * A bot's usage card (WISP 405 § Usage): how much of its quota is left, a small meter in the same place on every row.
   * Comfortable: right after the key. Compact: at the start of the last line's trailing column (USAGE_COLUMN).
   */
  usage?: UsageEntry;
  /**
   * The contact's running tasks (WISP 405 § Showing a card): a dot in the accent while one was updated lately, a muted
   * ring once they have gone quiet. Comfortable: just before the meter's place, which a row with a meter keeps without
   * it. Compact: right after the name.
   */
  working?: WorkingEntry;
}

/** A join notice as the chat's line says it (MessageBubble): mine, or the contact by the name the list shows. */
function joinPreview(p: ChatRowProps, joiner: string | undefined, t: Translate): string {
  if (joiner && joiner !== p.peerPubKey) return t("chat.youJoined");
  return `${p.named ? othersName(p.label, t) : p.keyLabel} ${t("chat.joined")}`;
}

/**
 * A payment or a request as the list's line (paymentLine: what its bubble says, in the app's language, test sats as
 * test sats), or undefined while the wallet does not know it (the row then says the stored line as the bubble does,
 * `storedPaymentLine`). Only a change of that line draws the row again.
 */
function usePaymentLine(paymentId: string | undefined, t: Translate): string | undefined {
  const subscribe = useCallback((listener: () => void) => (paymentId && servicesPlatform?.subscribe(listener)) || (() => {}), [paymentId]);
  return useSyncExternalStore(subscribe, () => {
    const wallet = paymentId ? servicesPlatform?.wallet : undefined;
    const payment = wallet?.getPayment(paymentId!);
    return payment ? paymentLine(t, payment, wallet!.getState()) : undefined;
  });
}

/**
 * A 1:1 chat in the list.
 *
 * The list is drawn again on every engine state (a few a second while the links poll, with nothing new) and every time
 * it reads the chats again, each a new copy with the same content; with dozens of chats, drawing every row each time
 * kept the page busy. So a row is drawn again only when what it shows changes, by content (`sameValue`), as a chat's
 * bubbles are (MessageBubble). The callbacks it gets call the latest ones given.
 */
export function ChatRow(props: ChatRowProps) {
  const latest = useRef(props);
  latest.current = props;
  const stable = useMemo(() => ({
    onOpen: () => latest.current.onOpen(),
    onTogglePin: () => latest.current.onTogglePin(),
    onDelete: (e: React.MouseEvent) => latest.current.onDelete(e),
  }), []);
  return <SameChatRow {...props} {...stable} />;
}

const SameChatRow = memo(function SameChatRow(p: ChatRowProps) {
  const { t } = useI18n();
  const muted = useChatMute(p.chatId) !== undefined;
  const size = AVATAR[p.density];
  const pinLabel = p.pinned ? t("chat.menu.unpin") : t("chat.menu.pin");
  const typing = usePeerTypingActivity(p.peerPubKey);
  // The contact's presence and status (WISP 401 § Presence and status): one look-up in a map built once per state, and
  // this row alone is drawn again when theirs changes (lib/presence.ts).
  const presence = usePeerPresence(p.peerPubKey);
  const payment = usePaymentLine(p.lastMessage?.paymentId, t);
  // A payment of the contact's this app refused: the app's line, in the app's language (not the stored English).
  const refused = p.lastMessage && refusedRowText(p.lastMessage, t);
  // An app card reads as its bubble shows it (appCardsShown): its card's line where the bubble draws the card, else its
  // text. There, it names an app installed here as its bubble does (appCardLine): the list read, and the row drawn
  // again. Elsewhere (Apps off, a v0.4 chat) nothing is asked of the engine.
  const appCards = appCardsShown(p.paired ? p.chatId : undefined, useAppsAvailable());
  const installed = useInstalledApps(appCards && p.lastMessage?.card?.kind === "app");
  // A file of mine whose bytes did not go, or whose copy into this device failed, is "Not sent", as its bubble says:
  // only a transfer that failed is read, as there, so its progress draws no row again.
  const mine = p.lastMessage?.sender === "me" ? p.lastMessage : undefined;
  const failedTransfer = useTransferValue(mine?.file?.id, (transfer) => (transfer?.state === "failed" ? transfer : null));
  const fileFailed = !!mine?.file && (canRetryFile(mine.file, failedTransfer, servicesPlatform) || fileNeverSent(failedTransfer));
  // A file of mine waiting in a DHT-only chat waits for a live connection, as its bubble says.
  const live = waitsForLive(fileFailed ? undefined : mine, useDhtOnly(p.peerPubKey));
  // A text of mine with no delivery state: delivered once the contact's acknowledgement covers it, by the link its
  // bubble reads (platform/useChat.ts). Only that yes or no draws the row again.
  const acked = useEngineValue(state => {
    const m = p.lastMessage;
    return m?.sender === "me" && !m.delivery && (state?.links.find(l => l.peerPubKeyZ32 === p.peerPubKey)?.peerAck ?? 0) >= m.timestamp;
  });
  const needEscrowCardCheck = Boolean(
    p.lastMessage &&
      p.lastMessage.escrowProtocol === undefined &&
      p.lastMessage.card?.kind === "escrow" &&
      isPurePlsEscrowEnvelope(p.lastMessage),
  );
  const legacyEscrowIngested = useEngineValue((state) => {
    if (!needEscrowCardCheck || !state?.escrows?.length) return false;
    const cardId = p.lastMessage?.card?.id;
    const linkId = state.links.find((l) => l.peerPubKeyZ32 === p.peerPubKey)?.id;
    return Boolean(
      cardId && state.escrows.some((e) => (!linkId || e.linkId === linkId) && e.id === cardId),
    );
  });
  const escrowPreview = p.lastMessage
    ? plsEscrowPreviewLine(
        p.lastMessage,
        t("chat.preview.escrow"),
        legacyEscrowIngested && p.lastMessage.card?.id
          ? new Set([p.lastMessage.card.id])
          : undefined,
      )
    : undefined;
  const previewId = useId();
  useChosenProfile(p.peerPubKey);
  const meter = p.usage && <UsagePill entry={p.usage} testId="chat-row-usage" />;
  const working = p.working && <WorkingDot entry={p.working} testId="chat-row-working" />;
  const unread = p.unread > 0 && <UnreadBadge count={p.unread} muted={muted} />;
  return (
    <div data-testid="chat-row" data-chat={p.chatId} data-muted={muted || undefined} data-dragging={p.reorder?.dragging || undefined} onClick={p.onOpen} title={`${p.label} · ${p.keyLabel}`} {...p.reorder?.props}
      // A row that can be dragged: a held finger moves it, so it selects no text and asks for no callout. In the hand it is
      // over its neighbours and lets them show through: the line where it would land is always somewhere under it.
      className={`${rowClass(p.active, p.density)} ${p.reorder ? "select-none [-webkit-touch-callout:none]" : ""} ${p.reorder?.dragging ? "z-20 cursor-grabbing bg-surface-hover opacity-70 shadow-lg transition-none" : ""}`}>
      {p.reorder?.drop && <span aria-hidden="true" data-testid="chat-row-drop" data-edge={p.reorder.drop}
        className={`pointer-events-none absolute inset-x-0 z-30 h-0.5 rounded-full bg-accent ${p.reorder.drop === "before" ? "top-0" : "bottom-0"}`} />}
      <RowOpen testId="chat-row-open" active={p.active} describedBy={previewId} reorders={!!p.reorder?.props["data-reorder-id"]}
        label={rowLabel(t, p.named ? p.label : `${p.label} · ${p.keyLabel}`, [...presenceWords(t, presence), p.unread > 0 && t("sidebar.row.unread", { count: p.unread }), muted && t("sidebar.row.muted"), p.pinned && t("sidebar.row.pinned")])} />
      <div className={`relative shrink-0 rounded-full flex items-center justify-center ${p.active ? "bg-surface-alt" : "bg-surface-hover"}`} style={{ width: size, height: size }}>
        <PeerAvatar peerPubKey={p.peerPubKey} label={p.label} named={p.named} photo={p.face?.photo} testId="chat-row-avatar" />
        {p.face && <FaceCorner face={p.face} />}
        <PresenceDot entry={presence} testId="chat-row-presence" />
        {p.syncing && (
          <span className="absolute -top-1 -start-1 w-5 h-5 flex items-center justify-center z-10">
            <svg className="animate-ghost-boo w-5 h-5" viewBox="0 0 64 64" aria-hidden="true">
              <g transform="translate(12, 6)">
                <path d="M20 4C10.059 4 2 12.059 2 22v18c0 1.5 1.2 2 2 1.2l4-3.2 4 3.2c.8.6 1.6.6 2.4 0L18 38l3.6 3.2c.8.6 1.6.6 2.4 0L28 38l4 3.2c.8.8 2 .3 2-1.2V22C34 12.059 25.941 4 20 4z" fill="currentColor" className="text-text-muted"/>
                <circle cx="13" cy="20" r="3" fill="currentColor" className="text-sidebar-bg"/>
                <circle cx="27" cy="20" r="3" fill="currentColor" className="text-sidebar-bg"/>
              </g>
            </svg>
          </span>
        )}
        {p.creator && (
          // The dot of a contact online takes the bottom corner: the star goes up to the top one.
          <span data-testid="chat-row-creator" className={`absolute ${presence?.presence ? "-top-0.5" : "-bottom-0.5"} -end-0.5 w-4 h-4 flex items-center justify-center rounded-full bg-accent text-on-accent ring-2 ring-sidebar-bg z-10 group/star`}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" />
            </svg>
            <span className="absolute top-1/2 -translate-y-1/2 start-full ms-2 px-2 py-1 bg-surface-alt text-text-primary text-[10px] rounded whitespace-nowrap opacity-0 group-hover/star:opacity-100 transition-opacity pointer-events-none shadow-lg border border-border">
              {t("chat.createdHere")}
            </span>
          </span>
        )}
      </div>
      <RowText
        name={p.label}
        previewId={previewId}
        // Compact: the working mark right after the name, then the contact's status, before the identities. The status
        // gives way before the name does; the row's button says it (rowLabel).
        marks={<>{p.density === "compact" && working}<PeerStatusMark entry={presence} testId="chat-row-peer-status" hidden className="max-w-[50%] text-[13px] leading-5" /><ContactMarks peerKey={p.peerPubKey} /></>}
        nameClass={!p.named ? "text-text-muted italic" : p.unread > 0 ? "text-text-primary font-semibold" : "text-text-primary"}
        time={p.time}
        timeClass={p.unread > 0 && !muted ? "text-accent font-medium" : "text-text-muted"}
        sub={<>
          {/* The key, for whoever needs it: its own line when comfortable, else read out with the name. A bot's meter
              follows it, after the working mark's place (kept empty on a row with a meter and no running task): the
              short key is as wide on every row, so both start at the same place on each. The line keeps the key's
              height (the meter, 2px taller, is centred over it), and so the row keeps its own. */}
          {p.density === "comfortable"
            ? <span className="flex h-4 items-center gap-1.5 whitespace-nowrap">
                <span data-testid="chat-row-key" className="shrink-0 text-[11px] leading-4 text-text-muted font-mono">{p.keyLabel}</span>
                {working || (meter && <WorkingGap />)}
                {meter}
              </span>
            : <span className="sr-only"> · {p.keyLabel}</span>}
        </>}
        // The contact writing now takes the last message's place, in the accent, until it stops or the message comes.
        preview={typing
          ? <TypingText testId="chat-row-typing" activity={typing} />
          : p.note
          ? <span data-testid="chat-row-note" className="text-text-muted">{p.note}</span>
          : p.lastMessage
          ? <span className={p.unread > 0 ? "text-text-secondary font-medium" : "text-text-muted"}>
              {p.lastMessage.sender === "me" && <DeliveryMark delivery={fileFailed ? "failed" : p.lastMessage.delivery} acked={acked} live={live} />}
              {p.lastMessage.systemEvent?.type === "join" ? joinPreview(p, p.lastMessage.systemEvent.pubKey, t)
                : refused !== undefined ? refused
                : p.lastMessage.callEvent ? callEventText(t, p.lastMessage.callEvent.type, p.lastMessage.callEvent.hasVideo, callLineCount(p.lastMessage.callEvent)) ?? p.lastMessage.text
                : escrowPreview !== undefined ? escrowPreview
                : showsCard(p.lastMessage.card) && p.lastMessage.card.kind !== "escrow" ? cardLine(p.lastMessage.card)
                : payment ?? (p.lastMessage.paymentId ? storedPaymentLine(t, p.lastMessage.text, p.lastMessage.sender === "me")
                  : appCardLine(p.lastMessage.card, appCards, t, installed) ?? filePreview(p.lastMessage.file, t) ?? previewText(p.lastMessage.text, t))}
            </span>
          : <span className="italic text-text-muted">{t("chat.noMessages")}</span>}
        status={(muted || p.pinned) && <>
          {muted && <MutedMark />}
          {p.pinned && <StatusMark testId="chat-row-pinned"><PinIcon active size={12} /></StatusMark>}
        </>}
        trailing={meter && p.density === "compact" ? <span className={USAGE_COLUMN}>{meter}{unread}</span> : unread}
        timeCover={
          // The layer covers the marks too, so a pinned chat's mark turns into its Unpin button in place. A row in
          // the hand is under the pointer all the way: it keeps its marks and time, not buttons that cannot be used.
          !p.reorder?.dragging && <RowActions active={p.active}>
            <RowMute chat={p.chatId} />
            {/* Named for what it does next (Pin, Unpin), so it is no toggle: "Unpin chat, pressed" read as unpinned. */}
            <button type="button" title={pinLabel} aria-label={pinLabel} data-pinned={p.pinned || undefined} data-testid="chat-row-pin"
              onClick={e => { e.stopPropagation(); p.onTogglePin(); }} className={rowAction()}>
              <PinIcon active={p.pinned} />
            </button>
            <button type="button" onClick={p.onDelete} title={p.deleteLabel} className={rowAction("hover:text-danger")}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h18" />
                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
              </svg>
            </button>
          </RowActions>
        }
      />
    </div>
  );
}, sameValue);

/**
 * A group as the chat list reads it (Sidebar): without who is typing, each member's presence and edge, and how a
 * community is connected. They change all the time, and nothing in the list shows them. Nor its whole roster: its
 * count, and the members its reaction line may name (`authorRoster`): a community's hundreds were copied and compared
 * on every engine state.
 */
export type ListedGroup = Omit<GroupView, "members" | "typing" | "community"> & {
  memberCount: number;
  /** `authorRoster` of the latest reaction's author: what `authorName` reads to name them. */
  reactors: Pick<GroupMemberView, "key" | "me" | "nick">[];
};

/** How long each stand-in row's two lines are, in % of the row: unlike lengths read as rows to come, not as a table. */
const LOADING_LINES = [[46, 78], [34, 62], [52, 70], [40, 56], [30, 66]] as const;
/** A stand-in shape: forced colors drop its fill, so there it is drawn in the system's grey. */
const LOADING_SHAPE = "bg-surface-hover animate-pulse forced-colors:forced-color-adjust-none forced-colors:bg-[color:GrayText]";

/**
 * The list's rows before they are read (the engine starting, the chats' histories coming): rows' shapes where the
 * rows will be, never an empty list that reads as "no chats". Only after a short wait (`.chat-list-loading`): a list
 * read at once shows nothing of it.
 */
export function LoadingRows({ density }: { density: ChatListDensity }) {
  const { t } = useI18n();
  const size = AVATAR[density];
  return (
    <div role="status" data-testid="chat-list-loading" className="chat-list-loading">
      <span className="sr-only">{t("sidebar.loadingChats")}</span>
      {LOADING_LINES.map(([name, line], i) => (
        <div key={i} aria-hidden="true" className={`flex items-center gap-3 px-3 ${ROW[density]}`}>
          <div className={`shrink-0 rounded-full ${LOADING_SHAPE}`} style={{ width: size, height: size }} />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className={`h-3.5 rounded ${LOADING_SHAPE}`} style={{ width: `${name}%` }} />
            <div className={`h-3 rounded ${LOADING_SHAPE}`} style={{ width: `${line}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * A group (private or community), or an invitation to one, in the chat list. Drawn again only when what it shows
 * changes, as a chat's row (`ChatRow`): its time and when it was read are taken here, at each draw of the list.
 */
export function GroupRow({ group, active, density, onOpen, drag }: {
  group: ListedGroup; active: boolean; density: ChatListDensity; onOpen(): void;
  /** The row can be dragged onto a folder (hooks/useRowReorder.ts). */
  drag?: { props: Record<string, unknown>; dragging: boolean; drop?: "before" | "after" };
}) {
  const { t, language } = useI18n();
  const latest = useRef(onOpen);
  latest.current = onOpen;
  const open = useCallback(() => latest.current(), []);
  const time = group.lastMessageAt > 0 ? formatListTime(group.lastMessageAt, undefined, language, t) : undefined;
  const row = <SameGroupRow group={group} active={active} density={density} onOpen={open} time={time} readAt={groupReadAt(group.id)} reorders={!!drag?.props["data-reorder-id"]} />;
  if (!drag) return row;
  // The drag is on a box around the row, so the row itself is drawn again only when the group changes.
  return (
    <div {...drag.props} data-testid="group-row-drag" data-dragging={drag.dragging || undefined}
      className={`relative select-none [-webkit-touch-callout:none] ${drag.dragging ? "z-20 cursor-grabbing bg-surface-hover opacity-70 shadow-lg" : ""}`}>
      {drag.drop && <span aria-hidden="true" data-testid="chat-row-drop" data-edge={drag.drop}
        className={`pointer-events-none absolute inset-x-0 z-30 h-0.5 rounded-full bg-accent ${drag.drop === "before" ? "top-0" : "bottom-0"}`} />}
      {row}
    </div>
  );
}

const SameGroupRow = memo(function SameGroupRow({ group, active, density, onOpen, time, readAt, reorders }: {
  group: ListedGroup; active: boolean; density: ChatListDensity; onOpen(): void; time?: string; readAt: number; reorders: boolean;
}) {
  const { t } = useI18n();
  const muted = useChatMute(groupChat(group.id)) !== undefined;
  const invitation = group.invitation;
  const unread = !active && !invitation && groupUnreadAt(group) > readAt;
  // An unread message that names me: "@" beside the dot, in the accent unless the mute keeps mentions quiet too.
  const mention = unread && (group.lastMentionAt ?? 0) > readAt;
  const mentionQuiet = muted && !mentionsNotify(groupChat(group.id));
  const { busy, refused, answer } = useInvitationAnswer(group);
  const members = (count: number) => count === 1 ? t("group.chat.memberOne") : t("group.chat.memberCount", { count });
  // Another group came under its id: said first, as the person has to pick on its page (`GroupOthers`).
  const status = group.others?.length ? t("sidebar.group.others") : invitation ? invitationStatus(group, t)
    : group.status !== "active" ? (group.statusReason ? problemText(group.statusReason, t).title : group.status && groupStatusText(group.status, t)) : members(group.memberCount);
  // The latest reaction, while nothing was said after it (WISP 400 § Reactions). Its message's row is the group page's,
  // not the list's: the note says what it is (`kind`), and a group draws an app card as its text (`appCardsShown`).
  const reacted = !invitation && group.status === "active" && group.lastReaction && group.lastReaction.at > group.lastMessageAt ? group.lastReaction : undefined;
  const note = reacted && reactionNoteText(reacted, authorName({ ...group, members: group.reactors }, reacted.by, t), t);
  const previewId = useId(), nameId = useId();
  const size = AVATAR[density];
  return (
    <div data-testid="group-row" data-group={group.id} data-muted={muted || undefined} onClick={onOpen} title={group.name || t("group.chat.unnamed")} className={rowClass(active, density)}>
      <RowOpen testId="group-row-open" active={active} describedBy={previewId} reorders={reorders}
        label={rowLabel(t, group.name || t("group.chat.unnamed"), [unread && t("sidebar.row.unreadSome"), mention && t("sidebar.row.mention"), muted && t("sidebar.row.muted")])} />
      <div className="relative shrink-0">
        <GroupAvatar picture={group.picture} size={size} glyph={Math.round(size * 0.46)} testId="group-row-avatar" className={active ? "bg-surface-alt" : "bg-surface-hover"} />
      </div>
      <div className="flex-1 min-w-0">
        <RowText
          name={group.name || t("group.chat.unnamed")}
          previewId={previewId}
          nameId={nameId}
          nameClass={unread ? "text-text-primary font-semibold" : "text-text-primary"}
          time={time}
          timeClass={unread && !muted ? "text-accent font-medium" : "text-text-muted"}
          status={muted && <MutedMark />}
          timeCover={!invitationRow(group) && <RowActions active={active}><RowMute chat={groupChat(group.id)} mentions /></RowActions>}
          preview={note ? <span data-testid="group-row-note" className="text-text-muted">{note}</span> : <span className="text-text-muted">{status}</span>}
          trailing={unread && <span className="flex items-center gap-1.5">
            {/* Hidden from a screen reader, as the dot: the row's button says both (rowLabel). */}
            {mention && <span aria-hidden="true" data-testid="group-row-mention" data-muted={mentionQuiet || undefined} title={t("mentions.unread")}
              className={`flex h-5 w-5 items-center justify-center rounded-full text-[12px] font-bold leading-none ${mentionQuiet ? "bg-text-secondary text-sidebar-bg" : "bg-accent text-on-accent"}`}>@</span>}
            <span aria-hidden="true" data-testid="group-row-unread" data-muted={muted || undefined} className={`w-2.5 h-2.5 ${unreadDot(muted)}`} />
          </span>}
        />
        {/* Taken back: nothing to answer, only to clear away (it says nothing to whoever took it back). */}
        {/* On a touch screen, a thumb's height and apart: a Decline that went is said to the inviter. Outside the open button,
            each is described by the group's name, or two invitations' buttons all sounded alike ("Accept", "Accept"). */}
        {invitation?.takenBack && <div className="mt-1.5 flex gap-2 touch:gap-3"><TakenBackDelete busy={busy} answer={answer} describedBy={nameId} /></div>}
        {invitation && answerable(invitation) && <div className="mt-1.5 flex gap-2 touch:gap-3"><InvitationButtons busy={busy} answer={answer} describedBy={nameId} blocked={!!invitation.blocked} /></div>}
        {invitation?.viaLink && invitation.unanswered && <div className="mt-1.5 flex gap-2 touch:gap-3"><LinkTryAgain busy={busy} answer={answer} describedBy={nameId} /></div>}
        {invitation && refused && <InvitationRefusal refused={refused} className="mt-1" />}
      </div>
    </div>
  );
}, sameValue);
