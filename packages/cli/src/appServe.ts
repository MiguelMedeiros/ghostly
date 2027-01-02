import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appCardUrl, appRef, isAppRef, isAppUrl, type AppPermission } from "@ghostly/core";
import { list, node, onlyKeys, state, str, type ApiContext, type Method } from "./apiKit";
import { isAppFetchUrl } from "@ghostly/browser/engine/appFetch";
import { forgetServedApp } from "./appEvents";
import { checkedBundle, revokedDetails, revokedIn } from "./apps";
import { CliError, shownValue } from "./errors";

/*
 * `app serve` (WISP 1200 § A bot on the other side): the apps this profile speaks for, in chats, as a bot. No app runs
 * here: a program of the bot's own speaks the app's messages. An app is served from its signed bundle, checked as a
 * client checks one, and of the permissions its manifest asks, `chat` and `name` are answered on the command line,
 * never by themselves (`internet` and `files` are never granted here; an app that asks one is served without it). The
 * list is kept in the profile folder (`apps.json`); the engine offers apps/1 to contacts only while it holds an app,
 * which it reads when it starts.
 */

/** The permissions a bot can be granted: `internet` and `files` are a page's, and no page runs here. */
const GRANTABLE: readonly AppPermission[] = ["chat", "name"];

export interface ServedApp {
  ref: string;
  title: string;
  version: string;
  sequence: number;
  digest: string;
  /** Where a contact's app fetches the bundle (the app card's `url`), when one is known. */
  url?: string;
  /** What the manifest asks, and what this profile granted of it. */
  permissions: AppPermission[];
  granted: AppPermission[];
  servedAt: number;
  /**
   * The `ghostly-revoke.json` files `app serve` read for this version (beside the bundle file, or beside the URL and
   * its sources, no query): read again by `app served` and `app open`, as a publisher may revoke a served version.
   * Missing on an app served before they were kept.
   */
  revocations?: string[];
}

/**
 * A served app with its publisher's revocation of it since it was served, when there is one, or why that could not be
 * read (`revocationUnknown`).
 */
export type ServedAppNow = ServedApp & ({ revoked?: never; revocationUnknown?: string } | { revoked: true; revokedIn: string; reason?: string });

/**
 * How long `app served` and `app open` wait for the `ghostly-revoke.json` files together: a host that never answers
 * holds a listing or a card this long, not `app serve`'s 60 s.
 */
export const REVOCATIONS_REREAD_MS = 10_000;

/**
 * The publisher's revocation of a served version since it was served, read where `app serve` read it; null when there
 * is none. A list that does not answer, cannot be read or is not a valid list throws, as it stops `app serve`.
 */
const revokedSince = (app: ServedApp) => (app.revocations?.length ? revokedIn(app, app.revocations, REVOCATIONS_REREAD_MS) : Promise.resolve(null));

/** A served app as `app served` lists it: marked when its publisher revoked it since, or when that could not be read. */
export async function servedNow(app: ServedApp): Promise<ServedAppNow> {
  let revoked: Awaited<ReturnType<typeof revokedSince>>;
  try {
    revoked = await revokedSince(app);
  } catch (error) {
    return { ...app, revocationUnknown: error instanceof Error ? error.message : String(error) };
  }
  return revoked ? { ...app, revoked: true, revokedIn: revoked.file, ...(revoked.reason !== undefined && { reason: revoked.reason }) } : app;
}

/**
 * Refuses a served version its publisher revoked: no client would run what it is offered. A list that could not be
 * read stops it too, with that read's error, as it stops `app serve`: the version may be revoked there.
 */
export async function refuseRevoked(app: ServedApp): Promise<void> {
  const revoked = await revokedSince(app);
  if (revoked) throw new CliError("refused", `${app.title} ${app.version} is revoked by its publisher (in ${revoked.file}): app unserve it, or serve a newer version`, revokedDetails(revoked));
}

const servedFile = (dir: string) => join(dir, "apps.json");

/** The apps a profile serves, by its folder: none when the file is missing or not a list of them. */
export function servedApps(dir: string): ServedApp[] {
  try {
    const read = JSON.parse(readFileSync(servedFile(dir), "utf8")) as unknown;
    return Array.isArray(read) ? read.filter((app): app is ServedApp => !!app && typeof app === "object" && isAppRef((app as ServedApp).ref)) : [];
  } catch { return []; }
}

/** Writes of the list by this process: a stamp taken before one never matches one taken after, whatever the clock. */
let writes = 0;

/**
 * What changes whenever `apps.json` does, for a reader that keeps what it learned from the list until then: this
 * process's writes, and the file's inode, size and change times (a one-shot `app serve` writes it from another process).
 * Cheaper than a read: no parse.
 */
export function servedStamp(dir: string): string {
  try {
    const s = statSync(servedFile(dir), { bigint: true });
    return `${writes} ${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
  } catch { return `${writes} none`; }
}

function writeServed(dir: string, apps: ServedApp[]): void {
  const file = servedFile(dir);
  writeFileSync(file + ".tmp", JSON.stringify(apps, null, 2) + "\n", { mode: 0o600 });
  renameSync(file + ".tmp", file);
  writes++;
}

/** A served app by its reference or, when only one has it, its name. */
export function servedApp(apps: readonly ServedApp[], ref: string): ServedApp {
  const matches = apps.filter((a) => a.ref === ref || a.ref.split("/")[1] === ref);
  if (matches.length !== 1) throw new CliError(matches.length ? "bad_request" : "not_found", matches.length ? `${shownValue(ref)} names more than one served app: give its whole reference` : `No served app ${shownValue(ref)}: app serve its bundle first`);
  return matches[0];
}

/** A link a contact's app reads a card's bundle from. */
const readable = (url: string | undefined): url is string => isAppFetchUrl(url) && appCardUrl(url) !== undefined;

/**
 * Whether this profile offers apps/1 now. A daemon read the list when it started, so the first app served waits for a
 * restart, and so does the end of the offer once the last one is unserved. A one-shot runs only while the profile has
 * no daemon (a command goes through the daemon whenever one answers) and offers nothing once it exits: apps/1 is not
 * offered, and there is no daemon to restart (the next one to start reads the list).
 */
const offered = (ctx: ApiContext, apps: ServedApp[]) =>
  ctx.mode === "one-shot" ? { offered: false } : { offered: ctx.runtime.apps, ...(apps.length > 0 !== ctx.runtime.apps && { restart: true }) };

export const APP_SERVE_METHODS: Record<string, Method> = {
  async "app.serve"(ctx, params) {
    // A key it does not take is refused before the bundle is read: `grants` for `grant` was read as no grant at all.
    onlyKeys(params, "app.serve", ["bundle", "grant", "url"]);
    const source = str(params, "bundle", true);
    const grant = list(params, "grant");
    if (grant.includes("internet")) throw new CliError("refused", "internet cannot be granted here: no app's page runs on the CLI, and a bot reaches the network as its own program");
    if (grant.includes("files")) throw new CliError("refused", "files cannot be granted here: no app's page runs on the CLI to ask a person for a file, and a bot reads files as its own program");
    const ungrantable = grant.filter((p) => !(GRANTABLE as readonly string[]).includes(p));
    if (ungrantable.length) throw new CliError("bad_request", `grant takes ${GRANTABLE.join(" or ")}, not ${ungrantable.map((p) => shownValue(p)).join(", ")}`);
    const given = str(params, "url");
    if (given !== undefined && !isAppUrl(given)) throw new CliError("bad_request", "url is where a contact's app reads the bundle: https only, no user or password, jsDelivr only at a full commit");
    if (given !== undefined && /[?#]/.test(given)) throw new CliError("bad_request", "url goes to contacts on the app's card: no query or fragment (a private repository's token rides there); publish the app in a public repository");
    // A contact's app installs a card's app only from the hosts it reads from (isAppFetchUrl), and a card's link has no
    // space or control character (appCardUrl): any other link went on the card, or off it without a word.
    if (given !== undefined && !readable(given)) throw new CliError("bad_request", "url is where a contact's app reads the bundle: raw.githubusercontent.com, or cdn.jsdelivr.net at a full commit, with no port and no space");
    const { bundle, url, revocations } = await checkedBundle(source);
    const m = bundle.manifest;
    if (!m.permissions.includes("chat")) throw new CliError("refused", `${m.title} does not ask for chat: it talks to no contact, so a bot has nothing to speak for it`);
    const extra = grant.filter((p) => !m.permissions.includes(p as AppPermission));
    if (extra.length) throw new CliError("bad_request", `${m.title} does not ask for ${extra.join(" or ")}: grant only what its manifest asks (${m.permissions.join(", ")})`);
    const missing = m.permissions.filter((p) => GRANTABLE.includes(p) && !grant.includes(p));
    if (missing.length)
      throw new CliError("confirm", `${m.title} asks for ${missing.join(" and ")}: serve it with ${missing.map((p) => `--grant ${p}`).join(" ")} to allow that`, { asks: m.permissions, missing });
    const ref = appRef(m.publisher, m.name);
    // The card's link never carries the query of the URL the bundle was read from (a private file's token). Without
    // --url, the first link a contact's app can read from: where the bundle was read, else the manifest's sources.
    const cardUrl = appCardUrl(given ?? [url, ...(m.sources ?? [])].find(readable));
    const app: ServedApp = {
      ref, title: m.title, version: m.version, sequence: m.sequence, digest: bundle.digest, ...(cardUrl !== undefined && { url: cardUrl }),
      permissions: m.permissions, granted: m.permissions.filter((p) => grant.includes(p)), servedAt: Date.now(), revocations,
    };
    const apps = servedApps(ctx.runtime.paths.dir);
    const held = apps.find((a) => a.ref === ref);
    // Rollback, as a client's (WISP 1200 § Updates and rollback): never a lower sequence over a higher one, nor another
    // bundle under the same sequence.
    if (held && app.sequence < held.sequence) throw new CliError("refused", `${m.title} ${held.version} (sequence ${held.sequence}) is served: ${m.version} is older (sequence ${app.sequence}); app unserve it first to go back`);
    if (held && app.sequence === held.sequence && app.digest !== held.digest) throw new CliError("refused", `Another ${m.title} with sequence ${app.sequence} is served (two different versions ${app.sequence} exist); app unserve it first to take this one`);
    const next = [...apps.filter((a) => a.ref !== ref), app].sort((a, b) => (a.ref < b.ref ? -1 : 1));
    writeServed(ctx.runtime.paths.dir, next);
    // An app already open in a chat says `open` again on an update (WISP 1200 § In a chat), so the contact's side
    // learns the new version now and every reconnect re-announces it.
    if (ctx.mode === "daemon" && ctx.runtime.apps && held && held.version !== app.version) {
      for (const link of state(ctx).links) {
        let isOpen = false;
        try { isOpen = node(ctx).appIsOpen({ linkId: link.id, ref }); } catch { /* not a paired chat */ }
        if (isOpen) try { await node(ctx).appOpen({ linkId: link.id, ref, version: app.version }); } catch { /* closed meanwhile */ }
      }
    }
    return { served: app, ...offered(ctx, next) };
  },

  async "app.served"(ctx, params) {
    onlyKeys(params, "app.served", []);
    const apps = servedApps(ctx.runtime.paths.dir);
    return { apps: await Promise.all(apps.map(servedNow)), ...offered(ctx, apps) };
  },

  async "app.unserve"(ctx, params) {
    onlyKeys(params, "app.unserve", ["ref"]);
    const ref = str(params, "ref", true);
    const apps = servedApps(ctx.runtime.paths.dir);
    const app = servedApp(apps, ref);
    const next = apps.filter((a) => a !== app);
    writeServed(ctx.runtime.paths.dir, next);
    // Open in a chat, it stops there too: `app close` no longer names it, and the contact's frames would still come.
    if (ctx.mode === "daemon") {
      forgetServedApp(ctx.hub, app.ref);
      node(ctx).appsCloseOf(app.ref);
    }
    return { unserved: app.ref, apps: next.length, ...offered(ctx, next) };
  },
};
