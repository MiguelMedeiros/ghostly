import { MESSAGE_CLOCK_SKEW_MS, STATUS_CARD_LIMITS, cardLine, checkStatusCard, randomBytes, statusCardBytes, toBase64Url, type StatusCard } from "@ghostly/core";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { findSecret, secretWords } from "./secretGuard";
import { bool, chatOrGroup, keptForJoin, node, num, oneOf, oneShotWaits, state, str, type ApiContext, type Method, type Params } from "./apiKit";
import { CliError, asCliError, shownValue } from "./errors";
import { checkTextSize } from "./textSize";
import { reachesNobody, waitForEdit, waitForGroupFrame, waitForMessage } from "./waits";

/*
 * Status cards (WISP 405 · Status Cards): a bot's task or routine, sent as a message with a card and kept current by
 * editing it. A routine's run (`run`) becomes its last run and the newest of its recent runs.
 * The engine checks every card by the sender's rule and writes its fallback text; this is the bot's side of it: a card
 * built from flags or JSON, found again by its id, merged with an update, and paced, one update per card every
 * `CARD_UPDATE_GAP_MS`. An update that comes sooner is merged into the next one, which goes when the time is up.
 */

/** A card's updates go at most this often: the rest merge into the next, so a chatty bot spends few edits. */
export const CARD_UPDATE_GAP_MS = 2_500;

type Kind = StatusCard["kind"];
type Target = { id: string; linkId: string; group: boolean };

/** Per card (its message): when its last update went, what waits to go next, and how to send it now. */
/** `text`: the newest waiting update's `--text`, which goes with `next`. */
interface Pace { last: number; next?: Record<string, unknown>; text?: string; timer?: ReturnType<typeof setTimeout>; flushed?: Promise<void>; flush?: () => void }
const paces = new WeakMap<ApiContext, Map<string, Pace>>();

function paceOf(ctx: ApiContext, key: string): Pace {
  let map = paces.get(ctx);
  if (!map) paces.set(ctx, (map = new Map()));
  let pace = map.get(key);
  if (!pace) map.set(key, (pace = { last: 0 }));
  return pace;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields a command gave: an object, or a usage error that says so. */
function fieldsOf(params: Params): Record<string, unknown> {
  const fields = params.card ?? {};
  if (!isObject(fields)) throw new CliError("bad_request", "card must be an object of the card's fields");
  return fields;
}

/**
 * An update merged over a card: fields given replace those there, `pr` field by field, and a field given as null goes
 * (`--json '{"step":null}'`). The kind and the id never change. A task says how far it is one way: a percent given
 * replaces the steps there and steps given the percent, unless the update gives both. Before, `--steps 4/5` over an
 * earlier `--progress 90` showed "90% · 4 of 5 steps", its bar at 90: a card's own percent wins over its steps.
 */
export function mergeCard(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  if (base.kind === "task") {
    const given = (key: string) => patch[key] !== undefined && patch[key] !== null;
    const steps = given("done") || given("total");
    if (given("progress") && !steps) { delete out.done; delete out.total; }
    else if (steps && !given("progress")) delete out.progress;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "kind" || key === "id") continue;
    if (value === null) { delete out[key]; continue; }
    if (key === "pr" && isObject(value) && isObject(base.pr)) {
      const pr: Record<string, unknown> = { ...base.pr };
      for (const [k, v] of Object.entries(value)) { if (v === null) delete pr[k]; else pr[k] = v; }
      out.pr = pr;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * A routine's run from the command (`run: {result, summary?}`), as its last run and the first of its recent runs,
 * `STATUS_CARD_LIMITS.runs` kept. Undefined when the command names none.
 */
export function withRun(fields: Record<string, unknown>, params: Params, now = Date.now()): Record<string, unknown> {
  const run = params.run;
  if (run === undefined) return fields;
  if (!isObject(run) || typeof run.result !== "string") throw new CliError("bad_request", "run is {result: ok|failed|skipped, summary?}");
  const lastRun = { at: now, result: run.result, ...(typeof run.summary === "string" && run.summary ? { summary: run.summary } : {}) };
  const before = Array.isArray(fields.runs) ? fields.runs : [];
  return { ...fields, lastRun, runs: [lastRun, ...before].slice(0, STATUS_CARD_LIMITS.runs) };
}

/**
 * A card checked by the sender's rule, or a `bad_request` that says what is wrong: with the card, unless the card is
 * what is too big (its size and the bound, not kilobytes of it echoed back).
 */
function checked(card: Record<string, unknown>): StatusCard {
  const result = checkStatusCard(card);
  if ("error" in result) {
    const bytes = statusCardBytes(card);
    throw new CliError("bad_request", `Status card: ${result.error}`, bytes > STATUS_CARD_LIMITS.bytes ? { bytes, max: STATUS_CARD_LIMITS.bytes } : { card });
  }
  return result.card;
}

/** Every text in a card's fields (title, step, items, runs, links…), as the contact's app may show it, or in a call's. */
export function textsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) textsIn(item, out);
  else if (isObject(value)) for (const item of Object.values(value)) textsIn(item, out);
  return out;
}

/**
 * The first text in `value` (a card's fields, a message's text…) that looks like a seed, a private key or a Cashu token,
 * read as given and as a card carries it (`cardLine`).
 */
export function secretIn(value: unknown): ReturnType<typeof findSecret> {
  for (const text of textsIn(value)) {
    const secret = findSecret(text) ?? findSecret(cardLine(text, Infinity) ?? "");
    if (secret) return secret;
  }
  return null;
}

/**
 * The secret guard `send` has (docs/CLI.md § Safety): a card whose text looks like a seed, a private key or a Cashu
 * token goes only with `--force`. `fields` are what this command gives (an update's own, not the card it merges over).
 * A card's text is read as given and as the card carries it (`cardLine`): a line loses its invisible characters on the
 * way, so a key one of them broke in two is whole again on the card. The fallback text goes as it is, as `send`'s, and
 * one past 16 KiB is refused first, with its size, `--force` or not (`checkTextSize`).
 */
function guardSecrets(fields: unknown, params: Params, verb: string): void {
  if (typeof params.text === "string") checkTextSize(params.text);
  if (bool(params, "force")) return;
  const check = (text: string) => {
    const secret = findSecret(text);
    if (secret) throw new CliError("confirm", `The card's text looks like ${secretWords(secret)}; ${verb} it with --force if you mean to`, { kind: secret.kind });
  };
  for (const text of textsIn([fields, params.run])) { check(text); check(cardLine(text, Infinity) ?? ""); }
  if (typeof params.text === "string") check(params.text);
}

/** How many cards a process remembers the message of; one past them is found in the history again. */
export const CARDS_REMEMBERED = 1_000;

/** Per card (its chat or group, its kind and its id): the message of mine that carries it, as this process last saw it. */
const carriers = new WeakMap<ApiContext, Map<string, string>>();
const carrierKey = (linkId: string, kind: string, id: string) => `${linkId}\n${kind}\n${id}`;

function carriersOf(ctx: ApiContext): Map<string, string> {
  let map = carriers.get(ctx);
  if (map) return map;
  carriers.set(ctx, (map = new Map()));
  const cards = map;
  // A newer card of mine stands for its id from the moment it is stored, whoever sent it (`engine call` too).
  ctx.hub.onEvent((event) => {
    if (event.type !== "message.sent" && event.type !== "group.sent") return;
    const message = event.message as { id?: unknown; card?: { kind?: unknown; id?: unknown } } | undefined;
    const card = message?.card;
    if (typeof message?.id !== "string" || typeof card?.id !== "string" || (card.kind !== "task" && card.kind !== "routine" && card.kind !== "usage")) return;
    carried(cards, carrierKey(event.type === "group.sent" ? `group:${String(event.group)}` : String(event.chat), card.kind, card.id), message.id);
  });
  return map;
}

function carried(cards: Map<string, string>, key: string, messageId: string): void {
  cards.delete(key);
  cards.set(key, messageId);
  if (cards.size > CARDS_REMEMBERED) cards.delete(cards.keys().next().value!);
}

/**
 * The latest message of mine in this chat or group with a card of this kind and id: the one an update edits. A card
 * this process sent or found before is read by its message's key, so its updates cost the same in a long chat as in a
 * short one; only a card not seen yet (the first update after a start, a one-shot) is looked for in the whole history.
 */
async function cardMessage(ctx: ApiContext, target: Target, kind: Kind, id: string): Promise<StoredMessage> {
  const cards = carriersOf(ctx), key = carrierKey(target.linkId, kind, id);
  const carries = (message: StoredMessage | undefined): message is StoredMessage => message?.sender === "me" && message.card?.kind === kind && message.card.id === id;
  const known = cards.get(key);
  if (known !== undefined) {
    const message = await node(ctx).getMessage(target.linkId, known);
    if (carries(message)) return message;
    // Deleted since, or it carries another card now: the history says which message stands for the id.
    cards.delete(key);
  }
  const messages = target.group ? await node(ctx).groupMessages({ groupId: target.id }) : await node(ctx).getMessages(target.linkId);
  // A card stored while the history was read is newer than what was read: that one stands for the id.
  if (cards.has(key)) return cardMessage(ctx, target, kind, id);
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (!carries(message)) continue;
    carried(cards, key, message.id);
    return message;
  }
  throw new CliError("not_found", `No ${kind} ${shownValue(id)} of yours in this ${target.group ? "group" : "chat"}: send it first with ghostly ${kind} send`);
}

function answer(target: Target, kind: Kind, id: string, messageId: string, extra: Record<string, unknown>): Record<string, unknown> {
  return { [target.group ? "group" : "chat"]: target.id, [kind]: id, messageId, ...extra };
}

/**
 * A task's parent is another task of mine in the same chat or group (WISP 405 · Status Cards § A task): one that is
 * not there is refused here, with its name, rather than sent to stand alone on every board (a reader keeps the field
 * and shows the task ungrouped). Send the parent first.
 */
async function parentThere(ctx: ApiContext, target: Target, card: StatusCard): Promise<void> {
  if (card.kind !== "task" || !card.parent) return;
  const parent = card.parent;
  await cardMessage(ctx, target, "task", parent).catch(() => {
    throw new CliError("not_found", `--parent: no task ${shownValue(parent)} of yours in this ${target.group ? "group" : "chat"}: send the parent first`);
  });
}

/**
 * `waiting`: told once what the call asks of the engine is done and only its wait for the contact (or an edge) is left
 * (`sendUsage`, which starts the next chat's report then).
 */
type Waiting = (() => void) | undefined;

/** A new card: a message whose text is written from it, in a chat or a group. */
async function sendCard(ctx: ApiContext, params: Params, kind: Kind, waiting?: Waiting): Promise<Record<string, unknown>> {
  const target = chatOrGroup(ctx, str(params, "chat", true));
  const fields = fieldsOf(params);
  guardSecrets(fields, params, "send");
  const now = Date.now();
  const id = typeof fields.id === "string" && fields.id ? fields.id : `${kind}-${toBase64Url(randomBytes(6))}`;
  const card = checked(withRun({
    ...(kind === "task" ? { status: "running", startedAt: now, updatedAt: now } : kind === "routine" ? { state: "active" } : {}),
    ...fields, kind, id,
  }, params, now));
  await parentThere(ctx, target, card);
  const text = str(params, "text") ?? "";
  // A one-shot leaves once its command is done, and the card with it: in a chat it stays until it went out, as `send`.
  const wait = target.group
    ? oneOf(params, "wait", ["none", "sent"] as const, "none")
    : oneOf(params, "wait", ["none", "sent", "delivered"] as const, oneShotWaits(ctx, target.linkId) ? "sent" : "none");
  const ms = num(params, "timeout", 30, { min: 1, max: 3600 }) * 1000;
  if (target.group) {
    const result = await node(ctx).sendGroupMessage({ groupId: target.id, text, card });
    if (result.error || !result.messageId) throw new CliError(result.refused ? "refused" : "unavailable", result.error ?? "Nothing to send");
    carried(carriersOf(ctx), carrierKey(target.linkId, kind, id), result.messageId);
    waiting?.();
    const edges = wait === "sent" ? await waitForGroupFrame(ctx, target.id, result.messageId, undefined, ms) : undefined;
    return answer(target, kind, id, result.messageId, { card, ...(edges !== undefined && { edges }), ...reachesNobody(ctx, target.id, "this card") });
  }
  const result = await node(ctx).sendMessage({ linkId: target.linkId, text, card });
  if (result.error) throw new CliError(result.refused ? "refused" : "unavailable", result.error);
  if (!result.messageId) throw new CliError("bad_request", "Nothing to send");
  carried(carriersOf(ctx), carrierKey(target.linkId, kind, id), result.messageId);
  let message = await node(ctx).getMessage(target.linkId, result.messageId);
  waiting?.();
  if (wait !== "none") message = await waitForMessage(ctx, target.linkId, result.messageId, wait, ms);
  return answer(target, kind, id, result.messageId, { card, delivery: message?.delivery ?? null, ...keptForJoin(ctx, target.linkId, "the card") });
}

/**
 * A card's own kept times (a task's start, a routine's runs) later than the sender's rule takes: the device's clock
 * went back since they were set. Said as that, not as a time the person gave in the future; fields the update gives
 * are checked as given.
 */
function clockWentBack(base: Record<string, unknown>, patch: Record<string, unknown>, kind: Kind): void {
  const latest = Date.now() + MESSAGE_CLOCK_SKEW_MS;
  const ahead = (value: unknown) => typeof value === "number" && value > latest;
  const at = (run: unknown) => isObject(run) && ahead(run.at);
  const field = kind === "task" ? (patch.startedAt === undefined && ahead(base.startedAt) ? "startedAt" : undefined)
    : kind === "routine" ? (patch.lastRun === undefined && at(base.lastRun) ? "lastRun.at"
      : patch.runs === undefined && Array.isArray(base.runs) && base.runs.some(at) ? "runs[].at" : undefined)
    : undefined;
  if (field) throw new CliError("bad_request", `This device's clock went back since the ${kind} was sent: its ${field} is later than now. Update it once the clock is right, or start a new card with ghostly ${kind} send`, { field, now: Date.now() });
}

/** Edits the card's message with its merged card, now. */
async function editCard(ctx: ApiContext, target: Target, messageId: string, card: StatusCard, text: string): Promise<void> {
  const result = await node(ctx).editMessage({ linkId: target.linkId, messageId, text, card });
  if (result.error) throw new CliError(result.refused ? "refused" : "unavailable", result.error);
}

/**
 * An update of a card of mine: the fields given, merged over its latest state (what waits to go included). It goes at
 * once when the card's last update is `CARD_UPDATE_GAP_MS` old; otherwise it waits for that, merged with any update
 * that comes meanwhile (`queued: true`). A one-shot command waits the time out itself: it has no daemon to wait in.
 */
async function updateCard(ctx: ApiContext, params: Params, kind: Kind, waiting?: Waiting): Promise<Record<string, unknown>> {
  const target = chatOrGroup(ctx, str(params, "chat", true));
  const id = str(params, kind, true);
  const patch = fieldsOf(params);
  guardSecrets(patch, params, "update");
  const message = await cardMessage(ctx, target, kind, id);
  // A card message takes `STATUS_CARD_LIMITS.edits` updates (WISP 405 · Status Cards); past them, a new card goes on.
  if ((message.edit?.seq ?? 0) >= STATUS_CARD_LIMITS.edits)
    throw new CliError("refused", `This ${kind}'s message took ${STATUS_CARD_LIMITS.edits} updates, the most one takes: start a new card with ghostly ${kind} send (a new --id, or the same one: the newest card of an id stands for it)`, { messageId: message.id, edits: message.edit!.seq });
  const pace = paceOf(ctx, `${target.linkId}\n${message.id}`);
  const base = pace.next ?? (message.card as unknown as Record<string, unknown>);
  clockWentBack(base, patch, kind);
  // A clock set back a little leaves the card's start ahead of now: its update is never before it.
  const startedAt = typeof base.startedAt === "number" && patch.startedAt === undefined ? base.startedAt : 0;
  const merged = withRun(mergeCard(base, { ...patch, ...(kind === "task" && { updatedAt: Math.max(Date.now(), startedAt) }) }), params);
  const card = checked(merged);
  if (isObject(patch) && patch.parent !== undefined) await parentThere(ctx, target, card);
  const text = str(params, "text") ?? "";
  // In a chat a one-shot stays until the contact confirmed the update, as `edit`: the process leaving took it along.
  const wait = target.group
    ? oneOf(params, "wait", ["none", "sent"] as const, "none")
    : oneOf(params, "wait", ["none", "confirmed"] as const, oneShotWaits(ctx, target.linkId) ? "confirmed" : "none");
  const ms = num(params, "timeout", 30, { min: 1, max: 3600 }) * 1000;
  const last = Math.max(pace.last, message.edit?.at ?? message.timestamp);
  // Never more than the gap: a last update ahead of now is the clock gone back, not one to wait the jump out for.
  const due = Math.min(last + CARD_UPDATE_GAP_MS - Date.now(), CARD_UPDATE_GAP_MS);
  let queued = false;
  if (due > 0 && ctx.mode === "daemon") {
    // Merged into what goes next; the first update in the gap sets the timer, the later ones only change what it sends.
    pace.next = card as unknown as Record<string, unknown>;
    // Its text too: the first update's went with the merged card, a "done" card under "Working: 10%".
    pace.text = text;
    queued = true;
    if (!pace.timer) pace.flushed = new Promise<void>((resolve) => {
      const send = () => {
        const next = pace.next, nextText = pace.text ?? "";
        clearTimeout(pace.timer);
        pace.timer = undefined; pace.next = undefined; pace.text = undefined; pace.flush = undefined; pace.last = Date.now();
        void (next ? editCard(ctx, target, message.id, next as unknown as StatusCard, nextText) : Promise.resolve()).catch(() => {}).finally(resolve);
      };
      pace.flush = send;
      pace.timer = setTimeout(send, due);
    });
    // The edit goes from the pace's timer: what is left here is waiting.
    waiting?.();
    if (wait !== "none") await pace.flushed;
  } else {
    if (due > 0) await new Promise((resolve) => setTimeout(resolve, due));
    pace.last = Date.now();
    await editCard(ctx, target, message.id, card, text);
    waiting?.();
  }
  let edited = await node(ctx).getMessage(target.linkId, message.id);
  if (wait === "confirmed" && edited?.edit?.pending) edited = await waitForEdit(ctx, target.linkId, message.id, ms);
  const edges = wait === "sent" && edited?.edit ? await waitForGroupFrame(ctx, target.id, message.id, edited.edit.seq, ms) : undefined;
  return answer(target, kind, id, message.id, {
    card, queued, edits: edited?.edit?.seq ?? 0,
    // An update still waiting for its time went nowhere yet: it is not confirmed, whatever the message's last edit says.
    ...(target.group ? { ...(edges !== undefined && { edges }), ...reachesNobody(ctx, target.id, "this update") } : { confirmed: (!queued || wait !== "none") && !!edited && !edited.edit?.pending, ...keptForJoin(ctx, target.linkId, "the update") }),
  });
}

/**
 * Sends now every update still waiting for its time: the daemon is stopping, and the update it answered `queued` for
 * (often a task's last one, done or failed) would otherwise go with it, leaving the card running for good. Called
 * while the engine can still store the edit; it goes to the contact as any edit does, now or once they are back.
 */
export async function flushCardUpdates(ctx: ApiContext): Promise<void> {
  const waiting = [...(paces.get(ctx)?.values() ?? [])].filter((pace) => pace.flush);
  for (const pace of waiting) pace.flush!();
  await Promise.all(waiting.map((pace) => pace.flushed));
}

/** A usage card's fields: all of them are said again by each report, so one not given goes from the card. */
const USAGE_FIELDS = ["left", "used", "limit", "label", "account", "window", "resetsAt", "updatedAt", "windows"] as const;

/** The id a bot's usage card goes by when it names none: one live card per chat. */
export const USAGE_CARD_ID = "usage";

/**
 * One chat's usage report (WISP 405 § Usage): the bot's usage card there, kept as one message. The first report sends
 * it; every later one edits it in place (quiet: no sound, no unread, no move in the list), paced as a task's updates.
 * A report is whole: what it does not say goes from the card. A card at its edits' cap gives way to a new message.
 */
async function reportUsage(ctx: ApiContext, ref: string, fields: Record<string, unknown>, params: Params, waiting?: Waiting): Promise<Record<string, unknown>> {
  const target = chatOrGroup(ctx, ref);
  const id = typeof fields.id === "string" && fields.id ? fields.id : USAGE_CARD_ID;
  const report = { updatedAt: Date.now(), ...fields, kind: "usage", id };
  checked(report);
  const sent = await cardMessage(ctx, target, "usage", id).catch(() => undefined);
  // A one-shot's report in a chat stays until it went out (a new card) or the contact confirmed it (an update).
  const wait = oneOf(params, "wait", ["none", "sent"] as const, !target.group && oneShotWaits(ctx, target.linkId) ? "sent" : "none");
  if (!sent || (sent.edit?.seq ?? 0) >= STATUS_CARD_LIMITS.edits) {
    const answer = await sendCard(ctx, { ...params, chat: ref, card: report, wait }, "usage", waiting);
    return { ...answer, updated: false };
  }
  const patch: Record<string, unknown> = {};
  for (const key of USAGE_FIELDS) patch[key] = report[key as keyof typeof report] ?? null;
  const answer = await updateCard(ctx, { ...params, chat: ref, usage: id, card: patch, wait: wait === "none" ? "none" : target.group ? "sent" : "confirmed" }, "usage", waiting);
  return { ...answer, updated: true };
}

/**
 * `usage send`: one chat or group, or (`all`) every 1:1 chat with a contact; a chat that refuses is said (its
 * `{code, message}`), not fatal, unless every chat refused: then nothing was reported and the call fails.
 */
async function sendUsage(ctx: ApiContext, params: Params): Promise<Record<string, unknown>> {
  const fields = fieldsOf(params);
  if (!bool(params, "all")) return reportUsage(ctx, str(params, "chat", true), fields, params);
  if (str(params, "chat")) throw new CliError("bad_request", "Name a chat or --all, not both");
  checked({ updatedAt: Date.now(), ...fields, kind: "usage", id: typeof fields.id === "string" && fields.id ? fields.id : USAGE_CARD_ID });
  if (typeof params.text === "string") checkTextSize(params.text);
  // The person's mistake, said once: before, each chat refused it on its own and the call still answered.
  oneOf(params, "wait", ["none", "sent"] as const, "none");
  num(params, "timeout", 30, { min: 1, max: 3600 });
  const chats = state(ctx).links.filter((link) => link.profile && link.peerPubKeyZ32);
  // What goes to the engine goes one chat at a time, in order, as before; the next chat's report starts once this one
  // only waits for its contact (`waiting`), so the waits run side by side. One after another, a `--wait sent` took up
  // to its timeout per contact away, past the client's deadline for one wait: through a daemon the command failed as
  // "The daemon did not answer" (exit 4), told to restart a sound daemon, and every chat's result was lost.
  const reports: Promise<Record<string, unknown>>[] = [];
  for (const link of chats) {
    let waiting!: () => void;
    const started = new Promise<void>((resolve) => { waiting = resolve; });
    const report = reportUsage(ctx, link.id, fields, params, waiting);
    reports.push(report);
    await Promise.race([started, report.then(() => {}, () => {})]);
  }
  const results: Record<string, unknown>[] = [];
  const failed: { chat: string; error: CliError }[] = [];
  for (const [i, report] of (await Promise.allSettled(reports)).entries()) {
    if (report.status === "fulfilled") { results.push(report.value); continue; }
    const refusal = { chat: chats[i]!.id, error: asCliError(report.reason) };
    failed.push(refusal);
    results.push({ chat: refusal.chat, error: refusal.error.toJSON() });
  }
  if (failed.length && failed.length === chats.length) {
    const codes = new Set(failed.map((f) => f.error.code));
    throw new CliError(codes.size === 1 ? failed[0]!.error.code : "refused", `No chat took the usage card: ${failed.map((f) => `${f.chat}: ${f.error.message}`).join("; ")}`, { chats: results });
  }
  return { chats: results };
}

export const STATUS_CARD_METHODS: Record<string, Method> = {
  /** WISP 405 · Status Cards: a task card in a chat or a group; the answer names the task's id and its message. */
  "task.send": (ctx, params) => sendCard(ctx, params, "task"),
  /** A task's update: the fields given, merged over its latest state, paced one per `CARD_UPDATE_GAP_MS`. */
  "task.update": (ctx, params) => updateCard(ctx, params, "task"),
  /** A routine card (its schedule, state, runs); `run` records one. */
  "routine.send": (ctx, params) => sendCard(ctx, params, "routine"),
  /** A routine's update, as a task's; `run` records a run as its last and the newest of its recent ones. */
  "routine.update": (ctx, params) => updateCard(ctx, params, "routine"),
  /** WISP 405 § Usage: how much of a quota the bot has left, kept as one card per chat; `all` for every 1:1 chat. */
  "usage.send": sendUsage,
};
