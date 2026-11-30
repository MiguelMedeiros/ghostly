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
 * Pair companion's refusals of what was typed (agents#9893): the engine's own line, `companion-bad-key: peerKey must be
 * a 52-char z-base-32 deviceId…`, showed at the foot of the section in every language. Each is said in the app's
 * language right under the field it is about, which is marked invalid, points at it and takes the focus back.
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

const TYPED = {
  notCode: "hello world",
  badCode: "ghostly-companion:v1:zzzz",
  badJson: "{not json",
  ownKey: OWN_KEY,
  nameEmpty: `client:${PEER_KEY}:`,
  nameTooLong: `client:${PEER_KEY}:${"a".repeat(70)}`,
} as const;

const SAID: Record<"en" | "pt" | "ar", Record<keyof typeof TYPED, string>> = {
  en: {
    notCode: "This is not a pairing code or a device key. Paste the pairing code another device shows, or the device key ghostly companion status prints on your companion.",
    badCode: "This is not a pairing code or a device key",
    badJson: "This is not a pairing code or a device key",
    ownKey: "That is this device's own key. Paste the code or key of the device to pair with.",
    nameEmpty: "The name after ':' is empty. Write a name after it, or take the ':' out.",
    nameTooLong: "The name after ':' is longer than 64 characters",
  },
  pt: {
    notCode: "Isto não é um código de pareamento nem uma chave de dispositivo",
    badCode: "Isto não é um código de pareamento nem uma chave de dispositivo",
    badJson: "Isto não é um código de pareamento nem uma chave de dispositivo",
    ownKey: "Essa é a chave deste próprio dispositivo. Cole o código ou a chave do dispositivo com que quer parear.",
    nameEmpty: "O nome depois de ':' está vazio. Escreva um nome depois dele, ou tire o ':'.",
    nameTooLong: "O nome depois de ':' tem mais de 64 caracteres",
  },
  ar: {
    notCode: "هذا ليس رمز إقران ولا مفتاح جهاز",
    badCode: "هذا ليس رمز إقران ولا مفتاح جهاز",
    badJson: "هذا ليس رمز إقران ولا مفتاح جهاز",
    ownKey: "هذا مفتاح هذا الجهاز نفسه",
    nameEmpty: "الاسم بعد «:» فارغ",
    nameTooLong: "الاسم بعد «:» أطول من 64 حرفًا",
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
    await user.click(screen.getByTestId("companion-pair-submit"));

    const line = await screen.findByTestId("companion-code-error");
    expect(line.textContent).toContain(said);
    expect(code).toHaveAttribute("aria-invalid", "true");
    expect(code).toHaveAttribute("aria-describedby", line.id);
    await waitFor(() => expect(code).toHaveFocus());
    // Neither the engine's code nor its words, and not at the foot of the section.
    const section = screen.getByTestId("profile-companion");
    expect(section.textContent).not.toMatch(/companion-|peerKey|deviceId|z-base-32|base64url/);
    expect(screen.queryByTestId("companion-error")).toBeNull();
    expect(screen.queryByTestId("companion-secret-error")).toBeNull();
  });

  it("the line goes, and the field is no longer marked, once the person types again", async () => {
    const { user, code } = await openPairing("en");
    await user.click(code);
    await user.paste("hello world");
    await user.click(screen.getByTestId("companion-pair-submit"));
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
    await user.click(screen.getByTestId("companion-pair-submit"));

    const line = await screen.findByTestId("companion-secret-error");
    expect(line.textContent).toBe("O segredo compartilhado não é válido. Cole-o inteiro, como ghostly companion status --show-secret mostra no seu companion.");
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
