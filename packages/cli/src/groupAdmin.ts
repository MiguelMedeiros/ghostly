import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_AVATAR_LENGTH, MAX_AVATAR_SIDE, MAX_GROUP_CALL_SFU, NO_PICTURE_METADATA, sanitizeAvatar, stripPictureMetadata } from "@ghostly/core";
import type { GroupView } from "@ghostly/browser/shared/types";
import { bool, contactKeyOf, groupById, groupCalled, groupNameOf, groupOf, node, nobodyJoined, notInYet, num, oneOf, ownChatOf, settingsOf, str, type ApiContext, type Lookup, type Method, type Params } from "./apiKit";
import { callNodeProblem } from "./callNode";
import { CliError, localFileError, shownRelay, shownValue } from "./errors";
import { shellWord } from "./shellWord";
import { guardText } from "./secretGuard";
import { groupJson } from "./views";
import { outOf, waitForGroupChange, waitForLinkTaken } from "./waits";

/**
 * Group administration and pictures (WISP 1100, phase 3): what the app's group menu and profile screen do. The
 * engine enforces who may do what (the admin); these check the arguments and name members.
 */

/**
 * A member by key, unique key prefix or name; never this profile itself (`myName`: its name, which its own row lacks).
 * A whole key is that member, whatever another member calls itself; a prefix and a name stand side by side (two
 * members is an error, not a guess). For a grant (`byKeyOnly`: admin, a pinned hub) a member found only by the name it
 * gave itself is refused, with its key: another member could call itself that name while the one meant is away, as
 * `findOwnNamedChat` refuses a contact's own name. `groupRef`: the group as the command named it, for the hint.
 */
export function findMember(group: GroupView, ref: string, myName?: string, byKeyOnly = false, groupRef?: string) {
  const lower = ref.toLowerCase();
  // A ref shaped as a key (a line break, a space or capitals left on it too) is only ever that key, never a name.
  const asKey = contactKeyOf(ref);
  if (asKey !== undefined) {
    const member = group.members.find((m) => !m.me && m.key === asKey);
    if (member) return member;
    throw noMember(group, asKey, myName, groupRef);
  }
  const others = group.members.filter((m) => !m.me);
  const byKey = others.filter((m) => m.key === ref);
  const matches = byKey.length ? byKey : others.filter((m) => m.key.startsWith(ref) || m.nick?.trim().toLowerCase() === lower);
  if (matches.length === 1) {
    if (byKeyOnly && !matches[0].key.startsWith(ref)) {
      throw new CliError("bad_request", `${shownValue(ref)} names a member only by the name it gave itself: use its key`, { member: matches[0].key, name: matches[0].nick ?? null });
    }
    return matches[0];
  }
  throw matches.length ? moreThanOneMember(group, ref, matches, groupRef) : noMember(group, ref, myName, groupRef);
}

/** How many of the members a ref names the words list (all of them are in `details.matches`). */
const SHOWN_MATCHES = 5;

/**
 * Where a group's members and their keys are listed: `ghostly group show <group>`, with the group as the command named
 * it (`groupRef`, as `joined` says it), else by its id. Never by its name alone: the inviter picks it, so another group
 * may have it too, and `group show Tea` then answers that "Tea" names more than one group.
 */
const memberList = (group: GroupView, groupRef?: string) => `ghostly group show ${shellWord(groupRef ?? group.id, group.id)}`;

/**
 * A ref more than one member answers to (two members who call themselves "Bia", a prefix of two keys): refused as a
 * ref that names more than one chat or group is, with each one's key and name in `details.matches`. The words name
 * them too, by name and key prefix, and where their keys are listed: before, it was only "names more than one
 * member", and a person or a bot had to guess that a key is taken and go find it.
 */
export function moreThanOneMember(group: GroupView, ref: string, matches: readonly GroupView["members"][number][], groupRef?: string): CliError {
  const shown = matches.slice(0, SHOWN_MATCHES).map((m) => `${m.nick?.trim() || "no name"} (${m.key.slice(0, 8)}…)`).join(", ");
  const more = matches.length > SHOWN_MATCHES ? ` and ${matches.length - SHOWN_MATCHES} more` : "";
  return new CliError("bad_request", `${shownValue(ref)} names more than one member of ${group.name}: ${shown}${more}. Use its key (${memberList(group, groupRef)})`, {
    matches: matches.map((m) => ({ key: m.key, name: m.nick?.trim() || null })),
  });
}

/**
 * A ref no other member answers to. When it is this profile's own key (or a prefix of it), or its own name, it says
 * so: "No member" read as if this profile were not in the group. Otherwise it says where the members are listed, as
 * `No group "x" (ghostly group list)` does.
 */
export function noMember(group: GroupView, ref: string, myName?: string, groupRef?: string): CliError {
  const mine = !!myName?.trim() && myName.trim().toLowerCase() === ref.toLowerCase();
  if (mine || group.members.some((m) => m.me && m.key.startsWith(ref))) return new CliError("bad_request", `${shownValue(ref)} is you: name another member of ${group.name}`);
  return new CliError("not_found", `No member ${shownValue(ref)} in ${group.name} (${memberList(group, groupRef)})`);
}

/**
 * A picture as Ghostly sends it: a square JPEG data URL, checked as a contact would check it. The app scales and
 * crops any image to 128×128; here the file must already be a JPEG within the bounds (no image library on Node).
 * It goes without its metadata (where it was taken, the device, the time), as the app's re-encoded one does; a
 * picture whose metadata cannot be removed is refused, never sent as it was.
 */
export async function pictureFrom(path: string): Promise<string> {
  let bytes: Buffer;
  // A folder or a file this user may not read is named as such, not "No file" for a path that is there.
  try { bytes = await readFile(resolve(path)); } catch (error) { throw localFileError(error, path) ?? new CliError("not_found", `No file ${path}`); }
  let parts: Uint8Array[] | undefined;
  try {
    // Told apart by its bytes, not a type: a file that is no picture at all stays the bad_request below.
    parts = stripPictureMetadata(bytes, "application/octet-stream");
  } catch (error) {
    if (error instanceof Error && error.message === NO_PICTURE_METADATA) throw new CliError("refused", NO_PICTURE_METADATA);
    throw error;
  }
  const url = `data:image/jpeg;base64,${(parts ? Buffer.concat(parts) : bytes).toString("base64")}`;
  const checked = sanitizeAvatar(url);
  const bounds = `a JPEG of at most ${MAX_AVATAR_SIDE}×${MAX_AVATAR_SIDE} px and about ${Math.floor(MAX_AVATAR_LENGTH * 0.74 / 1000)} KB (128×128 is what the app sends)`;
  // A PNG, even 1×1, is not too big: resizing it would not help.
  if (!checked && !(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new CliError("bad_request", `${path} is not a JPEG: convert it to ${bounds}`);
  if (!checked) throw new CliError("bad_request", `A picture is ${bounds}: resize it first`);
  return checked;
}

/** The picture `params` names, checked as a contact would (`pictureFrom`), or null for `clear`; also run before a one-shot's chats start (`pictureShape`). */
async function picture(params: Params): Promise<string | null> {
  // Refused as the command line refuses `--clear` with a <jpeg>: before, `clear` won and the picture went, exit 0.
  if (bool(params, "clear") && str(params, "path") !== undefined) throw new CliError("bad_request", "clear removes the picture: not with path");
  if (bool(params, "clear")) return null;
  return pictureFrom(str(params, "path", true));
}

/** A path under /dev or /proc: `/dev/stdin`, `/dev/fd/N`, `/proc/self/fd/N`, whatever file they stand for. */
const SPECIAL_FILES = /^\/(dev|proc)\//;

/**
 * `profile.picture`'s check before a one-shot's chats start (api.ts `refuseBeforeStart`). A pipe or a device
 * (`/dev/stdin`, `<(curl …)`) can be read only once, so it is left to the handler, which reads it then. So is any path
 * under /dev or /proc, by its name and where it leads: `/dev/stdin < me.jpg` is a regular file to `stat`, but macOS
 * opens `/dev/fd/0` again at the offset the first read left, its end.
 */
export async function pictureShape(params: Params): Promise<void> {
  const path = params.path;
  if (typeof path === "string" && !bool(params, "clear")) {
    const full = resolve(path);
    if (SPECIAL_FILES.test(full)) return;
    const real = await realpath(full).catch(() => null);
    if (real && SPECIAL_FILES.test(real)) return;
    const kind = await stat(full).catch(() => null);
    if (kind && (kind.isFIFO() || kind.isCharacterDevice() || kind.isSocket())) return;
  }
  await picture(params);
}

/**
 * The node a group's calls go through (WISP 602): an https origin in its one spelling, refused here before anything is
 * signed. A URL that names an https origin in another spelling (a path, a trailing `/`, capitals, `:443`) is told that
 * origin, and an origin past the limit is told the limit: before, both were told of a path, query or `/` it may not have.
 */
function callNode(raw: string, ref: string, groupId: string): string {
  const wrong = callNodeProblem(raw);
  if (!wrong) return raw;
  // Said without its credentials (`user:password@`, `?token=`) and described when long (agents#8585).
  // An address `shownRelay` cuts (`…`) is described by its length as given, not the cut's.
  const shown = shownRelay(raw);
  const quoted = shown.endsWith("…") && raw.length > 40 ? `(a ${raw.length}-character word)` : shownValue(shown);
  if (wrong.problem === "origin") throw new CliError("bad_request", `${quoted} is not an https origin: a call node is like https://call.example.com`);
  if (wrong.problem === "long") throw new CliError("bad_request", `${quoted} is too long: a call node is an https origin of at most ${MAX_GROUP_CALL_SFU} characters`);
  throw new CliError("bad_request", `${quoted} is not in its one spelling (lower case, no default port, path, query or trailing /): ghostly group call ${shellWord(ref, groupId)} --sfu ${wrong.origin}`);
}

/**
 * A group this profile administers or is in, not only an invitation: before, the engine answered `group rename`,
 * `picture`, `link`, `rotate` and `invite` on an invitation not yet joined with "Group not found" (engine, exit 1),
 * while `group show` listed it, and `remove`/`admin` said "No member" of a member list it had not received yet. Nor one
 * this profile is out of (removed, or left) or whose community let it in and then counted it out (`lost`, while it
 * asks to be let in again): refused with why, as `group send`, `pin` and `group typing` are. Before, a community's
 * engine said "You were removed from this group" in words alone, `engine` (a bot retries it), to all but `link` and
 * `call`, and to all of them for `lost`. `outOf` lets `lost` through for its waits only.
 */
function joined(ctx: ApiContext, params: Params, twin?: string): GroupView {
  const group = groupOf(ctx, params, twin);
  const lost = group.status === "lost" ? group.statusReason ?? "You are not in this group" : null;
  const yet = notInYet(group, str(params, "group", true)) ?? outOf(group) ?? lost;
  if (yet) throw new CliError("refused", yet);
  return group;
}

/**
 * A change only the admin makes, refused to a member who is not, before the member it names is looked up, in the
 * words a private group's engine says it. Before, `group admin <g> Ana` told a plain member to use Ana's key and
 * `group remove <g> <a name nobody has>` that there is no such member, and only the key given did the engine refuse
 * it: a community's in words alone, "Only the admin can do that". A profile out of the group (removed, or the admin of
 * a group that forked: `isAdmin` is false for both) is told why first, as `group call` tells it.
 */
function adminOnly(group: GroupView, refusal: string): void {
  const out = outOf(group);
  if (out) throw new CliError("refused", out);
  if (!group.isAdmin) throw new CliError("refused", refusal);
}

/** The member `params.member` names in `group`, this profile's own name said to be it; by its key only for a grant. */
const member = (ctx: ApiContext, group: GroupView, params: Params, grant = false) => findMember(group, str(params, "member", true), settingsOf(ctx).nick, grant, str(params, "group", true));

/** Where the app opens a group's link, as its Share gives it (WISP 903: `https://…/#/join/group2/…`). */
export const GROUP_LINK_ORIGIN = "https://app.ghostly.tools";

/**
 * A group's link and the address that opens it in the app, as `invite create` answers `invite` and `link`. Only the
 * token (`group2/…`) was given: pasted in a chat it is no link anyone can tap, and the app's own Share link is this one.
 */
export const withUrl = (group: string, link: string | null) => ({ group, link, ...(link && { url: `${GROUP_LINK_ORIGIN}/#/join/${link}` }) });

/** The engine's refusal to make the admin a member who has left (groupCommunity.ts `transferAdmin`). */
const MEMBER_LEFT = "This member has left the group. Make someone else the admin.";

const view = (ctx: ApiContext, id: string, params: Params) => groupJson(groupOf(ctx, { group: id }), bool(params, "showSecret"));

/** A community's hand-over with no edge to a member to carry it (the engine's `makeAdmin`, as its leave). */
const NOBODY_FOR_ADMIN = "Nobody in the group is connected right now to take the hand-over. Try again in a moment.";

/**
 * A community's hand-over nobody was connected to take, said as `group leave` says its own (api.ts `nobodyForLeave`):
 * `unavailable`, a state that changes, with the CLI's next step, as a one-shot has no edge yet when it runs.
 * Undefined for other errors.
 */
function nobodyForAdmin(ctx: ApiContext, group: GroupView, params: Params, key: string, error: unknown): CliError | undefined {
  if (!(error instanceof Error) || error.message !== NOBODY_FOR_ADMIN) return undefined;
  const shown = shellWord(str(params, "group", true), group.id), show = `ghostly group show ${shown} says who is`;
  return new CliError("unavailable", ctx.mode === "one-shot"
    ? `Nobody in ${groupCalled(group)} is connected to take the hand-over, and a command without a daemon has no connection yet: keep this profile online (ghostly daemon --detach), then ghostly group admin ${shown} ${key} once a member is (${show})`
    : `Nobody in ${groupCalled(group)} is connected to take the hand-over: try again when a member is online (${show})`);
}

/** The member `group remove` names, in a group this profile administers: a profile out of it or no admin is refused first. */
function toRemove(ctx: ApiContext, params: Params): { group: GroupView; removed: GroupView["members"][number] } {
  const group = joined(ctx, params);
  adminOnly(group, "Only the admin can change the members of this group");
  return { group, removed: member(ctx, group, params) };
}

/** The member `group admin` hands the role to, by its key, in a group this profile administers, as `toRemove` checks. */
function toGrant(ctx: ApiContext, params: Params): { group: GroupView; chosen: GroupView["members"][number] } {
  const group = joined(ctx, params);
  adminOnly(group, "Only the admin can hand the admin role over");
  return { group, chosen: member(ctx, group, params, true) };
}

/**
 * What a one-shot looks up before any chat starts (api.ts `startOnceFound`): the group, the admin check, and the chat
 * or member each names, in the order its handler makes them. An invitation over a chat nobody joined yet starts nothing
 * (`false`): there is no contact to send it to, and the engine refuses it whatever starts.
 */
export const GROUP_LOOKUPS: Record<string, Lookup> = {
  "group.invite": (ctx, params) => { joined(ctx, params); return !nobodyJoined(ownChatOf(ctx, params)); },
  "group.remove": (ctx, params) => { toRemove(ctx, params); },
  "group.admin": (ctx, params) => { toGrant(ctx, params); },
};

export const GROUP_ADMIN_METHODS: Record<string, Method> = {
  async "group.invite"(ctx, params) {
    const group = joined(ctx, params);
    // The one invited reads the group from then on: a contact's own name or a prefix of its id never names it.
    const link = ownChatOf(ctx, params);
    // A chat whose invite nobody took has no contact to come online: the engine's "Invite them when they are online"
    // sent the admin to wait for nobody. Only that sentence is said again, after the engine's own refusals (a community,
    // a member, managing off, a member already, the cap), which keep their codes.
    await node(ctx).inviteToGroup({ groupId: group.id, linkId: link.id }).catch((error: unknown) => {
      if (!nobodyJoined(link) || !(error instanceof Error) || error.message !== "This contact is not connected right now. Invite them when they are online.") throw error;
      const ref = shellWord(str(params, "chat", true), link.id);
      throw new CliError("unavailable", `Nobody joined chat ${ref} yet: invite them once they take its invite and are online (ghostly chat wait ${ref})`);
    });
    return view(ctx, group.id, params);
  },
  async "group.remove"(ctx, params) {
    const { group, removed } = toRemove(ctx, params);
    await node(ctx).removeGroupMember({ groupId: group.id, key: removed.key });
    // While the link is on, whoever holds it joins (WISP 902 § Entry link), the member just removed too: said as the
    // app's Remove dialog says it.
    const linkOn = !!(groupById(ctx, group.id) ?? group).entryLink;
    return { ...view(ctx, group.id, params),
      ...(linkOn && { warning: `${removed.nick ?? "They"} can still join again with the group's link: ghostly group link ${group.id} --reset gives it a new one and keeps them out` }) };
  },
  async "group.admin"(ctx, params) {
    const { group, chosen } = toGrant(ctx, params);
    // A community member whose signed leave this admin holds (no hub committed it yet) is still listed, and the engine
    // refuses it in words that name nobody: said as a refusal naming the member. Before, `engine`, read as a fault.
    try {
      await node(ctx).makeGroupAdmin({ groupId: group.id, key: chosen.key });
    } catch (error) {
      const nobody = nobodyForAdmin(ctx, group, params, chosen.key, error);
      if (nobody) throw nobody;
      if (!(error instanceof Error) || error.message !== MEMBER_LEFT) throw error;
      throw new CliError("refused", `${chosen.nick?.trim() || "This member"} (${chosen.key.slice(0, 8)}…) has left ${group.name}: make someone else the admin (${memberList(group, str(params, "group", true))})`, { member: chosen.key });
    }
    return view(ctx, group.id, params);
  },
  async "group.hub"(ctx, params) {
    const group = joined(ctx, params);
    // Refused here as `group call` refuses a private group: the engine's refusal came out as `engine`, read as a fault.
    if (group.profile === "community") throw new CliError("refused", `${group.name} is a community: it chooses its hubs by itself; group hub is for a private group past 16 members`);
    adminOnly(group, "Only the admin can choose the group's hubs");
    // Left out is auto; given empty (an unset variable in a script) is refused, never read as left out and so as auto.
    const role = oneOf(params, "role", ["pin", "exclude", "auto"] as const, "auto");
    await node(ctx).setGroupHub({ groupId: group.id, key: member(ctx, group, params, role === "pin").key, role: role === "auto" ? null : role });
    return view(ctx, group.id, params);
  },
  async "group.rename"(ctx, params) {
    const group = joined(ctx, params, "chat rename <chat> <name...>");
    const name = groupNameOf(params);
    // Every member reads it, and a community's anyone who opens its link (docs/CLI.md § Safety).
    guardText(name, bool(params, "force"), "group's name", "rename it");
    const wait = oneOf(params, "wait", ["none", "sent"] as const, ctx.mode === "one-shot" ? "sent" : "none");
    const ms = num(params, "timeout", 30, { min: 1, max: 3600 }) * 1000;
    await node(ctx).renameGroup({ groupId: group.id, name });
    // A private group's members hear it over the edges, which a one-shot opens only now: `wait: sent` (its default) stays
    // until one took it, or it left before any did. A community's hubs carry it.
    if (group.profile !== "mesh") return view(ctx, group.id, params);
    // The name it has already: no new statement goes, so no edge would ever take one, and the wait timed out (exit 4)
    // where a script renaming on every run had its answer at once.
    if (name === group.name) return { ...view(ctx, group.id, params), sent: false, edges: 0, unchanged: true };
    const edges = wait === "sent" ? await waitForGroupChange(ctx, group.id, "meta", ms) : node(ctx).groupChangeTaken({ groupId: group.id, change: "meta" });
    return { ...view(ctx, group.id, params), sent: edges > 0, edges };
  },
  async "group.rotate"(ctx, params) {
    const group = joined(ctx, params);
    adminOnly(group, "Only the admin can renew the group's secret");
    await node(ctx).rotateGroup({ groupId: group.id });
    return view(ctx, group.id, params);
  },
  async "group.link"(ctx, params) {
    // A member removed (or gone) is refused (`joined`): before, it got the link it held when it was removed, exit 0,
    // though `group show` said link null and the admin may have reset it or turned it off since.
    const group = joined(ctx, params);
    // On unless `on` says otherwise (save a community's link its admin turned off, below); an `on` that is no boolean
    // ("false", 0) is refused, never read as on.
    const on = params.on === undefined || bool(params, "on"), reset = bool(params, "reset");
    if (!on && reset) throw new CliError("bad_request", "on: false turns the link off: not with reset");
    // A community's link replaced or turned off reaches the members as a commit, through an edge: until one takes it they
    // still let people in with the old link. A one-shot waits for that by default (its engine stops when it returns, and
    // the change went nowhere before); `edges`: how many took it so far, `sent`: whether one did.
    const told = group.profile === "community" && (reset || !on);
    const wait = oneOf(params, "wait", ["none", "sent"] as const, ctx.mode === "one-shot" ? "sent" : "none");
    const ms = num(params, "timeout", 30, { min: 1, max: 3600 }) * 1000;
    const taken = async (out: Record<string, unknown>) => {
      if (!told) return out;
      const edges = wait === "sent" ? await waitForLinkTaken(ctx, group.id, out, ms) : node(ctx).groupLinkTaken({ groupId: group.id }) ?? 0;
      return { ...out, sent: edges > 0, edges };
    };
    if (!on) {
      await node(ctx).disableGroupLink({ groupId: group.id });
      return taken({ group: group.id, link: null });
    }
    // A community member asking for a link the admin turned off: the engine's "Only the admin can replace or turn off
    // the group's link" answered what it had not asked. Said as the app says it (`group.link.offMember`).
    if (group.profile === "community" && !group.isAdmin && !group.entryLink && !reset)
      throw new CliError("refused", "The admin turned the link off: nobody can join with it, and the link shared before will not work again. Only the admin can make a new one.");
    // A community's link is on from its creation, so one that is off was turned off: a look at it (`on` left out) made a
    // new link and let people in again, without a word. Only --reset, or `on: true`, turns it on again, as the app's own
    // "Turn on the link" button does. A private group starts with none, and is turned on this way.
    if (group.profile === "community" && group.isAdmin && !group.entryLink && !reset && params.on === undefined)
      throw new CliError("refused", `The link is off: nobody can join with it, and the link shared before will not work again. ghostly group link ${group.id} --reset makes a new one to share (reset: true over the socket)`);
    const { link } = await node(ctx).enableGroupLink({ groupId: group.id, ...(reset ? { reset: true } : {}) });
    return taken(withUrl(group.id, link));
  },
  async "group.picture"(ctx, params) {
    const group = joined(ctx, params);
    await node(ctx).setGroupPicture({ groupId: group.id, picture: await picture(params) });
    return { group: group.id, picture: !bool(params, "clear") };
  },
  async "group.call"(ctx, params) {
    // A profile out of the group (removed, or the admin who left) is told why (`joined`): before, "Only the admin" to them all.
    const group = joined(ctx, params);
    if (group.profile !== "community") throw new CliError("refused", `${group.name} is a private group: only a community group has calls through a node`);
    if (!group.isAdmin) throw new CliError("refused", `Only the admin of ${group.name} sets its call node`);
    const ref = str(params, "group", true), raw = str(params, "sfu");
    const e2ee = params.e2ee === undefined || params.e2ee === null ? undefined : bool(params, "e2ee");
    let sfu: string | null;
    // Refused as the command line refuses them with `--clear`: before, `clear` won and the node went, exit 0.
    if (bool(params, "clear") && raw !== undefined) throw new CliError("bad_request", "clear removes the call node: not with sfu");
    if (bool(params, "clear") && e2ee !== undefined) throw new CliError("bad_request", "clear removes the call node: not with e2ee");
    if (bool(params, "clear")) sfu = null;
    // An empty `--sfu` ("$NODE" unset) is refused with `--e2ee` too: before, it read as no --sfu and signed the old node again.
    else if ((params.sfu !== undefined && params.sfu !== null) || e2ee === undefined) sfu = callNode(str(params, "sfu", true), ref, group.id);
    // `--e2ee` alone turns sealed media on or off for the node the group names already.
    else if (group.call) sfu = group.call.sfu;
    else throw new CliError("refused", `${group.name} has no call node: ghostly group call ${shellWord(ref, group.id)} --sfu <https origin>${e2ee ? " --e2ee" : ""}`);
    await node(ctx).setGroupCall({ groupId: group.id, sfu, ...(sfu !== null && e2ee !== undefined && { e2ee }) });
    return view(ctx, group.id, params);
  },
  async "profile.picture"(ctx, params) {
    const avatar = await picture(params);
    await node(ctx).updateSettings({ settings: { avatar: avatar ?? "" } });
    return { picture: avatar !== null };
  },
};
