import { identityStatement, type IdentityBinding, type IdentityStatement } from "@ghostly/core";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { parseProofBunker } from "@ghostly/browser/proofs/nostr";
import { DomainCheckError } from "@ghostly/browser/proofs/domain";
import { SignerTimeout, type IdentityProofProvider, type IdentitySigner, type SignerField, type SignerInstructions } from "@ghostly/browser/proofs/contract";
import type { IdentityProofView } from "@ghostly/browser/shared/types";
import { IDENTITY_DRAFT_TTL_MS, IDENTITY_MAX_DRAFTS, IdentityDraftGone } from "@ghostly/browser/engine/identities";
import { chatOf, node, num, ownChatOf, str, type ApiContext, type Lookup, type Method, type Params } from "./apiKit";
import { nearest, shownWord } from "./args";
import { CliError, shownValue } from "./errors";
import { shellWord } from "./shellWord";

/**
 * Identity proofs (WISP 300, WISP 1100 phase 3b), as the Identities page makes them: the engine draws the proof key
 * and the statement; a signer of the provider makes the evidence; the engine checks it as a contact would before it
 * keeps it. Signers run here, where the app runs them in its page:
 *
 * - `external-tool` (ssh-keygen, gpg, a Bitcoin wallet): `identity add` prints the statement and what to run, and
 *   `identity complete` takes what the tool printed. Between the two the draft lives in the daemon's memory.
 * - `publish` (a DNS record, a file on a domain): the same, and `complete` asks the engine to look it up.
 * - `in-app` (a Nostr signer over NIP-46, Pubky): one `identity add`, with the signer's fields; a link or code the
 *   signer waits on is reported as an `identity.approval` event, live only (never journaled or replayed), and printed
 *   by the command.
 * - `redirect` (OpenID Connect), and the in-app signers that live in the page (a NIP-07 extension, an AT Protocol
 *   sign-in window), need a browser window: app only.
 */

interface Draft { draftId: string; provider: string; signer: string; binding: IdentityBinding; createdAt: number }
/**
 * Drafts per daemon: a proof made in two steps needs the same process for both. Kept as long as the engine keeps them,
 * and the oldest dropped when a fifth begins as the engine drops it (an in-app proof's too: `makeRoom`), so what
 * `identity add` promises still completes.
 */
const drafts = new Map<string, Draft>();
/** Drafts finished here, by the proof each became: a second `identity complete` (a retry after a lost answer) names it. */
const finished = new Map<string, { proofId: string; at: number }>();
const NO_DRAFT = `No such draft here: it is kept by the daemon that made it, for ${IDENTITY_DRAFT_TTL_MS / 60_000} minutes and while fewer than ${IDENTITY_MAX_DRAFTS} newer ones wait`;
function noDraft(draftId: string): CliError {
  const done = finished.get(draftId);
  return new CliError("not_found", done ? `This draft is already finished: its proof is ${done.proofId} (ghostly identity list)` : NO_DRAFT);
}

/**
 * A NIP-46 signer's own failure, before the engine was asked or while it signed: its relay not answering (nostr-tools'
 * "subscription to the remote signer was closed", "failed to send … to any relay"), or the signer's refusal in its own
 * words ("Not authorized", a wrong secret). The person's link or signer, not the engine: said with the way out.
 */
function remoteSignerError(error: unknown, relays: string[]): CliError | undefined {
  if (!(error instanceof Error)) return undefined;
  if (/^nostr-tools\/nip46: (subscription to the remote signer was closed|failed to send )/.test(error.message)) {
    return new CliError("unavailable", `Could not reach the remote signer through its relay (${relays.join(", ")}): check the relay in the bunker link, or make a new link in your signer`, { rawError: error.message });
  }
  if (error.message.startsWith("nostr-tools/")) return undefined;
  return new CliError("refused", "The remote signer refused the request: approve Ghostly in your signer, or make a new link there", { rawError: error.message });
}

/** The provider `id` names; a one-shot `identity add` asks before the profile opens (main.ts `identityAddCommand`). */
export function identityProvider(id: string): IdentityProofProvider {
  const found = IDENTITY_PROVIDERS.find((p) => p.id === id);
  if (!found) throw new CliError("not_found", `No identity provider ${id} (ghostly identity providers)`);
  return found;
}

/**
 * A signer that runs in this process: not a browser sign-in, and not one that says it cannot run here (a NIP-07
 * extension, an AT Protocol sign-in window: neither exists outside the app's page).
 */
function headless(s: IdentitySigner<unknown>): boolean {
  if (s.kind === "redirect") return false;
  try { return s.available?.() ?? true; } catch { return false; }
}

function signerOf(p: IdentityProofProvider, id?: string): IdentitySigner<unknown> {
  const usable = p.signers.filter(headless);
  const found = id ? p.signers.find((s) => s.id === id) : usable[0];
  if (!found) throw new CliError(id ? "not_found" : "unavailable", id ? `${p.label} has no signer ${id}` : `${p.label}: this kind of proof needs a browser window, make it in the app`);
  if (!headless(found)) {
    const instead = usable.length ? ` (here: --signer ${usable.map((s) => s.id).join(" or ")})` : "";
    throw new CliError("unavailable", `${found.label} needs a browser window: make this proof in the app${instead}`);
  }
  return found as IdentitySigner<unknown>;
}

const keep = (verb: string) => (verb[0] === verb[0].toUpperCase() ? "Keep" : "keep");
/**
 * The app's words for its own Check button and paste field, in the CLI's: what was pasted is kept for the last step,
 * `identity complete`. The steps stay the app's otherwise (a wallet's "paste the statement" is the wallet's field).
 */
const APP_WORDS: [RegExp, (...m: string[]) => string][] = [
  [/press Check/g, () => "finish it with the last step"],
  // What is pasted never runs past an "and": Electrum's "copy the Signature and paste it into Ghostly" keeps its copy.
  [/\b(paste|copy) (it|the (?:(?! and )[\w ])+?) into Ghostly/gi, (_, verb, what) => `${keep(verb)} ${what} for the last step`],
  [/\b(paste) (?=what it prints|the whole signature it prints|the <file>\.sig it writes)/gi, (_, verb) => `${keep(verb)} `],
];
const inCliWords = (text: string) => APP_WORDS.reduce((t, [pattern, words]) => t.replace(pattern, words), text);

/** The signer's steps, then the CLI's own last one: `identity complete` with this draft, then `identity share`. */
function instructionsJson(signer: IdentitySigner<unknown>, i: SignerInstructions, draftId: string) {
  const share = "It answers the proof; show it to a contact with ghostly identity share <chat> <id>.";
  const last = signer.kind === "publish"
    ? { text: `Once it is published, check it from here: the engine looks it up. ${share}`, copy: `ghostly identity complete ${draftId}` }
    : { text: `Then finish it with what you kept${i.paste ? ` (${i.paste.label})` : ""}, from a file or piped to it (… | ghostly identity complete ${draftId}). ${share}`, copy: `ghostly identity complete ${draftId} --evidence-file <file>` };
  return {
    steps: [...i.steps.map((s) => ({ text: inCliWords(s.text), ...(s.copy ? { copy: s.copy } : {}) })), last],
    ...(i.paste ? { paste: i.paste.label } : {}),
  };
}

export function proofJson(p: IdentityProofView) {
  return {
    id: p.id, provider: p.provider, subject: p.subject, verified: p.verified, issuedAt: p.issuedAt, expiresAt: p.expiresAt,
    sharedWith: p.sharedWith, ...(p.publicUri ? { publicUri: p.publicUri } : {}),
  };
}

/** Where the CLI takes a signer's field: a secret (a bunker:// link) on stdin first, kept out of ps and the shell's history. */
function howToGive(field: SignerField): string {
  const stdin = `on stdin (--stdin, a ${field.name}=... line)`, flag = `--field ${field.name}=...`;
  return field.kind === "secret" ? `give it ${stdin}, or ${flag}` : `give it with ${flag}, or ${stdin}`;
}

/**
 * The fields given (`--field name=value`, `--stdin` lines, a socket's `fields`), each one the signer takes: one it
 * does not (`--field nope=1` to ssh-keygen, which takes none; a misspelt `bunkr` next to NIP-46's `bunker`) was
 * dropped without a word. A usage error naming it and the signer's fields, with the nearest as "did you mean".
 */
function signerFields(signer: IdentitySigner<unknown>, given: unknown): Record<string, string> {
  const fields = (given ?? {}) as Record<string, string>;
  if (typeof fields !== "object" || Array.isArray(fields) || Object.values(fields).some((v) => typeof v !== "string")) throw new CliError("bad_request", "fields must be an object of strings");
  const names = signer.kind === "in-app" ? (signer.fields ?? []).map((f) => f.name) : [];
  const unknown = Object.keys(fields).filter((name) => !names.includes(name));
  if (!unknown.length) return fields;
  const shown = unknown.map(shownWord).join(", ");
  if (!names.length) throw new CliError("usage", `${signer.label} takes no --field, not ${shown}`);
  const near = unknown.length === 1 ? nearest(unknown[0], names) : undefined;
  throw new CliError("usage", `${signer.label} has no field${unknown.length > 1 ? "s" : ""} ${shown} (${near ? `did you mean ${near}? ` : ""}its fields: ${names.join(", ")})`);
}

/**
 * No subject for a proof made in two steps (a tool's, a published one): `identity add <provider> [subject]` shows it
 * optional, as an in-app signer brings its own. A usage error in the provider's words and where it goes: it was
 * `bad_request` (exit 1), where every missing argument is a usage error (exit 2).
 */
function noSubject(p: IdentityProofProvider): CliError {
  // One level of parentheses: SSH's "ssh-ed25519 AAAA… (or SHA256:…)" reads "(ssh-ed25519 AAAA…, or SHA256:…)".
  const example = p.subject?.placeholder?.replace(/ \((.+)\)$/, ", $1");
  const what = p.subject ? `, its ${p.subject.label.toLowerCase()}${example ? ` (${example})` : ""}` : "";
  return new CliError("usage", `${p.label} takes a subject${what}: ghostly identity add ${p.id} <subject>`);
}

/**
 * `identity add`'s fields and subject checked as the API checks them, before the profile opens (main.ts
 * `identityAddCommand`): a one-shot opened it, and started every saved chat, to refuse one. A provider or signer it
 * does not know, or one that needs the app, is the API's to name.
 */
export function checkIdentityAdd(provider: string, signer: string | undefined, subject: string | undefined, fields: Record<string, string>): void {
  const p = IDENTITY_PROVIDERS.find((found) => found.id === provider);
  const s = signer ? p?.signers.find((found) => found.id === signer) : p?.signers.find(headless);
  if (!p || !s || !headless(s)) return;
  signerFields(s, fields);
  if (!subject && s.kind !== "in-app" && s.kind !== "redirect") throw noSubject(p);
}

function pruneDrafts(now = Date.now()) {
  for (const [id, draft] of drafts) if (now - draft.createdAt > IDENTITY_DRAFT_TTL_MS) drafts.delete(id);
  for (const [id, done] of finished) if (now - done.at > IDENTITY_DRAFT_TTL_MS) finished.delete(id);
}

/**
 * What the engine's `begin` drops, dropped here when a draft began there: the old ones, then the oldest while as many
 * as it keeps wait. An in-app proof's draft takes one of the engine's places too, though it is never kept here.
 */
function makeRoom() {
  pruneDrafts();
  while (drafts.size >= IDENTITY_MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
}

function canonical(p: IdentityProofProvider, subject: string): string {
  let normalized: string;
  try { normalized = p.subject?.normalize ? p.subject.normalize(subject) : subject; } catch (error) {
    throw new CliError("bad_request", error instanceof Error ? error.message : String(error));
  }
  if (!normalized) throw new CliError("bad_request", `Not a ${p.subject?.label ?? "subject"} ${p.label} takes`);
  return normalized;
}

/**
 * An in-app signer's fields with the subject given where the usage line puts it: in the signer's field that is the
 * subject (NIP-05's domain), or, for a signer that brings its own key, the subject that key must be. It was dropped.
 */
function withSubject(p: IdentityProofProvider, signer: IdentitySigner<unknown>, values: Record<string, string>, subject: string | undefined) {
  if (!subject) return { values };
  const field = signer.kind === "in-app" ? signer.fields?.find((f) => f.kind !== "secret" && f.label === p.subject?.label) : undefined;
  if (!field) return { values, expected: canonical(p, subject) };
  // Compared as the provider reads them (a domain in capitals is the same one); one that is no subject of it is refused
  // in its words, and either is quoted as a refusal quotes a value: a link or key typed in its place is not printed back.
  const given = canonical(p, subject), other = values[field.name];
  if (other && canonical(p, other) !== given) throw new CliError("usage", `Two ${field.label.toLowerCase()}s: ${shownValue(subject)} as <subject>, ${shownValue(other)} as --field ${field.name}; give one`);
  return { values: { ...values, [field.name]: subject } };
}

type CheckedIdentityAdd =
  | {
    kind: "in-app";
    p: IdentityProofProvider;
    signer: Extract<IdentitySigner<unknown>, { kind: "in-app" }>;
    values: Record<string, string>;
    expected?: string;
    /** A NIP-46 link's relays, named when nothing answers on them. */
    relays?: string[];
    seconds: number;
    days?: number;
  }
  | {
    kind: "two-step";
    p: IdentityProofProvider;
    signer: Exclude<IdentitySigner<unknown>, { kind: "in-app" | "redirect" }>;
    subject: string;
    days?: number;
  };

function checkedIdentityAdd(params: Params): CheckedIdentityAdd {
  const p = identityProvider(str(params, "provider", true));
  const signer = signerOf(p, str(params, "signer"));
  const fields = signerFields(signer, params.fields);
  if (signer.kind === "in-app") {
    const { values, expected } = withSubject(p, signer, fields, str(params, "subject"));
    for (const field of signer.fields ?? []) if (!field.optional && !values[field.name]) throw new CliError("usage", `${signer.label} needs ${field.name} (${field.label}): ${howToGive(field)}`);
    // A NIP-46 link read as the signer will read it: one it refuses is the user's input, not an engine failure.
    const bunker = signer.fields?.find((f) => f.name === "bunker");
    let relays: string[] | undefined;
    if (bunker && values.bunker) {
      try { relays = parseProofBunker(values.bunker).relays; } catch (error) {
        throw new CliError("bad_request", `${bunker.name} (${bunker.label}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // The signer waits as long (a NIP-46 signer's own 2 minutes are the app's), or at most what it can (Pubky's relay).
    const most = signer.maxWaitMs ? Math.floor(signer.maxWaitMs / 1000) : 3600;
    // A usage error naming the flag and this signer's own range, as `identity add` checks 5 to 3600 before the profile opens.
    if (typeof params.timeout === "number" && !(params.timeout >= 5 && params.timeout <= most)) {
      const why = signer.maxWaitMs ? ` for ${signer.label} (it waits at most ${most} s for an approval)` : "";
      throw new CliError("usage", `--timeout takes a number of seconds from 5 to ${most}${why}, not ${params.timeout}`);
    }
    const seconds = num(params, "timeout", Math.min(300, most), { min: 5, max: most });
    const days = params.days === undefined ? undefined : num(params, "days", 0, { min: 1, max: p.validity.maxDays, whole: true });
    return { kind: "in-app", p, signer, values, expected, relays, seconds, days };
  }
  if (signer.kind === "redirect") throw new CliError("unavailable", `${signer.label} needs a browser window: make this proof in the app`);
  const subject = str(params, "subject");
  if (!subject) throw noSubject(p);
  const normalized = canonical(p, subject);
  const days = params.days === undefined ? undefined : num(params, "days", 0, { min: 1, max: p.validity.maxDays, whole: true });
  return { kind: "two-step", p, signer, subject: normalized, days };
}

/**
 * Every refusal `identity.add` gives before a signer runs, checked before a one-shot opens the profile (main.ts
 * `identityAddCommand`), and whether the signer finishes in one step (`inApp`): a two-step proof needs a daemon, so
 * a one-shot opens offline only to hand off if one is starting.
 */
export function checkOneShotIdentityAdd(params: Params): { inApp: boolean } {
  return { inApp: checkedIdentityAdd(params).kind === "in-app" };
}

async function begin(ctx: ApiContext, p: IdentityProofProvider, subject: string, params: Params) {
  const normalized = canonical(p, subject);
  const days = params.days === undefined ? undefined : num(params, "days", 0, { min: 1, max: p.validity.maxDays, whole: true });
  return node(ctx).beginIdentityProof({ provider: p.id, subject: normalized, ...(days ? { validityDays: days } : {}) });
}

/**
 * The profile's own proofs, as the state lists them (`identityProofs`), without building every chat's and group's view
 * for them (32 ms a read at 2,000 chats).
 */
const ownProofs = (ctx: ApiContext): IdentityProofView[] => node(ctx).identities.views();

/** The proof `identity remove` or `share` names: the engine does nothing for an id it does not know, and says nothing. */
function ownProof(ctx: ApiContext, params: Params): string {
  return ownProofView(ctx, params).id;
}
function ownProofView(ctx: ApiContext, params: Params): IdentityProofView {
  const id = str(params, "id", true);
  const found = ownProofs(ctx).find((p) => p.id === id);
  if (!found) throw new CliError("not_found", `No identity proof ${shownValue(id)} (ghostly identity list)`);
  return found;
}

/**
 * How a hint says to make a new proof of `proof`'s identity: the `identity add` line that proves it again (its subject
 * given, as a proof made in two steps needs it), or the app when no signer of its provider runs here (a sign-in). An
 * in-app signer's fields the subject does not fill are named as `identity add` asks for them: a NIP-46 signer's link
 * on stdin. Without them the line was refused with a usage error.
 */
function remakeHint(proof: IdentityProofView): string {
  const p = IDENTITY_PROVIDERS.find((found) => found.id === proof.provider);
  const signer = p?.signers.find(headless);
  if (!p || !signer) return "make a new one in the app and share that";
  const line = `ghostly identity add ${p.id} ${shellWord(proof.subject, "<subject>")}`;
  const needs = signer.kind === "in-app" ? (signer.fields ?? []).filter((f) => !f.optional && !(f.kind !== "secret" && f.label === p.subject?.label)) : [];
  if (!needs.length) return `make a new one (${line}) and share that`;
  const secrets = needs.filter((f) => f.kind === "secret");
  const flags = needs.filter((f) => f.kind !== "secret").map((f) => ` --field ${f.name}=...`).join("");
  const lines = secrets.map((f) => `the ${f.label.toLowerCase()} as a ${f.name}=... line`).join(" and ");
  return `make a new one (${line} --signer ${signer.id}${flags}${secrets.length ? ` --stdin, with ${lines}` : ""}) and share that`;
}

/**
 * The engine's check and keeping of a new proof (`completeIdentityProof`). Its refusals of the person's proof reached a
 * bot as `engine`, a Ghostly failure to retry: a domain that does not publish the proof (a record not up yet) and a
 * profile that holds as many proofs as it can are `refused`. A check that could not run is `unavailable` (errors.ts).
 * A draft of `identity complete` the engine no longer keeps (it dropped it for an in-app proof's, which this map cannot
 * always tell) is `not_found` as one this map does not hold, and is forgotten: it failed as `engine` on every retry.
 */
async function completed(ctx: ApiContext, draft: { draftId: string; evidence: unknown }): Promise<IdentityProofView> {
  try { return await node(ctx).completeIdentityProof(draft); } catch (error) {
    if (error instanceof IdentityDraftGone && drafts.delete(draft.draftId)) throw new CliError("not_found", NO_DRAFT);
    if (error instanceof DomainCheckError) throw new CliError("refused", error.message);
    if (error instanceof Error && error.message === "Remove an identity first") throw new CliError("refused", `${error.message} (ghostly identity list, then ghostly identity remove <id>)`);
    throw error;
  }
}

/**
 * The proof `identity remove` names, as the chats it is still shared in: a one-shot starts those alone (api.ts
 * `startOnceFound`). It started every saved chat and group, though the removal tells no other chat and no group holds
 * a proof: 34 relay requests with 12 chats and 3 groups saved, for a proof shared nowhere that needs none.
 */
function removedFrom(ctx: ApiContext, params: Params): string[] {
  return node(ctx).identities.sharedIn(ownProof(ctx, params));
}

/** What a one-shot looks up before any chat starts (api.ts `startOnceFound`). */
export const IDENTITY_LOOKUPS: Record<string, Lookup> = { "identity.remove": removedFrom };

export const IDENTITY_METHODS: Record<string, Method> = {
  async "identity.providers"() {
    return {
      providers: IDENTITY_PROVIDERS.map((p) => ({
        id: p.id, label: p.label, category: p.category, subject: p.subject ? { label: p.subject.label, placeholder: p.subject.placeholder ?? null } : null,
        signers: p.signers.map((s) => ({ id: s.id, kind: s.kind, label: s.label, headless: headless(s),
          ...(s.kind === "in-app" && s.fields ? { fields: s.fields.map((f) => ({ name: f.name, label: f.label, kind: f.kind, optional: !!f.optional })) } : {}) })),
      })),
    };
  },

  async "identity.list"(ctx) {
    return { proofs: ownProofs(ctx).map(proofJson) };
  },

  /** Starts a proof. In-app signers finish it here; the others return the statement and what to do with it. */
  async "identity.add"(ctx, params) {
    pruneDrafts();
    const checked = checkedIdentityAdd(params);
    const { p } = checked;
    if (checked.kind === "in-app") {
      const { signer, values, expected, relays, seconds } = checked;
      const signal = AbortSignal.timeout(seconds * 1000);
      // Once the signer's last step answered, nothing waits on the person any more: what fails after it (the engine's
      // check, which runs to its end past the deadline) is said as it is, never as a wait that ran out.
      let signed = false;
      // The caller's own id for this call, in each of its events: two proofs waiting on one daemon are told apart by it.
      const request = str(params, "request");
      const tag = { provider: p.id, ...(request ?{ request } : {}) };
      // What fails while the signer is asked (its connect, its key, its signature) is the signer's; the engine's own
      // steps between them keep their words.
      let asking = true;
      const ask = async <T>(step: () => Promise<T>): Promise<T> => {
        asking = true;
        try { return await step(); } finally { asking = false; }
      };
      const proof = await signer.run({
        values, signal, waitMs: seconds * 1000,
        // A link or code to approve with holds the request's secret (contract.ts): to the listeners live, never the journal.
        onAuthUrl: (url) => { ctx.hub.emitLive("identity.approval", `identity.approval:${Date.now()}`, { ...tag, url }); },
        onProgress: (message) => { ctx.hub.emit("identity.progress", `identity.progress:${Date.now()}`, { ...tag, message }); },
        onApproval: (request) => {
          if (request) ctx.hub.emitLive("identity.approval", `identity.approval:${Date.now()}`, { ...tag, ...(request.qr ? { qr: request.qr.value, label: request.qr.label } : {}), notes: request.notes ?? [] });
        },
      }, async (session) => {
        // In the form `expected` is in: a signer may answer its key another way (a Pubky key in capitals).
        const subject = canonical(p, await ask(() => session.subject()));
        if (expected !== undefined && subject !== expected) {
          const shown = (key: string) => p.publicUri?.(key) ?? key;
          throw new CliError("bad_request", `${signer.label} holds ${shown(subject)}, not ${shown(expected)}: nothing was signed`);
        }
        const { draftId, binding } = await begin(ctx, p, subject, params);
        makeRoom();
        try {
          const evidence = await ask(() => session.sign(identityStatement(binding)));
          signed = true;
          return await completed(ctx, { draftId, evidence });
        } catch (error) {
          try { await node(ctx).cancelIdentityProof({ draftId }); } catch { /* already gone */ }
          throw error;
        }
      }).catch((error: unknown) => {
        // The signer gives up with the signal's own words ("The operation was aborted due to timeout"), or its own wait's
        // at the same time ("Signer timed out"): an engine failure to a bot. Only while it was still waited on.
        if (signed || error instanceof CliError) throw error;
        if (!(signal.aborted || error instanceof SignerTimeout)) throw (relays && asking && remoteSignerError(error, relays)) || error;
        throw new CliError("timeout", `Timed out after ${seconds} s waiting for ${signer.label} to approve the ${p.label} proof: --timeout <seconds> waits longer`);
      });
      return { done: true, proof: proofJson(proof) };
    }
    const { signer } = checked;
    const { draftId, binding } = await node(ctx).beginIdentityProof({
      provider: p.id,
      subject: checked.subject,
      ...(checked.days ? { validityDays: checked.days } : {}),
    });
    // The engine dropped its oldest draft as this one began, refused next or not: this map forgets it too.
    makeRoom();
    const statement = identityStatement(binding);
    const steps = signer.instructions(statement);
    // A tool's steps with nothing to run or sign say why it cannot (a wallet and an address type it does not sign for):
    // the app shows that beside its picker, the CLI refuses with the signers that can, and keeps no draft.
    const signs = (i: SignerInstructions) => i.steps.some((s) => s.copy);
    if (signer.kind === "external-tool" && !signs(steps)) {
      try { await node(ctx).cancelIdentityProof({ draftId }); } catch { /* already gone */ }
      const can = p.signers.filter((s) => {
        if (s.kind !== "external-tool" || s.id === signer.id || !headless(s)) return false;
        try { return signs(s.instructions(statement)); } catch { return false; }
      });
      const reason = inCliWords(steps.steps[0]?.text ?? `${signer.label} cannot make this proof`).replace(/\.$/, "");
      throw new CliError("unavailable", `${reason}${can.length ? ` (here: --signer ${can.map((s) => s.id).join(" or ")})` : ""}`);
    }
    drafts.set(draftId, { draftId, provider: p.id, signer: signer.id, binding, createdAt: Date.now() });
    return { done: false, draft: draftId, provider: p.id, signer: signer.id, statement: statement.text, instructions: instructionsJson(signer, steps, draftId), expiresInSeconds: IDENTITY_DRAFT_TTL_MS / 1000 };
  },

  /** Finishes a two-step proof: what the tool printed (external-tool), or nothing (publish: the engine looks it up). */
  async "identity.complete"(ctx, params) {
    pruneDrafts();
    const draftId = str(params, "draft", true);
    const draft = drafts.get(draftId);
    if (!draft) throw noDraft(draftId);
    const p = identityProvider(draft.provider);
    const signer = signerOf(p, draft.signer);
    const statement: IdentityStatement = identityStatement(draft.binding);
    let evidence: unknown;
    try {
      if (signer.kind === "external-tool") {
        // Said where the CLI takes it, not as the API's `evidence`; `details.needs`: the CLI reads a pipe then.
        const output = str(params, "evidence");
        // The label is a name ("Sign with a key of the DID", "Another wallet"), not a noun to slot into a sentence.
        if (!output?.trim()) throw new CliError("usage", `Missing the output of the signing step (${signer.label}): give it from a file (--evidence-file f) or on stdin (… | ghostly identity complete ${draft.draftId})`, { needs: "evidence" });
        evidence = await signer.parse(output, statement);
      } else if (signer.kind === "publish") evidence = await signer.evidence(statement);
      else throw new CliError("bad_request", "This draft needs no completion");
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("bad_request", error instanceof Error ? error.message : String(error));
    }
    const proof = await completed(ctx, { draftId: draft.draftId, evidence });
    drafts.delete(draft.draftId);
    finished.set(draft.draftId, { proofId: proof.id, at: Date.now() });
    return { done: true, proof: proofJson(proof) };
  },

  async "identity.cancel"(ctx, params) {
    const draftId = str(params, "draft", true);
    // As `identity.complete` says it: a draft that is not here was never made, is done, or is another daemon's.
    if (!drafts.delete(draftId)) throw noDraft(draftId);
    await node(ctx).cancelIdentityProof({ draftId });
    return { cancelled: draftId };
  },

  async "identity.remove"(ctx, params) {
    const id = ownProof(ctx, params);
    await node(ctx).removeIdentityProof({ id });
    return { removed: id };
  },

  async "identity.share"(ctx, params) {
    // The contact keeps the proof: a contact's own name or a prefix of its id never names the chat.
    const link = ownChatOf(ctx, params);
    const proof = ownProofView(ctx, params), id = proof.id;
    // The engine refuses an expired proof in the app's words ("Make a new proof in your profile") as `engine`, a
    // Ghostly failure to a script: said here as the refusal it is, with how to make a new one. At its end, as the engine.
    if (proof.expiresAt <= Date.now() / 1000) {
      const at = new Date(proof.expiresAt * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      throw new CliError("refused", `This proof expired at ${at}, so it is not shown to a contact: ${remakeHint(proof)}`);
    }
    // The contact's app said which kinds it verifies: another one it would refuse, so it is refused here, as the app's picker does.
    const verifies = link.identities?.contactProviders;
    if (verifies && !verifies.includes(proof.provider)) {
      const kind = IDENTITY_PROVIDERS.find((p) => p.id === proof.provider)?.label ?? proof.provider;
      throw new CliError("refused", `Your contact's app cannot verify ${kind} yet, so this proof is not shown to them: share another kind (ghostly identity list)`);
    }
    await node(ctx).shareIdentityProof({ linkId: link.id, id });
    return { chat: link.id, shared: id };
  },

  async "identity.withdraw"(ctx, params) {
    // As `identity.share`: a contact's own name or a prefix of its id never names the chat.
    const link = ownChatOf(ctx, params);
    const id = str(params, "id", true);
    if (!link.identities?.shared.some((s) => s.id === id)) throw new CliError("not_found", `No identity proof ${shownValue(id)} shared in this chat (ghostly identity contact ${link.id})`);
    await node(ctx).withdrawIdentityProof({ linkId: link.id, id });
    return { chat: link.id, withdrawn: id };
  },

  /** What a contact shared in a chat, as this device checked it, and what this side shares there. */
  async "identity.contact"(ctx, params) {
    const link = chatOf(ctx, params);
    const view = link.identities;
    return {
      chat: link.id, support: view?.support ?? false,
      received: (view?.received ?? []).map((r) => ({ id: r.id, provider: r.provider, subject: r.subject, status: r.status, verified: r.verified, verifiedAt: r.verifiedAt, checkedAt: r.checkedAt, expiresAt: r.expiresAt, error: r.error ?? null, recheckDue: r.recheckDue, ...(r.publicProfile ? { publicProfile: r.publicProfile } : {}) })),
      shared: view?.shared ?? [],
    };
  },

  async "identity.recheck"(ctx, params) {
    const link = chatOf(ctx, params);
    const id = str(params, "id", true);
    if (!link.identities?.received.some((r) => r.id === id)) throw new CliError("not_found", `No identity proof ${shownValue(id)} from this contact (ghostly identity contact ${link.id})`);
    // The engine checks nothing without the network: try again once it is on, not a Ghostly failure.
    await node(ctx).recheckIdentityProof({ linkId: link.id, id }).catch((error: unknown) => {
      if (error instanceof Error && error.message.startsWith("Offline: ")) throw new CliError("unavailable", error.message);
      throw error;
    });
    return IDENTITY_METHODS["identity.contact"](ctx, { chat: link.id });
  },
};
