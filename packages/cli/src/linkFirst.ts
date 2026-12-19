import type { LinkView } from "@ghostly/browser/shared/types";
import { groupCalled, groupOf, node, ownChatOf, str, waitForChat, type ApiContext, type Params } from "./apiKit";
import { CliError } from "./errors";
import { shellWord } from "./shellWord";

/**
 * How long a one-shot `group accept` or `group invite` waits for the 1:1 chat it goes over to come up: a fresh one-shot
 * starts its chats and called the engine at once, before any had connected, so with the contact online both were
 * refused every time ("not connected"), and a retry hit the same race. As long as a one-shot `send` waits by default.
 * An admin's one-shot `group leave` or `group forget` waits as long for a member to take the role (`memberFirst`).
 */
const ONE_SHOT_LINK_MS = Number(process.env.GHOSTLY_TEST_ONE_SHOT_LINK_MS) || 30_000;

/** Between two tries on a chat that is open but not ready for groups yet (its contact's groups hello still on the way). */
const AGAIN_MS = 500;

/** The engine's refusal, for each command that goes over a 1:1 chat, when that chat is down. */
const DOWN: Readonly<Record<string, string>> = {
  "group.accept": "The contact who invited you is not connected. Try again when they are.",
  "group.invite": "This contact is not connected right now. Invite them when they are online.",
};

/**
 * The engine's refusal of an invite over a chat that is open but whose contact has not said it takes part in groups:
 * an old app, or the contact's groups hello still on the way right after the chat connected. Tried again while the
 * chat stays open, within the same wait; the engine's own refusal when the hello never came.
 */
const NO_GROUPS = "Their app does not take part in groups: they need an updated Ghostly first.";

/**
 * The engine's refusal of a private group's admin who leaves (or forgets the group, which leaves first) while no other
 * member's edge is up to take the role, in its words or `group leave`'s (api.ts `leaveRefused`).
 */
const ADMIN_ALONE = /^You are the admin and nobody else in [\s\S]* is online to take over/;

/** Commands an admin's leave may refuse with `ADMIN_ALONE`. */
const LEAVES: ReadonlySet<string> = new Set(["group.leave", "group.forget"]);

/** What a one-shot admin's leave or forget answers when no member came online in time, and what it can do instead. */
function adminAlone(ctx: ApiContext, method: string, params: Params, ms: number): CliError {
  const group = groupOf(ctx, params), shown = shellWord(str(params, "group", true), group.id);
  const verb = method === "group.forget" ? "forget" : "leave";
  return new CliError("unavailable", `You are the admin and no other member of ${groupCalled(group)} came online within ${Math.round(ms / 1000)} s to take over, and a command without a daemon has no connection before it runs: keep this profile online (ghostly daemon --detach) and ${verb} once a member is, or make one the admin first (ghostly group admin ${shown} <member key>)`);
}

/**
 * Runs a one-shot admin's `group leave` or `group forget`, tried again while the engine refuses it for want of a member
 * online, for up to `ONE_SHOT_LINK_MS`. It called the engine as its group started, before any member's edge was up, so
 * it was refused every time with members online, and "try again when a member is" never passed. A refusal leaves
 * nothing and hands nothing on, so a try again does it once.
 */
async function memberFirst<T>(ctx: ApiContext, method: string, params: Params, run: () => Promise<T>): Promise<T> {
  const until = Date.now() + ONE_SHOT_LINK_MS;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof Error) || !ADMIN_ALONE.test(error.message)) throw error;
      const left = until - Date.now();
      if (left <= 0) throw adminAlone(ctx, method, params, ONE_SHOT_LINK_MS);
      await new Promise((resolve) => setTimeout(resolve, Math.min(AGAIN_MS, left)));
    }
  }
}

/** The chat a refused accept or invite goes over: the invitation's, or the one named. */
function chatOfCall(ctx: ApiContext, method: string, params: Params): LinkView | undefined {
  const linkId = method === "group.accept" ? groupOf(ctx, params).invitation?.linkId : ownChatOf(ctx, params).id;
  return linkId ? node(ctx).chatView(linkId) : undefined;
}

/** What a one-shot answers when the chat did not come up in time: what was not done, and what brings the chat up. */
function notConnected(method: string, params: Params, link: LinkView, ms: number): Error {
  const ref = method === "group.invite" ? shellWord(str(params, "chat", true), link.id) : link.id;
  const s = Math.round(ms / 1000);
  const words = method === "group.invite"
    ? `Chat ${ref} did not connect within ${s} s, so no invitation went out: ghostly chat wait ${ref} --until live waits for it, then invite again, or keep this profile online (ghostly daemon --detach)`
    : `Chat ${ref}, which the invitation came over, did not connect within ${s} s, so it was not accepted: ghostly chat wait ${ref} --until live waits for it, then accept again, or keep this profile online (ghostly daemon --detach)`;
  // The code each answered before: `unavailable` for an invite, the engine's own for an accept.
  return method === "group.invite" ? new CliError("unavailable", words) : new Error(words);
}

/**
 * Runs `run` (a call's handler); in a one-shot, a `group accept` or `group invite` the engine refused because its 1:1
 * chat is down (or, for an invite, open without its contact's groups hello yet: `NO_GROUPS`) is tried again once the
 * chat is open, for up to `ONE_SHOT_LINK_MS`. Nothing went out on a refusal, so
 * a try again sends it once. Any other refusal comes as before, at once. A chat on DHT only never opens: refused as
 * before. An admin's `group leave` or `group forget` waits for a member the same way (`memberFirst`). A daemon's chats
 * and edges are up already, and its answer is the engine's.
 */
export async function linkFirst<T>(ctx: ApiContext, method: string, params: Params, run: () => Promise<T>): Promise<T> {
  if (ctx.mode === "one-shot" && LEAVES.has(method)) return memberFirst(ctx, method, params, run);
  if (ctx.mode !== "one-shot" || !Object.hasOwn(DOWN, method)) return run();
  const until = Date.now() + ONE_SHOT_LINK_MS;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const noGroups = method === "group.invite" && error.message === NO_GROUPS;
      if (error.message !== DOWN[method] && !noGroups) throw error;
      const link = chatOfCall(ctx, method, params);
      if (!link || link.deliveryMode === "dht" || link.dhtDelivery?.peerMode === "dht") throw error;
      const left = until - Date.now();
      if (left <= 0) throw noGroups ? error : notConnected(method, params, link, ONE_SHOT_LINK_MS);
      if (link.dataLink === "open") await new Promise((resolve) => setTimeout(resolve, Math.min(AGAIN_MS, left)));
      else await waitForChat(ctx, link.id, (now) => now?.dataLink === "open" || undefined, left, `chat ${link.id} to connect`).catch(() => undefined);
    }
  }
}
