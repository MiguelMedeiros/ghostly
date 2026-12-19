import { bool, given, list, onlyKeys, str, type ApiContext, type Lookup, type Method, type Params } from "../apiKit";
import { CliError } from "../errors";

/**
 * The call a method names (a chat, or a call's id): left out, the only call. Given as "" or blank (an unset variable in
 * a script), it names none and is refused: `str` reads "" as left out, so it hung up, answered or flushed whatever call
 * was on.
 */
function callRef(params: Params): string | undefined {
  const call = params.call;
  if (typeof call === "string" && !call.trim()) throw new CliError("bad_request", `call ${JSON.stringify(call)} names no chat or call: name one, or leave it out for the only call`);
  return str(params, "call");
}

/**
 * What a one-shot looks up before any chat starts (api.ts `startOnceFound`): `hangup`'s call or chat, when it names one.
 * A chat named is the one whose call it hangs up: its id is what starts. A blank one is refused here, before any starts.
 */
export const CALL_LOOKUPS: Record<string, Lookup> = {
  "call.hangup": (ctx, params) => { const ref = callRef(params); return ref ? ctx.calls.named(ref) : undefined; },
};

/**
 * Whether a call command is for a group's call this daemon is in: `ref` is its id or its group, or, with no ref, it is
 * the only call on (no 1:1 call rings or runs).
 */
function ofGroup(ctx: ApiContext, ref: string | undefined): boolean {
  return ref ? ctx.groupCalls.has(ref) : ctx.groupCalls.count > 0 && ctx.calls.list().length === 0;
}

/** Voice calls (WISP 1100 § Calls): the API methods. The audio itself goes over each call's own socket. */
export const CALL_METHODS: Record<string, Method> = {
  async "call.start"(ctx, params) {
    return ctx.calls.start(str(params, "chat", true), { rate: params.rate });
  },
  async "call.answer"(ctx, params) {
    return ctx.calls.answer(callRef(params), { rate: params.rate });
  },
  /** This side comes into a private group's call (WISP 603): the result names the call's audio socket. */
  async "call.join"(ctx, params) {
    onlyKeys(params, "call.join", ["group", "rate"]);
    return ctx.groupCalls.join(str(params, "group", true), { rate: params.rate });
  },
  async "call.hangup"(ctx, params) {
    const ref = callRef(params);
    if (ofGroup(ctx, ref)) return ctx.groupCalls.leave(ref);
    return ctx.calls.hangup(ref);
  },
  async "call.list"(ctx) {
    return { calls: ctx.calls.list(), groupCalls: ctx.groupCalls.list(), autoAnswer: ctx.calls.getAuto(), available: ctx.runtime.callsUnavailable === null, ...(ctx.runtime.callsUnavailable ? { unavailable: ctx.runtime.callsUnavailable } : {}) };
  },
  async "call.get"(ctx, params) {
    const ref = callRef(params);
    return ofGroup(ctx, ref) ? ctx.groupCalls.get(ref) : ctx.calls.get(ref);
  },
  async "call.flush"(ctx, params) {
    const ref = callRef(params);
    return ofGroup(ctx, ref) ? ctx.groupCalls.flush(ref) : ctx.calls.flush(ref);
  },
  async "call.auto"(ctx, params) {
    // A key misspelt next to on (`From`) left the chats out: auto-answer on for every contact.
    onlyKeys(params, "call.auto", ["on", "from", "rate"]);
    const on = !given(params, "on") ? undefined : bool(params, "on");
    // The chats and the rate go with on: true, as `call auto --from` refuses them without on: before, from with on:
    // false turned auto-answer off for every chat, and from alone only read the setting, each without a word.
    if (on !== true && (list(params, "from").length > 0 || (params.rate !== undefined && params.rate !== null))) throw new CliError("bad_request", "from and rate go with on: true");
    if (on === undefined) return { autoAnswer: ctx.calls.getAuto() };
    return { autoAnswer: ctx.calls.setAuto({ on, from: list(params, "from"), rate: params.rate }) };
  },
};
