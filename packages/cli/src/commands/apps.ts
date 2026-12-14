import { CliError, shownValue } from "../errors";
import { fileHere, here, localStat, readInput, type Command } from "./shared";

/**
 * `app serve --grant`: chat or name (appServe.ts's GRANTABLE), or internet and files, which the method refuses with
 * why. Another word is a usage error (exit 2) naming the flag before the profile opens: before, the method answered it
 * once the profile was open (`bad_request`, exit 1), as "grant takes chat or name".
 */
function grants(values: unknown): void {
  if (!Array.isArray(values)) return;
  const other = values.filter((value) => !["chat", "name", "internet", "files"].includes(value));
  if (other.length) throw new CliError("usage", `--grant takes chat or name, not ${other.map((value) => shownValue(value)).join(", ")}`);
}

/** The key file a command signs with: always named, never a default, never on the command line itself. */
function keyFile(value: unknown, usage: string): string {
  if (typeof value !== "string" || !value) throw new CliError("usage", `--key <file> is needed: ghostly ${usage}`);
  return fileHere(value)!;
}

/**
 * `app serve`'s bundle file, in the API's words (apps.ts) when it is not there or a folder: said before the profile
 * opens. Before, a one-shot went online first (about 12 s with no daemon) to say the file was not there.
 */
function bundleFile(path: string): string {
  if (localStat(path).isDirectory()) throw new CliError("bad_request", `${path} is a folder: name a .ghostlyapp file`);
  return path;
}

const APP_SEND = "app send <chat> <ref|name> <json|->";

/** `app send`'s message: JSON on the command line, or `-` for stdin. */
function appData(value: string | undefined): unknown {
  if (value === undefined) throw new CliError("usage", `The message is needed, as JSON or - for stdin: ghostly ${APP_SEND}`);
  const text = value.trim() === "-" ? readInput(0) : value;
  try { return JSON.parse(text) as unknown; } catch { throw new CliError("usage", "The message is not valid JSON: quote it for the shell, like '{\"k\":\"move\"}', or pass - and write it on stdin"); }
}

const key = { type: "string", description: "The key file (made, owner-only, when it is missing)" } as const;

/**
 * The publisher tools of WISP 1200 (Apps · Publishing): they run here, on files, with no profile or daemon. And the
 * apps a profile serves as a bot (`app serve`, `app served`, `app unserve`), which are the profile's. One entry per
 * command, in alphabetical order (test/commands.test.ts checks).
 */
export const commands: Record<string, Command> = {
  "app close": {
    method: "app.close", usage: "app close <chat> <ref|name>",
    summary: "Close a served app in a chat: the contact's app hears it ended",
    args: ["chat", "ref"],
    params: (_, a) => ({ chat: a.chat, ref: a.ref }),
  },
  "app init": {
    method: "app.init", usage: "app init <dir> [--name <name>] [--title <title>] [--force]",
    summary: "Start an app (WISP 1200): a small working one in <dir>, its ghostly-app.json, an index.html that says hello to the contact and a README, ready for app publish",
    args: ["dir"],
    options: {
      name: { type: "string", description: "The app's name, lowercase letters, digits and hyphens (default: the folder's)" },
      title: { type: "string", description: "The title people see, up to 40 characters (default: from the name)" },
      force: { type: "boolean", description: "Replace the three files when they are there" },
    },
    run: async ({ options }, a) => (await import("../apps")).initApp(a.dir!, { name: options.name as string | undefined, title: options.title as string | undefined, force: options.force === true }),
  },
  "app open": {
    method: "app.open", usage: "app open <chat> <ref|name> [--no-card]",
    summary: "Open a served app in a chat, as a bot (needs the daemon): the contact gets the app's card, unless their app is open there already, and the two sides can talk once both opened it",
    args: ["chat", "ref"],
    options: { "no-card": { type: "boolean", description: "Send no app card, only say the app is open" } },
    params: ({ options }, a) => ({ chat: a.chat, ref: a.ref, noCard: options["no-card"] === true }),
  },
  "app publish": {
    method: "app.publish", usage: "app publish <dir> --key <file> [--out <file>] [--sequence n]",
    summary: "Bundle and sign an app (WISP 1200): <dir>/ghostly-app.json and every other file in <dir> become one .ghostlyapp, its sequence one more than the bundle at --out (default <dir>/app.ghostlyapp)",
    args: ["dir"],
    options: {
      key: { ...key, description: "The publisher key file (made, owner-only, on first use; back it up)" },
      out: { type: "string", description: "Where the bundle goes (default <dir>/app.ghostlyapp); the bundle there is the version this one follows" },
      sequence: { type: "number", description: "This version's sequence, higher than the bundle at --out's (default: one more than it)" },
    },
    run: async ({ options }, a) => (await import("../apps")).publishApp(a.dir!, keyFile(options.key, "app publish <dir> --key <file> [--out <file>] [--sequence n]"), fileHere(options.out), options.sequence as number | undefined, options.home as string | undefined),
  },
  "app revoke": {
    method: "app.revoke", usage: "app revoke <dir> --key <file> (--digest <digest>... | --up-to <sequence>) [--reason <text>] [--bundle <file>] [--force]",
    summary: "Revoke versions of your app (WISP 1200 · Revocation): a ghostly-revoke/1 statement signed with its publisher key, added to the ghostly-revoke.json beside the bundle (<dir>/app.ghostlyapp, or --bundle)",
    args: ["dir"],
    options: {
      key: { type: "string", description: "The app's publisher key file (never made here)" },
      digest: { type: "list", description: "A version's digest, base64url as app verify prints it (again for each, up to 64)" },
      "up-to": { type: "number", description: "Every version with this sequence or a lower one" },
      reason: { type: "string", description: "Why, one line of up to 200 characters, shown to people" },
      bundle: { type: "string", description: "The bundle naming the app (default <dir>/app.ghostlyapp)" },
      force: { type: "boolean", description: "Allow --up-to past the bundle's own sequence (versions published from elsewhere), and a --reason that looks like a seed, a key or ecash" },
    },
    run: async ({ options }, a) => (await import("../apps")).revokeApp(a.dir!, keyFile(options.key, "app revoke <dir> --key <file> (--digest <digest>... | --up-to <sequence>) [--reason <text>] [--bundle <file>] [--force]"), {
      digests: options.digest as string[] | undefined, upTo: options["up-to"] as number | undefined,
      reason: options.reason as string | undefined, bundle: here(options.bundle), force: options.force === true,
    }),
  },
  "app send": {
    method: "app.send", usage: APP_SEND,
    summary: "Send one message of a served app's own protocol to the contact's app (needs the daemon, and both sides open): any JSON value up to 32 KiB, or - to read it from stdin; live only, never kept for later",
    args: ["chat", "ref", "data..."],
    params: (_, a) => ({ chat: a.chat, ref: a.ref, data: appData(a.data) }),
  },
  "app serve": {
    method: "app.serve", usage: "app serve <bundle|url> --grant chat [--grant name] [--url <url>]",
    summary: "Serve an app as a bot (WISP 1200): its signed .ghostlyapp is checked as a client would, and the profile speaks the app's messages in chats itself; of what the app asks, chat and name each need their --grant; internet and files are never granted here (no app's page runs on the CLI)",
    args: ["bundle"],
    options: {
      grant: { type: "list", description: "A permission the app asks and you allow: chat (talk to the contact's app) or name (your name in that chat); again for each" },
      url: { type: "string", description: "Where a contact's app reads the bundle, for the card (raw.githubusercontent.com, or cdn.jsdelivr.net at a commit; default: the first of those it was served from or its manifest names)" },
    },
    params: ({ options }, a) => {
      grants(options.grant);
      return { bundle: /^[a-z][a-z0-9+.-]*:\/\//i.test(a.bundle ?? "") ? a.bundle : bundleFile(here(a.bundle)!), grant: options.grant, url: options.url };
    },
  },
  "app served": {
    method: "app.served", usage: "app served",
    summary: "The apps this profile serves as a bot, and whether apps/1 is offered to contacts now",
  },
  "app unserve": {
    method: "app.unserve", usage: "app unserve <ref|name>",
    summary: "Stop serving an app, by its reference or its name",
    args: ["ref"],
    params: (_, a) => ({ ref: a.ref }),
  },
  "app verify": {
    method: "app.verify", usage: "app verify <bundle|url>",
    summary: "Check a .ghostlyapp as a client would, from a file or an https URL: its manifest and digest, or refused (exit 1) with the reason, revoked when the ghostly-revoke.json beside it (for a URL, or beside one of its sources) revokes this version",
    args: ["bundle"],
    run: async (_, a) => (await import("../apps")).verifyApp(a.bundle!),
  },
  "store sign": {
    method: "store.sign", usage: "store sign <index> --key <file> [--out <dir>]",
    summary: "Sign a store index (WISP 1200 · Stores): writes ghostly-store.json, canonical, and ghostly-store.sig beside it or in --out",
    args: ["index"],
    options: {
      key: { ...key, description: "The store key file (made, owner-only, when it is missing, the index names no key and no signed index is in the output folder; keep it offline)" },
      out: { type: "string", description: "The folder to write ghostly-store.json and ghostly-store.sig in (default: the index's)" },
    },
    run: async ({ options }, a) => (await import("../apps")).signStore(a.index!, keyFile(options.key, "store sign <index> --key <file> [--out <dir>]"), here(options.out)),
  },
};
