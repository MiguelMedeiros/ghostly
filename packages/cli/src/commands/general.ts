import { STATUS_AVAILABILITIES } from "@ghostly/core";
import { STATUS_CARD_LIMITS } from "@ghostly/core/statusCards";
import { CliError, shownValue } from "../errors";
import { checkOwnStatus } from "../ownStatus";
import { type Command, CARD_TIME_FORMS, cardTime, force, here, picture, secret, since, timeout, translate } from "./shared";

/** `--until 30m`, `2h`, `1d`: that long from now. */
const DURATION = /^(\d+)(m|h|d)$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const PROFILE_PICTURE = "profile picture <jpeg> | --clear";

/**
 * `status set --until`: a time to come, as long from now (30m, 2h, 1d) or as a card's time is written (milliseconds or a
 * date, local time when it names no zone), within a year. A time past is refused: the engine would take it as no status.
 * One it cannot read names the three forms, as its help does: `--until 2y` named only milliseconds and dates.
 */
function statusUntil(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const text = String(value).trim(), duration = DURATION.exec(text);
  const ms = duration ? Date.now() + Number(duration[1]) * UNIT_MS[duration[2] as keyof typeof UNIT_MS] : cardTime(text, "until", `30m, 2h or 1d from now (whole minutes, hours or days), milliseconds or a date: ${CARD_TIME_FORMS}`)!;
  if (duration && !(ms <= Date.now() + STATUS_CARD_LIMITS.nextRunMs)) throw new CliError("usage", `--until takes a time within a year from now, not ${shownValue(value)}`);
  if (ms <= Date.now()) throw new CliError("usage", `--until takes a time to come, not ${shownValue(value)}: a status that ended is none`);
  return ms;
}

function companionListOption(values: unknown, flag: string): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  for (const item of values) {
    if (typeof item !== "string" || !item.trim()) throw new CliError("usage", `--${flag} takes a non-empty value`);
  }
  return values as string[];
}

const showCompanionSecret = {
  "show-secret": { type: "boolean", description: "Print the device-set secret (enrolled devices of this profile share it)" },
} as const;

/** The profile's status, companion sync, its picture, the event journal: one entry per command, in alphabetical order (test/commands.test.ts checks). */
export const commands: Record<string, Command> = {
  "companion off": {
    method: "companion.off",
    usage: "companion off",
    summary: "Turn off 24/7 companion sync and close active sibling device channels (buffered deltas and cursors stay on disk)",
  },
  "companion on": {
    method: "companion.on",
    usage: "companion on [--role companion|client] [--device <key>[:<name>]]... [--revoke <device>]... [--secret-file <file|->] [--show-secret]",
    summary: "Enable 24/7 E2E companion buffering and delta sync (WISP 07) for enrolled sibling devices",
    options: {
      role: { type: "string", choices: ["companion", "client"], description: "Role in the profile's device set: companion (default) or client" },
      device: { type: "list", description: "Enroll or update a sibling device: <key>[:<name>] or <role>:<key>[:<name>] (z-base-32 deviceId or base64url key; again for more)" },
      revoke: { type: "list", description: "Revoke an enrolled sibling device immediately (deviceId, key or unique name)" },
      "secret-file": { type: "string", description: "File holding the 32-byte device-set secret (base64url or hex), or - for stdin" },
      ...showCompanionSecret,
    },
    params: ({ options }) => {
      const secretFileRaw = options["secret-file"];
      if (secretFileRaw === "") throw new CliError("usage", "--secret-file takes a file path or - for stdin");
      const secretFile = secretFileRaw === "-" ? "-" : here(secretFileRaw);
      return {
        role: options.role,
        devices: companionListOption(options.device, "device"),
        revoke: companionListOption(options.revoke, "revoke"),
        secretFile,
        ...secret(options),
      };
    },
  },
  "companion status": {
    method: "companion.status",
    usage: "companion status [--show-secret]",
    summary: "Whether 24/7 companion sync is on, this peer's device id, enrolled sibling devices, and per-scope cursors",
    options: showCompanionSecret,
    params: ({ options }) => ({ ...secret(options) }),
  },
  "companion sync": {
    method: "companion.sync",
    usage: "companion sync [<device>] [--scope <scope>]... [--timeout s]",
    summary: "Exchange pending deltas and cursors with enrolled sibling devices (or inspect pending counts when offline)",
    args: ["device?"],
    options: {
      scope: { type: "list", description: "Only sync this scope: chat:<id>, group:<id>, contacts or settings (again for more)" },
      timeout: { type: "number", description: "Seconds to wait for sibling devices to catch up (default 15)" },
    },
    params: ({ options }, a) => ({
      device: a.device,
      scopes: companionListOption(options.scope, "scope"),
      timeout: timeout(options),
    }),
  },
  "events": {
    method: "events.replay", usage: "events [--since seq] [--translate lang]", summary: "Events the journal holds, without following",
    options: { since: { type: "number", description: "Only events after this seq" }, translate }, params: ({ options }) => ({ since: since(options) ?? 0 }),
  },
  "profile picture": {
    method: "profile.picture", usage: PROFILE_PICTURE, summary: "The picture contacts see (a square JPEG, 128 px is what the app sends)", args: ["path...?"],
    options: { clear: { type: "boolean", description: "Remove the picture" } },
    params: ({ options }, a) => {
      if (!a.path && options.clear !== true) throw new CliError("usage", `Missing <jpeg>: ghostly ${PROFILE_PICTURE}`);
      if (a.path && options.clear === true) throw new CliError("usage", "--clear removes the picture: not with a <jpeg>");
      return { path: picture(here(a.path || undefined)), clear: options.clear === true };
    },
  },
  "status": { method: "status", usage: "status", summary: "The profile, its chats and whether a daemon runs it" },
  "status clear": { method: "status.clear", usage: "status clear", summary: "Take back the status contacts see (status set)" },
  "status set": {
    method: "status.set", usage: `status set [text...] [--emoji <emoji>] [--availability ${STATUS_AVAILABILITIES.join("|")}] [--until <time>] [--force]`,
    summary: "The status paired contacts see: a short text, one emoji, available, busy, away or dnd (Do not disturb), until a time; it replaces the one before",
    args: ["text...?"],
    options: {
      emoji: { type: "string", description: "One emoji, shown before the text" },
      availability: { type: "string", choices: STATUS_AVAILABILITIES, description: "available, busy, away or dnd (Do not disturb)" },
      until: { type: "string", description: `When it ends by itself, within a year: 30m, 2h or 1d from now, or milliseconds or a date: ${CARD_TIME_FORMS}` },
      force: { ...force, description: "Set a text that looks like a seed, a key or ecash" },
    },
    // Checked here, before the profile opens, as the engine keeps it: a usage error that names the option.
    params: ({ options }, a) => {
      const input = { text: a.text, emoji: options.emoji as string | undefined, availability: options.availability as string | undefined, until: statusUntil(options.until) };
      const status = checkOwnStatus(input, (field) => (field === "text" ? "<text>" : `--${field}`), "usage");
      return { ...status, ...(options.force === true && { force: true }) };
    },
  },
  "status show": { method: "status.get", usage: "status show", summary: "This profile's status (status set), or null when it has none, and its presence: active while a daemon shows it online (settings set daemonPresence true), else null" },
};
