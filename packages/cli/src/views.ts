import { groupMemberOfLink, groupPayLineId, groupPayTwin, myGroupKeys } from "@ghostly/browser/shared/groupPayNotes";
import { paymentRefusal } from "@ghostly/browser/shared/refusals";
import type { GroupPayNote, GroupView, LinkView, MessageFile, PaymentRefusedNotice, PaymentView, PinView, StoredMessage } from "@ghostly/browser/shared/types";
import { liveStatus, type Presence, type StatusCard } from "@ghostly/core";
import { statusJson, type StatusJson } from "./ownStatus";
import { shellWord } from "./shellWord";

/**
 * The JSON shapes the CLI and the daemon answer with. They are the contract bots code against (WISP 1100), kept
 * apart from the engine's views: those change with the app, these only by adding fields.
 */

export interface ChatJson {
  id: string;
  /** The label set here, else the name the contact gave, else null. */
  name: string | null;
  label: string | null;
  peerName: string | null;
  /** The contact's key for this chat (z-base-32). */
  peer: string;
  createdAt: number;
  /** When its latest message came, or null before the first (the engine keeps 0). */
  lastMessageAt: number | null;
  /** A live session carries the chat now, in this run (text, files, payments go at once). */
  live: boolean;
  /** The transport of the live session, or null. */
  transport: string | null;
  /** How text goes now: `stream` (live), `dht` (the DHT floor, 256 bytes), `hold`, or `unavailable`. */
  text: string;
  /** The pairing's state: connecting, negotiating, confirm, waiting, ready, or error (`connectionError` says why). */
  pairing: string | null;
  /**
   * Why the chat cannot connect, or its texts cannot go, as the app's connection panel says it: the pairing's failure,
   * or on a chat whose text goes by the DHT the DHT delivery's (its relays refusing the publish). Null when none.
   */
  connectionError: string | null;
  /**
   * How far the first pairing got (publishing, waiting, resolving, on-dht, …), while it is under way: null once it
   * reached `live`, the pairing is `ready` or the contact is pinned (paired over the DHT): `live` and `pairing` say the
   * connection now. Null on a chat paired before this start too. `chat show`'s `progress` keeps `live` while the
   * session the pairing opened is up (`pairingNow`).
   */
  stage: string | null;
  verified: boolean;
  /**
   * The invite this side made for the chat, while it waits for the contact: `<hidden>` unless asked for
   * (`--show-secret`), since whoever reads the code can take the chat. Null once the chat is paired, or without one.
   */
  invite: string | null;
  /** A chat of the older protocol (WISP 402). */
  compatibility: boolean;
  /** The contact sent a picture (checked by the engine; `engine getState` has it). */
  peerPicture: boolean;
  /**
   * The status the contact set (WISP 401 § Presence and status), as `status show` gives this profile's: each field null
   * when not set; null when they set none, or its `until` is past. Heard on a live session, kept until the daemon stops.
   */
  status: StatusJson | null;
  /** `active` or `idle` while the contact is on a live session and shares when they are online; null otherwise. */
  presence: Presence | null;
  /** Its contact is blocked here (`contact block`): nothing it sends is kept or rings. */
  blocked: boolean;
}

/**
 * A live session carries the chat now, in this run: its link is open and, on a paired chat, the session authenticated
 * on a transport. The engine's own rule for a chat's connection line (`observeTransport`). `textDelivery` alone says
 * how a text would go, and nothing the engine remembers from an earlier run (a chat that was live when the app last
 * ran, WISP 100) counts: until the contact answers again the link is not open and the pairing is `connecting`.
 */
export function isLive(link: LinkView): boolean {
  if (link.textDelivery !== "stream" || link.dataLink !== "open") return false;
  return !link.profile || (link.pairing?.status === "ready" && !!link.pairing.transport);
}

/**
 * The first pairing's progress while it says something of the chat now. The engine keeps it at `live` once the pairing
 * opened a session, for the rest of the run: after that session ended, `stage` read "live" beside `live: false` until the
 * next start, which reads none. So `live` counts only while the chat is live (`isLive`).
 */
export function pairingNow(link: LinkView, live = isLive(link)): LinkView["pairingProgress"] {
  return link.pairingProgress?.stage === "live" && !live ? undefined : link.pairingProgress;
}

/**
 * The app's connection failure (ChatConnection's `connectionFailure`), with the relays' words made plain: the engine's
 * "Publish failed on every relay: Error: http://… responded 503" reads as the CLI failing, a class name per relay.
 */
export function connectionError(link: LinkView): string | null {
  const pair = link.pairing;
  const dht = link.deliveryMode === "dht" || link.textDelivery === "dht";
  const detail = pair?.transitionError || (pair?.status === "error" ? pair.error : "") || (dht ? link.dhtDelivery?.error : "");
  if (!detail) return null;
  const at = detail.indexOf("Publish failed on every relay:");
  if (at < 0) return detail;
  const tail = detail.slice(at);
  const hosts = [...new Set([...tail.matchAll(/\bhttps?:\/\/[^\s;,]+/g)].map(([url]) => URL.canParse(url) ? new URL(url).host : url))];
  // A relay that answered with an error status took the request: "did not answer" would not be true of it.
  const said = / responded \d{3}\b/.test(tail) ? `${at ? "n" : "N"}o relay took it` : `${at ? "n" : "N"}o relay answered`;
  return `${detail.slice(0, at)}${said}${hosts.length ? ` (${hosts.join(", ")})` : ""}`;
}

export function chatJson(link: LinkView, showSecret?: boolean): ChatJson {
  const label = link.label?.trim() || null;
  const peerName = link.peerNick?.trim() || null;
  const live = isLive(link);
  return {
    id: link.id,
    name: label ?? peerName,
    label,
    peerName,
    peer: link.peerPubKeyZ32,
    createdAt: link.createdAt,
    lastMessageAt: link.lastMessageAt || null,
    live,
    transport: live ? (link.pairing?.transport ?? link.pairingProgress?.transport ?? null) : null,
    text: link.textDelivery ?? (link.profile ? "unavailable" : "dht"),
    pairing: link.pairing?.status ?? null,
    connectionError: connectionError(link),
    // While the first pairing is under way only: the engine keeps its last stage after it ends (and not past a
    // restart), so a chat paired here read `live` once down, and `null` on a daemon restarted since. A contact pinned
    // over the DHT (`peerParticipationKey`) is paired too, though the engine's stage stays `on-dht`.
    stage: link.peerParticipationKey || link.pairing?.status === "ready" || link.pairingProgress?.stage === "live" ? null : link.pairingProgress?.stage ?? null,
    verified: !!link.peerVerified,
    invite: link.pairing?.status === "ready" || !link.inviteCode ? null : showSecret === true ? link.inviteCode : "<hidden>",
    compatibility: !link.profile,
    peerPicture: !!link.peerAvatar,
    status: statusJson(liveStatus(link.peerStatus)).status,
    presence: link.peerPresence ?? null,
    blocked: !!link.blocked,
  };
}

/**
 * What is pinned at the top of a chat or a group (WISP 400 § Pinned message), as `chat.pinned` / `group.pinned` say it:
 * `messageId` the row here (null when it is not here), `ref` the id both sides know it by, `by` (`me`, `peer` or a
 * member key) and `at`, when it came here. Null when nothing is pinned, or it was unpinned.
 */
export function pinJson(pin: PinView | undefined) {
  return pin?.id ? { messageId: pin.messageId ?? null, ref: pin.id, by: pin.by, at: pin.at } : null;
}

/** A chat's details: the summary plus what its connection panel shows, and its pin. */
export function chatDetailsJson(link: LinkView, showSecret?: boolean) {
  return {
    ...chatJson(link, showSecret),
    progress: pairingNow(link) ?? null,
    transports: { mine: link.availableTransports ?? [], peer: link.peerTransports ?? [], preferred: link.preferredTransport ?? null, fallback: link.transportFallback ?? null, automatic: link.transportAutomatic ?? null, relayed: link.relayedTransports ?? [] },
    wait: link.transportWait ?? null,
    lastAttempt: link.liveAttempt ?? null,
    liveSince: link.transportLive?.since ?? null,
    rttMs: link.transportRttMs ?? null,
    relays: link.transportRelayed?.relays ?? null,
    deliveryMode: link.deliveryMode ?? null,
    // The contact's own choice, from its last envelope: `dht` keeps the chat off any live session until it chooses again.
    peerDeliveryMode: link.dhtDelivery?.peerMode ?? null,
    capabilities: link.capabilities ?? null,
    hold: link.hold ?? null,
    peerOnline: link.peerOnline,
    peerLastSeenAt: link.peerLastSeenAt || null,
    history: link.transportHistory ?? null,
    errors: link.transportErrors ?? null,
    comparisonCode: link.pairing?.code ?? null,
    pin: pinJson(link.pin),
  };
}

export interface MessageJson {
  id: string;
  chat: string;
  /**
   * `system`: a line of the group's own (`event`: created, joined, renamed…), whoever's key is on it, or the line this
   * app wrote when it could not receive a contact's payment (`notice`); nobody wrote it.
   */
  from: "me" | "peer" | "system";
  /** The line this app wrote when it could not receive a contact's payment: what it was and why. */
  notice?: PaymentRefusedNotice;
  text: string;
  /** Its place in the history, which is ordered by it: when I sent it, or when it came here (never the sender's clock). */
  timestamp: number;
  /** Received: when its sender says it was sent, by its own clock. */
  sentAt?: number;
  delivery: string | null;
  deliveryError: string | null;
  via: string;
  nick: string | null;
  member?: string;
  mentions?: { key: string; offset: number; length: number }[];
  mentioned?: boolean;
  /** A file or voice message: its id is what `file wait`, `file save` and the `file.*` events name. */
  file?: { id: string; name: string; size: number; mime: string; voice?: { duration: number; peaks?: number[] }; image?: { width: number; height: number } };
  paymentId?: string;
  event?: unknown;
  /**
   * The message this one answers (WISP 400 § Replies). `id`: the original's message id here when it is in this chat
   * (`found`), else the id the reply named. `from`: null when nothing says (only the id came, over the DHT).
   */
  replyTo?: { id: string; snippet: string; from: "me" | "peer" | null; member?: string; found: boolean; deleted?: true; button?: string };
  /** Reactions to it, one per person (WISP 400 § Reactions): `by` is `me`, `peer` or a member's key. */
  reactions?: { by: string; emoji: string; at: number }[];
  /** An edited text (WISP 400 § Edits): `text` is the latest version, `edits` its number, `editedAt` when it was made. */
  edits?: number;
  editedAt?: number;
  /** Mine: the contact has not confirmed the latest edit yet. */
  editPending?: boolean;
  /** A forwarded message (WISP 400 § Forwards): how many times it has been forwarded. Never who wrote it first. */
  forwarded?: number;
  /** A bot's task or routine (WISP 405 · Status Cards), as its version says it; `text` is its fallback. Or its buttons. */
  card?: StatusCard;
  /**
   * A reply that pressed a button of a message of mine (WISP 406 · Message Buttons), as this side's engine took it:
   * `messageId` the question here, `button` its id, `label`, `inferred` when only the text named it.
   */
  press?: { messageId: string; button: string; label: string; inferred?: true };
  /** A group's payment note (`gpay:<id>`, WISP 902 § Payments): who pays whom, how much, over what, and how it stands now. */
  groupPay?: GroupPayJson;
  /**
   * A payment of this profile in a group (`paymentId`) that a payment note of the group is about: the id of that
   * note's line. The same payment, said twice; the app draws only this one, with the note under it.
   */
  twinOf?: string;
}

/**
 * A group payment note as `group history` says it. `from` is the payer's member key, or `*` for a request any member
 * may pay once; `to` the payee's. `amount` in the unit's smallest denomination (`decimals` of them make one), as a
 * string. `state`: `open`, `sent` (a payer says it paid, the payee has not confirmed), `paid`, or `closed` (failed,
 * refused or taken back). `by`: who paid it, null when nobody can tell; `claims`: the members who said they paid it.
 */
export interface GroupPayJson {
  id: string;
  kind: GroupPayNote["kind"];
  from: string;
  to: string;
  by: string | null;
  claims: string[];
  amount: string;
  decimals: number;
  unit: string;
  rail: GroupPayNote["rail"];
  state: GroupPayNote["state"];
  test: boolean;
}

export function groupPayJson(note: GroupPayNote): GroupPayJson {
  // A request to the group paid through an invoice names nobody: its payee cannot tell who paid, and the app says
  // no name (a note an older app kept may still carry one).
  const by = note.from === "*" && note.rail === "lightning" ? null : note.by ?? null;
  return { id: note.id, kind: note.kind, from: note.from, to: note.to, by, claims: [...(note.claims ?? [])], amount: note.amount,
    decimals: note.decimals, unit: note.unit, rail: note.rail, state: note.state, test: !!note.test };
}

export function messageJson(message: StoredMessage): MessageJson {
  // The line this app writes when it could not receive a contact's payment, kept as theirs: the app's own, as the pages draw it.
  const notice = paymentRefusal(message);
  return {
    id: message.id,
    chat: message.linkId,
    // The engine keeps a group's own lines as the peer's, mine with my key: a bot reading others' words by `from` took them for a member's.
    from: message.event || notice ? "system" : message.sender,
    ...(notice ? { notice } : {}),
    text: message.text,
    timestamp: message.timestamp,
    ...(message.sentAt !== undefined ? { sentAt: message.sentAt } : {}),
    // A received message is delivered by definition; one of mine without a state went before states existed.
    delivery: message.delivery ?? (message.sender === "peer" ? null : "sent"),
    deliveryError: message.deliveryError ?? null,
    via: message.via,
    nick: message.nick ?? null,
    ...(message.member ? { member: message.member } : {}),
    ...(message.mentions?.length ? { mentions: message.mentions.map((m) => ({ key: m.k, offset: m.o, length: m.l })) } : {}),
    ...(message.mentioned ? { mentioned: true } : {}),
    ...(message.file ? { file: fileJson(message.file) } : {}),
    ...(message.paymentId ? { paymentId: message.paymentId } : {}),
    ...(message.event ? { event: message.event } : {}),
    ...(message.replyTo ? { replyTo: { id: message.replyTo.messageId ?? message.replyTo.id, snippet: message.replyTo.snippet, from: message.replyTo.from ?? null,
      ...(message.replyTo.member ? { member: message.replyTo.member } : {}), found: !!message.replyTo.messageId,
      ...(message.replyTo.button ? { button: message.replyTo.button } : {}) } } : {}),
    ...(reactionsJson(message).length ? { reactions: reactionsJson(message) } : {}),
    ...(message.edit ? { edits: message.edit.seq, editedAt: message.edit.at, ...(message.edit.pending ? { editPending: true } : {}) } : {}),
    ...(message.forwarded ? { forwarded: message.forwarded } : {}),
    ...(message.card ? { card: message.card } : {}),
    ...(message.press ? { press: { messageId: message.press.messageId, button: message.press.button, label: message.press.label, ...(message.press.inferred ? { inferred: true as const } : {}) } } : {}),
    ...(message.groupPay ? { groupPay: groupPayJson(message.groupPay) } : {}),
  };
}

/**
 * A message's file; a voice note's length (ms) and loudness bars ride along (older releases said only `voice: true`),
 * and a picture's size as it is shown when its sender sent it.
 */
export function fileJson(file: MessageFile): NonNullable<MessageJson["file"]> {
  return {
    id: file.id, name: file.name, size: file.size, mime: file.mime,
    ...(file.voice ? { voice: { duration: file.voice.duration, ...(file.voice.peaks?.length ? { peaks: [...file.voice.peaks] } : {}) } } : {}),
    ...(file.image ? { image: { width: file.image.width, height: file.image.height } } : {}),
  };
}

/** A message's reactions shown now (taken-back ones left out), oldest first. */
export function reactionsJson(message: StoredMessage): { by: string; emoji: string; at: number }[] {
  return Object.entries(message.reactions ?? {}).filter(([, r]) => r.e).sort(([, a], [, b]) => a.at - b.at).map(([by, r]) => ({ by, emoji: r.e, at: r.at }));
}

/**
 * A 1:1 chat's message with its author named: the engine keeps a contact's message without a name (the name rides on
 * the chat), so the name the contact gave fills `nick`, as a group's roster does. Mine keep null. Before, `nick` was
 * always null in a 1:1 chat, and so was an agent turn's `untrusted.name`.
 */
export function chatMessageJson(message: StoredMessage, link: Pick<LinkView, "peerNick"> | undefined): MessageJson {
  const json = messageJson(message);
  if (json.nick || json.from !== "peer") return json;
  const nick = link?.peerNick?.trim();
  return nick ? { ...json, nick } : json;
}

/**
 * A group's message with its author named: mesh and community messages are kept with the member's key only (the
 * name rides on the edge or the roster), so the roster fills `nick` when the message has none, and for an author no
 * longer in it (removed, or back with a new member key) the name the group knew them by. A group's own line written
 * before that name came ("Member a4w9nb5y joined") says it, as the app draws it; before, it kept the key for good.
 * `twinOf`: the line of the payment note this message is the twin of (`groupPayTwins`).
 */
export function groupMessageJson(message: StoredMessage, group: Pick<GroupView, "members" | "formerNames"> | undefined, twinOf?: string): MessageJson {
  const json = twinOf ? { ...messageJson(message), twinOf } : messageJson(message);
  if (!message.member) return json;
  const nick = json.nick ?? group?.members.find((m) => m.key === message.member)?.nick ?? group?.formerNames?.[message.member];
  if (!nick) return json;
  // The engine names a member it has no name for yet `Member <first 8 of the key>` (groups.ts, community.ts).
  const placeholder = `Member ${message.member.slice(0, 8)}`;
  const text = message.event && json.text.startsWith(`${placeholder} `) ? `${nick}${json.text.slice(placeholder.length)}` : json.text;
  return { ...json, nick, text };
}

/**
 * Which payment lines of a group's history are twins of a payment note's line, by message id, as the app's group page
 * tells them (`groupPayTwin`): the requester's own request, the request as it came over the edge, a payment answering
 * it. Only for a note whose line is in `notes` (the group's, by note id): a twin of nothing is no twin.
 */
export function groupPayTwins(messages: readonly StoredMessage[], notes: ReadonlyMap<string, GroupPayNote>, payments: Readonly<Record<string, Pick<PaymentView, "kind" | "requestId" | "linkId"> | undefined>>,
  group: Pick<GroupView, "members" | "myKey" | "myFormerKeys"> | undefined): Map<string, string> {
  // Every key I held in the group, as the app's group page reads them: invited back, my lines from before are under an
  // older one (`myGroupKeys`, from `messages`' own rows too).
  const twins = new Map<string, string>(), mine = myGroupKeys(group, messages);
  for (const m of messages) {
    if (!m.paymentId || m.groupPay) continue;
    const note = groupPayTwin(m, payments[m.paymentId], (id) => notes.get(id), mine, (linkId) => groupMemberOfLink(group, linkId));
    if (note && notes.has(note)) twins.set(m.id, groupPayLineId(note));
  }
  return twins;
}

/** A replaced (or turned-off) link reaches nobody, and nothing tells the joiner so: the next step is the current link. */
export const LINK_MAYBE_REPLACED = "If the link was replaced or turned off, nobody answers it: ask someone in the group for the current link, then ghostly group join <link>";
/** As long as the app's group page waits on a knock before it says the link may have been replaced (GroupChat.tsx). */
const LONG_KNOCK_MS = 2 * 60_000;

/** When a link join's knock started, timed as the app does: a private group's knock from the group's creation. */
function knockSince(group: GroupView): number | undefined {
  return group.invitation?.viaLink ? group.invitation.since ?? group.createdAt : undefined;
}

/**
 * A link join still knocking after the app's 2 minutes, said in the app's words (GroupChat.tsx `knockedLong`): others
 * waiting with it, a slow door; else maybe a replaced link. Before, `group show` read "knocked" for the hour with no word.
 */
export function longKnockNote(group: GroupView, now = Date.now()): string | undefined {
  const invitation = group.invitation;
  const since = knockSince(group);
  if (!invitation || since === undefined || !stillKnocked(invitation) || now - since < LONG_KNOCK_MS) return undefined;
  return maybeReplacedLink(invitation) ? `Still no answer after 2 minutes. ${LINK_MAYBE_REPLACED}` : "Still waiting: the group lets people in a few at a time";
}

/** A knock out at the link, nobody answering yet, and still going on (as the app reads its stage). */
function stillKnocked(invitation: NonNullable<GroupView["invitation"]>): boolean {
  return (invitation.stage ?? (invitation.admin ? "admitted" : "knocked")) === "knocked" && !invitation.unanswered;
}

/**
 * A knock nobody answers, and nobody waits with: the link may have been replaced. Others waiting with it are a slow
 * door, an answer means the link reached someone, and a knock not out yet is the network (the app's `stale` line).
 */
export function maybeReplacedLink(invitation: NonNullable<GroupView["invitation"]>): boolean {
  return stillKnocked(invitation) && !invitation.waiting && !invitation.othersKnocked;
}

/**
 * A link join reads `status: "invited"` though nobody invited it (or `status: "removed"` while a removed community
 * member knocks to get back in): its `note` says that it knocks at the link, or why knocking stopped, and how to end it.
 */
function knockNote(group: GroupView): { note: string } | undefined {
  if ((group.status && group.status !== "removed") || !group.invitation?.viaLink) return undefined;
  const id = shellWord(group.id, group.id), drop = group.status ? "stops it" : "drops it";
  if (group.invitation.stage === "replaced") {
    return { note: `This link was replaced or turned off: ask someone in the group for the current link, then ghostly group join <link>; ghostly group decline ${id} ${drop}` };
  }
  return { note: group.invitation.unanswered
    ? `You opened its link and nobody let you in: ghostly group accept ${id} knocks again, ghostly group decline ${id} ${drop}`
    : `You opened its link and knock until a member's app lets you in (stage says how far): ghostly group decline ${id} stops it` };
}

/**
 * A group as the CLI prints it. The entry link lets anyone who reads it join, so it is `<hidden>` unless asked for
 * (`--show-secret`, or `group link`); null when the group has none. A link join gives when its knock started (`since`,
 * timed as the app does) and, past the app's 2 minutes, a `note` that says the link may have been replaced.
 */
export function groupJson(group: GroupView, showSecret = false, now = Date.now()) {
  const since = knockSince(group);
  const long = longKnockNote(group, now);
  return {
    id: group.id,
    name: group.name,
    profile: group.profile,
    status: group.status ?? (group.invitation ? "invited" : null),
    statusReason: group.statusReason ?? null,
    admin: group.isAdmin,
    me: group.myKey ?? null,
    canSend: group.canSend,
    link: group.entryLink ? (showSecret ? group.entryLink : "<hidden>") : null,
    lastMessageAt: group.lastMessageAt || null,
    // Past 16 members with hubs (WISP 902 · Group Mesh § Hubs): who is one, who is reached through them, what the admin chose.
    members: group.members.map((m) => ({ key: m.key, name: m.nick ?? null, role: m.role, me: m.me, online: m.online,
      ...(m.hub ? { hub: true } : {}), ...(m.viaHub ? { viaHub: true } : {}), ...(m.hubRole ? { hubRole: m.hubRole } : {}),
      // A community's member whose signed leave this profile holds, not committed yet: gone, and `group admin` does not hand them the role.
      ...(m.leaving ? { leaving: true } : {}) })),
    ...(group.hubs ? { hubs: group.hubs } : {}),
    // A join nobody answered (the knocks stopped: `group accept` knocks again) and an invitation its sender took back
    // (`group accept` refuses it) said, as the app's card does: before, both read as a live "invited", stage "knocked".
    // A link join's `linkId` is the engine's id for the knock, no chat `chat show` knows.
    invitation: group.invitation ? { chat: group.invitation.viaLink ? null : group.invitation.linkId, accepted: group.invitation.accepted, viaLink: !!group.invitation.viaLink, stage: group.invitation.stage ?? null,
      ...knockNote(group),
      ...(group.invitation.unanswered ? { unanswered: true } : {}), ...(group.invitation.takenBack ? { takenBack: true } : {}),
      // Its contact blocked here: `group accept` refuses it (`contact_blocked`) until they are unblocked; `group decline` clears it.
      ...(group.invitation.blocked ? { blocked: true } : {}),
      // Past the app's 2 minutes, the note says what the app does then: maybe a replaced link.
      ...(since !== undefined ? { since } : {}), ...(long ? { note: long } : {}) } : null,
    // Other groups that came under this id (a contact's invitation, with the chat it came over, or a link opened): kept
    // beside it until the person picks (`engine keepGroup {groupId}`, or `engine switchGroup {groupId, to: <chat or link>}`).
    ...(group.others?.length ? { others: group.others.map((o) => ("link" in o ? { link: showSecret ? o.link : "<hidden>" } : { chat: o.linkId, name: o.name, members: o.members })) } : {}),
    community: group.community ?? null,
    picture: !!group.picture,
    // The node that forwards a community group's calls, as its admin named it, and whether its media is sealed end to end
    // (WISP 602; `group call`).
    call: group.call ? { sfu: group.call.sfu, e2ee: group.call.e2ee === 1 } : null,
    pin: pinJson(group.pin),
  };
}
