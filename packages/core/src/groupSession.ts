import { fromBase64Url, isZ32Key, randomBytes, toBase64Url, utf8Encode } from "./bytes";
import { identityFromSeedB64, publicKeyFromZ32, sign, verify } from "./identity";
import { MAX_NICK_LENGTH, sanitizeNick } from "./text";
import { EngineError, engineError } from "./engineErrors";
import {
  GROUP_PROFILE, confirmationMatches, confirmationTag, decryptText, encryptText, epochKeys, newEpochSecret, openSecret, sealSecret, sha256Hex,
  type SealedSecret,
} from "./groupCrypto";
import {
  GROUP_ADMIN_OFF_ERROR, GROUP_ID, OWN_FRAME_LIMIT, MEMBER_KEY, MAX_GROUP_CHAIN, SAID_AGAIN, commitHash, rememberAlone, commitUntaggedHash, expectedRoster, rosterAdmin, rosterHas, signCommit, verifyChain, verifyCommit, verifyCommitSignature,
  type CommitKind, type GroupCommit, type GroupRole, type Roster,
} from "./groupCommits";
import {
  encodeGroupMetaBody, groupDisplayName, groupMetaBody, groupName, groupMetaChange, groupMetaNewer, groupMetaPicture, groupMetaToHand, keepPastGroupMeta, nextGroupMetaRevision, parseGroupMetaBody, groupMetaTag, openGroupMeta, parseGroupMetaFrame, parseGroupMetaTag, signGroupMeta, verifyGroupMetaSignature, wrapGroupMeta,
  type GroupMeta, type GroupMetaBody, type GroupMetaChange, type GroupMetaFrame, type GroupMetaStatement,
} from "./groupMeta";
import { MENTION_LIMITS, validMentions, wireMentions, type GroupMention } from "./groupMentions";
import { groupReplyAuthor, readReply, REPLY_LIMITS, wireReply, type WireReply } from "./replies";
import { readForwarded } from "./forwards";
import { STATUS_CARD_LIMITS, cardEditNumber, readStatusCard, type StatusCard } from "./statusCards";
import { GROUP_EDIT_FRAME, meshMessageRef, validEditText, type GroupIncomingEdit } from "./groupEdits";
import { validEditNumber, validRemovalNumber } from "./pairedEdits";
import { MESH_HUBS, meshRendezvous, NO_HUB_POLICY, type MeshHubPolicy } from "./groupHubs";
import { readReaction, type WireReaction } from "./reactions";
import { GROUP_PIN_FRAME, readPin, type WirePin } from "./pins";
import { RateWindow } from "./pairedEdits";
import { CATCH_UP_PAUSE_MS, CATCH_UP_SLICE, CatchUpAnswers, type CatchUpHandled } from "./catchUp";
import { GROUP_FILE_LIMITS, readGroupFileMeta, type GroupFileMeta } from "./groupFiles";

/**
 * One member's view of a `group-mesh/1` group: the membership chain, the epoch
 * secrets it was given, its own bounded log of sent messages and what it has
 * seen from each sender. It is transport-agnostic: frames go out through
 * `send(to, frame)` and come in through `handle(from, frame)`, where `to` and
 * `from` are member keys the caller has authenticated (the pairwise edge of
 * the group is pinned to them). Admission frames travel on the inviter's
 * contact link and are handled by `admit`, `join` and `welcome`.
 */
export const GROUP_LIMITS = {
  /** Application text, UTF-8 bytes. */
  textBytes: 16 * 1024,
  /** Own messages kept for catch-up: count and total ciphertext bytes. */
  outlog: 32,
  outlogBytes: 128 * 1024,
  /**
   * Own messages past that log that members may not have taken (`GroupState.owed`): count and total ciphertext bytes.
   * With the log, the 256 a member takes in one answer.
   */
  owed: 224,
  owedBytes: 512 * 1024,
  /** Frames waiting for an epoch (or its secret) that has not arrived yet. */
  waiting: 64,
  waitingBytes: 1024 * 1024,
  /**
   * Of those, and of the edits waiting, the ones signed by a key no recent commit names (a newcomer whose admission has
   * not come yet, or a key anyone can make up): the newest only, they go first, and they never say I am behind.
   */
  waitingStrangers: 8,
  /** How long a frame or edit waits: then it is dropped, and a later catch-up brings it again if it was real. */
  waitingMs: 120_000,
  /** Epoch secrets kept: past this, older epochs cannot be read or handed on. */
  secrets: 32,
  /** Secrets in one `group-secrets` frame: apps from before revision 0.9 drop a frame with more. */
  secretsPerFrame: 16,
  /**
   * Other members' messages kept to hand on to a member who missed them (any member catches up the others): count
   * and total bytes as `frameBytes` counts them. The oldest go first. The bytes hold 256 texts of `textBytes` (about
   * 22 KB each as a frame), so only messages carrying boxes beside a long text give way before their count.
   */
  relay: 256,
  relayBytes: 6 * 1024 * 1024,
  /** Other members' edits kept to hand on, the latest per message (WISP 902 § Edits): count and ciphertext bytes. */
  relayEdits: 64,
  relayEditBytes: 512 * 1024,
  /** Edits of one member handed on for one sync that asks for them: fewer than a receiver takes in a window. */
  handOnEdits: 16,
  /** Messages of one author handed a hub let in after them, once each (WISP 902 § Catch-up, "Carried unread"). */
  carryLines: 16,
  /** Sequence numbers below the highest seen that a sync names as missing, per sender and epoch. */
  miss: 32,
  /** Per sender and epoch, the sequence numbers remembered below the highest seen. */
  window: 256,
  /** Commits ahead of the chain kept while the gap is fetched. */
  pendingCommits: 16,
  /** Commits carried in one welcome or chain frame, and their size: a frame stays well within the 60 KiB an edge carries. */
  chainPiece: 24,
  chainPieceBytes: 40 * 1024,
  /**
   * Syncs of one member answered in `syncWindowMs`: an edge opening, a question every ten seconds at most and a gossip
   * turn a minute fit well within; a member asking more is not answered until the window has room.
   */
  syncAnswers: 8,
  syncWindowMs: 60_000,
  /** Messages delivered from a copy that was not whole, remembered until a whole copy completes them. */
  provisional: 256,
  /**
   * Frames of one catch-up answer in a slice (`GroupSessionHooks.handled`), two slices at most not handled yet by the
   * member's app: the next goes once it handled the one before the last. An app holds 64 frames waiting at most before
   * 2026-10-07 (more ends the session), and a member back in a busy group was handed over a hundred at once.
   */
  catchUpSlice: CATCH_UP_SLICE,
  /** Between two slices, when the member's app cannot say it handled one (`handled` resolves `false`). */
  catchUpPauseMs: CATCH_UP_PAUSE_MS,
  /** A received message is in the saved state within this long (`persistSoon`): a burst of them is one save, not one each. */
  saveWithinMs: 1000,
  /** New name records of one member taken in `syncWindowMs` (WISP 902 § Messages, "The name record"): one a rename. */
  namesPerMember: 4,
  /**
   * Messages of one member taken per `messageWindowMs`, and the bytes of their frames, past a burst of twice its whole
   * log (`AuthorPace`); its edits the same, counted apart. As a community's (`COMMUNITY_LIMITS.messagesPerAuthor`): each
   * one taken is a row in every member's app and a frame each hub passes on. The rest are not taken now and come again
   * in a catch-up.
   */
  messagesPerAuthor: 30,
  messageBytesPerAuthor: 128 * 1024,
  messageWindowMs: 10_000,
} as const;

/** What every member should know about who can read what, in the words the apps show. */
export const GROUP_READ_NOTE = `Everyone in the group can read everything sent while they are a member. Someone removed keeps what they already received and cannot read what comes after; someone who joins later cannot read what came before. Messages go to each member; whoever was away gets what they missed from any member who has it (the group's last ${GROUP_LIMITS.relay} messages) when they meet again.`;

/**
 * `m`: the message's mentions (`GroupMention[]` as JSON), sealed under the same epoch key with a nonce of their own
 * and bound to the header. Outside the signature, which older apps check as it was: only the author's edge ever
 * carries its frame, so the edge vouches for it. Older apps ignore the field.
 */
/**
 * `xs`: the author's signature over the whole frame, the boxes of `m` and `r` included (revision 0.9), and `f` when
 * there is one. A frame handed on by another member keeps its boxes only with it: the edge it arrives on is not the
 * author's and vouches for nothing.
 * `f`: a forwarded text's hop count (WISP 902 § Forwards), in the clear like the header: every member reads it anyway.
 * `sc`: a status card (WISP 405 · Status Cards) as JSON, sealed like the reply in a box of its own, so an older app
 * reads the text, its fallback; `xs` covers it after the rest, only when there is one.
 * `fl`: a file or voice message the message announces (WISP 503 · Group Files), its description as JSON, sealed in a box
 * of its own; the text is the caption, or a line an older app shows instead. `xs` covers it after `sc`, before `o`.
 * `o`: where a message said again under a later epoch was first said (WISP 902 § Catch-up, "Frames said again"): that
 * frame's epoch and sequence, in the clear like the header. `xs` covers it last, only when there is one.
 * `nk`: the name the author's app says (WISP 902 § Messages, "The author's name"), sealed in a box of its own, and `ns`
 * the author's signature over that box and the header. Outside `xs`: a member on an app from before that hands the frame
 * on drops both, and the copy stays whole.
 */
export interface GroupMessageFrame { t: "group-msg"; g: string; e: number; s: string; n: number; ts: number; nn: string; c: string; sig: string; m?: { n: string; c: string }; r?: { n: string; c: string }; f?: number; sc?: { n: string; c: string }; fl?: { n: string; c: string }; o?: { e: number; n: number }; xs?: string; nk?: { n: string; c: string }; ns?: string }
/**
 * An edit of message `<s>:<e>:<n>` by its author (WISP 902 § Edits): edit number `v`, the new text (and its mentions)
 * as JSON `{ text, m?, sc? }` sealed under the key of the message's epoch `e`, signed by the author. `sc`: the status card
 * of this version (WISP 405 · Status Cards); with one, `v` may go up to `STATUS_CARD_LIMITS.edits`.
 */
export interface GroupEditFrame { t: "group-edit"; g: string; e: number; s: string; n: number; v: number; ts: number; nn: string; c: string; sig: string }
/**
 * `left`: on a `remove` commit made on the member's own leave (its `group-leave`, its signed `group-bye`, or its leave
 * on the admin's chat), the committer's signature over `leftSigned` (WISP 902 § Leaving): only the admin knows the
 * removal was asked for, and a hub cannot add the mark to one it was not. Apps from before leave it out and drop it.
 */
export interface GroupCommitFrame { t: "group-commit"; g: string; commit: GroupCommit; secret?: SealedSecret; left?: string }
/**
 * `mt`: which metadata statement I hold (`groupMetaTag`); apps without metadata leave it out. `miss`: sequence numbers
 * below the highest in `have` that never arrived, per sender and epoch. `ask`: members whose messages I want the
 * receiver to hand on (their edges to me are down); apps from before revision 0.9 send neither and are handed nothing.
 */
export interface GroupSyncFrame { t: "group-sync"; g: string; e: number; h: string; have: Record<string, Record<string, number>>; secrets: number[]; mt?: string; miss?: Record<string, Record<string, number[]>>; ask?: string[]; nt?: string }
/**
 * A member's name, signed by its member key (WISP 902 § Messages, "The name record"): `v` its version, the member's
 * clock when it took the name (a newer one wins), `nm` the name as its app shares it, `sig` over
 * `["ghostly-group/1 name", g, k, v, nm]`. Any member keeps the latest of each and seals it again to hand it over.
 * `nf`, in my own record only and never sent: the counter floor (`seqFloor`) it was signed under.
 */
export interface GroupNameRecord { v: number; nm: string; sig: string; nf?: number }
/**
 * Member `k`'s name record, `{ nm, sig }` as JSON sealed under epoch `e`'s message key with
 * `["ghostly-group/1 name", g, e, k, v]` as associated data. `v` in the clear: one no newer than the one held goes
 * before anything is opened. Apps from before drop the frame.
 */
export interface GroupNameFrame { t: "group-name"; g: string; e: number; k: string; v: number; nn: string; c: string }
export interface GroupSecretsFrame { t: "group-secrets"; g: string; secrets: { e: number; s: SealedSecret }[] }
export interface GroupLeaveFrame { t: "group-leave"; g: string }
export interface GroupInviteFrame { t: "group-invite"; g: string; name: string; admin: string; e: number; n: number }
export interface GroupAcceptFrame { t: "group-accept"; g: string; key: string }
export interface GroupDeclineFrame { t: "group-decline"; g: string }
export interface GroupChainFrame { t: "group-chain"; g: string; commits: GroupCommit[] }
export interface GroupWelcomeFrame { t: "group-welcome"; g: string; name: string; commits: GroupCommit[]; secrets: { e: number; s: SealedSecret }[] }
export interface GroupRemovedFrame { t: "group-removed"; g: string }
/**
 * A member's leave, signed by its member key (WISP 902 · Group Mesh § Hubs): unlike `group-leave`, which the admin
 * believes from the edge it comes on, hubs can carry it to an admin the member has no edge with, and any member online
 * when it was said can hand it to an admin that was away. Apps from before drop it.
 */
export interface GroupByeFrame { t: "group-bye"; g: string; k: string; e: number; ts: number; sig: string }
export type GroupEdgeFrame = GroupMessageFrame | GroupEditFrame | GroupCommitFrame | GroupSyncFrame | GroupSecretsFrame | GroupLeaveFrame | GroupMetaFrame | GroupByeFrame | GroupNameFrame;
export type GroupAdmissionFrame = GroupInviteFrame | GroupAcceptFrame | GroupDeclineFrame | GroupChainFrame | GroupWelcomeFrame | GroupRemovedFrame;

export type GroupStatus = "active" | "left" | "removed" | "forked";

export interface GroupState {
  id: string;
  name: string;
  profile: typeof GROUP_PROFILE;
  /** My member key seed for this group and nothing else. Wiped once I am out. */
  seedB64: string;
  createdAt: number;
  chain: GroupCommit[];
  /** Epoch → secret (base64url); only the epochs I was a member of, at most `secrets` of them. */
  secrets: Record<string, string>;
  status: GroupStatus;
  statusReason?: string;
  /** My next sequence number, in `seqEpoch`. */
  seq: number;
  seqEpoch: number;
  /** My own frames, newest last, for members who missed them. */
  sent: GroupMessageFrame[];
  /**
   * My own frames that fell out of `sent` though members may not have taken them (said past the pace they apply,
   * `AuthorPace`), oldest first, until a sync of each other member of their epoch shows it holds them. At most
   * `GROUP_LIMITS.owed` and `owedBytes`. Absent in states from before they were kept.
   */
  owed?: GroupMessageFrame[];
  /**
   * Other members' frames, in the order they arrived, for members who missed them. Absent in states from before revision
   * 0.9. With an app that keeps each frame with its message (`GroupSession`'s `onRows`), only the ones from before it
   * did, until newer ones take their place.
   */
  relay?: GroupMessageFrame[];
  /** Other members' edits, the latest per message, for members who missed them. Absent in states from before edits were handed on. */
  relayEdits?: GroupEditFrame[];
  /** Sender → epoch → highest sequence seen and the ones seen below it. */
  seen: Record<string, Record<string, { high: number; window: number[] }>>;
  /**
   * Messages delivered from a copy that was not whole, waiting for a whole copy to complete them, oldest first, at most
   * `GROUP_LIMITS.provisional`. Absent in states from before they were saved.
   */
  provisional?: string[];
  /** Names members announced on their edges, in their messages or in their name records. */
  nicks: Record<string, string>;
  /** The latest name record of each member in the roster, mine included, to hand over. Absent in older states. */
  names?: Record<string, GroupNameRecord>;
  /** The group's metadata (its picture), as the admin last signed it and I accepted it. */
  meta?: GroupMeta;
  /** A few statements I held before `meta`, oldest first, for a member back from away (`keepPastGroupMeta`). Absent in older states. */
  metaPast?: GroupMeta[];
  /**
   * My frames no edge took when I said them, as `e:n`, oldest first, kept until each was looked at once for saying again
   * (`resealBehind`): I may have been behind on the chain without knowing. Absent in older states.
   */
  alone?: string[];
  /**
   * My texts saved here (counter, frame in `sent`) whose message row may not be stored or whose frame may not have gone
   * yet, as `e:n`, oldest first: an app killed in between stores and says them when it opens again (`resume`), so the
   * number is never given to another text. Absent in older states.
   */
  unsaid?: string[];
  /** Epoch → the admin's mark (`GroupCommitFrame.left`) on the commit of that epoch that took out a member who left. Absent in older states. */
  leftMarks?: Record<string, string>;
  /**
   * Epoch → the highest number of mine among the rows the app stored, read from them once (`ownRows`), so a later start
   * reads none of them for it: since `unsaid`, a row of mine is stored after its counter is saved. Absent: not read yet,
   * or an app from before wrote the state since (its rows may be above).
   */
  rowHigh?: Record<string, number>;
}

/**
 * `completes`: this message was delivered before from a copy another member handed on without its author's whole
 * signature (its text only); this is the whole one, with the mentions, reply and hop count its author put there.
 * `live`: it came straight from its author, over the author's own edge, as it was written: not handed on by another
 * member, not an answer to my sync (a catch-up) and not one that waited for a secret. How long it took says how far
 * the author's clock is from mine.
 */
/**
 * `frame`: the frame the message came in, as it is kept to hand on to a member who missed it (only its author's own
 * fields, signed by its author); only with a whole copy. An app keeps it with the message it stores.
 */
export interface GroupIncomingMessage { id: string; sender: string; epoch: number; seq: number; timestamp: number; text: string; mentions?: GroupMention[]; reply?: WireReply; forwarded?: number; card?: StatusCard; file?: GroupFileMeta; completes?: true; frame?: GroupMessageFrame; live?: true }

export interface GroupSessionHooks {
  save(state: GroupState): Promise<void>;
  /** Best effort, over the pairwise edge to that member if it is open: whether it went, when the host says. */
  send(to: string, frame: GroupEdgeFrame): boolean | void;
  /** Store before it resolves: replay state advances only afterwards. */
  message(message: GroupIncomingMessage): Promise<void> | void;
  /**
   * A frame kept to hand on that came with no message of its own: message `id`, stored before, said again by its author
   * under a later epoch (WISP 902 § Catch-up, "Frames said again"). An app that keeps the frames with its messages puts
   * this one in the place of that message's.
   */
  kept?(id: string, frame: GroupMessageFrame): Promise<void> | void;
  /** An edit of a member's message, authenticated as its author (WISP 902 § Edits). Apps without edits leave it out. */
  edit?(edit: GroupIncomingEdit): Promise<void> | void;
  /** Roster, epoch or status changed. */
  changed(): void;
  /**
   * The group's name or picture changed (set, replaced or removed), by `by`, in a statement signed at `at`. `by` is
   * undefined when the signer may only have signed again what an admin before them set (`metaAuthor`).
   */
  metaChanged?(by: string | undefined, change: GroupMetaChange, at: number): void;
  /** The clock the limits read (the engine's, or a simulation's); the wall clock when absent. */
  clock?(): number;
  /**
   * The name my app says to the group's members, sealed in each message I write (`nk`): past 16 members, most never
   * hold an edge with me to hear it there. None when the person shares no name.
   */
  nick?(): string | undefined;
  /**
   * The lowest sequence number this member sends at, in any epoch (WISP 06 § Raised counters): 0 for a profile that
   * never took over or was never restored. A copy of a profile started from older state sends above every number the
   * copy it replaced may have used, so the other members do not drop its frames as already seen.
   */
  seqFloor?(): number;
  /**
   * Resolves once the member's app handled every frame sent to it so far (it answers a ping in the order frames come),
   * or `false` when it cannot tell (no session, or an app that answers no ping): a catch-up answer then waits
   * `GROUP_LIMITS.catchUpPauseMs` between slices; `"late"` when it answers pings but has not handled them yet, and the
   * answer asks again. Absent: an answer goes all at once, as before 2026-10-07.
   */
  handled?(to: string): Promise<CatchUpHandled>;
  /**
   * Whether this device may sign commits for the group (WISP 06 § Forced takeover): false after a forced takeover or a
   * restore, until the person turns on "Manage groups from this device" there. Then no commit is signed, the automatic
   * one on a member's leave included: the copy may lack the last commit the device it replaced made, and two commits
   * after one parent halt the group. Absent: true.
   */
  adminWork?(): boolean;
  /**
   * The hubs I count on (WISP 902 · Group Mesh § Hubs), when the group runs on them: they carry my edits on even of a
   * message from before they were let in, which they cannot read. Absent or empty: a full mesh.
   */
  carriers?(): readonly string[];
  /**
   * Whether a fresh turn read says this device is the active one (WISP 06 § When a device checks), asked before every
   * commit: two devices that both think they are active would each commit after one parent, and the group halts. No:
   * a commit the person asked for is refused (`groupTurnUnconfirmed`); an automatic one (a member's leave) is not made
   * here, and the leave is passed on as a member passes it. Absent: yes.
   */
  adminTurn?(): Promise<boolean>;
  /**
   * Whether message `id` was deleted for everyone (WISP 400 § Delete for everyone), by its author or here: its frame is
   * no longer handed to anyone (a catch-up, a member handing it on, a frame said again). Absent: none is.
   */
  removed?(id: string): boolean;
}

/**
 * After my sync to a member, how long what comes from it may be its answer (a catch-up), and after each frame of the
 * answer: slices go one after another, each once my app handled the last (`CATCH_UP_PAUSE_MS` at most between them).
 */
const ANSWER_WINDOW_MS = 5_000;
/**
 * How long a name an edge took away can still come back when I am taken out of the group (`nameKept`): the commit
 * that removed me comes over the admin's kept edge right after it opens, within the minute that edge stays open.
 */
const UNNAMED_KEPT_MS = 60_000;
/**
 * After the admin role moved to me: how long I still take the statement of the admin I took it from (WISP 902
 * § Metadata), one that was on its way while the commit reached me first. Past it, only the admin's is taken, as for anyone.
 * None (revision 2026-12-19; 10 minutes before): nothing a member holds tells one on its way from one that admin signed
 * after the hand-over under its last commit, so theirs is refused as soon as the role moves (`takesOver`).
 */
export const GROUP_TAKEOVER_META_MS = 0;
/**
 * One member's messages (or edits) taken: its whole log handed back at once twice over (`AUTHOR_BURST`: an edge opening
 * hears it, with what the member says live beside it, and the edits its app says again), then
 * `GROUP_LIMITS.messagesPerAuthor` and `messageBytesPerAuthor` per `messageWindowMs`, as a community's `MessagePace`.
 * One not taken is neither seen nor kept nor passed on, so a sync still names it (`miss`) and a catch-up hands it again.
 * Every member refuses the same live frames, so only the author holds them: past its log, it keeps them (`owed`).
 * What another member hands on in its answer to my sync (or what waited for a secret) is counted too, and may run the
 * author's allowance below nothing by one answer's worth (`AUTHOR_OWED`): a catch-up holds more than a burst, and lands
 * at once; the author's next frames wait until the pace pays it back. Not counted, a member at the other end of my sync
 * handed on all a second member signed, at any rate.
 */
const AUTHOR_BURST = { frames: 2 * GROUP_LIMITS.outlog, bytes: 2 * GROUP_LIMITS.outlogBytes };
/** How far below nothing an answer may run an author's allowance: all its messages one answer hands on, or edits. */
const AUTHOR_OWED = {
  messages: { frames: GROUP_LIMITS.relay, bytes: GROUP_LIMITS.relayBytes },
  edits: { frames: GROUP_LIMITS.handOnEdits, bytes: GROUP_LIMITS.relayEditBytes },
} as const;
/**
 * The pace my own frames go at, as members count it, with half their burst and the room left spent on a frame it does
 * not take (one a member may take still): an edge opening hands my log again, and frames arrive closer together than I
 * said them, so a frame members refuse is never one this takes.
 */
const OWN_BURST = { frames: GROUP_LIMITS.outlog, bytes: GROUP_LIMITS.outlogBytes };
/** Copies of one message said again to members let in after it, at the app's asking (`sayAgainToNewcomers`). */
const SAID_TO_NEWCOMERS = 8;
class AuthorPace {
  private frames: number;
  private bytes: number;
  private at: number | undefined;

  constructor(private readonly owed: { frames: number; bytes: number }, private readonly burst = AUTHOR_BURST) {
    this.frames = burst.frames; this.bytes = burst.bytes;
  }

  /**
   * `answer`: handed on in an answer to my sync, or waited, so it may run the allowance below nothing (`owed`).
   * `spend`: one not taken still spends what is left of the allowance.
   */
  take(bytes: number, now: number, answer = false, spend = false): boolean {
    const elapsed = Math.max(0, now - (this.at ?? now)) / GROUP_LIMITS.messageWindowMs;
    this.at = now;
    this.frames = Math.min(this.burst.frames, this.frames + elapsed * GROUP_LIMITS.messagesPerAuthor);
    this.bytes = Math.min(this.burst.bytes, this.bytes + elapsed * GROUP_LIMITS.messageBytesPerAuthor);
    const floor = answer ? this.owed : { frames: 0, bytes: 0 };
    if (this.frames + floor.frames < 1 || this.bytes + floor.bytes < bytes) {
      if (spend) { this.frames = Math.max(0, this.frames - 1); this.bytes = Math.max(0, this.bytes - bytes); }
      return false;
    }
    this.frames -= 1; this.bytes -= bytes;
    return true;
  }
}
const MAX_TEXT_BOX = Math.ceil((GROUP_LIMITS.textBytes + 16) * 4 / 3) + 4;
/** Sixteen mentions as JSON, each a key and two offsets, with room to spare, sealed. */
const MAX_MENTIONS_BOX = Math.ceil((MENTION_LIMITS.count * 96 + 16) * 4 / 3) + 4;
const mentionsAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify(["ghostly-group/1 mentions", f.g, f.e, f.s, f.n, f.ts]);
const isSealedBox = (max: number) => (v: unknown): v is { n: string; c: string } => !!v && typeof v === "object" &&
  typeof (v as Record<string, unknown>).n === "string" && (v as Record<string, string>).n.length === 32 && B64.test((v as Record<string, string>).n) &&
  typeof (v as Record<string, unknown>).c === "string" && (v as Record<string, string>).c.length <= max && B64.test((v as Record<string, string>).c);
const isMentionsBox = isSealedBox(MAX_MENTIONS_BOX);
/** A reply as JSON: its id, a line of the original as it may arrive before it is cleaned, and a member key; sealed. */
const MAX_REPLY_BOX = Math.ceil((REPLY_LIMITS.id + REPLY_LIMITS.raw * 4 + 128) * 4 / 3) + 4;
const replyAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify(["ghostly-group/1 reply", f.g, f.e, f.s, f.n, f.ts]);
const isReplyBox = isSealedBox(MAX_REPLY_BOX);
/** A status card as JSON (`STATUS_CARD_LIMITS.bytes` at most), sealed. */
const MAX_CARD_BOX = Math.ceil((STATUS_CARD_LIMITS.bytes + 16) * 4 / 3) + 4;
const cardAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify(["ghostly-group/1 card", f.g, f.e, f.s, f.n, f.ts]);
const isCardBox = isSealedBox(MAX_CARD_BOX);
/** A file's description as JSON: a name and a type of 255 characters each, 128 voice bars or a 12 KiB poster, sealed. */
const MAX_FILE_BOX = Math.ceil((GROUP_FILE_LIMITS.nameChars * 4 + GROUP_FILE_LIMITS.mimeChars + 17_000) * 4 / 3) + 4;
const fileAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify(["ghostly-group/1 file", f.g, f.e, f.s, f.n, f.ts]);
const isFileBox = isSealedBox(MAX_FILE_BOX);
/** The author's name (`MAX_NICK_LENGTH` characters of up to four bytes each), sealed; signed apart from `xs` (`ns`). */
const MAX_NICK_BOX = Math.ceil((MAX_NICK_LENGTH * 4 + 16) * 4 / 3) + 4;
const nickAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify(["ghostly-group/1 nick", f.g, f.e, f.s, f.n, f.ts]);
const nickSigned = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">, nk: { n: string; c: string }) =>
  utf8Encode(JSON.stringify(["ghostly-group/1 nick", f.g, f.e, f.s, f.n, f.ts, nk.n, nk.c]));
const isNickBox = isSealedBox(MAX_NICK_BOX);
/** A name record's box: the name as JSON (each character escaped at worst) and the signature. */
const MAX_NAME_BOX = Math.ceil((MAX_NICK_LENGTH * 12 + 128 + 16) * 4 / 3) + 4;
const nameSigned = (g: string, k: string, v: number, nm: string) => utf8Encode(JSON.stringify(["ghostly-group/1 name", g, k, v, nm]));
const nameAad = (f: Pick<GroupNameFrame, "g" | "e" | "k" | "v">) => JSON.stringify(["ghostly-group/1 name", f.g, f.e, f.k, f.v]);
/** A name record's frame as it came, its fields checked, or null. */
function readNameFrame(v: unknown): GroupNameFrame | null {
  if (!v || typeof v !== "object") return null;
  const f = v as Record<string, unknown>;
  if (f.t !== "group-name" || typeof f.g !== "string" || !GROUP_ID.test(f.g) || !Number.isSafeInteger(f.e) || (f.e as number) < 0 ||
    typeof f.k !== "string" || !MEMBER_KEY.test(f.k) || !Number.isSafeInteger(f.v) || (f.v as number) <= 0 ||
    typeof f.nn !== "string" || f.nn.length !== 32 || !B64.test(f.nn) || typeof f.c !== "string" || f.c.length > MAX_NAME_BOX || !B64.test(f.c)) return null;
  return { t: "group-name", g: f.g, e: f.e as number, k: f.k, v: f.v as number, nn: f.nn, c: f.c };
}
const isSignature = (v: unknown): v is string => typeof v === "string" && v.length === 86 && B64.test(v);
const B64 = /^[A-Za-z0-9_-]*$/;
const secretAad = (g: string, e: number, member: string) => JSON.stringify(["ghostly-group/1 secret", g, e, member]);
const messageAad = (f: Pick<GroupMessageFrame, "g" | "e" | "s" | "n" | "ts">) => JSON.stringify([f.g, f.e, f.s, f.n, f.ts]);
const messageSigned = (f: Omit<GroupMessageFrame, "sig" | "t">) => utf8Encode(JSON.stringify(["ghostly-group/1 msg", f.g, f.e, f.s, f.n, f.ts, f.nn, f.c]));
/**
 * What `xs` covers: the frame and both boxes, so a member handing it on cannot swap or forge them; a hop count after
 * them, only when there is one, so what an app from before forwards signs and checks stays the same; a card's box
 * after that, marked, only when there is one.
 */
const messageSignedWhole = (f: Omit<GroupMessageFrame, "sig" | "t" | "xs">) =>
  utf8Encode(JSON.stringify(["ghostly-group/1 msg+", f.g, f.e, f.s, f.n, f.ts, f.nn, f.c, f.m?.n ?? "", f.m?.c ?? "", f.r?.n ?? "", f.r?.c ?? "", ...(f.f !== undefined ? [f.f] : []),
    ...(f.sc ? ["sc", f.sc.n, f.sc.c] : []), ...(f.fl ? ["fl", f.fl.n, f.fl.c] : []), ...(f.o ? ["o", f.o.e, f.o.n] : [])]));
export const groupMessageId = (sender: string, epoch: number, seq: number) => `${sender}:${epoch}:${seq}`;
/** An edit's box holds the text, its mentions and its card as JSON: room for a text whose every character JSON escapes. */
const MAX_EDIT_PLAIN = GROUP_LIMITS.textBytes * 2 + MENTION_LIMITS.count * 96 + STATUS_CARD_LIMITS.bytes + 64;
const MAX_EDIT_BOX = Math.ceil((MAX_EDIT_PLAIN + 16) * 4 / 3) + 4;
const editAad = (f: Pick<GroupEditFrame, "g" | "e" | "s" | "n" | "v" | "ts">) => JSON.stringify(["ghostly-group/1 edit", f.g, f.e, f.s, f.n, f.v, f.ts]);
/** What a member signs of its reaction, so that a hub can pass it on (WISP 902 · Group Mesh § Hubs). */
const reactionSigned = (g: string, r: WireReaction) => utf8Encode(JSON.stringify(["ghostly-group/1 react", g, r.id, r.e, r.n]));
/**
 * A member's reaction as a hub passes it on: signed by the member (`k`), unlike `group-react`, which the edge it comes
 * on vouches for. A frame of its own, which apps from before hubs drop: they would take it as the hub's reaction.
 */
export const GROUP_REACTED_FRAME = "group-reacted";
export interface GroupReactedFrame extends WireReaction { t: typeof GROUP_REACTED_FRAME; g: string; k: string; sig: string }
/** What a member signs of its pin: any member passes it on as it is (WISP 902 · Group Mesh § Pinned message). */
const pinSigned = (g: string, p: WirePin) => utf8Encode(JSON.stringify(["ghostly-group/1 pin", g, p.id, p.n]));
export interface GroupPinFrame extends WirePin { t: typeof GROUP_PIN_FRAME; g: string; k: string; sig: string }
const byeSigned = (f: Omit<GroupByeFrame, "sig" | "t">) => utf8Encode(JSON.stringify(["ghostly-group/1 bye", f.g, f.k, f.e, f.ts]));
const leftSigned = (commit: GroupCommit) => utf8Encode(JSON.stringify(["ghostly-group/1 left", commit.g, commit.e, commitHash(commit)]));
const editSigned = (f: Omit<GroupEditFrame, "sig" | "t">) => utf8Encode(JSON.stringify(["ghostly-group/1 edit", f.g, f.e, f.s, f.n, f.v, f.ts, f.nn, f.c]));
function isEditFrame(v: unknown): v is GroupEditFrame {
  if (!v || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return f.t === GROUP_EDIT_FRAME && typeof f.g === "string" && GROUP_ID.test(f.g) && Number.isSafeInteger(f.e) && (f.e as number) >= 0 &&
    typeof f.s === "string" && MEMBER_KEY.test(f.s) && Number.isSafeInteger(f.n) && (f.n as number) >= 0 && validRemovalNumber(f.v) &&
    Number.isSafeInteger(f.ts) && (f.ts as number) > 0 && typeof f.nn === "string" && f.nn.length === 32 && B64.test(f.nn) &&
    typeof f.c === "string" && f.c.length <= MAX_EDIT_BOX && B64.test(f.c) && typeof f.sig === "string" && f.sig.length === 86 && B64.test(f.sig);
}

/**
 * Where a frame said again was first said (`o`): an earlier epoch than the frame's own and a sequence number there, or
 * null for anything else.
 */
function readFirstPlace(o: unknown, epoch: number): { e: number; n: number } | null {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const { e, n } = o as Record<string, unknown>;
  if (!Number.isSafeInteger(e) || (e as number) < 0 || (e as number) >= epoch || !Number.isSafeInteger(n) || (n as number) < 0) return null;
  return { e: e as number, n: n as number };
}
/** One of my own frames, among mine: `e:n`. */
const ownKey = (f: { e: number; n: number }) => `${f.e}:${f.n}`;

/** What a frame weighs in a log, roughly: its boxes plus the fixed fields around them. */
const frameKey = (f: GroupMessageFrame) => `${f.s}:${f.e}:${f.n}`;
/** One edit of a message, by its number: an edit handed already, apart from the message's own `frameKey`. */
const editKey = (f: GroupEditFrame) => `${f.s}:${f.e}:${f.n}:v${f.v}`;
/** What a kept frame counts for against `GROUP_LIMITS.relayBytes`. */
export const frameBytes = (f: GroupMessageFrame) => f.c.length + (f.m?.c.length ?? 0) + (f.r?.c.length ?? 0) + (f.sc?.c.length ?? 0) + (f.fl?.c.length ?? 0) + (f.nk?.c.length ?? 0) + 400;

/** Only the fields an edit frame has, as `clean` does for a message. */
const cleanEdit = (f: GroupEditFrame): GroupEditFrame => ({ t: GROUP_EDIT_FRAME, g: f.g, e: f.e, s: f.s, n: f.n, v: f.v, ts: f.ts, nn: f.nn, c: f.c, sig: f.sig });

/** Only the fields a message frame has: what a member keeps and hands on carries nothing else its author put there. */
function clean(f: GroupMessageFrame): GroupMessageFrame {
  return { t: "group-msg", g: f.g, e: f.e, s: f.s, n: f.n, ts: f.ts, nn: f.nn, c: f.c, sig: f.sig,
    ...(isMentionsBox(f.m) ? { m: { n: f.m.n, c: f.m.c } } : {}), ...(isReplyBox(f.r) ? { r: { n: f.r.n, c: f.r.c } } : {}),
    ...(readForwarded(f.f) ? { f: f.f } : {}), ...(isCardBox(f.sc) ? { sc: { n: f.sc.n, c: f.sc.c } } : {}),
    ...(isFileBox(f.fl) ? { fl: { n: f.fl.n, c: f.fl.c } } : {}),
    ...(readFirstPlace(f.o, f.e) ? { o: readFirstPlace(f.o, f.e)! } : {}),
    ...(typeof f.xs === "string" && f.xs.length === 86 && B64.test(f.xs) ? { xs: f.xs } : {}),
    ...(isNickBox(f.nk) && isSignature(f.ns) ? { nk: { n: f.nk.n, c: f.nk.c }, ns: f.ns } : {}) };
}

/** Whether the member whose sync this is lacks a frame: above what it has from that sender, or one it names as missing. */
function missingIn(frame: GroupSyncFrame, from: string): (f: GroupMessageFrame) => boolean {
  const have = frame.have && typeof frame.have === "object" ? frame.have as Record<string, Record<string, unknown>> : {};
  const miss = frame.miss && typeof frame.miss === "object" ? frame.miss as Record<string, Record<string, unknown>> : {};
  return f => {
    if (f.s === from) return false;
    const high = have[f.s]?.[f.e];
    if (!Number.isSafeInteger(high) || (high as number) < f.n) return true;
    const gaps = miss[f.s]?.[f.e];
    return Array.isArray(gaps) && gaps.length <= GROUP_LIMITS.miss && gaps.includes(f.n);
  };
}

/**
 * Whether a member's sync shows it holds my frame `f`: it has seen up to it, and does not name it missing among all its
 * gaps, or among the newest it names when they are more than a sync holds (`GROUP_LIMITS.miss`).
 */
function heldIn(frame: GroupSyncFrame): (f: GroupMessageFrame) => boolean {
  const have = frame.have && typeof frame.have === "object" ? frame.have as Record<string, Record<string, unknown>> : {};
  const miss = frame.miss && typeof frame.miss === "object" ? frame.miss as Record<string, Record<string, unknown>> : {};
  return f => {
    const high = have[f.s]?.[f.e];
    if (!Number.isSafeInteger(high) || (high as number) < f.n) return false;
    const gaps = miss[f.s]?.[f.e];
    if (!Array.isArray(gaps)) return true;
    return !gaps.includes(f.n) && (gaps.length < GROUP_LIMITS.miss || gaps.some(n => typeof n === "number" && n < f.n));
  };
}

/**
 * My own messages and the ones I kept of other members, as one list for a member catching up: each log keeps its own
 * order (mine as I sent them, the others' as they reached me, which no member's clock can change), and the two are
 * merged by the time each frame says, mine first when they say the same. A member whose clock is off moves only
 * where its lines fall among mine, never the order within a log.
 */
export function asWritten(own: readonly GroupMessageFrame[], kept: readonly GroupMessageFrame[]): GroupMessageFrame[] {
  const out: GroupMessageFrame[] = [];
  let i = 0, j = 0;
  while (i < own.length || j < kept.length) out.push(j >= kept.length || (i < own.length && own[i].ts <= kept[j].ts) ? own[i++] : kept[j++]);
  return out;
}

function isSealed(v: unknown): v is SealedSecret {
  return !!v && typeof v === "object" && ["e", "n", "c"].every(k => typeof (v as Record<string, unknown>)[k] === "string" && B64.test((v as Record<string, string>)[k]) && (v as Record<string, string>)[k].length <= 128);
}
function isMessageFrame(v: unknown): v is GroupMessageFrame {
  if (!v || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return f.t === "group-msg" && typeof f.g === "string" && GROUP_ID.test(f.g) && Number.isSafeInteger(f.e) && (f.e as number) >= 0 &&
    typeof f.s === "string" && MEMBER_KEY.test(f.s) && Number.isSafeInteger(f.n) && (f.n as number) >= 0 && Number.isSafeInteger(f.ts) && (f.ts as number) > 0 &&
    typeof f.nn === "string" && f.nn.length === 32 && B64.test(f.nn) && typeof f.c === "string" && f.c.length <= MAX_TEXT_BOX && B64.test(f.c) &&
    typeof f.sig === "string" && f.sig.length === 86 && B64.test(f.sig);
}

/** A frame waiting for its epoch or secret: who handed it over, since when, and whether no recent commit names its key. */
interface Waiting<F> { from: string; frame: F; at: number; stranger: boolean }
/** A metadata frame waiting for the chain, with its statement, whose signature holds. */
interface WaitingMeta { from: string; frame: unknown; s: GroupMetaStatement }

/**
 * A waiting list past `max` places, past `waitingStrangers` of keys no recent commit names, or past its bytes (`heavy`):
 * which one goes, or -1. Such a key's oldest first, else the oldest of the author holding the most places, so one
 * author's frames for an epoch that never comes push out its own, not another member's.
 */
function overflow(list: readonly Waiting<{ s: string }>[], max: number, heavy = false): number {
  const strangers = list.filter(w => w.stranger).length;
  if (!list.length || (!heavy && list.length <= max && strangers <= GROUP_LIMITS.waitingStrangers)) return -1;
  if (strangers) return list.findIndex(w => w.stranger);
  const places = new Map<string, number>();
  for (const w of list) places.set(w.frame.s, (places.get(w.frame.s) ?? 0) + 1);
  const most = Math.max(...places.values());
  return list.findIndex(w => places.get(w.frame.s) === most);
}

/**
 * Whether an edit of message `messageId` has someone to go to, as `sendEdit` picks them: a member of the current roster
 * other than its author who can open the message or a copy of it said again (`sent`), its epoch key still held
 * (`hasKey`: asked of the epoch alone, so that a reader of a sealed `secrets` can answer it without opening them).
 * `GroupSession.editHasReaders`, and what a profile's storage says of it while that profile is not running.
 */
export function messageHasReaders(state: Pick<GroupState, "chain" | "sent">, messageId: string, hasKey: (epoch: number) => boolean): boolean {
  const ref = meshMessageRef(messageId);
  const roster = state.chain[state.chain.length - 1]?.m;
  if (!ref || !roster) return false;
  const others = roster.map(([k]) => k).filter(k => k !== ref.s);
  const copies = [ref, ...(state.sent ?? []).filter(f => f.o && f.o.e === ref.e && f.o.n === ref.n)];
  return copies.some(copy => {
    const readers = state.chain[copy.e]?.m;
    return !!readers && hasKey(copy.e) && others.some(k => rosterHas(readers, k));
  });
}

/** The chain cut in consecutive pieces of at most `chainPiece` commits and `chainPieceBytes`: a roster of 32 makes a commit ~2.4 KB. */
export function chainPieces(chain: GroupCommit[]): GroupCommit[][] {
  const pieces: GroupCommit[][] = [];
  let piece: GroupCommit[] = [], bytes = 0;
  for (const commit of chain) {
    const size = JSON.stringify(commit).length + 1;
    if (piece.length && (piece.length >= GROUP_LIMITS.chainPiece || bytes + size > GROUP_LIMITS.chainPieceBytes)) { pieces.push(piece); piece = []; bytes = 0; }
    piece.push(commit); bytes += size;
  }
  pieces.push(piece);
  return pieces;
}

export class GroupSession {
  readonly state: GroupState;
  private readonly identity;
  /** Frames for an epoch, or a secret, not here yet. In memory only. */
  private waiting: Waiting<GroupMessageFrame>[] = [];
  private waitingBytes = 0;
  /** Edits for an epoch, or a secret, not here yet: tried again with the frames above. In memory only. */
  private waitingEdits: Waiting<GroupEditFrame>[] = [];
  /**
   * Members one of whose frames waited `waitingMs` for an epoch that never came → when it was dropped: until my chain
   * moves, theirs waiting say I am behind no more (`behind`). In memory only.
   */
  private waitedInVain = new Map<string, number>();
  private pendingCommits = new Map<number, GroupCommitFrame>();
  /** When each member was last asked to catch me up, so a stream of unreadable frames is one question, not a loop. */
  private asked = new Map<string, number>();
  /** The signed leave of each member I last passed on, kept for an admin that was away (`byesHeld`). In memory only. */
  private byesPassed = new Map<string, GroupByeFrame>();
  /** The members `commitByesHeld` took out, with the epoch of each commit, for the engine (`takeByesCommitted`). */
  private byesCommitted: { k: string; e: number }[] = [];
  /**
   * Member → when the name I hold for it was said: its message's time, its name record's version, or the moment an edge
   * said it (`heardName`). In memory only; the records held start it.
   */
  private readonly nickAt = new Map<string, number>();
  /**
   * Member → the name an edge's empty one took away a moment ago (`setNick`), and when. The admin that removed me while
   * I was away says no name on the edge it kept to tell me, as its app opens it, and the commit that removes me comes
   * right after on that edge: that name comes back for the history I keep (`nameKept`). In memory only.
   */
  private readonly unnamed = new Map<string, { nick: string; at: number }>();
  /** The version of my name record last said to every member (`sayName`). In memory only: said again once per start. */
  private nameSaid: number | undefined;
  /** New name records taken per member, a few a minute (`GROUP_LIMITS.namesPerMember`). In memory only. */
  private namesTaken = new Map<string, RateWindow>();
  /** Messages, and apart from them edits, taken per author (`AuthorPace`). In memory only. */
  private messagePace = new Map<string, AuthorPace>();
  /**
   * My own frames as members pace them (`OWN_BURST`), and those of mine in `sent` it did not take: one of them that falls
   * out of `sent` goes to `owed`. Then, per frame of `owed`, the members whose sync showed they hold it. In memory only:
   * after a start, each owed frame waits for a sync of every member.
   */
  private ownPace = new AuthorPace({ frames: 0, bytes: 0 }, OWN_BURST);
  private overPace = new Set<string>();
  private owedHeld = new Map<string, Set<string>>();
  private editPace = new Map<string, AuthorPace>();
  /** Edits no newer than the newest of their author's I took (`pacedEdit`), and that newest one's time. In memory only. */
  private olderEditPace = new Map<string, AuthorPace>();
  private newestEdit = new Map<string, number>();
  private queue = Promise.resolve();
  /** Metadata frames that name a commit or an epoch I do not have yet, one signed by the admin and one by anyone else (`waitMeta`): tried again when the chain moves. */
  private pendingMeta: { admin?: WaitingMeta; other?: WaitingMeta } = {};
  /** The admin as of the last `metaFollowsChain`. In memory only. */
  private adminSeen: string | undefined;
  /**
   * After the admin role moved to me (`metaFollowsChain`): whom from, until when I take their statement, and the last
   * one of theirs I signed again (what I held then, until one of theirs comes). `vouched`: the latest of theirs another
   * member's sync said it holds; `held`: the latest of theirs no other member has shown it holds yet. `members`: the
   * roster while they were still the admin, the only members whose word vouches for theirs. In memory only.
   */
  private takeover: { from: string; until: number; base: GroupMeta | undefined; members: Roster | undefined; vouched?: { e: number; r: number }; held?: { from: string; raw: unknown; s: GroupMetaStatement } } | undefined;
  /** While `handle` runs: the frames it took that a hub passes on (`handle`'s result). */
  private passOn: GroupEdgeFrame[] | null = null;
  /** The frames kept to hand on that the app holds with its messages, oldest first; undefined when the state holds them all. */
  private onRows: GroupMessageFrame[] | undefined;
  /** Set while a save of what received messages changed is due (`persistSoon`). */
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The removals of authors out of the roster that each member was handed (`editKey`), so an app that does not take
   * them is not handed them again at every sync. In memory only.
   */
  private leaversHanded = new Map<string, Set<string>>();
  /**
   * The kept edits each hub I count on was handed that it cannot read (`editKey`): of epochs from before it was let in,
   * for it to carry to the members of those epochs. Each goes to a hub once while my app runs, not at every sync of its
   * own. In memory only.
   */
  private carriedHanded = new Map<string, Set<string>>();
  /** The same for messages (`frameKey`): each goes to a hub let in after it once while my app runs. In memory only. */
  private linesCarried = new Map<string, Set<string>>();
  /** Syncs answered per member, a few a minute (`GROUP_LIMITS.syncAnswers`). In memory only. */
  private syncsAnswered = new Map<string, RateWindow>();
  /**
   * Per author and epoch, the highest number another member's sync says it has (`have`), for the epochs I was in and
   * of which I hold nothing at all (`hear`): what `lacking` names, so another member is asked for it. Only a member's
   * word, so it never counts as seen. In memory only: the syncs come again when the edges do.
   */
  private heard = new Map<string, Map<number, number>>();
  /**
   * Per author and epoch, the highest number of its own signed frames I did not take at its pace (`AuthorPace`): what
   * `lacking` names, so the author is asked for it again (it keeps it, `GroupState.owed`). Every member refuses the
   * same frames of a burst, all past the last one it took, so nothing else shows they are missing. In memory only.
   */
  private refused = new Map<string, Map<number, number>>();
  /**
   * Per member: until when what comes over its edge may be its answer to my sync (`syncFrame`), a catch-up and not a
   * message written just now. Each frame of the answer keeps it open: it goes a slice at a time. In memory only.
   */
  private readonly answering = new Map<string, number>();
  /** Per member ahead of me: the epoch its last sync said, up to which its answer to mine brings the chain. In memory only. */
  private readonly syncedEpoch = new Map<string, number>();
  /** Catch-up answers still going out, a slice at a time (`handOut`). */
  private readonly answers: CatchUpAnswers<GroupEdgeFrame>;
  /**
   * Messages delivered from a copy that was not whole (handed on without its author's whole signature): not seen, so
   * a sync still asks for them and a whole copy completes them. Oldest first, saved as `GroupState.provisional`, so a
   * restart does not let a stripped copy take the message's place.
   */
  private provisional: Set<string>;
  /** When my chain last moved (a commit made or applied), by `hooks.clock`: frames are said again once it has settled. */
  private chainMovedAt: number;

  /**
   * `onRows`: the frames the app holds with the messages it stored (`GroupIncomingMessage.frame`), oldest first. Given
   * (empty at first), the app is where frames are kept: the saved state carries none of them, and a message received
   * no longer writes them all again. Absent: they are kept in the state, as before.
   */
  constructor(state: GroupState, private readonly hooks: GroupSessionHooks, onRows?: GroupMessageFrame[]) {
    this.state = state;
    this.identity = identityFromSeedB64(state.seedB64);
    if (onRows) {
      // What the state holds from before stays until newer frames take its place; one a row holds too is the row's.
      const held = new Set(onRows.map(frameKey));
      if (state.relay?.length) state.relay = state.relay.filter(f => !held.has(frameKey(f)));
      // Out of the group, or its author out of the roster: not handed on any more, wherever it is kept.
      this.onRows = state.status === "active" ? onRows.filter(f => this.handsOn(f.s)) : [];
      this.trimRelay();
    }
    this.answers = new CatchUpAnswers({
      send: (to, frame) => {
        // A removal of an author out of the roster counts as handed once it goes (`receiveSync`): one in an answer
        // replaced first is in the next.
        if (frame.t === GROUP_EDIT_FRAME && !rosterHas(this.roster, frame.s)) {
          const handed = this.leaversHanded.get(to) ?? new Set<string>();
          this.leaversHanded.set(to, handed.add(editKey(frame)));
        }
        const took = hooks.send(to, frame);
        // So does an edit a hub carries unread (`receiveSync`), once its edge took it.
        if (took !== false && frame.t === GROUP_EDIT_FRAME && !rosterHas(this.state.chain[frame.e]?.m ?? [], to)) {
          const carried = this.carriedHanded.get(to) ?? new Set<string>();
          this.carriedHanded.set(to, carried.add(editKey(frame)));
        }
        // And a message it carries unread.
        if (took !== false && frame.t === "group-msg" && !rosterHas(this.state.chain[frame.e]?.m ?? [], to)) {
          const carried = this.linesCarried.get(to) ?? new Set<string>();
          this.linesCarried.set(to, carried.add(frameKey(frame)));
        }
        return took;
      },
      ...(hooks.handled && { handled: (to: string) => hooks.handled!(to) }),
      active: () => this.state.status === "active",
      // A member whose app is slow asks again while my last answer still waits there: its messages are not sent twice,
      // nor the commits of my chain (new frames in each answer, each with a secret sealed again).
      key: frame => frame.t === "group-msg" ? frameKey(frame) : frame.t === "group-commit" ? `commit:${frame.commit.e}` : undefined,
    });
    for (const [epoch, seq] of Object.entries(state.rowHigh ?? {})) this.rowHigh.set(Number(epoch), seq);
    this.provisional = new Set((state.provisional ?? []).slice(-GROUP_LIMITS.provisional));
    for (const [key, record] of Object.entries(state.names ?? {})) this.nickAt.set(key, record.v);
    this.chainMovedAt = this.clock();
    this.adminSeen = this.admin;
  }
  private clock(): number { return this.hooks.clock?.() ?? Date.now(); }

  /** A new group: its genesis commit, signed by the creator, who is its admin. */
  static create(name: string, now = Date.now()): GroupState {
    const identity = identityFromSeedB64(toBase64Url(randomBytes(32)));
    const id = toBase64Url(randomBytes(16));
    const secret = newEpochSecret();
    const draft: Omit<GroupCommit, "sig" | "c"> = { v: 1, g: id, e: 0, p: "", k: "create", m: [[identity.pubKeyZ32, "admin"]], by: identity.pubKeyZ32, ts: now };
    const commit = signCommit({ ...draft, c: confirmationTag(epochKeys(secret, id, 0).confirm, commitUntaggedHash(draft)) }, identity.seed);
    return { id, name: sanitizeNick(name) ?? "Group", profile: GROUP_PROFILE, seedB64: identity.seedB64, createdAt: now, chain: [commit],
      secrets: { 0: toBase64Url(secret) }, status: "active", seq: 0, seqEpoch: 0, sent: [], seen: {}, nicks: {} };
  }

  /**
   * Joining from a welcome: the chain must verify from its genesis, admit me
   * in a commit signed by the admin the invitation named (learned over the
   * inviter's authenticated contact link), end with me in the roster, and
   * come with the secret of the current epoch, confirmed against its commit.
   * Earlier epochs I was a member of may come too; nothing before my admission can.
   */
  static join(invite: { name: string; admin: string }, pieces: unknown[], welcome: unknown, seedB64: string, now = Date.now()): { state: GroupState } | { error: string } {
    if (!welcome || typeof welcome !== "object") return { error: "Malformed welcome" };
    const w = welcome as Record<string, unknown>;
    if (w.t !== "group-welcome" || typeof w.g !== "string" || !GROUP_ID.test(w.g) || !Array.isArray(w.commits) || !Array.isArray(w.secrets)) return { error: "Malformed welcome" };
    const commits = [...pieces.flatMap(p => (p && typeof p === "object" && Array.isArray((p as GroupChainFrame).commits)) ? (p as GroupChainFrame).commits : []), ...w.commits];
    if (commits.length > MAX_GROUP_CHAIN) return { error: "Membership chain too long" };
    const verified = verifyChain(commits, w.g);
    if ("error" in verified) return verified;
    const chain = verified.chain;
    const identity = identityFromSeedB64(seedB64);
    const me = identity.pubKeyZ32;
    const top = chain[chain.length - 1];
    if (!rosterHas(top.m, me)) return { error: "The welcome does not admit this member key" };
    let admitted = -1;
    for (let i = chain.length - 1; i >= 0; i--) if (chain[i].k === "add" && chain[i].s === me) { admitted = i; break; }
    // The trust anchor: the contact who invited me, authenticated on our chat, is the admin who admitted me.
    if (admitted < 0 || chain[admitted].by !== invite.admin) return { error: "The group's admin is not the contact who invited you" };
    const secrets: Record<string, string> = {};
    for (const entry of w.secrets as unknown[]) {
      if (!entry || typeof entry !== "object") continue;
      const { e, s } = entry as { e?: unknown; s?: unknown };
      if (!Number.isSafeInteger(e) || (e as number) < admitted || (e as number) > top.e || !isSealed(s) || !rosterHas(chain[e as number].m, me)) continue;
      const secret = openSecret(identity.seed, me, s, secretAad(w.g, e as number, me));
      if (secret && confirmationMatches(epochKeys(secret, w.g, e as number).confirm, commitUntaggedHash(chain[e as number]), chain[e as number].c)) secrets[e as number] = toBase64Url(secret);
    }
    if (!secrets[top.e]) return { error: "The welcome carries no usable secret for the current epoch" };
    return { state: { id: w.g, name: groupName(w.name) ?? groupName(invite.name) ?? "Group", profile: GROUP_PROFILE, seedB64, createdAt: now, chain, secrets,
      status: "active", seq: 0, seqEpoch: top.e, sent: [], seen: {}, nicks: {} } };
  }

  get id(): string { return this.state.id; }
  /** The name the admin gave the group, else the one it had when I got in (WISP 902 § Metadata). */
  get name(): string { return groupDisplayName(this.state.meta, this.state.name); }
  get myKey(): string { return this.identity.pubKeyZ32; }
  get epoch(): number { return this.state.chain[this.state.chain.length - 1].e; }
  get top(): GroupCommit { return this.state.chain[this.state.chain.length - 1]; }
  get roster(): Roster { return this.top.m; }
  /** Whether any commit of the chain held this member key, the current roster included. */
  hadMember(key: string): boolean { return this.state.chain.some(c => rosterHas(c.m, key)); }
  get admin(): string | undefined { return rosterAdmin(this.roster); }
  /**
   * The roster in the order its members were last admitted, the creator first (WISP 902 § Transports, the edge a
   * member keeps): every member holding the same chain reads the same order, and a member reads everyone admitted
   * before it from its welcome. Kept for the current top commit.
   */
  get admissionOrder(): string[] {
    const top = this.top;
    if (this.admissionCache?.top === top) return this.admissionCache.order;
    const chain = this.state.chain, at = new Map<string, number>();
    for (let e = 1; e < chain.length; e++) if (chain[e].k === "add" && chain[e].s) at.set(chain[e].s!, e);
    const order = this.roster.map(([key]) => key).sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    this.admissionCache = { top, order };
    return order;
  }
  private admissionCache?: { top: GroupCommit; order: string[] };
  get isAdmin(): boolean { return this.admin === this.myKey && this.state.status === "active"; }
  get status(): GroupStatus { return this.state.status; }
  /** Members other than me, in the current roster. */
  get others(): string[] { return this.roster.map(([k]) => k).filter(k => k !== this.myKey); }
  /**
   * Whether `key` could read message `messageId` (`<s>:<e>:<n>`) and still can: in the roster now, and in the roster of
   * its epoch, or of an epoch it was said again under (its author was behind, `resealBehind`): `arrived`, the one its
   * copy reached this device under, or, for a message of mine, one I said it again under. That member read it under its
   * first id. Decided by the epochs a frame was sealed under, never by comparing two devices' clocks. A holder serves a
   * group file only to such a member (WISP 503 § Asking).
   */
  couldRead(key: string, messageId: string, arrived?: number): boolean {
    const ref = meshMessageRef(messageId);
    const then = ref && this.state.chain[ref.e];
    if (!ref || !then || !rosterHas(this.roster, key)) return false;
    if (rosterHas(then.m, key)) return true;
    const again = ref.s === this.myKey ? this.state.sent.filter(f => f.o?.e === ref.e && f.o.n === ref.n).map(f => f.e) : [];
    if (arrived !== undefined && arrived > ref.e) again.push(arrived);
    return again.some(e => rosterHas(this.state.chain[e]?.m ?? [], key));
  }
  role(key: string): GroupRole | undefined { return this.roster.find(([k]) => k === key)?.[1]; }
  /** The group's picture, if it has one. */
  get picture(): string | undefined { return groupMetaPicture(this.state.meta); }
  /** Whom the admin pinned as hubs and excluded (WISP 902 · Group Mesh § Hubs), from the group's metadata. */
  get hubPolicy(): MeshHubPolicy {
    // Parsed once per statement: the body may hold a picture of 40,000 characters, and views ask for this per member.
    const meta = this.state.meta;
    if (!this.policyOf || this.policyOf.sig !== meta?.sig) this.policyOf = { sig: meta?.sig, policy: (meta && parseGroupMetaBody(meta.body)?.hubs) || NO_HUB_POLICY };
    return this.policyOf.policy;
  }
  private policyOf: { sig: string | undefined; policy: MeshHubPolicy } | undefined;
  /** The current epoch's rendezvous secret (its beacon and lobbies), once its secret is here. */
  get rendezvous(): string | undefined {
    const secret = this.secret(this.epoch);
    return secret && meshRendezvous(secret, this.id, this.epoch);
  }
  private now(): number { return this.hooks.clock?.() ?? Date.now(); }
  /** Epochs whose messages this member can still read. */
  get readableEpochs(): number[] { return Object.keys(this.state.secrets).map(Number).sort((a, b) => a - b); }
  /**
   * A frame signed with my own key that I did not send here: another copy of this profile sent it (a restored backup, a
   * device that took over while this one was away, WISP 06). It is not shown, as before; but my counter goes above it
   * in this epoch, so what I send next is not dropped by the others as already seen.
   */
  private async ownFrame(raw: GroupMessageFrame): Promise<void> {
    if (raw.e !== this.epoch) return;
    const current = this.state.seqEpoch === raw.e ? this.state.seq : 0;
    // A number past every floor a copy may have (`OWN_FRAME_LIMIT`) is not taken: the counter must fit in 32 bits.
    if (raw.n < current || raw.n >= OWN_FRAME_LIMIT) return;
    try { if (!verify(fromBase64Url(raw.sig), messageSigned(raw), publicKeyFromZ32(raw.s))) return; } catch { return; }
    this.state.seq = raw.n + 1; this.state.seqEpoch = raw.e;
    await this.persist();
  }

  /** `GroupSessionHooks.seqFloor`, as a whole number that is never negative. */
  private seqFloor(): number {
    const floor = this.hooks.seqFloor?.() ?? 0;
    return Number.isSafeInteger(floor) && floor > 0 ? floor : 0;
  }

  /**
   * How many messages, per sender, are known to be missing in the current epoch. `past`: only the numbers above it,
   * for a caller that knows nobody holds the ones up to it any more.
   */
  missing(sender: string, past = -1): number {
    const entry = this.state.seen[sender]?.[this.epoch];
    if (!entry) return 0;
    const lowest = Math.max(0, entry.high - GROUP_LIMITS.window + 1, past + 1);
    return Math.max(0, entry.high - lowest + 1 - (1 + entry.window.filter(n => n >= lowest).length));
  }

  /**
   * The other members some of whose messages below the highest seen never arrived (what a sync names in `miss`), each
   * with a mark that changes when what is missing does: an author answers only from its own last `outlog`, so the rest
   * is for another member to hand on.
   */
  lacking(): Map<string, string> {
    const out = new Map<string, string>();
    for (const sender of new Set([...Object.keys(this.state.seen), ...this.heard.keys(), ...this.refused.keys()])) {
      if (sender === this.myKey || !rosterHas(this.roster, sender)) continue;
      // The numbers themselves: what the author writes next arrives, and changes nothing of what is missing.
      const marks = Object.entries(this.missOf(sender)).map(([e, gaps]) => `${e}:${gaps.join(".")}`);
      if (marks.length) out.set(sender, marks.join(","));
    }
    return out;
  }

  /**
   * What a sync names in `miss` for one sender now: per epoch, the newest `GROUP_LIMITS.miss` numbers that never arrived.
   * And, for an epoch of which none arrived, the newest numbers another member said it has (`heard`): a member back
   * after someone joined, whose author wrote 32 since (all its own answer holds), had nothing below them to ask for.
   * And, first, the oldest of those past the highest seen up to the highest of its frames I refused at its pace
   * (`refused`): its answer brings them oldest first, so what is named changes as they come.
   */
  missOf(sender: string): Record<string, number[]> {
    const out: Record<string, number[]> = {};
    const seen = this.state.seen[sender] ?? {}, refused = this.refused.get(sender);
    for (const e of new Set([...Object.keys(seen), ...[...refused?.keys() ?? []].map(String)])) {
      const entry = seen[e] ?? { high: -1, window: [] }, top = refused?.get(Number(e)) ?? -1;
      const gaps: number[] = [];
      for (let n = entry.high + 1; n <= top && gaps.length < GROUP_LIMITS.miss; n++) gaps.push(n);
      if (entry.high >= 0) gaps.push(...this.gaps(entry).slice(0, GROUP_LIMITS.miss - gaps.length));
      if (gaps.length) out[e] = gaps;
    }
    for (const [e, high] of this.heard.get(sender) ?? []) {
      if (seen[e] || out[e]) continue;
      const numbers: number[] = [];
      for (let n = high; n >= 0 && numbers.length < GROUP_LIMITS.miss; n--) numbers.push(n);
      out[e] = numbers;
    }
    return out;
  }

  /**
   * Whether `member` may hold some of what never reached me from `sender` (`missOf`): it was in one of those epochs.
   * One let in since was not, and a member asks it for them in vain.
   */
  mayHold(member: string, sender: string): boolean {
    return Object.keys(this.missOf(sender)).some(e => { const commit = this.state.chain[Number(e)]; return !commit || rosterHas(commit.m, member); });
  }

  /** What another member's sync says it has of the epochs I was in, can read, and hold nothing of (`heard`). */
  private hear(frame: GroupSyncFrame): void {
    if (!frame.have || typeof frame.have !== "object") return;
    for (const [sender, epochs] of Object.entries(frame.have as Record<string, unknown>)) {
      if (sender === this.myKey || !rosterHas(this.roster, sender) || !epochs || typeof epochs !== "object") continue;
      for (const [key, high] of Object.entries(epochs as Record<string, unknown>)) {
        const e = Number(key), commit = this.state.chain[e];
        if (!Number.isSafeInteger(high) || (high as number) < 0 || (high as number) >= OWN_FRAME_LIMIT || !commit || this.state.seen[sender]?.[e]) continue;
        if (!rosterHas(commit.m, this.myKey) || !rosterHas(commit.m, sender) || !this.secret(e)) continue;
        let byEpoch = this.heard.get(sender);
        if (!byEpoch) this.heard.set(sender, byEpoch = new Map());
        byEpoch.set(e, Math.max(byEpoch.get(e) ?? -1, high as number));
      }
    }
  }

  /** Whether any of `asked` (per epoch, as `missOf` gave them) arrived since: the member asked holds what is missing. */
  filledSince(sender: string, asked: Record<string, number[]>): boolean {
    return Object.entries(asked).some(([e, numbers]) => {
      const entry = this.state.seen[sender]?.[e];
      if (!entry) return false;
      const got = new Set(entry.window);
      return numbers.some(n => got.has(n));
    });
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(run);
    this.queue = operation.then(() => {}, () => {});
    return operation;
  }
  private persist(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    return this.hooks.save(this.copy());
  }
  /**
   * The state as a save takes it: the session goes on changing its own. The chain carries the whole roster at every
   * commit and is never compacted (1.4 ms a deep copy at 271 commits in a group of 31, 0.1 ms for the rest), and a
   * commit on it is signed and never changes: the copy shares the commits, in an array of its own.
   */
  private copy(): GroupState {
    const { chain, ...rest } = this.state;
    return { ...structuredClone(rest), chain: chain.slice() };
  }
  /**
   * A save within `GROUP_LIMITS.saveWithinMs`, for what a received message, commit or secret changes (what was seen,
   * what is kept to hand on, the chain): the state holds the whole hand-on log and chain, and a member back in a busy
   * group wrote all of it once per message, and once per commit.
   * The message itself is stored before (`hooks.message`). An app killed before the save takes those frames again when
   * it syncs: its store has the messages already, and the state then catches up.
   */
  private persistSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      // Between two frames, never in the middle of one being handled.
      void this.serialize(() => this.hooks.save(this.copy())).catch(() => {});
    }, GROUP_LIMITS.saveWithinMs);
  }
  /** Writes what is waiting to be saved now (before a restart, in tests). */
  flush(): Promise<void> { return this.serialize(async () => { if (this.saveTimer) await this.persist(); }); }
  private secret(epoch: number): Uint8Array | undefined {
    const s = this.state.secrets[epoch];
    return s ? fromBase64Url(s) : undefined;
  }
  private requireAdmin(refusal = "Only the admin can change the members of this group"): void {
    if (this.state.status !== "active") throw new Error("You are no longer in this group");
    if (!this.isAdmin) throw new Error(refusal);
  }

  /** What the admin sends a contact over their chat to invite them. */
  inviteFrame(): GroupInviteFrame {
    this.requireAdmin();
    return { t: "group-invite", g: this.id, name: this.name, admin: this.myKey, e: this.epoch, n: this.roster.length };
  }

  /**
   * Admits a member who accepted: a new epoch whose secret goes to everyone in
   * the new roster. Returns the welcome for the newcomer (to send over the
   * contact link) after telling the existing members over their edges.
   */
  admit(memberKey: string, now = Date.now()): Promise<(GroupChainFrame | GroupWelcomeFrame)[]> {
    return this.serialize(async () => {
      this.requireAdmin();
      if (!MEMBER_KEY.test(memberKey) || memberKey === this.myKey) throw new Error("Invalid member key");
      if (rosterHas(this.roster, memberKey)) throw new Error("Already a member");
      // A member key is new for every accept and every join: one the chain named before (removed, or left) is not
      // let in again, as it would be someone else's seat under another name.
      if (this.hadMember(memberKey)) throw new Error("This member key was in the group before");
      const { secret } = await this.commit("add", memberKey, now);
      const sealed = { e: this.epoch, s: sealSecret(memberKey, secret, secretAad(this.id, this.epoch, memberKey)) };
      const pieces = chainPieces(this.state.chain);
      const tail = pieces.pop()!;
      return [...pieces.map((commits): GroupChainFrame => ({ t: "group-chain", g: this.id, commits })),
        { t: "group-welcome", g: this.id, name: this.name, commits: tail, secrets: [sealed] }];
    });
  }

  /**
   * A welcome for a member already in the roster that never got the first one (its chat closed while it was let in):
   * nothing is committed. It carries the secrets of the epochs it was in, from its admission on, sealed to its key.
   */
  rewelcome(memberKey: string): Promise<(GroupChainFrame | GroupWelcomeFrame)[]> {
    return this.serialize(async () => {
      this.requireAdmin();
      if (!rosterHas(this.roster, memberKey) || memberKey === this.myKey || !isZ32Key(memberKey)) throw new Error("Not a member");
      const chain = this.state.chain;
      let admitted = chain.length - 1;
      while (admitted >= 0 && !(chain[admitted].k === "add" && chain[admitted].s === memberKey)) admitted--;
      if (admitted < 0) throw new Error("Not a member");
      const secrets = chain.slice(admitted).filter(c => this.state.secrets[c.e] && rosterHas(c.m, memberKey))
        .map(c => ({ e: c.e, s: sealSecret(memberKey, this.secret(c.e)!, secretAad(this.id, c.e, memberKey)) }));
      const pieces = chainPieces(chain);
      const tail = pieces.pop()!;
      return [...pieces.map((commits): GroupChainFrame => ({ t: "group-chain", g: this.id, commits })),
        { t: "group-welcome", g: this.id, name: this.name, commits: tail, secrets }];
    });
  }

  /** `left`: the member asked to leave (on the admin's chat), and the commit says so (`GroupCommitFrame.left`). */
  remove(memberKey: string, now = Date.now(), { left = false } = {}): Promise<void> {
    return this.serialize(async () => {
      this.requireAdmin();
      if (!rosterHas(this.roster, memberKey) || memberKey === this.myKey) throw new Error("Not a member");
      await this.commit("remove", memberKey, now, left);
      // The admin before me, removed (not leaving, the case `takesOver` is for): what they sign is no longer taken.
      if (!left && memberKey === this.takeover?.from) this.takeover = undefined;
    });
  }

  transferAdmin(memberKey: string, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      this.requireAdmin("Only the admin can hand the admin role over");
      if (!rosterHas(this.roster, memberKey) || memberKey === this.myKey) throw new Error("Not a member");
      await this.commit("role", memberKey, now);
    });
  }

  /** A fresh secret without a membership change: whoever holds the old one and is not a member learns nothing new. */
  rotate(now = Date.now()): Promise<void> {
    return this.serialize(async () => { this.requireAdmin("Only the admin can renew the group's secret"); await this.commit("rotate", undefined, now); });
  }

  private async commit(kind: CommitKind, subject: string | undefined, now: number, left = false): Promise<{ secret: Uint8Array }> {
    if (this.hooks.adminWork?.() === false) throw new Error(GROUP_ADMIN_OFF_ERROR);
    if (this.hooks.adminTurn && !(await this.hooks.adminTurn())) throw engineError("groupTurnUnconfirmed");
    if (this.state.chain.length >= MAX_GROUP_CHAIN) throw new Error("This group has reached its membership history limit. Create a new group.");
    const previous = this.top;
    const roster = expectedRoster(previous.m, kind, this.myKey, subject);
    if (!roster) throw new Error("This change is not allowed");
    // An add or a rotate only while the history, never compacted, keeps room for everyone else to get out after it: a
    // remove each, and a leaving admin hands the role over first (as a community's `keepsRoom`). Without it, people who
    // joined by the link and left filled it, and then nobody could be removed, leave or take the role.
    if ((kind === "add" || kind === "rotate") && this.state.chain.length + 1 + 2 * (roster.length - 1) > MAX_GROUP_CHAIN) {
      throw new Error("This group has reached its membership history limit. Create a new group.");
    }
    const epoch = previous.e + 1;
    const secret = newEpochSecret();
    const draft: Omit<GroupCommit, "sig" | "c"> = { v: 1, g: this.id, e: epoch, p: commitHash(previous), k: kind, m: roster, by: this.myKey, ...(subject ? { s: subject } : {}), ts: now };
    const commit = signCommit({ ...draft, c: confirmationTag(epochKeys(secret, this.id, epoch).confirm, commitUntaggedHash(draft)) }, this.identity.seed);
    const mark = left && kind === "remove" ? toBase64Url(sign(leftSigned(commit), this.identity.seed)) : undefined;
    if (mark) (this.state.leftMarks ??= {})[epoch] = mark;
    this.state.chain.push(commit);
    this.chainMovedAt = this.clock();
    this.state.secrets[epoch] = toBase64Url(secret);
    this.pruneSecrets();
    this.pruneSeen();
    this.pruneRelay();
    this.pruneNames();
    this.state.seq = 0; this.state.seqEpoch = epoch;
    await this.persist();
    // The old roster hears about it, the one removed included (without a secret). A key respelled in its last character
    // could be pinned and added by a build before `MEMBER_KEY` was canonical, and the roster that holds it is in every
    // member's chain: `sealSecret` would throw on it, past the persist above, so it gets no secret instead.
    for (const [key] of previous.m) {
      if (key === this.myKey) continue;
      const member = rosterHas(roster, key) && isZ32Key(key);
      this.hooks.send(key, { t: "group-commit", g: this.id, commit, ...(member ? { secret: sealSecret(key, secret, secretAad(this.id, epoch, key)) } : {}), ...(mark ? { left: mark } : {}) });
    }
    this.hooks.changed();
    return { secret };
  }

  /** Someone removed or gone is not handed on any more, whatever they sent while in the roster (WISP 902 § Catch-up). */
  private pruneRelay(): void {
    if (this.state.relay?.length) this.state.relay = this.state.relay.filter(f => this.handsOn(f.s));
    if (this.onRows?.length) this.onRows = this.onRows.filter(f => this.handsOn(f.s));
    // An author out of the roster edits nothing any more, but its removals stand: a member away when one was said still
    // takes it from me (WISP 902 § Edits). One I carry unread (of an epoch before I was let in) may be one: kept, for the
    // members of that epoch to tell.
    if (this.state.relayEdits?.length) this.state.relayEdits = this.state.relayEdits.filter(f => rosterHas(this.roster, f.s) || this.carriedUnread(f) || this.isRemovalEdit(f));
  }

  /** An edit of an epoch I was not a member of (let in after it): kept and handed on unread (WISP 902 § Edits, "Carried unread"). */
  private carriedUnread(frame: GroupEditFrame): boolean {
    const commit = this.state.chain[frame.e];
    return !!commit && !rosterHas(commit.m, this.myKey);
  }

  /** Whether a kept edit is a removal (WISP 400 § Delete for everyone): its box, under its epoch's key, says `rm`. */
  private isRemovalEdit(frame: GroupEditFrame): boolean {
    const secret = this.secret(frame.e);
    const plain = secret && decryptText(epochKeys(secret, this.id, frame.e).message, editAad(frame), frame.nn, frame.c);
    if (!plain) return false;
    try { return (JSON.parse(plain) as { rm?: unknown } | null)?.rm === true; } catch { return false; }
  }

  /**
   * Another member's edit, kept to hand on: the latest per message. Full (in count or in bytes), the oldest of the author
   * who holds the most of it goes (the one just kept's own on a tie): an author's edits of messages that are not there,
   * which no keeper can tell (a hub cannot even open them), as many as it likes, push out only its own. False: one as
   * new was kept, or this one went.
   */
  private keepEdit(frame: GroupEditFrame): boolean {
    const same = (f: GroupEditFrame) => f.s === frame.s && f.e === frame.e && f.n === frame.n;
    const log = this.state.relayEdits ?? [];
    if (log.some(f => same(f) && f.v >= frame.v)) return false;
    const kept = cleanEdit(frame);
    const next = [...log.filter(f => !same(f)), kept];
    let bytes = next.reduce((sum, f) => sum + f.c.length, 0);
    while (next.length > GROUP_LIMITS.relayEdits || bytes > GROUP_LIMITS.relayEditBytes) {
      const byCount = next.length > GROUP_LIMITS.relayEdits;
      const held = new Map<string, number>();
      for (const f of next) held.set(f.s, (held.get(f.s) ?? 0) + (byCount ? 1 : f.c.length));
      let most = frame.s;
      for (const [author, amount] of held) if (amount > held.get(most)!) most = author;
      bytes -= next.splice(next.findIndex(f => f.s === most), 1)[0].c.length;
    }
    this.state.relayEdits = next;
    return next.includes(kept);
  }

  /** A frame of another member, kept to hand on; the oldest go once the log is full. */
  private keep(frame: GroupMessageFrame): void {
    if (this.onRows) {
      // Taken again after a save that was lost (`persistSoon`): its row, and so this log, has it already.
      const key = frameKey(frame);
      if (this.onRows.some(f => frameKey(f) === key)) return;
      this.onRows.push(frame);
    } else (this.state.relay ??= []).push(frame);
    this.trimRelay();
  }
  /**
   * A frame I cannot read (of an epoch from before I was let in), kept to hand on: in the state, as the app holds no row
   * for it. Full, the oldest of the author who holds the most of the log goes (`trimRelay`), as with edits (`keepEdit`):
   * frames no keeper can read, as many as an answer hands on past the author's pace, push out only the author's own.
   * False: this one went.
   */
  private carry(frame: GroupMessageFrame): boolean {
    (this.state.relay ??= []).push(frame);
    this.trimRelay(frame.s);
    return this.state.relay.includes(frame);
  }
  /** Kept to hand on already, as read or as carried. */
  private holds(frame: GroupMessageFrame): boolean {
    const key = frameKey(frame);
    return this.kept().some(f => frameKey(f) === key);
  }
  /** The frames kept to hand on, oldest first: the state's, then the ones the app holds with its messages. */
  private kept(): GroupMessageFrame[] { return this.onRows ? [...(this.state.relay ?? []), ...this.onRows] : this.state.relay ?? []; }
  /** The oldest go once the log is full; `author` (one carried): the oldest of the author holding the most (it on a tie). */
  private trimRelay(author?: string): void {
    const old = this.state.relay ?? [], rows = this.onRows ?? [];
    let bytes = old.reduce((sum, f) => sum + frameBytes(f), 0) + rows.reduce((sum, f) => sum + frameBytes(f), 0);
    while (old.length + rows.length > GROUP_LIMITS.relay || bytes > GROUP_LIMITS.relayBytes) {
      if (author === undefined) { bytes -= frameBytes((old.length ? old : rows).shift()!); continue; }
      const byCount = old.length + rows.length > GROUP_LIMITS.relay;
      const held = new Map<string, number>();
      for (const f of [...old, ...rows]) held.set(f.s, (held.get(f.s) ?? 0) + (byCount ? 1 : frameBytes(f)));
      let most = author;
      for (const [s, amount] of held) if (amount > held.get(most)!) most = s;
      const from = old.some(f => f.s === most) ? old : rows;
      bytes -= frameBytes(from.splice(from.findIndex(f => f.s === most), 1)[0]);
    }
  }

  private pruneSecrets(): void {
    const epochs = Object.keys(this.state.secrets).map(Number).sort((a, b) => a - b);
    for (const e of epochs.slice(0, Math.max(0, epochs.length - GROUP_LIMITS.secrets))) delete this.state.secrets[e];
  }

  /** Someone out of the roster is named by no record of theirs, mine as the admin's: let in again, theirs start over. */
  private pruneNames(): void {
    for (const key of Object.keys(this.state.names ?? {})) if (!rosterHas(this.roster, key)) delete this.state.names![key];
  }

  /**
   * Leaves: my secrets go now; the admin removes me from the roster when it hears. `pick`: whom an admin with other
   * members hands the role to first, in the same turn. The role can reach me while my leave is under way (a hand-over
   * said at the same moment, agents#2890): without it the leave is refused, and the role would end with me.
   */
  leave(pick?: () => string | undefined): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return;
      if (this.isAdmin && this.others.length) {
        const next = pick?.();
        if (!next || next === this.myKey || !rosterHas(this.roster, next)) throw new Error("Make someone else the admin before leaving");
        await this.commit("role", next, Date.now());
      }
      const admin = this.admin;
      this.out("left", "You left this group");
      await this.persist();
      if (admin && admin !== this.myKey) this.hooks.send(admin, { t: "group-leave", g: this.id });
      this.hooks.changed();
    });
  }

  /**
   * After I left (WISP 902 § Admission and departure, "A role that reaches a leave"): the next commit of my chain, by the
   * admin of its tip, that keeps me in the roster. Kept, without its secret, so that my leave follows the role to whoever
   * holds it now, and a role that names me goes on (`handOnAfterLeave`). True when taken. The commit that takes me out
   * is the end of the leave, which the engine reads itself.
   */
  followAfterLeave(raw: unknown): Promise<boolean> {
    return this.serialize(async () => {
      if (this.state.status !== "left" || !raw || typeof raw !== "object") return false;
      const frame = raw as Record<string, unknown>;
      if (frame.t !== "group-commit" || frame.g !== this.id) return false;
      const result = verifyCommit(frame.commit, this.top, this.id);
      if ("error" in result || !rosterHas(result.commit.m, this.myKey)) return false;
      this.state.chain.push(result.commit);
      this.chainMovedAt = this.clock();
      this.takeLeftMark(result.commit, frame.left);
      await this.persist();
      return true;
    });
  }

  /**
   * After I left, a chain that names me the admin (a hand-over that crossed my leave): the role goes on to
   * `pick(<the member who handed it to me>)` with a `role` commit of mine, as an admin's leave hands it. Its secret is
   * sealed to the members as any commit's, and not kept: I am gone. True when it went.
   */
  handOnAfterLeave(pick: (by: string) => string | undefined, now = Date.now()): Promise<boolean> {
    return this.serialize(async () => {
      if (this.state.status !== "left" || this.admin !== this.myKey) return false;
      const next = pick(this.top.by);
      if (!next || next === this.myKey || !rosterHas(this.roster, next)) return false;
      try { await this.commit("role", next, now); }
      finally { this.state.secrets = {}; }
      await this.persist();
      return true;
    });
  }

  /** Told out of band (the admin's contact chat) that I was removed, before or instead of the commit. */
  markRemoved(): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return;
      this.out("removed", "You were removed from this group");
      await this.persist();
      this.hooks.changed();
    });
  }

  private out(status: GroupStatus, reason: string): void {
    this.state.status = status;
    this.state.statusReason = reason;
    this.state.secrets = {};
    this.state.sent = [];
    delete this.state.owed;
    delete this.state.unsaid;
    this.state.relay = [];
    if (this.onRows) this.onRows = [];
    this.state.relayEdits = [];
    this.state.alone = [];
    this.waiting = []; this.waitingBytes = 0; this.pendingCommits.clear();
    this.nameKept();
  }

  /**
   * Out of the group: a name an edge took away a moment before comes back, as the history I keep still shows it. The
   * edge the admin kept to tell me I was removed says no name as it opens, just before the commit that removed me.
   */
  private nameKept(): void {
    const now = this.now();
    for (const [key, { nick, at }] of this.unnamed) if (now - at <= UNNAMED_KEPT_MS && !this.state.nicks[key]) this.state.nicks[key] = nick;
    this.unnamed.clear();
  }

  /**
   * Encrypts and signs a text, keeps it for catch-up and sends it to every other member. `mentions`: places of the
   * text that name members (everyone: the admin only); what does not hold is left out. `reply`: the message it
   * answers, sealed apart from the text (`r`) like the mentions, so an older app still reads the text. `forwarded`: the
   * hop count of a forwarded text (`f`, WISP 902 § Forwards). `card`: a status card, checked by the caller, sealed in a
   * box of its own (`sc`, WISP 405 · Status Cards); the text is its fallback. `file`: a file or voice message the text
   * announces (`fl`, WISP 503 · Group Files), its description checked by the caller; the text is its caption, or the
   * line an older app shows.
   */
  sendText(text: string, now = Date.now(), mentions: readonly GroupMention[] = [], reply?: WireReply, forwarded?: number, card?: StatusCard, file?: GroupFileMeta): Promise<{ id: string } | { error: string }> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return { error: this.state.statusReason ?? "You are no longer in this group" };
      const trimmed = text.trim();
      if (!trimmed) return { error: "Nothing to send" };
      if (utf8Encode(trimmed).length > GROUP_LIMITS.textBytes) return { error: "Message exceeds 16 KiB" };
      const described = file === undefined ? undefined : readGroupFileMeta(file);
      if (file !== undefined && !described) return { error: "That file cannot go to a group" };
      const epoch = this.epoch;
      if (!this.secret(epoch)) return { error: "This epoch's key has not arrived yet. Wait for a member to catch you up." };
      // A text an app killed mid-send left saved but not stored or said goes first, in its place.
      await this.sayUnsaid();
      const n = this.nextSeq(epoch);
      const named = validMentions(wireMentions(mentions), trimmed, this.isAdmin);
      const answers = reply && readReply(wireReply(reply), groupReplyAuthor);
      const fw = readForwarded(forwarded) ? forwarded : undefined;
      const frame = this.seal(epoch, n, now, trimmed, { mentions: named, reply: answers || undefined, forwarded: fw, card, file: described ?? undefined });
      this.logOwn(frame);
      const id = groupMessageId(this.myKey, epoch, n);
      // The counter and the frame are saved before the row is stored: an app killed after the row but before the save
      // gave the next text this same number, and its members held another text under the id the row has. Until the row
      // is stored and the frame said, the number is `unsaid`, and an app opened again does both (`resume`).
      this.state.unsaid = [...(this.state.unsaid ?? []), ownKey(frame)];
      const unsend = async (free: boolean) => {
        this.state.sent = this.state.sent.filter(f => f !== frame);
        this.overPace.delete(ownKey(frame));
        this.state.unsaid = (this.state.unsaid ?? []).filter(key => key !== ownKey(frame));
        if (free && this.state.seqEpoch === epoch && this.state.seq === n + 1) this.state.seq = n;
        await this.persist().catch(() => {});
      };
      // Not saved: nothing holds this number, and it is free again.
      try { await this.persist(); } catch (error) { await unsend(true); throw error; }
      try {
        await this.hooks.message({ id, sender: this.myKey, epoch, seq: n, timestamp: now, text: trimmed, ...(named.length ? { mentions: named } : {}), ...(answers ? { reply: answers } : {}), ...(fw ? { forwarded: fw } : {}), ...(card ? { card } : {}), ...(described ? { file: described } : {}) });
      } catch (error) {
        // Never said, so not sent; but the app may have stored the row before it failed, so its number is not given again.
        await unsend(false);
        throw error;
      }
      this.state.unsaid = this.state.unsaid.filter(key => key !== ownKey(frame));
      // Said once more after a kill before this save: members take a frame they hold as already seen.
      this.persistSoon();
      await this.say(frame, true);
      return { id };
    });
  }

  /**
   * Stores and says what an app killed mid-send left `unsaid`: its counter and frame were saved, its row or its sending
   * may not have happened. A row stored already is not stored twice (the app's store takes one row per id), a frame
   * that went already is taken by the members as one they hold. The engine calls this on each tick; a send does first.
   */
  resume(): Promise<void> {
    if (!this.state.unsaid?.length) return Promise.resolve();
    return this.serialize(() => this.sayUnsaid());
  }

  private async sayUnsaid(): Promise<void> {
    for (const key of [...this.state.unsaid ?? []]) {
      const frame = this.state.status === "active" ? this.state.sent.find(f => ownKey(f) === key) : undefined;
      const row = frame && !this.isRemoved(frame) ? this.ownRow(frame) : undefined;
      // Stored before it leaves the list: a store that fails keeps it there, for the next tick.
      if (row) { try { await this.hooks.message(row); } catch { return; } }
      this.state.unsaid = (this.state.unsaid ?? []).filter(k => k !== key);
      if (frame && row) await this.say(frame); else await this.persist();
    }
  }

  /** The row of one of my own frames, as `sendText` stored it, opened from the frame. */
  private ownRow(f: GroupMessageFrame): GroupIncomingMessage | undefined {
    const secret = this.secret(f.e), commit = this.state.chain[f.e];
    if (!secret || !commit) return undefined;
    const key = epochKeys(secret, this.id, f.e).message;
    const text = decryptText(key, messageAad(f), f.nn, f.c);
    if (text === null) return undefined;
    const mentions = this.openMentions(key, f, text, rosterAdmin(commit.m) === this.myKey);
    const reply = this.openReply(key, f), forwarded = readForwarded(f.f) ? f.f : undefined, card = this.openCard(key, f), file = this.openFile(key, f);
    return { id: groupMessageId(this.myKey, f.e, f.n), sender: this.myKey, epoch: f.e, seq: f.n, timestamp: f.ts, text, ...(mentions.length ? { mentions } : {}),
      ...(reply ? { reply } : {}), ...(forwarded ? { forwarded } : {}), ...(card ? { card } : {}), ...(file ? { file } : {}) };
  }

  /**
   * The highest number of mine, per epoch, among the rows the app stored (`GroupIncomingMessage.seq` of my own): my
   * counter goes above them, so a row left by an older app killed mid-send never shares its id with a new text. Kept
   * with the state (`GroupState.rowHigh`): a later start need not read them again (`rowsRead`).
   */
  ownRows(rows: Iterable<{ epoch: number; seq: number }>): void {
    for (const { epoch, seq } of rows) {
      if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq) || seq < 0 || seq >= OWN_FRAME_LIMIT) continue;
      if (seq > (this.rowHigh.get(epoch) ?? -1)) this.rowHigh.set(epoch, seq);
    }
    const high = Object.fromEntries(this.rowHigh);
    if (JSON.stringify(high) === JSON.stringify(this.state.rowHigh)) return;
    this.state.rowHigh = high;
    this.persistSoon();
  }
  private readonly rowHigh = new Map<number, number>();
  /** Whether my stored rows were read once already (`ownRows`), and what they hold is kept with the state. */
  get rowsRead(): boolean { return !!this.state.rowHigh; }

  /** My next sequence number in `epoch`: the running counter in the current one, past every frame of mine I keep in an older one. */
  private nextSeq(epoch: number): number {
    const stored = (this.rowHigh.get(epoch) ?? -1) + 1;
    if (epoch !== this.epoch) {
      // An older epoch (a frame said again, `resealBehind`): above what I said there that I still keep, and the floor.
      const mine = this.state.sent.filter(f => f.e === epoch).map(f => f.n + 1);
      return Math.max(this.seqFloor(), this.state.seqEpoch === epoch ? this.state.seq : 0, stored, ...mine);
    }
    if (this.state.seqEpoch !== epoch) { this.state.seq = 0; this.state.seqEpoch = epoch; }
    // Every epoch starts at the floor, not at 0, and a floor raised under a running epoch counts at once.
    const n = Math.max(this.state.seq, this.seqFloor(), stored);
    this.state.seq = n + 1;
    return n;
  }

  /** A text sealed and signed as my frame `n` of `epoch`, with its boxes; `o`: where it was first said (`resealBehind`). */
  private seal(epoch: number, n: number, ts: number, text: string, extra: { mentions?: readonly GroupMention[]; reply?: WireReply; forwarded?: number; card?: StatusCard; file?: GroupFileMeta }, o?: { e: number; n: number }): GroupMessageFrame {
    const header = { g: this.id, e: epoch, s: this.myKey, n, ts };
    const key = epochKeys(this.secret(epoch)!, this.id, epoch).message;
    const { n: nn, c } = encryptText(key, messageAad(header), text);
    const unsigned = { ...header, nn, c };
    const boxes = { ...(extra.mentions?.length ? { m: encryptText(key, mentionsAad(header), JSON.stringify(extra.mentions)) } : {}),
      ...(extra.reply ? { r: encryptText(key, replyAad(header), JSON.stringify(extra.reply)) } : {}), ...(extra.forwarded ? { f: extra.forwarded } : {}),
      ...(extra.card ? { sc: encryptText(key, cardAad(header), JSON.stringify(extra.card)) } : {}),
      ...(extra.file ? { fl: encryptText(key, fileAad(header), JSON.stringify(extra.file)) } : {}), ...(o ? { o } : {}) };
    const nick = sanitizeNick(this.hooks.nick?.());
    const nk = nick === undefined ? undefined : encryptText(key, nickAad(header), nick);
    return { t: "group-msg", ...unsigned, sig: toBase64Url(sign(messageSigned(unsigned), this.identity.seed)), ...boxes,
      xs: toBase64Url(sign(messageSignedWhole({ ...unsigned, ...boxes }), this.identity.seed)),
      ...(nk ? { nk, ns: toBase64Url(sign(nickSigned(header, nk), this.identity.seed)) } : {}) };
  }

  /** Into my bounded log, for members who missed it; one said past the pace members apply goes on to `owed` when it falls out. */
  private logOwn(frame: GroupMessageFrame): void {
    if (!this.ownPace.take(frameBytes(frame), this.now(), false, true)) this.overPace.add(ownKey(frame));
    this.state.sent.push(frame);
    let bytes = this.state.sent.reduce((sum, f) => sum + f.c.length, 0);
    while (this.state.sent.length > GROUP_LIMITS.outlog || bytes > GROUP_LIMITS.outlogBytes) {
      const out = this.state.sent.shift()!;
      bytes -= out.c.length;
      if (this.overPace.delete(ownKey(out))) this.owe(out);
    }
  }

  private owe(frame: GroupMessageFrame): void {
    const owed = [...this.state.owed ?? [], frame];
    let bytes = owed.reduce((sum, f) => sum + f.c.length, 0);
    while (owed.length > GROUP_LIMITS.owed || bytes > GROUP_LIMITS.owedBytes) {
      const gone = owed.shift()!;
      bytes -= gone.c.length;
      this.owedHeld.delete(ownKey(gone));
    }
    this.state.owed = owed;
  }

  /** Drops from `owed` each frame every other member of its epoch has shown, in a sync, that it holds. */
  private owedTaken(from: string, frame: GroupSyncFrame): void {
    if (!this.state.owed?.length) return;
    const holds = heldIn(frame);
    const owed = this.state.owed.filter(f => {
      const key = ownKey(f);
      let held = this.owedHeld.get(key);
      if (holds(f)) { if (!held) this.owedHeld.set(key, held = new Set()); held.add(from); }
      const readers = this.state.chain[f.e]?.m;
      const waits = !!readers && this.others.some(k => rosterHas(readers, k) && !held?.has(k));
      if (!waits) this.owedHeld.delete(key);
      return waits;
    });
    if (owed.length === this.state.owed.length) return;
    this.state.owed = owed;
    this.persistSoon();
  }

  /**
   * My message `id` was deleted for everyone: its frame, and each copy said again, keep their place in my log (`nextSeq`,
   * `couldRead`, the removal's copies) and lose what they said. The log is in the saved state beside the epochs' secrets,
   * so the text stayed readable from the profile until 32 later sends pushed it out (`message delete --purge` promises
   * it leaves the folder). A reply of mine that quotes it keeps its place and its reply, its line sealed again empty
   * and signed whole again (`sig` does not cover the box). A member's frame of it, or quoting it, I kept to hand on goes:
   * I cannot sign theirs, and its author hands it on. Saved soon, as a community's `forget`; `flush` writes it now.
   */
  forget(id: string): void {
    const emptied = (f: GroupMessageFrame): GroupMessageFrame => !f.c ? f : this.messageIdOf(f) === id
      ? { t: f.t, g: f.g, e: f.e, s: f.s, n: f.n, ts: f.ts, nn: "", c: "", sig: "", ...(f.o ? { o: f.o } : {}) } : this.unquoted(f, id);
    // The ones past my log that members may not have taken (`owed`) are in the saved state too.
    const sent = this.state.sent.map(emptied), owed = this.state.owed?.map(emptied);
    const gone = (f: GroupMessageFrame) => this.messageIdOf(f) === id || !!this.quoting(f, id);
    const relay = this.state.relay?.filter(f => !gone(f)), rows = this.onRows?.filter(f => !gone(f));
    if (sent.every((f, i) => f === this.state.sent[i]) && (owed ?? []).every((f, i) => f === this.state.owed![i])
      && relay?.length === this.state.relay?.length && rows?.length === this.onRows?.length) return;
    this.state.sent = sent;
    if (owed) this.state.owed = owed;
    if (relay) this.state.relay = relay;
    if (rows) this.onRows = rows;
    this.persistSoon();
  }
  /** The reply a frame's box holds, when it quotes `id` with a line of it. */
  private quoting(f: GroupMessageFrame, id: string): WireReply | undefined {
    const secret = f.r && this.secret(f.e), reply = secret ? this.openReply(epochKeys(secret, this.id, f.e).message, f) : undefined;
    return reply?.i === id && reply.s ? reply : undefined;
  }
  /** My frame `f` without the line of `id` it quotes (`forget`); `f` itself when it quotes none. */
  private unquoted(f: GroupMessageFrame, id: string): GroupMessageFrame {
    const reply = this.quoting(f, id);
    if (!reply) return f;
    const r = encryptText(epochKeys(this.secret(f.e)!, this.id, f.e).message, replyAad(f), JSON.stringify({ ...reply, s: "" }));
    return { ...f, r, xs: toBase64Url(sign(messageSignedWhole({ ...f, r }), this.identity.seed)) };
  }

  /**
   * Saves, then sends my frame to every other member of its epoch still in the group (`saved`: the caller saved it). One no edge took (none was up:
   * my app just opened) is remembered (`alone`): I may be behind on the chain without knowing, and members let in
   * meanwhile could never open it (`resealBehind`).
   */
  private async say(frame: GroupMessageFrame, saved = false): Promise<void> {
    if (!saved) await this.persist();
    const readers = this.state.chain[frame.e].m;
    const took = this.others.filter(key => rosterHas(readers, key)).map(key => this.hooks.send(key, frame));
    if (!took.length || !took.every(went => went === false)) return;
    const kept = new Set(this.state.sent.map(ownKey));
    this.state.alone = rememberAlone(this.state.alone, ownKey(frame), key => kept.has(key));
    await this.persist();
  }

  /**
   * My frames sealed under an epoch I took for the newest while I was behind (no edge was up, and others were let in
   * meanwhile): the members let in before I said them could never open them. Once my chain is newer than such a
   * frame's, has not moved for `SAID_AGAIN.settledMs` and nothing is missing, each is looked at once: when a member in
   * the roster now, not in the frame's epoch, was let in by an `add` dated no later than the frame, the same text (and
   * boxes, and time) is sealed again with `o` naming the first, under the newest epoch before any `add` dated after the
   * frame. So it reaches those let in before it, never one let in after, and everyone keeps one id for it (replies,
   * edits, reactions); one who read the first does not show it twice. The engine calls this on each tick.
   */
  reseal(): Promise<void> {
    if (!this.state.alone?.length) return Promise.resolve();
    return this.serialize(async () => {
      if (this.state.status !== "active" || this.behind || this.clock() - this.chainMovedAt < SAID_AGAIN.settledMs) return;
      await this.resealBehind();
    });
  }

  /**
   * My own lines to each hub I count on (`hooks.carriers`) that was let in after them, unread by it, once each
   * (`carriedTo`): it carries them to the members of their epochs (WISP 902 § Catch-up, "Carried unread"). A hub's sync
   * comes as our edge opens, often before I count on it, and seldom again. The engine calls this on each tick.
   */
  carryOwn(): Promise<void> {
    const hubs = this.hooks.carriers?.() ?? [];
    if (!hubs.length || !this.state.sent.length) return Promise.resolve();
    return this.serialize(async () => {
      if (this.state.status !== "active") return;
      for (const hub of hubs) {
        if (hub === this.myKey || !rosterHas(this.roster, hub)) continue;
        const owed = this.carriedTo(hub, this.state.sent);
        for (const f of this.state.sent) {
          if (!owed.has(f) || this.isRemoved(f)) continue;
          if (this.hooks.send(hub, f) === false) break;
          const handed = this.linesCarried.get(hub) ?? new Set<string>();
          this.linesCarried.set(hub, handed.add(frameKey(f)));
        }
      }
    });
  }

  /**
   * Something is missing here: the current epoch's secret, a commit ahead of my chain, or the epoch of a member's frames
   * waiting, unless one of that member's waited in vain since my chain last moved (`waitedInVain`).
   */
  private get behind(): boolean {
    this.expireWaiting();
    const member = (w: Waiting<GroupMessageFrame>) => !w.stranger && !((this.waitedInVain.get(w.frame.s) ?? -Infinity) >= this.chainMovedAt);
    return !this.state.secrets[this.epoch] || this.waiting.some(member) || this.pendingCommits.size > 0;
  }

  private async resealBehind(): Promise<void> {
    const alone = new Set(this.state.alone ?? []);
    const looked = new Set<string>();
    for (const f of [...this.state.sent]) {
      // Still the newest I know: nothing says yet whether I was behind.
      if (!alone.has(ownKey(f)) || f.e >= this.epoch) continue;
      looked.add(ownKey(f));
      if (this.isRemoved(f)) continue;
      const target = this.saidAgainEpoch(f);
      if (target === undefined) continue;
      const frame = this.sealAgain(f, target);
      if (!frame) continue;
      this.logOwn(frame);
      await this.say(frame);
    }
    const kept = new Set(this.state.sent.map(ownKey));
    // Looked at once each; one said again that reached nobody is in the list again, by its own key.
    const left = (this.state.alone ?? []).filter(key => kept.has(key) && !looked.has(key));
    if (left.join() === (this.state.alone ?? []).join()) return;
    this.state.alone = left;
    await this.persist();
  }

  /** My frame `f`'s text, boxes and time sealed again under `target`, with `o` naming where it was first said; none when its box does not open. */
  private sealAgain(f: GroupMessageFrame, target: number): GroupMessageFrame | undefined {
    const before = this.state.chain[f.e], key = epochKeys(this.secret(f.e)!, this.id, f.e).message;
    const text = decryptText(key, messageAad(f), f.nn, f.c);
    if (text === null) return undefined;
    const mentions = this.openMentions(key, f, text, rosterAdmin(before.m) === this.myKey);
    return this.seal(target, this.nextSeq(target), f.ts, text, { mentions, reply: this.openReply(key, f), forwarded: readForwarded(f.f) ? f.f : undefined, card: this.openCard(key, f), file: this.openFile(key, f) },
      // Said again once already (I was behind twice): it still names the very first.
      readFirstPlace(f.o, f.e) ?? { e: f.e, n: f.n });
  }

  /**
   * Says my message `messageId` again, when the app asks, to the members in the roster now whom none of its frames
   * reached: those let in after it (WISP 902 § Catch-up, Said again to a newcomer). Only for a line the app still needs
   * them to read, an open escrow proposal (WISP 208 § 4.1): a new member gets no history otherwise. The
   * same text, boxes and time are sealed under the current epoch with `o` naming the first frame, as `resealBehind`
   * does, and sent to those members alone; a member who read the first keeps a copy handed on without showing it twice.
   * A member key is reached once: anyone in the roster of an epoch the message or a copy of it was sealed under is
   * skipped. A member let in again comes with a new key, so it is a newcomer again; at most `SAID_TO_NEWCOMERS` copies
   * per message keep members coming and going from having it said without end.
   * `"sent"`: a copy went out. `"reached"`: nobody new. `"wait"`: the current epoch's key has not arrived yet.
   * `"gone"`: not my message, no longer in my log, deleted for everyone, its epoch's key gone, past the copies, or I am
   * out of the group.
   */
  sayAgainToNewcomers(messageId: string): Promise<"sent" | "reached" | "wait" | "gone"> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return "gone";
      const ref = meshMessageRef(messageId);
      const first = ref && ref.s === this.myKey ? this.state.sent.find(f => f.e === ref.e && f.n === ref.n) : undefined;
      if (!first || first.o || this.isRemoved(first) || !this.secret(first.e)) return "gone";
      const copies = [first, ...this.state.sent.filter(f => f.o && f.o.e === first.e && f.o.n === first.n)];
      const newcomers = this.others.filter(k => !copies.some(c => rosterHas(this.state.chain[c.e]?.m ?? [], k)));
      if (!newcomers.length) return "reached";
      if (copies.length > SAID_TO_NEWCOMERS) return "gone";
      const epoch = this.epoch;
      if (!this.secret(epoch)) return "wait";
      const frame = this.sealAgain(first, epoch);
      if (!frame) return "gone";
      this.logOwn(frame);
      await this.persist();
      // An edge that is down now: the frame is in my log, and the member's catch-up asks for it when the edge opens.
      for (const k of newcomers) this.hooks.send(k, frame);
      return "sent";
    });
  }

  /**
   * The epoch my frame `f` is said again under, or none: the newest after its own, before any `add` dated later than
   * the frame (by the admitting member's clock against mine), when its roster holds a member still in the group that
   * the frame's epoch did not. Its readers were all let in no later than the frame.
   */
  private saidAgainEpoch(f: GroupMessageFrame): number | undefined {
    const first = this.state.chain[f.e];
    if (!first || !this.secret(f.e)) return undefined;
    let target: number | undefined;
    for (let e = f.e + 1; e <= this.epoch; e++) {
      const c = this.state.chain[e];
      if (c.k === "add" && c.ts > f.ts) break;
      target = e;
    }
    if (target === undefined || !this.secret(target)) return undefined;
    const roster = this.state.chain[target].m;
    if (!rosterHas(roster, this.myKey) || !roster.some(([key]) => !rosterHas(first.m, key) && rosterHas(this.roster, key))) return undefined;
    return target;
  }

  /**
   * The message one of my frames (or edits) is: the first frame's id for a frame said again (`o`), else its own. An
   * edit of a copy said again names the copy; its id is the first's too.
   */
  messageIdOf(f: { s: string; e: number; n: number; o?: unknown }): string {
    const first = readFirstPlace(f.o, f.e) ?? (f.s === this.myKey ? this.state.sent.find(x => x.e === f.e && x.n === f.n)?.o : undefined);
    return first ? groupMessageId(f.s, first.e, first.n) : groupMessageId(f.s, f.e, f.n);
  }

  /**
   * Whether an edit of my message `messageId` may mention everyone (WISP 902 § Mentions): I am the group's admin, and
   * was the admin of the message's epoch, which its members check the edit against. An admin who got the role after
   * sending it may not: `sendEdit` seals no `*` for it, and the app refuses such an edit before it keeps or says it.
   */
  editMentionsEveryone(messageId: string): boolean {
    const ref = meshMessageRef(messageId), commit = ref && this.state.chain[ref.e];
    return !!commit && rosterAdmin(commit.m) === this.myKey && this.isAdmin;
  }

  /**
   * Says an edit of one of my messages (WISP 902 § Edits): edit `v`, the whole new text and its mentions, sealed under
   * the key of the message's epoch and signed, to every member of that epoch still in the group, or to `to` alone (an
   * edge that just opened). Someone admitted after the message cannot open it and is not sent it, but a hub I count on
   * (`hooks.carriers`), which carries it on to the members who can. The message's
   * epoch key must still be here: past `GROUP_LIMITS.secrets` epochs a message cannot be edited.
   */
  sendEdit(messageId: string, edit: { v: number; ts: number; text: string; mentions?: readonly GroupMention[]; card?: StatusCard; remove?: boolean }, to?: string): Promise<{ sent: number } | { error: string }> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return { error: this.state.statusReason ?? "You are no longer in this group" };
      const ref = meshMessageRef(messageId);
      const commit = ref && this.state.chain[ref.e];
      if (!ref || ref.s !== this.myKey || !commit || !rosterHas(commit.m, this.myKey)) return { error: "Only your own messages can be edited" };
      if (!(edit.remove ? validRemovalNumber(edit.v) : edit.card ? cardEditNumber(edit.v) : validEditNumber(edit.v))) return { error: "This message was edited too many times" };
      const text = edit.text.trim();
      if (!validEditText(text)) return { error: text ? "Message exceeds 16 KiB" : "An edit cannot be empty" };
      const secret = this.secret(ref.e);
      if (!secret) return { error: "This message is too old to edit: its epoch's key is gone" };
      const named = validMentions(wireMentions(edit.mentions ?? []), text, this.editMentionsEveryone(messageId));
      // A removal (WISP 400 § Delete for everyone) carries its fallback text alone.
      const plain = JSON.stringify(edit.remove ? { text, rm: true } : { text, ...(named.length ? { m: named } : {}), ...(edit.card ? { sc: edit.card } : {}) });
      if (utf8Encode(plain).length > MAX_EDIT_PLAIN) return { error: "Message exceeds 16 KiB" };
      // The message, and each copy of it said again under a later epoch (`resealBehind`): a member let in meanwhile can
      // open only the copy, so it gets the edit of the copy, which it files under the same message.
      const copies = [ref, ...this.state.sent.filter(f => f.o && f.o.e === ref.e && f.o.n === ref.n)];
      const told = new Set<string>();
      // On hubs, the hubs I count on carry it too when they came after the message: unread by them, but most members of
      // its epoch have no edge with me, and those hubs are the only way it reaches them (WISP 902 § Hubs).
      const carriers = this.hooks.carriers?.() ?? [];
      for (const copy of copies) {
        const readers = this.state.chain[copy.e]?.m, key = this.secret(copy.e);
        if (!readers || !key) continue;
        const header = { g: this.id, e: copy.e, s: this.myKey, n: copy.n, v: edit.v, ts: edit.ts };
        const { n: nn, c } = encryptText(epochKeys(key, this.id, copy.e).message, editAad(header), plain);
        const unsigned = { ...header, nn, c };
        const frame: GroupEditFrame = { t: GROUP_EDIT_FRAME, ...unsigned, sig: toBase64Url(sign(editSigned(unsigned), this.identity.seed)) };
        const targets = (to === undefined ? this.others : [to]).filter(k => k !== this.myKey && rosterHas(this.roster, k));
        for (const k of targets.filter(k => !told.has(k) && rosterHas(readers, k))) { this.hooks.send(k, frame); told.add(k); }
        for (const k of targets.filter(k => carriers.includes(k) && !rosterHas(readers, k))) this.hooks.send(k, frame);
      }
      return { sent: told.size };
    });
  }

  /**
   * Whether an edit of my message `messageId` has someone to go to, as `sendEdit` picks them: a member still in the
   * group who can open the message or a copy of it said again, its epoch key still here. Without one (I sent it alone
   * in the group, its readers all left, its key is gone), no member will ever take it.
   */
  editHasReaders(messageId: string): boolean {
    return meshMessageRef(messageId)?.s === this.myKey && messageHasReaders(this.state, messageId, e => !!this.secret(e));
  }


  /**
   * What to tell a member whose edge just opened: where I am, what I have from everyone and what never arrived below
   * that. `ask`: the members whose messages I want this one to hand on, since their own edges to me are down. `to`: the
   * member it goes to, whose frames for a while may be its answer, a catch-up (never `live`).
   */
  syncFrame(ask: readonly string[] = [], to?: string): GroupSyncFrame {
    if (to) this.answering.set(to, this.now() + ANSWER_WINDOW_MS);
    const have: Record<string, Record<string, number>> = {};
    const miss: Record<string, Record<string, number[]>> = {};
    for (const [sender, epochs] of Object.entries(this.state.seen)) {
      have[sender] = {};
      for (const [e, entry] of Object.entries(epochs)) {
        have[sender][e] = entry.high;
        const gaps = this.gaps(entry);
        if (gaps.length) (miss[sender] ??= {})[e] = gaps;
      }
    }
    const wanted = ask.filter(k => k !== this.myKey && rosterHas(this.roster, k));
    this.ownName();
    return { t: "group-sync", g: this.id, e: this.epoch, h: commitHash(this.top), have, secrets: this.readableEpochs, mt: groupMetaTag(this.state.meta),
      ...(Object.keys(miss).length ? { miss } : {}), ...(wanted.length ? { ask: wanted } : {}), nt: this.namesTag() };
  }

  // -- name records (WISP 902 § Messages, "The name record") -----------------

  /** Which name records I hold, of members in the roster: a sync whose tag differs is answered with them all. */
  private namesTag(): string {
    const held = Object.entries(this.state.names ?? {}).filter(([key]) => rosterHas(this.roster, key)).map(([key, r]) => `${key}.${r.v}`).sort();
    return sha256Hex(utf8Encode(held.join(","))).slice(0, 16);
  }

  /**
   * My name record, signed again when the name my app shares changed since, and once after my counters were raised (WISP
   * 06 § Raised counters): a copy from older state holds the record from before any rename the device it replaces made
   * since, which every other member holds newer. None while my app shares no name.
   */
  private ownName(): GroupNameRecord | undefined {
    const nm = sanitizeNick(this.hooks.nick?.());
    if (this.state.status !== "active" || nm === undefined) return undefined;
    const held = this.state.names?.[this.myKey], floor = this.seqFloor();
    if (held?.nm === nm && (held.nf ?? 0) >= floor) return held;
    const v = Math.max(this.clock(), (held?.v ?? 0) + 1);
    const record = { v, nm, sig: toBase64Url(sign(nameSigned(this.id, this.myKey, v, nm), this.identity.seed)), ...(floor ? { nf: floor } : {}) };
    (this.state.names ??= {})[this.myKey] = record;
    this.persistSoon();
    return record;
  }

  /** `key`'s record sealed under my current epoch, or none. */
  private nameFrameOf(key: string, record: GroupNameRecord): GroupNameFrame | undefined {
    const secret = this.secret(this.epoch);
    if (!secret) return undefined;
    const header = { g: this.id, e: this.epoch, k: key, v: record.v };
    const { n: nn, c } = encryptText(epochKeys(secret, this.id, this.epoch).message, nameAad(header), JSON.stringify({ nm: record.nm, sig: record.sig }));
    return { t: "group-name", ...header, nn, c };
  }

  /** My name record, for an edge that just opened; none while my app shares no name. */
  nameFrame(): GroupNameFrame | undefined {
    const record = this.ownName();
    return record && this.nameFrameOf(this.myKey, record);
  }

  /**
   * On each tick: my name record to every member, once per start and again when the name my app shares changes. Past
   * 16 members most have no edge with me: hubs pass it on, and whoever holds it hands it over at sync.
   */
  sayName(): Promise<void> {
    return this.serialize(async () => {
      const record = this.ownName();
      if (!record || record.v === this.nameSaid) return;
      const frame = this.nameFrameOf(this.myKey, record);
      if (!frame) return;
      this.nameSaid = record.v;
      for (const key of this.others) this.hooks.send(key, frame);
    });
  }

  /** Every record I hold of members in the roster but `to`, sealed under my current epoch, for a sync whose tag differs from mine. */
  private namesFor(to: string, theirTag: unknown): GroupNameFrame[] {
    if (typeof theirTag !== "string") return [];
    this.ownName();
    if (theirTag === this.namesTag()) return [];
    return Object.entries(this.state.names ?? {}).filter(([key]) => key !== to && rosterHas(this.roster, key))
      .map(([key, record]) => this.nameFrameOf(key, record)).filter((f): f is GroupNameFrame => !!f);
  }

  /**
   * A member's name record, from its edge or handed on: taken when it is newer than the one I hold, both the member and
   * whoever handed it are in the roster, its box opens and the member's signature holds. Its name shows when it is newer
   * than the last one a message or an edge said. A few new ones a minute per member; passed on the first time only.
   */
  private async receiveName(from: string, raw: unknown): Promise<void> {
    const frame = readNameFrame(raw);
    if (!frame || frame.k === this.myKey || !rosterHas(this.roster, from) || !rosterHas(this.roster, frame.k) || frame.e > this.epoch) return;
    if (frame.v <= (this.state.names?.[frame.k]?.v ?? 0)) return;
    const secret = this.secret(frame.e);
    if (!secret) return;
    const plain = decryptText(epochKeys(secret, this.id, frame.e).message, nameAad(frame), frame.nn, frame.c);
    if (plain === null) return;
    let body: { nm?: unknown; sig?: unknown };
    try { body = JSON.parse(plain) as typeof body; } catch { return; }
    if (!body || typeof body !== "object" || typeof body.nm !== "string" || sanitizeNick(body.nm) !== body.nm || !isSignature(body.sig)) return;
    try { if (!verify(fromBase64Url(body.sig), nameSigned(this.id, frame.k, frame.v, body.nm), publicKeyFromZ32(frame.k))) return; } catch { return; }
    // Counted once the member's signature holds: any member can seal a record of another, and one that fails would
    // otherwise take that member's places and keep its own records out.
    let taken = this.namesTaken.get(frame.k);
    if (!taken) this.namesTaken.set(frame.k, taken = new RateWindow(GROUP_LIMITS.namesPerMember, GROUP_LIMITS.syncWindowMs, () => this.clock()));
    if (!taken.take()) return;
    (this.state.names ??= {})[frame.k] = { v: frame.v, nm: body.nm, sig: body.sig };
    if (frame.v > (this.nickAt.get(frame.k) ?? 0)) {
      this.nickAt.set(frame.k, frame.v);
      if (this.state.nicks[frame.k] !== body.nm) { this.state.nicks[frame.k] = body.nm; this.hooks.changed(); }
    }
    this.persistSoon();
    this.took(frame);
  }

  /** Sequence numbers below the highest seen that never arrived, the newest `miss` of them. */
  private gaps(entry: { high: number; window: number[] }): number[] {
    const got = new Set(entry.window), gaps: number[] = [];
    for (let n = entry.high - 1; n >= Math.max(0, entry.high - GROUP_LIMITS.window + 1) && gaps.length < GROUP_LIMITS.miss; n--) if (!got.has(n)) gaps.push(n);
    return gaps;
  }

  setNick(key: string, nick: string | undefined): Promise<void> {
    return this.serialize(async () => {
      const clean = sanitizeNick(nick);
      // Out of the group, an edge's empty name drops nothing: one kept to tell me I was removed says no name to someone
      // out of the roster, and the history I keep is still theirs.
      if (!clean && this.state.status !== "active") return;
      // Said now on an edge: a message written before it no longer names the member (`heardName`).
      this.nickAt.set(key, this.now());
      const was = this.state.nicks[key];
      if ((was ?? undefined) === clean) return;
      if (clean) this.state.nicks[key] = clean; else delete this.state.nicks[key];
      if (!clean && was) this.unnamed.set(key, { nick: was, at: this.now() }); else this.unnamed.delete(key);
      // Another member's name comes over its edge as often as it likes: saved within the wait, as a message's change.
      if (key === this.myKey) await this.persist(); else this.persistSoon();
      this.hooks.changed();
    });
  }

  /**
   * A frame from an authenticated member over the pairwise edge. Anything malformed or unauthorized is dropped.
   * Resolves to what it took that a hub passes on to its other edges (WISP 902 · Group Mesh § Hubs): each message,
   * edit, commit (without the secret sealed for me: `handOnTo` seals it for each member), metadata statement and signed
   * leave, the first time only, so a flood among hubs stops at every member that already has it; a commit once more when
   * its secret comes after it (`handOnAgain`). Only what its author still in the roster signed.
   */
  handle(from: string, raw: unknown): Promise<GroupEdgeFrame[]> {
    return this.serialize(async () => {
      if (this.state.status !== "active" || !raw || typeof raw !== "object") return [];
      const frame = raw as Record<string, unknown>;
      if (frame.g !== this.id) return [];
      this.passOn = [];
      try {
        switch (frame.t) {
          case "group-msg": await this.receiveMessage(from, raw); break;
          case GROUP_EDIT_FRAME: await this.receiveEdit(from, raw); break;
          case "group-commit": await this.receiveCommit(from, raw as GroupCommitFrame); break;
          case "group-sync": await this.receiveSync(from, raw as GroupSyncFrame); break;
          case "group-secrets": await this.receiveSecrets(raw as GroupSecretsFrame); break;
          case "group-meta": await this.receiveMeta(from, raw); break;
          case "group-bye": await this.receiveBye(from, raw); break;
          case "group-name": await this.receiveName(from, raw); break;
          case "group-leave": if (this.isAdmin && this.hooks.adminWork?.() !== false && rosterHas(this.roster, from) && from !== this.myKey) await this.commitUnlessTurnUnconfirmed("remove", from, true); break;
        }
        // Removed, the last thing a hub passes on is the commit that says so: it may be the only way the others hear it.
        return this.state.status === "active" ? this.passOn : this.state.status === "removed" ? this.passOn.filter(f => f.t === "group-commit") : [];
      } finally { this.passOn = null; }
    });
  }

  /** Taken for the first time: a hub passes it on (see `handle`). */
  private took(frame: GroupEdgeFrame): void { this.passOn?.push(frame); }

  /**
   * The secret of my top epoch came after its commit, which I handed on without it: the commit goes on once more, now
   * with it (`handOnTo`), to the members who took it from me and asked me in vain. Once per epoch, as a secret is taken once.
   */
  private handOnAgain(epoch: number): void {
    if (epoch !== this.epoch || this.state.status !== "active") return;
    const commit = this.state.chain[epoch], left = this.state.leftMarks?.[epoch];
    this.took({ t: "group-commit", g: this.id, commit, ...(left ? { left } : {}) });
  }

  /**
   * A frame I took, as a hub passes it on to `to` (WISP 902 · Group Mesh § Hubs): a commit with its epoch's secret sealed
   * for `to` when `to` is in that roster and I hold the secret, as a sync answer has it, so a member need not ask for it;
   * anything else as it is.
   */
  handOnTo(to: string, frame: GroupEdgeFrame): GroupEdgeFrame {
    if (frame.t !== "group-commit" || !isZ32Key(to)) return frame;
    const e = frame.commit.e, commit = this.state.chain[e], secret = this.secret(e);
    if (!secret || !commit || commitHash(commit) !== commitHash(frame.commit) || !rosterHas(commit.m, to)) return frame;
    return { ...frame, secret: sealSecret(to, secret, secretAad(this.id, e, to)) };
  }

  /**
   * My leave, signed, for the members to carry to the admin (see `GroupByeFrame`). Made while I am still a member: `leave`
   * forgets everything but my key.
   */
  byeFrame(now = Date.now()): GroupByeFrame {
    const unsigned = { g: this.id, k: this.myKey, e: this.epoch, ts: now };
    return { t: "group-bye", ...unsigned, sig: toBase64Url(sign(byeSigned(unsigned), this.identity.seed)) };
  }

  /** My signature on a reaction of mine, beside its wire fields (older apps read only those). */
  signReaction(reaction: WireReaction): { k: string; sig: string } {
    return { k: this.myKey, sig: toBase64Url(sign(reactionSigned(this.id, reaction), this.identity.seed)) };
  }

  /**
   * A reaction signed by a member still in the roster (not me), with the member and the reaction, or null: what a hub
   * passes on, and what a member takes from a hub.
   */
  signedReaction(raw: unknown): { member: string; reaction: WireReaction; frame: GroupReactedFrame } | null {
    if (this.state.status !== "active" || !raw || typeof raw !== "object") return null;
    const f = raw as Record<string, unknown>, reaction = readReaction(f);
    if (!reaction || f.g !== this.id || typeof f.k !== "string" || !MEMBER_KEY.test(f.k) || f.k === this.myKey || !rosterHas(this.roster, f.k)) return null;
    if (typeof f.sig !== "string" || f.sig.length !== 86 || !B64.test(f.sig)) return null;
    try { if (!verify(fromBase64Url(f.sig), reactionSigned(this.id, reaction), publicKeyFromZ32(f.k))) return null; } catch { return null; }
    return { member: f.k, reaction, frame: { t: GROUP_REACTED_FRAME, g: this.id, k: f.k, ...reaction, sig: f.sig } };
  }

  /** My pin, signed, as it goes over every edge. */
  pinFrame(pin: WirePin): GroupPinFrame {
    return { t: GROUP_PIN_FRAME, g: this.id, id: pin.id, n: pin.n, k: this.myKey, sig: toBase64Url(sign(pinSigned(this.id, pin), this.identity.seed)) };
  }

  /** A pin signed by a member still in the roster (me too: it may come back through another member), or null. */
  signedPin(raw: unknown): { member: string; pin: WirePin; frame: GroupPinFrame } | null {
    if (this.state.status !== "active" || !raw || typeof raw !== "object") return null;
    const f = raw as Record<string, unknown>, pin = readPin(f);
    if (!pin || f.g !== this.id || typeof f.k !== "string" || !MEMBER_KEY.test(f.k) || !rosterHas(this.roster, f.k)) return null;
    if (typeof f.sig !== "string" || f.sig.length !== 86 || !B64.test(f.sig)) return null;
    try { if (!verify(fromBase64Url(f.sig), pinSigned(this.id, pin), publicKeyFromZ32(f.k))) return null; } catch { return null; }
    return { member: f.k, pin, frame: { t: GROUP_PIN_FRAME, g: this.id, id: pin.id, n: pin.n, k: f.k, sig: f.sig } };
  }

  /** A signed leave: the admin removes its member; anyone else passes it on while that member is in the roster. */
  private async receiveBye(from: string, raw: unknown): Promise<void> {
    const f = raw as Record<string, unknown>;
    if (typeof f.k !== "string" || !MEMBER_KEY.test(f.k) || f.k === this.myKey || !rosterHas(this.roster, f.k) || !rosterHas(this.roster, from) ||
      !Number.isSafeInteger(f.e) || (f.e as number) < 0 || !Number.isSafeInteger(f.ts) || (f.ts as number) <= 0 || typeof f.sig !== "string" || f.sig.length !== 86 || !B64.test(f.sig)) return;
    const bye = { t: "group-bye" as const, g: this.id, k: f.k, e: f.e as number, ts: f.ts as number, sig: f.sig };
    try { if (!verify(fromBase64Url(bye.sig), byeSigned(bye), publicKeyFromZ32(bye.k))) return; } catch { return; }
    // Signed before the member was last admitted: a leave from before it came back, which anyone who passed it on kept.
    if (bye.e < this.admittedAt(bye.k)) return;
    // An admin whose admin work is off on this device passes the leave on, as a member does: it commits nothing.
    if (this.isAdmin && this.hooks.adminWork?.() !== false && (await this.commitUnlessTurnUnconfirmed("remove", bye.k, true))) return;
    // Passed on the first time only, so it does not go round the hubs while the admin is away; again only from its
    // member, who says it on every edge to a hub that opens until the admin hears it.
    if (from !== bye.k && this.byesPassed.get(bye.k)?.sig === bye.sig) return;
    this.byesPassed.set(bye.k, bye);
    this.took(bye);
  }

  /**
   * The signed leaves I passed on whose members are still in the roster: the admin was away when they went round, so
   * they are handed to it again when its edge opens. One goes with the commit that removes its member.
   */
  byesHeld(): GroupByeFrame[] {
    const held: GroupByeFrame[] = [];
    for (const [key, bye] of this.byesPassed) {
      if (rosterHas(this.roster, key) && bye.e >= this.admittedAt(key)) held.push(bye);
      else this.byesPassed.delete(key);
    }
    return held;
  }

  /**
   * As the admin, a `remove` marked `left` for each signed leave I kept (`byesHeld`) as a member: a member passed it to
   * me while the admin before me was away, or had left. Stops at the first not made (no fresh turn read, or a refusal):
   * those stay held, as a member's.
   */
  private async commitByesHeld(): Promise<void> {
    if (!this.isAdmin || this.hooks.adminWork?.() === false) return;
    for (const bye of this.byesHeld()) {
      try { if (!(await this.commitUnlessTurnUnconfirmed("remove", bye.k, true))) return; } catch { return; }
      this.byesPassed.delete(bye.k);
      this.byesCommitted.push({ k: bye.k, e: this.epoch });
    }
  }

  /**
   * The members I took out on the signed leaves I kept when the role came to me (`commitByesHeld`), since last asked:
   * their leave may still be following the role to me, and their tombstone goes only on a commit of mine.
   */
  takeByesCommitted(): { k: string; e: number }[] {
    const taken = this.byesCommitted;
    this.byesCommitted = [];
    return taken;
  }

  /** The epoch of the commit that last admitted `key` (0 for the creator, whom no commit admits). */
  private admittedAt(key: string): number {
    const chain = this.state.chain;
    for (let e = chain.length - 1; e > 0; e--) if (chain[e].k === "add" && chain[e].s === key) return e;
    return 0;
  }

  /**
   * An automatic commit (a member's leave): made, or not made when no fresh turn read says this device is the active
   * one (`adminTurn`). Then false, and the caller goes on as a member would. Any other refusal is thrown as before.
   */
  private async commitUnlessTurnUnconfirmed(kind: CommitKind, subject: string, left = false): Promise<boolean> {
    try { await this.commit(kind, subject, Date.now(), left); return true; }
    catch (error) { if (error instanceof EngineError && error.engineCode === "groupTurnUnconfirmed") return false; throw error; }
  }

  /**
   * A message, from its author's edge or handed on by another member. Handed on, it is taken only while both are in
   * the roster (someone removed or gone is neither heard from nor handed on, #300, `handsOn`), and its boxes only with
   * the author's `xs`.
   */
  private async receiveMessage(from: string, raw: unknown, waited = false): Promise<void> {
    if (!isMessageFrame(raw)) return;
    if (raw.s === this.myKey) { await this.ownFrame(raw); return; }
    const relayed = raw.s !== from;
    const now = this.now(), answer = (this.answering.get(from) ?? 0) > now;
    if (relayed && (!rosterHas(this.roster, from) || !this.handsOn(raw.s))) return;
    // One I took whole already (markSeen) is dropped, signed or not, before its signature costs a check: in a mesh, every
    // member a member back hears from hands it on. A copy taken stripped is not seen yet, and goes on to be checked.
    if (this.isDuplicate(raw)) return;
    // Signed by its author before it may wait, so a frame no member wrote never takes the place of one that was. Handed
    // on with the author's `xs` holding, it is the author's whole frame: `xs` signs everything `sig` does and more
    // (`messageSignedWhole`), so `sig` is not checked as well. Two checks per message were half of a catch-up's
    // signature time, ~0.19 s of 256 messages at 1x CPU, ~1.1 s at 6x (agents#1656). No `xs`, or one that fails: `sig`.
    const signedWhole = relayed && this.wholeSigned(raw);
    if (!signedWhole && !verify(fromBase64Url(raw.sig), messageSigned(raw), publicKeyFromZ32(raw.s))) return;
    // A frame of the answer keeps it open (it goes a slice at a time); a copy I hold already, or one no member signed, not.
    if (answer) this.answering.set(from, now + ANSWER_WINDOW_MS);
    if (raw.e > this.epoch) { this.park(from, raw); return; }
    // Its replay window is gone (markSeen), even if a sparse set of secrets still holds its secret.
    if (raw.e < this.epoch - GROUP_LIMITS.secrets) return;
    const commit = this.state.chain[raw.e];
    // Not from a member of that epoch: nothing to read, nothing to ask for.
    if (!commit || !rosterHas(commit.m, raw.s)) return;
    // From before I was one (a hub let in after the message): nothing to read either, but the author's whole signed
    // frame for the members who can, kept and passed on as is while the author is in the roster. Hubs change, and a line
    // said while none was up reaches most members only through whoever is a hub now (WISP 902 § Catch-up, "Carried unread").
    // At its author's pace too (below), once it is new here (another hub's copy costs nothing); one not taken is dropped,
    // as an edit is: I name nothing of an epoch I cannot read in a sync.
    if (!rosterHas(commit.m, this.myKey)) {
      if ((!relayed || signedWhole) && this.handsOn(raw.s) && !this.holds(raw)
        && this.paced(this.messagePace, raw.s, frameBytes(raw), relayed && (answer || waited)) && this.carry(clean(raw))) { this.persistSoon(); this.took(clean(raw)); }
      return;
    }
    // Whole: from its author's own edge, or handed on with the author's signature over every field. Anything else a
    // member handing it on may have stripped (the mentions, the reply, the hop count): its text is shown, but it is
    // neither seen nor kept nor handed on, so a sync still asks for it and a whole copy completes it.
    const own = groupMessageId(raw.s, raw.e, raw.n);
    const whole = !relayed || signedWhole;
    if (!whole) {
      if (this.provisional.has(own)) return;
      delete raw.m; delete raw.r; delete raw.f; delete raw.sc; delete raw.fl; delete raw.o; delete raw.xs;
    }
    // At its author's pace, once it is known to be theirs; handed on in an answer to my sync, one catch-up past it.
    if (!this.paced(this.messagePace, raw.s, frameBytes(raw), relayed && (answer || waited))) {
      let byEpoch = this.refused.get(raw.s);
      if (!byEpoch) this.refused.set(raw.s, byEpoch = new Map());
      byEpoch.set(raw.e, Math.max(byEpoch.get(raw.e) ?? -1, raw.n));
      return;
    }
    // Said again under a later epoch (its author was behind, `resealBehind`): the message it first was, by that one's id.
    const first = raw.o === undefined ? null : readFirstPlace(raw.o, raw.e);
    if (raw.o !== undefined && !first) return;
    const secret = this.secret(raw.e);
    if (!secret) { this.park(from, raw); return; }
    const key = epochKeys(secret, this.id, raw.e).message;
    const text = decryptText(key, messageAad(raw), raw.nn, raw.c);
    if (text === null) return;
    // Saved below with the message, whichever way it goes.
    if (this.heardName(key, raw)) this.hooks.changed();
    // Deleted for everyone (`hooks.removed`): it stays gone here, and is neither kept nor passed on.
    if (this.isRemoved(raw)) { if (whole) { this.markSeen(raw); this.persistSoon(); } return; }
    const firstFrame = first && { ...raw, e: first.e, n: first.n };
    if (firstFrame && rosterHas(this.state.chain[first.e]?.m ?? [], this.myKey) && this.isDuplicate(firstFrame)) {
      // I read the first one: kept and passed on for those who could not, not shown twice.
      await this.hooks.kept?.(groupMessageId(raw.s, first.e, first.n), clean(raw));
      this.markSeen(raw);
      this.keep(clean(raw));
      this.persistSoon();
      if (this.handsOn(raw.s)) this.took(clean(raw));
      return;
    }
    // (Shown already from a copy handed on stripped, under its own id: the whole one completes that one.)
    const id = first && !this.provisional.has(own) ? groupMessageId(raw.s, first.e, first.n) : own;
    // Everyone is named only by the admin of the message's epoch who is the admin still: a member who handed the role on
    // names no one under an epoch from before. A box that does not open is no mentions, not no message.
    const mentions = this.openMentions(key, raw, text, rosterAdmin(commit.m) === raw.s && this.admin === raw.s);
    const reply = this.openReply(key, raw);
    const forwarded = readForwarded(raw.f);
    const card = this.openCard(key, raw);
    const file = this.openFile(key, raw);
    const completes = whole && this.provisional.delete(id);
    // The message is stored whatever its edit does.
    const early = this.earlyEdit(raw, id, first);
    if (early) { try { await this.hooks.edit?.(early); } catch { /* the message still comes */ } }
    await this.hooks.message({ id, sender: raw.s, epoch: raw.e, seq: raw.n, timestamp: raw.ts, text, ...(mentions.length ? { mentions } : {}), ...(reply ? { reply } : {}), ...(forwarded ? { forwarded } : {}), ...(card ? { card } : {}), ...(file ? { file } : {}), ...(completes ? { completes: true as const } : {}), ...(whole ? { frame: clean(raw) } : {}), ...(!relayed && !answer && !waited ? { live: true as const } : {}) });
    if (!whole) {
      this.provisional.add(id);
      if (this.provisional.size > GROUP_LIMITS.provisional) this.provisional.delete(this.provisional.values().next().value!);
      this.state.provisional = [...this.provisional];
      await this.persist();
      return;
    }
    if (completes) this.state.provisional = [...this.provisional];
    this.markSeen(raw);
    // The first one, should it come too (I was in its epoch): a duplicate.
    if (firstFrame && rosterHas(this.state.chain[firstFrame.e]?.m ?? [], this.myKey)) this.markSeen(firstFrame);
    this.keep(clean(raw));
    this.persistSoon();
    // Passed on only while its author is a member: someone removed or gone is not carried for, even for epochs it was in.
    if (this.handsOn(raw.s)) this.took(clean(raw));
  }

  /**
   * An edit of a member's own message, from its author's edge or handed on by another member: believed only while its
   * author is still in the roster (someone removed edits nothing), and the member handing it on too; for an epoch the
   * author and I were both members of, with the author's signature over the whole frame and a box that opens. A removal
   * of an author out of the roster still stands, handed on by a member: it only takes away what the author wrote while
   * in, and a member away when it was said would keep the message for good. One for an epoch or a secret not here yet
   * waits, as a message does. Taken, it is kept to hand on in turn.
   */
  private async receiveEdit(from: string, raw: unknown, waited = false): Promise<void> {
    if (!isEditFrame(raw) || raw.s === this.myKey || !rosterHas(this.roster, from)) return;
    // One I took already, or a later one of its message (another hub's copy: a member on hubs hears each edit from each
    // of them), is dropped before its signature costs a check, as a message I saw is: signed or not, it changes nothing.
    if ((this.state.relayEdits ?? []).some(f => f.s === raw.s && f.e === raw.e && f.n === raw.n && f.v >= raw.v)) return;
    const member = rosterHas(this.roster, raw.s);
    if (!verify(fromBase64Url(raw.sig), editSigned(raw), publicKeyFromZ32(raw.s))) return;
    if (raw.e > this.epoch) { this.parkEdit(from, raw); return; }
    const commit = this.state.chain[raw.e];
    if (!commit || !rosterHas(commit.m, raw.s)) return;
    // At its author's pace (`AuthorPace`), as a message is.
    if (!this.pacedEdit(raw, raw.s !== from && (this.awaitsAnswer(from) || waited))) return;
    // Of an epoch from before I was let in (a hub let in after the message): nothing for me to read, but the author's
    // signed word for the members who can, kept and passed on as is while the author is in the roster. Hubs change, and
    // most members of that epoch reach the author only through whoever is a hub now. An author out of the roster: kept
    // all the same, unread, since it may be a removal (a member hands on only those of a leaver), and handed at catch-up
    // to the members of that epoch, who tell.
    if (!rosterHas(commit.m, this.myKey)) {
      if (this.keepEdit(raw)) { this.persistSoon(); if (member) this.took(cleanEdit(raw)); }
      return;
    }
    const secret = this.secret(raw.e);
    if (!secret) { if (raw.e >= this.epoch - GROUP_LIMITS.secrets) this.parkEdit(from, raw); return; }
    // An edit of a copy said again (its author was behind) is one of the message it first was, as the copy is.
    const copy = this.kept().find(f => f.s === raw.s && f.e === raw.e && f.n === raw.n);
    const first = copy && readFirstPlace(copy.o, copy.e);
    const edit = this.openEdit(raw, commit, secret, member, first ? groupMessageId(raw.s, first.e, first.n) : groupMessageId(raw.s, raw.e, raw.n));
    if (!edit) return;
    await this.hooks.edit?.(edit);
    // Saved within the window, as a message is: a member's burst of edits (of messages that are not there, as many as it
    // signs) was a whole record written for each. The app stored the edit above; lost with a save, the frame comes back
    // in the next catch-up's answer from whoever kept it.
    if (this.keepEdit(raw)) { this.persistSoon(); this.took(cleanEdit(raw)); }
  }

  /**
   * What an edit I can read says, as the app takes it (`hooks.edit`), filed under message `id`. Null when it does not
   * hold: a box that does not open, a text or a number out of bounds, or an edit (not a removal) of an author out of
   * the roster (`member` false).
   */
  private openEdit(raw: GroupEditFrame, commit: GroupCommit, secret: Uint8Array, member: boolean, id: string): GroupIncomingEdit | null {
    const plain = decryptText(epochKeys(secret, this.id, raw.e).message, editAad(raw), raw.nn, raw.c);
    if (plain === null) return null;
    let body: { text?: unknown; m?: unknown; sc?: unknown; rm?: unknown };
    try { body = JSON.parse(plain) as typeof body; } catch { return null; }
    if (!body || typeof body !== "object" || !validEditText(body.text)) return null;
    if (body.rm !== undefined && body.rm !== true) return null;
    const rm = body.rm === true;
    if (!member && !rm) return null;
    if (!rm && !cardEditNumber(raw.v)) return null;
    // A removal (WISP 400 § Delete for everyone) is its fallback text alone: no mentions, no card.
    const k = rm ? [] : validMentions(body.m, body.text, rosterAdmin(commit.m) === raw.s && this.admin === raw.s);
    // A card that does not hold is left out; an edit numbered past a text's bound stands only with one.
    const sc = rm || body.sc === undefined ? undefined : readStatusCard(body.sc);
    if (!rm && !validEditNumber(raw.v) && !sc) return null;
    return { id, sender: raw.s, e: raw.v, ts: raw.ts, m: body.text, ...(k.length ? { k } : {}), ...(sc ? { sc } : {}), ...(rm ? { rm: true as const } : {}) };
  }

  /**
   * A message is about to be handed to the app: the edit of it I took before it came (kept to hand on, `relayEdits`), to
   * hand the app again first. The app held that one a minute at most, and not across a restart (`EditBuffer`), and every
   * later copy of it (its author's resend when an edge opens, a member's catch-up) is dropped here as one taken already:
   * the message would keep its first text for good. Nothing is handed on for it: it was when it was first taken.
   * `first`: the place the message first was, for a copy said again (an edit names either).
   */
  private earlyEdit(raw: GroupMessageFrame, id: string, first: { e: number; n: number } | null): GroupIncomingEdit | null {
    if (!this.hooks.edit || !this.state.relayEdits?.length) return null;
    const of = (f: GroupEditFrame) => f.s === raw.s && ((f.e === raw.e && f.n === raw.n) || (!!first && f.e === first.e && f.n === first.n));
    let early: GroupEditFrame | undefined;
    for (const f of this.state.relayEdits) if (of(f) && (!early || f.v > early.v)) early = f;
    const commit = early && this.state.chain[early.e], secret = early && this.secret(early.e);
    if (!early || !commit || !secret || !rosterHas(commit.m, this.myKey)) return null;
    return this.openEdit(early, commit, secret, rosterHas(this.roster, early.s), id);
  }

  private parkEdit(from: string, frame: GroupEditFrame): void {
    if (frame.e > this.epoch + GROUP_LIMITS.secrets) return;
    this.expireWaiting();
    this.waitingEdits = [...this.waitingEdits.filter(w => !(w.frame.s === frame.s && w.frame.e === frame.e && w.frame.n === frame.n && w.frame.v <= frame.v)),
      { from, frame, at: this.now(), stranger: this.stranger(frame.s) }];
    for (let i; (i = overflow(this.waitingEdits, GROUP_LIMITS.outlog)) >= 0;) this.waitingEdits.splice(i, 1);
    this.ask(from);
  }

  private paced(paces: Map<string, AuthorPace>, author: string, bytes: number, answer: boolean, spend = false): boolean {
    let pace = paces.get(author);
    if (!pace) paces.set(author, pace = new AuthorPace(paces === this.messagePace ? AUTHOR_OWED.messages : AUTHOR_OWED.edits));
    return pace.take(bytes, this.now(), answer, spend);
  }

  /**
   * An edit at its author's pace, with an allowance of its own for those no newer (by the author's signed time) than the
   * newest of the author's I took or hold: a member keeps every edit it was handed and may hand them all on again, and
   * past the log (`relayEdits`) each is one I no longer hold. Spent on the one allowance, they would refuse the author's
   * next edit for as long as that member keeps it up. A newer one spends the other allowance too, so the two together go
   * no faster than one.
   */
  private pacedEdit(raw: GroupEditFrame, answer: boolean): boolean {
    const bytes = raw.c.length + 400;
    let newest = this.newestEdit.get(raw.s) ?? -Infinity;
    for (const f of this.state.relayEdits ?? []) if (f.s === raw.s && f.ts > newest) newest = f.ts;
    if (raw.ts <= newest) return this.paced(this.olderEditPace, raw.s, bytes, answer);
    if (!this.paced(this.editPace, raw.s, bytes, answer)) return false;
    this.paced(this.olderEditPace, raw.s, bytes, answer, true);
    this.newestEdit.set(raw.s, raw.ts);
    return true;
  }

  private wholeSigned(raw: GroupMessageFrame): boolean {
    if (typeof raw.xs !== "string" || raw.xs.length !== 86 || !B64.test(raw.xs)) return false;
    try { return verify(fromBase64Url(raw.xs), messageSignedWhole(raw), publicKeyFromZ32(raw.s)); } catch { return false; }
  }

  /**
   * The author's name in a message (`nk`), when the author's signature over it (`ns`) holds: any copy, handed on or
   * not, whole or not, since a member handing it on can only drop it. Taken only from a message newer than the one it
   * last came in, or than the moment an edge last said it (`setNick`), so a catch-up's older pages never bring back a
   * name the member changed since. The name I hold already costs no signature check: a box sealed by a member handing
   * the frame on can only say that name again, at a time under the author's `sig`, and at most hold back an older page's
   * newer name until the author's next message, as withholding those pages would. Whether the name I hold changed.
   */
  private heardName(key: Uint8Array, raw: GroupMessageFrame): boolean {
    if (!isNickBox(raw.nk) || !isSignature(raw.ns) || raw.ts <= (this.nickAt.get(raw.s) ?? 0)) return false;
    const nick = sanitizeNick(decryptText(key, nickAad(raw), raw.nk.n, raw.nk.c));
    if (nick === undefined) return false;
    if (this.state.nicks[raw.s] === nick) { this.nickAt.set(raw.s, raw.ts); return false; }
    try { if (!verify(fromBase64Url(raw.ns), nickSigned(raw, raw.nk), publicKeyFromZ32(raw.s))) return false; } catch { return false; }
    this.nickAt.set(raw.s, raw.ts);
    this.state.nicks[raw.s] = nick;
    return true;
  }

  private openMentions(key: Uint8Array, raw: GroupMessageFrame, text: string, everyone: boolean): GroupMention[] {
    if (!isMentionsBox(raw.m)) return [];
    const plain = decryptText(key, mentionsAad(raw), raw.m.n, raw.m.c);
    if (plain === null) return [];
    try { return validMentions(JSON.parse(plain), text, everyone); } catch { return []; }
  }

  /** A message's status card; a box that does not open, or a card that does not hold, is no card: the text shows. */
  private openCard(key: Uint8Array, raw: GroupMessageFrame): StatusCard | undefined {
    if (!isCardBox(raw.sc)) return undefined;
    const plain = decryptText(key, cardAad(raw), raw.sc.n, raw.sc.c);
    if (plain === null) return undefined;
    try { return readStatusCard(JSON.parse(plain)); } catch { return undefined; }
  }

  /** The file a message announces (WISP 503); a box that does not open, or a description that does not hold, is no file. */
  private openFile(key: Uint8Array, raw: GroupMessageFrame): GroupFileMeta | undefined {
    if (!isFileBox(raw.fl)) return undefined;
    const plain = decryptText(key, fileAad(raw), raw.fl.n, raw.fl.c);
    if (plain === null) return undefined;
    try { return readGroupFileMeta(JSON.parse(plain)) ?? undefined; } catch { return undefined; }
  }

  /** The message a text answers; a box that does not open, or does not hold one, is no reply, not no message. */
  private openReply(key: Uint8Array, raw: GroupMessageFrame): WireReply | undefined {
    if (!isReplyBox(raw.r)) return undefined;
    const plain = decryptText(key, replyAad(raw), raw.r.n, raw.r.c);
    if (plain === null) return undefined;
    try { return readReply(JSON.parse(plain), groupReplyAuthor); } catch { return undefined; }
  }

  private isDuplicate(f: GroupMessageFrame): boolean {
    const entry = this.state.seen[f.s]?.[f.e];
    if (!entry) return false;
    if (f.n > entry.high) return false;
    if (f.n <= entry.high - GROUP_LIMITS.window) return true;
    return f.n === entry.high || entry.window.includes(f.n);
  }
  private markSeen(f: GroupMessageFrame): void {
    const bySender = (this.state.seen[f.s] ??= {});
    const entry = (bySender[f.e] ??= { high: -1, window: [] });
    if (f.n > entry.high) {
      if (entry.high >= 0) entry.window.push(entry.high);
      entry.high = f.n;
    } else entry.window.push(f.n);
    entry.window = entry.window.filter(n => n > entry.high - GROUP_LIMITS.window);
    // Epochs older than what I can read are not worth a replay window.
    for (const e of Object.keys(bySender)) if (Number(e) < this.epoch - GROUP_LIMITS.secrets) delete bySender[e];
  }
  /**
   * The same for every sender, as the chain moves: `markSeen` prunes only the sender that writes, and a member who left
   * never writes again. Each sync carries what is left here (`have`, `miss`), on every edge.
   */
  private pruneSeen(): void {
    for (const [sender, bySender] of Object.entries(this.state.seen)) {
      for (const e of Object.keys(bySender)) if (Number(e) < this.epoch - GROUP_LIMITS.secrets) delete bySender[e];
      if (!Object.keys(bySender).length) delete this.state.seen[sender];
    }
    for (const [sender, byEpoch] of this.refused) {
      for (const e of byEpoch.keys()) if (e < this.epoch - GROUP_LIMITS.secrets) byEpoch.delete(e);
      if (!byEpoch.size) this.refused.delete(sender);
    }
  }

  private park(from: string, frame: GroupMessageFrame): void {
    if (frame.e > this.epoch + GROUP_LIMITS.secrets) return;
    this.expireWaiting();
    if (this.waiting.some(w => w.frame.s === frame.s && w.frame.e === frame.e && w.frame.n === frame.n)) return;
    // Its signature says only that its key wrote it, and anyone can make a key; a member can sign frames for an epoch
    // that never comes: neither takes the places of another member's frames (`overflow`), nor waits for good.
    this.waiting.push({ from, frame, at: this.now(), stranger: this.stranger(frame.s) });
    this.waitingBytes += frame.c.length;
    for (let i; (i = overflow(this.waiting, GROUP_LIMITS.waiting, this.waitingBytes > GROUP_LIMITS.waitingBytes)) >= 0;) this.waitingBytes -= this.waiting.splice(i, 1)[0].frame.c.length;
    this.ask(from);
  }

  /** Not in the roster, nor in any of the last `secrets` commits: a key whose frames may be no member's. */
  private stranger(key: string): boolean {
    return !this.state.chain.slice(-GROUP_LIMITS.secrets).some(c => rosterHas(c.m, key));
  }

  /** Frames and edits that waited `waitingMs`: dropped, and a member's noted (`waitedInVain`). */
  private expireWaiting(): void {
    const now = this.now(), stale = (w: Waiting<unknown>) => now - w.at >= GROUP_LIMITS.waitingMs;
    if (!this.waiting.some(stale) && !this.waitingEdits.some(stale)) return;
    for (const w of this.waiting) if (stale(w) && !w.stranger) this.waitedInVain.set(w.frame.s, now);
    this.waiting = this.waiting.filter(w => !stale(w));
    this.waitingBytes = this.waiting.reduce((sum, w) => sum + w.frame.c.length, 0);
    this.waitingEdits = this.waitingEdits.filter(w => !stale(w));
  }

  /** Whoever sent something I cannot read yet is ahead of me, or holds a secret I lack: ask, but not in a loop. */
  private ask(from: string): void {
    const now = Date.now();
    if (now - (this.asked.get(from) ?? 0) < 10_000) return;
    this.asked.set(from, now);
    this.hooks.send(from, this.syncFrame([], from));
  }

  /**
   * Whether my sync to `from` (the one my edge opened with) still waits for its answer, which has the chain from the
   * epoch it said: asking again on reading its newer sync, or a commit of that answer, had each commit I missed sent
   * twice, each with a secret sealed again (200 missed went as 400 frames, 1,456 when answers go a slice at a time).
   */
  private awaitsAnswer(from: string): boolean { return (this.answering.get(from) ?? 0) > this.now(); }

  private async replayWaiting(): Promise<void> {
    await this.metaFollowsChain();
    const ready = this.waiting.filter(w => w.frame.e <= this.epoch && !!this.state.secrets[w.frame.e]);
    this.waiting = this.waiting.filter(w => !ready.includes(w));
    this.waitingBytes = this.waiting.reduce((sum, w) => sum + w.frame.c.length, 0);
    for (const { from, frame } of ready) await this.receiveMessage(from, frame, true);
    // Edits after the messages they change.
    const edits = this.waitingEdits.filter(w => w.frame.e <= this.epoch && !!this.state.secrets[w.frame.e]);
    this.waitingEdits = this.waitingEdits.filter(w => !edits.includes(w));
    for (const { from, frame } of edits) await this.receiveEdit(from, frame, true);
  }

  private async receiveCommit(from: string, frame: GroupCommitFrame): Promise<void> {
    const raw = frame.commit as unknown as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== "object" || !Number.isSafeInteger(raw.e)) return;
    const e = raw.e as number;
    // A commit of an answer to my sync keeps it open, as its messages do (`receiveMessage`).
    if (this.awaitsAnswer(from)) this.answering.set(from, this.now() + ANSWER_WINDOW_MS);
    if (e <= this.epoch) {
      // Known, or a different history of the same epoch: that is a fork, and nothing here picks a winner.
      const known = this.state.chain[e];
      const result = verifyCommit(raw, this.state.chain[e - 1] ?? null, this.id);
      // Evidence of a fork must come from whoever signed my commit for that epoch; at epoch 0 anyone can sign a genesis.
      if ("error" in result || result.commit.by !== known.by) return;
      if (commitHash(result.commit) !== commitHash(known)) {
        // And from the admin of my tip: a former admin's other history from before it handed the role on (or was taken
        // out) drops that hand-over, so it is a stale branch, refused like any other, not a fork.
        if (result.commit.by === this.admin) await this.fork(`Member ${from.slice(0, 8)} holds a different membership history for epoch ${e}`);
        return;
      }
      // Heard first from an app that leaves the mark out: taken now.
      const marked = this.takeLeftMark(known, frame.left);
      // Heard first from a hub without the secret: this copy (the admin's own, or a hub's that holds it) may carry mine.
      const sealed = this.takeSecret(e, frame.secret);
      if (marked || sealed) await this.persist();
      if (sealed) { this.handOnAgain(e); this.hooks.changed(); await this.replayWaiting(); }
      // Still without it: whoever handed this copy on may hold it, when the one that handed the first did not.
      else if (e === this.epoch && this.state.status === "active" && !this.state.secrets[e] && !(this.awaitsAnswer(from) && e < (this.syncedEpoch.get(from) ?? 0))) this.ask(from);
      return;
    }
    if (e > this.epoch + 1) {
      // Kept to wait for the ones before it only when signed, by a member now: its place is not for anyone's junk.
      const signed = verifyCommitSignature(raw);
      if (signed && rosterHas(this.roster, signed.by) && this.pendingCommits.size < GROUP_LIMITS.pendingCommits) this.pendingCommits.set(e, frame);
      this.ask(from);
      return;
    }
    const result = verifyCommit(raw, this.top, this.id);
    if ("error" in result) {
      // The admin's valid signature on a commit that does not follow my chain is evidence of a fork; noise is just dropped.
      if (result.error.startsWith("Commit does not follow") && verifyCommitSignature(raw)?.by === this.admin) await this.fork(`Member ${from.slice(0, 8)} holds a different membership history for epoch ${e}`);
      return;
    }
    const mark = this.takeLeftMark(result.commit, frame.left) ? frame.left : undefined;
    await this.apply(result.commit, frame.secret);
    this.took({ t: "group-commit", g: this.id, commit: result.commit, ...(mark ? { left: mark } : {}) });
    // The role came to me: the signed leaves I kept for the admin before me are mine to commit (it may have been away,
    // or have left, when a member passed one to me).
    if (result.commit.k === "role" && result.commit.s === this.myKey) await this.commitByesHeld();
    // Handed on by a hub that did not hold the secret, the commit carries none sealed for me: ask it, as it asks in turn,
    // and take it from the next copy that has it, or ask whoever hands on the next (above). In its answer to my sync,
    // below the epoch its own sync said, it sealed every one it holds already.
    if (this.state.status === "active" && !this.state.secrets[this.epoch] && !(this.awaitsAnswer(from) && this.epoch < (this.syncedEpoch.get(from) ?? 0))) this.ask(from);
    const next = this.pendingCommits.get(this.epoch + 1);
    if (next) { this.pendingCommits.delete(this.epoch + 1); await this.receiveCommit(from, next); }
  }

  /**
   * Whether a frame of `author` is taken from another member, kept and handed on: only while its author is in the
   * roster. One who left, as one removed, keeps its seed and the secrets of its epochs, and a copy of its state signs
   * frames for them after the leave, dated as it likes: whether the admin marked its removal `left` changes nothing.
   */
  private handsOn(author: string): boolean {
    return rosterHas(this.roster, author);
  }

  /** Keeps the admin's mark on a commit that took out a member who left (`GroupCommitFrame.left`) when it holds; true when new. */
  private takeLeftMark(commit: GroupCommit, mark: unknown): mark is string {
    if (commit.k !== "remove" || typeof mark !== "string" || mark.length !== 86 || !B64.test(mark) || this.state.leftMarks?.[commit.e]) return false;
    try { if (!verify(fromBase64Url(mark), leftSigned(commit), publicKeyFromZ32(commit.by))) return false; } catch { return false; }
    (this.state.leftMarks ??= {})[commit.e] = mark;
    return true;
  }

  private async apply(commit: GroupCommit, sealed?: SealedSecret): Promise<void> {
    this.state.chain.push(commit);
    this.chainMovedAt = this.clock();
    this.state.seq = 0; this.state.seqEpoch = commit.e;
    if (!rosterHas(commit.m, this.myKey)) {
      this.out("removed", "You were removed from this group");
      await this.persist();
      this.hooks.changed();
      return;
    }
    if (sealed) this.takeSecret(commit.e, sealed);
    this.pruneSecrets();
    this.pruneSeen();
    this.pruneRelay();
    this.pruneNames();
    // Saved like the messages that come with it: a member back after many joins and leaves wrote its whole state, the
    // chain growing each time, once per commit it caught up (39.5 MB for 200). A save lost only means the commits are
    // asked for again at the next sync; my own commits, sends and status changes are still saved at once.
    this.persistSoon();
    this.hooks.changed();
    await this.replayWaiting();
  }

  /** A sealed secret for an epoch of my chain: kept only when it confirms against that epoch's commit. */
  private takeSecret(epoch: number, sealed: unknown): boolean {
    const commit = this.state.chain[epoch];
    if (!commit || this.state.secrets[epoch] || !isSealed(sealed) || !rosterHas(commit.m, this.myKey)) return false;
    if (epoch < this.epoch - GROUP_LIMITS.secrets) return false;
    const secret = openSecret(this.identity.seed, this.myKey, sealed, secretAad(this.id, epoch, this.myKey));
    if (!secret || !confirmationMatches(epochKeys(secret, this.id, epoch).confirm, commitUntaggedHash(commit), commit.c)) return false;
    this.state.secrets[epoch] = toBase64Url(secret);
    return true;
  }

  private async receiveSecrets(frame: GroupSecretsFrame): Promise<void> {
    if (!Array.isArray(frame.secrets) || frame.secrets.length > GROUP_LIMITS.secrets) return;
    let taken = false;
    for (const entry of frame.secrets) {
      if (!entry || typeof entry !== "object" || !Number.isSafeInteger(entry.e) || entry.e < 0 || entry.e > this.epoch) continue;
      if (this.takeSecret(entry.e, entry.s)) { taken = true; this.handOnAgain(entry.e); }
    }
    if (!taken) return;
    this.persistSoon();
    this.hooks.changed();
    await this.replayWaiting();
  }

  private async receiveSync(from: string, frame: GroupSyncFrame): Promise<void> {
    // Nothing is sealed to a key that is not canonical (see `commit`).
    if (!rosterHas(this.roster, from) || !isZ32Key(from) || !Number.isSafeInteger(frame.e) || frame.e < 0 || typeof frame.h !== "string") return;
    // Each answer may carry the chain, secrets and logs: a few a minute per member, however often it asks.
    let answered = this.syncsAnswered.get(from);
    if (!answered) this.syncsAnswered.set(from, answered = new RateWindow(GROUP_LIMITS.syncAnswers, GROUP_LIMITS.syncWindowMs, () => this.hooks.clock?.() ?? Date.now()));
    if (!answered.take()) return;
    this.hear(frame);
    this.owedTaken(from, frame);
    await this.vouch(from, frame.mt);
    if (frame.e > this.epoch) {
      this.syncedEpoch.set(from, frame.e);
      if (!this.awaitsAnswer(from)) this.ask(from);
      this.offerMeta(from, frame.mt);
      // Behind on the chain, I still hold what they lack: my own messages, sent before I heard of their commits (a
      // joiner's first words, sent before any edge opened, while the admin admitted the next one). Nobody asks again
      // once I have caught up, so they go now. Only mine, and only for epochs my chain says they were in: whom to
      // hand on for is the newer roster's to say, which I do not have yet.
      this.handOwn(from, frame);
      return;
    }
    if (frame.h !== commitHash(this.state.chain[frame.e])) {
      // A claim is not a fork: they get my commit for that epoch, and fork on it if their own is validly signed and different.
      this.hooks.send(from, { t: "group-commit", g: this.id, commit: this.state.chain[frame.e] });
      return;
    }
    // The answer, in this order, goes out a slice at a time (`handOut`).
    const answer: GroupEdgeFrame[] = [];
    // Commits they lack, each with its secret sealed for them when they were in that roster and I still hold it.
    for (let e = frame.e + 1; e <= this.epoch; e++) {
      const commit = this.state.chain[e], secret = this.secret(e);
      const left = this.state.leftMarks?.[e];
      answer.push({ t: "group-commit", g: this.id, commit, ...(secret && rosterHas(commit.m, from) ? { secret: sealSecret(from, secret, secretAad(this.id, e, from)) } : {}), ...(left ? { left } : {}) });
    }
    // Secrets of epochs they were in but do not hold, sixteen to a frame (what apps from before revision 0.9 take).
    const theirs = new Set(Array.isArray(frame.secrets) ? frame.secrets.filter(n => Number.isSafeInteger(n)) : []);
    const secrets = this.readableEpochs.filter(e => e <= frame.e && !theirs.has(e) && rosterHas(this.state.chain[e].m, from))
      .map(e => ({ e, s: sealSecret(from, this.secret(e)!, secretAad(this.id, e, from)) }));
    for (let i = 0; i < secrets.length; i += GROUP_LIMITS.secretsPerFrame) answer.push({ t: "group-secrets", g: this.id, secrets: secrets.slice(i, i + GROUP_LIMITS.secretsPerFrame) });
    // Messages they have not seen, for epochs they were in: my own, from my bounded log, and those of the members they
    // asked me for (whose edges to them are down), from what I received. Signed by their authors, so nothing to trust me for.
    const lacks = missingIn(frame, from);
    const asked = new Set(Array.isArray(frame.ask) ? frame.ask.filter(k => typeof k === "string" && k !== from && k !== this.myKey && rosterHas(this.roster, k)) : []);
    // A hub I count on gets those of epochs from before it was let in too, unread, each once (`linesCarried`), as edits
    // go below: a line said while no hub was up reaches most members only through the one that came next.
    const own = [...this.state.owed ?? [], ...this.state.sent];
    const kept = !asked.size ? [] : this.kept().filter(f => asked.has(f.s));
    const linesHanded = this.linesCarried.get(from);
    // What no log holds any more is not handed again anyway.
    if (linesHanded) { const held = new Set([...own, ...this.kept()].map(frameKey)); for (const key of linesHanded) if (!held.has(key)) linesHanded.delete(key); }
    const unread = this.carriedTo(from, [...own, ...kept]);
    const lineOwed = (f: GroupMessageFrame) => !!this.state.chain[f.e] && (rosterHas(this.state.chain[f.e].m, from) ? lacks(f) : unread.has(f)) && !this.isRemoved(f);
    // In the order they were written, as far as two logs can say: the receiver places each where it arrives, and my own
    // first then the others' showed it a conversation as all my lines, then all of theirs.
    const written = asWritten(own.filter(lineOwed), kept.filter(lineOwed));
    // The group's picture or name, when theirs is older (after the commits and secrets above, which it may need), each
    // statement they missed before the first message written after it: they place its line where it comes, as they do
    // each message.
    const metas = this.metaFor(from, frame.mt);
    for (const f of written) {
      while (metas.length && metas[0].ts < f.ts) answer.push(metas.shift()!.frame);
      answer.push(f);
    }
    // Their latest edits too, after the messages they change (a sync says nothing of edits: one they have changes nothing).
    const readable = (f: GroupEditFrame) => !!this.state.chain[f.e] && rosterHas(this.state.chain[f.e].m, from);
    // A hub I count on gets those of epochs from before it was let in too, unread, each once (`carriedHanded`): it
    // carries them to the members of those epochs, whose only edge may be that hub. Hubs change, and one let in after an
    // edit was said is handed none by its author or by a catch-up otherwise (WISP 902 § Edits, "Carried unread").
    const carrier = !!this.hooks.carriers?.().includes(from), carried = this.carriedHanded.get(from);
    if (carried) { const held = new Set((this.state.relayEdits ?? []).map(editKey)); for (const key of carried) if (!held.has(key)) carried.delete(key); }
    const owed = (f: GroupEditFrame) => readable(f) || (carrier && !!this.state.chain[f.e] && !carried?.has(editKey(f)));
    for (const author of asked) {
      const edits = (this.state.relayEdits ?? []).filter(f => f.s === author && owed(f));
      answer.push(...edits.slice(-GROUP_LIMITS.handOnEdits));
    }
    // And the removals of authors out of the roster (all `pruneRelay` keeps of theirs), whom nobody names in `ask`: each
    // once to each member, counted once sent (`answers`), not here: an answer that takes this one's place before it
    // goes still has them.
    const handed = this.leaversHanded.get(from);
    // A hub I count on gets them unread too: it carries them to the members of their epoch, whose only edge it may be.
    const gone = (this.state.relayEdits ?? []).filter(f => !rosterHas(this.roster, f.s) && (readable(f) || (carrier && !!this.state.chain[f.e])) && !handed?.has(editKey(f)));
    answer.push(...gone.slice(-GROUP_LIMITS.handOnEdits));
    // Or last, those after every message.
    answer.push(...metas.map(m => m.frame));
    // And the members' names, when the records they hold differ from mine: a member that never writes has no message to
    // carry its name.
    answer.push(...this.namesFor(from, frame.nt));
    this.handOut(from, answer);
  }

  /**
   * A catch-up answer, a slice at a time (`GROUP_LIMITS.catchUpSlice`), with two slices at most not handled yet by the
   * member's app (`hooks.handled`), as a community's goes (`CatchUpAnswers`). All at once, a member back in a busy group
   * was handed over a hundred frames on one session, and an app that holds 64 waiting ended that session mid catch-up
   * ("Session receive limit exceeded", 2026-10-07). A newer answer to the same member goes after what is left of the last,
   * without the frames still queued there; a frame the edge did not take ends it (the member asks again when its edge
   * opens).
   */
  private handOut(to: string, frames: GroupEdgeFrame[]): void { this.answers.handOut(to, frames); }

  /**
   * Of `frames`, those a hub I count on (`hooks.carriers`) was not in the epoch of and was not handed yet: the newest
   * `GROUP_LIMITS.carryLines` of each author. Nobody else gets any.
   */
  private carriedTo(to: string, frames: readonly GroupMessageFrame[]): Set<GroupMessageFrame> {
    const out = new Set<GroupMessageFrame>();
    if (!this.hooks.carriers?.().includes(to)) return out;
    const handed = this.linesCarried.get(to);
    const count = new Map<string, number>();
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i], commit = this.state.chain[f.e], n = count.get(f.s) ?? 0;
      if (!commit || rosterHas(commit.m, to) || handed?.has(frameKey(f)) || n >= GROUP_LIMITS.carryLines) continue;
      count.set(f.s, n + 1);
      out.add(f);
    }
    return out;
  }

  /** My own messages a member's sync says it lacks, from my bounded log (and `owed`), for the epochs it was a member of. */
  private handOwn(to: string, frame: GroupSyncFrame): void {
    for (const sent of this.ownLacked(to, frame)) this.hooks.send(to, sent);
  }
  private ownLacked(to: string, frame: GroupSyncFrame): GroupMessageFrame[] {
    const lacks = missingIn(frame, to);
    return [...this.state.owed ?? [], ...this.state.sent].filter(sent => this.state.chain[sent.e] && rosterHas(this.state.chain[sent.e].m, to) && lacks(sent) && !this.isRemoved(sent));
  }
  /** A frame of a message deleted for everyone (`hooks.removed`, or one of mine `forget` emptied): handed to nobody, its removal is what they get. */
  private isRemoved(f: GroupMessageFrame): boolean { return !f.c || !!this.hooks.removed?.(this.messageIdOf(f)); }

  // -- metadata (WISP 902 § Metadata) ---------------------------------------

  /** Sets (or, with null, removes) the group's picture: only the admin, signed under the current commit. */
  setPicture(picture: string | null, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "active") throw new Error("You are no longer in this group");
      if (!this.isAdmin) throw new Error("Only the admin can change the group's picture");
      await this.publishMeta(encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), pic: picture ?? undefined }), now);
    });
  }

  /** Renames the group: only the admin, signed under the current commit, beside the picture and the hubs. */
  rename(name: string, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "active") throw new Error("You are no longer in this group");
      if (!this.isAdmin) throw new Error("Only the admin can rename the group");
      const body = encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), name });
      if (body !== this.state.meta?.body) await this.publishMeta(body, now);
    });
  }

  /**
   * Pins a member as a hub, excludes one from being a hub, or leaves it to the member's app (`null`): only the admin,
   * in the group's metadata beside the picture (WISP 902 · Group Mesh § Hubs).
   */
  setHub(key: string, role: "pin" | "exclude" | null, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "active") throw new Error("You are no longer in this group");
      if (!this.isAdmin) throw new Error("Only the admin can choose the group's hubs");
      if (!rosterHas(this.roster, key)) throw new Error("Not a member");
      const current = this.hubPolicy;
      const policy = { pin: current.pin.filter(k => k !== key && rosterHas(this.roster, k)), no: current.no.filter(k => k !== key && rosterHas(this.roster, k)) };
      if (role === "pin") policy.pin.push(key);
      if (role === "exclude") policy.no.push(key);
      if (policy.pin.length > MESH_HUBS.pinned) throw new Error(`At most ${MESH_HUBS.pinned} members can be pinned as hubs`);
      await this.publishMeta(encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), hubs: policy }), now);
    });
  }

  /**
   * Signs a body under my current commit, keeps it and sends it to every member. Inside `serialize`. Like a commit, only
   * with admin work on and a good turn read (WISP 06 § Forced takeover): refused otherwise, or, `quiet`, not made.
   * `taken`: a former admin's statement signed again (`signAgainTaken`): the line credits them, and the one held is not
   * kept to hand on when it was no change (an older statement signed again).
   */
  private async publishMeta(body: string, now: number, quiet = false, taken?: { by: string; replaces: boolean }): Promise<void> {
    const refused = this.hooks.adminWork?.() === false ? new Error(GROUP_ADMIN_OFF_ERROR)
      : this.hooks.adminTurn && !(await this.hooks.adminTurn()) ? engineError("groupTurnUnconfirmed") : undefined;
    if (refused) { if (quiet) return; throw refused; }
    const before = this.state.meta;
    const meta = signGroupMeta({ g: this.id, e: this.epoch, h: commitHash(this.top), r: nextGroupMetaRevision(before, this.epoch, this.seqFloor()), ts: now }, body, this.identity.seed, this.myKey);
    this.state.meta = meta;
    if (!taken?.replaces) this.state.metaPast = keepPastGroupMeta(this.state.metaPast, before, meta);
    await this.persist();
    const secret = this.secret(this.epoch);
    if (secret) {
      const frame = wrapGroupMeta(meta, this.epoch, epochKeys(secret, this.id, this.epoch).message);
      for (const key of this.others) this.hooks.send(key, frame);
    }
    const change = groupMetaChange(before, meta, this.state.name);
    if (change) this.hooks.metaChanged?.(taken?.by ?? this.myKey, change, meta.ts);
    this.hooks.changed();
  }

  /** My statement, to a member whose sync says it holds an older one (or none); nothing to an app that says nothing. */
  private offerMeta(to: string, theirTag: unknown): void {
    for (const { frame } of this.metaFor(to, theirTag)) this.hooks.send(to, frame);
  }
  /** The statements a member whose sync says it holds `theirTag` missed, oldest first, sealed under my current epoch (`groupMetaToHand`). */
  private metaFor(to: string, theirTag: unknown): { ts: number; frame: GroupEdgeFrame }[] {
    const meta = this.state.meta, theirs = parseGroupMetaTag(theirTag), secret = this.secret(this.epoch);
    if (!meta || theirs === null || !secret || !rosterHas(this.roster, to)) return [];
    const key = epochKeys(secret, this.id, this.epoch).message;
    return groupMetaToHand(this.state.metaPast, meta, theirs, m => rosterHas(this.state.chain[m.e]?.m ?? [], to))
      .map(m => ({ ts: m.ts, frame: wrapGroupMeta(m, this.epoch, key) }));
  }

  /**
   * A metadata statement: kept when it is newer than mine, its commit is on my chain, its signer was
   * the admin of that commit and is the admin now, its signature holds, and it opens under the epoch
   * it names into metadata Ghostly shows. One naming what I do not have yet waits for the chain. Just after the admin
   * role moved to me, the former admin's is signed again as mine (`takesOver`).
   */
  private async receiveMeta(from: string, raw: unknown): Promise<void> {
    const frame = parseGroupMetaFrame(raw);
    if (!frame || frame.statement.g !== this.id || typeof frame.k !== "number" || !rosterHas(this.roster, from)) return;
    const s = frame.statement, taking = this.takesOver(s);
    if (!taking && !groupMetaNewer(s, this.state.meta)) return;
    if (s.e > this.epoch || frame.k > this.epoch) { this.waitMeta(from, raw, s); return; }
    const commit = this.state.chain[s.e];
    if (commitHash(commit) !== s.h || rosterAdmin(commit.m) !== s.by || (!taking && this.admin !== s.by) || !verifyGroupMetaSignature(s)) return;
    const secret = this.secret(frame.k);
    if (!secret) { this.waitMeta(from, raw, s); return; }
    const opened = openGroupMeta(frame, epochKeys(secret, this.id, frame.k).message);
    if (!opened) return;
    if (taking) {
      if (this.vouches(from, s)) await this.signAgainTaken(opened.meta, opened.body);
      else this.holdTaken(from, raw, s);
      return;
    }
    const before = this.state.meta;
    this.state.meta = opened.meta;
    this.state.metaPast = keepPastGroupMeta(this.state.metaPast, before, opened.meta);
    await this.persist();
    // A change of hubs alone is no line in the history, nor what the group looked like when I got in: the first
    // statement I take, signed under a commit before mine, is no change made while I was a member.
    const change = !before && !rosterHas(commit.m, this.myKey) ? null : groupMetaChange(before, opened.meta, this.state.name);
    if (change) this.hooks.metaChanged?.(this.metaAuthor(before, s), change, opened.meta.ts);
    this.hooks.changed();
    this.took({ t: "group-meta", ...s, k: frame.k as number, nn: frame.nn, c: frame.c });
  }

  /**
   * Whether I take a statement though its signer is no longer the admin (WISP 902 § Metadata): I am the admin since
   * moments ago, they were the admin before me, and it is later than the one of theirs I signed again. A member who had
   * not synced when the role moved to them signed again what they held (or nothing), and the statement on its way would
   * be refused for good: their next rename, picture or hubs change would then be built on the older body.
   */
  private takesOver(s: GroupMetaStatement): boolean {
    const t = this.takeover;
    return !!t && this.isAdmin && s.by === t.from && this.clock() < t.until && groupMetaNewer(s, t.base);
  }

  /**
   * Whether a statement I would take (`takesOver`) was on its way when the role moved, as far as I can tell: a member
   * other than its signer handed it to me, or said in a sync it holds that one or a later one under the same commit.
   * The former admin alone could sign new ones after the hand-over, each taken for the whole group; so could a key of
   * theirs let in since, so only a member already in when the role moved vouches.
   */
  private vouches(from: string, s: GroupMetaStatement): boolean {
    const v = this.takeover?.vouched;
    return (from !== s.by && this.vouchesFrom(from)) || (!!v && v.e === s.e && v.r >= s.r);
  }

  /** Whether a member other than the admin before me was in the roster while they were still the admin (`takeover.members`). */
  private vouchesFrom(key: string): boolean {
    const t = this.takeover;
    return !!t && key !== t.from && rosterHas(t.members ?? [], key);
  }

  /** The former admin's statement nobody else has shown it holds: the latest is kept until a sync does (`vouch`). */
  private holdTaken(from: string, raw: unknown, s: GroupMetaStatement): void {
    const t = this.takeover!;
    if (!t.held || groupMetaNewer(s, t.held.s)) t.held = { from, raw, s };
  }

  /**
   * A member's sync names the statement it holds: one signed under a commit of the admin before me, by another member
   * than them, vouches for theirs up to it, and the one held is taken if it now is.
   */
  private async vouch(from: string, tag: unknown): Promise<void> {
    const t = this.takeover, v = parseGroupMetaTag(tag);
    if (!t || !v || !this.vouchesFrom(from) || !this.state.chain[v.e] || rosterAdmin(this.state.chain[v.e].m) !== t.from) return;
    if (t.vouched && !groupMetaNewer(v, t.vouched)) return;
    t.vouched = v;
    const held = t.held;
    if (held && this.vouches(held.from, held.s)) { t.held = undefined; await this.receiveMeta(held.from, held.raw); }
  }

  /**
   * The former admin's statement, taken (`takesOver`): signed again as mine, each field I changed since keeping my
   * value. Dated as theirs, and credited to them, when I changed nothing; what I held was then no change to hand on.
   */
  private async signAgainTaken(meta: GroupMeta, theirs: GroupMetaBody): Promise<void> {
    const t = this.takeover!, base = groupMetaBody(t.base), mine = groupMetaBody(this.state.meta);
    t.base = meta;
    const pick = <K extends keyof GroupMetaBody>(k: K) => JSON.stringify(mine[k]) === JSON.stringify(base[k]) ? theirs[k] : mine[k];
    const body = encodeGroupMetaBody({ name: pick("name"), pic: pick("pic"), hubs: pick("hubs"), call: pick("call") });
    if (body === this.state.meta?.body) return;
    const changed = encodeGroupMetaBody(mine) !== encodeGroupMetaBody(base);
    await this.publishMeta(body, changed ? this.clock() : meta.ts, true, { by: meta.by, replaces: !changed });
  }

  /**
   * A statement that waits for the chain: only one its signer signed, so an altered copy cannot push out the one
   * waiting. The admin I know has a place of their own, which another member's statement cannot take, and in each
   * place only a later statement takes the one waiting.
   */
  private waitMeta(from: string, raw: unknown, s: GroupMetaStatement): void {
    if (!verifyGroupMetaSignature(s)) return;
    const place = s.by === this.admin ? "admin" : "other", waiting = this.pendingMeta[place];
    if (!waiting || groupMetaNewer(s, waiting.s)) this.pendingMeta[place] = { from, frame: raw, s };
    this.ask(from);
  }

  /**
   * Who made the change a statement brings me: its signer, when they were the admin all along since the statement I
   * held (or, with none, since I got in). A new admin signs again what the last one set (`metaFollowsChain`): to a
   * member that missed that, it is no change of theirs it can tell apart, so nobody is named. With none held, theirs is
   * one dated after the commit that made them the admin: what they sign again keeps its date.
   */
  private metaAuthor(before: GroupMeta | undefined, s: GroupMetaStatement): string | undefined {
    const chain = this.state.chain, from = before ? before.e : chain.findIndex(c => rosterHas(c.m, this.myKey));
    let moved: number | undefined;
    for (let e = Math.max(0, from); e <= s.e; e++) if (rosterAdmin(chain[e].m) !== s.by) { if (before) return undefined; moved = e + 1; }
    return moved === undefined || s.ts > chain[moved].ts ? s.by : undefined;
  }

  /** The roster after the last commit of my chain under which `admin` was the admin. */
  private rosterWhileAdmin(admin: string): Roster | undefined {
    for (let e = this.state.chain.length - 1; e >= 0; e--) if (rosterAdmin(this.state.chain[e].m) === admin) return this.state.chain[e].m;
    return undefined;
  }

  /** After the chain or my secrets moved: the waiting statement, and, if I became the admin, the name and picture signed again as mine. */
  private async metaFollowsChain(): Promise<void> {
    if (this.admin !== this.adminSeen) {
      // The role moved to me: what the admin before me signed may still be on its way (`takesOver`).
      const from = this.adminSeen;
      this.takeover = this.isAdmin && from && from !== this.myKey ? { from, until: this.clock() + GROUP_TAKEOVER_META_MS, base: this.state.meta, members: this.rosterWhileAdmin(from) } : undefined;
      this.adminSeen = this.admin;
    }
    const { admin, other } = this.pendingMeta;
    this.pendingMeta = {};
    for (const pending of [admin, other]) if (pending) await this.receiveMeta(pending.from, pending.frame);
    // Joiners accept only the current admin's statement: a new admin signs the picture again.
    // Dated when it was set: a member holding nothing tells it from a change of mine by that (`metaAuthor`).
    if (this.isAdmin && this.state.meta && this.state.meta.by !== this.myKey) await this.publishMeta(this.state.meta.body, this.state.meta.ts, true);
  }

  private async fork(reason: string): Promise<void> {
    if (this.state.status !== "active") return;
    this.state.status = "forked";
    this.state.statusReason = `${reason}. Membership changes are halted; the admin must re-form the group.`;
    await this.persist();
    this.hooks.changed();
  }
}
