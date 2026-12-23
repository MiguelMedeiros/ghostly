import type { GroupMessageFrame, IdentityLedger, ProofLedger } from "@ghostly/core";
import { foldText } from "../shared/fold";
import { isHiddenPlsEscrowProtocolMessage } from "../shared/plsEscrowFilter";
import { isSealedField } from "../shared/profileKey";
import { isSystemLine } from "../shared/systemLines";
import type {
  CommunitySeq,
  GroupLight,
  GroupLive,
  MessagePage,
  Settings,
  StoredGroup,
  StoredLeftCommunity,
  StoredLink,
  StoredMessage,
  StoredService,
} from "../shared/types";

/**
 * A boundary in a chat's or group's message timeline: a timestamp alone (exclusive on that side), or a specific row
 * at `(timestamp, id)` (ties broken by `id` in UTF-16 code unit order, matching `getMessages`).
 */
export interface MessageCursor {
  timestamp: number;
  id?: string;
}

/**
 * Window options for `StoragePort.getMessagePage`:
 * - Without `after`: the newest `limit` messages strictly before `before` (or at the tip when `before` is omitted),
 *   returned oldest first, with `more` true when older messages exist.
 * - With `after`: the oldest `limit` messages strictly after `after` (and strictly before `before` when given),
 *   returned oldest first, with `more` true when newer messages remain inside that window.
 */
export interface MessagePageQuery {
  limit: number;
  before?: MessageCursor;
  after?: MessageCursor;
}

/** Window options for `StoragePort.getMessagePageAfter`: `after` is required. */
export interface MessagePageAfterQuery {
  limit: number;
  before?: MessageCursor;
  after: MessageCursor;
}

/** Optional filter on `StoragePort.findByPaymentId`. */
export interface FindByPaymentOptions {
  sender?: StoredMessage["sender"];
}

/** Opaque position in a descending `(timestamp, id)` search stream within `linkId`. */
export interface MessageSearchCursor {
  linkId: string;
  timestamp: number;
  id: string;
}

/** Options for bounded/cursor text search (`StoragePort.searchMessages`). */
export interface SearchMessagesOptions {
  /** Restrict to one chat or group (`group:<id>`). Omit to search across `linkIds` or every stored scope. */
  linkId?: string;
  /** Restrict to these chats/groups in order (for example `chatsFound`). Ignored when `linkId` is given. */
  linkIds?: readonly string[];
  /** Maximum matching messages to return in this page (at least 1). */
  limit: number;
  /** Resume strictly before this cursor in descending `(timestamp, id)` order within its scope. */
  cursor?: MessageSearchCursor;
  /** Optional cap on stored rows inspected in one call on backends without full-text indexes. */
  maxScan?: number;
}

/** One page of `StoragePort.searchMessages`, newest first within each scope. */
export interface MessageSearchPage {
  messages: StoredMessage[];
  /** Present when the call stopped at `limit` or `maxScan` with older rows remaining; pass back as `cursor`. */
  nextCursor?: MessageSearchCursor;
}

/** Options for bounded boot/unmark summary reads (`StoragePort.getMessageSummary`). */
export interface MessageSummaryOptions {
  /** Whether to scan for `lastMentionMessage` (defaults to true for `group:` scopes, false for 1:1 chats). */
  needMention?: boolean;
  /** Row id to ignore (for example when recomputing marks after removing a message). */
  skipId?: string;
  /** Maximum rows to walk backwards from the tip before stopping (default 256). */
  scanLimit?: number;
}

/**
 * Summary metadata of a chat or group (`group:<id>`) read from the newest rows back without loading its full history.
 */
export interface ChatMessageSummary {
  linkId: string;
  /** Newest stored row in `byLinkTime` order (any row, membership/payment lines included), when present. */
  newestRow?: StoredMessage;
  /** Newest ordinary chat or group message (`!event && !groupPay`), for list ordering (`lastMessageAt`). */
  lastMessage?: StoredMessage;
  /** Newest ordinary message from another person (`sender !== "me"`), for unread state (`lastPeerMessageAt`). */
  lastPeerMessage?: StoredMessage;
  /** Newest message mentioning me as it came (`mentioned && !mentionedByEdit`), for group `@` state. */
  lastMentionMessage?: StoredMessage;
  /** True when `scanLimit` was reached with older rows still present before every requested mark was found. */
  truncated: boolean;
}

const MARKS = /[*_~|`[\]]/g;
const LINK = /\]\([^)\s]*\)/g;
const loose = (folded: string): string => folded.replace(MARKS, "");

/** Normalizes a search query the same way `ChatTextSearch` and the UI chat search fold and strip inline formatting. */
export function normalizeSearchQuery(query: string): string {
  return loose(foldText(query.trim()));
}

/**
 * Whether `message` matches a normalized query (`normalizeSearchQuery`). Skips payments, group membership/payment
 * lines, system lines (join notices, refused payment lines), escrow protocol lines the chat hides
 * (`isHiddenPlsEscrowProtocolMessage`), and any non-string/sealed content field. The escrow check parses the row's
 * fences, so it runs only on a row whose words match: a search reads every row of a chat it does not find.
 */
export function messageMatchesSearch(message: StoredMessage, normalizedQuery: string): boolean {
  if (!normalizedQuery || message.paymentId || message.event || message.groupPay || isSystemLine(message)) return false;
  return wordsMatch(message, normalizedQuery) && !isHiddenPlsEscrowProtocolMessage(message);
}

function wordsMatch(message: StoredMessage, normalizedQuery: string): boolean {
  if (message.file) {
    const name: unknown = message.file.name;
    return typeof name === "string" && loose(foldText(name)).includes(normalizedQuery);
  }
  const text: unknown = message.text;
  if (!text || typeof text !== "string" || isSealedField(text)) return false;
  const folded = foldText(text);
  const shown = loose(folded.replace(LINK, "]"));
  if (shown.includes(normalizedQuery)) return true;
  const withLinks = loose(folded);
  return shown !== withLinks && withLinks.includes(normalizedQuery);
}

/**
 * Backend-agnostic persistence contract for the Ghostly engine. Implemented over IndexedDB in browsers
 * (`idbStoragePort` in `./db`) and over native SQLite + FTS5 in CLI and Desktop runtimes.
 */
export interface StoragePort {
  // -- Links (1:1 chats and group edges) -----------------------------------------------------------------------------
  getLinks(): Promise<StoredLink[]>;
  putLink(link: StoredLink): Promise<void>;
  patchLink(linkId: string, patch: Partial<StoredLink>, relaxed?: boolean): Promise<void>;
  updatePeerProofs(linkId: string, change: (ledger: ProofLedger) => ProofLedger): Promise<ProofLedger>;
  updateIdentities(linkId: string, change: (ledger: IdentityLedger) => IdentityLedger): Promise<IdentityLedger>;
  pinPeer(linkId: string, key: string, signedSignals?: boolean): Promise<void>;
  verifyPeer(linkId: string, key: string): Promise<void>;
  deleteLink(linkId: string): Promise<void>;

  // -- Messages & indexed queries ------------------------------------------------------------------------------------
  getMessages(linkId: string): Promise<StoredMessage[]>;
  keepNewest(limit: number): void;
  takeNewest(): Map<string, MessagePage>;
  hasMessage(linkId: string, id: string): Promise<boolean>;
  getMessage(linkId: string, id: string): Promise<StoredMessage | undefined>;
  getMessagesById(linkId: string, ids: readonly string[]): Promise<(StoredMessage | undefined)[]>;
  getMessagePage(linkId: string, options: MessagePageQuery): Promise<MessagePage>;
  getMessagePageAfter(linkId: string, options: MessagePageAfterQuery): Promise<MessagePage>;
  getCardMessages(): Promise<StoredMessage[]>;
  getFileMessages(linkId: string): Promise<StoredMessage[]>;
  getFramedMessages(linkId: string): Promise<StoredMessage[]>;

  /** Point lookup of the message carrying `fileId` in `linkId`, via `byLinkFile` (no full-chat scan). */
  findByFileId(linkId: string, fileId: string): Promise<StoredMessage | undefined>;
  /** Point lookup of the message carrying `paymentId` in `linkId`, via `byLinkPayment` (no full-chat scan). */
  findByPaymentId(linkId: string, paymentId: string, options?: FindByPaymentOptions): Promise<StoredMessage | undefined>;
  /** Indexed lookup of all messages in `linkId` with `wireId`, ordered by `(timestamp, id)`, via `byLinkWire`. */
  findByWireId(linkId: string, wireId: string): Promise<StoredMessage[]>;
  /** Indexed lookup of all replies in `linkId` whose `replyTo.messageId` equals `targetMessageId`, via `byLinkReplyTo`. */
  findByReplyTo(linkId: string, targetMessageId: string): Promise<StoredMessage[]>;
  /** Bounded, cursor-paginated text search across one scope (`linkId`), given `linkIds`, or all stored scopes. */
  searchMessages(query: string, options: SearchMessagesOptions): Promise<MessageSearchPage>;
  /** Bounded newest-back summary read (`newestRow`, `lastMessage`, `lastPeerMessage`, `lastMentionMessage`) for boot. */
  getMessageSummary(linkId: string, options?: MessageSummaryOptions): Promise<ChatMessageSummary>;
  /**
   * Optional: the rows of `linkId` that `carriesEscrowBlock` (`shared/plsEscrowFilter`) accepts, oldest first, read from
   * an index the store derives from its rows (and rebuilds from them), whatever wrote them. A store without it is read
   * whole by the escrow engine.
   */
  getEscrowBlockMessages?(linkId: string): Promise<StoredMessage[]>;

  addMessage(message: StoredMessage): Promise<boolean>;
  putMessage(message: StoredMessage): Promise<void>;
  updateDelivery(
    linkId: string,
    id: string,
    delivery: NonNullable<StoredMessage["delivery"]>,
    deliveryError?: string,
    extra?: Partial<Pick<StoredMessage, "via" | "resendUntil">>,
  ): Promise<void>;
  patchMessage(
    linkId: string,
    id: string,
    change: (message: StoredMessage) => Partial<StoredMessage> | null,
    relaxed?: boolean,
  ): Promise<StoredMessage | undefined>;
  patchMessages(
    linkId: string,
    ids: readonly string[],
    change: (message: StoredMessage) => Partial<StoredMessage> | null,
  ): Promise<StoredMessage[]>;
  deleteMessage(linkId: string, messageId: string): Promise<void>;

  // -- Groups --------------------------------------------------------------------------------------------------------
  getGroups(): Promise<StoredGroup[]>;
  putGroup(group: StoredGroup, live?: GroupLive | null): Promise<void>;
  getGroupLive(): Promise<Map<string, GroupLive>>;
  putGroupLive(groupId: string, live: GroupLive): Promise<void>;
  getGroupLight(): Promise<Map<string, GroupLight>>;
  putGroupLight(groupId: string, light: GroupLight): Promise<void>;
  /** A private group's frames of my log, each in a row of its own (`GroupLive.frames`); `deleteGroup` deletes them. */
  getGroupFrames(): Promise<Map<string, GroupMessageFrame[]>>;
  putGroupFrames(groupId: string, put: readonly GroupMessageFrame[], drop: readonly string[]): Promise<void>;
  /** A community's counter, written alone for a fleeting frame (`CommunitySeq`); `deleteGroup` deletes it. */
  getCommunitySeqs(): Promise<Map<string, CommunitySeq>>;
  putCommunitySeq(groupId: string, seq: CommunitySeq): Promise<void>;
  /** The communities I left whose chain my app still follows (`StoredLeftCommunity`): a restart resumes the follow. */
  getGroupsLeft(): Promise<StoredLeftCommunity[]>;
  putGroupLeft(left: StoredLeftCommunity): Promise<void>;
  deleteGroupLeft(groupId: string): Promise<void>;
  deleteGroup(groupId: string): Promise<void>;

  // -- Services ------------------------------------------------------------------------------------------------------
  getServices(): Promise<StoredService[]>;
  putService(service: StoredService): Promise<void>;
  deleteService(serviceId: string): Promise<void>;

  // -- Settings ------------------------------------------------------------------------------------------------------
  getSettings(): Promise<Partial<Settings>>;
  putSettings(settings: Settings): Promise<void>;
}
