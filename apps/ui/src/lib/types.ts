import type { CallEventType, ImageMeta, VideoMeta, VoiceMeta } from "@ghostly/core";

export type { CallEventType, CallState } from "@ghostly/core";

export interface MessageMeta {
  dhtKey: string;
  encryptedPayloadLength: number;
  dnsRecords: string[];
  packetTimestamp?: number;
}

export type SystemEventType =
  | "join"
  | "call";

/** A file sent over the peer-to-peer link. The bytes are kept by the platform under `id`. */
export interface ChatFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  /** A voice message: its length and the shape of its sound, measured when it was recorded. */
  voice?: VoiceMeta;
  /** A video: its length, size and a small first frame, when the sender sent them. */
  video?: VideoMeta;
  /** A picture: its size as it is shown, when the sender sent it, so its box is there before it loads. */
  image?: ImageMeta;
}

export interface ChatMessage {
  /** `held`: waiting in this device's storage for the contact to come back (WISP 404). */
  /** `waiting`: not sent yet, goes by itself when the chat can carry it ("Sends when live"). */
  delivery?: "sending" | "sent" | "queued" | "waiting" | "held" | "delivered" | "failed";
  deliveryError?: string;
  id: string;
  text: string;
  sender: "me" | "peer" | "system";
  /** The row's place in the chat: when I sent it, or when it came here (the engine's `StoredMessage.timestamp`). */
  timestamp: number;
  /** Received: when its sender says it was sent. The bubble shows it, never later than `timestamp` (`shownTime`). */
  sentAt?: number;
  nick?: string;
  meta?: MessageMeta;
  file?: ChatFile;
  /** A payment or payment request; its live state is kept by the platform under this id. */
  paymentId?: string;
  /** A group message's mentions, with the names they show now (apps/ui/src/lib/parse/mentions.ts). */
  mentions?: import("./parse/mentions").MentionView[];
  /** A link preview made by the sender's app and carried with the text (WISP 401 § Link previews). */
  preview?: import("@ghostly/core").LinkPreview;
  /** The id both sides of the chat know this message by, which a reply to it names (the engine's `replyRef`). */
  ref?: string;
  /** The message this one answers (WISP 400 § Replies). */
  replyTo?: import("@ghostly/browser/shared/types").MessageReply;
  /** Reactions to it, one per person (WISP 400 § Reactions): `me`, `peer`, or a member's key. */
  reactions?: Record<string, import("@ghostly/browser/shared/types").MessageReaction>;
  /** An edited text (WISP 400 § Edits): `text` is the latest version; the earlier ones are in the history. */
  edit?: import("@ghostly/browser/shared/types").MessageEdit;
  /** A forwarded message (WISP 400 § Forwards): how many times it has been forwarded. */
  forwarded?: number;
  /** A contact request's text whose requester's app has not confirmed sending it (WISP 8xx § Accept). */
  unconfirmed?: true;
  /** A bot's task or routine (WISP 405 · Status Cards), shown instead of `text`, its fallback. */
  card?: import("@ghostly/core").StatusCard;
  /** Set `true` when `EscrowOps` emitted or accepted this pure WISP 208 (`pls-escrow/1`) protocol message (`false` when rejected). */
  escrowProtocol?: boolean;
  /** A line this app wrote in the chat itself (a payment of the contact's it refused): said from these values. */
  notice?: import("@ghostly/browser/shared/types").ChatNotice;
  systemEvent?: {
    type: SystemEventType;
    pubKey?: string;
  };
  callEvent?: {
    type: CallEventType;
    hasVideo?: boolean;
    duration?: number;
    /**
     * How many calls the line stands for: a burst of missed calls from the contact is one line ("12 missed calls").
     * Absent on every line written before it, and on a line of one call: read through `callLineCount`, which takes
     * anything but a whole number from 2 up as one.
     */
    count?: number;
  };
}

export interface ChatSession {
  profile?: "paired-chat/1";
  deliveryMode?: "stream" | "dht";
  id: string;
  mySeedB64: string;
  peerPubKeyB64: string;
  encKeyB64: string;
  /** The inviter's own participation seed, whose public key its `ghostly1` code carries. Never shared. */
  participationSeedB64?: string;
  /** The joiner's copy of that public key, from the code: the only key that may answer first. */
  peerParticipationKeyB64?: string;
  /**
   * Made by an invite link opened in the app (the address, a `web+ghostly:` link), not by Join's paste or scan: only a
   * few such chats may wait for an answer at a time (`LINK_CHATS_WAITING` in storage.ts).
   */
  viaLink?: true;
  messages: ChatMessage[];
  /**
   * How many older messages a partial page leaves out before the engine's whole history arrives (`platform/sync.ts`). A
   * session whose whole history is in memory has none.
   */
  older?: number;
  createdAt: number;
  lastSyncAt?: number;
  /**
   * When the contact last shared an identity (milliseconds), mirrored from the engine: newer than the last message,
   * the chat list says so in its place and the chat moves up. Not a message, so not unread.
   */
  identitySharedAt?: number;
  /**
   * The chat's latest reaction (WISP 400 § Reactions), from the engine: the chat list says it in the preview's place
   * while it is newer than the last message, and the chat moves up. Not a message, so not unread.
   */
  lastReaction?: import("@ghostly/browser/shared/types").ReactionNote;
  /** The contact's name: what they last said they go by, or else read out of their messages. */
  nick?: string;
  /**
   * `profile`: `nick` is what the contact itself last said it goes by (WISP 401 § name and picture, or a
   * legacy chat's record), which a name read out of an older message no longer replaces.
   */
  nickSource?: "profile";
  /** The name given to this chat here; it wins over the contact's own. */
  label?: string;
  /** A compatibility chat (WISP 402) that invited its contact to a new chat: that chat's session id. */
  continuedIn?: string;
  /**
   * Messages deleted here, by id. The peer keeps republishing what it sent for
   * a few minutes and the peer engine mirrors its own store into this session,
   * so without this the message would simply come back.
   */
  deletedIds?: string[];
}

export interface ChatParams {
  profile?: "paired-chat/1";
  deliveryMode?: "stream" | "dht";
  /** The stored session these keys belong to. */
  sessionId: string;
  seedB64: string;
  peerPubKeyB64: string;
  encKeyB64: string;
  nick?: string;
}

export type ConnectionStatus = "connecting" | "online" | "offline" | "error";


export interface ChatTechInfo {
  sessionId: string;
  myPubKey: string;
  peerPubKey: string;
  encKeyPreview: string;
  currentPollInterval: number;
  republishInterval: number;
  messageTtl: number;
  /** The transport's own name for how it reaches the network; the screen words it itself while `peerToPeer`. */
  protocol: string;
  /** The chat's data link is open: messages go peer to peer, the network only finds the contact. */
  peerToPeer: boolean;
  encryption: string;
  relays: string[];
  createdAt: number;
  peerAck: number;
}
