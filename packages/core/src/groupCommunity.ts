import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { pacer } from "./bytes";
import { concatBytes, fromBase64Url, isZ32Key, randomBytes, toBase64Url, utf8Decode, utf8Encode } from "./bytes";
import { identityFromSeed, identityFromSeedB64, publicKeyFromZ32, sign, verify, verifyAsync } from "./identity";
import { MAX_NICK_LENGTH, sanitizeNick, unwrapPasted } from "./text";
import {
  confirmationMatches, confirmationTag, decryptText, encryptText, epochKeys, groupCallKey, newEpochSecret, openPair, openSecret, sealPair, sealSecret, sha256Hex,
  type SealedSecret,
} from "./groupCrypto";
import { engineError } from "./engineErrors";
import { GROUP_ADMIN_OFF_ERROR, GROUP_ID, OWN_FRAME_LIMIT, MEMBER_KEY, SAID_AGAIN, rememberAlone, rosterAdmin, rosterHas, sortRoster, type GroupRole, type Roster } from "./groupCommits";
import { mentionsBytes, validMentions, wireMentions, type GroupMention } from "./groupMentions";
import { PIN_CLOCK_SKEW_MS } from "./pins";
import { groupReplyAuthor, readReply, wireReply, type WireReply } from "./replies";
import { readForwarded } from "./forwards";
import { cardEditNumber, readStatusCard, statusCardBytes, type StatusCard } from "./statusCards";
import { readGroupFileMeta, type GroupFileMeta } from "./groupFiles";
import { communityEditFrame, communityMessageAuthor, communityMessageRef, validEditText } from "./groupEdits";
import { RateWindow, validEditNumber, validRemovalNumber } from "./pairedEdits";
import { CATCH_UP_PAUSE_MS, CATCH_UP_SLICE, CatchUpAnswers, type CatchUpHandled } from "./catchUp";
import {
  encodeGroupMetaBody, groupDisplayName, groupMetaBody, groupMetaChange, groupMetaNewer, groupMetaPicture, groupMetaToHand, keepPastGroupMeta, nextGroupMetaRevision, groupMetaTag, groupName, openGroupMeta, parseGroupMetaFrame, parseGroupMetaTag, signGroupMeta, verifyGroupMetaSignature, wrapGroupMeta,
  type GroupMeta, type GroupMetaBody, type GroupMetaChange, type GroupMetaFrame, type GroupMetaStatement,
} from "./groupMeta";

/**
 * `group-community/1` (WISP 903 · Group Community): a group whose link is the way in, for hundreds
 * of members, where the admin need not be online for anyone to join.
 *
 * What differs from `group-mesh/1`:
 *  - any member may commit `add` (admission) and `leave` (on the leaver's signed request); the admin
 *    keeps `remove`, `role`, `rotate` and `link`;
 *  - a commit carries the hash of the roster after it, not the roster, and members replay the chain;
 *  - `add`, `role` and `link` derive the next epoch's secret from the previous one and the commit, so
 *    only a newcomer is sent it; `leave`, `remove` and `rotate` get a fresh secret sealed to everyone;
 *  - concurrent commits are a race with a deterministic winner, not a fork: the branch that keeps the
 *    admin's changes (remove, role, rotate, link) since the common parent, then the longest, then the
 *    lowest hash of the first commit after the common parent. The admin of the tip signing changes on
 *    two branches (after the same commit or not) is still a fork and halts the group; a former admin
 *    doing so on a branch from before its hand-over is refused, as a stale branch;
 *  - messages name the commit of their epoch, so messages under a commit that lost stay readable;
 *    every member keeps recent frames from everyone and re-sends them to whoever was away.
 *
 * Transport-agnostic, like `GroupSession`: frames go out through the hooks and come in through
 * `handle(from, frame)`, where `from` is the member key of the edge the frame arrived on (which
 * may be a hub relaying someone else's frame: everything relayed is signed by its author).
 */
export const COMMUNITY_PROFILE = "group-community/1" as const;

/**
 * Whether a joiner takes a welcome that carries a checkpoint (WISP 903). A joiner has no known state to hold a checkpoint
 * against, so one a former admin signed on a copy that leaves its hand-over out verifies. No app signs checkpoints yet:
 * off until a joiner can check one; the compaction tests turn it on.
 */
export const COMMUNITY_CHECKPOINT_WELCOMES = { taken: false };

export const COMMUNITY_LIMITS = {
  members: 256,
  chain: 2048,
  /** Admin hand-overs a checkpoint carries to prove authority from the genesis. */
  handovers: 128,
  /** Departed member keys (`remove` or `leave`, not back in `roster`) a checkpoint carries, newest first. */
  departed: 512,
  textBytes: 16 * 1024,
  /**
   * An application frame the group carries (`x`: a payment note, a request to the group) or one member's
   * payload for another (`p`: a payment between the two), as JSON. Room for a Cashu token of many proofs,
   * sealed twice (to the member, then to the epoch) within a frame.
   */
  appBytes: 8 * 1024,
  /** Frames from everyone kept for whoever was away. */
  store: 256,
  /**
   * Application frames that say state rather than news (the admin's pin): the newest of each kind, kept past the
   * store (`CommunitySessionHooks.lasting`). A few kinds at most.
   */
  lasting: 8,
  /**
   * A lasting frame is ordered by its rank (a pin: its number) or its author's time, both its author's clock: one ranked
   * further ahead of my clock than this is not kept, and one kept from before gives way, or a clock a day ahead would
   * keep it in place of every newer one for a day. As a pin's number (`PIN_CLOCK_SKEW_MS`).
   */
  lastingAheadMs: 10 * 60_000,
  storeBytes: 1024 * 1024,
  /** Epoch secrets kept (by commit), main branch and losing ones together. */
  secrets: 96,
  /** How far back a competing branch may start; older ones are refused and their authors commit again. */
  window: 64,
  /** Commits known off the main branch. */
  side: 512,
  /**
   * Of those, the branches one member's commit ends (its newest), and the commits it signed: a handful of races, and
   * one full run of its admissions (`memberAdmissions`, with the leaves among them). The admin's are not counted.
   */
  sideTips: 8,
  sideCommits: 64,
  /** Commits waiting for their parent. */
  pendingCommits: 64,
  /** Epoch secrets waiting for their commit. */
  pendingSecrets: 32,
  /** How long a commit waits for its parent, or a secret for its commit: many catch-ups; after it, a catch-up brings both again. */
  pendingMs: 120_000,
  waiting: 64,
  waitingBytes: 1024 * 1024,
  /**
   * Of those, the ones signed by a key no commit I know names (a newcomer whose admission has not come yet, or a key
   * anyone can make up): the newest only, they push out nobody else's, and they make no catch-up hurry.
   */
  waitingStrangers: 8,
  replay: 256,
  /** Commits in one welcome or chain piece. */
  chainPiece: 100,
  /** Admissions members other than the admin may commit in a row while the admin is away (`memberAdmissions`). */
  memberAdmissions: 32,
  /** Commits back in which a leave of a key a member let in counts against `memberAdmissions`, the admin there or not. */
  memberLeaves: 256,
  pendingLeaves: 64,
  /** Leaves whose mark (`group-left`) is kept, and the epochs one names. */
  leftMarks: 64,
  /**
   * Syncs of one member answered in `syncWindowMs`: each answer may carry the chain's tail, secrets and the whole
   * store. A member catching up asks every five seconds at most, and every member syncs every thirty; one asking more
   * waits for the window.
   */
  syncAnswers: 16,
  syncWindowMs: 60_000,
  /** New name records of one member taken per `syncWindowMs`, once its signature holds (`receiveName`). As a private group's. */
  namesPerMember: 4,
  /**
   * Messages of one member taken per `messageWindowMs`, and the bytes of their sealed bodies, past what one catch-up
   * answer holds (a whole store, and the lasting frames): anyone with the link is a member, and each message taken is a
   * row in every member's app and a frame each hub passes on. The rest are not taken now and come again in a catch-up
   * (`MessagePace`).
   */
  messagesPerAuthor: 30,
  messageBytesPerAuthor: 128 * 1024,
  messageWindowMs: 10_000,
  /**
   * Frames of one catch-up answer in a slice (`CommunitySessionHooks.handled`), two slices at most not handled yet by
   * the member's app: a member back after the store filled was handed 258 at once, and an app holds 64 waiting at most
   * before 2026-10-07 (more ends the session). As a private group's (`GROUP_LIMITS.catchUpSlice`).
   */
  catchUpSlice: CATCH_UP_SLICE,
  /** Between two slices, when the member's app cannot say it handled one (`handled` resolves `false`). */
  catchUpPauseMs: CATCH_UP_PAUSE_MS,
  /**
   * A message a member handed on with its live mark (`lv`, WISP 903 § Relaying) is live here only when the time it says
   * is at most this long before my clock: the mark is that member's word, and past this it would make a catch-up ring.
   */
  liveMarkMs: 10 * 60_000,
} as const;

/**
 * After I send a member my sync: how long what comes over its edge may be its answer (a catch-up, never `live`). Each
 * frame of the answer keeps it open, since it goes a slice at a time. As a private group's.
 */
const ANSWER_WINDOW_MS = 5_000;
/**
 * My answer to a member's sync asks back with my own at least this often, though its sync says it holds nothing I
 * lack: the pending leaves it holds are in no sync, and its answer hands them on.
 */
const ASK_BACK_MS = 5 * 60_000;

/**
 * After the admin role moved to me: how long I still take the statement of the admin I took it from (WISP 903
 * § Metadata), one that was on its way while the commit reached me first. Past it, condition 4 holds as for anyone.
 * None (revision 2026-12-19; 10 minutes before): nothing a member holds tells one on its way from one that admin signed
 * after the hand-over under its last commit, so theirs is refused as soon as the role moves (`takesOver`).
 */
export const COMMUNITY_TAKEOVER_META_MS = 0;

/** What every member should know about who can read what, and what the link does, in the words the apps show. */
export const GROUP_READ_NOTE_COMMUNITY = `Anyone with the group's link can join, and any member can let people in. Everyone in the group can read everything sent while they are a member; someone removed cannot read what comes after, someone who joins later cannot read what came before. Members who were away get the last ${COMMUNITY_LIMITS.store} messages from whoever is there when they return.`;

/** A community group's link: `group2/<group id>/<entry key>` (web: `#/join/group2/…`). */
export function encodeCommunityLink(link: { g: string; host: string }): string { return `group2/${link.g}/${link.host}`; }
/** A pasted link, a `/join/…` path or the bare code (or one in words: `unwrapPasted`); null when it is not a community group's link. */
export function decodeCommunityLink(input: string): { g: string; host: string } | null {
  return readCommunityLink(input) ?? readCommunityLink(unwrapPasted(input));
}

function readCommunityLink(input: string): { g: string; host: string } | null {
  const clean = input.trim().replace(/^.*#/, "").replace(/^.*?\/join\//, "").replace(/^\/+/, "");
  const parts = clean.split("/");
  if (parts.length !== 3 || parts[0] !== "group2" || !GROUP_ID.test(parts[1]) || !MEMBER_KEY.test(parts[2])) return null;
  try { publicKeyFromZ32(parts[2]); return { g: parts[1], host: parts[2] }; } catch { return null; }
}

export type CommunityKind = "create" | "add" | "leave" | "remove" | "role" | "rotate" | "link";
const KINDS: CommunityKind[] = ["create", "add", "leave", "remove", "role", "rotate", "link"];
/** Kinds whose epoch secret is fresh: they take someone out, or start or re-key the group. */
const FRESH: ReadonlySet<CommunityKind> = new Set(["create", "leave", "remove", "rotate"]);
/**
 * Commits that make the membership history longer and the group no smaller. A committer signs one only while the
 * history keeps room for everyone else to get out after it: two commits a member (a leave or a remove is one, and a
 * leaving admin hands the role over first). The history is never compacted, and one that filled with people in it
 * took no leave, remove or handover any more. Its own rule: a history up to `COMMUNITY_LIMITS.chain` verifies as before.
 * A member takes in such a commit from someone else only when it keeps that room too (`receiveCommit`): an app that
 * does not keep it could otherwise fill the history for everyone.
 */
const GROWS: ReadonlySet<CommunityKind> = new Set(["add", "rotate", "link"]);
/**
 * Whether a history whose last commit is at `epoch`, with `roster` in it, still has room for everyone else to get out
 * before the uncompacted tail since `checkpointEpoch` (or, without a checkpoint, the whole chain) reaches `COMMUNITY_LIMITS.chain`.
 */
export function communityKeepsRoom(epoch: number, roster: Roster, checkpointEpoch?: number): boolean {
  if (checkpointEpoch !== undefined && epoch <= checkpointEpoch) return false;
  const used = checkpointEpoch === undefined ? epoch + 1 : epoch - checkpointEpoch;
  return used + 2 * (roster.length - 1) <= COMMUNITY_LIMITS.chain;
}
const keepsRoom = communityKeepsRoom;
/**
 * Kinds only the admin commits. They are final: a branch that drops one never replaces the branch
 * that has it, however long, so no member can undo a removal, a hand-over, a rotation or a link change
 * by outgrowing it with admissions.
 */
const ADMIN_ONLY: ReadonlySet<CommunityKind> = new Set(["remove", "role", "rotate", "link"]);

/**
 * The admissions signed by members other than `admin` on a branch (`before`: its commits, newest first) since the admin
 * last let someone in, rotated, changed the link or handed the role on, or since the group began. A removal or a leave
 * the admin commits does not count as the admin being there: its app commits leaves by itself, and a removal while
 * the admin clears keys let in would otherwise make room for as many more each time. An admission is a member's
 * right, and costs nothing: a key nobody holds is as good as anyone's, so without a bound one member could fill the
 * group to its cap in seconds. `COMMUNITY_LIMITS.memberAdmissions` in a row, then the admin's turn.
 * A leave among the last `COMMUNITY_LIMITS.memberLeaves` commits that ends an admission a member other than the admin
 * signed counts as one more, whether or not the admin was there since: the key leaves the roster as it was, and a
 * member that lets in keys it made up and commits their own leaves would otherwise fill the history with two commits
 * for each one the admin lets in at the door. "The admin" there is the admin when that admission went in: the people a
 * former admin let in at the door are no member's admissions, and before, once the role was handed on (as it is when
 * the admin leaves), as many of them leaving as the bound shut every member's door.
 */
export function memberAdmissions(admin: string | undefined, before: Iterable<CommunityCommit>, checkpointEpoch?: number): number {
  let n = 0, run = true, seen = 0;
  const leavers = new Set<string>();
  for (const c of before) {
    if (checkpointEpoch !== undefined && c.e <= checkpointEpoch) break;
    if (run && (c.k === "create" || c.k === "role" || (c.by === admin && c.k !== "remove" && c.k !== "leave"))) run = false;
    if (run && c.k === "add") n++;
    const recent = ++seen <= COMMUNITY_LIMITS.memberLeaves;
    if (c.k === "add" && c.s && leavers.delete(c.s) && c.by !== admin) n++;
    if (recent && c.k === "leave" && c.s) leavers.add(c.s);
    if (!run && !recent && !leavers.size) break;
    // Before a hand-over, the admin was the one who signed it.
    if (c.k === "role") admin = c.by;
  }
  return n;
}
const MEMBER_ADMISSIONS_ERROR = "Members can let no one else in until the admin does";

export interface CommunityCommit {
  v: 2;
  g: string;
  e: number;
  /** Hash of the parent commit; empty for the genesis. */
  p: string;
  k: CommunityKind;
  /** SHA-256 (hex) of the canonical roster after this commit. */
  m: string;
  by: string;
  s?: string;
  /** Entry key (`create`, `link`); empty in a `link` turns the link off. */
  x?: string;
  /** Genesis nonce: the group id derives from it and the creator. */
  n?: string;
  /** The leaver's signature, in a `leave`. */
  ls?: string;
  /**
   * The leaver's signature over the admission the leave ends (`leaveStatement3`), in a `leave`. Outside the hash and
   * the committer's signature, which an app from before computes without it: it stands by the leaver's key alone.
   */
  ls3?: string;
  ts: number;
  c: string;
  sig: string;
}

const HASH = /^[a-f0-9]{64}$/;
const TAG = /^[A-Za-z0-9_-]{43}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
const NONCE = /^[A-Za-z0-9_-]{22}$/;
const B64 = /^[A-Za-z0-9_-]*$/;

const tuple = (c: Omit<CommunityCommit, "sig">, tag = c.c) =>
  JSON.stringify([2, c.g, c.e, c.p, c.k, c.m, c.by, c.s ?? "", c.x ?? "", c.n ?? "", c.ls ?? "", c.ts, tag]);
export function communityCommitHash(c: Omit<CommunityCommit, "sig">): string { return sha256Hex(utf8Encode(tuple(c))); }
export function communityUntaggedHash(c: Omit<CommunityCommit, "sig" | "c">): string { return sha256Hex(utf8Encode(tuple({ ...c, c: "" }, ""))); }
export const shortHash = (hash: string) => hash.slice(0, 16);
export function rosterHash(roster: Roster): string { return sha256Hex(utf8Encode(JSON.stringify(roster))); }

/** The id of a community group: from its creator and a nonce, so no other genesis can claim it. */
export function communityGroupId(creator: string, nonce: string): string {
  return toBase64Url(sha256(concatBytes(utf8Encode("ghostly-group-community/1 id"), publicKeyFromZ32(creator), fromBase64Url(nonce))).slice(0, 16));
}

export const leaveStatement = (g: string, s: string) => utf8Encode(JSON.stringify(["ghostly-group/2 leave", g, s]));
/** What the member who committed a leave (`h`) had heard of the leaver then: `e:h16` → its highest number there. */
export const leftStatement = (g: string, h: string, hi: Record<string, number>) =>
  utf8Encode(JSON.stringify(["ghostly-group/2 left", g, h, Object.entries(hi).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]));
const LEFT_EPOCH = /^\d{1,15}:[a-f0-9]{16}$/;
/** A leave of one admission: `h` is the hash of the commit that last put `s` in the roster (its `add`, or the `create` it signed). */
export const leaveStatement3 = (g: string, s: string, h: string) => utf8Encode(JSON.stringify(["ghostly-group/3 leave", g, s, h]));

/**
 * Whether a leave holds after `before` (the commits before it, newest first): its `ls3` names the commit that last
 * admitted the leaver, or, without a checkpoint and from an app that signs no such statement, no earlier leave carries
 * its `ls`. Once a checkpoint compacts earlier history, every post-checkpoint leave must carry a valid `ls3` for the
 * member's current admission (`before` or `checkpoint.admitted`), so no pre-checkpoint `ls` can ever be replayed.
 */
export function leaveStands(
  leave: Pick<CommunityCommit, "g" | "s" | "ls" | "ls3">,
  before: Iterable<CommunityCommit>,
  checkpoint?: { e: number; admitted?: Record<string, string> },
): boolean {
  if (!leave.s || !leave.ls) return false;
  let admitted = false;
  for (const c of before) {
    if (checkpoint && c.e <= checkpoint.e) break;
    if (!admitted && ((c.k === "add" && c.s === leave.s) || (c.k === "create" && c.by === leave.s))) {
      admitted = true;
      if (leave.ls3 && SIG.test(leave.ls3) && verify(fromBase64Url(leave.ls3), leaveStatement3(leave.g, leave.s, communityCommitHash(c)), publicKeyFromZ32(leave.s))) return true;
      if (checkpoint) return false;
    }
    if (c.k === "leave" && c.ls === leave.ls) return false;
  }
  if (checkpoint) {
    const h = checkpoint.admitted?.[leave.s];
    return !admitted && !!h && !!leave.ls3 && SIG.test(leave.ls3) && verify(fromBase64Url(leave.ls3), leaveStatement3(leave.g, leave.s, h), publicKeyFromZ32(leave.s));
  }
  return true;
}
/** Whether a leave's `ls3` is its member's, for the admission it is in after `before` (newest first): not just a signature's shape. */
function leave3Holds(
  leave: { g: string; s: string; ls3: string },
  before: Iterable<CommunityCommit>,
  checkpoint?: { e: number; admitted?: Record<string, string> },
): boolean {
  for (const c of before) {
    if (checkpoint && c.e <= checkpoint.e) break;
    if ((c.k === "add" && c.s === leave.s) || (c.k === "create" && c.by === leave.s))
      return SIG.test(leave.ls3) && verify(fromBase64Url(leave.ls3), leaveStatement3(leave.g, leave.s, communityCommitHash(c)), publicKeyFromZ32(leave.s));
  }
  const h = checkpoint?.admitted?.[leave.s];
  return !!h && SIG.test(leave.ls3) && verify(fromBase64Url(leave.ls3), leaveStatement3(leave.g, leave.s, h), publicKeyFromZ32(leave.s));
}

/** The secret of an epoch that adds, re-roles or re-links: from the previous one and the commit. */
export function derivedSecret(previous: Uint8Array, untaggedHash: string): Uint8Array {
  return hkdf(sha256, previous, utf8Encode(untaggedHash), utf8Encode("ghostly-group/2 derived"), 32);
}

function parseCommit(raw: unknown): CommunityCommit | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const key = (v: unknown) => typeof v === "string" && MEMBER_KEY.test(v);
  if (c.v !== 2 || typeof c.g !== "string" || !GROUP_ID.test(c.g) || !Number.isSafeInteger(c.e) || (c.e as number) < 0 ||
    typeof c.p !== "string" || (c.p !== "" && !HASH.test(c.p)) || !KINDS.includes(c.k as CommunityKind) ||
    typeof c.m !== "string" || !HASH.test(c.m) || !key(c.by) || (c.s !== undefined && !key(c.s)) ||
    (c.x !== undefined && !(c.x === "" || key(c.x))) || (c.n !== undefined && (typeof c.n !== "string" || !NONCE.test(c.n))) ||
    (c.ls !== undefined && (typeof c.ls !== "string" || !SIG.test(c.ls))) ||
    !Number.isSafeInteger(c.ts) || (c.ts as number) <= 0 || typeof c.c !== "string" || !TAG.test(c.c) || typeof c.sig !== "string" || !SIG.test(c.sig)) return null;
  const out: CommunityCommit = { v: 2, g: c.g, e: c.e as number, p: c.p, k: c.k as CommunityKind, m: c.m, by: c.by as string, ts: c.ts as number, c: c.c, sig: c.sig };
  if (c.s !== undefined) out.s = c.s as string;
  if (c.x !== undefined) out.x = c.x as string;
  if (c.n !== undefined) out.n = c.n as string;
  if (c.ls !== undefined) out.ls = c.ls as string;
  // Not under the commit's hash or signature: one that is not a leave's, or not a signature, is as if absent.
  if (out.k === "leave" && typeof c.ls3 === "string" && SIG.test(c.ls3)) out.ls3 = c.ls3;
  return out;
}

/**
 * The roster a commit of this kind makes of the previous one; null when it is not allowed. `trusted`: the commit was
 * verified when it was accepted (a replay of the stored main branch), so a leave's statement is not checked again.
 */
export function communityRoster(previous: Roster | null, c: Pick<CommunityCommit, "k" | "by" | "s" | "x" | "n" | "ls" | "g">, trusted = false): Roster | null {
  if (c.k === "create") return previous === null && !c.s && !!c.x && !!c.n ? [[c.by, "admin"]] : null;
  if (!previous || !rosterHas(previous, c.by)) return null;
  const admin = rosterAdmin(previous);
  switch (c.k) {
    case "add":
      if (!c.s || c.x !== undefined || rosterHas(previous, c.s) || previous.length >= COMMUNITY_LIMITS.members) return null;
      return sortRoster([...previous, [c.s, "member"]]);
    case "leave":
      if (!c.s || c.s === c.by || c.s === admin || !rosterHas(previous, c.s) || !c.ls) return null;
      if (!trusted && !verify(fromBase64Url(c.ls), leaveStatement(c.g, c.s), publicKeyFromZ32(c.s))) return null;
      return previous.filter(([k]) => k !== c.s);
    case "remove":
      if (c.by !== admin || !c.s || c.s === c.by || !rosterHas(previous, c.s)) return null;
      return previous.filter(([k]) => k !== c.s);
    case "role":
      if (c.by !== admin || !c.s || c.s === c.by || !rosterHas(previous, c.s)) return null;
      return previous.map(([k]) => [k, k === c.s ? "admin" : "member"] as [string, GroupRole]);
    case "rotate":
      return c.by === admin && !c.s && c.x === undefined ? previous : null;
    case "link":
      return c.by === admin && !c.s && c.x !== undefined ? previous : null;
    default:
      return null;
  }
}

/**
 * One commit against its parent (null for a genesis) and the parent's roster: shape, id, link,
 * authority, roster arithmetic, roster hash and signature. The confirmation tag is checked once
 * the secret is known (a derived kind's on arrival, by a member holding the parent's: `receiveCommit`). `before`: the commits before it on its branch, newest first; given, a `leave` is held to the
 * admission it ends (`leaveStands`). A member gives it for every commit it takes in after its own admission; the chain
 * of a welcome is not held to it (`verifyCommunityChain`).
 */
export function verifyCommunityCommit(
  raw: unknown,
  parent: CommunityCommit | null,
  parentRoster: Roster | null,
  groupId?: string,
  before?: Iterable<CommunityCommit>,
  checkpoint?: { e: number; admitted?: Record<string, string> },
): { commit: CommunityCommit; roster: Roster } | { error: string } {
  const result = verifyCommunityCommitUnsigned(raw, parent, parentRoster, groupId, before, checkpoint);
  if ("error" in result) return result;
  return verify(...commitSignature(result.commit)) ? result : { error: BAD_COMMIT_SIGNATURE };
}

const BAD_COMMIT_SIGNATURE = "Membership commit signature is invalid";
/** What a commit's signature is checked over: the signature, the bytes signed and the signer's key. */
function commitSignature(commit: CommunityCommit): [Uint8Array, Uint8Array, Uint8Array] {
  return [fromBase64Url(commit.sig), utf8Encode(tuple(commit)), publicKeyFromZ32(commit.by)];
}

/** `verifyCommunityCommit` but for the signature, which the caller checks. */
function verifyCommunityCommitUnsigned(
  raw: unknown,
  parent: CommunityCommit | null,
  parentRoster: Roster | null,
  groupId?: string,
  before?: Iterable<CommunityCommit>,
  checkpoint?: { e: number; admitted?: Record<string, string> },
): { commit: CommunityCommit; roster: Roster } | { error: string } {
  const commit = parseCommit(raw);
  if (!commit) return { error: "Malformed membership commit" };
  if (groupId && commit.g !== groupId) return { error: "Commit for another group" };
  if (parent) {
    if (commit.g !== parent.g) return { error: "Commit for another group" };
    if (commit.e !== parent.e + 1) return { error: "Commit out of sequence" };
    const tailCount = checkpoint ? commit.e - checkpoint.e : commit.e + 1;
    if (tailCount <= 0 || tailCount > COMMUNITY_LIMITS.chain) return { error: "Membership chain too long" };
    if (commit.p !== communityCommitHash(parent)) return { error: "Commit does not follow its parent" };
  } else {
    if (commit.e !== 0 || commit.p !== "" || commit.k !== "create") return { error: "The chain does not start with the creation of the group" };
    if (communityGroupId(commit.by, commit.n ?? "") !== commit.g) return { error: "The group id is not this genesis's" };
  }
  if (commit.k !== "create" && commit.n !== undefined) return { error: "Malformed membership commit" };
  if (commit.k !== "leave" && commit.ls !== undefined) return { error: "Malformed membership commit" };
  const roster = communityRoster(parent ? parentRoster : null, commit);
  if (!roster) return { error: "Unauthorized or inconsistent membership change" };
  if (commit.k === "leave" && before && !leaveStands(commit, before, checkpoint)) return { error: "This leave is not for the member's current admission" };
  if (rosterHash(roster) !== commit.m) return { error: "The roster hash does not match the change" };
  return { commit, roster };
}

/**
 * A whole chain from its genesis; the rosters after each commit and the entry key at the end. What a newcomer is
 * handed: a `leave` in it is not held to the admission it ends, since a chain from before 2026-10-10 may hold a
 * member's second leave under the one statement there was, and no newcomer could enter that group again.
 */
export function verifyCommunityChain(raw: unknown, groupId?: string): VerifiedChain | { error: string } {
  const check = checkChain(raw, groupId);
  for (;;) { const step = check.next(); if (step.done) return step.value; }
}

/**
 * `verifyCommunityChain` for a client whose engine shares its page's thread: the same checks, letting the thread go every
 * `CHAIN_SLICE_MS` of them. One commit's signature takes ~2.6 ms in JavaScript on a desktop CPU, several times that on a
 * phone, so a history near `COMMUNITY_LIMITS.chain` checked at once was an app that drew nothing for 5 s and more.
 */
export async function verifyCommunityChainPaced(raw: unknown, groupId?: string): Promise<VerifiedChain | { error: string }> {
  // Each commit's signature goes to `verifyAsync` (a page's WebCrypto, ~0.1 ms against noble's ~2.5): the checks asked
  // during a slice are answered before the next one, and any no refuses the chain. A commit that breaks another rule
  // waits for the answers about the ones before it, so the chain is refused for what the sync check finds first.
  let asked: Promise<boolean>[] = [];
  const answered = async () => { const all = await Promise.all(asked); asked = []; return all.every(Boolean); };
  const check = checkChain(raw, groupId, commit => { asked.push(verifyAsync(...commitSignature(commit))); }), pause = pacer(CHAIN_SLICE_MS);
  for (;;) {
    const step = check.next();
    if (step.done) return await answered() ? step.value : { error: BAD_COMMIT_SIGNATURE };
    const paused = pause();
    if (paused) { await paused; if (!await answered()) return { error: BAD_COMMIT_SIGNATURE }; }
  }
}

/** `verifyCommunityChainPaced` checks commits for this long at most before it lets the thread go. */
const CHAIN_SLICE_MS = 5;
/** A fresh epoch's secret is sealed to members for this long at most before the thread goes (`CommunitySession.commit`). */
const SEAL_SLICE_MS = 5;

type VerifiedChain = { chain: CommunityCommit[]; roster: Roster; entry: string; rosters: Roster[] };

/** The chain's checks, one commit per step. `signature`: who checks each commit's signature instead (the caller's answer counts). */
function* checkChain(raw: unknown, groupId?: string, signature?: (commit: CommunityCommit) => void): Generator<void, VerifiedChain | { error: string }> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > COMMUNITY_LIMITS.chain) return { error: "Malformed membership chain" };
  const chain: CommunityCommit[] = [], rosters: Roster[] = [];
  let entry = "";
  for (const entryRaw of raw) {
    const parent = chain[chain.length - 1] ?? null, parentRoster = rosters[rosters.length - 1] ?? null;
    const result = signature ? verifyCommunityCommitUnsigned(entryRaw, parent, parentRoster, groupId) : verifyCommunityCommit(entryRaw, parent, parentRoster, groupId);
    if ("error" in result) return result;
    signature?.(result.commit);
    chain.push(result.commit); rosters.push(result.roster);
    if (result.commit.x !== undefined) entry = result.commit.x;
    yield;
  }
  return { chain, roster: rosters[rosters.length - 1], entry, rosters };
}

// -- checkpoints ----------------------------------------------------------------------------------

/** Domain separator for WISP 903 signed epoch checkpoints. */
export const COMMUNITY_CHECKPOINT_TAG = "ghostly-group-community/1 checkpoint" as const;

export interface CommunityDeparture {
  e: number;
  ts: number;
  k: "remove" | "leave";
  h: string;
}

export interface CommunityCheckpoint {
  v: 2;
  g: string;
  e: number;
  /** Full SHA-256 hex hash of `commit` at epoch `e`. */
  h: string;
  /** Canonical `rosterHash(roster)` at epoch `e`. */
  r: string;
  /** Active canonical roster (`[memberKey, role][]`, sorted by key) at epoch `e`. */
  roster: Roster;
  /** Active link entry key at epoch `e`, or `""` when the link is off. */
  x: string;
  /** Active admin public key at epoch `e` (the sole `"admin"` in `roster`). */
  admin: string;
  /** The signed commit at epoch `e` (`communityCommitHash(commit) === h`). */
  commit: CommunityCommit;
  /** The group's genesis `create` commit at epoch 0, binding `g` to `genesis.by` and `genesis.n`. */
  genesis: CommunityCommit;
  /** Ordered `role` commits proving unbroken admin delegation from `genesis.by` to `admin`. */
  handovers: CommunityCommit[];
  /** Member key in `roster` -> full hash of the commit (`create` or latest `add`) that admitted it. */
  admitted: Record<string, string>;
  /** Departed member keys not back in `roster` (most recent up to `COMMUNITY_LIMITS.departed`) -> `{ e, ts, k, h }`. */
  out: Record<string, CommunityDeparture>;
  /** Full SHA-256 hex hash (`communityCheckpointHash`) of the previous checkpoint, when chained. */
  prev?: string;
  ts: number;
  sig: string;
}

export interface VerifyCheckpointOptions {
  /** Known verified state or checkpoint this checkpoint must advance without rolling back or dropping handovers. */
  known?: { epoch: number; hash: string; admin: string; genesisHash?: string };
  /** Immediate predecessor checkpoint when verifying an explicit `prev` chain. */
  prevCheckpoint?: CommunityCheckpoint;
}

export type VerifiedCheckpointedChain = {
  checkpoint: CommunityCheckpoint;
  chain: CommunityCommit[];
  roster: Roster;
  entry: string;
  rosters: Roster[];
};

const checkpointTuple = (cp: Omit<CommunityCheckpoint, "sig">) =>
  JSON.stringify([
    COMMUNITY_CHECKPOINT_TAG,
    2,
    cp.g,
    cp.e,
    cp.h,
    cp.r,
    cp.roster,
    cp.x,
    cp.admin,
    communityCommitHash(cp.genesis),
    cp.handovers.map(c => communityCommitHash(c)),
    cp.roster.map(([k]) => [k, cp.admitted[k] ?? ""]),
    Object.keys(cp.out).sort().map(k => {
      const d = cp.out[k];
      return [k, d.e, d.ts, d.k, d.h];
    }),
    cp.prev ?? "",
    cp.ts,
  ]);

export function communityCheckpointHash(cp: Omit<CommunityCheckpoint, "sig">): string {
  return sha256Hex(utf8Encode(checkpointTuple(cp)));
}

function parseCanonicalRoster(raw: unknown): Roster | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > COMMUNITY_LIMITS.members) return null;
  const out: Roster = [];
  let admins = 0;
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [key, role] = entry;
    if (typeof key !== "string" || !MEMBER_KEY.test(key) || (role !== "admin" && role !== "member")) return null;
    if (i > 0 && !(out[i - 1][0] < key)) return null;
    if (role === "admin") admins++;
    out.push([key, role]);
  }
  return admins === 1 ? out : null;
}

function parseCheckpoint(raw: unknown): CommunityCheckpoint | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cp = raw as Record<string, unknown>;
  if (cp.v !== 2 || typeof cp.g !== "string" || !GROUP_ID.test(cp.g) ||
    !Number.isSafeInteger(cp.e) || (cp.e as number) < 0 ||
    typeof cp.h !== "string" || !HASH.test(cp.h) ||
    typeof cp.r !== "string" || !HASH.test(cp.r) ||
    typeof cp.x !== "string" || !(cp.x === "" || MEMBER_KEY.test(cp.x)) ||
    typeof cp.admin !== "string" || !MEMBER_KEY.test(cp.admin) ||
    !Array.isArray(cp.handovers) || cp.handovers.length > COMMUNITY_LIMITS.handovers ||
    !isObject(cp.admitted) ||
    !isObject(cp.out) ||
    (cp.prev !== undefined && (typeof cp.prev !== "string" || !HASH.test(cp.prev))) ||
    !Number.isSafeInteger(cp.ts) || (cp.ts as number) <= 0 ||
    typeof cp.sig !== "string" || !SIG.test(cp.sig)) return null;
  const roster = parseCanonicalRoster(cp.roster);
  const commit = parseCommit(cp.commit);
  const genesis = parseCommit(cp.genesis);
  if (!roster || !commit || !genesis) return null;
  const handovers: CommunityCommit[] = [];
  for (const item of cp.handovers) {
    const parsed = parseCommit(item);
    if (!parsed || parsed.k !== "role") return null;
    handovers.push(parsed);
  }
  if (Object.keys(cp.admitted).length !== roster.length) return null;
  const admitted: Record<string, string> = {};
  for (const [key] of roster) {
    if (!Object.prototype.hasOwnProperty.call(cp.admitted, key)) return null;
    const val = (cp.admitted as Record<string, unknown>)[key];
    if (typeof val !== "string" || !HASH.test(val)) return null;
    admitted[key] = val;
  }
  const outKeys = Object.keys(cp.out);
  if (outKeys.length > COMMUNITY_LIMITS.departed || ((cp.e as number) === 0 && outKeys.length > 0)) return null;
  const out: Record<string, CommunityDeparture> = {};
  const seenOutEpochs = new Set<number>(), seenOutHashes = new Set<string>();
  for (const key of outKeys) {
    if (!MEMBER_KEY.test(key) || rosterHas(roster, key)) return null;
    const rawDep = (cp.out as Record<string, unknown>)[key];
    if (!isObject(rawDep)) return null;
    const { e, ts, k, h } = rawDep as Record<string, unknown>;
    if (!Number.isSafeInteger(e) || (e as number) <= 0 || (e as number) > (cp.e as number) ||
      !Number.isSafeInteger(ts) || (ts as number) <= 0 ||
      (k !== "remove" && k !== "leave") ||
      typeof h !== "string" || !HASH.test(h)) return null;
    if (seenOutEpochs.has(e as number) || seenOutHashes.has(h)) return null;
    seenOutEpochs.add(e as number);
    seenOutHashes.add(h);
    out[key] = { e: e as number, ts: ts as number, k, h };
  }
  const parsed: CommunityCheckpoint = {
    v: 2, g: cp.g, e: cp.e as number, h: cp.h, r: cp.r, roster, x: cp.x, admin: cp.admin,
    commit, genesis, handovers, admitted, out, ts: cp.ts as number, sig: cp.sig,
  };
  if (cp.prev !== undefined) parsed.prev = cp.prev;
  return parsed;
}

function checkpointAdminAt(cp: Pick<CommunityCheckpoint, "genesis" | "handovers">, epoch: number): string {
  let admin = cp.genesis.by;
  for (const r of cp.handovers) {
    if (r.e > epoch) break;
    if (r.s) admin = r.s;
  }
  return admin;
}

function checkpointCommitConsistent(cp: CommunityCheckpoint): string | null {
  const c = cp.commit;
  if (c.g !== cp.g || c.e !== cp.e || c.m !== cp.r) return "Checkpoint commit does not match checkpoint";
  if (communityCommitHash(c) !== cp.h) return "Checkpoint commit hash does not match";
  if (cp.e === 0 ? c.p !== "" : c.p === "") return "Checkpoint commit does not match checkpoint";
  if (cp.e === 1 && c.p !== communityCommitHash(cp.genesis)) return "Checkpoint commit does not match checkpoint";
  for (const [key, dep] of Object.entries(cp.out)) {
    if ((dep.e === cp.e || dep.h === cp.h) && (c.k !== dep.k || c.s !== key || c.ts !== dep.ts || dep.e !== cp.e || dep.h !== cp.h))
      return "Checkpoint commit does not match checkpoint";
  }
  switch (c.k) {
    case "create":
      if (cp.e !== 0 || cp.handovers.length !== 0 || cp.roster.length !== 1 || c.by !== cp.admin || c.x !== cp.x || cp.admitted[cp.admin] !== cp.h)
        return "Checkpoint commit does not match checkpoint";
      return null;
    case "add":
      if (cp.e === 0 || !c.s || c.x !== undefined || !rosterHas(cp.roster, c.s) || !rosterHas(cp.roster, c.by) || cp.admitted[c.s] !== cp.h)
        return "Checkpoint commit does not match checkpoint";
      return null;
    case "leave": {
      if (cp.e === 0 || !c.s || c.s === c.by || rosterHas(cp.roster, c.s) || !rosterHas(cp.roster, c.by) || !c.ls ||
        !verify(fromBase64Url(c.ls), leaveStatement(cp.g, c.s), publicKeyFromZ32(c.s)))
        return "Checkpoint commit does not match checkpoint";
      const d = cp.out[c.s];
      if (!d || d.e !== cp.e || d.ts !== c.ts || d.k !== "leave" || d.h !== cp.h)
        return "Checkpoint commit does not match checkpoint";
      return null;
    }
    case "remove": {
      if (cp.e === 0 || c.by !== cp.admin || !c.s || c.s === c.by || rosterHas(cp.roster, c.s))
        return "Checkpoint commit does not match checkpoint";
      const d = cp.out[c.s];
      if (!d || d.e !== cp.e || d.ts !== c.ts || d.k !== "remove" || d.h !== cp.h)
        return "Checkpoint commit does not match checkpoint";
      return null;
    }
    case "role":
      if (cp.e === 0 || !c.s || c.s !== cp.admin || c.by === cp.admin || !rosterHas(cp.roster, c.by) ||
        cp.handovers.length === 0 || communityCommitHash(cp.handovers[cp.handovers.length - 1]) !== cp.h)
        return "Checkpoint commit does not match checkpoint";
      return null;
    case "rotate":
      if (cp.e === 0 || c.by !== cp.admin || c.s !== undefined || c.x !== undefined)
        return "Checkpoint commit does not match checkpoint";
      return null;
    case "link":
      if (cp.e === 0 || c.by !== cp.admin || c.s !== undefined || c.x !== cp.x)
        return "Checkpoint commit does not match checkpoint";
      return null;
  }
}

function collapseHandoverSlice(startAdmin: string, slice: readonly CommunityCommit[], budgetAfter: number): CommunityCommit[] {
  const reduced: CommunityCommit[] = [];
  const atKey = new Map<string, number>([[startAdmin, 0]]);
  for (let i = 0; i < slice.length; i++) {
    const c = slice[i];
    const remainingAfter = (slice.length - 1 - i) + budgetAfter;
    const seenAt = c.s ? atKey.get(c.s) : undefined;
    if (seenAt !== undefined && reduced.length + 1 + remainingAfter > COMMUNITY_LIMITS.handovers) {
      const removed = reduced.splice(seenAt);
      for (const dropped of removed) if (dropped.s && dropped.s !== c.s) atKey.delete(dropped.s);
    } else {
      reduced.push(c);
      if (c.s && !atKey.has(c.s)) atKey.set(c.s, reduced.length);
    }
  }
  return reduced;
}

function compactHandovers(genesisBy: string, handovers: readonly CommunityCommit[], anchorEpoch?: number): CommunityCommit[] {
  if (handovers.length <= COMMUNITY_LIMITS.handovers) return [...handovers];
  const keepTail = COMMUNITY_LIMITS.handovers >> 1;
  const head = handovers.slice(0, handovers.length - keepTail);
  const tail = handovers.slice(handovers.length - keepTail);
  if (anchorEpoch === undefined) return [...collapseHandoverSlice(genesisBy, head, tail.length), ...tail];
  let split = 0;
  while (split < head.length && head[split].e <= anchorEpoch) split++;
  const pre = collapseHandoverSlice(genesisBy, head.slice(0, split), (head.length - split) + tail.length);
  const anchorAdmin = pre.length > 0 ? pre[pre.length - 1].s ?? genesisBy : genesisBy;
  const post = collapseHandoverSlice(anchorAdmin, head.slice(split), pre.length + tail.length);
  return [...pre, ...post, ...tail];
}

function* checkCheckpoint(raw: unknown, groupId?: string, options?: VerifyCheckpointOptions): Generator<void, { checkpoint: CommunityCheckpoint } | { error: string }> {
  const cp = parseCheckpoint(raw);
  if (!cp) return { error: "Malformed community checkpoint" };
  if (groupId && cp.g !== groupId) return { error: "Checkpoint for another group" };
  if (cp.e === 0 && cp.prev !== undefined) return { error: "Genesis checkpoint cannot have a predecessor" };
  if (rosterAdmin(cp.roster) !== cp.admin) return { error: "Checkpoint signer is not the roster admin" };
  if (rosterHash(cp.roster) !== cp.r) return { error: "Checkpoint roster hash does not match" };
  const genesisResult = verifyCommunityCommit(cp.genesis, null, null, cp.g);
  if ("error" in genesisResult) return { error: genesisResult.error };
  const commitError = checkpointCommitConsistent(cp);
  if (commitError) return { error: commitError };
  if (cp.e === 0 && cp.h !== communityCommitHash(cp.genesis)) return { error: "Checkpoint commit hash does not match" };
  yield;
  let expectedAdmin = cp.genesis.by;
  let prevEpoch = 0;
  for (const roleCommit of cp.handovers) {
    if (roleCommit.g !== cp.g) return { error: "Checkpoint handover for another group" };
    if (!roleCommit.s || roleCommit.s === roleCommit.by || roleCommit.p === "" ||
      (roleCommit.e === 1 && roleCommit.p !== communityCommitHash(cp.genesis)) ||
      roleCommit.x !== undefined || roleCommit.n !== undefined || roleCommit.ls !== undefined)
      return { error: "Malformed checkpoint handover" };
    if (roleCommit.e <= prevEpoch || roleCommit.e > cp.e || (roleCommit.e === cp.e && cp.commit.k !== "role"))
      return { error: "Checkpoint handover out of sequence" };
    if (roleCommit.by !== expectedAdmin) return { error: "Checkpoint handover breaks admin authority chain" };
    if (!verify(fromBase64Url(roleCommit.sig), utf8Encode(tuple(roleCommit)), publicKeyFromZ32(roleCommit.by)))
      return { error: "Checkpoint handover signature is invalid" };
    expectedAdmin = roleCommit.s;
    prevEpoch = roleCommit.e;
    yield;
  }
  if (expectedAdmin !== cp.admin) return { error: "Checkpoint signer is not authorized by handover chain" };
  const sigVerifiedAlready = cp.e === 0
    ? cp.commit.sig === cp.genesis.sig
    : cp.commit.k === "role" && cp.commit.sig === cp.handovers[cp.handovers.length - 1]?.sig;
  if (!sigVerifiedAlready) {
    if (!verify(fromBase64Url(cp.commit.sig), utf8Encode(tuple(cp.commit)), publicKeyFromZ32(cp.commit.by)))
      return { error: "Checkpoint commit signature is invalid" };
    yield;
  }
  if (!verify(fromBase64Url(cp.sig), utf8Encode(checkpointTuple(cp)), publicKeyFromZ32(cp.admin)))
    return { error: "Checkpoint signature is invalid" };
  if (options?.prevCheckpoint) {
    const prev = parseCheckpoint(options.prevCheckpoint);
    if (!prev || !verify(fromBase64Url(prev.sig), utf8Encode(checkpointTuple(prev)), publicKeyFromZ32(prev.admin)))
      return { error: "Invalid previous checkpoint" };
    if (prev.g !== cp.g) return { error: "Checkpoint for another group" };
    if (cp.e <= prev.e) return { error: "Checkpoint does not advance previous checkpoint" };
    if (cp.prev !== communityCheckpointHash(prev)) return { error: "Checkpoint previous hash does not match" };
    if (communityCommitHash(cp.genesis) !== communityCommitHash(prev.genesis)) return { error: "Checkpoint genesis does not match" };
    if (checkpointAdminAt(cp, prev.e) !== prev.admin) return { error: "Checkpoint drops a known admin handover" };
  }
  if (options?.known) {
    const { known } = options;
    if (cp.e < known.epoch) return { error: "Checkpoint rolls back a newer epoch" };
    if (cp.e === known.epoch && (cp.h !== known.hash || cp.admin !== known.admin))
      return { error: "Checkpoint conflicts with known epoch" };
    if (known.genesisHash && communityCommitHash(cp.genesis) !== known.genesisHash)
      return { error: "Checkpoint genesis does not match" };
    if (checkpointAdminAt(cp, known.epoch) !== known.admin)
      return { error: "Checkpoint drops a known admin handover" };
  }
  return { checkpoint: cp };
}

/** Verifies a signed epoch checkpoint against the group's genesis, admin handover chain, roster hash and optional known state. */
export function verifyCommunityCheckpoint(raw: unknown, groupId?: string, options?: VerifyCheckpointOptions): { checkpoint: CommunityCheckpoint } | { error: string } {
  const check = checkCheckpoint(raw, groupId, options);
  for (;;) { const step = check.next(); if (step.done) return step.value; }
}

function* checkChainFromCheckpoint(
  rawCheckpoint: unknown,
  rawTail: unknown,
  groupId?: string,
  options?: VerifyCheckpointOptions,
): Generator<void, VerifiedCheckpointedChain | { error: string }> {
  if (!Array.isArray(rawTail)) return { error: "Malformed membership chain" };
  if (rawTail.length > COMMUNITY_LIMITS.chain) return { error: "Membership chain too long" };
  const verifiedCp = yield* checkCheckpoint(rawCheckpoint, groupId, options);
  if ("error" in verifiedCp) return verifiedCp;
  const cp = verifiedCp.checkpoint;
  const chain: CommunityCommit[] = [], rosters: Roster[] = [];
  let parentCommit = cp.commit, parentRoster = cp.roster, entry = cp.x;
  for (const entryRaw of rawTail) {
    const before = (function* () { for (let i = chain.length - 1; i >= 0; i--) yield chain[i]; })();
    const result = verifyCommunityCommit(entryRaw, parentCommit, parentRoster, cp.g, before, cp);
    if ("error" in result) return result;
    parentCommit = result.commit;
    parentRoster = result.roster;
    chain.push(result.commit);
    rosters.push(result.roster);
    if (result.commit.x !== undefined) entry = result.commit.x;
    yield;
  }
  return { checkpoint: cp, chain, roster: parentRoster, entry, rosters };
}

/** Verifies a signed checkpoint and up to `COMMUNITY_LIMITS.chain` tail commits starting at `checkpoint.e + 1`. */
export function verifyCommunityChainFromCheckpoint(
  rawCheckpoint: unknown,
  rawTail: unknown,
  groupId?: string,
  options?: VerifyCheckpointOptions,
): VerifiedCheckpointedChain | { error: string } {
  const check = checkChainFromCheckpoint(rawCheckpoint, rawTail, groupId, options);
  for (;;) { const step = check.next(); if (step.done) return step.value; }
}

/** `verifyCommunityChainFromCheckpoint`, yielding every `CHAIN_SLICE_MS` so a shared UI thread never stalls. */
export async function verifyCommunityChainFromCheckpointPaced(
  rawCheckpoint: unknown,
  rawTail: unknown,
  groupId?: string,
  options?: VerifyCheckpointOptions,
): Promise<VerifiedCheckpointedChain | { error: string }> {
  const check = checkChainFromCheckpoint(rawCheckpoint, rawTail, groupId, options), pause = pacer(CHAIN_SLICE_MS);
  for (;;) { const step = check.next(); if (step.done) return step.value; await pause(); }
}

function trimDepartures(outMap: ReadonlyMap<string, CommunityDeparture>): Record<string, CommunityDeparture> {
  const entries = [...outMap.entries()].sort((a, b) => b[1].e - a[1].e).slice(0, COMMUNITY_LIMITS.departed);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

/**
 * Signs a canonical epoch checkpoint at the tip of `commits` (either a full chain from genesis, or the tail commits
 * following `prevCheckpoint`). Only the active admin at that tip may sign.
 */
export function createCommunityCheckpoint(input: {
  commits: readonly CommunityCommit[];
  adminSeed: Uint8Array;
  prevCheckpoint?: CommunityCheckpoint;
  ts?: number;
}): { checkpoint: CommunityCheckpoint } | { error: string } {
  if (!input || !(input.adminSeed instanceof Uint8Array) || input.adminSeed.length !== 32)
    return { error: "Invalid admin seed" };
  const ts = input.ts ?? Date.now();
  if (!Number.isSafeInteger(ts) || ts <= 0) return { error: "Invalid checkpoint timestamp" };
  const signer = identityFromSeed(input.adminSeed);
  if (!input.prevCheckpoint) {
    const verified = verifyCommunityChain(input.commits);
    if ("error" in verified) return verified;
    const { chain, roster, entry } = verified;
    const admin = rosterAdmin(roster);
    if (admin !== signer.pubKeyZ32) return { error: "Only the current admin can sign a checkpoint" };
    const genesis = chain[0], commit = chain[chain.length - 1], h = communityCommitHash(commit);
    const admittedMap = new Map<string, string>();
    const outMap = new Map<string, CommunityDeparture>();
    for (const c of chain) {
      const ch = communityCommitHash(c);
      if (c.k === "create") admittedMap.set(c.by, ch);
      else if (c.k === "add" && c.s) { admittedMap.set(c.s, ch); outMap.delete(c.s); }
      else if ((c.k === "leave" || c.k === "remove") && c.s) {
        admittedMap.delete(c.s);
        outMap.set(c.s, { e: c.e, ts: c.ts, k: c.k, h: ch });
      }
    }
    const admitted = Object.fromEntries(roster.map(([k]) => [k, admittedMap.get(k)!]));
    const out = trimDepartures(outMap);
    const handovers = compactHandovers(genesis.by, chain.filter(c => c.k === "role"));
    if (handovers.length > COMMUNITY_LIMITS.handovers) return { error: "Too many admin handovers for a checkpoint" };
    const draft: Omit<CommunityCheckpoint, "sig"> = {
      v: 2, g: genesis.g, e: commit.e, h, r: rosterHash(roster), roster, x: entry, admin,
      commit, genesis, handovers, admitted, out, ts,
    };
    return { checkpoint: { ...draft, sig: toBase64Url(sign(utf8Encode(checkpointTuple(draft)), signer.seed)) } };
  }
  if (!Array.isArray(input.commits) || input.commits.length === 0)
    return { error: "Checkpoint must advance previous checkpoint" };
  const verified = verifyCommunityChainFromCheckpoint(input.prevCheckpoint, input.commits);
  if ("error" in verified) return verified;
  const { checkpoint: prev, chain, roster, entry } = verified;
  const admin = rosterAdmin(roster);
  if (admin !== signer.pubKeyZ32) return { error: "Only the current admin can sign a checkpoint" };
  const genesis = prev.genesis, commit = chain[chain.length - 1], h = communityCommitHash(commit);
  const admittedMap = new Map<string, string>(Object.entries(prev.admitted));
  const outMap = new Map<string, CommunityDeparture>(Object.entries(prev.out));
  for (const c of chain) {
    const ch = communityCommitHash(c);
    if (c.k === "add" && c.s) { admittedMap.set(c.s, ch); outMap.delete(c.s); }
    else if ((c.k === "leave" || c.k === "remove") && c.s) {
      admittedMap.delete(c.s);
      outMap.set(c.s, { e: c.e, ts: c.ts, k: c.k, h: ch });
    }
  }
  const admitted = Object.fromEntries(roster.map(([k]) => [k, admittedMap.get(k)!]));
  const out = trimDepartures(outMap);
  const handovers = compactHandovers(genesis.by, [...prev.handovers, ...chain.filter(c => c.k === "role")], prev.e);
  if (handovers.length > COMMUNITY_LIMITS.handovers) return { error: "Too many admin handovers for a checkpoint" };
  const draft: Omit<CommunityCheckpoint, "sig"> = {
    v: 2, g: genesis.g, e: commit.e, h, r: rosterHash(roster), roster, x: entry, admin,
    commit, genesis, handovers, admitted, out, prev: communityCheckpointHash(prev), ts,
  };
  return { checkpoint: { ...draft, sig: toBase64Url(sign(utf8Encode(checkpointTuple(draft)), signer.seed)) } };
}

// -- frames ---------------------------------------------------------------------------------------

export interface CommunityMessageFrame { t: "group-msg"; v: 2; g: string; e: number; h: string; s: string; n: number; ts: number; nn: string; c: string; sig: string }
export interface CommunityCommitFrame { t: "group-commit"; v: 2; g: string; commit: CommunityCommit }
/** An epoch secret sealed to one member (`to`): relayed by hubs to whoever holds that member's edge. */
export interface CommunitySecretFrame { t: "group-secret"; v: 2; g: string; to: string; h: string; s: SealedSecret }
export interface CommunitySecretsFrame { t: "group-secrets"; v: 2; g: string; secrets: { h: string; s: SealedSecret }[] }
/** `loc`: hashes of my branch at 1, 2, 4, 8… commits back from my tip, so whoever is on another branch finds where we part. */
/** `nt`: a tag of the name records I hold (`namesTag`). */
export interface CommunitySyncFrame { t: "group-sync"; v: 2; g: string; e: number; h: string; loc?: string[]; have: Record<string, Record<string, number>>; secrets: string[]; mt?: string; nt?: string }
/**
 * A member's name record (`k`, version `nv`), sealed under the epoch of commit `e`/`h` (WISP 903 § Messages, "The name
 * record"): the box opens to `{ nm, sig }`, `sig` the member's signature over the name, which names no epoch.
 */
export interface CommunityNameFrame { t: "group-name"; v: 2; g: string; e: number; h: string; k: string; nv: number; nn: string; c: string }
/** A member's name as it signed it: `nf`, on my own, the floor it was signed under (`CommunitySessionHooks.seqFloor`). */
export interface CommunityNameRecord { v: number; nm: string; sig: string; nf?: number }
export interface CommunityLeaveFrame { t: "group-leave"; v: 2; g: string; s: string; ls: string; ls3?: string }
/**
 * The mark of a leave (`h`, the commit's full hash), signed by the member who committed it: how far it had heard the
 * leaver in each epoch. What the leaver wrote past it is not taken (WISP 903 § Leaving and removal).
 */
export interface CommunityLeftFrame { t: "group-left"; v: 2; g: string; h: string; hi: Record<string, number>; sig: string }
/** The seed of the link's current entry key, sealed to one member: after a `link` commit, or at a sync. */
export interface CommunityEntryFrame { t: "group-entry"; v: 2; g: string; to: string; x: string; s: SealedSecret }
export interface CommunityInviteFrame { t: "group-invite"; v: 2; g: string; name: string; admin: string; e: number; n: number }
export interface CommunityChainFrame { t: "group-chain"; v: 2; g: string; commits: CommunityCommit[] }
export interface CommunityWelcomeFrame {
  t: "group-welcome"; v: 2; g: string; name: string; commits: CommunityCommit[];
  checkpoint?: CommunityCheckpoint;
  secrets: { h: string; s: SealedSecret }[]; rv: SealedSecret; entry: SealedSecret;
}
export type CommunityFrame = CommunityMessageFrame | CommunityCommitFrame | CommunitySecretFrame | CommunitySecretsFrame | CommunitySyncFrame | CommunityLeaveFrame | CommunityLeftFrame | CommunityEntryFrame | CommunityNameFrame | GroupMetaFrame;

export type CommunityStatus = "active" | "left" | "removed" | "forked" | "lost";

export interface CommunityState {
  id: string;
  name: string;
  profile: typeof COMMUNITY_PROFILE;
  seedB64: string;
  createdAt: number;
  /** Signed epoch checkpoint anchoring a compacted chain (`chain[0]` is `checkpoint.commit`). Absent before the first checkpoint. */
  checkpoint?: CommunityCheckpoint;
  /** Recent main-branch commits compacted before `checkpoint.e` (up to `COMMUNITY_LIMITS.side`), kept locally for `farewell` and `group-left`. */
  compacted?: CommunityCommit[];
  /** The branch followed, from the genesis (or from `checkpoint.commit` once compacted). */
  chain: CommunityCommit[];
  /** Commits known off it, within the window: losing branches, or a better one being assembled. */
  side: CommunityCommit[];
  /** Commit hash (full) → epoch secret (base64url). */
  secrets: Record<string, string>;
  /** The group's link: its entry key and seed (every member holds the seed); empty key when off. */
  entry: { key: string; seedB64: string };
  /** Rendezvous secret: the beacon and lobbies derive from it. */
  rv: string;
  status: CommunityStatus;
  statusReason?: string;
  /** My next sequence number under the commit `seqH` (full hash). */
  seq: number;
  seqH: string;
  /**
   * Sender → `e:h16` → highest seen and the window below it. `gap`: the lowest number missing below it, how many syncs
   * asked for it and when the last did (`haveOf`); `floor`: what is missing at or below it is given up.
   */
  seen: Record<string, Record<string, { high: number; window: number[]; gap?: [number, number, number]; floor?: number }>>;
  nicks: Record<string, string>;
  /**
   * Member → the time of the frame its name in `nicks` came from, or of the moment an edge last said it (`setNick`): a
   * name from an older frame is not taken. A time past `COMMUNITY_LIMITS.lastingAheadMs` ahead of my clock is kept, but
   * gives way to a frame within it. Absent in older states.
   */
  nickAt?: Record<string, number>;
  /** Member → the latest name record it signed that I hold, mine included (`receiveName`). Absent in older states. */
  names?: Record<string, CommunityNameRecord>;
  /** Recent frames from everyone (mine included), oldest first. */
  store: CommunityMessageFrame[];
  /**
   * Kind → the newest application frame of that kind that says the group's state (`CommunitySessionHooks.lasting`),
   * kept when the store rolls past it, and handed with a catch-up to a member who lacks it. Absent in older states.
   */
  lasting?: Record<string, CommunityMessageFrame>;
  /**
   * Kind → the order the kept frame of `lasting` was taken by (`CommunitySessionHooks.lastingRank`, else its time).
   * Absent in older states, or for a kind kept before: its frame's time.
   */
  lastingRank?: Record<string, number>;
  /**
   * Message id → application frames about it (`CommunitySessionHooks.about`) taken before it came, as `storeKey`s of
   * frames in `store`, oldest first: handed to the app again with the message (`handEarly`). Absent in older states.
   */
  early?: Record<string, string[]>;
  /**
   * Frames of mine no edge took when I said them (none was up), as `e:h16:n`, oldest first: the first member I reach
   * may have joined after I sealed them, and carries them all the same (see `receiveSync`). Absent in older states.
   */
  unheard?: string[];
  /**
   * Frames of mine no edge took when I said them, kept until they were looked at for saying again under a newer
   * commit (`resealBehind`), as `e:h16:n`, oldest first. Unlike `unheard`, handing one on does not take it out.
   * Absent in older states.
   */
  alone?: string[];
  /**
   * My texts saved here (counter, frame in `store`) whose message row may not be stored or whose frame may not have gone
   * yet, as `e:h16:n`, oldest first: an app killed in between stores and says them when it opens again (`resume`), so the
   * number is never given to another text. Absent in older states.
   */
  unsaid?: string[];
  /** Leave requests waiting for a member to commit them. */
  pendingLeaves: { s: string; ls: string; ls3?: string }[];
  /** Leave commit (full hash) → its mark, as its committer signed it (`group-left`), oldest first. Absent in older states. */
  left?: Record<string, { hi: Record<string, number>; sig: string }>;
  /** The group's metadata (its picture), as the admin last signed it and I accepted it. */
  meta?: GroupMeta;
  /** A few statements I held before `meta`, oldest first, for a member back from away (`keepPastGroupMeta`). Absent in older states. */
  metaPast?: GroupMeta[];
}

/** My counter as `CommunitySessionHooks.saveSeq` saves it alone: my next sequence number under the commit `seqH` (full hash). */
export interface CommunitySeq { seq: number; seqH: string }

/**
 * The state as it was last saved whole, its counter raised to the one saved alone since (`CommunitySessionHooks.saveSeq`)
 * under the same commit: what a fleeting frame spent after the last whole save is never sealed again. One under another
 * commit is older than the state's (a fleeting frame saves the counter alone only under the commit the state was last
 * saved whole with) and counts for nothing; so does one below the state's.
 */
export function communitySeqAtLoad(state: CommunityState, saved: CommunitySeq | undefined): CommunityState {
  if (saved && saved.seqH === state.seqH && Number.isSafeInteger(saved.seq) && saved.seq > state.seq) state.seq = saved.seq;
  return state;
}

/**
 * `frame`: the frame the message came in, as it is kept to hand on to a member who missed it (without a live mark). An
 * app may keep it with the message it stores.
 * `live`: it came as it was written (revision 2026-11-03): straight from its author over the author's own edge, not in
 * the author's answer to my sync and not one that waited for a commit or a secret; or handed on at once by the member
 * at the other end of the edge, whose live mark names itself (`lv`), the time it says at most `liveMarkMs` before my
 * clock. How long it took then says how far the author's clock is from mine.
 */
export interface CommunityIncomingMessage { id: string; sender: string; epoch: number; seq: number; timestamp: number; text: string; mentions?: GroupMention[]; reply?: WireReply; forwarded?: number; card?: StatusCard; file?: GroupFileMeta; frame?: CommunityMessageFrame; live?: true }
/**
 * What an application sends through the group rather than as text: `frame` for everyone in the epoch (the group
 * reads it, as it reads text), or, in `pair`, a payload only `to` can open. Delivered once, like a message: the
 * frame identity (sender, epoch, commit, sequence) deduplicates it across hubs and catch-ups.
 */
export interface CommunityIncomingApp { id: string; sender: string; epoch: number; timestamp: number; frame: Record<string, unknown> }
export interface CommunityIncomingPair { id: string; sender: string; epoch: number; timestamp: number; payload: Record<string, unknown> }

export interface CommunitySessionHooks {
  save(state: CommunityState): Promise<void>;
  /**
   * My counter alone (`seq` under the commit `seqH`), saved for a fleeting frame I send (`fleeting`: a call's presence
   * and signals, every few seconds through a call): its number is spent, and nothing else it changes is kept. Durable
   * once it resolves, as `save`; the app raises the saved state's counter to it when it opens again
   * (`communitySeqAtLoad`). Absent: the whole state is saved for each, as before.
   */
  saveSeq?(counter: CommunitySeq): Promise<void>;
  /** To everyone this member has an edge to (hubs relay it on). Returns how many edges took it; nothing when the host does not say. */
  broadcast(frame: CommunityFrame): number | void;
  /** To the member at the other end of an edge, if there is one: `false` when the edge did not take it. */
  direct(to: string, frame: CommunityFrame): boolean | void;
  /** To one member, wherever they are: over their edge if I have it, else to the hubs with `to`. */
  addressed(to: string, frame: CommunitySecretFrame | CommunityEntryFrame): void;
  /** `true`: the app stored the message's `frame` with it, durably, so the saved state need not carry that frame. */
  message(message: CommunityIncomingMessage): Promise<boolean | void> | boolean | void;
  /** A frame the app holds with its message (`id`) is no longer kept to hand on: newer ones took its place, or I am out. */
  forgetFrame?(id: string): void;
  /**
   * Whether an application frame (mine or a member's) says the group's state rather than news, and of which kind: the
   * newest frame of each kind is kept past the store and handed with every catch-up to a member who lacks it, however
   * much was said since (a pin, which travels once: a member away past 256 frames never got it, agents#1095).
   * Undefined for anything else. Asked once the frame is read, before the `app` hook.
   */
  lasting?(message: CommunityIncomingApp): string | undefined;
  /**
   * The order of a lasting frame among those of its kind, as the app orders what it says live (a pin: its number, which
   * stays past the pin shown when the admin's clock went back). Undefined: the frame's time, its author's clock.
   */
  lastingRank?(message: CommunityIncomingApp): number | undefined;
  /**
   * Whether an application frame (mine or a member's) is only a hint (a `group-have`, WISP 503): relayed live like any
   * frame, but never kept, so it takes no place among those a member back from away gets.
   */
  fleeting?(frame: Record<string, unknown>): boolean;
  /**
   * The message an application frame is about (an edit's, a reaction's), by its id. One that comes before its message
   * is handed to the app again when the message comes: the app holds it in memory a while only, and its frame counts as
   * taken here, so no catch-up hands it again.
   */
  about?(frame: Record<string, unknown>): string | undefined;
  /** An application frame for the group (see `sendApp`). */
  app?(message: CommunityIncomingApp): Promise<void> | void;
  /** A payload another member sealed to me (see `sendPair`). Payloads to others are carried, never opened. */
  pair?(message: CommunityIncomingPair): Promise<void> | void;
  changed(): void;
  /**
   * The group's name or picture changed (set, replaced or removed), by `by`, in a statement signed at `at`. `by` is
   * undefined when the signer may only have signed again what an admin before them set (`metaAuthor`).
   */
  metaChanged?(by: string | undefined, change: GroupMetaChange, at: number): void;
  /** A frame that waited here (a commit ahead of its parent) and is now placed: a hub passes it on. */
  relay?(frame: CommunityFrame): void;
  /** The engine's clock, for how often a member is asked for what I lack (defaults to Date.now). */
  clock?(): number;
  /** The name my app shares, for my name record (`sayName`); none: I say no record. */
  nick?(): string | undefined;
  /**
   * The lowest sequence number this member sends at, under any head (WISP 06 § Raised counters): 0 for a profile that
   * never took over or was never restored. A copy started from older state sends above every number the copy it
   * replaced may have used, so the other members do not drop its frames as already seen. The beacon packs the number
   * in 32 bits, so a floor stays well under 2^32.
   */
  seqFloor?(): number;
  /**
   * Whether this device may sign commits for the group (WISP 06 § Forced takeover): false after a forced takeover or a
   * restore, until the person turns on "Manage groups from this device" there. Then no commit is signed: no admission
   * at the door, no leave committed for another member, no admin change. Absent: true.
   */
  adminWork?(): boolean;
  /**
   * Whether a fresh turn read says this device is the active one (WISP 06 § When a device checks), asked before every
   * commit: two devices that both think they are active would each commit after one parent. No: the commit is refused
   * (`groupTurnUnconfirmed`), and leave requests wait for the next try. Absent: yes.
   */
  adminTurn?(): Promise<boolean>;
  /**
   * Resolves once the member's app handled every frame sent to it so far (it answers a ping in the order frames come),
   * or `false` when it cannot tell (no session, or an app that answers no ping): a catch-up answer then waits
   * `COMMUNITY_LIMITS.catchUpPauseMs` between slices; `"late"` when it answers pings but has not handled them yet, and
   * the answer asks again. Absent: an answer goes all at once, as before 2026-10-07.
   */
  handled?(to: string): Promise<CatchUpHandled>;
  /**
   * Whether message `id` was deleted for everyone (WISP 400 § Delete for everyone), by its author or here: a frame of it
   * that comes (a catch-up, a hub passing it on) is not taken, kept or passed on. Absent: none is.
   */
  removed?(id: string): boolean;
}

const MAX_TEXT_BOX = Math.ceil((COMMUNITY_LIMITS.textBytes + 256 + 16) * 4 / 3) + 4;
const secretAad = (g: string, h: string, member: string) => JSON.stringify(["ghostly-group/2 secret", g, h, member]);
const rvAad = (g: string, member: string) => JSON.stringify(["ghostly-group/2 rendezvous", g, member]);
const entryAad = (g: string, member: string) => JSON.stringify(["ghostly-group/2 entry", g, member]);
const messageAad = (f: Pick<CommunityMessageFrame, "g" | "e" | "h" | "s" | "n" | "ts">) => JSON.stringify([f.g, f.e, f.h, f.s, f.n, f.ts]);
/** A pair payload is bound to the frame that carries it, and to whom it is for. */
const pairAad = (f: Pick<CommunityMessageFrame, "g" | "e" | "h" | "s" | "n" | "ts">, to: string) => JSON.stringify(["ghostly-group/2 pair", f.g, f.e, f.h, f.s, f.n, f.ts, to]);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const messageSigned = (f: Omit<CommunityMessageFrame, "sig" | "t" | "v">) => utf8Encode(JSON.stringify(["ghostly-group/2 msg", f.g, f.e, f.h, f.s, f.n, f.ts, f.nn, f.c]));
export const communityMessageId = (sender: string, epoch: number, h: string, seq: number) => `${sender}:${epoch}:${h}:${seq}`;
/** A name record's box: the name as JSON (each character escaped at worst) and the signature. */
const MAX_NAME_BOX = Math.ceil((MAX_NICK_LENGTH * 12 + 128 + 16) * 4 / 3) + 4;
/** Names no epoch: any member can seal the record again under its own to hand it over. */
const nameSigned = (g: string, k: string, v: number, nm: string) => utf8Encode(JSON.stringify(["ghostly-group/2 name", g, k, v, nm]));
const nameAad = (f: Pick<CommunityNameFrame, "g" | "e" | "h" | "k" | "nv">) => JSON.stringify(["ghostly-group/2 name", f.g, f.e, f.h, f.k, f.nv]);
/** A name record's frame, its own fields alone and checked, or null. */
function readNameFrame(f: Record<string, unknown>): CommunityNameFrame | null {
  if (f.t !== "group-name" || f.v !== 2 || typeof f.g !== "string" || !GROUP_ID.test(f.g) || !Number.isSafeInteger(f.e) || (f.e as number) < 0 ||
    typeof f.h !== "string" || !/^[a-f0-9]{16}$/.test(f.h) || typeof f.k !== "string" || !MEMBER_KEY.test(f.k) || !Number.isSafeInteger(f.nv) || (f.nv as number) <= 0 ||
    typeof f.nn !== "string" || f.nn.length !== 32 || !B64.test(f.nn) || typeof f.c !== "string" || f.c.length > MAX_NAME_BOX || !B64.test(f.c)) return null;
  return { t: "group-name", v: 2, g: f.g, e: f.e as number, h: f.h, k: f.k, nv: f.nv as number, nn: f.nn, c: f.c };
}
const seenKey = (e: number, h: string) => `${e}:${h}`;

/**
 * One member's messages taken: a whole catch-up answer at once (`MESSAGE_BURST`), then
 * `COMMUNITY_LIMITS.messagesPerAuthor` and `messageBytesPerAuthor` per `messageWindowMs`. One not taken is not marked
 * seen, so a catch-up hands it again; until it is taken, those after it under the same commit (`seenKey`) are not taken
 * either: a later one taken would say I have everything up to it (`syncFrame`'s `have`) and the one before would never
 * be handed again. A place that moves no more for `COMMUNITY_LIMITS.pendingMs` (no catch-up holds it any longer) is let go.
 */
const MESSAGE_BURST = { frames: COMMUNITY_LIMITS.store + COMMUNITY_LIMITS.lasting, bytes: COMMUNITY_LIMITS.storeBytes + COMMUNITY_LIMITS.lasting * COMMUNITY_LIMITS.textBytes * 2 };
/** An author's commits whose let-go places a `MessagePace` keeps (they change on a rekey). */
const GONE_KEYS = 4;
class MessagePace {
  private frames: number = MESSAGE_BURST.frames;
  private bytes: number = MESSAGE_BURST.bytes;
  private at: number | undefined;
  private held = new Map<string, { low: number; top: number; at: number }>();
  /**
   * Places refused that never come again (`letGo`), per key, held up or not: a hold that goes up later, on a place
   * below them, passes them too. As runs `[from, to]` in order, apart (a burst of a call's signals is one run however
   * long), at most `COMMUNITY_LIMITS.replay` of them per key, of the last `GONE_KEYS` keys: while a hold is up, those
   * nearest its `low`, so the walk from it never stops on one forgotten below others kept; else the highest.
   */
  private gone = new Map<string, [number, number][]>();

  /** `had`: whether place `n` under `key` was taken already (a later one may have come before an earlier one). */
  take(key: string, n: number, bytes: number, now: number, had: (n: number) => boolean): boolean {
    let held = this.held.get(key);
    if (held && now - held.at >= COMMUNITY_LIMITS.pendingMs) { this.held.delete(key); held = undefined; }
    if (held && n > held.low) { held.top = Math.max(held.top, n); return false; }
    const elapsed = Math.max(0, now - (this.at ?? now)) / COMMUNITY_LIMITS.messageWindowMs;
    this.at = now;
    this.frames = Math.min(MESSAGE_BURST.frames, this.frames + elapsed * COMMUNITY_LIMITS.messagesPerAuthor);
    this.bytes = Math.min(MESSAGE_BURST.bytes, this.bytes + elapsed * COMMUNITY_LIMITS.messageBytesPerAuthor);
    if (this.frames < 1 || this.bytes < bytes) {
      // A hold already up is never lowered to a late one refused below it: the places between were taken or never
      // held, and the walk up from it could stop on one that never comes again (a fleeting one let go, or lost). Its gap
      // is still in what a sync says I have, so it comes again in a catch-up.
      if (!held) this.held.set(key, { low: n, top: n, at: now });
      return false;
    }
    this.frames -= 1; this.bytes -= bytes;
    if (held && n === held.low) { held.at = now; this.passTo(key, held, n + 1, had); }
    return true;
  }
  /** The place `n` just refused never comes again (a fleeting frame): it holds none of the author's frames after it. */
  letGo(key: string, n: number, had: (n: number) => boolean): void {
    let gone = this.gone.get(key);
    if (gone) this.gone.delete(key);
    else gone = [];
    this.gone.set(key, gone);
    let i = 0;
    while (i < gone.length && gone[i][1] < n - 1) i++;
    const run = gone[i];
    if (!run || run[0] > n + 1) gone.splice(i, 0, [n, n]);
    else {
      run[0] = Math.min(run[0], n); run[1] = Math.max(run[1], n);
      const next = gone[i + 1];
      if (next && next[0] === run[1] + 1) { run[1] = next[1]; gone.splice(i + 1, 1); }
    }
    let held = this.held.get(key);
    if (held && n === held.low) { this.passTo(key, held, n + 1, had); held = this.held.get(key); }
    // Over the cap, the farthest from the hold goes: those below it first, then the highest.
    if (gone.length > COMMUNITY_LIMITS.replay) {
      if (held && gone[0][1] >= held.low) gone.pop();
      else gone.shift();
    }
    for (const old of this.gone.keys()) if (this.gone.size > GONE_KEYS) this.gone.delete(old);
  }
  /**
   * The hold moves up to `low`, past the places let go and those taken already: a place above the hold may have been
   * taken before the hold went up (frames come in any order), and it never comes again.
   */
  private passTo(key: string, held: { low: number; top: number }, low: number, had: (n: number) => boolean): void {
    const gone = this.gone.get(key) ?? [];
    let i = 0;
    while (low <= held.top) {
      while (i < gone.length && gone[i][1] < low) i++;
      if (i < gone.length && gone[i][0] <= low) low = gone[i][1] + 1;
      else if (had(low)) low++;
      else break;
    }
    if (low > held.top) this.held.delete(key);
    else held.low = low;
  }
}
/** One of a member's frames, among its own. */
const frameKey = (f: { e: number; h: string; n: number }) => `${f.e}:${f.h}:${f.n}`;
/** A frame among everyone's: each member counts its own `n`, so `frameKey` alone tells only one member's frames apart. */
const storeKey = (f: { s: string; e: number; h: string; n: number }) => `${f.s}:${frameKey(f)}`;
/** Frames of mine remembered as not heard by anyone yet. */
const UNHEARD_KEPT = 64;
/** A new link's entry seed is sealed to members for this long at most before the thread goes (`replaceLink`). */
const ENTRY_SLICE_MS = 5;
/**
 * Where a frame said again under a newer commit was first said (`o`, WISP 903 § Messages and catch-up): its commit's
 * epoch and short hash and its number there. Never the frame's own place, nor a later epoch than its own.
 */
function readOriginal(o: unknown, frame: { e: number; h: string }): { e: number; h: string; n: number } | null {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const { e, h, n } = o as Record<string, unknown>;
  if (!Number.isSafeInteger(e) || (e as number) < 0 || (e as number) > frame.e || typeof h !== "string" || !/^[a-f0-9]{16}$/.test(h) || !Number.isSafeInteger(n) || (n as number) < 0) return null;
  if (e === frame.e && h === frame.h) return null;
  return { e: e as number, h, n: n as number };
}
/** Syncs that ask for a sender's missing frame, at least `GAP_ASK_MS` apart, before it is given up (`haveOf`). */
const GAP_ASKS = 3;
const GAP_ASK_MS = 5_000;
/** Whether a frame, by its identity, is one this state took already (or is too old to be taken again). */
function seenIn(seen: CommunityState["seen"], f: { s: string; e: number; h: string; n: number }): boolean {
  const entry = seen[f.s]?.[seenKey(f.e, f.h)];
  if (!entry || f.n > entry.high) return false;
  if (f.n <= entry.high - COMMUNITY_LIMITS.replay) return true;
  return f.n === entry.high || entry.window.includes(f.n);
}
/**
 * Whether a stored community state holds the frame a beacon's head names (WISP 903 § Head), read without running
 * the group: its own frame, one it took, or one of an epoch so far behind its own that it would not be taken now.
 */
export function communityHasFrame(state: Pick<CommunityState, "seen" | "seedB64" | "chain" | "checkpoint">, f: { s: string; e: number; h: string; n: number }): boolean {
  if (f.s === identityFromSeedB64(state.seedB64).pubKeyZ32) return true;
  const epoch = state.chain.length ? state.chain[state.chain.length - 1].e : (state.checkpoint?.e ?? 0);
  if (f.e < epoch - COMMUNITY_LIMITS.window) return true;
  return seenIn(state.seen, f);
}

function isSealed(v: unknown): v is SealedSecret {
  return !!v && typeof v === "object" && ["e", "n", "c"].every(k => typeof (v as Record<string, unknown>)[k] === "string" && B64.test((v as Record<string, string>)[k]) && (v as Record<string, string>)[k].length <= 128);
}
const COMMIT_HASH = /^[0-9a-f]{64}$/;
/**
 * A `group-secret` or `group-entry` frame a hub routes for another member, rebuilt from its known fields when each has
 * its real shape: what a hub remembers and hands on is no bigger than a real one. Null for anything else.
 */
export function routedCommunityFrame(raw: Record<string, unknown>): CommunitySecretFrame | CommunityEntryFrame | null {
  const { t, v, g, to, s } = raw;
  if (v !== 2 || typeof g !== "string" || !GROUP_ID.test(g) || !MEMBER_KEY.test(to) || !isSealed(s)) return null;
  const sealed = { e: s.e, n: s.n, c: s.c };
  if (t === "group-secret" && typeof raw.h === "string" && COMMIT_HASH.test(raw.h)) return { t, v, g, to, h: raw.h, s: sealed };
  if (t === "group-entry" && isZ32Key(raw.x)) return { t, v, g, to, x: raw.x, s: sealed };
  return null;
}
/** A welcome's shape and the whole chain it and the pieces before it carry, not yet checked (`CommunitySession.join`). */
function readWelcome(link: { g: string }, pieces: unknown[], welcome: unknown): { welcome: Record<string, unknown>; commits: unknown[] } | { error: string } {
  if (!welcome || typeof welcome !== "object") return { error: "Malformed welcome" };
  const w = welcome as Record<string, unknown>;
  if (w.t !== "group-welcome" || w.v !== 2 || w.g !== link.g || !Array.isArray(w.commits) || !Array.isArray(w.secrets) || !isSealed(w.rv) || !isSealed(w.entry)) return { error: "Malformed welcome" };
  if (w.checkpoint !== undefined && !COMMUNITY_CHECKPOINT_WELCOMES.taken) return { error: "This welcome carries a checkpoint, which this app does not take" };
  const commits = [...pieces.flatMap(p => (p && typeof p === "object" && Array.isArray((p as CommunityChainFrame).commits)) ? (p as CommunityChainFrame).commits : []), ...w.commits];
  if (commits.length > COMMUNITY_LIMITS.chain) return { error: "Membership chain too long" };
  return { welcome: w, commits };
}
/** A pair payload's box: an ephemeral key, a nonce and a ciphertext of at most `appBytes` sealed. */
const MAX_PAIR_BOX = Math.ceil((COMMUNITY_LIMITS.appBytes + 16) * 4 / 3) + 4;
function isPairBox(v: Record<string, unknown>): v is Record<string, unknown> & SealedSecret & { to: string } {
  return typeof v.to === "string" && MEMBER_KEY.test(v.to) && typeof v.e === "string" && v.e.length === 43 && B64.test(v.e) &&
    typeof v.n === "string" && v.n.length === 32 && B64.test(v.n) && typeof v.c === "string" && v.c.length <= MAX_PAIR_BOX && B64.test(v.c);
}
function isMessageFrame(v: unknown): v is CommunityMessageFrame {
  if (!v || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return f.t === "group-msg" && f.v === 2 && typeof f.g === "string" && GROUP_ID.test(f.g) && Number.isSafeInteger(f.e) && (f.e as number) >= 0 &&
    typeof f.h === "string" && /^[a-f0-9]{16}$/.test(f.h) && typeof f.s === "string" && MEMBER_KEY.test(f.s) && Number.isSafeInteger(f.n) && (f.n as number) >= 0 &&
    Number.isSafeInteger(f.ts) && (f.ts as number) > 0 && typeof f.nn === "string" && f.nn.length === 32 && B64.test(f.nn) &&
    typeof f.c === "string" && f.c.length <= MAX_TEXT_BOX && B64.test(f.c) && typeof f.sig === "string" && f.sig.length === 86 && B64.test(f.sig);
}
/** A message frame's own fields alone: whatever else came beside them is outside its author's signature, so no member's word, and is neither kept nor handed on. */
function messageFields(f: CommunityMessageFrame): CommunityMessageFrame {
  const { t, v, g, e, h, s, n, ts, nn, c, sig } = f;
  return { t, v, g, e, h, s, n, ts, nn, c, sig };
}
/** A metadata frame's own fields alone (as `messageFields`); null when it is not one. */
function metaFields(raw: unknown): GroupMetaFrame | null {
  const parsed = parseGroupMetaFrame(raw);
  return parsed && { t: "group-meta", v: 2, ...parsed.statement, k: parsed.k, nn: parsed.nn, c: parsed.c };
}

/**
 * One member's view of a community group: the branch it follows and the ones it knows, the
 * secrets it holds, what it has seen, and the recent frames it keeps for others.
 */
export class CommunitySession {
  readonly state: CommunityState;
  private readonly identity;
  /** Commit hash → commit, for everything known (main and side). */
  private known = new Map<string, CommunityCommit>();
  /** Commit hash → roster after it, for the window of the main branch and the side commits. */
  private rosters = new Map<string, Roster>();
  /** Commit hash → roster after it, for every window-th commit of the main branch (`rosterAt`). */
  private markers = new Map<string, Roster>();
  /**
   * Who was in the roster after each main-branch commit, from one replay of the branch: key → the places where it came in
   * and went out, in turn (an open last span while it is in). `through` commits are counted, the last one `top`.
   */
  private spans = { through: 0, top: "", roster: null as Roster | null, byKey: new Map<string, number[]>() };
  private mainIndex = new Map<string, number>();
  private pendingCommits = new Map<string, { from: string; commit: CommunityCommit; at: number }>();
  private pendingSecrets = new Map<string, { sealed: SealedSecret; at: number }>();
  private waiting: { from: string; frame: CommunityMessageFrame; stranger: boolean }[] = [];
  private waitingBytes = 0;
  private asked = new Map<string, number>();
  /** Per member: until when what comes over its edge may be its answer to my sync (`ANSWER_WINDOW_MS`). In memory only. */
  private readonly answering = new Map<string, number>();
  /**
   * Per member asked: what my sync said I have (`have`), the highest number its answer handed per author and commit
   * (`top`), the lowest, not live (`low`, for `lowOf`), and whether anything of the answer came (`heard`). Once the
   * answer is over (`settleGaps`), what it did not fill below those is nobody's to hand (a hint, never kept; a frame out
   * of every store). In memory only.
   */
  private readonly answerOf = new Map<string, { have: Record<string, Record<string, number>>; top: Record<string, Record<string, number>>; low: Record<string, Record<string, number>>; heard: boolean }>();
  /**
   * Per member asked, author and commit: the lowest number its last answer handed, and whether the answer before it
   * handed the same lowest (`sure`). Then what is below it is not in that member's store, and my syncs to that member only
   * stop asking for it (`haveOf`); to the others they still ask, and `GAP_ASKS` still gives it up for good. One answer
   * can't tell a frame out of its member's store from one lost on the way. In memory only.
   */
  private readonly lowOf = new Map<string, Record<string, Record<string, { low: number; sure: boolean }>>>();
  /** Author → `e:h16` → the number up to which a gap is gone (`settleGaps`), not on its way: `missing` leaves it out. In memory only. */
  private readonly gapsGone: Record<string, Record<string, number>> = {};
  /** The message frames given to `handle` that came live here (`CommunityIncomingMessage.live`): `passOn` marks them. */
  private readonly cameLive = new WeakSet<object>();
  /** Syncs answered per member, a few a minute (`COMMUNITY_LIMITS.syncAnswers`). In memory only. */
  private syncsAnswered = new Map<string, RateWindow>();
  /** Per member: when my answer to its sync last asked back with my own (`ASK_BACK_MS`). In memory only. */
  private readonly askedBack = new Map<string, number>();
  /** The version of my name record last said on my edges (`sayName`). In memory only: said again once per start. */
  private nameSaid: number | undefined;
  /** New name records taken per member, a few a minute (`COMMUNITY_LIMITS.namesPerMember`). In memory only. */
  private readonly namesTaken = new Map<string, RateWindow>();
  /** Messages taken per author, a few a second (`MessagePace`). In memory only. */
  private messagePace = new Map<string, MessagePace>();
  /** The entry seed sealed to each member, for the seed it seals (`entryFrame`): every sync answer carries it. In memory only. */
  private sealedEntries = new Map<string, { seedB64: string; frame: CommunityEntryFrame }>();
  /** Catch-up answers still going out, a slice at a time (`receiveSync`). */
  private readonly answers: CatchUpAnswers<CommunityFrame>;
  private queue = Promise.resolve();
  /** When the commit I follow last changed (`adopt`), by `hooks.clock`. */
  private chainMovedAt = 0;
  /** The tip the held leave requests were last checked at (`chooseBranch`); none yet in this run or since a checkpoint. In memory only. */
  private leavesCheckedAt: string | undefined;
  /** My frames said again in this run (`e:h16:n`) → the id of the message they first were. In memory only. */
  private resealedFrom = new Map<string, string>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The commit my counter counted under in the last whole state written in this run (`save`): while it is the one I send
   * under, a fleeting frame saves the counter alone (`CommunitySessionHooks.saveSeq`). In memory only.
   */
  private savedSeqH: string | undefined;
  /** Metadata frames naming a commit or a secret I do not have yet, one signed by the admin and one by anyone else (`waitMeta`): tried again when the chain or my secrets move. */
  private pendingMeta: { admin?: WaitingMeta; other?: WaitingMeta } = {};
  /** The admin as of the last `metaFollowsChain`. In memory only. */
  private adminSeen: string | undefined;
  /**
   * After the admin role moved to me (`metaFollowsChain`): whom from, until when I take their statement, and the last
   * one of theirs I signed again (what I held then, until one of theirs comes). `vouched`: the latest of theirs another
   * member's sync said it holds; `held`: the latest of theirs no other member has shown it holds yet; `members`: the
   * roster while they were still the admin, the only members whose word vouches for theirs. In memory only.
   */
  private takeover: { from: string; until: number; base: GroupMeta | undefined; members: Roster | undefined; vouched?: { e: number; r: number }; held?: { from: string; raw: unknown; s: GroupMetaStatement } } | undefined;
  /** The store's frames the app holds with their messages (`storeKey` → message id): in memory here, not in what is saved. */
  private readonly onRows = new Map<string, string>();
  /** The oldest epoch whose seen marks are kept, as of the last `pruneSeen`. In memory only. */
  private seenFrom = -1;
  /** The secret of the epoch I left in (`leave`), for `followAfterLeave`. In memory only. */
  private leftSecret: { h: string; s: string } | undefined;
  /** After my leave, still taking commits and secrets (`followAfterLeave`). In memory only. */
  private following = false;

  /** `rows`: the frames the app holds with the messages it stored (`CommunityIncomingMessage.frame`). They join the store. */
  constructor(state: CommunityState, private readonly hooks: CommunitySessionHooks, rows: readonly { id: string; frame: CommunityMessageFrame }[] = []) {
    this.state = state;
    this.identity = identityFromSeedB64(state.seedB64);
    // Out of the group, its store is empty (`out`): a row that kept its frame through a stop gives it up.
    if (state.status === "left" || state.status === "removed") for (const row of rows) hooks.forgetFrame?.(row.id);
    else this.takeRows(rows);
    this.answers = new CatchUpAnswers({
      send: (to, frame) => hooks.direct(to, frame),
      ...(hooks.handled && { handled: (to: string) => hooks.handled!(to) }),
      active: () => this.state.status === "active",
      // A member whose app handles 1 or 2 frames a second asks again while the last answer still waits there: without
      // a key, what was on its way went again (29-104 of 200 messages; 610 commit frames for 318 commits).
      key: frame => frame.t === "group-msg" ? communityMessageId(frame.s, frame.e, frame.h, frame.n)
        : frame.t === "group-commit" ? `commit:${communityCommitHash(frame.commit)}`
        : frame.t === "group-secret" ? `secret:${frame.h}` : undefined,
    });
    this.rebuild();
    this.pruneSeen();
    // A reply to a message deleted for everyone while this device ran an app from before `unquote`.
    if (hooks.removed && this.unquote(id => hooks.removed!(id))) this.persistSoon();
    this.adminSeen = this.admin;
    // A branch kept under the older rule (longest first) may be the better one now: it keeps an admin change mine dropped.
    if ((state.status === "active" || state.status === "lost") && this.bestBranch().tip !== this.topHash) void this.serialize(() => this.chooseBranch());
  }

  // -- creation and joining ----------------------------------------------------------------------

  static create(name: string, now = Date.now()): CommunityState {
    const me = identityFromSeedB64(toBase64Url(randomBytes(32)));
    const entry = identityFromSeedB64(toBase64Url(randomBytes(32)));
    const n = toBase64Url(randomBytes(16));
    const g = communityGroupId(me.pubKeyZ32, n);
    const secret = newEpochSecret();
    const roster: Roster = [[me.pubKeyZ32, "admin"]];
    const draft: Omit<CommunityCommit, "sig" | "c"> = { v: 2, g, e: 0, p: "", k: "create", m: rosterHash(roster), by: me.pubKeyZ32, x: entry.pubKeyZ32, n, ts: now };
    const commit = signCommunity({ ...draft, c: confirmationTag(epochKeys(secret, g, 0).confirm, communityUntaggedHash(draft)) }, me.seed);
    const h = communityCommitHash(commit);
    const first = sanitizeNick(name) ?? "Group", signed = groupName(first);
    // The name signed from the start: a joiner shows the one the member who let it in said only until this reaches it.
    const meta = signed ? signGroupMeta({ g, e: 0, h, r: 1, ts: now }, encodeGroupMetaBody({ name: signed }), me.seed, me.pubKeyZ32) : undefined;
    return { id: g, name: first, profile: COMMUNITY_PROFILE, seedB64: me.seedB64, createdAt: now, chain: [commit], side: [],
      secrets: { [h]: toBase64Url(secret) }, entry: { key: entry.pubKeyZ32, seedB64: entry.seedB64 }, rv: toBase64Url(randomBytes(32)),
      status: "active", seq: 0, seqH: h, seen: {}, nicks: {}, store: [], pendingLeaves: [], ...(meta && { meta }) };
  }

  /**
   * Joining from a welcome over the link's entry session: the whole chain verifies from its
   * genesis (which produces the group id), the link's entry key is the chain's current one, the
   * chain admits me in an `add` (signed by a member, as the chain rules require), and the secrets,
   * rendezvous secret and entry seed open and confirm. Who sent the welcome does not matter: the
   * entry session is pinned to the link's entry key, which only members hold, and a welcome whose
   * add was made by another member (the first one to answer me went away) is as good.
   */
  static join(link: { g: string; host: string }, pieces: unknown[], welcome: unknown, seedB64: string, now = Date.now()): { state: CommunityState } | { error: string } {
    const read = readWelcome(link, pieces, welcome);
    if ("error" in read) return read;
    const verified = read.welcome.checkpoint !== undefined
      ? verifyCommunityChainFromCheckpoint(read.welcome.checkpoint, read.commits, link.g)
      : verifyCommunityChain(read.commits, link.g);
    return CommunitySession.joinVerified(link, read.welcome, verified, seedB64, now);
  }

  /** `join`, its chain checked a slice at a time (`verifyCommunityChainPaced`): what an app sharing its page's thread calls. */
  static async joinPaced(link: { g: string; host: string }, pieces: unknown[], welcome: unknown, seedB64: string, now = Date.now()): Promise<{ state: CommunityState } | { error: string }> {
    const read = readWelcome(link, pieces, welcome);
    if ("error" in read) return read;
    const verified = read.welcome.checkpoint !== undefined
      ? await verifyCommunityChainFromCheckpointPaced(read.welcome.checkpoint, read.commits, link.g)
      : await verifyCommunityChainPaced(read.commits, link.g);
    return CommunitySession.joinVerified(link, read.welcome, verified, seedB64, now);
  }

  private static joinVerified(link: { g: string; host: string }, w: Record<string, unknown>, verified: VerifiedChain | VerifiedCheckpointedChain | { error: string }, seedB64: string, now: number): { state: CommunityState } | { error: string } {
    if ("error" in verified) return verified;
    const cp = "checkpoint" in verified ? verified.checkpoint : undefined;
    const chain = cp ? [cp.commit, ...verified.chain] : verified.chain;
    const { roster, entry } = verified;
    const me = identityFromSeedB64(seedB64);
    if (!rosterHas(roster, me.pubKeyZ32)) return { error: "The welcome does not admit this member key" };
    if (entry !== link.host) return { error: "This link was replaced or turned off" };
    let admitted = -1;
    for (let i = chain.length - 1; i >= (cp ? 1 : 0); i--) if (chain[i].k === "add" && chain[i].s === me.pubKeyZ32) { admitted = i; break; }
    if (admitted < 0 && cp && rosterHas(cp.roster, me.pubKeyZ32) && cp.admitted[me.pubKeyZ32] !== communityCommitHash(cp.genesis)) admitted = 0;
    if (admitted < 0) return { error: "The welcome does not admit this member key" };
    const secrets: Record<string, string> = {};
    const byHash = new Map(chain.map((c, i) => [communityCommitHash(c), i]));
    for (const entryRaw of w.secrets as unknown[]) {
      const { h, s } = (entryRaw ?? {}) as { h?: unknown; s?: unknown };
      if (typeof h !== "string" || !isSealed(s)) continue;
      const i = byHash.get(h);
      if (i === undefined || i < admitted) continue;
      const secret = openSecret(me.seed, me.pubKeyZ32, s, secretAad(link.g, h, me.pubKeyZ32));
      if (secret && confirmationMatches(epochKeys(secret, link.g, chain[i].e).confirm, communityUntaggedHash(chain[i]), chain[i].c)) secrets[h] = toBase64Url(secret);
    }
    // Later derived epochs follow from the admitting one.
    for (let i = admitted + 1; i < chain.length; i++) {
      const h = communityCommitHash(chain[i]), before = secrets[communityCommitHash(chain[i - 1])];
      if (!secrets[h] && before && !FRESH.has(chain[i].k)) secrets[h] = toBase64Url(derivedSecret(fromBase64Url(before), communityUntaggedHash(chain[i])));
    }
    const top = communityCommitHash(chain[chain.length - 1]);
    if (!secrets[top]) return { error: "The welcome carries no usable secret for the current epoch" };
    const rv = openSecret(me.seed, me.pubKeyZ32, w.rv as SealedSecret, rvAad(link.g, me.pubKeyZ32));
    const entrySeed = openSecret(me.seed, me.pubKeyZ32, w.entry as SealedSecret, entryAad(link.g, me.pubKeyZ32));
    if (!rv || !entrySeed || identityFromSeedB64(toBase64Url(entrySeed)).pubKeyZ32 !== entry) return { error: "The welcome's keys do not open" };
    return { state: { id: link.g, name: groupName(w.name) ?? "Group", profile: COMMUNITY_PROFILE, seedB64, createdAt: now,
      ...(cp ? { checkpoint: cp } : {}), chain, side: [], secrets, entry: { key: entry, seedB64: toBase64Url(entrySeed) }, rv: toBase64Url(rv), status: "active", seq: 0, seqH: top,
      seen: {}, nicks: {}, store: [], pendingLeaves: [] } };
  }

  // -- views ---------------------------------------------------------------------------------------

  get id(): string { return this.state.id; }
  /** The name the admin gave the group, else the one it had when I got in (WISP 903 § Metadata). */
  get name(): string { return groupDisplayName(this.state.meta, this.state.name); }
  get myKey(): string { return this.identity.pubKeyZ32; }
  get top(): CommunityCommit { return this.state.chain[this.state.chain.length - 1]; }
  /**
   * The top commit's hash: a view reads it for each member (its roster, what each member's lines are missing), and
   * hashing it every time cost tens of milliseconds per state in big communities.
   */
  get topHash(): string { return this.hashOf(this.top); }
  /**
   * A commit's hash, kept for the commit it was taken from (a commit never changes once made): every sync frame, sync
   * answer and commit hashed the whole window again, about a tenth of the load test's CPU at 64 and 128 members.
   */
  private hashOf(c: CommunityCommit): string {
    let h = this.hashes.get(c);
    if (h === undefined) this.hashes.set(c, h = communityCommitHash(c));
    return h;
  }
  private readonly hashes = new WeakMap<CommunityCommit, string>();
  /** Whether I hold this commit (a member's `group-sync` head): then I hold everything that member had when it said it. */
  holds(hash: string): boolean { return this.known.has(hash); }
  get epoch(): number { return this.top.e; }
  get roster(): Roster { return this.rosters.get(this.topHash)!; }
  get admin(): string | undefined { return rosterAdmin(this.roster); }
  get isAdmin(): boolean { return this.admin === this.myKey && this.state.status === "active"; }
  get status(): CommunityStatus { return this.state.status; }
  get others(): string[] { return this.roster.map(([k]) => k).filter(k => k !== this.myKey); }
  get isMember(): boolean { return this.state.status === "active" && rosterHas(this.roster, this.myKey); }
  get canSend(): boolean { return this.isMember && !!this.state.secrets[this.topHash]; }
  /** The call key of the newest epoch (WISP 602), or null until its secret arrives or once I am out. */
  callKey(): { epoch: number; key: Uint8Array } | null {
    const secret = this.isMember && this.state.secrets[this.topHash];
    return secret ? { epoch: this.epoch, key: groupCallKey(fromBase64Url(secret), this.id, this.epoch) } : null;
  }
  /** The entry key of the group's link, or "" when it is off. */
  get entryKey(): string { return this.state.entry.key; }
  /**
   * The entry key of the link my admission that lost was let in by (the one its branch named), where I ask again: a
   * link replaced since keeps me out as it does anyone. `entryKey` once that admission is no longer held.
   */
  get lostEntryKey(): string {
    const side = this.state.side, cp = this.state.checkpoint;
    for (let i = side.length - 1; i >= 0; i--) if (side[i].k === "add" && side[i].s === this.myKey) {
      for (const c of this.ancestry(side[i].p)) {
        if (cp && this.hashOf(c) === cp.h) return cp.x;
        if (c.x !== undefined) return c.x;
      }
      return "";
    }
    return this.entryKey;
  }
  role(key: string): GroupRole | undefined { return this.roster.find(([k]) => k === key)?.[1]; }
  /** The group's picture, if it has one. */
  get picture(): string | undefined { return groupMetaPicture(this.state.meta); }
  /** The node that forwards the group's calls, while the statement I keep names one that holds (WISP 602). */
  get call(): { sfu: string; e2ee?: 1 } | undefined { return groupMetaBody(this.state.meta).call; }
  /**
   * Members of any epoch in the window: whom a frame may come from. A side commit's roster counts only while its branch
   * could still win (`mayWin`): one let in only on a branch that lost is not in the roster anyone sees, and the main
   * branch past where they part, a later link among it, is not its business (`lostAt`).
   */
  isRecentMember(key: string): boolean {
    let side = false;
    for (const [h, roster] of this.rosters) if (rosterHas(roster, key)) { if (this.mainIndex.has(h)) return true; side = true; }
    return side && [...this.mayWin()].some(h => rosterHas(this.rosters.get(h) ?? [], key));
  }
  /**
   * The side commits whose branch could still win: it does not drop an admin change the main branch holds (one that
   * does never wins, see `better`), and it parts within the window. Kept until the tip or the side moves.
   */
  private mayWin(): Set<string> {
    const side = this.state.side, at = `${this.topHash}:${side.length}:${side.length ? this.hashOf(side[side.length - 1]) : ""}`;
    if (this.winning?.at === at) return this.winning.set;
    const counts = this.adminCounts(), main = this.branch(this.topHash)!, set = new Set<string>();
    for (const c of side) {
      const h = this.hashOf(c), branch = this.rosters.has(h) ? this.branch(h) : null;
      if (!branch || !branch.path.length) continue;
      const { parent, admin } = this.parting(branch, main, counts);
      if (!(admin[1] && !admin[0]) && parent >= this.epoch - COMMUNITY_LIMITS.window) set.add(h);
    }
    this.winning = { at, set };
    return set;
  }
  private winning: { at: string; set: Set<string> } | undefined;
  /**
   * For a key that is no recent member, let in on a branch that lost: the main-branch index it parts from, and that of
   * the commit that makes it lose (the latest over its branches). Undefined for anyone else.
   */
  private lostAt(key: string): { fork: number; end: number } | undefined {
    const side = this.state.side, parents = new Set(side.map(c => c.p)), counts = this.adminCounts();
    let lost: { fork: number; end: number } | undefined;
    for (const c of side) {
      const h = this.hashOf(c);
      if (parents.has(h)) continue;
      const branch = this.branch(h);
      if (!branch || !branch.path.some(x => rosterHas(this.rosters.get(x) ?? [], key))) continue;
      for (let j = branch.fork + 1; j < this.state.chain.length; j++) {
        if (this.better(branch, this.branch(this.hashOf(this.state.chain[j]))!, counts)) continue;
        lost = { fork: Math.min(lost?.fork ?? j, branch.fork), end: Math.max(lost?.end ?? j, j) };
        break;
      }
    }
    return lost;
  }
  /**
   * Whether `key` could read message `messageId` (`<s>:<e>:<h>:<n>`) and still can: a member of the roster it was sealed
   * for, and of the roster now. A holder serves a group file only to such a member (WISP 503 § Asking).
   */
  couldRead(key: string, messageId: string): boolean {
    const [, e, h] = messageId.split(":");
    if (h === undefined || !rosterHas(this.roster, key)) return false;
    const found = this.commitByShort(Number(e), h);
    if (found) return rosterHas(this.rosterAt(found.hash) ?? [], key);
    // A commit of the main branch older than the window: its secret is gone, not the rule (its roster is replayed).
    const i = this.state.chain.length - 1 - (this.epoch - Number(e));
    const commit = Number.isSafeInteger(i) && i >= 0 ? this.state.chain[i] : undefined;
    const hash = commit && this.hashOf(commit);
    return !!hash && hash.startsWith(h) && this.wasInAt(key, i);
  }
  /**
   * Whether `key` was in the roster after the main branch's commit `i`. The branch is replayed once, as `rebuild` does (its
   * leaves were checked when they were taken), and only further as it grows: again from the start only once it changed.
   */
  private wasInAt(key: string, i: number): boolean {
    let s = this.spans;
    const cp = this.state.checkpoint;
    if (s.through > 0 && this.mainIndex.get(s.top) !== s.through - 1) s = this.spans = { through: 0, top: "", roster: null, byKey: new Map() };
    if (s.through <= i) {
      for (; s.through <= i; s.through++) {
        const before = new Set((s.roster ?? []).map(([k]) => k));
        s.roster = cp && s.through === 0 ? cp.roster : (s.through === 0 || s.roster ? communityRoster(s.roster, this.state.chain[s.through], true) : null);
        const after = new Set((s.roster ?? []).map(([k]) => k));
        for (const k of after) if (!before.has(k)) s.byKey.set(k, [...s.byKey.get(k) ?? [], s.through]);
        for (const k of before) if (!after.has(k)) s.byKey.get(k)!.push(s.through);
      }
      s.top = this.hashOf(this.state.chain[s.through - 1]);
    }
    const at = s.byKey.get(key) ?? [];
    for (let j = 0; j < at.length; j += 2) if (at[j] <= i && (j + 1 >= at.length || i < at[j + 1])) return true;
    return false;
  }
  /** Someone the chain took out (removed or left) and who is not back in. */
  wasRemoved(key: string): boolean { return this.outEntry(key) !== undefined; }
  /** When the chain took them out (the commit's time, by its signer's clock), if it did and they are not back in. */
  outAt(key: string): number | undefined { return this.outEntry(key)?.ts; }
  /** How the chain took them out (`"remove"` or `"leave"`), if it did and they are not back in. */
  outKind(key: string): "remove" | "leave" | undefined { return this.outEntry(key)?.k; }
  private outEntry(key: string): CommunityDeparture | undefined {
    if (rosterHas(this.roster, key)) return undefined;
    const cp = this.state.checkpoint;
    for (let i = this.state.chain.length - 1; i >= (cp ? 1 : 0); i--) {
      const c = this.state.chain[i];
      if ((c.k === "remove" || c.k === "leave") && c.s === key) return { e: c.e, ts: c.ts, k: c.k, h: this.hashOf(c) };
    }
    return cp?.out[key];
  }
  /**
   * Whether a frame of someone the chain took out is still heard. A member removed is heard no more, even for an epoch
   * it was in. What one who left wrote while in the group is taken and handed on, its goodbye included, up to what the
   * member who committed the leave had heard of it then (its `group-left` mark), never past it: the leaver still holds
   * those epochs' secrets, and anything it signs later is not heard (WISP 903 § Leaving and removal). No mark here
   * (one not come yet, or a committer's app before it) and nothing of it is heard. A key let in only on a branch that
   * lost is heard no more either, as one removed, once this member knows it lost.
   */
  private heardAfterOut(f: { s: string; e: number; h: string; n: number }): boolean {
    const out = this.outEntry(f.s);
    // Let in only on a branch that lost: in no roster anyone sees (`isRecentMember`), and heard no more, as one removed,
    // whatever epoch of its branch it signs for (WISP 903 § A key no commit names).
    if (!out) return rosterHas(this.roster, f.s) || this.isRecentMember(f.s) || !this.lostAt(f.s);
    if (out.k !== "leave") return false;
    const high = this.state.left?.[out.h]?.hi[seenKey(f.e, f.h)];
    return high !== undefined && f.n <= high;
  }
  /** The mark of a leave on my branch, as a frame to hand on (see `heardAfterOut`). */
  private leftFrame(key: string): CommunityLeftFrame | undefined {
    const out = this.outEntry(key);
    if (!out || out.k !== "leave") return undefined;
    const mark = this.state.left?.[out.h];
    return mark && { t: "group-left", v: 2, g: this.id, h: out.h, hi: mark.hi, sig: mark.sig };
  }
  private keepLeft(h: string, mark: { hi: Record<string, number>; sig: string }): void {
    const left = { ...(this.state.left ?? {}) };
    delete left[h];
    left[h] = mark;
    const keys = Object.keys(left);
    for (const old of keys.slice(0, Math.max(0, keys.length - COMMUNITY_LIMITS.leftMarks))) delete left[old];
    this.state.left = left;
  }
  /**
   * A leave's mark, from the member who committed it: kept when it is that member's, for a leave I hold. The first one
   * taken stays: its committer signs one, and another for the same leave, each a new signature, would be handed on to
   * every member and saved again each time, or say after the fact that the leaver's earlier lines were never heard.
   */
  private receiveLeft(frame: Record<string, unknown>): boolean {
    const { h, hi, sig } = frame;
    if (typeof h !== "string" || !HASH.test(h) || typeof sig !== "string" || !SIG.test(sig) || !isObject(hi)) return false;
    const entries = Object.entries(hi);
    if (entries.length > COMMUNITY_LIMITS.leftMarks || entries.some(([k, n]) => !LEFT_EPOCH.test(k) || !Number.isSafeInteger(n) || (n as number) < 0)) return false;
    const commit = this.known.get(h) ?? this.state.compacted?.find(c => this.hashOf(c) === h);
    if (!commit || commit.k !== "leave" || this.state.left?.[h]) return false;
    const marks = hi as Record<string, number>;
    if (!verify(fromBase64Url(sig), leftStatement(this.id, h, marks), publicKeyFromZ32(commit.by))) return false;
    this.keepLeft(h, { hi: marks, sig });
    this.persistSoon();
    return true;
  }
  /**
   * What someone the chain took out is told when it comes back (WISP 903 § Leaving and removal): the commits from where
   * it says it is (`sync`: its tip, or its locator) up to the one that took it out, and nothing after. Later commits
   * are not its business (a `link` commit names the new entry key); no secret, no stored frame, no seed goes with them.
   * Empty when it is a member, was never one, or already holds that commit.
   */
  farewell(key: string, sync: { h?: unknown; loc?: unknown }): CommunityCommitFrame[] {
    if (!this.isMember || rosterHas(this.roster, key)) return [];
    const compacted = this.state.compacted ?? [], offset = compacted.length;
    const full = offset ? [...compacted, ...this.state.chain] : this.state.chain;
    let out = -1;
    for (let i = full.length - 1; i >= 0; i--) {
      const c = full[i];
      if ((c.k === "remove" || c.k === "leave") && c.s === key) { out = i; break; }
    }
    if (out < 0) return [];
    const byHash = new Map<string, number>();
    for (let i = 0; i <= out; i++) byHash.set(this.hashOf(full[i]), i);
    let start: number;
    if (typeof sync.h === "string" && byHash.has(sync.h)) start = byHash.get(sync.h)! + 1;
    else if (typeof sync.h === "string" && this.mainIndex.has(sync.h)) start = offset + this.mainIndex.get(sync.h)! + 1;
    else {
      const path = typeof sync.h === "string" && this.known.has(sync.h) ? this.pathToMain(sync.h) : null;
      const loc = Array.isArray(sync.loc) ? sync.loc : [];
      const commonIdx = loc.map(x => typeof x === "string" ? (byHash.get(x) ?? (this.mainIndex.has(x) ? offset + this.mainIndex.get(x)! : undefined)) : undefined).find(i => i !== undefined);
      start = path ? offset + this.mainIndex.get(this.known.get(path[0])!.p)! + 1 : commonIdx !== undefined ? commonIdx + 1 : Math.max(0, out + 1 - COMMUNITY_LIMITS.side);
    }
    return full.slice(start, out + 1).map(commit => ({ t: "group-commit" as const, v: 2 as const, g: this.id, commit }));
  }
  /**
   * How many of a member's messages under the current commit are known to be missing: on their way, not gone (a
   * finished answer did not fill it, `settleGaps`; or syncs gave it up, `haveOf`). A hint spends its author's number
   * and is never kept (WISP 903), so a member who was away counted it missing until the commit changed.
   */
  missing(sender: string): number {
    // Only the answers now over: the members view asks once per member, and `settleGaps`'s prune walks every author
    // (the engine's tick runs it).
    this.settleAnswers();
    const key = seenKey(this.epoch, shortHash(this.topHash));
    const entry = this.state.seen[sender]?.[key];
    if (!entry) return 0;
    const lowest = Math.max(0, entry.high - COMMUNITY_LIMITS.replay + 1, (entry.floor ?? -1) + 1, (this.gapsGone[sender]?.[key] ?? -1) + 1);
    return Math.max(0, entry.high - lowest + 1 - (1 + entry.window.filter(n => n >= lowest).length));
  }

  /**
   * Gaps that the answers now over did not fill count as gone: an answer hands every frame its member holds above what
   * my sync said I have, so a number below my mark then, or below the highest it handed, that is still not here is
   * held by nobody. Returns whether some became gone (the members view changes). A sync nobody answered settles nothing.
   */
  settleGaps(): boolean {
    const changed = this.settleAnswers();
    // Only for authors and commits still seen: the rest is pruned with them.
    for (const [sender, byKey] of Object.entries(this.gapsGone)) {
      for (const key of Object.keys(byKey)) if (!this.state.seen[sender]?.[key]) delete byKey[key];
      if (!Object.keys(byKey).length) delete this.gapsGone[sender];
    }
    for (const [from, lows] of this.lowOf) {
      for (const [sender, byKey] of Object.entries(lows)) {
        for (const key of Object.keys(byKey)) if (!this.state.seen[sender]?.[key]) delete byKey[key];
        if (!Object.keys(byKey).length) delete lows[sender];
      }
      if (!Object.keys(lows).length) this.lowOf.delete(from);
    }
    return changed;
  }

  /** The gaps of the answers now over (`settleGaps`), without the prune. */
  private settleAnswers(): boolean {
    if (!this.answerOf.size) return false;
    const now = this.hooks.clock?.() ?? Date.now();
    let changed = false;
    for (const [from, answer] of this.answerOf) {
      if ((this.answering.get(from) ?? 0) > now) continue;
      this.answerOf.delete(from);
      if (!answer.heard) continue;
      // An answer hands every frame its member holds above my mark: twice nothing below the same lowest, and what is
      // still not here below it is out of that member's store (`lowOf`). Asked for until given up after `GAP_ASKS`
      // syncs, each answer handed that member's whole store again: a member back after the store rolled was handed 256
      // frames 4 times by each member it synced with (3,840 with 4, 2026-11-08).
      const lows = this.lowOf.get(from) ?? {};
      for (const [sender, byKey] of Object.entries(answer.low)) for (const [key, low] of Object.entries(byKey)) {
        if (!this.state.seen[sender]?.[key]) continue;
        const was = lows[sender]?.[key];
        (lows[sender] ??= {})[key] = { low, sure: was !== undefined && low === was.low };
      }
      if (Object.keys(lows).length) this.lowOf.set(from, lows);
      for (const marks of [answer.have, answer.top]) for (const [sender, byKey] of Object.entries(marks)) for (const [key, upTo] of Object.entries(byKey)) {
        if (!this.state.seen[sender]?.[key] || upTo <= (this.gapsGone[sender]?.[key] ?? -1)) continue;
        (this.gapsGone[sender] ??= {})[key] = upTo;
        changed = true;
      }
    }
    return changed;
  }

  // -- the tree of commits -------------------------------------------------------------------------

  /**
   * Replays the main branch (rosters kept for its window) and places the side commits. The main branch was verified
   * commit by commit when it was accepted: its signatures are not checked again.
   */
  private rebuild(): void {
    this.known.clear(); this.rosters.clear(); this.markers.clear(); this.mainIndex.clear();
    const cp = this.state.checkpoint;
    let roster: Roster | null = null;
    const keepFrom = Math.max(0, this.state.chain.length - 1 - COMMUNITY_LIMITS.window);
    this.state.chain.forEach((commit, i) => {
      if (cp && i === 0) {
        if (this.hashOf(commit) !== cp.h) throw new Error("Stored membership chain does not match checkpoint");
        roster = cp.roster;
      } else {
        roster = communityRoster(roster, commit, true);
      }
      if (!roster) throw new Error("Stored membership chain does not replay");
      const h = this.hashOf(commit);
      this.known.set(h, commit); this.mainIndex.set(h, i);
      if (i === 0 || i >= keepFrom) this.rosters.set(h, roster);
    });
    for (const commit of this.state.side) this.placeSide(commit);
  }

  private placeSide(commit: CommunityCommit): boolean {
    const parent = this.known.get(commit.p), parentRoster = parent ? this.rosterAt(commit.p) : undefined;
    if (!parentRoster || !parent) return false;
    const result = verifyCommunityCommit(commit, parent, parentRoster, this.id, this.ancestry(commit.p), this.state.checkpoint);
    if ("error" in result) return false;
    const h = this.hashOf(result.commit);
    this.known.set(h, result.commit); this.rosters.set(h, result.roster);
    return true;
  }

  /** The commit `h` and those before it on its branch, newest first. */
  private *ancestry(h: string): Generator<CommunityCommit> {
    for (let c = this.known.get(h); c; c = this.known.get(c.p)) yield c;
  }

  private rosterOf(h: string): Roster | undefined { return this.rosterAt(h); }
  /**
   * The roster after a commit: cached for the window and the side, replayed for an older commit of the main branch. The
   * replay starts from the nearest marker below it, the roster after every window-th commit of the main branch, kept
   * while that commit stays on it: at most a window long, not one from the start for every old commit asked about.
   */
  private rosterAt(h: string): Roster | undefined {
    const cached = this.rosters.get(h);
    if (cached) return cached;
    const i = this.mainIndex.get(h);
    if (i === undefined) return undefined;
    const cp = this.state.checkpoint, chain = this.state.chain, every = COMMUNITY_LIMITS.window;
    let j = i - i % every, roster: Roster | null | undefined;
    for (; j > 0; j -= every) if ((roster = this.markers.get(this.hashOf(chain[j])))) break;
    if (j <= 0) { j = 0; roster = cp ? cp.roster : communityRoster(null, chain[0], true); }
    for (j++; j <= i; j++) {
      roster = communityRoster(roster ?? null, chain[j], true);
      if (roster && j % every === 0) this.markers.set(this.hashOf(chain[j]), roster);
    }
    if (roster) this.rosters.set(h, roster);
    return roster ?? undefined;
  }
  commitByShort(e: number, h16: string): { commit: CommunityCommit; hash: string } | undefined {
    const i = this.state.chain.length - 1 - (this.epoch - e);
    const candidates = [...(i >= 0 && i < this.state.chain.length ? [this.state.chain[i]] : []), ...this.state.side.filter(c => c.e === e)];
    for (const commit of candidates) {
      const hash = this.hashOf(commit);
      if (hash.startsWith(h16) && this.rosters.has(hash)) return { commit, hash };
    }
    return undefined;
  }

  /** The commits from `hash` back to the main branch (exclusive), oldest first; null when it does not reach it. */
  private pathToMain(hash: string): string[] | null {
    const path: string[] = [];
    let h = hash;
    while (!this.mainIndex.has(h)) {
      const c = this.known.get(h);
      if (!c) return null;
      path.unshift(h);
      h = c.p;
    }
    return path;
  }

  /** A branch: its tip, the main-branch index it leaves from, and its commits off the main branch (oldest first). */
  private branch(tip: string): Branch | null {
    if (this.mainIndex.has(tip)) return { tip, fork: this.mainIndex.get(tip)!, path: [] };
    const path = this.pathToMain(tip);
    return path ? { tip, fork: this.mainIndex.get(this.known.get(path[0])!.p)!, path } : null;
  }

  /** How many admin changes the main branch holds up to each index. */
  private adminCounts(): number[] {
    const counts: number[] = [];
    this.state.chain.forEach((c, i) => counts.push((i ? counts[i - 1] : 0) + (ADMIN_ONLY.has(c.k) ? 1 : 0)));
    return counts;
  }

  /** What each of two branches holds after their common parent: whether it has an admin change, its first commit, and its hand-overs. */
  private parting(a: Branch, b: Branch, counts: number[]): { parent: number; admin: [boolean, boolean]; first: [string, string]; roles: [string[], string[]] } {
    const m = Math.min(a.fork, b.fork);
    // Off the same main commit, the side paths may share their start too.
    let shared = 0;
    if (a.fork === b.fork) while (shared < a.path.length && shared < b.path.length && a.path[shared] === b.path[shared]) shared++;
    const parent = shared ? this.known.get(a.path[shared - 1])!.e : this.state.chain[m].e;
    const side = (x: Branch) => {
      const path = x.path.slice(shared);
      const admin = counts[x.fork] - counts[m] > 0 || path.some(h => ADMIN_ONLY.has(this.known.get(h)!.k));
      const first = x.fork > m ? this.hashOf(this.state.chain[m + 1]) : path[0] ?? "";
      // Its hand-overs: admin changes, so none on a side without one.
      const roles = !admin ? [] : [
        ...this.state.chain.slice(m + 1, x.fork + 1).filter(c => c.k === "role").map(c => this.hashOf(c)),
        ...path.filter(h => this.known.get(h)!.k === "role"),
      ];
      return { admin, first, roles };
    };
    const sa = side(a), sb = side(b);
    return { parent, admin: [sa.admin, sb.admin], first: [sa.first, sb.first], roles: [sa.roles, sb.roles] };
  }

  /**
   * Whether a hand-over (`h`, a `role`) went to a member whose leave of that admission I know on a branch that does not
   * hold the hand-over: signed on a view from before the leave, it would leave the role with someone gone for good (a
   * leave never names the admin). Not when that member signed a commit after the hand-over: it took the role while still
   * in, so its leave came later, and a branch from before the hand-over must not undo what it and later admins did.
   */
  private handedToLeaver(h: string): boolean {
    const role = this.known.get(h)!, at = this.mainIndex.get(h), fork = this.branch(h)?.fork;
    if (fork === undefined || this.signedAfter(h, role.s)) return false;
    // The main branch past a side hand-over's fork, and the side: commits before it are its own history.
    const others = [...(at === undefined ? this.state.chain.slice(fork + 1) : []), ...this.state.side];
    return others.some(c => {
      if (c.k !== "leave" || c.s !== role.s) return false;
      // Not one after the hand-over (the role went on, then that member left).
      const b = this.branch(this.hashOf(c));
      if (!b || (at !== undefined ? b.fork >= at : b.path.includes(h))) return false;
      return leaveStands(c, this.ancestry(role.p), this.state.checkpoint);
    });
  }

  /** Whether `key` signed a commit I know that comes after `h` (on the main branch past it, or on a side branch through it). */
  private signedAfter(h: string, key: string | undefined): boolean {
    const at = this.mainIndex.get(h);
    if (!key) return false;
    if (at !== undefined && this.state.chain.slice(at + 1).some(c => c.by === key)) return true;
    return this.state.side.some(c => {
      if (c.by !== key) return false;
      const b = this.branch(this.hashOf(c));
      return !!b && (at !== undefined ? b.fork >= at : b.path.includes(h));
    });
  }

  /**
   * Is branch `a` better than branch `b`? After their common parent: first, the one that does not hand the
   * role to a member who left (`handedToLeaver`); then the one that keeps an admin change, however short
   * and however far back it parts; then one I can read over one whose tip lists me and whose secret I lack;
   * then the longer; then, parting within the window, the lower hash of the first commit. Both holding admin changes means the admin signed two histories: `b` stays (a fresh one
   * halts the group, see `receiveCommit`).
   */
  private better(a: Branch, b: Branch, counts: number[]): boolean {
    if (a.tip === b.tip) return false;
    const { parent, admin, first, roles } = this.parting(a, b, counts);
    // A hand-over on a view from before the new admin's leave: that branch loses, or the group keeps an admin who is gone.
    const toLeaver = roles.map(r => r.some(h => this.handedToLeaver(h)));
    if (toLeaver[0] !== toLeaver[1]) return toLeaver[1];
    if (admin[0] !== admin[1]) return admin[0];
    if (admin[0]) return false;
    // A fresh secret (a member's leave) can be checked only once it comes: one that never comes, or does not confirm
    // the tag, opens an epoch nobody else holds, and followed it would leave the whole group unable to send. Such a
    // branch waits here until its secret comes (`takeSecret`), and is followed then.
    const wa = this.awaitsSecret(a.tip), wb = this.awaitsSecret(b.tip);
    if (wa !== wb) return wb;
    const ea = this.known.get(a.tip)!.e, eb = this.known.get(b.tip)!.e;
    if (ea !== eb) return ea > eb;
    if (parent < this.epoch - COMMUNITY_LIMITS.window) return false;
    return first[0] < first[1];
  }

  /** A commit whose roster lists me and whose secret I do not hold (yet). */
  private awaitsSecret(h: string): boolean {
    return !this.state.secrets[h] && rosterHas(this.rosterAt(h) ?? [], this.myKey);
  }

  /**
   * Takes in a commit (from a frame or from me): placed in the tree if it verifies against its
   * parent, a fork if the admin signed another commit after the same parent, and then the best
   * branch is followed. Returns whether it was new.
   */
  private async receiveCommit(from: string, raw: unknown): Promise<boolean> {
    if (!raw || typeof raw !== "object") return false;
    const p = (raw as { p?: unknown }).p, e = (raw as { e?: unknown }).e;
    if (typeof p !== "string" || !Number.isSafeInteger(e)) return false;
    if (this.state.checkpoint && (e as number) <= this.state.checkpoint.e) return false;
    const parent = this.known.get(p);
    // After an older commit of the main branch, its roster is replayed (`rosterAt`): only for a new commit whose signature
    // holds, or any frame naming an old hash would have me replay the branch for nothing.
    const replays = !!parent && !this.rosters.has(p);
    if (replays) {
      const commit = parseCommit(raw);
      if (!commit || commit.g !== this.id || commit.e !== parent.e + 1 || this.known.has(communityCommitHash(commit)) || !verify(...commitSignature(commit))) return false;
    }
    const parentRoster = parent ? this.rosterAt(p) : undefined;
    if (!parent || !parentRoster) {
      // Its parent is not here yet. Nothing says whether it follows one, so only its shape and its signature can be
      // checked: signed, I ask for what comes before; signed by someone who is or was the admin, it is also kept for a
      // while, the oldest giving its place. A member's is not kept (the catch-up brings it after its parent): anything
      // a member signs would take every place and keep me asking.
      const commit = parseCommit(raw);
      if (!commit || commit.g !== this.id || !verify(fromBase64Url(commit.sig), utf8Encode(tuple(commit)), publicKeyFromZ32(commit.by))) return false;
      if (this.wasAdmin(commit.by)) {
        const now = this.hooks.clock?.() ?? Date.now(), key = p + ":" + String(e);
        this.dropStale(this.pendingCommits, now);
        this.pendingCommits.delete(key);
        if (this.pendingCommits.size >= COMMUNITY_LIMITS.pendingCommits) this.pendingCommits.delete(this.pendingCommits.keys().next().value!);
        this.pendingCommits.set(key, { from, commit, at: now });
      }
      this.ask(from);
      return false;
    }
    // One I hold already (a second hub's copy, a catch-up answer) is dropped before its signatures are checked: its hash
    // leaves the signature out, so a copy whose signature does not hold is dropped all the same.
    const parsed = parseCommit(raw);
    if (!parsed || this.known.has(communityCommitHash(parsed))) return false;
    const cp = this.state.checkpoint;
    const result = replays ? verifyCommunityCommitUnsigned(raw, parent, parentRoster, this.id, this.ancestry(p), cp) : verifyCommunityCommit(raw, parent, parentRoster, this.id, this.ancestry(p), cp);
    if ("error" in result) return false;
    // A derived epoch's tag, checked here when I hold its parent's secret, as a welcome's is: one that does not match
    // opens an epoch nobody can derive, its signer included, and followed it would leave the whole group unable to send.
    const previous = this.state.secrets[p];
    if (previous && !FRESH.has(result.commit.k)) {
      const untagged = communityUntaggedHash(result.commit);
      if (!confirmationMatches(epochKeys(derivedSecret(fromBase64Url(previous), untagged), this.id, result.commit.e).confirm, untagged, result.commit.c)) return false;
    }
    if (GROWS.has(result.commit.k) && !keepsRoom(result.commit.e, result.roster, cp?.e)) return false;
    // As the room above: a member that takes in admissions past the bound would let any one member fill the group.
    const parentAdmin = rosterAdmin(parentRoster);
    if (result.commit.k === "add" && result.commit.by !== parentAdmin && memberAdmissions(parentAdmin, this.ancestry(p), cp?.e) >= COMMUNITY_LIMITS.memberAdmissions) return false;
    const commit = result.commit, h = this.hashOf(commit);
    // Two commits by the admin after the same commit: equivocation. By one my branch moved past (it handed the role
    // on, then maybe left or was removed), its other commit is a branch that drops that hand-over and never wins: it
    // is refused, not kept or passed on, and the group goes on. Only the admin of my tip halts the group.
    const admin = rosterAdmin(parentRoster);
    if (commit.by === admin) {
      for (const [other, c] of this.known) if (other !== h && c.p === commit.p && c.by === admin) {
        if (admin !== this.admin) return false;
        this.known.set(h, commit); this.rosters.set(h, result.roster);
        await this.fork(`The admin signed two different changes after epoch ${parent.e}`);
        return true;
      }
    }
    this.known.set(h, commit); this.rosters.set(h, result.roster);
    const branch = this.branch(h);
    if (branch && branch.path.length) {
      const { admin } = this.parting(branch, this.branch(this.topHash)!, this.adminCounts());
      // The admin's change on a branch parting from one that holds another admin change: two histories. From a former
      // admin (my branch holds its hand-over), refused as above; from the admin of my tip, the group halts.
      if (ADMIN_ONLY.has(commit.k) && admin[1]) {
        // A hand-over to a member who left never wins either (`better`): the admin went on without it, not a second history.
        if (commit.by !== this.admin || (commit.k === "role" && this.handedToLeaver(h))) { this.known.delete(h); this.rosters.delete(h); return false; }
        await this.fork(`The admin signed changes on two branches after epoch ${this.state.chain[branch.fork].e}`);
        return true;
      }
      // A branch that drops an admin change never wins: from someone the main branch took out, it is not kept or passed on.
      if (admin[1] && !admin[0] && !rosterHas(this.roster, commit.by)) { this.known.delete(h); this.rosters.delete(h); return false; }
    }
    if (!this.mainIndex.has(h)) this.state.side.push(commit);
    this.takeDerived(h);
    const sealed = this.pendingSecrets.get(h);
    if (sealed) { this.pendingSecrets.delete(h); this.takeSecret(h, sealed.sealed); }
    await this.chooseBranch();
    // Anything that was waiting for this one; hubs relay those too.
    for (const [key, pending] of [...this.pendingCommits]) if (key.startsWith(h + ":")) {
      this.pendingCommits.delete(key);
      if (await this.receiveCommit(pending.from, pending.commit)) this.hooks.relay?.({ t: "group-commit", v: 2, g: this.id, commit: pending.commit });
    }
    return true;
  }

  /** Is, or was on the branch I follow, the admin (and was not taken out since). */
  private wasAdmin(key: string): boolean {
    if (this.wasRemoved(key)) return false;
    const cp = this.state.checkpoint;
    if (cp && (cp.genesis.by === key || cp.admin === key || cp.handovers.some(c => c.by === key || c.s === key))) return true;
    return this.admin === key || this.state.chain.some((c, i) => !cp && i === 0 ? c.by === key : c.k === "role" && c.s === key);
  }

  /** What waited longer than `pendingMs` goes (the oldest first: a Map keeps the order they came in). */
  private dropStale(pending: Map<string, { at: number }>, now: number): void {
    for (const [key, { at }] of pending) { if (now - at < COMMUNITY_LIMITS.pendingMs) break; pending.delete(key); }
  }

  /**
   * Follows the best branch among the known tips (see `better`); reorganizes the main branch when it
   * changed. A branch that keeps the admin's changes, or a longer one, wins however far back it parts
   * (a member away through a race must end up where everyone is); a branch of the same length only
   * within the window.
   */
  private async chooseBranch(): Promise<void> {
    const status = this.state.status;
    const best = this.bestBranch();
    if (best.tip !== this.topHash) await this.adopt(best.tip);
    if (this.state.status === "lost" && rosterHas(this.roster, this.myKey)) { this.state.status = "active"; delete this.state.statusReason; }
    this.followEntry();
    this.pruneSide();
    // A held request goes once the branch I follow takes its member out (its leave or a removal), or lets that key back
    // in under a newer admission (`leaveStands`), as committing it drops it on a hub: a member who never commits kept up
    // to 64 for members long gone, and handed them on in every sync answer.
    // One a lost fork drops is held again from the dropped commit (`holdDroppedLeaves`).
    // Past the tip they were last checked at, only an `add` of its member changes a request's answer: each one checked
    // again at every commit walked the history down to its member's admission and checked that signature, so a catch-up
    // of 1,000 commits while holding 64 was 64,000 checks (~1.3 ms each in JavaScript).
    const from = this.leavesCheckedAt === undefined ? undefined : this.mainIndex.get(this.leavesCheckedAt);
    const admitted = from === undefined ? undefined : new Set(this.state.chain.slice(from + 1).filter(c => c.k === "add").map(c => c.s));
    this.state.pendingLeaves = this.state.pendingLeaves.filter(r => rosterHas(this.roster, r.s) && ((admitted && !admitted.has(r.s)) || leaveStands({ g: this.id, ...r }, this.ancestry(this.topHash), this.state.checkpoint)));
    this.leavesCheckedAt = this.topHash;
    // Saved at once only when my place in the group changed (removed, left, lost, back in); otherwise within a second, as
    // messages are. Each commit of a catch-up saved the whole state: 1,000 commits were 1,051 whole-record writes, 241 MB
    // of journal on the CLI store (agents#1767). A save lost to a crash is asked again at the next sync: the commits are on
    // every hub.
    if (this.state.status !== status) await this.persist(); else this.persistSoon();
    this.hooks.changed();
    await this.replayWaiting();
    await this.renewLasting();
  }

  private bestBranch(): Branch {
    const counts = this.adminCounts();
    let best = this.branch(this.topHash)!;
    const parents = new Set(this.state.side.map(c => c.p));
    for (const c of this.state.side) {
      const h = this.hashOf(c);
      // Only tips: a commit's children keep what it has and are longer.
      if (this.mainIndex.has(h) || parents.has(h)) continue;
      const branch = this.branch(h);
      if (branch && this.better(branch, best, counts)) best = branch;
    }
    return best;
  }

  private async adopt(tip: string): Promise<void> {
    this.chainMovedAt = this.hooks.clock?.() ?? Date.now();
    const path = this.pathToMain(tip)!;
    const ancestor = this.mainIndex.get(this.known.get(path[0])!.p)!;
    const dropped = this.state.chain.splice(ancestor + 1);
    for (const c of dropped) { const h = this.hashOf(c); this.mainIndex.delete(h); this.state.side.push(c); }
    for (const h of path) {
      const c = this.known.get(h)!;
      this.state.side = this.state.side.filter(x => this.hashOf(x) !== h);
      this.mainIndex.set(h, this.state.chain.length);
      this.state.chain.push(c);
      this.takeDerived(h);
    }
    this.holdDroppedLeaves(dropped);
    const lostMine = !rosterHas(this.roster, this.myKey);
    if (lostMine && this.state.status === "active") {
      const out = [...path].reverse().map(h => this.known.get(h)!).find(c => (c.k === "remove" || c.k === "leave") && c.s === this.myKey);
      if (out) this.out(out.k === "remove" ? "removed" : "left", out.k === "remove" ? "You were removed from this group" : "You left this group");
      else { this.state.status = "lost"; this.state.statusReason = "Two members let people in at the same moment and yours did not count. Asking to be let in again…"; }
    }
  }

  /**
   * A leave the branch I left behind had committed, whose member the main branch still lists (an admin-only commit
   * signed on a stale view won the fork): its request is held again, so the next hub commits it on top. The hub that
   * committed it kept no copy and the leaver's app forgot the group, so nobody would say it again (agents#2285).
   */
  private holdDroppedLeaves(dropped: CommunityCommit[]): void {
    let held = this.state.pendingLeaves;
    for (const c of dropped) {
      if (c.k !== "leave" || !c.s || !c.ls || c.s === this.myKey || !rosterHas(this.roster, c.s)) continue;
      const request = { s: c.s, ls: c.ls, ...(c.ls3 ? { ls3: c.ls3 } : {}) };
      // Not one the main branch committed already (this admission's), and the one naming the admission takes the place.
      if (!leaveStands({ g: this.id, ...request }, this.ancestry(this.topHash), this.state.checkpoint)) continue;
      const other = held.find(r => r.s === c.s && leaveStands({ g: this.id, ...r }, this.ancestry(this.topHash), this.state.checkpoint));
      if (other && (other.ls3 || !request.ls3)) continue;
      held = [...held.filter(r => r.s !== c.s), request].slice(-COMMUNITY_LIMITS.pendingLeaves);
    }
    this.state.pendingLeaves = held;
  }

  /** The entry key is the one the main branch names; its seed comes with a `group-entry` from whoever holds it. */
  private followEntry(): void {
    const key = this.currentEntryKey();
    if (key !== this.state.entry.key) this.state.entry = { key, seedB64: "" };
  }

  /**
   * Side commits stay up to a bound, the most recent ones (a longer branch being assembled included), and a member's
   * newest only: past `sideTips` of the branches it ends or `sideCommits` of its commits, its oldest branch goes, from
   * the tip down, so nothing kept loses its parent. Each is weighed at every commit taken and saved with the group, so
   * what one member signs off the main branch costs every member a bounded amount. What it signs last is kept, so a
   * branch it grows still comes in commit by commit (one let go comes again from where it parts in a catch-up).
   */
  private pruneSide(): void {
    const admin = this.admin, hash = (c: CommunityCommit) => this.hashOf(c);
    let side = this.state.side.slice(-COMMUNITY_LIMITS.side);
    for (;;) {
      const held = new Set(side.map(hash)), parents = new Set(side.map(c => c.p)), drop = new Set<CommunityCommit>();
      const signed = new Map<string, number>(), tips = new Map<string, number>(), oldest = new Map<string, CommunityCommit>(), cut = new Set<string>();
      for (const c of side) signed.set(c.by, (signed.get(c.by) ?? 0) + 1);
      // Newest first: a member's newest branches are those kept.
      for (let i = side.length - 1; i >= 0; i--) {
        const c = side[i];
        if (!held.has(c.p) && !this.mainIndex.has(c.p)) { drop.add(c); continue; }
        if (parents.has(hash(c))) continue;
        const n = (tips.get(c.by) ?? 0) + 1;
        tips.set(c.by, n);
        if (c.by !== admin && n > COMMUNITY_LIMITS.sideTips) { drop.add(c); cut.add(c.by); } else oldest.set(c.by, c);
      }
      for (const [by, n] of signed) if (by !== admin && n > COMMUNITY_LIMITS.sideCommits && !cut.has(by) && oldest.has(by)) drop.add(oldest.get(by)!);
      if (!drop.size) break;
      side = side.filter(c => !drop.has(c));
    }
    this.state.side = side;
    const keep = new Set(side.map(hash));
    for (const [h, c] of [...this.known]) {
      if (this.mainIndex.has(h)) {
        const idx = this.mainIndex.get(h)!;
        if (idx > 0 && idx < this.state.chain.length - 1 - COMMUNITY_LIMITS.window) this.rosters.delete(h);
        continue;
      }
      if (!keep.has(h)) { this.known.delete(h); this.rosters.delete(h); void c; }
    }
    for (const h of this.markers.keys()) if (!this.mainIndex.has(h)) this.markers.delete(h);
    this.pruneSecrets();
    this.pruneSeen();
  }

  /**
   * Seen marks of epochs older than the window go, every sender's, once the branch I follow moves past them: as
   * `markSeen` drops the sender's it marks. Before, only that sender's went, so a member who left or went quiet kept
   * an entry for every epoch it wrote in, and its window of numbers, for the life of the group (agents#2904). Those
   * within the window stay, a leaver's too: what it wrote before its leave is still taken up to its mark there.
   */
  private pruneSeen(): void {
    const from = this.epoch - COMMUNITY_LIMITS.window;
    if (from === this.seenFrom) return;
    this.seenFrom = from;
    for (const [sender, bySender] of Object.entries(this.state.seen)) {
      for (const key of Object.keys(bySender)) if (Number(key.split(":")[0]) < from) delete bySender[key];
      if (!Object.keys(bySender).length) delete this.state.seen[sender];
    }
  }

  /**
   * Those of the main branch's window always stay, the current epoch's included; side commits, however many are
   * kept, only get what is left of the bound, the most recent first.
   */
  private pruneSecrets(): void {
    const keep = new Set(this.state.chain.slice(-COMMUNITY_LIMITS.window - 1).map(c => this.hashOf(c)));
    let room = COMMUNITY_LIMITS.secrets - [...keep].filter(h => this.state.secrets[h]).length;
    for (let i = this.state.side.length - 1; i >= 0 && room > 0; i--) {
      const h = this.hashOf(this.state.side[i]);
      if (this.state.secrets[h] && !keep.has(h)) { keep.add(h); room--; }
    }
    for (const h of Object.keys(this.state.secrets)) if (!keep.has(h)) delete this.state.secrets[h];
  }

  /** The epoch of the commit on the main branch that took `key` out (`outEntry`), while it is out. */
  private outEpoch(key: string): number | undefined { return this.outEntry(key)?.e; }

  /**
   * Whether `key` reads commit `h`, so its secret may be sealed to it or taken by it: in its roster, and not out by then.
   * A member stops being one at the commit that takes it out: a side branch from before it may list it still, at that
   * epoch or later, and that epoch's secret and every later one never reach it.
   */
  private readsAt(h: string, key: string, out = this.outEpoch(key)): boolean {
    const c = this.known.get(h);
    return !!c && rosterHas(this.rosterAt(h) ?? [], key) && (out === undefined || c.e < out);
  }

  /** A derived epoch's secret, from its parent's, when that is held. */
  private takeDerived(h: string): void {
    const c = this.known.get(h);
    if (!c || this.state.secrets[h] || FRESH.has(c.k)) return;
    const parent = this.state.secrets[c.p];
    if (!parent || !this.readsAt(h, this.myKey)) return;
    const secret = derivedSecret(fromBase64Url(parent), communityUntaggedHash(c));
    if (confirmationMatches(epochKeys(secret, this.id, c.e).confirm, communityUntaggedHash(c), c.c)) {
      this.state.secrets[h] = toBase64Url(secret);
      // …and the derived ones after it, on any branch.
      for (const [child, cc] of this.known) if (cc.p === h) this.takeDerived(child);
    }
  }

  /** A sealed secret for a known commit I read (`readsAt`): kept only when it confirms. */
  private takeSecret(h: string, sealed: unknown): boolean {
    const c = this.known.get(h);
    if (!c) {
      // Its commit is not here yet, so nothing says it is one: kept for a while, the oldest giving its place.
      if (!HASH.test(h) || !isSealed(sealed)) return false;
      const now = this.hooks.clock?.() ?? Date.now();
      this.dropStale(this.pendingSecrets, now);
      this.pendingSecrets.delete(h);
      if (this.pendingSecrets.size >= COMMUNITY_LIMITS.pendingSecrets) this.pendingSecrets.delete(this.pendingSecrets.keys().next().value!);
      this.pendingSecrets.set(h, { sealed, at: now });
      return false;
    }
    if (this.state.secrets[h] || !isSealed(sealed) || !this.readsAt(h, this.myKey)) return false;
    const secret = openSecret(this.identity.seed, this.myKey, sealed, secretAad(this.id, h, this.myKey));
    if (!secret || !confirmationMatches(epochKeys(secret, this.id, c.e).confirm, communityUntaggedHash(c), c.c)) return false;
    this.state.secrets[h] = toBase64Url(secret);
    for (const [child, cc] of this.known) if (cc.p === h) this.takeDerived(child);
    return true;
  }

  // -- what a member does --------------------------------------------------------------------------

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(run);
    this.queue = operation.then(() => {}, () => {});
    return operation;
  }
  private persist(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    return this.saveWhole();
  }
  /** The whole state saved; once written, the commit its counter counts under is the one saved (`savedSeqH`). */
  private saveWhole(): Promise<void> {
    const state = this.toSave();
    return this.hooks.save(state).then(() => { this.savedSeqH = state.seqH; });
  }
  /** The state as it is saved: a copy, without the frames the app holds with their messages (`onRows`). */
  private toSave(): CommunityState {
    const { store, ...rest } = this.state;
    return structuredClone({ ...rest, store: store.filter(f => !this.onRows.has(storeKey(f))) });
  }
  /**
   * A save within a second, for what may happen many times a second (every message received, in a
   * group of hundreds): the state holds the chain and the store, and is not worth writing each time.
   */
  private persistSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.saveWhole(); }, 1000);
  }
  /** Writes what is waiting to be saved now (before a restart, in tests). */
  async flush(): Promise<void> { if (this.saveTimer) await this.persist(); }
  private requireMember(): void { if (!this.isMember) throw new Error(this.state.statusReason ?? "You are not in this group"); }
  /** Whether this device may sign commits for the group now (`CommunitySessionHooks.adminWork`). */
  get adminWork(): boolean { return this.hooks.adminWork?.() !== false; }
  private requireAdmin(): void { this.requireMember(); if (!this.isAdmin) throw new Error("Only the admin can do that"); }

  /** `alongside`: what else the commit changes in the state, saved in the same write (only once the commit is signed). */
  private async commit(kind: CommunityKind, fields: { s?: string; x?: string; ls?: string; ls3?: string }, now: number, alongside?: () => void): Promise<{ commit: CommunityCommit; hash: string; secret: Uint8Array }> {
    if (!this.adminWork) throw new Error(GROUP_ADMIN_OFF_ERROR);
    if (this.hooks.adminTurn && !(await this.hooks.adminTurn())) throw engineError("groupTurnUnconfirmed");
    const cp = this.state.checkpoint;
    const tailLength = cp ? this.state.chain.length - 1 : this.state.chain.length;
    if (tailLength >= COMMUNITY_LIMITS.chain) throw new Error("This group has reached its membership history limit. Create a new group.");
    const parent = this.top, parentHash = this.topHash;
    const draftBase = { v: 2 as const, g: this.id, e: parent.e + 1, p: parentHash, k: kind, by: this.myKey, ...fields, ts: now };
    const roster = communityRoster(this.roster, draftBase);
    if (!roster || (kind === "leave" && !leaveStands(draftBase, this.ancestry(parentHash), cp))) throw new Error("This change is not allowed");
    if (GROWS.has(kind) && !keepsRoom(draftBase.e, roster, cp?.e)) throw new Error("This group has reached its membership history limit. Create a new group.");
    if (kind === "add" && !this.isAdmin && memberAdmissions(this.admin, this.ancestry(parentHash), cp?.e) >= COMMUNITY_LIMITS.memberAdmissions) throw new Error(MEMBER_ADMISSIONS_ERROR);
    const draft: Omit<CommunityCommit, "sig" | "c"> = { ...draftBase, m: rosterHash(roster) };
    const untagged = communityUntaggedHash(draft);
    let secret: Uint8Array;
    if (FRESH.has(kind)) secret = newEpochSecret();
    else {
      const previous = this.state.secrets[parentHash];
      if (!previous) throw new Error("This epoch's key has not arrived yet. Wait for a member to catch you up.");
      secret = derivedSecret(fromBase64Url(previous), untagged);
    }
    const commit = signCommunity({ ...draft, c: confirmationTag(epochKeys(secret, this.id, draft.e).confirm, untagged) }, this.identity.seed);
    const hash = this.hashOf(commit);
    this.known.set(hash, commit); this.rosters.set(hash, roster);
    this.mainIndex.set(hash, this.state.chain.length);
    this.state.chain.push(commit);
    this.state.secrets[hash] = toBase64Url(secret);
    this.state.seq = 0; this.state.seqH = hash;
    this.pruneSide();
    alongside?.();
    await this.persist();
    this.hooks.broadcast({ t: "group-commit", v: 2, g: this.id, commit });
    // A key respelled in its last character could be pinned and added by a build before `MEMBER_KEY` was canonical, and
    // the roster that holds it is in every member's chain: `sealSecret` would throw on it, past the persist and the
    // broadcast above, so it gets no secret instead. One agreement a member, ~1 ms in JavaScript: sealed a slice at a time,
    // so a page sharing the thread draws meanwhile (250 members held it 230 ms a commit, a hub's 40 held leaves 8.6 s).
    if (FRESH.has(kind)) {
      const pause = pacer(SEAL_SLICE_MS);
      for (const [key] of roster) if (key !== this.myKey && isZ32Key(key)) {
        this.hooks.addressed(key, { t: "group-secret", v: 2, g: this.id, to: key, h: hash, s: sealSecret(key, secret, secretAad(this.id, hash, key)) });
        await pause();
      }
    }
    this.hooks.changed();
    await this.signName(now);
    await this.renewLasting();
    return { commit, hash, secret };
  }

  /**
   * Signs an epoch checkpoint at `atEpoch` on the main branch (defaults to the current tip). Only the active admin
   * may sign; when a checkpoint is already held, `atEpoch` must strictly advance it.
   */
  createCheckpoint(atEpoch = this.epoch, now = Date.now()): { checkpoint: CommunityCheckpoint } | { error: string } {
    if (!this.isMember) return { error: this.state.statusReason ?? "You are not in this group" };
    if (!this.isAdmin) return { error: "Only the admin can do that" };
    if (!this.adminWork) return { error: GROUP_ADMIN_OFF_ERROR };
    const cp = this.state.checkpoint;
    const idx = this.state.chain.length - 1 - (this.epoch - atEpoch);
    if (!Number.isSafeInteger(idx) || idx < (cp ? 1 : 0) || idx >= this.state.chain.length || this.state.chain[idx].e !== atEpoch)
      return { error: "Checkpoint epoch is not on the uncompacted main branch" };
    if (this.state.chain.slice(idx + 1).some(c => c.k === "role"))
      return { error: "Cannot checkpoint before a later admin handover" };
    return createCommunityCheckpoint({
      commits: this.state.chain.slice(cp ? 1 : 0, idx + 1),
      adminSeed: this.identity.seed,
      prevCheckpoint: cp,
      ts: now,
    });
  }

  /**
   * Verifies `raw` against both cryptographic rules and this member's own main branch up to `checkpoint.e`, then
   * compacts the main branch up to `checkpoint.e` while keeping `checkpoint.commit` at `chain[0]`.
   */
  applyCheckpoint(raw: unknown): Promise<{ checkpoint: CommunityCheckpoint } | { error: string }> {
    return this.serialize(async () => {
      const currentCp = this.state.checkpoint;
      const genesisHash = currentCp ? communityCommitHash(currentCp.genesis) : this.hashOf(this.state.chain[0]);
      const known = currentCp
        ? { epoch: currentCp.e, hash: currentCp.h, admin: currentCp.admin, genesisHash }
        : { epoch: 0, hash: genesisHash, admin: this.state.chain[0].by, genesisHash };
      const verified = verifyCommunityCheckpoint(raw, this.id, { known });
      if ("error" in verified) return verified;
      const cp = verified.checkpoint;
      if (currentCp && cp.e <= currentCp.e) return { error: "Checkpoint does not advance current checkpoint" };
      const idx = this.state.chain.length - 1 - (this.epoch - cp.e);
      if (idx < 0 || idx >= this.state.chain.length || this.state.chain[idx].e !== cp.e || this.hashOf(this.state.chain[idx]) !== cp.h)
        return { error: "Checkpoint commit is not on the main branch" };
      if (cp.admin !== this.admin || this.state.chain.slice(idx + 1).some(c => c.k === "role"))
        return { error: "Checkpoint is not signed by the current admin" };
      const localRoster = this.rosterAt(cp.h);
      if (!localRoster || rosterHash(localRoster) !== cp.r)
        return { error: "Checkpoint roster does not match main branch" };
      let expectedEntry = currentCp ? currentCp.x : "";
      const admittedMap = new Map<string, string>(currentCp ? Object.entries(currentCp.admitted) : []);
      const localOut = new Map<string, CommunityDeparture>(currentCp ? Object.entries(currentCp.out) : []);
      const localRoles: CommunityCommit[] = [];
      const touchedInSlice = new Set<string>();
      for (let i = currentCp ? 1 : 0; i <= idx; i++) {
        const c = this.state.chain[i], h = this.hashOf(c);
        if (c.x !== undefined) expectedEntry = c.x;
        if (c.k === "create") admittedMap.set(c.by, h);
        else if (c.k === "add" && c.s) { admittedMap.set(c.s, h); localOut.delete(c.s); touchedInSlice.add(c.s); }
        else if ((c.k === "leave" || c.k === "remove") && c.s) {
          admittedMap.delete(c.s);
          localOut.set(c.s, { e: c.e, ts: c.ts, k: c.k, h });
          touchedInSlice.add(c.s);
        } else if (c.k === "role") {
          localRoles.push(c);
        }
      }
      if (cp.x !== expectedEntry) return { error: "Checkpoint entry key does not match main branch" };
      for (const [k] of localRoster) {
        if (cp.admitted[k] !== admittedMap.get(k)) return { error: "Checkpoint admissions do not match main branch" };
      }
      const allRoles = currentCp ? [...currentCp.handovers, ...localRoles] : localRoles;
      if (allRoles.length <= COMMUNITY_LIMITS.handovers) {
        if (cp.handovers.length !== allRoles.length ||
          cp.handovers.some((c, i) => communityCommitHash(c) !== this.hashOf(allRoles[i])))
          return { error: "Checkpoint handovers do not match main branch" };
      } else {
        const keepTail = Math.min(allRoles.length, COMMUNITY_LIMITS.handovers >> 1);
        const cpHashes = cp.handovers.map(c => communityCommitHash(c));
        const allHashes = allRoles.map(c => this.hashOf(c));
        let cursor = 0;
        for (const h of cpHashes) {
          while (cursor < allHashes.length && allHashes[cursor] !== h) cursor++;
          if (cursor >= allHashes.length) return { error: "Checkpoint handovers do not match main branch" };
          cursor++;
        }
        const tailStart = cpHashes.length - keepTail, allTailStart = allHashes.length - keepTail;
        if (tailStart < 0 || cpHashes.slice(tailStart).some((h, i) => h !== allHashes[allTailStart + i]))
          return { error: "Checkpoint handovers do not match main branch" };
      }
      const knownTop = [...localOut.entries()].sort((a, b) => b[1].e - a[1].e).slice(0, COMMUNITY_LIMITS.departed);
      const cpOutKeys = Object.keys(cp.out);
      const prevOutValues = currentCp ? Object.values(currentCp.out) : [];
      const prevCappedFloor = prevOutValues.length >= COMMUNITY_LIMITS.departed
        ? prevOutValues.reduce((min, d) => (d.e < min ? d.e : min), Infinity)
        : undefined;
      const maxExpectedOut = prevCappedFloor !== undefined ? COMMUNITY_LIMITS.departed : knownTop.length;
      if (cpOutKeys.length < knownTop.length || cpOutKeys.length > maxExpectedOut)
        return { error: "Checkpoint departures do not match main branch" };
      const knownSet = new Set<string>();
      for (const [k, expected] of knownTop) {
        knownSet.add(k);
        const actual = cp.out[k];
        if (!actual || actual.e !== expected.e || actual.ts !== expected.ts || actual.k !== expected.k || actual.h !== expected.h)
          return { error: "Checkpoint departures do not match main branch" };
      }
      if (cpOutKeys.length > knownTop.length) {
        for (const k of cpOutKeys) {
          if (knownSet.has(k)) continue;
          const actual = cp.out[k];
          if (!actual || prevCappedFloor === undefined || actual.e >= prevCappedFloor || touchedInSlice.has(k))
            return { error: "Checkpoint departures do not match main branch" };
        }
      }
      const prior = [...(this.state.compacted ?? []), ...this.state.chain.slice(0, idx)].slice(-COMMUNITY_LIMITS.side);
      if (prior.length) this.state.compacted = prior;
      else delete this.state.compacted;
      this.state.checkpoint = cp;
      this.state.chain = this.state.chain.slice(idx);
      // A leave past a checkpoint holds only with its admission's `ls3`: every held request is checked again.
      this.leavesCheckedAt = undefined;
      if (this.state.metaPast) {
        const keptPast = this.state.metaPast.filter(m => m.e >= cp.e);
        if (keptPast.length) this.state.metaPast = keptPast;
        else delete this.state.metaPast;
      }
      for (const [key, pending] of [...this.pendingCommits]) if (pending.commit.e <= cp.e) this.pendingCommits.delete(key);
      this.spans = { through: 0, top: "", roster: null, byKey: new Map() };
      this.rebuild();
      this.followEntry();
      this.pruneSide();
      await this.persist();
      await this.metaFollowsChain();
      this.hooks.changed();
      return { checkpoint: cp };
    });
  }

  /**
   * Verifies a checkpointed chain `(rawCheckpoint, rawTail)` as a monotonic continuation from this session's
   * known epoch, genesis and admin handover lineage.
   */
  verifyCheckpointAdvance(rawCheckpoint: unknown, rawTail: unknown): VerifiedCheckpointedChain | { error: string } {
    const genesisHash = this.state.checkpoint ? communityCommitHash(this.state.checkpoint.genesis) : this.hashOf(this.state.chain[0]);
    return verifyCommunityChainFromCheckpoint(rawCheckpoint, rawTail, this.id, {
      known: { epoch: this.epoch, hash: this.topHash, admin: this.admin!, genesisHash },
    });
  }

  /** What an entry session sends a joiner first. */
  inviteFrame(): CommunityInviteFrame {
    this.requireMember();
    return { t: "group-invite", v: 2, g: this.id, name: this.name, admin: this.myKey, e: this.epoch, n: this.roster.length };
  }

  /** Admits a joiner who knocked with the link: an `add`, then the welcome for them (in pieces). */
  admit(memberKey: string, now = Date.now()): Promise<(CommunityChainFrame | CommunityWelcomeFrame)[]> {
    return this.serialize(async () => {
      this.requireMember();
      if (!MEMBER_KEY.test(memberKey) || memberKey === this.myKey) throw new Error("Invalid member key");
      if (rosterHas(this.roster, memberKey)) throw new Error("Already a member");
      if (this.roster.length >= COMMUNITY_LIMITS.members) throw new Error(`The group is full (${COMMUNITY_LIMITS.members} members)`);
      const { hash } = await this.commit("add", { s: memberKey }, now);
      return await this.welcomeFor(memberKey, hash);
    });
  }

  /**
   * A welcome for someone already in the roster who knocks again: their admission reached the
   * roster but its welcome never reached them. Nothing is committed; what they get is sealed to their key.
   */
  rewelcome(memberKey: string): Promise<(CommunityChainFrame | CommunityWelcomeFrame)[]> {
    return this.serialize(async () => {
      this.requireMember();
      if (!rosterHas(this.roster, memberKey) || memberKey === this.myKey || !isZ32Key(memberKey)) throw new Error("Not a member");
      const cp = this.state.checkpoint;
      for (let i = this.state.chain.length - 1; i >= (cp ? 1 : 0); i--) {
        const c = this.state.chain[i];
        if (c.k === "add" && c.s === memberKey) return await this.welcomeFor(memberKey, this.hashOf(c));
      }
      if (cp && rosterHas(cp.roster, memberKey) && cp.admitted[memberKey] !== communityCommitHash(cp.genesis))
        return await this.welcomeFor(memberKey, cp.h);
      throw new Error("Not a member");
    });
  }

  /**
   * The chain, the secrets from the admitting commit on, the rendezvous secret and the entry seed, for one newcomer. The
   * secrets sealed a slice at a time, as a commit's (`commit`): a welcome sent again 63 admissions on held the page 100 ms.
   */
  private async welcomeFor(memberKey: string, admittedAt: string): Promise<(CommunityChainFrame | CommunityWelcomeFrame)[]> {
    const chain = this.state.chain, cp = this.state.checkpoint, from = this.mainIndex.get(admittedAt)!;
    const secrets: { h: string; s: SealedSecret }[] = [], pause = pacer(SEAL_SLICE_MS);
    for (const h of chain.slice(from).map(c => this.hashOf(c)).filter(h => this.state.secrets[h])) {
      secrets.push({ h, s: sealSecret(memberKey, fromBase64Url(this.state.secrets[h]), secretAad(this.id, h, memberKey)) });
      await pause();
    }
    const wireCommits = cp ? chain.slice(1) : chain;
    const piece = COMMUNITY_LIMITS.chainPiece, frames: (CommunityChainFrame | CommunityWelcomeFrame)[] = [];
    for (let i = 0; i < wireCommits.length - piece; i += piece) frames.push({ t: "group-chain", v: 2, g: this.id, commits: wireCommits.slice(i, i + piece) });
    const tail = wireCommits.length === 0 ? 0 : (wireCommits.length % piece || piece);
    frames.push({ t: "group-welcome", v: 2, g: this.id, name: this.name,
      ...(cp ? { checkpoint: cp } : {}),
      commits: tail === 0 ? [] : wireCommits.slice(wireCommits.length - tail),
      secrets,
      rv: sealSecret(memberKey, fromBase64Url(this.state.rv), rvAad(this.id, memberKey)),
      entry: sealSecret(memberKey, fromBase64Url(this.state.entry.seedB64), entryAad(this.id, memberKey)) });
    return frames;
  }

  /**
   * Takes a member out, and with it everyone it let in who is still in, and whom those let in in turn
   * (`admittedThrough`): keys a member let in cost it nothing, and one by one they were the admin's to clear. A
   * `remove` commit each, as before (an app from before follows them), one at a time, so what arrives meanwhile is
   * heard, and an admission signed meanwhile by one of them is taken out too (`memberAdmissions` bounds them, as a
   * removal is not the admin letting anyone in). A member already out still has those it let in cleared.
   */
  async remove(memberKey: string, now = Date.now()): Promise<void> {
    for (let first = true; ; first = false) {
      const done = await this.serialize(async () => {
        this.requireAdmin();
        if (memberKey === this.myKey) throw new Error("Not a member");
        const next = rosterHas(this.roster, memberKey) ? memberKey : this.admittedThrough(memberKey)[0];
        if (next === undefined) { if (first) throw new Error("Not a member"); return true; }
        await this.commit("remove", { s: next }, now);
        // The admin before me, removed: what they sign is no longer taken (`takesOver`).
        if (next === this.takeover?.from) this.takeover = undefined;
        return false;
      });
      if (done) return;
    }
  }

  /**
   * The members still in whose admission, on the main branch, `root` signed, or one of them did, and so on: in the
   * order they were let in. An admission signed by whoever was the admin then is the admin's, not counted: removing
   * a former admin does not take out everyone it let in. Never the admin nor me.
   */
  private admittedThrough(root: string): string[] {
    const by = new Map<string, string>();
    const cp = this.state.checkpoint;
    let admin = cp ? cp.admin : "";
    for (let i = cp ? 1 : 0; i < this.state.chain.length; i++) {
      const c = this.state.chain[i];
      if (c.k === "create") admin = c.by;
      else if (c.k === "role" && c.s) admin = c.s;
      else if (c.k === "add" && c.s) { by.delete(c.s); if (c.by !== admin) by.set(c.s, c.by); }
    }
    const through = new Set([root]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [key, signer] of by) if (!through.has(key) && through.has(signer)) { through.add(key); grew = true; }
    }
    return [...by.keys()].filter(key => key !== root && through.has(key) && key !== this.myKey && key !== this.admin && rosterHas(this.roster, key));
  }
  transferAdmin(memberKey: string, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      this.requireAdmin();
      if (!rosterHas(this.roster, memberKey) || memberKey === this.myKey) throw new Error("Not a member");
      // A member whose signed leave I hold has gone: the role would stay with nobody (a leave never names the admin).
      if (this.state.pendingLeaves.some(r => r.s === memberKey && leaveStands({ g: this.id, ...r }, this.ancestry(this.topHash), this.state.checkpoint))) throw new Error("This member has left the group. Make someone else the admin.");
      // The name signed while I still may: after the commit it is the new admin's, who only knows its welcome's.
      await this.signName(now);
      await this.commit("role", { s: memberKey }, now);
    });
  }
  rotate(now = Date.now()): Promise<void> { return this.serialize(async () => { this.requireAdmin(); await this.commit("rotate", {}, now); }); }

  /** A new entry key (the old link reaches nobody), or none (`off`): a `link` commit every member follows. */
  replaceLink(off = false, now = Date.now()): Promise<string> {
    return this.serialize(async () => {
      this.requireAdmin();
      const entry = off ? null : identityFromSeedB64(toBase64Url(randomBytes(32)));
      // The new key is saved with the commit naming it: one write of the state (the chain, the secrets), not two.
      await this.commit("link", { x: entry?.pubKeyZ32 ?? "" }, now, () => { this.state.entry = { key: entry?.pubKeyZ32 ?? "", seedB64: entry?.seedB64 ?? "" }; });
      // Every member can answer the new link: its seed, sealed to each. One agreement a member, ~1 ms in JavaScript: sealed
      // a slice at a time, so a page sharing the thread draws meanwhile (250 members held it 230 ms).
      if (entry) {
        const pause = pacer(ENTRY_SLICE_MS);
        for (const key of this.others) {
          const frame = this.entryFrame(key);
          if (frame) this.hooks.addressed(key, frame);
          await pause();
        }
      }
      this.hooks.changed();
      return this.state.entry.key;
    });
  }

  /**
   * Leaves: a signed request any other member commits, and my secrets go now. The admin must
   * hand over the role first (the engine does it for a leaving admin). `follow`: commits and secrets are still taken
   * after (`followAfterLeave`).
   */
  leave(follow = false): Promise<CommunityLeaveFrame | null> {
    return this.serialize(async () => {
      if (this.state.status !== "active") return null;
      if (this.isAdmin && this.others.length) throw new Error("Make someone else the admin before leaving");
      const frame: CommunityLeaveFrame = { t: "group-leave", v: 2, g: this.id, s: this.myKey, ls: toBase64Url(sign(leaveStatement(this.id, this.myKey), this.identity.seed)) };
      // The admission this leave ends: an app from before reads `ls` alone, which says the same at every admission.
      const cp = this.state.checkpoint;
      let admittedHash: string | undefined;
      for (const c of this.ancestry(this.topHash)) {
        if (cp && c.e <= cp.e) break;
        if ((c.k === "add" && c.s === this.myKey) || (c.k === "create" && c.by === this.myKey)) { admittedHash = this.hashOf(c); break; }
      }
      admittedHash ??= cp?.admitted[this.myKey];
      if (admittedHash) frame.ls3 = toBase64Url(sign(leaveStatement3(this.id, this.myKey, admittedHash), this.identity.seed));
      this.hooks.broadcast(frame);
      const tip = this.state.secrets[this.topHash];
      this.leftSecret = tip ? { h: this.topHash, s: tip } : undefined;
      this.out("left", "You left this group");
      this.following = follow;
      await this.persist();
      this.hooks.changed();
      return frame;
    });
  }

  /**
   * After I left with `follow` (WISP 903 § Leaving, "A role that reaches a leave"): commits and secrets are taken still,
   * as a member whose admission lost takes them, so a hand-over that crossed my leave reaches me (`handOnAfterLeave`).
   * Once the app has forgotten the group (nothing is saved any more), the secret of the epoch I left in comes back, in
   * memory only, for the epochs derived from it. Nothing else is heard.
   */
  followAfterLeave(): Promise<void> {
    return this.serialize(async () => {
      if (!this.following || this.state.status !== "left") return;
      const kept = this.leftSecret;
      if (!kept) return;
      this.state.secrets[kept.h] = kept.s;
      for (const [child, c] of this.known) if (c.p === kept.h) this.takeDerived(child);
    });
  }

  /** What `followAfterLeave` brings back (the secret of the epoch I left in), for the app to keep while it follows. */
  get leftKept(): { h: string; s: string } | undefined { return this.following ? this.leftSecret : undefined; }

  /**
   * A community I left and followed (`leave(true)`), on the app's next start: it follows its chain again from what the
   * app kept of it, with the secret of the epoch I left in (`leftKept`), as `followAfterLeave` does.
   */
  resumeFollowing(kept: { h: string; s: string } | undefined): Promise<void> {
    return this.serialize(async () => {
      if (this.state.status !== "left") return;
      this.following = true;
      this.leftSecret = kept;
    }).then(() => this.followAfterLeave());
  }

  /**
   * After I left, a chain that names me the admin (a hand-over that crossed my leave): the role goes on to
   * `pick(<the member who handed it to me>)` with a `role` commit of mine, as an admin's leave hands it. Who handed it is
   * the signer of the newest `role` on my branch, whatever members committed on top since: an admission there would
   * otherwise steer the role to whoever let someone in. True when it went; false while the secret of my tip has not
   * come (it is tried again).
   */
  handOnAfterLeave(pick: (by: string) => string | undefined, now = Date.now()): Promise<boolean> {
    return this.serialize(async () => {
      if (!this.following || this.state.status !== "left" || this.admin !== this.myKey || !this.state.secrets[this.topHash]) return false;
      const cp = this.state.checkpoint;
      const tailFrom = [...this.state.chain.slice(cp ? 1 : 0)].reverse().find(c => c.k === "role" || c.k === "create")?.by;
      const giver = tailFrom ?? (cp ? (cp.handovers[cp.handovers.length - 1]?.by ?? cp.genesis.by) : undefined);
      const next = giver ? pick(giver) : undefined;
      if (!next || next === this.myKey || !rosterHas(this.roster, next)) return false;
      await this.commit("role", { s: next }, now);
      return true;
    });
  }

  /**
   * After I left, a chain that names me the admin whose tip's secret has not come (the fresh one of a commit below went
   * missing): the engine asks my edges for it (`catchUp`) while I follow, so the role can go on. Only what I still read
   * comes back (`readsAt`): epochs before the commit that takes me out, never that one's nor any later.
   */
  get leftWaitsForSecret(): boolean {
    return this.following && this.state.status === "left" && this.admin === this.myKey && !this.state.secrets[this.topHash];
  }

  /** Commits the leave requests I hold whose members are still in: the engine calls this on hubs. */
  commitPendingLeaves(now = Date.now()): Promise<number> {
    return this.serialize(async () => {
      // Admin work off on this device: the requests wait for a member who commits them, or for the person to turn it on.
      if (!this.isMember || !this.adminWork) return 0;
      // Not confirmed as the active device: the requests wait, untouched, for the next try (or another hub).
      if (this.state.pendingLeaves.length && this.hooks.adminTurn && !(await this.hooks.adminTurn())) return 0;
      let done = 0;
      // A hand-over that crossed the new admin's leave (its request is here, and never committed): the member who handed
      // it the role, leaving too, stays in until the role goes on. Its app follows the chain after it left, and may be the
      // only edge the new admin's app has to hand the role on over (WISP 903 § Leaving, "A role that reaches a leave").
      // The admin's request is kept, not committed: once its app hands the role on, it is a member's.
      const cp = this.state.checkpoint;
      const handedBy = this.state.pendingLeaves.some(r => r.s === this.admin)
        ? ([...this.state.chain.slice(cp ? 1 : 0)].reverse().find(c => c.k === "role")?.by ?? cp?.handovers[cp.handovers.length - 1]?.by)
        : undefined;
      for (const request of [...this.state.pendingLeaves]) {
        if ((request.s === handedBy || request.s === this.admin) && request.s !== this.myKey && rosterHas(this.roster, request.s)) continue;
        if (!rosterHas(this.roster, request.s) || request.s === this.myKey || request.s === this.admin) { this.state.pendingLeaves = this.state.pendingLeaves.filter(r => r !== request); continue; }
        try { const { hash } = await this.commit("leave", { s: request.s, ls: request.ls, ...(request.ls3 ? { ls3: request.ls3 } : {}) }, now); this.markLeft(hash, request.s); done++; } catch { /* not allowed right now */ }
        this.state.pendingLeaves = this.state.pendingLeaves.filter(r => r !== request);
      }
      if (done) await this.persist();
      return done;
    });
  }

  /**
   * Signs and says how far I had heard a member whose leave I just committed (`group-left`): per epoch, up to the first
   * number of my window of it I never heard, so a copy of the leaver's state cannot sign one later into the gap. A gap
   * at the window's bottom (a jump past it, or a counter raised by a restore) leaves the epoch out: nothing of it then.
   */
  private markLeft(h: string, leaver: string): void {
    const hi: Record<string, number> = {};
    const heard = Object.entries(this.state.seen[leaver] ?? {}).filter(([k]) => LEFT_EPOCH.test(k)).slice(-COMMUNITY_LIMITS.leftMarks);
    for (const [k, entry] of heard) {
      const bottom = Math.max(0, entry.high - COMMUNITY_LIMITS.replay + 1);
      let n = bottom;
      while (n < entry.high && entry.window.includes(n)) n++;
      const top = n === entry.high ? n : n - 1;
      if (top >= bottom) hi[k] = top;
    }
    const sig = toBase64Url(sign(leftStatement(this.id, h, hi), this.identity.seed));
    this.keepLeft(h, { hi, sig });
    this.hooks.broadcast({ t: "group-left", v: 2, g: this.id, h, hi, sig });
  }

  private out(status: CommunityStatus, reason: string): void {
    this.state.status = status;
    this.state.statusReason = reason;
    this.state.secrets = {};
    this.state.store = [];
    delete this.state.compacted;
    delete this.state.unsaid;
    for (const id of this.onRows.values()) this.hooks.forgetFrame?.(id);
    this.onRows.clear();
    delete this.state.lasting;
    delete this.state.lastingRank;
    delete this.state.early;
    this.state.entry = { key: this.state.entry.key, seedB64: "" };
    this.waiting = []; this.waitingBytes = 0; this.pendingCommits.clear(); this.pendingSecrets.clear();
  }

  /**
   * `mentions`: places of the text that name members, sealed with it (`m`). Never everyone in a community. They
   * count against the text's 16 KiB, so the box stays within what older apps accept. `reply`: the message it
   * answers (`r`), counted the same way. `forwarded`: a forwarded text's hop count (`fw`, WISP 903 § Forwards). `card`:
   * a status card, checked by the caller (`sc`, WISP 405 · Status Cards), counted the same way; the text is its fallback.
   * `file`: a file or voice message the text announces (`fl`, WISP 503 · Group Files), counted the same way; the text is
   * its caption, or the line an older app shows.
   */
  sendText(text: string, nick?: string, now = Date.now(), mentions: readonly GroupMention[] = [], reply?: WireReply, forwarded?: number, card?: StatusCard, file?: GroupFileMeta): Promise<{ id: string } | { error: string }> {
    return this.serialize(async () => {
      if (!this.isMember) return { error: this.state.statusReason ?? "You are not in this group" };
      const trimmed = text.trim();
      if (!trimmed) return { error: "Nothing to send" };
      const described = file === undefined ? undefined : readGroupFileMeta(file);
      if (file !== undefined && !described) return { error: "That file cannot go to a group" };
      const named = validMentions(wireMentions(mentions), trimmed, false);
      const answers = reply && readReply(wireReply(reply), groupReplyAuthor);
      const replyBytes = answers ? utf8Encode(JSON.stringify(answers)).length : 0;
      const fileBytes = described ? utf8Encode(JSON.stringify(described)).length + 8 : 0;
      const hops = readForwarded(forwarded);
      if (utf8Encode(trimmed).length + mentionsBytes(named) + replyBytes + fileBytes + (hops ? 16 : 0) + (card ? statusCardBytes(card) + 8 : 0) > COMMUNITY_LIMITS.textBytes) return { error: "Message exceeds 16 KiB" };
      // A text an app killed mid-send left saved but not stored or said goes first, in its place.
      await this.sayUnsaid();
      const sent = await this.sendPayload(() => ({ text: trimmed, ...(named.length ? { m: named } : {}), ...(answers ? { r: answers } : {}), ...(hops ? { fw: hops } : {}), ...(card ? { sc: card } : {}), ...(described ? { fl: described } : {}) }), nick, now);
      if ("error" in sent) return sent;
      // The counter and the frame are saved before the row is stored: an app killed after the row but before the save
      // gave the next text this same id, and the members held one text or the other under it, or dropped the next as
      // seen. Until the row is stored and the frame said, the number is `unsaid`, and an app opened again does both (`resume`).
      const key = frameKey(sent.frame);
      this.state.unsaid = [...(this.state.unsaid ?? []), key];
      this.markUnheard(sent.frame);
      const unsend = async () => {
        this.state.store = this.state.store.filter(f => f !== sent.frame);
        this.state.unsaid = (this.state.unsaid ?? []).filter(k => k !== key);
        this.state.unheard = (this.state.unheard ?? []).filter(k => k !== key);
        await this.persist().catch(() => {});
      };
      try { await this.persist(); } catch (error) { await unsend(); throw error; }
      let onRow: boolean | void;
      try {
        onRow = await this.hooks.message({ id: sent.id, sender: this.myKey, epoch: sent.frame.e, seq: sent.frame.n, timestamp: now, text: trimmed, ...(named.length ? { mentions: named } : {}), ...(answers ? { reply: answers } : {}), ...(hops ? { forwarded: hops } : {}), ...(card ? { card } : {}), ...(described ? { file: described } : {}), frame: sent.frame });
      } catch (error) {
        // Never said, so not sent. A row the app stored before it failed brings its frame, and a counter above it, back
        // when the app opens again (`takeRows`).
        await unsend();
        throw error;
      }
      if (onRow === true) this.onRows.set(storeKey(sent.frame), sent.id);
      this.state.unsaid = (this.state.unsaid ?? []).filter(k => k !== key);
      // Said once more after a kill before this save: members take a frame they hold as already seen.
      await this.say(sent.frame, true);
      return { id: sent.id };
    });
  }

  /**
   * An application frame to everyone in the group (a note about a payment, a request anyone may pay): sealed to
   * the epoch like text, signed, kept and caught up like text, and handed to the other members' `app` hook
   * instead of their history. A fleeting one (`CommunitySessionHooks.fleeting`) is only said to those up now, and may be
   * as large as a text (a call's SDP, WISP 603): it is never kept, so it takes no room among what a member catches up.
   */
  sendApp(frame: Record<string, unknown>, nick?: string, now = Date.now()): Promise<{ id: string } | { error: string }> {
    return this.serialize(async () => {
      if (!this.isMember) return { error: this.state.statusReason ?? "You are not in this group" };
      const fleeting = isObject(frame) && this.hooks.fleeting?.(frame) === true;
      if (!isObject(frame) || utf8Encode(JSON.stringify(frame)).length > (fleeting ? COMMUNITY_LIMITS.textBytes : COMMUNITY_LIMITS.appBytes)) return { error: "Too large for the group" };
      const sent = await this.sendPayload(() => ({ x: frame }), nick, now, !fleeting);
      if ("error" in sent) return sent;
      if (fleeting) {
        // Its sequence number is spent: saved before it goes, so it is never sealed twice. Nothing else it changes is kept,
        // so the counter alone is saved (`saveSeq`), while the state last saved whole counts under the same commit: one
        // under an older commit, or none yet in this run, would not say which commit the counter goes with.
        if (this.hooks.saveSeq && this.savedSeqH === this.state.seqH) await this.hooks.saveSeq({ seq: this.state.seq, seqH: this.state.seqH });
        else await this.persist();
        this.hooks.broadcast(sent.frame);
        return { id: sent.id };
      }
      this.keepLasting({ id: sent.id, sender: this.myKey, epoch: sent.frame.e, timestamp: sent.frame.ts, frame }, sent.frame);
      await this.say(sent.frame);
      return { id: sent.id };
    });
  }

  /**
   * An application frame that says the group's state (`CommunitySessionHooks.lasting`) in place of the one of its
   * kind kept now, unless that one is newer (by its rank, `CommunitySessionHooks.lastingRank`, the order the app shows
   * it live in; then the author's time; then its epoch, so one said again under a newer commit takes the first's place;
   * then the frame's identity, so every member keeps the same one). A rank further ahead of my clock than
   * `COMMUNITY_LIMITS.lastingAheadMs` is no rank: such a frame is not kept, and one kept from before gives way.
   */
  private keepLasting(message: CommunityIncomingApp, frame: CommunityMessageFrame): void {
    const kind = this.hooks.lasting?.(message);
    if (typeof kind !== "string" || !kind) return;
    const bound = (this.hooks.clock?.() ?? Date.now()) + COMMUNITY_LIMITS.lastingAheadMs;
    const asked = this.hooks.lastingRank?.(message);
    const rank = typeof asked === "number" && Number.isSafeInteger(asked) ? asked : frame.ts;
    if (rank > bound) return;
    const kept = { ...this.state.lasting };
    const now = kept[kind], nowRank = now && (this.state.lastingRank?.[kind] ?? now.ts);
    if (now && nowRank !== undefined && nowRank <= bound && (nowRank > rank || (nowRank === rank
      && (now.ts > frame.ts || (now.ts === frame.ts && (now.e > frame.e || (now.e === frame.e && frameKey(now) >= frameKey(frame)))))))) return;
    if (!now && Object.keys(kept).length >= COMMUNITY_LIMITS.lasting) return;
    kept[kind] = frame;
    this.state.lasting = kept;
    this.state.lastingRank = { ...this.state.lastingRank, [kind]: rank };
  }

  /**
   * An edit of one of my messages (WISP 903 · Group Community § Edits): an application frame like `sendApp`'s, sealed
   * to the current epoch, but with a text's room rather than an application frame's, since it carries a whole text.
   * The nick is left out when the text leaves no room for it.
   */
  sendEdit(edit: { id: string; v: number; ts: number; text: string; mentions?: readonly GroupMention[]; card?: StatusCard; remove?: boolean }, nick?: string, now = Date.now()): Promise<{ id: string } | { error: string }> {
    return this.serialize(async () => {
      if (!this.isMember) return { error: this.state.statusReason ?? "You are not in this group" };
      if (communityMessageAuthor(edit.id) !== this.myKey) return { error: "Only your own messages can be edited" };
      if (!(edit.remove ? validRemovalNumber(edit.v) : edit.card ? cardEditNumber(edit.v) : validEditNumber(edit.v))) return { error: "This message was edited too many times" };
      const text = edit.text.trim();
      if (!validEditText(text)) return { error: text ? "Message exceeds 16 KiB" : "An edit cannot be empty" };
      const named = edit.remove ? [] : validMentions(wireMentions(edit.mentions ?? []), text, false);
      // A removal (WISP 400 § Delete for everyone) carries its fallback text alone.
      const frame = communityEditFrame({ id: edit.id, e: edit.v, ts: edit.ts, m: text, k: named, ...(edit.card && !edit.remove && { sc: edit.card }), ...(edit.remove && { rm: true as const }) });
      // What a message's box holds (`isMessageFrame`): the text's bound and a little more.
      const room = COMMUNITY_LIMITS.textBytes + 256, clean = sanitizeNick(nick);
      const size = (withNick: boolean) => utf8Encode(JSON.stringify(withNick && clean ? { x: frame, nick: clean } : { x: frame })).length;
      if (size(false) > room) return { error: "Too long to edit in this group" };
      const sent = await this.sendPayload(() => ({ x: frame }), size(true) <= room ? nick : undefined, now);
      if ("error" in sent) return sent;
      await this.say(sent.frame);
      return { id: sent.id };
    });
  }

  /**
   * A payload for one member only (`to`), carried by the group like any frame: every hub relays it and every
   * member keeps it for whoever was away, but only `to` can open it, and only I can have made it (see
   * `sealPair`). The group learns that I sent `to` something, and when; not what.
   */
  sendPair(to: string, payload: Record<string, unknown>, nick?: string, now = Date.now()): Promise<{ id: string } | { error: string }> {
    return this.serialize(async () => {
      if (!this.isMember) return { error: this.state.statusReason ?? "You are not in this group" };
      if (to === this.myKey || !rosterHas(this.roster, to)) return { error: "Not a member of this group" };
      if (!isObject(payload)) return { error: "Nothing to send" };
      const plain = utf8Encode(JSON.stringify(payload));
      if (plain.length > COMMUNITY_LIMITS.appBytes) return { error: "Too large for the group" };
      const sent = await this.sendPayload(header => ({ p: { to, ...sealPair(this.identity.seed, this.myKey, to, plain, pairAad(header, to)) } }), nick, now);
      if ("error" in sent) return sent;
      await this.say(sent.frame);
      return { id: sent.id };
    });
  }

  /** Seals, signs and keeps a frame under the current epoch (the caller holds the queue, persists and broadcasts). */
  private async sendPayload(body: (header: Pick<CommunityMessageFrame, "g" | "e" | "h" | "s" | "n" | "ts">) => Record<string, unknown>, nick: string | undefined, now: number, kept = true): Promise<{ id: string; frame: CommunityMessageFrame } | { error: string }> {
    const h = this.topHash, secret = this.state.secrets[h];
    if (!secret) return { error: "This epoch's key has not arrived yet. Wait for a member to catch you up." };
    if (this.state.seqH !== h) { this.state.seq = 0; this.state.seqH = h; }
    // Every head starts at the floor, not at 0, and a floor raised under a running head counts at once.
    const floor = this.hooks.seqFloor?.() ?? 0;
    const n = Math.max(this.state.seq, Number.isSafeInteger(floor) && floor > 0 ? floor : 0);
    this.state.seq = n + 1;
    const header = { g: this.id, e: this.epoch, h: shortHash(h), s: this.myKey, n, ts: now };
    const clean = sanitizeNick(nick);
    const payload = JSON.stringify(clean ? { ...body(header), nick: clean } : body(header));
    const { n: nn, c } = encryptText(epochKeys(fromBase64Url(secret), this.id, this.epoch).message, messageAad(header), payload);
    const unsigned = { ...header, nn, c };
    const frame: CommunityMessageFrame = { t: "group-msg", v: 2, ...unsigned, sig: toBase64Url(sign(messageSigned(unsigned), this.identity.seed)) };
    this.markSeen(frame);
    if (kept) this.keep(frame);
    return { id: communityMessageId(this.myKey, header.e, header.h, n), frame };
  }

  /**
   * Saves, then says my frame on every edge. One no edge took (none is up: I just joined, or my app just opened) is
   * remembered until a member it was written for is handed it: I may be behind on the chain without knowing, and the
   * first member I reach may be one let in since, who cannot read it but can carry it (`receiveSync`). `saved`: the
   * caller marked it unheard and saved it (`sendText`).
   */
  private async say(frame: CommunityMessageFrame, saved = false): Promise<void> {
    const inStore = new Set(this.state.store.filter(f => f.s === this.myKey).map(frameKey));
    if (!saved) {
      this.markUnheard(frame);
      await this.persist();
    }
    if (this.hooks.broadcast(frame) === 0) {
      // Said alone: I may be behind on the chain without knowing (`resealBehind`).
      this.state.alone = rememberAlone(this.state.alone, frameKey(frame), key => inStore.has(key));
      this.persistSoon();
      return;
    }
    this.state.unheard = (this.state.unheard ?? []).filter(key => key !== frameKey(frame));
    this.persistSoon();
  }
  /** My frame in `unheard`, before it is said: the frames of mine the store no longer holds leave it. */
  private markUnheard(frame: CommunityMessageFrame): void {
    const inStore = new Set(this.state.store.filter(f => f.s === this.myKey).map(frameKey));
    this.state.unheard = [...(this.state.unheard ?? []).filter(key => inStore.has(key) && key !== frameKey(frame)), frameKey(frame)].slice(-UNHEARD_KEPT);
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
      const frame = this.isMember ? this.state.store.find(f => f.s === this.myKey && frameKey(f) === key) : undefined;
      const row = frame && this.ownRow(frame);
      // Stored before it leaves the list: a store that fails keeps it there, for the next tick.
      if (frame && row) {
        let onRow: boolean | void;
        try { onRow = await this.hooks.message(row); } catch { return; }
        if (onRow === true) this.onRows.set(storeKey(frame), row.id);
      }
      this.state.unsaid = (this.state.unsaid ?? []).filter(k => k !== key);
      if (frame && row) await this.say(frame); else await this.persist();
    }
  }

  /** The row of one of my own texts, as `sendText` stored it, opened from its frame; none for anything else, or one deleted for everyone. */
  private ownRow(f: CommunityMessageFrame): CommunityIncomingMessage | undefined {
    const found = this.commitByShort(f.e, f.h), secret = found && this.state.secrets[found.hash];
    const plain = secret ? decryptText(epochKeys(fromBase64Url(secret), this.id, f.e).message, messageAad(f), f.nn, f.c) : null;
    let parsed: unknown = null;
    try { parsed = plain === null ? null : JSON.parse(plain); } catch { /* not a payload */ }
    if (!isObject(parsed) || typeof parsed.text !== "string" || parsed.o !== undefined) return undefined;
    const id = communityMessageId(this.myKey, f.e, f.h, f.n);
    if (this.hooks.removed?.(id)) return undefined;
    const text = parsed.text, mentions = validMentions(parsed.m, text, false), reply = parsed.r === undefined ? undefined : readReply(parsed.r, groupReplyAuthor);
    const forwarded = readForwarded(parsed.fw), card = parsed.sc === undefined ? undefined : readStatusCard(parsed.sc), file = parsed.fl === undefined ? undefined : readGroupFileMeta(parsed.fl) ?? undefined;
    return { id, sender: this.myKey, epoch: f.e, seq: f.n, timestamp: f.ts, text, ...(mentions.length ? { mentions } : {}), ...(reply ? { reply } : {}),
      ...(forwarded ? { forwarded } : {}), ...(card ? { card } : {}), ...(file ? { file } : {}), frame: f };
  }

  /**
   * Message `id` was deleted for everyone (WISP 400 § Delete for everyone), by its author or here: its frame goes from
   * the store, so no catch-up hands it to a member who was away (they get the removal, which stays). A frame said again
   * (`reseal`) carries the first one's place inside: its author's are opened to tell.
   */
  forget(id: string): void {
    const author = id.slice(0, id.indexOf(":"));
    const kept = this.state.store.filter(f => f.s !== author || this.storedId(f) !== id);
    const dropped = kept.length !== this.state.store.length;
    if (dropped) {
      const left = new Set(kept.map(storeKey));
      for (const f of this.state.store) if (!left.has(storeKey(f))) this.onRows.delete(storeKey(f));
      this.state.store = kept;
    }
    if (this.unquote(quoted => quoted === id) || dropped) this.persistSoon();
  }

  /**
   * The frames whose reply quotes a message deleted for everyone (`gone`): the line of it (`r.s`) is sealed with them,
   * and opens with the epoch secret this profile keeps. Mine is sealed again with an empty line, in its place, time and
   * reply, and signed again: a member who holds the first drops it as seen, one who missed it gets the reply without
   * the line. A member's I cannot sign again: it goes, and its author hands it on. Either way the row that held the
   * first gives it up; mine is saved with the state from then on.
   */
  private unquote(gone: (id: string) => boolean): boolean {
    let changed = false;
    const store: CommunityMessageFrame[] = [];
    for (const f of this.state.store) {
      const key = this.messageKey(f);
      const plain = key ? decryptText(key, messageAad(f), f.nn, f.c) : null;
      let parsed: unknown = null;
      try { parsed = plain === null ? null : JSON.parse(plain); } catch { /* not a payload */ }
      const r = isObject(parsed) ? parsed.r : undefined;
      if (!isObject(r) || typeof r.i !== "string" || r.s === "" || !gone(r.i)) { store.push(f); continue; }
      changed = true;
      const row = this.onRows.get(storeKey(f));
      if (row !== undefined) { this.onRows.delete(storeKey(f)); this.hooks.forgetFrame?.(row); }
      if (f.s !== this.myKey) continue;
      const { n: nn, c } = encryptText(key!, messageAad(f), JSON.stringify({ ...(parsed as Record<string, unknown>), r: { ...r, s: "" } }));
      const unsigned = { g: f.g, e: f.e, h: f.h, s: f.s, n: f.n, ts: f.ts, nn, c };
      store.push({ t: "group-msg", v: 2, ...unsigned, sig: toBase64Url(sign(messageSigned(unsigned), this.identity.seed)) });
    }
    if (changed) this.state.store = store;
    return changed;
  }

  /** The key a stored frame is sealed with, when I hold its epoch's secret. */
  private messageKey(f: CommunityMessageFrame): Uint8Array | undefined {
    const found = this.commitByShort(f.e, f.h), secret = found && this.state.secrets[found.hash];
    return secret ? epochKeys(fromBase64Url(secret), this.id, f.e).message : undefined;
  }

  /** The id of the message a stored frame is, by its first place when it was said again (and I can open it). */
  private storedId(f: CommunityMessageFrame): string {
    const found = this.commitByShort(f.e, f.h), secret = found && this.state.secrets[found.hash];
    const plain = secret ? decryptText(epochKeys(fromBase64Url(secret), this.id, f.e).message, messageAad(f), f.nn, f.c) : null;
    let parsed: unknown = null;
    try { parsed = plain === null ? null : JSON.parse(plain); } catch { /* not a payload: its own place */ }
    const original = isObject(parsed) && parsed.o !== undefined ? readOriginal(parsed.o, f) : null;
    return original ? communityMessageId(f.s, original.e, original.h, original.n) : communityMessageId(f.s, f.e, f.h, f.n);
  }

  private keep(frame: CommunityMessageFrame): void {
    // Taken again after a save that was lost (`persistSoon`): its row, and so the store, has it already.
    if (this.onRows.has(storeKey(frame))) return;
    this.state.store.push(frame);
    this.trimStore();
  }
  private trimStore(): void {
    let bytes = this.state.store.reduce((sum, f) => sum + f.c.length, 0);
    while (this.state.store.length > COMMUNITY_LIMITS.store || bytes > COMMUNITY_LIMITS.storeBytes) {
      const oldest = this.state.store.shift()!;
      bytes -= oldest.c.length;
      const row = this.onRows.get(storeKey(oldest));
      if (row === undefined) continue;
      this.onRows.delete(storeKey(oldest));
      this.hooks.forgetFrame?.(row);
    }
  }
  /** The frames the app's rows hold, into the store: oldest first by when they were written, with what the record kept from before. */
  private takeRows(rows: readonly { id: string; frame: CommunityMessageFrame }[]): void {
    if (!rows.length) return;
    const inRecord = new Map(this.state.store.map(f => [storeKey(f), f]));
    for (const { id, frame } of rows) {
      // My counter goes above a row of mine an older app stored before it was killed mid-send, its counter unsaved.
      if (frame.s === this.myKey && frame.h === shortHash(this.state.seqH) && frame.n >= this.state.seq && frame.n < OWN_FRAME_LIMIT) this.state.seq = frame.n + 1;
      // Mine sealed again since (`unquote`), the app stopped before the row gave the first up: the record's stands.
      const recorded = inRecord.get(storeKey(frame));
      if (recorded && frame.s === this.myKey && recorded.sig !== frame.sig) { this.hooks.forgetFrame?.(id); continue; }
      this.onRows.set(storeKey(frame), id);
      if (!recorded) this.state.store.push(messageFields(frame));
    }
    this.state.store.sort((a, b) => a.ts - b.ts);
    this.trimStore();
  }

  /**
   * My frames sealed under a commit I took for the newest while I was behind (no edge was up, and others were let in
   * meanwhile): the members let in before I said them could never open them. Once the chain I follow (and its secret)
   * says so, each is said again under the current commit, with the same content and time and `o` naming the first, so
   * those who read the first do not show it twice and everyone keeps one id for it (replies, edits, reactions). Once
   * per frame, when the chain has settled. A payload for one member is sealed to its first frame and cannot be said
   * again: it stays as it was. The engine calls `reseal` now and then.
   */
  reseal(): Promise<void> {
    if (!this.state.alone?.length) return Promise.resolve();
    return this.serialize(async () => {
      const now = this.hooks.clock?.() ?? Date.now();
      if (this.needsCatchUp || now - this.chainMovedAt < SAID_AGAIN.settledMs) return;
      await this.resealBehind();
    });
  }

  private async resealBehind(): Promise<void> {
    if (!this.isMember || !this.state.alone?.length || !this.state.secrets[this.topHash]) return;
    const alone = new Set(this.state.alone);
    // When each member now in was let in (its last admission), by the admitting member's clock: before my frame, by
    // mine, it was in the group when I said it. (Someone let in after it is not handed what came before.)
    const admitted = new Map<string, number>();
    for (let i = this.state.checkpoint ? 1 : 0; i < this.state.chain.length; i++) {
      const c = this.state.chain[i];
      if (c.k === "add" && c.s) admitted.set(c.s, c.ts);
    }
    const looked: string[] = [];
    for (const f of [...this.state.store]) {
      if (f.s !== this.myKey || !alone.has(frameKey(f))) continue;
      const found = this.commitByShort(f.e, f.h);
      // Still the newest I know: nothing says yet whether I was behind.
      if (!found || found.hash === this.topHash || !this.mainIndex.has(found.hash)) continue;
      looked.push(frameKey(f));
      const then = this.rosterAt(found.hash), secret = this.state.secrets[found.hash];
      if (!then || !secret) continue;
      const since = this.roster.filter(([key]) => !rosterHas(then, key)).map(([key]) => admitted.get(key) ?? Infinity);
      // Only for members let in before I said it, and never sealed where one let in after could open it: the current
      // commit is the one sealing it, so one such member there means it stays as it was.
      if (!since.some(ts => ts <= f.ts) || since.some(ts => ts > f.ts)) continue;
      const plain = decryptText(epochKeys(fromBase64Url(secret), this.id, f.e).message, messageAad(f), f.nn, f.c);
      let parsed: unknown = null;
      try { parsed = plain === null ? null : JSON.parse(plain); } catch { /* not a payload to say again */ }
      if (!isObject(parsed) || isObject(parsed.p)) continue;
      // Said again once already (I was behind twice): it still names the very first.
      const o = readOriginal(parsed.o, f) ?? { e: f.e, h: f.h, n: f.n };
      const { nick, o: _first, ...body } = parsed;
      void _first;
      const name = typeof nick === "string" ? nick : undefined;
      const fits = (withNick: boolean) => Math.ceil((utf8Encode(JSON.stringify({ ...body, o, ...(withNick && name ? { nick: name } : {}) })).length + 16) * 4 / 3) + 4 <= MAX_TEXT_BOX;
      if (!fits(false)) continue;
      const sent = await this.sendPayload(() => ({ ...body, o }), fits(true) ? name : undefined, f.ts);
      if ("error" in sent) continue;
      this.resealedFrom.set(frameKey(sent.frame), communityMessageId(this.myKey, o.e, o.h, o.n));
      await this.say(sent.frame);
    }
    if (!looked.length) return;
    // Looked at once each; one said again that reached nobody is in the list again, by its own key.
    this.state.alone = (this.state.alone ?? []).filter(key => !looked.includes(key));
    this.persistSoon();
  }

  /**
   * My lasting frames (`keepLasting`), said again under the current commit once theirs is half the window behind: past
   * the window no member finds that commit or holds its secret, and a member back from away after more commits than
   * that was never handed the group's state. With the same content and time and `o` naming the first, as
   * `resealBehind` says one, so it stays one message, and in the place of the one kept, everywhere.
   */
  private async renewLasting(): Promise<void> {
    if (!this.isMember || !this.state.secrets[this.topHash]) return;
    for (const [kind, f] of Object.entries(this.state.lasting ?? {})) {
      if (f.s !== this.myKey || this.epoch - f.e < COMMUNITY_LIMITS.window / 2) continue;
      const found = this.commitByShort(f.e, f.h), secret = found && this.state.secrets[found.hash];
      if (!secret) continue;
      const plain = decryptText(epochKeys(fromBase64Url(secret), this.id, f.e).message, messageAad(f), f.nn, f.c);
      let parsed: unknown = null;
      try { parsed = plain === null ? null : JSON.parse(plain); } catch { /* not a payload to say again */ }
      if (!isObject(parsed) || !isObject(parsed.x)) continue;
      const o = readOriginal(parsed.o, f) ?? { e: f.e, h: f.h, n: f.n };
      const id = communityMessageId(this.myKey, o.e, o.h, o.n);
      // Still the group's state, said by me (an admin's pin, while I am the admin).
      if (this.hooks.lasting?.({ id, sender: this.myKey, epoch: this.epoch, timestamp: f.ts, frame: parsed.x }) !== kind) continue;
      const { nick, o: _first, ...body } = parsed;
      void _first;
      const name = typeof nick === "string" ? nick : undefined;
      const fits = (withNick: boolean) => Math.ceil((utf8Encode(JSON.stringify({ ...body, o, ...(withNick && name ? { nick: name } : {}) })).length + 16) * 4 / 3) + 4 <= MAX_TEXT_BOX;
      if (!fits(false)) continue;
      const sent = await this.sendPayload(() => ({ ...body, o }), fits(true) ? name : undefined, f.ts);
      if ("error" in sent) continue;
      this.resealedFrom.set(frameKey(sent.frame), id);
      this.keepLasting({ id, sender: this.myKey, epoch: sent.frame.e, timestamp: f.ts, frame: parsed.x }, sent.frame);
      await this.say(sent.frame);
    }
  }

  /** Whether a lasting frame kept here is `f`'s author's, said at its time, and is the message `id` (the first's, said again). */
  private keepsLasting(f: CommunityMessageFrame, id: string): boolean {
    return Object.values(this.state.lasting ?? {}).some(kept => {
      if (kept.s !== f.s || kept.ts !== f.ts || frameKey(kept) === frameKey(f)) return false;
      const found = this.commitByShort(kept.e, kept.h), secret = found && this.state.secrets[found.hash];
      const plain = secret ? decryptText(epochKeys(fromBase64Url(secret), this.id, kept.e).message, messageAad(kept), kept.nn, kept.c) : null;
      let parsed: unknown;
      try { parsed = plain === null ? null : JSON.parse(plain); } catch { return false; }
      if (!isObject(parsed)) return false;
      const o = readOriginal(parsed.o, kept) ?? kept;
      return communityMessageId(kept.s, o.e, o.h, o.n) === id;
    });
  }

  /** The message a frame of mine is: the first one's id for a frame said again (`resealBehind`), else its own. */
  messageIdOf(f: { s: string; e: number; h: string; n: number }): string {
    return (f.s === this.myKey && this.resealedFrom.get(frameKey(f))) || communityMessageId(f.s, f.e, f.h, f.n);
  }

  /**
   * Where I am and what I have, for the member at the other end of an edge that just opened. `to`: that member, now
   * asked: my answer to its own sync asks nothing more for a while. A second sync went, and its answer took the place of
   * what was left of the first from its start: a member back after 256 messages was handed 288 (2026-10-14).
   */
  syncFrame(to?: string): CommunitySyncFrame {
    // What the answers now over handed first: `have` below asks `to` no more for what rolled out of its store.
    this.settleAnswers();
    if (to) { const now = this.hooks.clock?.() ?? Date.now(); this.asked.set(to, now); this.answering.set(to, now + ANSWER_WINDOW_MS); }
    // To a key no commit I hold names (a hub's edge to a key in its lobby or the beacon, which anyone once given the
    // rendezvous secret can write): my tip only. A member ahead of me answers it with the commits I lack, and nobody
    // else learns who said what here, how much, or the commits before it.
    if (to && !rosterHas(this.roster, to) && !this.isRecentMember(to) && !this.lostAt(to)) {
      const open = this.answerOf.get(to);
      this.answerOf.set(to, { have: {}, top: open?.top ?? {}, low: open?.low ?? {}, heard: open?.heard ?? false });
      return { t: "group-sync", v: 2, g: this.id, e: this.epoch, h: this.topHash, have: {}, secrets: [] };
    }
    const have: Record<string, Record<string, number>> = {};
    const recent = new Set(this.state.store.map(f => seenKey(f.e, f.h)));
    const now = this.hooks.clock?.() ?? Date.now();
    for (const [sender, byKey] of Object.entries(this.state.seen)) for (const [key, entry] of Object.entries(byKey)) {
      if (!recent.has(key)) continue;
      (have[sender] ??= {})[key] = this.haveOf(entry, now, to ? this.lowOf.get(to)?.[sender]?.[key] : undefined);
    }
    // The lasting frames I hold too: once their epoch has no frame left in the store, every answer handed me the pin
    // again, dropped as a duplicate (2026-10-16).
    for (const f of Object.values(this.state.lasting ?? {})) {
      const key = seenKey(f.e, f.h);
      (have[f.s] ??= {})[key] ??= Math.max(f.n, this.state.seen[f.s]?.[key]?.high ?? -1);
    }
    if (to) {
      const open = this.answerOf.get(to);
      this.answerOf.set(to, { have: Object.fromEntries(Object.entries(have).map(([sender, byKey]) => [sender, { ...byKey }])), top: open?.top ?? {}, low: open?.low ?? {}, heard: open?.heard ?? false });
    }
    const secrets = this.state.chain.slice(-COMMUNITY_LIMITS.window - 1).map(c => this.hashOf(c)).filter(h => this.state.secrets[h]).map(shortHash);
    const loc: string[] = [];
    for (let back = 1; back < this.state.chain.length && loc.length < 12; back *= 2) loc.push(this.hashOf(this.state.chain[this.state.chain.length - 1 - back]));
    this.ownName();
    return { t: "group-sync", v: 2, g: this.id, e: this.epoch, h: this.topHash, loc, have, secrets, mt: groupMetaTag(this.state.meta), nt: this.namesTag() };
  }

  // -- name records (WISP 903 § Messages, "The name record") ---------------------------------------

  /** Which name records I hold, of members in the roster: a sync whose tag differs is answered with them all. */
  private namesTag(): string {
    const held = Object.entries(this.state.names ?? {}).filter(([key]) => rosterHas(this.roster, key)).map(([key, r]) => `${key}.${r.v}`).sort();
    return sha256Hex(utf8Encode(held.join(","))).slice(0, 16);
  }

  /**
   * My name record, signed again when the name my app shares changed since, and once after my counters were raised (WISP
   * 06 § Raised counters): a copy from older state holds the record from before any rename the device it replaces made
   * since, which every other member holds newer. None while my app shares no name, or I am not in the roster.
   */
  private ownName(): CommunityNameRecord | undefined {
    const nm = sanitizeNick(this.hooks.nick?.());
    if (this.state.status !== "active" || nm === undefined || !rosterHas(this.roster, this.myKey)) return undefined;
    const raised = this.hooks.seqFloor?.() ?? 0, floor = Number.isSafeInteger(raised) && raised > 0 ? raised : 0;
    const held = this.state.names?.[this.myKey];
    if (held?.nm === nm && (held.nf ?? 0) >= floor) return held;
    const v = Math.max(this.hooks.clock?.() ?? Date.now(), (held?.v ?? 0) + 1);
    const record = { v, nm, sig: toBase64Url(sign(nameSigned(this.id, this.myKey, v, nm), this.identity.seed)), ...(floor ? { nf: floor } : {}) };
    (this.state.names ??= {})[this.myKey] = record;
    this.persistSoon();
    return record;
  }

  /** `key`'s record sealed under my current epoch, or none while I lack its secret. */
  private nameFrameOf(key: string, record: CommunityNameRecord): CommunityNameFrame | undefined {
    const secret = this.state.secrets[this.topHash];
    if (!secret) return undefined;
    const header = { g: this.id, e: this.epoch, h: shortHash(this.topHash), k: key, nv: record.v };
    const { n: nn, c } = encryptText(epochKeys(fromBase64Url(secret), this.id, this.epoch).message, nameAad(header), JSON.stringify({ nm: record.nm, sig: record.sig }));
    return { t: "group-name", v: 2, ...header, nn, c };
  }

  /** My name record, for an edge that just opened; none while my app shares no name. */
  nameFrame(): CommunityNameFrame | undefined {
    const record = this.ownName();
    return record && this.nameFrameOf(this.myKey, record);
  }

  /**
   * On each tick: my name record on every edge, once per start and again when the name my app shares changes. Most
   * members have no edge with me: hubs pass it on, and whoever holds it hands it over at sync. Not said while no edge
   * took it: the next tick tries again.
   */
  sayName(): Promise<void> {
    return this.serialize(async () => {
      const record = this.ownName();
      if (!record || record.v === this.nameSaid) return;
      const frame = this.nameFrameOf(this.myKey, record);
      if (frame && this.hooks.broadcast(frame) !== 0) this.nameSaid = record.v;
    });
  }

  /** Every record I hold of members in the roster but `to`, sealed under my current epoch, for a sync whose tag differs from mine. */
  private namesFor(to: string, theirTag: unknown): CommunityNameFrame[] {
    if (typeof theirTag !== "string") return [];
    this.ownName();
    if (theirTag === this.namesTag()) return [];
    return Object.entries(this.state.names ?? {}).filter(([key]) => key !== to && rosterHas(this.roster, key))
      .map(([key, record]) => this.nameFrameOf(key, record)).filter((f): f is CommunityNameFrame => !!f);
  }

  /**
   * A member's name record, from its edge or handed on: taken when it is newer than the one I hold, both the member and
   * whoever handed it are in the roster, its box opens and the member's signature holds. Its name shows when it is newer
   * than the last one a message or an edge said (as a message's, `receiveMessage`). A few new ones a minute per member.
   * Returns whether it was taken, so a hub passes it on the first time only.
   */
  private receiveName(from: string, raw: Record<string, unknown>): boolean {
    const frame = readNameFrame(raw);
    if (!frame || frame.k === this.myKey || !rosterHas(this.roster, from) || !rosterHas(this.roster, frame.k) || frame.e > this.epoch) return false;
    if (frame.nv <= (this.state.names?.[frame.k]?.v ?? 0)) return false;
    const found = this.commitByShort(frame.e, frame.h), secret = found && this.state.secrets[found.hash];
    if (!secret) return false;
    const plain = decryptText(epochKeys(fromBase64Url(secret), this.id, frame.e).message, nameAad(frame), frame.nn, frame.c);
    if (plain === null) return false;
    let body: { nm?: unknown; sig?: unknown };
    try { body = JSON.parse(plain) as typeof body; } catch { return false; }
    if (!isObject(body) || typeof body.nm !== "string" || sanitizeNick(body.nm) !== body.nm || typeof body.sig !== "string" || !SIG.test(body.sig)) return false;
    try { if (!verify(fromBase64Url(body.sig), nameSigned(this.id, frame.k, frame.nv, body.nm), publicKeyFromZ32(frame.k))) return false; } catch { return false; }
    // Counted once the member's signature holds: any member can seal a record of another, and one that fails would
    // otherwise take that member's places and keep its own records out.
    const now = this.hooks.clock?.() ?? Date.now();
    let taken = this.namesTaken.get(frame.k);
    if (!taken) this.namesTaken.set(frame.k, taken = new RateWindow(COMMUNITY_LIMITS.namesPerMember, COMMUNITY_LIMITS.syncWindowMs, () => this.hooks.clock?.() ?? Date.now()));
    if (!taken.take()) return false;
    // Kept for the members in the roster: those out of it go.
    const names = (this.state.names ??= {});
    for (const key of Object.keys(names)) if (!rosterHas(this.roster, key)) delete names[key];
    names[frame.k] = { v: frame.nv, nm: body.nm, sig: body.sig };
    // A version further ahead of my clock than `lastingAheadMs` gives way to a message or a record within it, as a message's time.
    const bound = now + COMMUNITY_LIMITS.lastingAheadMs, at = this.state.nickAt?.[frame.k] ?? 0;
    if (frame.nv > at || (at > bound && frame.nv <= bound)) {
      (this.state.nickAt ??= {})[frame.k] = frame.nv;
      if (this.state.nicks[frame.k] !== body.nm) { this.state.nicks[frame.k] = body.nm; this.hooks.changed(); }
    }
    this.persistSoon();
    return true;
  }

  // -- frames from others --------------------------------------------------------------------------

  /**
   * A frame from the edge of member `from` (the author, or a hub relaying it). Returns whether it
   * was new and valid, so a hub knows to relay it on.
   */
  handle(from: string, raw: unknown): Promise<boolean> {
    return this.serialize(async () => {
      if (!raw || typeof raw !== "object") return false;
      const frame = raw as Record<string, unknown>;
      if (frame.g !== this.id || frame.v !== 2) return false;
      // A frame of an answer to my sync keeps it open: the answer goes a slice at a time.
      const now = this.hooks.clock?.() ?? Date.now();
      if ((this.answering.get(from) ?? 0) > now) {
        this.answering.set(from, now + ANSWER_WINDOW_MS);
        const answer = this.answerOf.get(from);
        if (answer) answer.heard = true;
      }
      // A member who lost its admission still hears commits: the next one may take it in. One that left, while it
      // follows its chain (`followAfterLeave`): the next one may hand it the role.
      if (this.state.status !== "active" && !((this.state.status === "lost" || this.following) && (frame.t === "group-commit" || frame.t === "group-secret" || frame.t === "group-secrets"))) return false;
      switch (frame.t) {
        case "group-msg": return this.receiveMessage(from, raw);
        case "group-commit": return this.receiveCommit(from, frame.commit);
        case "group-secret": {
          if (frame.to !== this.myKey || typeof frame.h !== "string") return false;
          const took = this.takeSecret(frame.h, frame.s);
          if (took) await this.tookSecrets();
          return took;
        }
        case "group-secrets": {
          if (!Array.isArray(frame.secrets) || frame.secrets.length > COMMUNITY_LIMITS.secrets) return false;
          let took = false;
          for (const entry of frame.secrets as { h?: unknown; s?: unknown }[]) if (entry && typeof entry.h === "string") took = this.takeSecret(entry.h, entry.s) || took;
          if (took) await this.tookSecrets();
          return false;
        }
        case "group-sync": await this.receiveSync(from, frame as unknown as CommunitySyncFrame); return false;
        case "group-meta": return this.receiveMeta(from, raw);
        case "group-leave": {
          // Saved now, not within a second: a leaver whose app quit says it no more, so a request lost to a kill
          // left that member in every roster for good.
          const took = this.receiveLeave(frame);
          if (took) await this.persist();
          return took;
        }
        case "group-left": return this.receiveLeft(frame);
        case "group-name": return this.receiveName(from, frame);
        case "group-entry": {
          if (frame.to !== this.myKey || !isSealed(frame.s) || frame.x !== this.currentEntryKey()) return false;
          // Every sync answer carries it: the seed of that key, held already, is not opened again (a key has one seed).
          if (this.state.entry.key === frame.x && this.state.entry.seedB64) return false;
          const seed = openSecret(this.identity.seed, this.myKey, frame.s, entryAad(this.id, this.myKey));
          return !!seed && this.takeEntrySeed(toBase64Url(seed));
        }
        default: return false;
      }
    });
  }

  /** After a secret came that confirms: a branch that waited for it may be the one to follow now (see `better`). */
  private async tookSecrets(): Promise<void> {
    if (this.bestBranch().tip !== this.topHash) { await this.chooseBranch(); return; }
    // Within a second, as a commit (agents#1767): a catch-up hands one per epoch.
    this.persistSoon(); this.hooks.changed(); await this.replayWaiting();
  }

  /**
   * The member a leave frame is from, when that member signed it and is in this admission (as `receiveLeave` checks);
   * else undefined. For an app that left and follows the chain (`followAfterLeave`): it holds no requests, and a leave
   * it counts takes that member out of whom a role that reached it goes on to.
   */
  signedLeave(frame: Record<string, unknown>): string | undefined {
    const s = frame.s, ls = frame.ls;
    if (typeof s !== "string" || !MEMBER_KEY.test(s) || typeof ls !== "string" || !SIG.test(ls) || !rosterHas(this.roster, s)) return undefined;
    const ls3 = typeof frame.ls3 === "string" && SIG.test(frame.ls3) ? frame.ls3 : undefined;
    if (!verify(fromBase64Url(ls), leaveStatement(this.id, s), publicKeyFromZ32(s))) return undefined;
    return leaveStands({ g: this.id, s, ls, ls3 }, this.ancestry(this.topHash), this.state.checkpoint) ? s : undefined;
  }

  private receiveLeave(frame: Record<string, unknown>): boolean {
    const s = frame.s, ls = frame.ls;
    if (typeof s !== "string" || !MEMBER_KEY.test(s) || typeof ls !== "string" || !SIG.test(ls) || !rosterHas(this.roster, s)) return false;
    const shaped = typeof frame.ls3 === "string" && SIG.test(frame.ls3) ? frame.ls3 : undefined;
    const cp = this.state.checkpoint;
    // One request a member; the one that names the admission takes the place of one that does not (a hub from before passes on `ls` alone).
    let held = this.state.pendingLeaves.find(r => r.s === s);
    // A request kept from an earlier admission of this member (someone else committed it) is not one for this admission.
    if (held && !leaveStands({ g: this.id, ...held }, this.ancestry(this.topHash), cp)) { this.state.pendingLeaves = this.state.pendingLeaves.filter(r => r !== held); held = undefined; }
    if (held && (held.ls3 || !shaped)) return false;
    if (!verify(fromBase64Url(ls), leaveStatement(this.id, s), publicKeyFromZ32(s))) return false;
    // Kept, and handed on, only when it is the member's for this admission: one of a signature's shape alone would
    // take the place of the member's own.
    const ls3 = shaped && leave3Holds({ g: this.id, s, ls3: shaped }, this.ancestry(this.topHash), cp) ? shaped : undefined;
    if (held && !ls3) return false;
    if (!leaveStands({ g: this.id, s, ls, ls3 }, this.ancestry(this.topHash), cp)) return false;
    this.state.pendingLeaves = [...this.state.pendingLeaves.filter(r => r !== held), { s, ls, ...(ls3 ? { ls3 } : {}) }].slice(-COMMUNITY_LIMITS.pendingLeaves);
    return true;
  }

  /**
   * What a hub hands on of a frame it took (`handle` said it was new): its own fields as it came, without the live mark
   * of whoever handed it to me, and with mine when it came live here (WISP 903 § Relaying, revision 2026-11-03). Hand it
   * on at once: the mark says it is passed on as it came.
   */
  passOn(frame: object): object {
    if (isMessageFrame(frame)) {
      const fields = messageFields(frame);
      return this.cameLive.has(frame) ? { ...fields, lv: this.myKey } : fields;
    }
    // Any other frame, as `handle` checked and kept it: its own fields alone. Whatever else came beside them is outside
    // every signature (and a commit's hash), so the first copy to reach a hub would be the one every hub floods.
    const f = frame as Record<string, unknown>;
    switch (f.t) {
      case "group-commit": {
        const commit = parseCommit(f.commit);
        return commit ? { t: "group-commit", v: 2, g: this.id, commit } : frame;
      }
      case "group-meta": return metaFields(f) ?? frame;
      case "group-leave": {
        const { s, ls } = f;
        if (typeof s !== "string" || !MEMBER_KEY.test(s) || typeof ls !== "string" || !SIG.test(ls)) return frame;
        const ls3 = typeof f.ls3 === "string" && leave3Holds({ g: this.id, s, ls3: f.ls3 }, this.ancestry(this.topHash), this.state.checkpoint) ? f.ls3 : undefined;
        return { t: "group-leave", v: 2, g: this.id, s, ls, ...(ls3 ? { ls3 } : {}) };
      }
      case "group-left": {
        const { h, hi, sig } = f;
        if (typeof h !== "string" || typeof sig !== "string" || !isObject(hi)) return frame;
        return { t: "group-left", v: 2, g: this.id, h, hi: Object.fromEntries(Object.entries(hi)), sig };
      }
      case "group-secret": case "group-entry": return routedCommunityFrame(f) ?? frame;
      case "group-name": return readNameFrame(f) ?? frame;
      default: return frame;
    }
  }

  /** `waited`: it waited for a commit or a secret (`replayWaiting`), so it is not live. */
  private async receiveMessage(from: string, input: unknown, waited = false): Promise<boolean> {
    if (!isMessageFrame(input)) return false;
    // The live mark is the hop's, never the frame's: it is not kept, stored or handed on as it came.
    const mark = (input as { lv?: unknown }).lv;
    const raw = messageFields(input);
    if (raw.s === this.myKey) { this.ownFrame(raw); return false; }
    const now = this.hooks.clock?.() ?? Date.now();
    // Straight from its author, outside its answer to my sync; or handed on at once by the member at the other end,
    // whose mark names itself, and not so old that the mark would make a catch-up ring.
    const live = !waited && (raw.s === from ? (this.answering.get(from) ?? 0) <= now
      : mark === from && rosterHas(this.roster, from) && now - raw.ts <= COMMUNITY_LIMITS.liveMarkMs);
    if (live) this.cameLive.add(input);
    // One I took already (from a second hub, or in a catch-up answer) is dropped before its signature is checked: it
    // would be dropped below whether the signature holds or not.
    if (this.isDuplicate(raw)) { this.handedInAnswer(from, raw, now, live); return false; }
    // Signed by its author before anything else, so a frame no member wrote takes no member's place among those waiting
    // (`park`). By the host's async check where it gives one (a page's WebCrypto): inside `serialize`, nothing else of
    // this session runs meanwhile.
    if (!(await verifyAsync(fromBase64Url(raw.sig), messageSigned(raw), publicKeyFromZ32(raw.s)))) return false;
    // Someone removed is heard no more, even for an epoch it was in (whose secret it still holds); one who left, for
    // what it wrote before its leave only (and for the epochs it was in: the roster check below).
    if (!this.heardAfterOut(raw)) return false;
    const found = this.commitByShort(raw.e, raw.h);
    if (!found) { this.park(from, raw); return false; }
    const roster = this.rosterOf(found.hash)!;
    // Not from a member of that epoch: nothing to read, nothing to relay.
    if (!rosterHas(roster, raw.s)) return false;
    // At its author's pace, once it is known to be theirs: past it, neither kept nor passed on (it comes again in a catch-up).
    let pace = this.messagePace.get(raw.s);
    if (!pace) this.messagePace.set(raw.s, pace = new MessagePace());
    const had = (n: number) => this.isDuplicate({ ...raw, n });
    if (!pace.take(seenKey(raw.e, raw.h), raw.n, raw.c.length, this.hooks.clock?.() ?? Date.now(), had)) {
      // A call's presence or signal (fleeting) never comes again in a catch-up: refused, it holds none of its author's
      // frames after it, or the call would lose its author here (and behind me, as a hub) for `pendingMs`.
      if (this.isFleeting(raw, found.hash, roster)) pace.letGo(seenKey(raw.e, raw.h), raw.n, had);
      return false;
    }
    this.handedInAnswer(from, raw, now, live);
    // From before I was let in: nothing for me to read, but its author may have reached nobody else yet (it wrote
    // before it heard of me, with no edge up, and I am its hub). Kept and passed on like any frame, never opened, so
    // the members it was written for get it; the store hands it to those only.
    if (!rosterHas(roster, this.myKey)) {
      this.markSeen(raw);
      this.keep(raw);
      this.persistSoon();
      return true;
    }
    const secret = this.state.secrets[found.hash];
    if (!secret) { this.park(from, raw); return true; }
    const payload = decryptText(epochKeys(fromBase64Url(secret), this.id, raw.e).message, messageAad(raw), raw.nn, raw.c);
    if (payload === null) return false;
    let parsed: { text?: unknown; nick?: unknown; x?: unknown; p?: unknown; m?: unknown; r?: unknown; fw?: unknown; sc?: unknown; fl?: unknown; o?: unknown };
    try { parsed = JSON.parse(payload) as typeof parsed; } catch { return false; }
    if (!isObject(parsed)) return false;
    // Said again under a newer commit (its author was behind): the message it first was, by that one's identity. Taken
    // already (I could read the first one): kept and passed on for those who could not, not shown twice.
    const original = parsed.o === undefined ? null : readOriginal(parsed.o, raw);
    if (parsed.o !== undefined && !original) return false;
    const first = original ? { s: raw.s, ...original } : raw;
    // (A first one I only carried, let in after it was sealed, was never shown here: this one is.)
    const firstAt = original && this.commitByShort(original.e, original.h);
    const readFirst = !!firstAt && rosterHas(this.rosterOf(firstAt.hash) ?? [], this.myKey);
    const id = communityMessageId(raw.s, first.e, first.h, first.n);
    // Deleted for everyone (`hooks.removed`): it stays gone here, and is neither kept nor passed on.
    if (this.hooks.removed?.(id)) { this.markSeen(raw); this.persistSoon(); return false; }
    // Or the group's state said again once more (`renewLasting`), its first past the window: the one kept here names it.
    if (original && ((readFirst && this.isDuplicate(first)) || this.keepsLasting(raw, id))) {
      // Kept in the first's place, so it outlives the first's commit.
      if (isObject(parsed.x)) this.keepLasting({ id, sender: raw.s, epoch: raw.e, timestamp: raw.ts, frame: parsed.x }, raw);
      this.markSeen(raw); this.keep(raw); this.persistSoon(); return true;
    }
    const text = typeof parsed.text === "string" ? parsed.text.slice(0, COMMUNITY_LIMITS.textBytes) : undefined;
    // Exactly one of: text, an application frame for the group, a payload for one member.
    if ([text !== undefined, isObject(parsed.x), isObject(parsed.p)].filter(Boolean).length !== 1) return false;
    const nick = typeof parsed.nick === "string" ? sanitizeNick(parsed.nick) : undefined;
    // Only from a frame newer than the one the name I hold came from: a catch-up's older message, or one said again
    // under a newer commit, never brings back a name the member changed since. A time further ahead of my clock than
    // `COMMUNITY_LIMITS.lastingAheadMs` (as for `keepLasting`) still orders that member's frames, but gives way to a frame
    // within it: the member's clock was set right.
    const nickBound = (this.hooks.clock?.() ?? Date.now()) + COMMUNITY_LIMITS.lastingAheadMs;
    const nickAt = this.state.nickAt?.[raw.s] ?? 0;
    let renamed = false;
    if (nick && (raw.ts > nickAt || (nickAt > nickBound && raw.ts <= nickBound))) {
      (this.state.nickAt ??= {})[raw.s] = raw.ts;
      if (this.state.nicks[raw.s] !== nick) { this.state.nicks[raw.s] = nick; renamed = true; this.hooks.changed(); }
    }
    let onRow: boolean | void = false, fleeting = false;
    if (text !== undefined) {
      const mentions = validMentions(parsed.m, text, false);
      // A reply that does not hold is left out, never the text.
      const reply = parsed.r === undefined ? undefined : readReply(parsed.r, groupReplyAuthor);
      const forwarded = readForwarded(parsed.fw);
      // A card that does not hold is left out: the text, its fallback, shows.
      const card = parsed.sc === undefined ? undefined : readStatusCard(parsed.sc);
      // A file that does not hold is left out too (WISP 503): the text, its caption or fallback line, shows.
      const file = parsed.fl === undefined ? undefined : readGroupFileMeta(parsed.fl) ?? undefined;
      onRow = await this.hooks.message({ id, sender: raw.s, epoch: raw.e, seq: raw.n, timestamp: raw.ts, text, ...(mentions.length ? { mentions } : {}), ...(reply ? { reply } : {}), ...(forwarded ? { forwarded } : {}), ...(card ? { card } : {}), ...(file ? { file } : {}), frame: raw, ...(live ? { live: true as const } : {}) });
      await this.handEarly(id);
    }
    else if (isObject(parsed.x)) {
      const app = { id, sender: raw.s, epoch: raw.e, timestamp: raw.ts, frame: parsed.x };
      fleeting = this.hooks.fleeting?.(parsed.x) === true;
      if (!fleeting) { this.keepLasting(app, raw); this.noteEarly(parsed.x, raw); }
      await this.hooks.app?.(app);
    }
    else {
      // Someone else's is carried and kept for them, never opened; mine opens only if its sender sealed it to me here.
      const box = parsed.p as Record<string, unknown>;
      if (!isPairBox(box)) return false;
      if (box.to === this.myKey) {
        const plain = openPair(this.identity.seed, this.myKey, raw.s, box, pairAad(raw, this.myKey));
        let opened: unknown = null;
        try { opened = plain && plain.length <= COMMUNITY_LIMITS.appBytes ? JSON.parse(utf8Decode(plain)) : null; } catch { /* not JSON: dropped */ }
        if (isObject(opened)) await this.hooks.pair?.({ id, sender: raw.s, epoch: raw.e, timestamp: raw.ts, payload: opened });
      }
    }
    this.markSeen(raw);
    // The first one, should it come too (from a member who carried it): a duplicate. Only under a commit I know: a
    // place naming none would be a new entry in `seen` per frame, never pruned before the window passes it.
    if (original && firstAt) this.markSeen({ ...raw, ...original });
    // A hint (`hooks.fleeting`) is passed on, never kept.
    if (!fleeting) this.keep(raw);
    if (onRow === true) this.onRows.set(storeKey(raw), id);
    // The message itself is stored already; what changed here (seen, store) is saved in a batch. A hint changes only
    // `seen`, which goes with the next save: a call's heartbeats wrote the whole record (the chain, up to ~0.9 MB) about
    // once a second on every member for the whole call. Lost to a kill, its number is a gap no one fills, as for a
    // member away during the call.
    if (!fleeting || renamed) this.persistSoon();
    return true;
  }

  /**
   * An application frame about a message not here yet (`CommunitySessionHooks.about`): noted with it in the state, to
   * hand to the app again when it comes (`handEarly`). The app holds it a while, in memory only (an edit a minute, a
   * reaction five), and its frame counts as taken here: past that wait or a restart, no catch-up hands it again, and
   * the message showed its first text, or no reaction, for good. Notes whose frames the store rolled past go.
   */
  private noteEarly(x: Record<string, unknown>, raw: CommunityMessageFrame): void {
    const of = this.hooks.about?.(x);
    const ref = typeof of === "string" ? communityMessageRef(of) : null;
    if (!of || !ref || this.isDuplicate(ref)) return;
    const kept = new Set(this.state.store.map(storeKey));
    const early: Record<string, string[]> = {};
    for (const [id, keys] of Object.entries(this.state.early ?? {})) {
      const left = keys.filter(k => kept.has(k));
      if (left.length) early[id] = left;
    }
    early[of] = [...early[of] ?? [], storeKey(raw)];
    this.state.early = early;
  }

  /**
   * Message `id` came: the application frames about it that came before it (`noteEarly`), handed to the app again, in
   * the order they came. The app takes one it shows already as a copy (an edit's, a reaction's number).
   */
  private async handEarly(id: string): Promise<void> {
    const keys = this.state.early?.[id];
    if (!keys) return;
    const rest = { ...this.state.early };
    delete rest[id];
    if (Object.keys(rest).length) this.state.early = rest; else delete this.state.early;
    const wanted = new Set(keys);
    for (const f of this.state.store.filter(f => wanted.has(storeKey(f)))) {
      const found = this.commitByShort(f.e, f.h), secret = found && this.state.secrets[found.hash];
      if (!secret) continue;
      const payload = decryptText(epochKeys(fromBase64Url(secret), this.id, f.e).message, messageAad(f), f.nn, f.c);
      let parsed: unknown = null;
      try { parsed = payload === null ? null : JSON.parse(payload); } catch { /* not JSON: skipped */ }
      if (!isObject(parsed) || !isObject(parsed.x)) continue;
      const original = parsed.o === undefined ? null : readOriginal(parsed.o, f);
      await this.hooks.app?.({ id: original ? communityMessageId(f.s, original.e, original.h, original.n) : storeKey(f), sender: f.s, epoch: f.e, timestamp: f.ts, frame: parsed.x });
    }
  }

  /**
   * A frame signed with my own key that I did not send here: another copy of this profile sent it (a restored backup, a
   * device that took over while this one was away, WISP 06). It is not shown, as before; but my counter goes above it
   * under this head, so what I send next is not dropped by the others as already seen.
   */
  private ownFrame(raw: CommunityMessageFrame): void {
    const top = this.topHash;
    if (raw.h !== shortHash(top)) return;
    const current = this.state.seqH === top ? this.state.seq : 0;
    // A number past every floor a copy may have (`OWN_FRAME_LIMIT`) is not taken: the counter must fit in 32 bits.
    if (raw.n < current || raw.n >= OWN_FRAME_LIMIT) return;
    try { if (!verify(fromBase64Url(raw.sig), messageSigned(raw), publicKeyFromZ32(raw.s))) return; } catch { return; }
    this.state.seq = raw.n + 1; this.state.seqH = top;
    this.persistSoon();
  }
  private isDuplicate(f: { s: string; e: number; h: string; n: number }): boolean { return seenIn(this.state.seen, f); }
  /** Whether a frame under commit `hash` is a fleeting application frame (`hooks.fleeting`), as far as I can read it. */
  private isFleeting(raw: CommunityMessageFrame, hash: string, roster: Roster): boolean {
    const secret = this.state.secrets[hash];
    if (!this.hooks.fleeting || !secret || !rosterHas(roster, this.myKey)) return false;
    const payload = decryptText(epochKeys(fromBase64Url(secret), this.id, raw.e).message, messageAad(raw), raw.nn, raw.c);
    try {
      const parsed = payload === null ? null : JSON.parse(payload) as { x?: unknown; o?: unknown } | null;
      return isObject(parsed) && parsed.o === undefined && isObject(parsed.x) && this.hooks.fleeting(parsed.x) === true;
    } catch { return false; }
  }
  /**
   * What a sync says I have of a sender under a commit: below the lowest number missing, not the highest seen. A live
   * frame raises the highest above that sender's frames still coming in a catch-up answer, and when the rest of the
   * answer never came (my app closed or my edge dropped, or the hub's app closed), every later sync said I had them:
   * they were lost for good (2026-10-18). A gap asked for by `GAP_ASKS` syncs at least `GAP_ASK_MS` apart that none
   * filled (the stores rolled past it, a leaver's frames) is given up: each answer hands what is stored above it again.
   * `held`: what the member asked holds of that sender (`lowOf`): below a sure lowest, nothing is asked of it.
   */
  private haveOf(entry: CommunityState["seen"][string][string], now: number, held?: { low: number; sure: boolean }): number {
    const mark = this.gapMark(entry, now);
    if (!held?.sure || held.low - 1 <= mark) return mark;
    const got = new Set(entry.window);
    for (let n = Math.max(held.low, entry.high - COMMUNITY_LIMITS.replay + 1); n < entry.high; n++) if (!got.has(n)) return n - 1;
    return entry.high;
  }
  /** `haveOf` for any member: below the lowest number missing, counting the syncs that asked for it (`GAP_ASKS`). */
  private gapMark(entry: CommunityState["seen"][string][string], now: number): number {
    const got = new Set(entry.window);
    let gap = -1;
    for (let n = Math.max(0, entry.high - COMMUNITY_LIMITS.replay + 1, (entry.floor ?? -1) + 1); n < entry.high; n++) if (!got.has(n)) { gap = n; break; }
    if (gap < 0) { if (entry.gap) { delete entry.gap; this.persistSoon(); } return entry.high; }
    const [asked, times, at] = entry.gap ?? [-1, 0, 0];
    if (asked === gap && now - at < GAP_ASK_MS) return gap - 1;
    this.persistSoon();
    if (asked === gap && times >= GAP_ASKS) { delete entry.gap; entry.floor = entry.high; return entry.high; }
    entry.gap = [gap, asked === gap ? times + 1 : 1, now];
    return gap - 1;
  }
  /**
   * A frame (known to be its author's) from a member whose answer to my sync is open: the highest it handed, and the
   * lowest unless it came `live` (newer than the answer's, it says nothing of what that member's store holds), for
   * `settleGaps`.
   */
  private handedInAnswer(from: string, f: { s: string; e: number; h: string; n: number }, now: number, live: boolean): void {
    const answer = (this.answering.get(from) ?? 0) > now ? this.answerOf.get(from) : undefined;
    if (!answer) return;
    const byKey = (answer.top[f.s] ??= {}), key = seenKey(f.e, f.h);
    byKey[key] = Math.max(f.n, byKey[key] ?? -1);
    if (live) return;
    const low = (answer.low[f.s] ??= {});
    low[key] = Math.min(f.n, low[key] ?? f.n);
  }
  private markSeen(f: CommunityMessageFrame): void {
    const bySender = (this.state.seen[f.s] ??= {});
    const entry = (bySender[seenKey(f.e, f.h)] ??= { high: -1, window: [] });
    if (f.n > entry.high) { if (entry.high >= 0) entry.window.push(entry.high); entry.high = f.n; }
    else entry.window.push(f.n);
    entry.window = entry.window.filter(n => n > entry.high - COMMUNITY_LIMITS.replay);
    for (const key of Object.keys(bySender)) if (Number(key.split(":")[0]) < this.epoch - COMMUNITY_LIMITS.window) delete bySender[key];
    if (!Object.keys(bySender).length) delete this.state.seen[f.s];
  }

  private park(from: string, frame: CommunityMessageFrame): void {
    if (frame.e > this.epoch + COMMUNITY_LIMITS.window) return;
    if (this.waiting.some(w => w.frame.s === frame.s && w.frame.e === frame.e && w.frame.h === frame.h && w.frame.n === frame.n)) return;
    // Its signature says only that its key wrote it, and anyone can make a key: one no commit I know names waits among
    // `waitingStrangers` only (`COMMUNITY_LIMITS`), and goes before any member's.
    const stranger = !rosterHas(this.roster, frame.s) && !this.isRecentMember(frame.s);
    this.waiting.push({ from, frame, stranger });
    this.waitingBytes += frame.c.length;
    for (;;) {
      const strangers = this.waiting.filter(w => w.stranger).length;
      if (strangers <= COMMUNITY_LIMITS.waitingStrangers && this.waiting.length <= COMMUNITY_LIMITS.waiting && this.waitingBytes <= COMMUNITY_LIMITS.waitingBytes) break;
      this.waitingBytes -= this.waiting.splice(strangers ? this.waiting.findIndex(w => w.stranger) : 0, 1)[0].frame.c.length;
    }
    this.ask(from);
  }

  /** Something is missing here: the current epoch's secret, or the epoch of a member's frames waiting. */
  get needsCatchUp(): boolean {
    if (!this.isMember) return false;
    this.dropStale(this.pendingCommits, this.hooks.clock?.() ?? Date.now());
    return !this.state.secrets[this.topHash] || this.waiting.some(w => !w.stranger) || this.pendingCommits.size > 0;
  }
  /** Asks a member I have an edge to for what I lack (the engine calls it now and then while `needsCatchUp`). */
  catchUp(to: string): void { this.ask(to); }

  private ask(from: string): void {
    const sync = this.question(from);
    if (sync) this.hooks.direct(from, sync);
  }
  /** My sync for a member, unless I asked it a moment ago. */
  private question(from: string): CommunitySyncFrame | null {
    const now = this.hooks.clock?.() ?? Date.now();
    if (now - (this.asked.get(from) ?? 0) < 5_000) return null;
    return this.syncFrame(from);
  }

  private async replayWaiting(): Promise<void> {
    await this.metaFollowsChain();
    const ready = this.waiting.filter(w => { const found = this.commitByShort(w.frame.e, w.frame.h); return !!found && !!this.state.secrets[found.hash]; });
    if (!ready.length) return;
    this.waiting = this.waiting.filter(w => !ready.includes(w));
    this.waitingBytes = this.waiting.reduce((sum, w) => sum + w.frame.c.length, 0);
    for (const { from, frame } of ready) await this.receiveMessage(from, frame, true);
  }

  private async receiveSync(from: string, frame: CommunitySyncFrame): Promise<void> {
    // Nothing is sealed to a key that is not canonical (see `commit`).
    if (!isZ32Key(from) || !Number.isSafeInteger(frame.e) || typeof frame.h !== "string") return;
    const recent = this.isRecentMember(from), lost = recent ? undefined : this.lostAt(from);
    if (!recent && !lost) return;
    let answered = this.syncsAnswered.get(from);
    if (!answered) this.syncsAnswered.set(from, answered = new RateWindow(COMMUNITY_LIMITS.syncAnswers, COMMUNITY_LIMITS.syncWindowMs, () => this.hooks.clock?.() ?? Date.now()));
    if (!answered.take()) return;
    if (recent) await this.vouch(from, frame.mt);
    // Let in only on a branch that lost: the commits from where it parts up to the one that makes it lose, and nothing
    // else (no secret, no frame, no later link), as `farewell` tells one taken out. Its app then knows to ask again.
    // A new link's commit is never among them: its `x` is the link. When it is what makes the branch lose, the answer
    // stops before it, and the key is not told it lost.
    if (lost) {
      const at = this.mainIndex.get(frame.h);
      let commits = this.state.chain.slice(at !== undefined ? at + 1 : lost.fork + 1, lost.end + 1);
      const link = commits.findIndex(c => c.k === "link" && !!c.x);
      if (link >= 0) commits = commits.slice(0, link);
      if (commits.length) this.answers.handOut(from, commits.map(commit => ({ t: "group-commit" as const, v: 2 as const, g: this.id, commit })));
      return;
    }
    // The answer, in this order, goes out a slice at a time (`CatchUpAnswers`): a member back after the store filled
    // was handed 258 frames at once, and an app before 2026-10-07 ends a session holding 64 waiting.
    const answer: CommunityFrame[] = [];
    const ask = () => { const sync = this.question(from); if (sync) answer.push(sync); };
    const theirs = this.known.get(frame.h);
    let start: number;
    if (theirs && this.mainIndex.has(frame.h)) start = this.mainIndex.get(frame.h)! + 1;
    else if (theirs) {
      // On a branch I did not follow: mine from where they part.
      const path = this.pathToMain(frame.h);
      start = path ? this.mainIndex.get(this.known.get(path[0])!.p)! + 1 : this.state.chain.length;
    } else {
      // Unknown to me: they may be ahead, or on a branch I never saw. From where our branches part (their
      // locator says), or my recent commits; my sync makes them send theirs.
      const common = (Array.isArray(frame.loc) ? frame.loc : []).find(x => typeof x === "string" && this.mainIndex.has(x));
      start = common !== undefined ? this.mainIndex.get(common)! + 1 : Math.max(0, this.state.chain.length - COMMUNITY_LIMITS.side);
      ask();
    }
    // Nothing of the epoch that took them out or later, on any branch (`readsAt`).
    const out = this.outEpoch(from);
    // Each secret sealed to them is an agreement, as a commit's (`commit`): a slice at a time, or a member back 63
    // admissions on held the page 130 ms in one go.
    const pause = pacer(SEAL_SLICE_MS);
    for (let i = start; i < this.state.chain.length; i++) {
      const commit = this.state.chain[i], h = this.hashOf(commit);
      answer.push({ t: "group-commit", v: 2, g: this.id, commit });
      const secret = this.state.secrets[h];
      if (secret && this.readsAt(h, from, out) && FRESH.has(commit.k)) {
        answer.push({ t: "group-secret", v: 2, g: this.id, to: from, h, s: sealSecret(from, fromBase64Url(secret), secretAad(this.id, h, from)) });
        await pause();
      }
    }
    // Secrets of the window they were in and lack (derived ones included: they may lack the parent).
    const held = new Set(Array.isArray(frame.secrets) ? frame.secrets.filter(x => typeof x === "string") : []);
    const secrets: { h: string; s: SealedSecret }[] = [];
    for (const h of this.state.chain.slice(-COMMUNITY_LIMITS.window - 1).map(c => this.hashOf(c))) {
      if (!this.state.secrets[h] || held.has(shortHash(h)) || !this.readsAt(h, from, out)) continue;
      secrets.push({ h, s: sealSecret(from, fromBase64Url(this.state.secrets[h]), secretAad(this.id, h, from)) });
      await pause();
    }
    if (secrets.length) answer.push({ t: "group-secrets", v: 2, g: this.id, secrets: secrets.slice(-COMMUNITY_LIMITS.secrets) });
    // What was said while they were away, by anyone, for epochs they were in.
    const have = frame.have && typeof frame.have === "object" ? frame.have as Record<string, Record<string, unknown>> : {};
    // A frame sealed on a branch I do not follow (two members committed one leave apart, each with a fresh secret,
    // and that branch lost) goes with that branch's commits and secret: the commits above are my branch's only, and a
    // member who was never on the other one could not place the frame, and kept it waiting for good (2026-10-02).
    const handed = new Set<string>();
    // Mine that no edge took when I said them go to a member let in since too: it cannot read them, and carries them
    // to the members they were written for (a hub passes them on). Anyone else's it could not read stays here.
    const unheard = new Set(this.state.unheard ?? []);
    const marked = new Set<string>();
    // The group's picture or name, when theirs is older (after the commits and secrets above, which it may need), each
    // statement they missed before the first message written after it: they place its line where it comes, as they do
    // each message.
    const metas = this.metaFor(from, frame.mt);
    // The group's state said once (the admin's pin) and since rolled out of the store: before the store's frames, as
    // older than all of them, under the same checks (agents#1095).
    // By author too (`storeKey`): another member's frame of the same number is not this one.
    const inStore = new Set(this.state.store.map(storeKey));
    const lasting = Object.values(this.state.lasting ?? {}).filter(f => !inStore.has(storeKey(f))).sort((a, b) => a.ts - b.ts);
    for (const stored of [...lasting, ...this.state.store]) {
      if (stored.s === from) continue;
      // What they have first: the checks below hash commits for every stored frame, and a member up to date has them
      // all; a hub answered each 30 s sync in ~4 ms (2026-10-08).
      const high = have[stored.s]?.[seenKey(stored.e, stored.h)];
      if (Number.isSafeInteger(high) && (high as number) >= stored.n) continue;
      // Deleted for everyone and still here (a removal taken by an app that kept the frame, before `forget`): their removal goes, not it.
      if (this.hooks.removed?.(communityMessageId(stored.s, stored.e, stored.h, stored.n))) continue;
      if (!this.heardAfterOut(stored)) continue;
      const found = this.commitByShort(stored.e, stored.h);
      if (!found) continue;
      const reads = this.readsAt(found.hash, from, out), mine = stored.s === this.myKey && unheard.has(frameKey(stored));
      if (!reads && !(mine && rosterHas(this.roster, from))) continue;
      if (!this.mainIndex.has(found.hash)) this.handSide(from, found.hash, handed, answer, out);
      // A leaver's frame goes after its leave's mark, without which it is not taken.
      if (!rosterHas(this.roster, stored.s) && !marked.has(stored.s)) { marked.add(stored.s); const left = this.leftFrame(stored.s); if (left) answer.push(left); }
      while (metas.length && metas[0].ts < stored.ts) answer.push(metas.shift()!.frame);
      answer.push(stored);
      // Handed to a member it was written for: heard.
      if (mine && reads) unheard.delete(frameKey(stored));
    }
    if (unheard.size !== (this.state.unheard?.length ?? 0)) { this.state.unheard = [...unheard]; this.persistSoon(); }
    // The link's seed, so they can answer it too.
    if (rosterHas(this.roster, from)) { const entry = this.entryFrame(from); if (entry) answer.push(entry); }
    // Pending leaves travel too, so whoever commits next can: those of members still in (a receiver drops the others).
    for (const request of this.state.pendingLeaves) if (rosterHas(this.roster, request.s)) answer.push({ t: "group-leave", v: 2, g: this.id, ...request });
    // Or here, those after every message.
    answer.push(...metas.map(m => m.frame));
    // And where I am, so they can hand me what I lack (asked once in a while, not in a loop), when their sync says
    // they hold something I lack; when they are behind (handed frames here), as they may hold more above a gap their
    // sync stops below; and every `ASK_BACK_MS` anyway, as no sync names the pending leaves they hold. A hub answered
    // each member's 30 s sync with its own, ~5 KB at 48 members, and the member's answer to it was the seed again.
    const now = this.hooks.clock?.() ?? Date.now();
    if (!this.holdsNothingNew(frame) || answer.some(f => f.t === "group-msg") || now - (this.askedBack.get(from) ?? -Infinity) >= ASK_BACK_MS) {
      // Bounded: an entry older than `ASK_BACK_MS` says what no entry does.
      if (this.askedBack.size >= this.roster.length) for (const [key, at] of this.askedBack) if (now - at >= ASK_BACK_MS) this.askedBack.delete(key);
      this.askedBack.set(from, now);
      ask();
    }
    // The name records I hold, when theirs differ, after everything else: a member back, or just let in, learns every
    // name I hold, those of the members it has no edge with too.
    if (rosterHas(this.roster, from)) answer.push(...this.namesFor(from, frame.nt));
    this.answers.handOut(from, answer);
  }

  /**
   * Whether a member's sync says it holds nothing I lack: my tip, my group's picture and name, no secret I lack, no
   * frame past what I have of each sender; and nothing missing here (a gap in a sender's frames, a secret, an entry seed).
   */
  private holdsNothingNew(frame: CommunitySyncFrame): boolean {
    if (frame.h !== this.topHash || frame.mt !== groupMetaTag(this.state.meta) || this.needsCatchUp) return false;
    if (this.state.entry.key && !this.state.entry.seedB64) return false;
    // What I can never hold is not lacked: a commit I know and do not read (from before I was let in).
    const out = this.outEpoch(this.myKey);
    const unread = (hash: string) => !this.readsAt(hash, this.myKey, out);
    const mine = new Set(Object.keys(this.state.secrets).map(shortHash));
    const window = new Map(this.state.chain.slice(-COMMUNITY_LIMITS.window - 1).map(c => { const h = this.hashOf(c); return [shortHash(h), h]; }));
    if (Array.isArray(frame.secrets) && frame.secrets.some(x => typeof x !== "string" || (!mine.has(x) && !(window.has(x) && unread(window.get(x)!))))) return false;
    const lasting = new Map(Object.values(this.state.lasting ?? {}).map(f => [`${f.s} ${seenKey(f.e, f.h)}`, f.n]));
    const have = frame.have && typeof frame.have === "object" ? frame.have as Record<string, Record<string, unknown>> : {};
    const unreadKeys = new Map<string, boolean>();
    const unreadKey = (key: string): boolean => {
      let is = unreadKeys.get(key);
      if (is === undefined) {
        const [e, h16] = key.split(":"), found = h16 ? this.commitByShort(Number(e), h16) : undefined;
        unreadKeys.set(key, is = !!found && unread(found.hash));
      }
      return is;
    };
    for (const [sender, byKey] of Object.entries(have)) {
      if (!byKey || typeof byKey !== "object") return false;
      for (const [key, high] of Object.entries(byKey)) {
        const held = Math.max(this.state.seen[sender]?.[key]?.high ?? -1, lasting.get(`${sender} ${key}`) ?? -1);
        if (typeof high !== "number" || (high > held && !unreadKey(key))) return false;
      }
    }
    // A gap in what I have of a sender under a commit my store still holds frames of (`haveOf` would ask for it).
    const recent = new Set(this.state.store.map(f => seenKey(f.e, f.h)));
    for (const byKey of Object.values(this.state.seen)) for (const [key, entry] of Object.entries(byKey)) {
      if (!recent.has(key)) continue;
      const got = new Set(entry.window);
      for (let n = Math.max(0, entry.high - COMMUNITY_LIMITS.replay + 1, (entry.floor ?? -1) + 1); n < entry.high; n++) if (!got.has(n)) return false;
    }
    return true;
  }

  /** The commits of a branch I do not follow, from where it leaves mine, and the secrets I hold of those `to` was in, onto `answer`. */
  private handSide(to: string, tip: string, handed: Set<string>, answer: CommunityFrame[], out = this.outEpoch(to)): void {
    for (const h of this.pathToMain(tip) ?? []) {
      if (handed.has(h)) continue;
      handed.add(h);
      answer.push({ t: "group-commit", v: 2, g: this.id, commit: this.known.get(h)! });
      const secret = this.state.secrets[h];
      if (secret && this.readsAt(h, to, out)) answer.push({ t: "group-secret", v: 2, g: this.id, to, h, s: sealSecret(to, fromBase64Url(secret), secretAad(this.id, h, to)) });
    }
  }

  /** The current entry seed sealed to a member, when I hold it: sealed once per seed, not on every sync answer. */
  private entryFrame(to: string): CommunityEntryFrame | null {
    const { key, seedB64 } = this.state.entry;
    if (!key || !seedB64 || !isZ32Key(to)) return null;
    const sealed = this.sealedEntries.get(to);
    if (sealed?.seedB64 === seedB64 && sealed.frame.x === key) return { ...sealed.frame };
    const frame: CommunityEntryFrame = { t: "group-entry", v: 2, g: this.id, to, x: key, s: sealSecret(to, fromBase64Url(seedB64), entryAad(this.id, to)) };
    this.sealedEntries.set(to, { seedB64, frame });
    return { ...frame };
  }

  /** A newer entry seed, from a member who holds it (see `replaceLink`): only the one the chain names. */
  takeEntrySeed(seedB64: string): boolean {
    try {
      if (!this.isMember || identityFromSeedB64(seedB64).pubKeyZ32 !== this.currentEntryKey() || this.state.entry.seedB64 === seedB64) return false;
    } catch { return false; }
    this.state.entry = { key: this.currentEntryKey(), seedB64 };
    void this.persist();
    this.hooks.changed();
    return true;
  }
  /** The entry key the main branch names now. */
  currentEntryKey(): string {
    for (let i = this.state.chain.length - 1; i >= (this.state.checkpoint ? 1 : 0); i--) if (this.state.chain[i].x !== undefined) return this.state.chain[i].x!;
    return this.state.checkpoint ? this.state.checkpoint.x : "";
  }

  setNick(key: string, nick: string | undefined): Promise<void> {
    return this.serialize(async () => {
      const clean = sanitizeNick(nick);
      // Said now on an edge: a message written before it no longer names the member.
      if (clean) (this.state.nickAt ??= {})[key] = this.hooks.clock?.() ?? Date.now();
      if ((this.state.nicks[key] ?? undefined) === clean) return;
      if (clean) this.state.nicks[key] = clean; else delete this.state.nicks[key];
      await this.persist();
      this.hooks.changed();
    });
  }

  // -- metadata (WISP 903 § Metadata) ------------------------------------------------------------

  /** Sets (or, with null, removes) the group's picture: only the admin, signed under the current commit. */
  setPicture(picture: string | null, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      this.requireMember();
      if (!this.isAdmin) throw new Error("Only the admin can change the group's picture");
      await this.publishMeta(encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), pic: picture ?? undefined }), now);
    });
  }

  /** Renames the group: only the admin, signed under the current commit, beside the picture. */
  rename(name: string, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      this.requireMember();
      if (!this.isAdmin) throw new Error("Only the admin can rename the group");
      const body = encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), name });
      if (body !== this.state.meta?.body) await this.publishMeta(body, now);
    });
  }

  /**
   * Names (or, with null, removes) the node that forwards the group's calls (WISP 602): only the admin, beside the name
   * and picture. `e2ee` turns sealed call media on or off (§ End-to-end encryption); left out, the group keeps what it
   * had, so naming the node again does not turn it off.
   */
  setCall(sfu: string | null, e2ee?: boolean, now = Date.now()): Promise<void> {
    return this.serialize(async () => {
      this.requireMember();
      if (!this.isAdmin) throw new Error("Only the admin can set the group's call node");
      const before = groupMetaBody(this.state.meta);
      const sealed = e2ee ?? before.call?.e2ee === 1;
      const body = encodeGroupMetaBody({ ...before, call: sfu === null ? undefined : sealed ? { sfu, e2ee: 1 } : { sfu } });
      if (body !== this.state.meta?.body) await this.publishMeta(body, now);
    });
  }

  /**
   * Signs a body under my current commit, keeps it and sends it to everyone (hubs relay it). Inside `serialize`. Like a
   * commit, only with admin work on and a good turn read (WISP 06 § Forced takeover): refused otherwise, or, `quiet`,
   * not made. Its revision is never under the floor (WISP 06 § Raised counters).
   * `taken`: a former admin's statement signed again (`signAgainTaken`): the line credits them, and the one held is not
   * kept to hand on when it was no change (an older statement signed again).
   */
  private async publishMeta(body: string, now: number, quiet = false, taken?: { by: string; replaces: boolean }): Promise<void> {
    const refused = !this.adminWork ? new Error(GROUP_ADMIN_OFF_ERROR)
      : this.hooks.adminTurn && !(await this.hooks.adminTurn()) ? engineError("groupTurnUnconfirmed") : undefined;
    if (refused) { if (quiet) return; throw refused; }
    const before = this.state.meta;
    const meta = signGroupMeta({ g: this.id, e: this.epoch, h: this.topHash, r: nextGroupMetaRevision(before, this.epoch, this.hooks.seqFloor?.()), ts: now }, body, this.identity.seed, this.myKey);
    this.state.meta = meta;
    if (!taken?.replaces) this.state.metaPast = keepPastGroupMeta(this.state.metaPast, before, meta);
    await this.persist();
    const frame = this.metaFrame(meta);
    if (frame) this.hooks.broadcast(frame);
    const change = groupMetaChange(before, meta, this.state.name);
    if (change) this.hooks.metaChanged?.(taken?.by ?? this.myKey, change, meta.ts);
    this.hooks.changed();
  }

  /** A statement sealed under my current epoch, when I hold its secret. */
  private metaFrame(meta: GroupMeta): GroupMetaFrame | null {
    const secret = this.state.secrets[this.topHash];
    return secret ? wrapGroupMeta(meta, this.topHash, epochKeys(fromBase64Url(secret), this.id, this.epoch).message, true) : null;
  }

  /**
   * The statements a member whose sync says it holds an older one (or none) missed, oldest first (`groupMetaToHand`);
   * none for an app that says nothing.
   */
  private metaFor(to: string, theirTag: unknown): { ts: number; frame: GroupMetaFrame }[] {
    const meta = this.state.meta, theirs = parseGroupMetaTag(theirTag);
    if (!meta || theirs === null || !this.isMember || !rosterHas(this.roster, to) || !this.state.secrets[this.topHash]) return [];
    return groupMetaToHand(this.state.metaPast, meta, theirs, m => rosterHas(this.rosterAt(m.h) ?? [], to))
      .map(m => ({ ts: m.ts, frame: this.metaFrame(m)! }));
  }

  /**
   * A metadata statement (from its author's edge or a hub's): kept when it is newer than mine, its
   * commit is on my main branch, its signer was the admin after that commit and is the admin now,
   * its signature holds, and it opens under the epoch it names into metadata Ghostly shows. Returns
   * whether it was new, so a hub relays it. One naming what I do not have yet waits for the chain. Just after the admin
   * role moved to me, the former admin's is signed again as mine (`takesOver`).
   */
  private async receiveMeta(from: string, input: unknown): Promise<boolean> {
    // What waits, and is handed on once its commit comes, is the frame's own fields alone (`metaFields`).
    const raw = metaFields(input);
    const frame = parseGroupMetaFrame(raw);
    if (!frame || frame.statement.g !== this.id || typeof frame.k !== "string" || !this.isRecentMember(from)) return false;
    const s = frame.statement, taking = this.takesOver(s);
    if (!taking && !groupMetaNewer(s, this.state.meta)) return false;
    const at = this.mainIndex.get(s.h);
    if (at === undefined) {
      if (s.e >= this.epoch - COMMUNITY_LIMITS.window && (!this.state.checkpoint || s.e > this.state.checkpoint.e)) this.waitMeta(from, raw, s);
      return false;
    }
    if (this.state.chain[at].e !== s.e || rosterAdmin(this.rosterAt(s.h) ?? []) !== s.by || (!taking && this.admin !== s.by) || !verifyGroupMetaSignature(s)) return false;
    // The epoch it is sealed under: a commit I know and hold the secret of, or one that may still come.
    const secret = this.state.secrets[frame.k], sealedUnder = this.known.get(frame.k);
    if (!secret || !sealedUnder) { this.waitMeta(from, raw, s); return false; }
    const opened = openGroupMeta(frame, epochKeys(fromBase64Url(secret), this.id, sealedUnder.e).message);
    if (!opened) return false;
    if (taking) {
      if (this.vouches(from, s)) await this.signAgainTaken(opened.meta, opened.body);
      else this.holdTaken(from, raw, s);
      return false;
    }
    const before = this.state.meta;
    this.state.meta = opened.meta;
    this.state.metaPast = keepPastGroupMeta(this.state.metaPast, before, opened.meta);
    await this.persist();
    // What the group looked like when I got in is no change: the first statement I take, signed under a commit before
    // mine, makes no line, nor does a new admin's signing again the name the welcome gave me.
    const change = !before && !rosterHas(this.rosterAt(s.h) ?? [], this.myKey) ? null : groupMetaChange(before, opened.meta, this.state.name);
    if (change) this.hooks.metaChanged?.(this.metaAuthor(before, s, at), change, opened.meta.ts);
    this.hooks.changed();
    return true;
  }

  /**
   * Whether I take a statement though its signer is no longer the admin (WISP 903 § Metadata): I am the admin since
   * moments ago, they were the admin before me, and it is later than the one of theirs I signed again. A member who had
   * not synced when the role moved to them signed again what they held (or nothing), and the statement on its way would
   * be refused for good: a rename of theirs, or a member back from away, would then lose the group's call node.
   */
  private takesOver(s: GroupMetaStatement): boolean {
    const t = this.takeover;
    return !!t && this.isAdmin && s.by === t.from && (this.hooks.clock?.() ?? Date.now()) < t.until && groupMetaNewer(s, t.base);
  }

  /**
   * Whether a statement I would take (`takesOver`) was on its way when the role moved, as far as I can tell: a member
   * other than its signer handed it to me (a hub's relay included), or said in a sync it holds that one or a later one
   * under the same commit. The former admin alone could sign new ones after the hand-over, each taken for the whole group;
   * so could a member let in since (in a community anyone with the link joins), so only one already in when the role
   * moved vouches.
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
    const idx = v ? this.state.chain.length - 1 - (this.epoch - v.e) : -1;
    const commit = idx >= 0 && idx < this.state.chain.length && this.state.chain[idx].e === v?.e ? this.state.chain[idx] : undefined;
    if (!t || !v || !commit || !this.vouchesFrom(from) || rosterAdmin(this.rosterAt(this.hashOf(commit)) ?? []) !== t.from) return;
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
    await this.publishMeta(body, changed ? this.hooks.clock?.() ?? Date.now() : meta.ts, true, { by: meta.by, replaces: !changed });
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
   * Who made the change a statement brings me (`at`: its commit's place on my main branch): its signer, when they were
   * the admin all along since the statement I held (or, with none, since I got in). A new admin signs again what the
   * last one set (`metaFollowsChain`): to a member that missed that, it is no change of theirs it can tell apart. With
   * none held, theirs is one dated after the commit that made them the admin: what they sign again keeps its date.
   */
  private metaAuthor(before: GroupMeta | undefined, s: GroupMetaStatement, at: number): string | undefined {
    const cp = this.state.checkpoint;
    const from = before ? this.mainIndex.get(before.h) : undefined;
    if (before && from === undefined && cp && before.e < cp.e) {
      if (before.by !== s.by || cp.handovers.some(r => r.e > before.e)) return undefined;
    }
    let roster = before && from !== undefined ? this.rosterAt(before.h) ?? null : (cp ? cp.roster : null);
    const inCp = !!cp && rosterHas(cp.roster, this.myKey);
    let counted = from !== undefined || inCp, moved: number | undefined;
    const cpMovedTs = !before && inCp && cp.handovers.length > 0 && cp.admin === s.by
      ? cp.handovers[cp.handovers.length - 1].ts
      : undefined;
    for (let i = from ?? 0; i <= at; i++) {
      if (i !== from && !(cp && i === 0)) roster = communityRoster(roster, this.state.chain[i]);
      if (!roster) return undefined;
      counted ||= rosterHas(roster, this.myKey);
      if (counted && rosterAdmin(roster) !== s.by) { if (before) return undefined; moved = i + 1; }
    }
    if (moved !== undefined) return s.ts > this.state.chain[moved].ts ? s.by : undefined;
    if (cpMovedTs !== undefined) return s.ts > cpMovedTs ? s.by : undefined;
    return s.by;
  }

  /**
   * Whether `member` said a frame sealed under the commit of my main branch at epoch `e` as the community's admin, its
   * author dating it `at` (a pin's number): they are the admin now, or they were the admin under that commit and `at` is
   * at most `PIN_CLOCK_SKEW_MS` past the time of the commit that moved the role away from them (WISP 903 § Pinned
   * message). The admin's pin said while a member was away counts the same for that member once the role moved; the
   * former admin, who still holds the secrets of the epochs before, cannot have a pin it says later taken as the admin's.
   * That commit's time is the former admin's own word: it counts up to the time of the first commit after it signed by
   * the member the role went to, and, with none yet, not at all while it is dated more than the skew past my clock. Any
   * other member's commit would not do: a second member key of the former admin's can admit someone, dated as it likes.
   * The role leaves that member only by a `role` commit it signs, so a hand-over onward bounds the one before.
   */
  saidAsAdmin(member: string, e: number, at: number): boolean {
    if (member === this.admin) return true;
    const chain = this.state.chain, cp = this.state.checkpoint, i = chain.length - 1 - (this.epoch - e);
    if (!Number.isSafeInteger(e) || e < 0 || i >= chain.length) return false;
    const roster = i >= 0 ? this.rosterAt(this.hashOf(chain[i])) : undefined;
    const then = roster ? rosterAdmin(roster) : cp && i < 0 ? checkpointAdminAt(cp, e) : undefined;
    if (then !== member) return false;
    // The first role commit after `e` signed by them: the hand-over (older ones only in the checkpoint's list).
    const commits = [...(cp?.handovers ?? []), ...chain];
    const k = commits.findIndex(c => c.k === "role" && c.e > e && c.by === member);
    if (k < 0) return false;
    const moved = commits[k], next = commits.slice(k + 1).find(c => c.e > moved.e && c.by === moved.s);
    if (!next && moved.ts > (this.hooks.clock?.() ?? Date.now()) + PIN_CLOCK_SKEW_MS) return false;
    return at <= Math.min(moved.ts, next?.ts ?? moved.ts) + PIN_CLOCK_SKEW_MS;
  }

  /** The roster after the last commit of my main branch under which `admin` was the admin. */
  private rosterWhileAdmin(admin: string): Roster | undefined {
    for (let i = this.state.chain.length - 1; i >= 0; i--) {
      const roster = this.rosterAt(this.hashOf(this.state.chain[i]));
      if (roster && rosterAdmin(roster) === admin) return roster;
    }
    return undefined;
  }

  /**
   * After the chain or my secrets moved: the waiting statement, and, if I became the admin, or my statement's commit
   * went with a branch that lost a fork, the name and picture signed again as mine under the main branch.
   */
  private async metaFollowsChain(): Promise<void> {
    if (this.admin !== this.adminSeen) {
      // The role moved to me: what the admin before me signed may still be on its way (`takesOver`).
      const from = this.adminSeen;
      this.takeover = this.isAdmin && from && from !== this.myKey
        ? { from, until: (this.hooks.clock?.() ?? Date.now()) + COMMUNITY_TAKEOVER_META_MS, base: this.state.meta, members: this.rosterWhileAdmin(from) } : undefined;
      this.adminSeen = this.admin;
    }
    const { admin, other } = this.pendingMeta;
    this.pendingMeta = {};
    for (const pending of [admin, other]) if (pending && await this.receiveMeta(pending.from, pending.frame)) this.hooks.relay?.(pending.frame as GroupMetaFrame);
    // Joiners accept only the current admin's statement: a new admin signs the picture again. One under a commit off
    // the main branch reaches no one (each waits for a chain that never comes): its admin signs it again too. Dated
    // when it was set: a member holding nothing tells it from a new admin's change by that (`metaAuthor`).
    const meta = this.state.meta;
    if (this.isAdmin && meta && (meta.by !== this.myKey || !this.mainIndex.has(meta.h))) await this.publishMeta(meta.body, meta.ts, true);
    await this.signName(this.hooks.clock?.() ?? Date.now());
  }

  /**
   * A group made before its name was signed at creation (`create`): the admin who made it signs the name it gave it, at
   * its next commit (before one handing the role on, `transferAdmin`) or the next one it takes, so a joiner does not keep
   * for good the one the member who let it in said. Only that admin: any other member's name came in a welcome, and the
   * admin's word for it would make what that welcome said everyone's. Inside `serialize`.
   */
  private async signName(now: number): Promise<void> {
    const name = groupName(this.state.name);
    if (!this.isAdmin || !name || groupMetaBody(this.state.meta).name !== undefined || !this.madeIt) return;
    await this.publishMeta(encodeGroupMetaBody({ ...groupMetaBody(this.state.meta), name }), now, true);
  }

  /**
   * Whether this device made the group, never got in again (a welcome for me would have named it) and has held the role
   * ever since (given back, its name may undo a rename made meanwhile that it has not taken yet).
   */
  private get madeIt(): boolean {
    const cp = this.state.checkpoint;
    const creator = cp ? cp.genesis.by : this.state.chain[0]?.by;
    if (creator !== this.myKey || (cp && cp.handovers.length > 0)) return false;
    return !this.state.chain.slice(cp ? 1 : 0).some(c => (c.k === "add" && c.s === this.myKey) || c.k === "role");
  }

  private async fork(reason: string): Promise<void> {
    if (this.state.status !== "active") return;
    this.state.status = "forked";
    this.state.statusReason = `${reason}. Membership changes are halted; the admin must re-form the group.`;
    await this.persist();
    this.hooks.changed();
  }
}

interface Branch { tip: string; fork: number; path: string[] }
/** A metadata frame waiting for the chain, with its statement, whose signature holds. */
interface WaitingMeta { from: string; frame: unknown; s: GroupMetaStatement }

export function signCommunity(commit: Omit<CommunityCommit, "sig">, seed: Uint8Array): CommunityCommit {
  return { ...commit, sig: toBase64Url(sign(utf8Encode(tuple(commit)), seed)) };
}

