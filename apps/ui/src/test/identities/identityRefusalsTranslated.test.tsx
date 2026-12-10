// covers: proofs.page, proofs.share, proofs.recheck, proofs.public-profile, proofs.public-activity, nostr.social.profile, app.i18n
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { english } from "../../lib/english";
import { problemLine, problemText } from "../../lib/problemText";
import { translateWith } from "../../locales/translate";
import { LANGUAGES, LOCALES } from "../i18n/locales";

/*
 * The identity engine's own refusals (packages/browser/src/engine/identities.ts): Check again or Show profile with the
 * network off, a provider with no public profile, a 33rd identity, a share racing the proof's expiry, a proof whose
 * draft was dropped. They reach the person through problemLine/problemText and read in English in every language.
 * Every fixed text the engine throws is read here from its source, so a new one the app does not say in the language
 * fails this test. The offline line public activity and Nostr cards throw (publicActivity.ts, nostrSocial.ts) too.
 */

const ROOT = join(fileURLToPath(import.meta.url), "../../../../../..");
const E = "packages/browser/src/engine";
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
const unescape = (text: string) => text.replace(/\\(["'])/g, "$1");
const QUOTED = `(["'])((?:(?!\\1)[^\\\\]|\\\\.)+)\\1`;
/** What identities.ts throws: a plain Error, a check that could not run, and the dropped draft's own class (`super`). */
const THROWN = "new (?:Error|IdentityCheckUnavailable)\\(|super\\(";

function fixedRefusals(): string[] {
  const found = [...source(`${E}/identities.ts`).matchAll(new RegExp(`(?:${THROWN})${QUOTED}\\)`, "g"))].map((m) => m[2]!);
  return [...new Set(found.map(unescape))];
}

/** The offline line of the public activity and Nostr cards, which a contact's identity card shows the same way. */
function offlineRefusals(): string[] {
  const found = [`${E}/publicActivity.ts`, `${E}/nostrSocial.ts`]
    .flatMap((path) => [...source(path).matchAll(/new Error\((["'])(Offline(?:(?!\1)[^\\]|\\.)+)\1\)/g)].map((m) => m[2]!));
  return [...new Set(found.map(unescape))];
}

/** Every text built with values: its fixed parts, as a pattern a sample must fit. */
function builtRefusals(): { template: string; pattern: RegExp }[] {
  return [...source(`${E}/identities.ts`).matchAll(new RegExp(`(?:${THROWN})\`((?:[^\`\\\\]|\\\\.)*)\``, "g"))].map((m) => {
    const template = m[1]!;
    const parts = template.split(/\$\{(?:[^{}]|\{[^}]*\})*\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return { template, pattern: new RegExp(`^${parts.join("[\\s\\S]*")}$`) };
  });
}

/**
 * Thrown inside the fetch handed to a contact's proof check with Hide my IP on, and always said again, once the check
 * fails, as the "Hide my IP from contacts is on: …" line: never shown as it is.
 */
const NEVER_SHOWN = ["${host} was not contacted"];

/** A thrown example of each built text, with values as the engine fills them. */
const SAMPLES = [
  "Choose between 1 and 365 days",
  "Choose between 1 and 14 days",
  "Hide my IP from contacts is on: pds.example.org, a server your contact chose, was not contacted",
];

const others = LANGUAGES.filter((language) => language !== "en");

describe("every refusal of the identity engine is said in the app's language", () => {
  const fixed = fixedRefusals();
  const offline = offlineRefusals();

  it("reads them from the sources", () => {
    // 13 when this test was written: far fewer means the patterns no longer find them.
    expect(fixed.length).toBeGreaterThanOrEqual(12);
    for (const line of ["Offline: turn the network on to check again", "Offline: turn the network on first", "No public profile found", "No public profile for this identity",
      "Remove an identity first", "This identity has expired. Make a new proof in your profile.", "This proof was started too long ago. Start again."]) expect(fixed).toContain(line);
    expect(offline).toEqual(["Offline: turn the network on first"]);
  });

  it("has a sample of every refusal built with values", () => {
    const missing = builtRefusals().filter(({ template, pattern }) => !NEVER_SHOWN.includes(template) && !SAMPLES.some((s) => pattern.test(s)));
    expect(missing.map(({ template }) => template)).toEqual([]);
    expect(builtRefusals().map(({ template }) => template)).toEqual(expect.arrayContaining(NEVER_SHOWN));
  });

  it.each(others)("in %s, none of them in English", (language) => {
    const t = translateWith(LOCALES[language], language);
    const inEnglish = [...fixed, ...offline, ...SAMPLES].filter((text) => {
      const problem = problemText(new Error(text), t);
      const line = problemLine(new Error(text), t);
      return problem.title === problemText(new Error(text), english).title || line.includes(text) || line.includes("{{") || line.includes("errors.");
    });
    expect(inEnglish).toEqual([]);
  });

  it("in English, each reads as the engine says it, or plainer", () => {
    const en = (text: string) => problemLine(new Error(text), english);
    for (const text of fixed.filter((line) => !["Remove an identity first", "Unknown kind of identity"].includes(line))) expect(en(text)).toBe(text);
    expect(en("Remove an identity first")).toBe("Your profile can't keep more identities. Remove one first.");
    expect(en("Choose between 1 and 365 days")).toBe("Choose between 1 and 365 days");
  });

  it("in Portuguese, the lines a person meets", () => {
    const pt = (text: string) => problemLine(new Error(text), translateWith(LOCALES.pt, "pt"));
    expect(pt("Offline: turn the network on to check again")).toBe("Você está offline: fique online para verificar de novo");
    expect(pt("Offline: turn the network on first")).toBe("Você está offline: fique online primeiro");
    expect(pt("No public profile found")).toBe("Nenhum perfil público encontrado");
    expect(pt("No public profile for this identity")).toBe("Esta identidade não tem perfil público");
    expect(pt("Remove an identity first")).toBe("Seu perfil não comporta mais identidades. Remova uma primeiro.");
    expect(pt("This identity has expired. Make a new proof in your profile.")).toBe("Esta identidade expirou. Faça uma nova prova no seu perfil.");
    expect(pt("This proof was started too long ago. Start again.")).toBe("Esta prova foi começada há tempo demais. Comece de novo.");
    expect(pt("Choose between 1 and 14 days")).toBe("Escolha entre 1 e 14 dias");
  });

  it("in Arabic, a count of days in the form its number asks for", () => {
    const ar = (text: string) => problemLine(new Error(text), translateWith(LOCALES.ar, "ar"));
    expect(ar("Choose between 1 and 14 days")).toBe("اختر بين 1 و14 يومًا");
    expect(ar("Choose between 1 and 365 days")).toBe("اختر بين 1 و365 يومًا");
    expect(ar("Choose between 1 and 7 days")).toBe("اختر بين 1 و7 أيام");
  });
});
