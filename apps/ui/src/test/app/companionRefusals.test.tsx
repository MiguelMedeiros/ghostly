// covers: devices.companion.app
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeCompanionPublicKey,
  decodeCompanionSecret32,
  parseCompanionDeviceSpec,
  parseCompanionPairingCode,
} from "@ghostly/browser/engine/companionPeer";
import type { CompanionStatusView } from "@ghostly/browser/shared/types";
import type { Language } from "../../lib/settings";
import { Profile } from "../../pages/Profile";
import { loadLocale } from "../../locales";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Pair companion's refusals of what was typed: said in the app's language (errorText.ts, #9484),
 * they still showed at the foot of the section. Each is said right under the field it is about, which is marked
 * invalid, points at it and takes the focus back; the engine's English stays behind the line's ⓘ.
 */

const OWN_KEY = "A".repeat(43);
const PEER_KEY = `${"B".repeat(42)}A`;

function status(patch: Partial<CompanionStatusView> = {}): CompanionStatusView {
  return {
    enabled: false,
    running: false,
    role: "client",
    deviceId: null,
    deviceKey: null,
    deviceSetSecret: "<hidden>",
    pairingCode: null,
    cliEnrollCommand: null,
    scopes: {},
    scopeCounts: {},
    bufferedDeltas: 0,
    readCursors: {},
    companions: [],
    devices: [],
    ...patch,
  };
}

/** Pair companion as the engine reads what was typed (engine/companionPeer.ts `pair`), this device's key being OWN_KEY. */
function pairAsTheEngine(): void {
  const own = decodeCompanionPublicKey(OWN_KEY);
  fakeEngine.on("pairCompanion", (params) => {
    const peer = params.pairingCode !== undefined ? parseCompanionPairingCode(params.pairingCode) : parseCompanionDeviceSpec(params.peerKey ?? "");
    if (params.deviceSetSecret !== undefined) decodeCompanionSecret32(params.deviceSetSecret);
    if (peer.key.every((byte, i) => byte === own[i])) throw new Error("companion-self-key: Cannot pair this device with its own companion key.");
    return status({ enabled: true, running: true });
  });
}

async function openPairing(language: Language) {
  await loadLocale(language);
  fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
  fakeEngine.on("deviceHandoffView", () => null);
  fakeEngine.on("companionStatus", () => status());
  pairAsTheEngine();
  const rendered = renderApp(<Profile />, { language });
  await rendered.user.click(await screen.findByTestId("companion-open"));
  return { ...rendered, code: await screen.findByTestId("companion-input-code") };
}

/** Save companion, then its confirm step's Pair: the engine reads what was typed only then. */
async function save(user: Awaited<ReturnType<typeof openPairing>>["user"]) {
  await user.click(screen.getByTestId("companion-pair-submit"));
  await user.click(await screen.findByTestId("companion-pair-confirm-submit"));
}

const TYPED = {
  notCode: "hello world",
  badCode: "ghostly-companion:v1:zzzz",
  badJson: "{not json",
  ownKey: OWN_KEY,
  nameEmpty: `client:${PEER_KEY}:`,
  nameTooLong: `client:${PEER_KEY}:${"a".repeat(70)}`,
} as const;

/** The line's title, then its next step when it has one. */
const SAID: Record<"en" | "pt" | "ar", Record<keyof typeof TYPED, readonly [string, string?]>> = {
  en: {
    notCode: ["This is not a companion key or pairing code", "Copy the pairing code again from your companion."],
    badCode: ["This pairing code is damaged", "Copy the whole code again from your companion."],
    badJson: ["This pairing code is damaged", "Copy the whole code again from your companion."],
    ownKey: ["This is this device's own key", "Copy the pairing code again from your companion."],
    nameEmpty: ["There is no name after the colon", "Add a name, or take the colon out."],
    nameTooLong: ["A companion's name can be at most 64 characters"],
  },
  pt: {
    notCode: ["Isto não é uma chave de companion nem um código de pareamento", "Copie o código de pareamento de novo do seu companion."],
    badCode: ["Este código de pareamento está danificado", "Copie o código inteiro de novo do seu companion."],
    badJson: ["Este código de pareamento está danificado", "Copie o código inteiro de novo do seu companion."],
    ownKey: ["Esta é a chave deste próprio dispositivo", "Copie o código de pareamento de novo do seu companion."],
    nameEmpty: ["Não há nome depois dos dois-pontos", "Escreva um nome, ou tire os dois-pontos."],
    nameTooLong: ["O nome de um companion pode ter no máximo 64 caracteres"],
  },
  ar: {
    notCode: ["هذا ليس مفتاح مرافق ولا رمز إقران", "انسخ رمز الإقران مرة أخرى من المرافق."],
    badCode: ["رمز الإقران هذا تالف", "انسخ الرمز كاملًا مرة أخرى من المرافق."],
    badJson: ["رمز الإقران هذا تالف", "انسخ الرمز كاملًا مرة أخرى من المرافق."],
    ownKey: ["هذا مفتاح هذا الجهاز نفسه", "انسخ رمز الإقران مرة أخرى من المرافق."],
    nameEmpty: ["لا يوجد اسم بعد النقطتين", "أضف اسمًا، أو احذف النقطتين."],
    nameTooLong: ["يمكن أن يتكون اسم المرافق من 64 حرفًا على الأكثر"],
  },
};

afterEach(() => {
  localStorage.clear();
  fakeEngine.reset?.();
});

describe("Pair companion says what it refuses under the field, in the app's language", () => {
  const cases = (["en", "pt", "ar"] as const).flatMap((language) =>
    (Object.keys(TYPED) as (keyof typeof TYPED)[]).map((which) => ({ language, which, typed: TYPED[which], said: SAID[language][which] })),
  );

  it.each(cases)("$language: $which ($typed)", async ({ language, typed, said }) => {
    const { user, code } = await openPairing(language);
    await user.click(code);
    await user.paste(typed);
    await save(user);

    const line = await screen.findByTestId("companion-code-error");
    expect(screen.getByTestId("companion-code-refusal-title")).toHaveTextContent(said[0]);
    if (said[1]) expect(screen.getByTestId("companion-code-refusal-next")).toHaveTextContent(said[1]);
    else expect(screen.queryByTestId("companion-code-refusal-next")).toBeNull();
    expect(code).toHaveAttribute("aria-invalid", "true");
    expect(code).toHaveAttribute("aria-describedby", line.id);
    await waitFor(() => expect(code).toHaveFocus());
    // Neither the engine's code nor its words, and not at the foot of the section.
    const section = screen.getByTestId("profile-companion");
    expect(section.textContent).not.toMatch(/companion-|peerKey|deviceId|z-base-32|base64url/);
    expect(screen.queryByTestId("companion-error")).toBeNull();
    expect(screen.queryByTestId("companion-secret-error")).toBeNull();
  });

  it("the engine's English for a refused code is behind the line's ⓘ, as at the foot of the section it was", async () => {
    const { user, code } = await openPairing("ar");
    await user.click(code);
    await user.paste("hello world");
    await save(user);

    await user.click(await screen.findByTestId("companion-code-refusal-info"));
    expect(screen.getByTestId("companion-code-refusal-details")).toHaveTextContent(/^companion-bad-key: peerKey must be/);
  });

  it("the line goes, and the field is no longer marked, once the person types again", async () => {
    const { user, code } = await openPairing("en");
    await user.click(code);
    await user.paste("hello world");
    await save(user);
    await screen.findByTestId("companion-code-error");

    await user.type(code, "!");
    expect(screen.queryByTestId("companion-code-error")).toBeNull();
    expect(code).not.toHaveAttribute("aria-invalid");
    expect(code).not.toHaveAttribute("aria-describedby");
  });

  it("a bad Shared secret is said under that field, which takes the focus", async () => {
    const { user, code } = await openPairing("pt");
    await user.click(code);
    await user.paste(PEER_KEY);
    const secret = screen.getByTestId("companion-input-secret");
    await user.click(secret);
    await user.paste("not a secret");
    await save(user);

    const line = await screen.findByTestId("companion-secret-error");
    expect(line).toHaveTextContent("Este segredo compartilhado não é válido");
    expect(line).toHaveTextContent("Copie de novo, ou deixe em branco ao colar um código de pareamento.");
    expect(secret).toHaveAttribute("aria-invalid", "true");
    expect(secret).toHaveAttribute("aria-describedby", line.id);
    await waitFor(() => expect(secret).toHaveFocus());
    expect(code).not.toHaveAttribute("aria-invalid");
  });

  it("a status error keeps its place at the foot of the section, said in the app's language", async () => {
    await loadLocale("pt");
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => {
      throw new Error("companion-storeUnavailable: Could not read the saved companion sync settings; nothing was changed. Try again.");
    });
    const { user } = renderApp(<Profile />, { language: "pt" });
    await user.click(await screen.findByTestId("companion-open"));

    const notice = await screen.findByTestId("companion-error");
    expect(notice).toHaveTextContent("Não foi possível ler as configurações da sincronização companion");
    expect(notice).toHaveTextContent("Nada foi alterado. Tente de novo.");
    expect(notice.textContent).not.toMatch(/companion-storeUnavailable/);
  });
});
