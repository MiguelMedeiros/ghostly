// covers: nostr.social.profile, nostr.social.publish, app.i18n
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { NostrContactView, NostrOwnView } from "@ghostly/browser/nostr/types";
import { NostrContactCard } from "../../components/nostr/NostrContactCard";
import { NostrSection } from "../../components/nostr/NostrSection";
import { english } from "../../lib/english";
import { problemLine, problemText } from "../../lib/problemText";
import { translateWith } from "../../locales/translate";
import { fakeEngine } from "../fakeEngine";
import { LANGUAGES, LOCALES } from "../i18n/locales";
import { renderApp } from "../render";

/*
 * The Nostr cards' own refusals (packages/browser/src/engine/nostrSocial.ts, nostr/social.ts): Post, Update profile,
 * Follow and Unfollow in the publish dialog, and a load that failed. They reach the person through problemLine and read
 * in English in every language ("The website (https://…) is not valid", "This draft is too old. Start again."). Every
 * fixed text those files throw is read here from its source, so a new one the app does not say in the language fails.
 * A load that failed is also kept by the engine (`view.error`), and the contact's and the person's own Nostr cards
 * showed that one as it came, English and unfiltered, once nothing on the page had caught it (auto-load, a card
 * opened again).
 */

const ROOT = join(fileURLToPath(import.meta.url), "../../../../../..");
const SOURCES = ["packages/browser/src/engine/nostrSocial.ts", "packages/browser/src/nostr/social.ts"];
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
const unescape = (text: string) => text.replace(/\\(["'])/g, "$1");

function fixedRefusals(): string[] {
  const found = SOURCES.flatMap((path) => [...source(path).matchAll(/new Error\((["'])((?:(?!\1)[^\\]|\\.)+)\1\)/g)].map((m) => m[2]!));
  return [...new Set(found.map(unescape))];
}

/** Every text built with values: its fixed parts, as a pattern a sample must fit. */
function builtRefusals(): { template: string; pattern: RegExp }[] {
  return SOURCES.flatMap((path) => [...source(path).matchAll(/new Error\(`((?:[^`\\]|\\.)*)`\)/g)].map((m) => {
    const template = m[1]!;
    const parts = template.split(/\$\{(?:[^{}]|\{[^}]*\})*\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return { template, pattern: new RegExp(`^${parts.join("[\\s\\S]*")}$`) };
  }));
}

/** Each profile field's own refusal: `${what} is not valid`, with `what` as profileTemplate names the field. */
function fieldRefusals(): string[] {
  return [...source("packages/browser/src/nostr/social.ts").matchAll(/set\("\w+", fields\.\w+, [^;]*, "([^"]+)"\);/g)].map((m) => `${m[1]} is not valid`);
}

/** Never shown: the engine's call names its action itself. */
const NEVER_SHOWN = ["Unknown action"];

/** A thrown example of each built text, with values as the engine fills them. */
const SAMPLES = [
  "A note is at most 4000 characters",
  "At most 2000 follows",
  "No relay accepted it: wss://relay.example: blocked: rate-limited; wss://nos.example: error: auth-required",
];

const others = LANGUAGES.filter((language) => language !== "en");
const pt = translateWith(LOCALES.pt, "pt");

describe("every refusal of the Nostr cards is said in the app's language", () => {
  const fixed = fixedRefusals().filter((text) => !NEVER_SHOWN.includes(text));
  const fields = fieldRefusals();

  it("reads them from the sources", () => {
    // 19 when this test was written: far fewer means the patterns no longer find them.
    expect(fixed.length).toBeGreaterThanOrEqual(18);
    for (const line of ["Publishing on Nostr is off. Turn it on in Identities → Nostr first.", "This draft is too old. Start again.", "Already followed",
      "The signer changed the event; nothing was published"]) expect(fixed).toContain(line);
    expect(fields).toEqual(["The handle is not valid", "The name is not valid", "The bio is not valid", "The picture address (https://…) is not valid",
      "The NIP-05 address (name@domain) is not valid", "The website (https://…) is not valid"]);
  });

  it("has a sample of every refusal built with values", () => {
    const missing = builtRefusals().filter(({ template, pattern }) => !template.includes("is not valid") && !SAMPLES.some((s) => pattern.test(s)));
    expect(missing.map(({ template }) => template)).toEqual([]);
  });

  it.each(others)("in %s, none of them in English", (language) => {
    const t = translateWith(LOCALES[language], language);
    const inEnglish = [...fixed, ...fields, ...SAMPLES].filter((text) => {
      const problem = problemText(new Error(text), t);
      const line = problemLine(new Error(text), t);
      return problem.title === problemText(new Error(text), english).title || line.includes(text) || line.includes("{{") || line.includes("errors.");
    });
    expect(inEnglish).toEqual([]);
  });

  it("in Portuguese, the lines a person meets", () => {
    const line = (text: string) => problemLine(new Error(text), pt);
    expect(line("The website (https://…) is not valid")).toBe("O site (https://…) não é válido");
    expect(line("Publishing on Nostr is off. Turn it on in Identities → Nostr first.")).toBe("Publicar no Nostr está desligado. Ligue primeiro em Identidades → Nostr.");
    expect(line("This draft is too old. Start again.")).toBe("Este rascunho é antigo demais. Comece de novo.");
    expect(line("Your signer holds a different key than this identity")).toBe("Seu assinador tem uma chave diferente da desta identidade. Nada foi publicado.");
    expect(line("A note is at most 4000 characters")).toBe("Uma nota tem no máximo 4000 caracteres");
    // The relays' own reasons are English from the relays: behind the ⓘ, not in the line.
    const refused = problemText(new Error(SAMPLES[2]), pt);
    expect(refused.title).toBe("Nenhum relay aceitou");
    expect(refused.next).toBe("Nada foi publicado.");
    expect(refused.detail).toBe(SAMPLES[2]);
  });
});

describe("a Nostr load that failed, as the engine keeps it", () => {
  const nostr = (own: NostrOwnView[] = []) => ({ own, settings: { relays: ["wss://relay.test"], autoLoadProfiles: true, publish: false } });

  it("on a contact's card, is said in the app's language", () => {
    const view: NostrContactView = { subject: "b".repeat(64), npub: "npub1contact", error: "No relay answered" };
    renderApp(<NostrContactCard linkId="link-1" view={view} name="Alice" />, { language: "pt" });
    act(() => fakeEngine.update({ nostr: nostr() }));
    expect(screen.getByTestId("nostr-contact-error")).toHaveTextContent("Os relays não responderam. Verifique sua conexão e tente de novo.");
  });

  it("on the person's own card, is said in the app's language", () => {
    renderApp(<NostrSection />, { language: "pt" });
    act(() => fakeEngine.update({ nostr: nostr([{ subject: "a".repeat(64), npub: "npub1own", error: "Offline: turn the network on first" }]) }));
    expect(screen.getByTestId("nostr-own-error")).toHaveTextContent("Você está offline: fique online primeiro");
  });
});
