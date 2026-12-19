import { MAX_GROUP_CALL_SFU } from "@ghostly/core";
import { callNodeProblem } from "../callNode";
import { CliError, shownValue } from "../errors";
import { type Command, groupWait, here, picture, refs, showSecret, secret, cursor, pageLimit, reaction, shownWord, timeout, typingFor, typingKind, typingWords } from "./shared";

const GROUP_PICTURE = "group picture <group> <jpeg> | --clear";
const nameForce = { type: "boolean", description: "Use the name even if it looks like a seed, a key or ecash" } as const;
const forced = (options: Record<string, unknown>) => (options.force === true ? { force: true } : {});
const GROUP_CALL = "group call <group> --sfu <https origin> [--e2ee | --no-e2ee] | --e2ee | --no-e2ee | --clear [--show-secret]";

/** Groups: one entry per command, in alphabetical order (test/commands.test.ts checks). */
export const commands: Record<string, Command> = {
  "group accept": { method: "group.accept", usage: "group accept <group>", summary: "Accept an invitation to a group", args: ["group"], params: (_, { group }) => ({ group }) },
  "group admin": {
    method: "group.admin", usage: "group admin <group> <member> [--show-secret]", summary: "Make a member the admin (admin)", args: ["group", "member"],
    options: showSecret, params: ({ options }, a) => ({ group: a.group, member: a.member, ...secret(options) }),
  },
  "group auto": {
    method: "group.auto", usage: "group auto [on|off] [--from <chat>]...", summary: "Accept group invitations by themselves, only from the chats named (kept in the profile; the daemon accepts)",
    args: ["mode...?"], options: { from: { type: "list", description: "Invitations from this chat: its id, its contact's key or a label given here with chat rename (again for more: a new on replaces the list)" } },
    params: ({ options }, a) => {
      if (a.mode !== undefined && a.mode !== "on" && a.mode !== "off") throw new CliError("usage", `group auto takes on or off, not ${shownValue(a.mode)}: ghostly group auto [on|off] [--from <chat>]...`);
      // Never from anyone: on names its chats. Without on, the chats would be dropped without a word.
      if (a.mode === "on" && options.from === undefined) throw new CliError("usage", "group auto on needs the chats whose invitations it accepts: ghostly group auto on --from <chat>");
      if (a.mode !== "on" && options.from !== undefined) throw new CliError("usage", "--from goes with on: ghostly group auto on --from <chat>");
      refs(options.from, "from", "chat");
      if (a.mode === undefined) return {};
      return a.mode === "on" ? { on: true, from: options.from } : { on: false };
    },
  },
  "group call": {
    method: "group.call", usage: GROUP_CALL,
    summary: "Name the node a community group's calls go through, turn sealed call media on or off, or --clear (admin)", args: ["group"],
    options: {
      ...showSecret, sfu: { type: "string", description: "The node's https origin, e.g. https://call.example.com" },
      e2ee: { type: "boolean", eitherWay: true, description: "Seal the call media end to end (--no-e2ee: off); left out, the group keeps what it had" },
      clear: { type: "boolean", description: "The group has no calls" },
    },
    params: ({ options }, a) => {
      // Every form the usage line takes: before, only --sfu and --clear, though `--e2ee` alone seals the node set already.
      if (options.sfu === undefined && options.clear !== true && options.e2ee === undefined) throw new CliError("usage", `Missing --sfu, --e2ee, --no-e2ee or --clear: ghostly ${GROUP_CALL}`);
      if (options.sfu !== undefined && options.clear === true) throw new CliError("usage", "--clear removes the call node: not with --sfu");
      if (options.e2ee !== undefined && options.clear === true) throw new CliError("usage", "--clear removes the call node: not with --e2ee or --no-e2ee");
      // A value that is no https origin, or one past the limit, is wrong whatever the profile holds: said here, before
      // the profile opens. Before: bad_request (exit 1) once the group was found, after not_found (exit 3) for a group
      // not there. An origin in another spelling is told by the API, whose answer names the group. The value is not
      // repeated here.
      const wrong = typeof options.sfu === "string" ? callNodeProblem(options.sfu) : undefined;
      if (wrong?.problem === "origin") throw new CliError("usage", "--sfu takes the call node's https origin, like https://call.example.com");
      if (wrong?.problem === "long") throw new CliError("usage", `--sfu is too long: a call node is an https origin of at most ${MAX_GROUP_CALL_SFU} characters`);
      return { group: a.group, ...(options.clear === true ? { clear: true } : options.sfu !== undefined ? { sfu: options.sfu } : {}), ...(options.e2ee !== undefined && { e2ee: options.e2ee === true }), ...secret(options) };
    },
  },
  "group create": {
    method: "group.create", usage: "group create <name...> [--mesh] [--force]", summary: "A community (anyone who has its link can join) or, with --mesh, a private group of up to 32",
    args: ["name..."], options: { mesh: { type: "boolean", description: "A private mesh of contacts instead of a community" }, force: nameForce },
    params: ({ options }, { name }) => ({ name: shownWord(name!, "<name>"), profile: options.mesh ? "mesh" : "community", ...forced(options) }),
  },
  "group decline": { method: "group.decline", usage: "group decline <group>", summary: "Decline an invitation to a group", args: ["group"], params: (_, { group }) => ({ group }) },
  "group forget": {
    method: "group.forget", usage: "group forget <group> --yes [--force]", summary: "Leave and delete a group's history here; refused while a message you deleted for everyone has not reached the members yet, unless --force", args: ["group"],
    options: { yes: { type: "boolean", description: "Confirm" }, force: { type: "boolean", description: "Forget it even if a message you deleted for everyone has not reached the members yet" } },
    params: ({ options }, { group }) => ({ group, yes: options.yes === true, force: options.force === true }),
  },
  "group history": {
    method: "group.history", usage: "group history <group> [--limit n] [--before id|ms] [--after id|ms]", summary: "A group's messages (a page)", args: ["group"],
    options: { limit: { type: "number", description: "Messages per page (default 50)" }, before: { type: "string", description: "Only before this message id or timestamp" }, after: { type: "string", description: "Only after this message id or timestamp" } },
    params: ({ options }, { group }) => ({ group, limit: pageLimit(options), before: cursor(options.before, "before"), after: cursor(options.after, "after") }),
  },
  "group hub": {
    method: "group.hub", usage: "group hub <group> <member> [--pin | --exclude | --auto] [--show-secret]",
    summary: "Pin a member as a hub of a private group past 16 members, exclude one, or leave it to their app (admin)", args: ["group", "member"],
    options: { ...showSecret, pin: { type: "boolean", description: "Always a hub while online" }, exclude: { type: "boolean", description: "Never a hub" }, auto: { type: "boolean", description: "A hub if their app stays online (the default)" } },
    params: ({ options }, a) => {
      const roles = (["pin", "exclude", "auto"] as const).filter((role) => options[role] === true);
      if (roles.length > 1) throw new CliError("usage", "--pin, --exclude or --auto: one of them");
      return { group: a.group, member: a.member, role: roles[0] ?? "auto", ...secret(options) };
    },
  },
  "group invite": {
    method: "group.invite", usage: "group invite <group> <chat> [--show-secret]", summary: "Invite a contact into a group you administer", args: ["group", "chat"],
    options: showSecret, params: ({ options }, a) => ({ group: a.group, chat: a.chat, ...secret(options) }),
  },
  "group join": { method: "group.join", usage: "group join [<link> | -]", summary: "Join a group by its link; the link on stdin keeps it out of ps (without a daemon it waits up to 60 s to be let in)", args: ["link?"], params: (_, { link }) => ({ link }) },
  "group leave": {
    method: "group.leave", usage: "group leave <group> --yes [--force]", summary: "Leave a group; its history and files go from this device; refused while a message you deleted for everyone has not reached the members yet, unless --force", args: ["group"],
    options: { yes: { type: "boolean", description: "Confirm" }, force: { type: "boolean", description: "Leave even if a message you deleted for everyone has not reached the members yet" } },
    params: ({ options }, { group }) => ({ group, yes: options.yes === true, force: options.force === true }),
  },
  "group link": {
    method: "group.link", usage: "group link <group> [--off] [--reset] [--wait none|sent] [--timeout s]", summary: "Print the group's link (anyone who has it can join), turning a private group's on; --reset: a new one, the old one stops working (a community's link that is off: on again); --off", args: ["group"],
    options: { off: { type: "boolean", description: "Turn the link off" }, reset: { type: "boolean", description: "Replace it: the old link stops working" },
      wait: { ...groupWait.wait, description: "With --reset or --off in a community, none or sent: until an edge took the change, as the members still let people in with the old link until then (default: none with a daemon, sent without)" }, timeout: groupWait.timeout },
    params: ({ options }, a) => {
      if (options.off === true && options.reset === true) throw new CliError("usage", "--off turns the link off: not with --reset");
      // `on` only with --off: left out, a community's link the admin turned off stays off (groupAdmin.ts).
      return { group: a.group, ...(options.off === true ? { on: false } : {}), reset: options.reset === true, wait: options.wait, timeout: timeout(options) };
    },
  },
  "group list": { method: "group.list", usage: "group list [--show-secret]", summary: "Groups, invitations and auto-join", options: showSecret, params: ({ options }) => secret(options) },
  "group picture": {
    method: "group.picture", usage: GROUP_PICTURE, summary: "Set or clear the group's picture (admin; a square JPEG)", args: ["group", "path...?"],
    options: { clear: { type: "boolean", description: "Remove the picture" } },
    params: ({ options }, a) => {
      if (!a.path && options.clear !== true) throw new CliError("usage", `Missing <jpeg>: ghostly ${GROUP_PICTURE}`);
      if (a.path && options.clear === true) throw new CliError("usage", "--clear removes the picture: not with a <jpeg>");
      return { group: a.group, path: picture(here(a.path || undefined)), clear: options.clear === true };
    },
  },
  "group react": {
    method: "group.react", usage: "group react <group> <message> <emoji> [--remove] [--wait none|sent] [--timeout s]", summary: "React to a group's message with one emoji; --remove takes yours back",
    args: ["group", "message", "emoji...?"],
    options: {
      remove: { type: "boolean", description: "Take your reaction back" },
      wait: { ...groupWait.wait, description: "none or sent: until an edge took it (default: none with a daemon, sent without)" }, timeout: groupWait.timeout,
    },
    params: ({ options }, a) => ({ group: a.group, message: a.message, emoji: reaction(options, a.emoji), remove: options.remove === true, wait: options.wait, timeout: timeout(options) }),
  },
  "group remove": {
    method: "group.remove", usage: "group remove <group> <member> [--show-secret]", summary: "Remove a member (admin)", args: ["group", "member"],
    options: showSecret, params: ({ options }, a) => ({ group: a.group, member: a.member, ...secret(options) }),
  },
  "group rename": {
    method: "group.rename", usage: "group rename <group> <name...> [--force] [--wait none|sent] [--timeout s] [--show-secret]", summary: "Rename the group (admin; the picture stays)", args: ["group", "name..."],
    options: {
      ...showSecret, force: nameForce,
      wait: { ...groupWait.wait, description: "none or sent: until a member's edge took it, in a private group (default: none with a daemon, sent without)" }, timeout: groupWait.timeout,
    },
    params: ({ options }, a) => ({ group: a.group, name: shownWord(a.name!, "<name>"), ...forced(options), ...secret(options), wait: options.wait, timeout: timeout(options) }),
  },
  "group rotate": {
    method: "group.rotate", usage: "group rotate <group> [--show-secret]", summary: "A fresh group secret, members unchanged (admin)", args: ["group"],
    options: showSecret, params: ({ options }, a) => ({ group: a.group, ...secret(options) }),
  },
  "group show": {
    method: "group.get", usage: "group show <group> [--show-secret]", summary: "A group and its members (its entry link only with --show-secret)", args: ["group"],
    options: showSecret, params: ({ options }, { group }) => ({ group, ...secret(options) }),
  },
  "group typing": {
    method: "group.typing", usage: "group typing <group> [--kind typing|recording|thinking] [--status \"<text>\"] [--for s] [--stop]",
    summary: "Show the members you are writing, recording or thinking (private groups; it fades after 6 s unless said again, or kept with --for; a send or --stop ends it)", args: ["group"],
    options: {
      stop: { type: "boolean", description: "Say you stopped" },
      kind: typingKind,
      status: { type: "string", description: "A short line shown instead, e.g. \"Reading the thread…\" (40 characters, no links)" },
      for: { type: "number", description: "Keep saying it for this many seconds (up to 600), until a send or --stop" },
    },
    params: ({ options }, { group }) => ({ group, stop: options.stop === true, ...typingWords(options), for: typingFor(options) }),
  },
};
