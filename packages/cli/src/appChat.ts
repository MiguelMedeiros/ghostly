import { APP_DATA_MAX_BYTES, APP_SEND_LIMIT, STATUS_CARD_LIMITS, appCardId, type AppCard, type AppSendError } from "@ghostly/core";
import { bool, chatOf, node, onlyKeys, str, type ApiContext, type Method, type Params } from "./apiKit";
import { peerVersion } from "./appEvents";
import { refuseRevoked, servedApp, servedApps, type ServedApp } from "./appServe";
import { CliError } from "./errors";
import { isLive } from "./views";

/*
 * A served app in a chat (WISP 1200 § A bot on the other side): `app open` says the app is open on this side and, when
 * the contact's app is not open there yet, sends the app's card, as a person's app does when they open one; `app send`
 * is one frame of the app's own protocol to the contact's app, once both opened it; `app close` ends it. What is open is the engine's, in memory: only a daemon holds it, and a restarted one opens again.
 */

/** The chat and the served app a command names, on an engine that speaks apps/1. */
function target(ctx: ApiContext, params: Params): { chat: string; live: boolean; app: ServedApp } {
  const app = servedApp(servedApps(ctx.runtime.paths.dir), str(params, "ref", true));
  if (ctx.mode !== "daemon") throw new CliError("unavailable", "An app is open only while a daemon runs: start one (ghostly daemon --detach) and open it there");
  if (!ctx.runtime.apps) throw new CliError("unavailable", "This daemon started before an app was served, so it offers no apps/1 yet: ghostly daemon restart");
  const link = chatOf(ctx, params);
  return { chat: link.id, live: isLive(link), app };
}

/** The engine's own words for a call it refused (a chat not paired yet, a group), as `refused`. */
async function engine<T>(run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { throw new CliError("refused", error instanceof Error ? error.message : String(error)); }
}

export const APP_CHAT_METHODS: Record<string, Method> = {
  async "app.open"(ctx, params) {
    // A key it does not take is refused before anything opens: `"no-card": true` (the command line's flag) sent the card.
    onlyKeys(params, "app.open", ["chat", "ref", "noCard"]);
    const { chat, live, app } = target(ctx, params);
    // Its publisher may have revoked it since it was served: a card for it is one every client refuses.
    await refuseRevoked(app);
    const peer = peerVersion(ctx.hub, chat, app.ref) ?? null;
    const before = await engine(() => node(ctx).appIsOpen({ linkId: chat, ref: app.ref }));
    await engine(() => node(ctx).appOpen({ linkId: chat, ref: app.ref, version: app.version }));
    let card: string | null = null;
    // The card is how a person learns of the app and gets it ("Install to play"); one whose app is open has no use for it.
    if (!bool(params, "noCard") && peer === null) {
      // A manifest's version may be longer than a card takes: the card goes without it, as a person's app sends it.
      const version = app.version.length <= STATUS_CARD_LIMITS.appVersion ? { version: app.version } : {};
      const sent: AppCard = { kind: "app", id: appCardId(app.ref), ref: app.ref, digest: app.digest, sequence: app.sequence, title: app.title, ...version, ...(app.url !== undefined && { url: app.url }), opened: true };
      const result = await node(ctx).sendMessage({ linkId: chat, text: "", card: sent });
      if (result.error || !result.messageId) {
        // Not half open: with no card the contact would never know, so this command's open is taken back; one an
        // earlier open made stays, as a person's app keeps an app open whose card did not go.
        if (!before) await engine(() => node(ctx).appClose({ linkId: chat, ref: app.ref }));
        throw new CliError(result.refused ? "refused" : "unavailable", result.error ?? "The app's card could not be sent");
      }
      card = result.messageId;
    }
    return { chat, app: app.ref, version: app.version, card, peer, live };
  },

  async "app.close"(ctx, params) {
    onlyKeys(params, "app.close", ["chat", "ref"]);
    const { chat, app } = target(ctx, params);
    await engine(() => node(ctx).appClose({ linkId: chat, ref: app.ref }));
    return { chat, app: app.ref, closed: true };
  },

  async "app.send"(ctx, params) {
    onlyKeys(params, "app.send", ["chat", "ref", "data"]);
    const { chat, app } = target(ctx, params);
    if (!("data" in params) || params.data === undefined) throw new CliError("bad_request", "data is required: the app's message, any JSON value");
    const { error } = await engine(() => node(ctx).appSend({ linkId: chat, ref: app.ref, data: params.data }));
    if (error) throw new CliError(NOT_SENT[error].code, NOT_SENT[error].message, { reason: error });
    return { chat, app: app.ref, sent: true };
  },
};

/** Why a frame did not go (WISP 1200 § In a chat), in `details.reason`. Nothing is kept to send later. */
const NOT_SENT: Record<AppSendError, { code: "refused" | "bad_request" | "unavailable"; message: string }> = {
  "not-open": { code: "refused", message: "The app is not open in this chat on this side: app open it first" },
  "too-large": { code: "bad_request", message: `The message is over ${APP_DATA_MAX_BYTES} bytes of JSON, the most an app's frame carries` },
  offline: { code: "unavailable", message: "The chat is not live: an app's frames go on the live session only, and none is kept for later" },
  "peer-closed": { code: "unavailable", message: "The contact's app is not open in this chat (or their Ghostly runs no apps): wait for app.opened" },
  "too-fast": { code: "refused", message: `More than ${APP_SEND_LIMIT} frames in a second, or the connection is still sending earlier ones: slow down and send it again` },
};
