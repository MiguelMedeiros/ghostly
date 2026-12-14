// covers: proofs.atproto, proofs.oidc, proofs.nostr, proofs.pubky, did.dht.profile, app.i18n
import { act, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ProfileDidView } from "@ghostly/browser/shared/types";
import { AddIdentityDialog } from "../../components/identities/AddIdentityDialog";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { english } from "../../lib/english";
import { problemLine, problemText } from "../../lib/problemText";
import { translateWith } from "../../locales/translate";
import { LANGUAGES, LOCALES } from "../i18n/locales";
import { renderApp } from "../render";
import { proofView } from "./views";

/*
 * What Add's sign-in and signer steps throw as a plain Error (an AT Protocol or provider pop-up blocked, another account
 * signed in, a mistyped bunker:// link, no NIP-07 signer, a Pubky Ring grant or cookie refused) and what the public DID
 * refuses when an identity is listed. Add says them with problemText, the DID's card with problemLine, and they read in
 * English in every language. Every fixed text those files throw is read here from its source, so a new one the app does
 * not say in the language fails this test.
 */

const ROOT = join(fileURLToPath(import.meta.url), "../../../../../..");
const B = "packages/browser/src";
const SOURCES = [
  `${B}/proofs/atproto/oauth.ts`,
  `${B}/proofs/atproto/popup.ts`,
  `${B}/proofs/oidc/popup.ts`,
  `${B}/proofs/oidc/flow.ts`,
  `${B}/proofs/nostr.ts`,
  `${B}/proofs/pubky.ts`,
  `${B}/engine/did.ts`,
];
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
const unescape = (text: string) => text.replace(/\\(["'])/g, "$1");

function fixedRefusals(): string[] {
  const found = SOURCES.flatMap((path) => [...source(path).matchAll(/new Error\((["'])((?:(?!\1)[^\\]|\\.)+)\1\)/g)].map((m) => m[2]!));
  return [...new Set(found.map(unescape))];
}

/**
 * Never shown as a refusal: a cancel only follows the person's own (the dialogs drop an aborted error), and the DID's
 * key is loaded with the profile, before any screen can ask for it.
 */
const NEVER_SHOWN = ["Signing cancelled", "Signer request cancelled", "The profile's DID is not loaded yet", "The profile's DID is not loaded"];

const others = LANGUAGES.filter((language) => language !== "en");
const pt = translateWith(LOCALES.pt, "pt");

describe("every sign-in, signer and public DID refusal is said in the app's language", () => {
  const fixed = fixedRefusals().filter((text) => !NEVER_SHOWN.includes(text));

  it("reads them from the sources", () => {
    // 25 when this test was written: far fewer means the pattern no longer finds them.
    expect(fixed.length).toBeGreaterThanOrEqual(22);
    for (const line of ["Allow pop-ups for Ghostly to sign in.", "You logged in to another account than the one you typed. Nothing was published.",
      "Invalid bunker connection URL", "Use secure wss:// relays (ws:// is allowed only on loopback for local testing)",
      "The homeserver of this Pubky key publishes no address a browser can reach", "Your DID has no room for another identity (1000 bytes). Take one out first.",
      "Invalid sign-in nonce"]) expect(fixed).toContain(line);
  });

  it.each(others)("in %s, none of them in English", (language) => {
    const t = translateWith(LOCALES[language], language);
    const inEnglish = fixed.filter((text) => {
      const problem = problemText(new Error(text), t);
      const line = problemLine(new Error(text), t);
      return problem.title === problemText(new Error(text), english).title || line.includes(text) || line.includes("{{") || line.includes("errors.");
    });
    expect(inEnglish).toEqual([]);
  });

  it("in Portuguese, the lines a person meets most", () => {
    const line = (text: string) => problemLine(new Error(text), pt);
    expect(line("Allow pop-ups for Ghostly to sign in.")).toBe("Seu navegador bloqueou a janela de login. Permita pop-ups para o Ghostly e tente de novo.");
    expect(line("You logged in to another account than the one you typed. Nothing was published."))
      .toBe("Você entrou em outra conta, não na que digitou. Nada foi publicado.");
    expect(line("Invalid bunker connection URL")).toBe("Esse link bunker:// não é válido. Copie de novo do seu assinador.");
    expect(line("Use secure wss:// relays (ws:// is allowed only on loopback for local testing)"))
      .toBe("O link bunker:// precisa usar relays wss:// seguros. ws:// só funciona neste aparelho, para testes locais.");
    expect(line("That is not a handle (like alice.bsky.social)")).toBe("Isso não é um identificador. Digite um como alice.bsky.social.");
  });

  it("in Arabic, the Latin tokens read left to right", () => {
    const ar = (text: string) => problemLine(new Error(text), translateWith(LOCALES.ar, "ar"));
    expect(ar("Invalid bunker connection URL")).toContain("\u2066bunker://\u2069");
    expect(ar("Use secure wss:// relays (ws:// is allowed only on loopback for local testing)")).toContain("\u2066wss://\u2069");
  });
});

describe("the refusals where they are shown", () => {
  it("Add → Nostr says a bunker:// link the signer refuses in the language", async () => {
    const { user } = renderApp(<AddIdentityDialog onClose={() => {}} />, { language: "pt" });
    await user.click(screen.getByTestId("add-identity-nostr"));
    await user.type(screen.getByTestId("add-identity-field-bunker"), "bunker://abc");
    await user.click(screen.getByTestId("add-identity-start"));
    const error = await screen.findByTestId("add-identity-error");
    expect(error).toHaveTextContent("Esse link bunker:// não é válido");
    expect(error).not.toHaveTextContent("Invalid bunker connection URL");
  });

  it("the public DID says it has no room for another identity in the language", async () => {
    const { engine, user } = renderApp(<IdentityProofsSection />, { language: "pt" });
    engine.on("setDidListed", () => { throw new Error("Your DID has no room for another identity (1000 bytes). Take one out first."); });
    const did: ProfileDidView = { id: "did:dht:cyuoqaf7itop8ohww4yn5ojg13qaq83r9zihgqntc5i9zwrfdfoo", listed: [], alsoKnownAs: [], upToDate: false };
    act(() => engine.update({ did, identityProofs: [proofView({ id: "domain", provider: "domain", subject: "example.com", publicUri: "https://example.com" })] }));
    await user.click(screen.getByTestId("identity-ghostly"));
    await user.click(screen.getAllByTestId("did-list")[0]!);
    const error = await screen.findByTestId("did-error");
    expect(error).toHaveTextContent("Seu DID não tem espaço para outra identidade. Remova uma primeiro.");
    expect(error).not.toHaveTextContent("Take one out first");
  });
});
