// covers: proofs.openpgp, proofs.nostr, proofs.pubky, proofs.atproto, proofs.oidc, app.i18n
import { screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { newIdentityBinding } from "@ghostly/core";
import { AddIdentityDialog } from "../../components/identities/AddIdentityDialog";
import { english } from "../../lib/english";
import { problemLine, problemText } from "../../lib/problemText";
import { translateWith } from "../../locales/translate";
import { LANGUAGES, LOCALES } from "../i18n/locales";
import { renderApp } from "../render";

/*
 * What the Add dialog shows when an OpenPGP, Nostr, Pubky, AT Protocol or sign-in proof is refused is the engine's
 * English (packages/browser/src/proofs): Add says it with problemText. Forty-five of the OpenPGP lines (the private key
 * pasted, a signature over other text), the Nostr and Pubky signers' wait running out, the AT Protocol server's refusal
 * and the sign-in provider's keys read in English in every language. Every one these files throw is read here from the
 * source, so a new refusal that the app does not say in the language fails this test.
 */

const ROOT = join(fileURLToPath(import.meta.url), "../../../../../..");
const P = "packages/browser/src/proofs";
/** [file, the error classes whose text Add shows]. */
const SOURCES: readonly (readonly [string, string])[] = [
  [`${P}/openpgp.ts`, "PgpProofError"],
  [`${P}/providers/openpgp.ts`, "PgpProofError"],
  [`${P}/nostr.ts`, "SignerTimeout"],
  [`${P}/pubky.ts`, "SignerTimeout|IdentityCheckUnavailable"],
  [`${P}/atproto/oauth.ts`, "AtprotoScopeError"],
  [`${P}/oidc/jwks.ts`, "IdentityCheckUnavailable"],
];
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
const unescape = (text: string) => text.replace(/\\(["'])/g, "$1");

/** Every fixed text thrown: the argument itself, or both sides of a `cond ? '…' : '…'`. */
function fixedRefusals(): string[] {
  const found = SOURCES.flatMap(([path, classes]) => {
    const text = source(path);
    return [
      ...[...text.matchAll(new RegExp(`new (?:${classes})\\((["'])((?:(?!\\1)[^\\\\]|\\\\.)+)\\1\\)`, "g"))].map((m) => m[2]!),
      ...[...text.matchAll(new RegExp(`new (?:${classes})\\([^;\\n]*? \\? (["'])((?:(?!\\1)[^\\\\]|\\\\.)+)\\1 : (["'])((?:(?!\\3)[^\\\\]|\\\\.)+)\\3\\)`, "g"))]
        .flatMap((m) => [m[2]!, m[4]!]),
    ];
  });
  return [...new Set(found.map(unescape))];
}

/** Every text built with values (a template literal): its fixed parts, as a pattern a sample must fit. */
function builtRefusals(): { template: string; pattern: RegExp }[] {
  return SOURCES.flatMap(([path, classes]) => [...source(path).matchAll(new RegExp(`new (?:${classes})\\(\`((?:[^\`\\\\]|\\\\.)*)\``, "g"))].map((m) => {
    const template = m[1]!;
    const parts = template.split(/\$\{(?:[^{}]|\{[^}]*\})*\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return { template, pattern: new RegExp(`^${parts.join("[\\s\\S]*")}$`) };
  }));
}

/** A thrown example of each built text, with values as the engine fills them (both sides of \"when it signed\"). */
const SAMPLES = [
  "This key uses RSA 16384, which Ghostly does not accept. Use Ed25519, ECDSA (P-256, P-384, P-521, brainpool) or RSA with 2048 to 8192 bits.",
  "This key uses RSA with a 65-bit public exponent, which Ghostly does not accept. Use a key made by GnuPG (exponent 65537).",
  "Paste only one public key.",
  "Paste only one signature.",
  "This key has been revoked. A revoked key proves nothing.",
  "This key has been revoked when it signed. A revoked key proves nothing.",
  "This key expired on 2025-01-01. Extend its expiry (gpg --quick-set-expire) and export it again.",
  "This key expired on 2025-01-01 when it signed. Extend its expiry (gpg --quick-set-expire) and export it again.",
  "This key is not valid: Primary key is not valid",
  "This key is not valid when it signed: Primary key is not valid",
  "The subkey that signed (0123456789ABCDEF0123456789ABCDEF01234567) has been revoked.",
  "The subkey that signed (0123456789ABCDEF0123456789ABCDEF01234567) has been revoked when it signed.",
  "The subkey that signed expired on 2025-01-01.",
  "The subkey that signed expired on 2025-01-01 when it signed.",
  "This signature expired on 2025-01-01. Sign the statement again.",
  "The subkey that signed is not a valid signing subkey.",
  "The subkey that signed is not a valid signing subkey when it signed.",
  "The key that signed is not a valid signing key.",
  "The key that signed is not a valid signing key when it signed.",
  "Could not read this public key: Misformed armored text",
  "Could not read this signature: Misformed armored text",
  "Could not read this signed text: Misformed armored text",
  "This signature was made by another key (0123456789ABCDEF), not the public key given.",
  "keys.openpgp.org answered 503. Paste your public key instead.",
  "The homeserver homeserver.example answers on port 8443; only port 443 is contacted",
  "The homeserver homeserver.example was not contacted: example.org has no address",
  "The homeserver homeserver.example could not be reached",
  "The homeserver homeserver.example answered 502",
  "Provider keys could not be fetched: Failed to fetch",
  "Provider keys unavailable (503)",
];

const others = LANGUAGES.filter((language) => language !== "en");
const said = (text: string, language: (typeof LANGUAGES)[number]) => problemText(new Error(text), translateWith(LOCALES[language], language));

describe("every OpenPGP, Nostr, Pubky, AT Protocol and sign-in refusal Add shows is said in the app's language", () => {
  const fixed = fixedRefusals();

  it("reads them from the sources", () => {
    // 45 when this test was written: far fewer means the patterns no longer find them.
    expect(fixed.length).toBeGreaterThanOrEqual(40);
    expect(fixed).toContain("This is a PRIVATE key. Never paste it anywhere: Ghostly only needs your public key (gpg --armor --export).");
    expect(fixed).toContain("This signs different text. Sign exactly the statement shown, without editing it.");
    expect(fixed).toContain("Paste an armored public key: it starts with -----BEGIN PGP PUBLIC KEY BLOCK-----.");
    expect(fixed).toContain("Signer timed out. Your Ghostly identity is unchanged.");
    expect(fixed).toContain("Nobody approved the request in time. Start again for a new one.");
    expect(fixed).toContain("Your server did not let Ghostly write its record. Choose \"Your server, full access\" to try again.");
  });

  it("has a sample of every refusal built with values", () => {
    const missing = builtRefusals().filter(({ pattern }) => !SAMPLES.some((s) => pattern.test(s)));
    expect(missing.map(({ template }) => template)).toEqual([]);
  });

  it.each(others)("in %s, none of them in English", (language) => {
    const t = translateWith(LOCALES[language], language);
    const inEnglish = [...fixed, ...SAMPLES].filter((text) => {
      const problem = said(text, language);
      const line = problemLine(new Error(text), t);
      return problem.title === problemText(new Error(text), english).title || line.includes(text) || line.includes("{{");
    });
    expect(inEnglish).toEqual([]);
  });

  it("in Portuguese, the lines the issue named", () => {
    const pt = (text: string) => problemLine(new Error(text), translateWith(LOCALES.pt, "pt"));
    expect(pt("This is a PRIVATE key. Never paste it anywhere: Ghostly only needs your public key (gpg --armor --export)."))
      .toBe("Isto é uma chave PRIVADA. Nunca a cole em lugar nenhum: o Ghostly só precisa da sua chave pública (gpg --armor --export).");
    expect(pt("This signs different text. Sign exactly the statement shown, without editing it."))
      .toBe("Isto assina outro texto. Assine exatamente a declaração mostrada, sem editá-la.");
    expect(pt("This key expired on 2025-01-01. Extend its expiry (gpg --quick-set-expire) and export it again."))
      .toBe("Esta chave expirou em 2025-01-01. Estenda a validade dela (gpg --quick-set-expire) e exporte-a de novo.");
    expect(pt("keys.openpgp.org answered 503. Paste your public key instead.")).toBe("keys.openpgp.org respondeu 503. Cole sua chave pública em vez disso.");
    expect(pt("Signer timed out. Your Ghostly identity is unchanged.")).toBe("O assinador não respondeu a tempo. Sua identidade do Ghostly não mudou.");
    expect(pt("Nobody approved the request in time. Start again for a new one.")).toBe("Ninguém aprovou o pedido a tempo. Comece de novo para um novo pedido.");
    expect(pt("Your server did not let Ghostly write its record. Choose \"Your server, full access\" to try again."))
      .toBe("Seu servidor não deixou o Ghostly gravar o registro dele. Escolha \"Seu servidor, acesso total\" para tentar de novo.");
  });

  it("in Arabic, a few of them", () => {
    const ar = (text: string) => problemLine(new Error(text), translateWith(LOCALES.ar, "ar"));
    expect(ar("This signs different text. Sign exactly the statement shown, without editing it.")).toBe("هذا يوقّع نصًا مختلفًا. وقّع البيان المعروض كما هو تمامًا، دون تعديله.");
    expect(ar("Signer timed out. Your Ghostly identity is unchanged.")).toBe("لم يردّ الموقِّع في الوقت المحدد. لم تتغيّر هويتك في Ghostly.");
    expect(ar("Nobody approved the request in time. Start again for a new one.")).toBe("لم يوافق أحد على الطلب في الوقت المحدد. ابدأ من جديد للحصول على طلب جديد.");
  });

  it("keeps a parser's reason, a fingerprint and a provider's status out of the line, behind the ⓘ", () => {
    for (const raw of ["Could not read this public key: Misformed armored text", "The subkey that signed (0123456789ABCDEF0123456789ABCDEF01234567) has been revoked.", "Provider keys unavailable (503)"]) {
      const problem = said(raw, "pt");
      expect(problem.detail).toBe(raw);
      expect(problemLine(new Error(raw), translateWith(LOCALES.pt, "pt"))).not.toMatch(/Misformed|0123456789ABCDEF|503/);
    }
  });
});

describe("Add → OpenPGP says the refusal in the language", () => {
  const FINGERPRINT = "0123456789ABCDEF0123456789ABCDEF01234567";
  async function pasteInto(language: "pt" | "ar", pasted: string) {
    const { user, engine } = renderApp(<AddIdentityDialog onClose={vi.fn()} />, { language });
    engine.on("beginIdentityProof", () => ({ draftId: "d1", binding: newIdentityBinding({ provider: "openpgp", subject: FINGERPRINT, validitySeconds: 90 * 86400 }).binding }));
    const card = screen.queryByTestId("add-identity-openpgp");
    if (!card) await user.click(screen.getByTestId("add-identity-advanced"));
    await user.click(screen.getByTestId("add-identity-openpgp"));
    await user.type(screen.getByTestId("add-identity-subject"), FINGERPRINT);
    await vi.waitFor(() => expect(screen.getByTestId("add-identity-start")).not.toBeDisabled(), { timeout: 3000 });
    await user.click(screen.getByTestId("add-identity-start"));
    await user.click(await screen.findByTestId("add-identity-paste"));
    await user.paste(pasted);
    await user.click(screen.getByTestId("add-identity-finish"));
    return screen.findByTestId("add-identity-error");
  }

  it("in Portuguese, a private key pasted", async () => {
    const error = await pasteInto("pt", "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQdGBF...\n-----END PGP PRIVATE KEY BLOCK-----");
    expect(error).toHaveTextContent("Isto é uma chave PRIVADA");
    expect(error).toHaveTextContent("Nunca a cole em lugar nenhum: o Ghostly só precisa da sua chave pública (gpg --armor --export).");
    expect(error).not.toHaveTextContent("Never paste it");
  });

  it("in Arabic, two public keys pasted", async () => {
    const key = "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmDMEZ...\n-----END PGP PUBLIC KEY BLOCK-----";
    const error = await pasteInto("ar", `${key}\n${key}`);
    expect(error).toHaveTextContent("الصق مفتاحًا عامًا واحدًا فقط");
    expect(error).not.toHaveTextContent("Paste only one");
  });
});
