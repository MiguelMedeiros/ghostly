import { CliError } from "../errors";
import type { OptionSpec } from "../args";
import { TRANSPORT_NAMES } from "../words";
import { type Command, chatLabel, CONNECT_SECONDS, force, groupWait, cursor, HOLD_MINUTES, inRange, LONG_WAIT_SECONDS, needs, pageLimit, prLinked, quota, reaction, refs, routineFields, routineOptions, runOf, secret, showInvite, taskFields, taskOptions, timeout, translate, typingFor, typingKind, typingWords, usageFields, usageOptions, wait } from "./shared";

const CHAT_VERIFY = "chat verify <chat> --code <code>";
const FORWARD = "forward <chat|group> <message>... --to <chat|group>... [--force] [--wait none|sent] [--timeout s]";

/** `react` and `pin` in a 1:1 chat: until the contact confirmed it, by default without a daemon (the process leaves). */
const confirmWait: Record<string, OptionSpec> = {
  wait: { type: "string", choices: ["none", "confirmed"], description: "none or confirmed: until the contact confirmed it, in a 1:1 chat (default: none with a daemon, confirmed without)" },
  timeout: groupWait.timeout,
};
/** The card commands: in a chat a one-shot stays until the card went out, as `send` (a group has no receipts). */
const ONE_SHOT_DEFAULT = (word: string) => `(default: none with a daemon; without one, ${word} in a chat and none in a group)`;
const cardWait: Record<string, OptionSpec> = {
  wait: { type: "string", choices: ["none", "sent", "delivered"], description: `none, sent or delivered; in a group none or sent: until an edge took it ${ONE_SHOT_DEFAULT("sent")}` },
  timeout: groupWait.timeout,
};
const cardUpdateWait: Record<string, OptionSpec> = {
  wait: { type: "string", choices: ["none", "confirmed", "sent"], description: `none, confirmed (a chat's contact took it) or sent (a group's edge took it) ${ONE_SHOT_DEFAULT("confirmed")}` },
  timeout: groupWait.timeout,
};
const usageWait: Record<string, OptionSpec> = {
  wait: { type: "string", choices: ["none", "sent"], description: `none or sent: until the contact has it in a chat, an edge took it in a group ${ONE_SHOT_DEFAULT("sent")}` },
  timeout: groupWait.timeout,
};
const BUTTON_UPDATE = "button update <chat|group> <message> [--chosen <button>] [--close] [--text <text>] [--force] [--wait none|confirmed|sent] [--timeout s]";
const PIN = "pin <chat|group> <message> | --remove [--wait none|confirmed|sent] [--timeout s]";

/** Invites, chats and messages: one entry per command, in alphabetical order (test/commands.test.ts checks). */
export const commands: Record<string, Command> = {
  "button press": {
    method: "button.press", usage: "button press <chat|group> <message> <button> [--wait none|sent|delivered] [--timeout s]",
    summary: "Press a button of someone else's message, as a tap in the app does (its id from the message's card)",
    args: ["chat", "message", "button"],
    options: {
      wait: { type: "string", choices: ["none", "sent", "delivered"], description: "none, sent (a one-shot's default in a chat) or delivered; a group takes none or sent" },
      timeout: groupWait.timeout,
    },
    params: ({ options }, a) => ({ chat: a.chat, message: a.message, button: a.button, wait: options.wait, timeout: timeout(options) }),
  },
  "button update": {
    method: "button.update", usage: BUTTON_UPDATE,
    summary: "Show the answer on a message's buttons (--chosen), close them, or change its text (the messageId send --button gave)",
    args: ["chat", "message"],
    options: {
      chosen: { type: "string", description: "The button to show as the answer (its id)" },
      close: { type: "boolean", description: "Close the buttons: no more presses" },
      text: { type: "string", description: "A new text for the message (default: the one it has); people see it marked edited" },
      force,
      wait: { type: "string", choices: ["none", "confirmed", "sent"], description: "none (default), confirmed (a chat's contact took it) or sent (a group's edge took it)" },
      timeout: groupWait.timeout,
    },
    params: ({ options }, a) => {
      // Empty (an unset variable in a script), --close closed the buttons with no answer shown: a button not there is exit 3.
      if (options.chosen === "") throw new CliError("usage", "--chosen needs a button id");
      if (!options.chosen && options.close !== true && !options.text) throw new CliError("usage", `Give --chosen, --close or --text: ghostly ${BUTTON_UPDATE}`);
      return { chat: a.chat, message: a.message, chosen: options.chosen, close: options.close === true, text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) };
    },
  },
  "chat connect": {
    method: "chat.connect", usage: "chat connect <chat> [--timeout s]", summary: "Reconnect a chat now (ends a --hold)", args: ["chat"],
    options: { timeout: { type: "number", description: `Seconds to wait for the contact (default and at most ${CONNECT_SECONDS})` } },
    params: ({ options }, { chat }) => ({ chat, timeout: timeout(options, CONNECT_SECONDS) }),
  },
  "chat disconnect": {
    method: "chat.disconnect", usage: "chat disconnect <chat> [--hold <minutes>]", summary: "Close a chat's live session (the contact may redial; --hold keeps it on the DHT that long, 0 ends it)", args: ["chat"],
    options: { hold: { type: "number", description: "Stay off the direct link this many minutes (up to 10080): DHT only, taken back after" } },
    params: ({ options }, { chat }) => ({ chat, hold: inRange(options, "hold", "a number of minutes", 0, HOLD_MINUTES) }),
  },
  "chat history": {
    method: "chat.history", usage: "chat history <chat> [--limit n] [--before id|ms] [--after id|ms] [--translate lang]", summary: "Messages, oldest first (a page)",
    args: ["chat"],
    options: { limit: { type: "number", description: "Messages per page (default 50)" }, before: { type: "string", description: "Only before this message id or timestamp" }, after: { type: "string", description: "Only after this message id or timestamp" }, translate },
    params: ({ options }, { chat }) => ({ chat, limit: pageLimit(options), before: cursor(options.before, "before"), after: cursor(options.after, "after") }),
  },
  "chat list": { method: "chat.list", usage: "chat list [--show-secret]", summary: "Chats, newest first (a pending invite code only with --show-secret)", options: showInvite, params: ({ options }) => secret(options) },
  "chat remove": {
    method: "chat.remove", usage: "chat remove <chat> --yes [--force]", summary: "Delete a chat, its keys and history on this device; refused while a message you deleted for everyone has not reached the contact, unless --force", args: ["chat"],
    options: { yes: { type: "boolean", description: "Confirm" }, force: { type: "boolean", description: "Remove it even if a message you deleted for everyone has not reached the contact yet" } },
    params: ({ options }, { chat }) => ({ chat, yes: options.yes === true, force: options.force === true }),
  },
  "chat rename": { method: "chat.rename", usage: "chat rename <chat> [name...]", summary: "Name a chat on this side (empty: the contact's name)", args: ["chat", "name...?"], params: (_, { chat, name }) => ({ chat, name: chatLabel(name, "<name>") ?? "" }) },
  "chat show": { method: "chat.get", usage: "chat show <chat> [--show-secret]", summary: "One chat and its connection (its pending invite code only with --show-secret)", args: ["chat"], options: showInvite, params: ({ options }, { chat }) => ({ chat, ...secret(options) }) },
  "chat transport": { method: "chat.transport", usage: "chat transport <chat> <auto|dht|webrtc|iroh|hyperdht>", summary: "Choose what carries a chat", args: ["chat", "transport"], words: { transport: Object.keys(TRANSPORT_NAMES) }, params: (_, a) => ({ chat: a.chat, transport: a.transport }) },
  "chat verify": {
    method: "chat.verify", usage: CHAT_VERIFY, summary: "Mark a contact verified after comparing codes", args: ["chat"],
    options: { code: { type: "string", description: "The code the contact reads out: the comparisonCode their chat show prints (spaces or hyphens between its groups, or none)" } }, params: ({ options }, { chat }) => {
      if (typeof options.code !== "string" || !options.code.trim()) throw new CliError("usage", `--code is needed: ghostly ${CHAT_VERIFY}`);
      return { chat, code: options.code };
    },
  },
  "chat wait": {
    method: "chat.wait", usage: "chat wait <chat> [--until live|text|paired] [--timeout s]", summary: "Wait for a chat to reach a state", args: ["chat"],
    options: { until: { type: "string", choices: ["live", "text", "paired"], description: "live (default), text or paired" }, timeout: { type: "number", description: "Seconds (default 60)" } },
    params: ({ options }, { chat }) => ({ chat, until: options.until, timeout: timeout(options, LONG_WAIT_SECONDS) }),
  },
  "contact block": { method: "contact.block", usage: "contact block <chat>", summary: "Block a chat's contact: nothing it sends is kept or rings, in every chat with it; the chats stay", args: ["chat"], params: (_, { chat }) => ({ chat }) },
  "contact blocked": { method: "contact.blocked", usage: "contact blocked", summary: "The contacts blocked here, with their chats" },
  "contact unblock": { method: "contact.unblock", usage: "contact unblock <chat|key>", summary: "Unblock a contact, by one of its chats or its key", args: ["chat"], params: (_, { chat }) => ({ chat }) },
  "forward": {
    method: "chat.forward", usage: FORWARD,
    summary: "Forward messages (texts, files from the bytes here) to up to 5 chats and groups, as new messages of yours",
    args: ["chat", "message..."],
    options: {
      to: { type: "list", description: "A chat or a group to forward to (id, prefix or name; group:<id> for a group; a dash-leading id as it is); up to 5" },
      force: { type: "boolean", description: "Forward even if a text looks like a seed, a key or ecash" },
      wait: { type: "string", choices: ["none", "sent"], description: "none or sent: each text on its way (in a group, taken by an edge), each file's transfer done (default none; without a daemon a group's waits for an edge)" },
      timeout: groupWait.timeout,
    },
    params: ({ options }, a) => {
      if (!Array.isArray(options.to) || !options.to.length) throw new CliError("usage", `Missing --to: ghostly ${FORWARD}`);
      refs(options.to, "to", "chat or group");
      return { chat: a.chat, messages: (a.message ?? "").split(" ").filter(Boolean), to: options.to, force: options.force === true, wait: options.wait, timeout: timeout(options) };
    },
  },
  "invite create": {
    method: "invite.create", usage: "invite create [--label <name>]", summary: "A new chat's ghostly1 invite and its link",
    options: { label: { type: "string", description: "A name for the chat on this side" } },
    params: ({ options }) => ({ label: chatLabel(options.label as string | undefined, "--label") }),
  },
  "invite join": {
    method: "invite.join", usage: "invite join [<invite-or-link> | -] [--label <name>]", summary: "Join a chat from its invite; stdin keeps it out of ps (without a daemon it waits up to 60 s for the inviter)",
    args: ["invite?"], options: { label: { type: "string", description: "A name for the chat on this side" } },
    params: ({ options }, { invite }) => ({ invite, label: chatLabel(options.label as string | undefined, "--label") }),
  },
  "message delete": {
    method: "chat.delete", usage: "message delete <chat|group> <message> [--everyone [--wait none|confirmed|sent] [--timeout s]] [--purge]",
    summary: "Forget a message on this device (the contact keeps theirs; a waiting text of yours is cancelled, or deleted for everyone if a relay may have it); --everyone deletes one of yours, in a chat or a group, from every member's device",
    args: ["chat", "message"],
    options: {
      everyone: { type: "boolean", description: "Delete a message of yours for everyone (a chat or a group)" },
      wait: { type: "string", choices: ["none", "confirmed", "sent"], description: "With --everyone: in a chat none or confirmed, until the contact has it; in a group none or sent, until a member's edge took it (default: none with a daemon, confirmed or sent without)" },
      timeout: wait.timeout,
      purge: { type: "boolean", description: "Take what it said out of the profile's folder now (the store folds at once), not within the hour: for a secret pasted into a chat" },
    },
    params: ({ options }, a) => {
      for (const flag of ["wait", "timeout"]) if (options[flag] !== undefined && options.everyone !== true) throw new CliError("usage", `--${flag} goes with --everyone`);
      return { chat: a.chat, message: a.message, everyone: options.everyone === true, wait: options.wait, timeout: timeout(options), ...(options.purge === true && { purge: true }) };
    },
  },
  "message details": { method: "chat.details", usage: "message details <chat|group> <message>", summary: "How a message travelled", args: ["chat", "message"], params: (_, a) => ({ chat: a.chat, message: a.message }) },
  "message retry": { method: "chat.retry", usage: "message retry <chat> <message>", summary: "Send a failed message again", args: ["chat", "message"], params: (_, a) => ({ chat: a.chat, message: a.message }) },
  "pin": {
    method: "chat.pin", usage: PIN, summary: "Pin a message at the top of a chat or group (one per chat: it replaces the pinned one); --remove unpins",
    args: ["chat", "message...?"],
    options: {
      remove: { type: "boolean", description: "Unpin the chat's pinned message (it names no message)" },
      wait: { type: "string", choices: ["none", "confirmed", "sent"], description: "In a 1:1 chat none or confirmed, until the contact confirmed it; in a group none or sent, until a member's edge took it (default: none with a daemon, confirmed or sent without)" },
      timeout: groupWait.timeout,
    },
    params: ({ options }, a) => {
      // --remove names no message: the chat has one pin. One given beside it was taken and not read, so a script that
      // meant "unpin X" unpinned whatever was pinned: refused. One given as "" (an unset variable in a script) is
      // missing too, as for `react`: before, a one-shot went online to refuse it.
      if (!a.message && options.remove !== true) throw new CliError("usage", `Missing <message>: ghostly ${PIN}`);
      if (a.message?.includes(" ")) throw new CliError("usage", `Too many arguments: ghostly ${PIN}`);
      if (a.message && options.remove === true) throw new CliError("usage", "--remove names no message, it unpins whatever is pinned: ghostly pin <chat|group> --remove");
      return { chat: a.chat, message: a.message, remove: options.remove === true, wait: options.wait, timeout: timeout(options) };
    },
  },
  "react": {
    method: "chat.react", usage: "react <chat> <message> <emoji> [--remove] [--wait none|confirmed] [--timeout s]", summary: "React to a message with one emoji (it replaces yours); --remove takes yours back",
    args: ["chat", "message", "emoji...?"], options: { remove: { type: "boolean", description: "Take your reaction back" }, ...confirmWait },
    params: ({ options }, a) => ({ chat: a.chat, message: a.message, emoji: reaction(options, a.emoji), remove: options.remove === true, wait: options.wait, timeout: timeout(options) }),
  },
  "routine send": {
    method: "routine.send", usage: "routine send <chat|group> --name <name> --schedule \"every day 01:00\" [--cron \"0 1 * * *\"] [--state active|paused] [--next <time>] [--run ok|failed|skipped[:summary]] [--link url]... [--id id] [--text <text>] [--json json|-|file] [--force] [--wait none|sent|delivered] [--timeout s]",
    summary: "Send a routine card (something a bot runs on a schedule: its last run and the next) to a chat or group",
    args: ["chat"],
    options: { id: { type: "string", description: "The routine's id, kept across updates (default: made up)" }, ...routineOptions, ...cardWait },
    params: ({ options }, { chat }) => ({ chat, card: needs(routineFields(options), [["name", "name"], ["schedule", "schedule"]], "routine send <chat|group> --name <name> --schedule \"every day 01:00\""), run: runOf(options.run), text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) }),
  },
  "routine update": {
    method: "routine.update", usage: "routine update <chat|group> <routine> [--run ok|failed|skipped[:summary]] [--next <time>] [--state active|paused] [--name <name>] [--schedule ...] [--cron ...] [--link url]... [--text <text>] [--json json|-|file] [--force] [--wait none|confirmed|sent] [--timeout s]",
    summary: "Update a routine card you sent: record a run, the next one, a pause (at most one update per 2.5 s; sooner ones merge)",
    args: ["chat", "routine"],
    options: { ...routineOptions, ...cardUpdateWait },
    params: ({ options }, a) => ({ chat: a.chat, routine: a.routine, card: routineFields(options), run: runOf(options.run), text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) }),
  },
  "saved add": { method: "saved.add", usage: "saved add <chat|group> <message>", summary: "Save a message on this device, to find it again in `saved list` (nothing is sent)", args: ["chat", "message"], params: (_, a) => ({ chat: a.chat, message: a.message }) },
  "saved list": { method: "saved.list", usage: "saved list", summary: "Saved messages of every chat and group, the last saved first" },
  "saved remove": { method: "saved.remove", usage: "saved remove <chat|group> <message>", summary: "Unsave a message", args: ["chat", "message"], params: (_, a) => ({ chat: a.chat, message: a.message }) },
  "task send": {
    method: "task.send", usage: "task send <chat|group> --title <title> [--status s] [--progress n | --steps a/b] [--step \"...\"] [--item state:text]... [--pr-url url --pr-number n --additions n --deletions n --files n --pr-state s --pr-checks c] [--branch b] [--tag label]... [--parent task] [--link url]... [--id id] [--text <text>] [--json json|-|file] [--force] [--wait none|sent|delivered] [--timeout s]",
    summary: "Send a task card (a bot's work: status, progress, its PR) to a chat or group; prints its id and message",
    args: ["chat"],
    options: { id: { type: "string", description: "The task's id, kept across updates (default: made up)" }, ...taskOptions, ...cardWait },
    params: ({ options }, { chat }) => ({ chat, card: prLinked(needs(taskFields(options), [["title", "title"]], "task send <chat|group> --title <title>"), options, "task send <chat|group> --title <title> --pr-url <url>"), text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) }),
  },
  "task update": {
    method: "task.update", usage: "task update <chat|group> <task> [--title <title>] [--status s] [--progress n | --steps a/b] [--step \"...\"] [--item state:text]... [--pr-url url] [--pr-number n] [--additions n] [--deletions n] [--files n] [--pr-state s] [--pr-checks c] [--branch b] [--tag label]... [--parent task] [--link url]... [--text <text>] [--json json|-|file] [--force] [--wait none|confirmed|sent] [--timeout s]",
    summary: "Update a task card you sent: the fields given, merged over it (at most one update per 2.5 s; sooner ones merge)",
    args: ["chat", "task"],
    options: { ...taskOptions, ...cardUpdateWait },
    params: ({ options }, a) => ({ chat: a.chat, task: a.task, card: taskFields(options), text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) }),
  },
  "typing": {
    method: "chat.typing", usage: "typing <chat> [--kind typing|recording|thinking] [--status \"<text>\"] [--for s] [--stop]",
    summary: "Show the contact you are writing, recording or thinking (live chats; it fades after 6 s unless said again, or kept with --for; a send or --stop ends it)", args: ["chat"],
    options: {
      stop: { type: "boolean", description: "Say you stopped" },
      kind: typingKind,
      status: { type: "string", description: "A short line shown instead, e.g. \"Transcribing your audio…\" (40 characters, no links)" },
      for: { type: "number", description: "Keep saying it for this many seconds (up to 600), until a send or --stop" },
    },
    params: ({ options }, { chat }) => ({ chat, stop: options.stop === true, ...typingWords(options), for: typingFor(options) }),
  },
  "usage send": {
    method: "usage.send", usage: "usage send [<chat|group>] [--all] --left <percent> [--window \"5 h\"] [--resets <time>] [--label Claude] [--account <name>] [--also week=80@<time>]... [--used n --limit n] [--id id] [--text <text>] [--json json|-|file] [--force] [--wait none|sent] [--timeout s]",
    summary: "Say how much of your quota is left (a bot's usage card, one per chat, updated in place); --all for every 1:1 chat",
    args: ["chat?"],
    options: { ...usageOptions, ...usageWait },
    params: ({ options }, { chat }) => {
      if (!chat && options.all !== true) throw new CliError("usage", "Name a chat or group, or give --all: ghostly usage send <chat|--all> --left <percent>");
      if (chat && options.all === true) throw new CliError("usage", "Name a chat or group or give --all, not both: ghostly usage send <chat|--all> --left <percent>");
      return { chat, all: options.all === true, card: quota(usageFields(options), "usage send <chat|--all> --left <percent>"), text: options.text, force: options.force === true, wait: options.wait, timeout: timeout(options) };
    },
  },
};
