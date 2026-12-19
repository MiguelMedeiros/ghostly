import { MAX_GROUP_NAME_BYTES, MAX_GROUP_NAME_LENGTH, decodeCommunityLink, decodeGroupEntryLink, groupEntryUrl, type PairedTransport } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { utf8Bytes } from "./fitText";
import { getPrefix, setSessionDraft } from "./storage";
import { appLinkOrigin, decodePart } from "./url";
import { setChatFolder } from "./chatFolders";
import { forgetChatLanguage } from "./chatLanguage";
import { forgetChatMute, groupChat } from "./chatMute";
import { forgetChatNotices } from "./chatNotices";
import { forgetChatTranslate } from "./chatTranslate";
import { forgetSentOriginals } from "./sentOriginals";
import { forgetTranslateSend } from "./chatTranslateSend";
import type { GroupEdgeView, GroupMemberView, GroupView, LinkView } from "@ghostly/browser/shared/types";
import { publicKeyLabel } from "./publicKeyLabel";
import { forgetKeptReply } from "./keptReplies";
import { forgetKeptEdit } from "./keptEdits";
import { transportName } from "./connection";
import { ago } from "./time";
import { english } from "./english";
import { relayCause } from "./problemText";
import { listText } from "./listText";
import type { Translate } from "../contexts/I18nContext";

/** Whether a group's name is one `groupName` takes whole: characters (`MAX_GROUP_NAME_LENGTH`) and bytes (`MAX_GROUP_NAME_BYTES`). */
export const fitsGroupName = (s: string) => [...s].length <= MAX_GROUP_NAME_LENGTH && utf8Bytes(s) <= MAX_GROUP_NAME_BYTES;

/**
 * What a name may hold that draws nothing by itself, and that `sanitizeNick` keeps since a name may need it beside
 * something else: the joiners, the fillers, the variation selectors and the other default-ignorable code points, and
 * the blank Braille pattern.
 */
const DRAWS_NOTHING = /[\p{Default_Ignorable_Code_Point}⠀]/gu;

/**
 * The letters of other alphabets drawn as a Latin one (Unicode TR39's confusables: Cyrillic, Greek, Armenian, Cherokee,
 * Lisu, Coptic, and Latin's own small capitals), each to that letter: capitals before a name's case is folded (Greek Η
 * is H, its small η is n), small ones after (a Cherokee capital's small form too, `CHEROKEE_SMALL`).
 */
const lookalikes = (pairs: string) => new Map([...pairs.matchAll(/(\S)(\S)/gu)].map(([, from, to]) => [from!, to!]));
const CHEROKEE = "ᎠD ᎡR ᎢT ᎥI ᎩY ᎪA ᎫJ ᎬE ᎳW ᎷM ᎻH ᎽY ᏀG ᏂH ᏃZ ᏒR ᏔW ᏕS ᏙV ᏚS ᏞL ᏟC ᏢP ᏦK ᏴB";
const LOOKALIKE_CAPITALS = lookalikes("АA ВB ЕE ЅS ІI ЈJ КK МM НH ОO РP СC ТT УY ХX ҮY ӀI ԚQ ԜW ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX ϹC "
  + "ՕO ՍU ՏS ԼL ꓐB ꓑP ꓒd ꓓD ꓔT ꓖG ꓗK ꓙJ ꓚC ꓜZ ꓝF ꓟM ꓠN ꓡL ꓢS ꓣR ꓦV ꓧH ꓪW ꓫX ꓬY ꓮA ꓰE ꓲI ꓳO ꓴU "
  + "ⲀA ⲂB ⲎH ⲒI ⲔK ⲘM ⲚN ⲞO ⲢP ⲤC ⲦT ⲨY ⲬX " + CHEROKEE);
const CHEROKEE_SMALL = [...lookalikes(CHEROKEE)].map(([from, to]) => `${from.toLowerCase()}${to.toLowerCase()}`).join(" ");
const LOOKALIKE_SMALL = lookalikes("аa еe оo рp сc уy хx ѕs іi јj һh ӏl үy ԁd ԛq ԝw αa γy ιi νv οo ρp υu ϲc ϳj "
  + "աw գq զq հh ոn սu ցg օo ⲁa ⲟo ⲣp ⲥc ᴀa ʙb ᴄc ᴅd ᴇe ꜰf ɢg ʜh ɪi ᴊj ᴋk ʟl ᴍm ɴn ᴏo ᴘp ʀr ꜱs ᴛt ᴜu ᴠv ᴡw ʏy ᴢz "
  + CHEROKEE_SMALL);
const foldLookalikes = (s: string, letters: Map<string, string>) => s.replace(/\p{L}/gu, c => letters.get(c) ?? c);
/**
 * What a name with Latin letters may hold of another script: all but what is written beside Latin (Han, kana, Hangul,
 * Bopomofo) or by every script (digits, signs, marks).
 */
const BESIDE_LATIN = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/gu;
/**
 * A name's compared `form` without `BESIDE_LATIN` where most of its letters are Latin. Read on the form, look-alikes
 * already folded: a name and one with a look-alike swapped in read the same, so "Mиша" (a Latin M) stays "Миша".
 */
const besideLatin = (form: string) => {
  const latin = form.match(/\p{Script=Latin}/gu)?.length ?? 0, other = form.match(BESIDE_LATIN)?.filter(c => /\p{L}/u.test(c)).length ?? 0;
  return latin > other ? form.replace(BESIDE_LATIN, "") : form;
};
/** `s` in small letters, each look-alike as its Latin letter, accents apart (NFD) so "Ё" is "Ë". */
const lookalikeForm = (s: string) => foldLookalikes(foldLookalikes(s.normalize("NFD"), LOOKALIKE_CAPITALS).toLocaleLowerCase(), LOOKALIKE_SMALL);

/**
 * A name as two are compared: told apart by neither case, width, spacing, what draws nothing (`DRAWS_NOTHING`), a
 * letter of another alphabet drawn the same (`lookalikeForm`) nor the key's end a name already shows ("Alice
 * (…3r69cg)", isolated as `withKeyEnd` shows it or not), so "alice ", "Ali‍ce", "Аlice" (a Cyrillic А) and "Alice
 * (…k1p0aa)" are all "Alice". Look-alikes are folded both before NFKC (which turns Greek Ϲ into Σ) and after it (which
 * turns 𝚨 into Α). A name mostly in Latin letters is read without what it has of another script (`besideLatin`), so
 * "Miguelഠ" is "Miguel" too, whatever look-alike no list here holds. Only the comparison: the name is shown as chosen.
 */
export const sameNameForm = (nick: string) => besideLatin(lookalikeForm(
  lookalikeForm(nick).normalize("NFKC").replace(DRAWS_NOTHING, "").replace(/\s*\(\s*\.\.\.[^()]*\)\s*$/u, ""),
)).replace(/\s+/gu, " ").trim().normalize("NFC");

/**
 * The app's own word for me in each language it speaks, which its lines about me start with ("You removed Bob",
 * "Você reagiu…"). Every language's is here (test/i18n checks it): a name in one language's word reads as mine in it.
 */
const MY_WORDS = ["You", "Você", "Tú", "Vous", "Tu", "あなた", "你", "أنت"];
/** `sameNameForm` without accents or marks: "Voce", "Tu" and "انت" are the word too. */
const wordForm = (name: string) => sameNameForm(name).normalize("NFD").replace(/\p{M}/gu, "");
const MY_WORD_FORMS = new Set(MY_WORDS.map(wordForm));

/**
 * A name someone chose (a contact's, a member's) as a line about them says it: in quotes where it is the app's word for
 * me (`MY_WORDS`, whatever its case, spacing or accents), so a member named "You" reads "“You” removed Bob", never my
 * own "You removed Bob". Not for my own name: those lines are mine.
 */
export function othersName(name: string, t: Translate = english): string {
  const form = wordForm(name);
  return MY_WORD_FORMS.has(form) || form === wordForm(t("group.member.you")) || form === wordForm(t("chat.reply.you")) ? t("common.quotedName", { name }) : name;
}

/** `sameNamed` of a roster already read, with the name of mine it was read with: a page names many of its rows, each by the same roster. */
const sameNamedOf = new WeakMap<readonly object[], { myName: string; keys: ReadonlySet<string> }>();

/** My name as the engine gives it to the other members: a member who takes it is told apart from me (`sameNamed`). */
const myNick = () => engine.state?.settings.nick ?? "";

/**
 * The keys of a roster whose name another key there shows too. Names are what each member says it is called, and
 * nothing makes them unique: anyone with a community's link can take its admin's. `myName`: mine, as the others see it.
 */
export function sameNamed(members: readonly Pick<GroupMemberView, "key" | "me" | "nick">[], myName = myNick()): ReadonlySet<string> {
  const known = sameNamedOf.get(members);
  if (known?.myName === myName) return known.keys;
  const byName = new Map<string, Set<string>>();
  for (const m of members) {
    const nick = m.me ? myName : m.nick;
    const form = nick && sameNameForm(nick);
    if (form) byName.set(form, (byName.get(form) ?? new Set()).add(m.key));
  }
  const keys = new Set([...byName.values()].filter(same => same.size > 1).flatMap(same => [...same]));
  sameNamedOf.set(members, { myName, keys });
  return keys;
}

/** What `DRAWS_NOTHING` holds that a name may need in its middle: the joiners and the selectors of an emoji or a script. */
const NEEDED_UNSEEN = /^(?:\u200c|\u200d|\p{Variation_Selector}|[\u{e0020}-\u{e007f}])$/u;
/** A name without what it may be padded with that `sameNameForm` drops (blank Braille, a filler), its spacing collapsed. */
const withoutBlanks = (s: string) => s.replace(DRAWS_NOTHING, c => NEEDED_UNSEEN.test(c) ? c : "").replace(/\s+/gu, " ").trim();
/** A key's end a name ends with, as `sameNameForm` reads one. */
const KEY_END_FORM = /^\s*\(\s*\.\.\.[^()]*\)\s*$/u;

/**
 * A name as `withKeyEnd` shows it: without the key's end it ends with (in any form `sameNameForm` reads as one, "（…"
 * too) and without the blanks it may be padded with (`withoutBlanks`). "Alice (…3r69cg)" padded with blank Braille to its
 * last character pushed its own key's end out of the cut line, which then read as the real Alice's.
 */
function shownName(nick: string): string {
  const name = withoutBlanks(nick), points = [...name];
  for (let i = points.length - 1, tail = ""; i > 0; i--) {
    tail = points[i] + tail;
    if (KEY_END_FORM.test(tail.normalize("NFKC").replace(DRAWS_NOTHING, ""))) return withoutBlanks(points.slice(0, i).join("")) || name;
  }
  return name || nick;
}

/**
 * A name told apart by the end of its key, as "@" offers a member. The end is isolated left to right (LRI … PDI): in
 * an Arabic name's direction "محمد (…k1p0aa)" is laid out as "(k1p0aa…) محمد", the key's end read as its start. The
 * name is shown as `shownName` reads it, so the only key's end it shows is its own, right after the name.
 */
export const withKeyEnd = (nick: string, key: string) => `${shownName(nick)} \u2066(…${key.slice(-6)})\u2069`;

/** `sameNamed`: a member whose name another member shows too is told apart by the end of their key (`withKeyEnd`). */
export const memberName = (m: { key: string; me: boolean; nick?: string }, t: Translate = english, sameNamed?: ReadonlySet<string>) =>
  m.me ? t("group.member.you") : !m.nick ? t("group.member.unnamed", { key: publicKeyLabel(m.key) })
    : sameNamed?.has(m.key) ? withKeyEnd(m.nick, m.key) : m.nick;

/** What `formerName` reads of a group. */
type FormerNamesOf = { profile?: GroupView["profile"]; members: readonly Pick<GroupMemberView, "key" | "me" | "nick">[] };

/**
 * Who wrote (or reacted to) a group's message: a member by the roster's name; an author no longer in the roster
 * (removed, or back with a new member key) by the name the group knew them by, else by their key. A name another
 * member shows too is told apart by the end of its key, a member's always and a former member's in a community
 * (`formerName`).
 */
export const authorName = (group: FormerNamesOf & { formerNames?: GroupView["formerNames"] }, key: string, t: Translate = english) => {
  const member = group.members.find(m => m.key === key);
  if (member) return member.me ? memberName(member, t) : othersName(memberName(member, t, sameNamed(group.members)), t);
  const former = group.formerNames?.[key];
  return former ? othersName(formerName(group, key, former), t) : t("group.member.unnamed", { key: key.slice(0, 8) });
};

/** Every member key a group's history has my lines under (shared with the CLI's `group history`). */
export { myGroupKeys } from "@ghostly/browser/shared/groupPayNotes";

/**
 * The members `authorName` reads to name `key`: `key`'s, and every other one whose name could be taken for it (its
 * name's or, out of the roster, its former name's). `authorName` over these names `key` as over the whole roster, so
 * the chat list keeps them, not a community's hundreds of members, of each group on every engine state.
 */
export function authorRoster<M extends Pick<GroupMemberView, "key" | "me" | "nick">>(members: readonly M[], key: string, formerNames?: GroupView["formerNames"]): M[] {
  const author = members.find(m => m.key === key);
  const name = author ? !author.me && author.nick : formerNames?.[key];
  if (!name) return author ? [author] : [];
  const form = knownNameForm(name), myName = myNick();
  return members.filter(m => m.key === key || (m.me ? !!myName && knownNameForm(myName) === form : !!m.nick && knownNameForm(m.nick) === form));
}

/** `sameNameForm` of names already read: `authorRoster` reads a whole roster's on every engine state. */
const nameForms = new Map<string, string>();
function knownNameForm(nick: string): string {
  let form = nameForms.get(nick);
  if (form === undefined) {
    if (nameForms.size >= 10_000) nameForms.clear();
    nameForms.set(nick, form = sameNameForm(nick));
  }
  return form;
}

/**
 * The name `key` went by when it was no longer in the roster. In a community, where anyone with the link comes in, it
 * is told apart by the end of its key where a member there shows it too. A private group's members come in only by
 * the admin's invitation, and one removed and invited again comes back with a new key under the same name: what she
 * wrote before keeps that name as it is.
 */
export function formerName(group: FormerNamesOf, key: string, name: string): string {
  if (group.profile !== "community") return name;
  const form = sameNameForm(name), myName = myNick();
  return group.members.some(m => {
    const nick = m.me ? myName : m.nick;
    return m.key !== key && !!nick && sameNameForm(nick) === form;
  }) ? withKeyEnd(name, key) : name;
}

/**
 * A group without who is typing in it and who is in its call, for what draws neither: the open group's page and its
 * members panel. Both change all the time (each start and stop, each mic toggled), and only the header's typing line
 * (`GroupMembersLine`) and the call's button (`P2PGroupCallHost`) show them. With `useEngineValue`, which compares by
 * content, what reads the group this way is drawn again only when the rest of it changes.
 */
export function withoutTypingOrCall(group: GroupView | undefined): GroupView | undefined {
  if (!group?.typing && !group?.p2pCall) return group;
  const { typing: _typing, p2pCall: _p2pCall, ...rest } = group;
  return rest;
}

/**
 * A member's picture, when this app has one: mine, or what a member who is also a contact sent in our chat (the
 * identity they are shown as wins, as in the chat). Community members are not contacts: they have none here.
 */
export function memberPhoto(
  group: Pick<GroupView, "memberLinks">, member: { key: string; me: boolean }, links: readonly Pick<LinkView, "id" | "peerPubKeyZ32" | "peerAvatar">[] | undefined,
  faceOf: (peerKey: string | undefined) => { photo?: string } | undefined, myAvatar?: string,
): string | undefined {
  if (member.me) return myAvatar || undefined;
  const linkId = Object.keys(group.memberLinks).find(id => group.memberLinks[id] === member.key);
  const link = linkId ? links?.find(l => l.id === linkId) : undefined;
  return link ? faceOf(link.peerPubKeyZ32)?.photo ?? link.peerAvatar : undefined;
}

/** A group's state in a word, where it is not active: the header's line under the name, the members panel. */
export function groupStatusText(status: NonNullable<GroupView["status"]>, t: Translate = english): string {
  if (status === "left") return t("group.status.left");
  if (status === "removed") return t("group.status.removed");
  if (status === "forked") return t("group.status.forked");
  if (status === "lost") return t("group.status.lost");
  return t("group.status.active");
}

/** A member's edge in a few words: reachable over what, or since when not. `since` writes "3 min ago" in the interface's language. */
export function edgeLabel(member: GroupMemberView, now = Date.now(), t: Translate = english, since: (seconds: number, now: number) => string = ago): string {
  if (member.me) return t("group.member.you");
  const edge = member.edge;
  if (edge?.state === "open") return t("group.member.connected", { transport: transportName(edge.transport) });
  // A group past 16 members that runs on hubs: most members are reached through one, not over an edge of mine.
  if (member.viaHub) return t("group.member.viaHub");
  if (!edge) return t("group.member.noConnection");
  if (edge.noSlot) return t("group.member.noSlot");
  // Live before and dropped: the app dials it again by itself (WISP 100 § Background retry), past its first attempt counted.
  const attempt = edge.attempt ?? 0;
  if (edgeReconnects(edge)) return attempt > 1 ? t("group.member.reconnectingAttempt", { attempt }) : t("group.member.reconnecting");
  if (edge.state === "connecting") return t("group.member.connecting");
  const seen = edge.lastSeenAt ? t("group.member.lastSeen", { time: since(edge.lastSeenAt / 1000, now / 1000) }) : t("group.member.notSeen");
  return edge.state === "error" && !edgeWaits(edge) ? t("group.member.issue", { seen }) : t("group.member.unreachable", { seen });
}

/**
 * What carries the group, in a few words: "2 of 3 live over WebRTC", or each transport counted when edges differ
 * ("3 of 4 live · 2 WebRTC, 1 Iroh"). Undefined while nobody else is reachable. `transport`: the one they share.
 */
export function groupTransports(members: GroupMemberView[], t: Translate = english): { line: string; transport?: PairedTransport } | undefined {
  const others = members.filter(m => !m.me), live = others.filter(m => m.edge?.state === "open");
  if (!live.length) return undefined;
  const counts = new Map<PairedTransport, number>();
  for (const m of live) { const kind = m.edge!.transport ?? "webrtc/1"; counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  // With hubs, the members reached through them count as live; the transports are those of my own edges.
  const hubbed = others.filter(m => m.viaHub && m.edge?.state !== "open").length;
  const head = hubbed ? t("group.transports.liveHubs", { live: live.length + hubbed, total: others.length, hubs: hubbed })
    : t("group.transports.live", { live: live.length, total: others.length });
  if (counts.size === 1) { const [transport] = counts.keys(); return { line: t("group.transports.over", { head, transport: transportName(transport) }), transport }; }
  return { line: t("group.transports.mixed", { head, list: listText([...counts].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${n} ${transportName(kind)}`), t) }) };
}

/**
 * An edge down for a reason the app gets past by itself: the relays holding back (their budget, one cooling down) or a
 * session dropped (dialled again). Said as a wait, not red (lib/problemText.ts).
 */
export function edgeWaits(edge: GroupEdgeView | undefined): boolean {
  if (edge?.state !== "error") return false;
  return edge.cause === "session" || (edge.cause === "relays" && relayCause(edge.error ?? "")?.kind === "wait");
}

/** An edge that was live, dropped, and that the app is dialling again by itself (`GroupEdgeView.reconnecting`). */
export function edgeReconnects(edge: GroupEdgeView | undefined): boolean {
  return !!edge?.reconnecting && edge.state !== "open" && !edge.noSlot && (edge.state !== "error" || edgeWaits(edge));
}

/** The dot beside a member: reachable, on its way, failed, or away. */
export const edgeDot = (member: GroupMemberView) => member.me || member.edge?.state === "open" || member.viaHub ? "bg-accent"
  : edgeWaits(member.edge) || edgeReconnects(member.edge) ? "bg-text-muted motion-safe:animate-pulse"
  : member.edge?.state === "error" ? "bg-danger" : member.edge?.state === "connecting" ? "bg-text-muted motion-safe:animate-pulse" : "bg-text-muted/50";

/**
 * An invitation, or a first join through a link, answered from its row: lifted out of folders to stay in sight. A group
 * kept here and knocking to get back in (removed from a community, its link opened again) is the group, not that.
 */
export const invitationRow = (group: Pick<GroupView, "invitation" | "status">): boolean => !!group.invitation && !(group.invitation.viaLink && group.status);

/**
 * How many groups joined by a link may wait to be let in while a link in the app's address still joins one (WISP 902
 * § The group's link): opening a link is not an act of the person's. Join's paste is not held back.
 */
export const LINK_GROUPS_WAITING = 3;

/** The groups joined by a link that are not in yet: knocking, or given up on and kept until deleted. */
export const linkGroupsWaiting = (groups: readonly Pick<GroupView, "id" | "invitation" | "status">[]): string[] =>
  groups.filter(group => group.invitation?.viaLink && !group.status).map(group => group.id);

/** The group a link names (`group1/…`, `group2/…`), or null when it is no group's link. */
export const linkGroupId = (link: string): string | null => decodeGroupEntryLink(link)?.g ?? decodeCommunityLink(link)?.g ?? null;

/** Where a private group lives in the app: by its id. */
export function groupPath(groupId: string): string {
  return `/group/${encodeURIComponent(groupId)}`;
}

/** The group a `/group/…` address points at, or null. */
export function groupRouteId(pathname: string): string | null {
  const match = pathname.match(/^\/group\/([^/]+)\/?$/);
  return match ? decodePart(match[1]) : null;
}

/** When the group last had something unread come: another member's message (an engine without the field: any message). */
export function groupUnreadAt(group: { lastMessageAt: number; lastPeerMessageAt?: number }): number {
  return group.lastPeerMessageAt ?? group.lastMessageAt;
}

/** When this device last looked at the group: anything newer is unread. */
export function groupReadAt(groupId: string): number {
  try { return Number(localStorage.getItem(`${getPrefix()}group_read_${groupId}`) ?? 0) || 0; } catch { return 0; }
}
export function markGroupRead(groupId: string, at = Date.now(), syncCompanion = true): void {
  let prev = 0;
  try { prev = Number(localStorage.getItem(`${getPrefix()}group_read_${groupId}`) ?? 0) || 0; } catch { /* ignore */ }
  const next = Math.max(prev, at);
  try { localStorage.setItem(`${getPrefix()}group_read_${groupId}`, String(next)); } catch { /* private mode: nothing is remembered */ }
  if (syncCompanion && next > prev && engine.state?.companion?.enabled) {
    void engine.call("companionMarkRead", { scope: `group:${groupId}`, upToTimestamp: next }).catch(() => {});
  }
}

/**
 * What this device keeps of a group beside the engine goes with it (left, deleted here, a join called off): what was
 * typed and not sent, the read mark, the mute, the translation choice, the language and the folder, as a chat's go with the chat (storage.ts deleteSession).
 * A community keeps its id, so a draft left behind was in the field again after joining it again. Its notifications go
 * too (the extension's, the Android and Linux apps', the web app's wake-up ones): a tap on one opened a group not there.
 */
export function forgetGroupLocal(groupId: string): void {
  setSessionDraft(`group:${groupId}`, "");
  forgetChatNotices(groupChat(groupId), groupPath(groupId));
  try { localStorage.removeItem(`${getPrefix()}group_read_${groupId}`); } catch { /* storage unavailable */ }
  forgetTranslateSend(groupChat(groupId));
  forgetChatMute(groupChat(groupId));
  forgetChatTranslate(groupChat(groupId));
  forgetSentOriginals(groupChat(groupId));
  forgetChatLanguage(groupChat(groupId));
  setChatFolder(groupChat(groupId), undefined);
  // The message its composer answered, and the one of mine it edited, go with the draft (lib/keptReplies.ts,
  // lib/keptEdits.ts): never a bar over the group joined again.
  forgetKeptReply(groupChat(groupId));
  forgetKeptEdit(groupChat(groupId));
}

/**
 * The address a group's link opens (`group1/…` for a private group, `group2/…` for a community), or "" while it is off.
 * The web app hands out its own; the extension, desktop and Android the public app's (`appLinkOrigin`), which they also accept pasted.
 */
export function groupLinkUrl(group: { entryLink?: string }): string {
  if (!group.entryLink) return "";
  const mesh = decodeGroupEntryLink(group.entryLink);
  if (mesh) return groupEntryUrl(appLinkOrigin(), mesh);
  return decodeCommunityLink(group.entryLink) ? `${appLinkOrigin().replace(/\/+$/, "")}/#/join/${group.entryLink}` : "";
}
