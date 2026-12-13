import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PaymentRefusedNotice } from "@ghostly/browser/shared/types";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { errorText } from "../../lib/errorText";
import { timeLeft } from "../../lib/fileStatus";
import { refusedLine } from "../../lib/refusedLine";
import { transportLineDetails, type TransportEntry } from "../../lib/transportEvents";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { Services } from "../../pages/Services";
import { Settings } from "../../pages/Settings";
import { fillParams, translateWith } from "../../locales/translate";
import { profileCounts } from "../../components/identities/profileWords";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";
import { formatAmount } from "../../lib/amount";
import { formatBytes } from "../../lib/messageDetails";
import { LANGUAGES, LOCALES, appSources, lookup } from "./locales";

// covers: services.open, chats.list.delete-all, transport.timeline, proofs.public-profile, proofs.public-activity

/** Counted strings said for a count of 1: each read "1 requests", "all 1 chats", "1 times" in every language. */
const ONE = {
  "services.requestCount": { en: "· 1 request", es: "· 1 solicitud", fr: "· 1 requête", it: "· 1 richiesta", pt: "· 1 pedido", ar: "· طلب واحد", ja: "· 1 件のリクエスト", zh: "· 1 次请求" },
  "settings.deleteAllChatsConfirm": {
    en: "Delete your only chat?", es: "¿Eliminar tu único chat?", fr: "Supprimer 1 discussion\u202f?", it: "Eliminare l'unica chat?", pt: "Excluir 1 conversa?",
    ar: "حذف المحادثة الوحيدة؟", ja: "1件のチャットを削除しますか?", zh: "删除 1 个聊天?",
  },
  "connection.why.flapping": {
    en: "The live connection dropped and came back once between 14:00 and 14:05.",
    es: "La conexión directa se cayó y volvió una vez entre 14:00 y 14:05.",
    fr: "La liaison directe a coupé et est revenue 1 fois entre 14:00 et 14:05.",
    it: "La connessione diretta è caduta ed è tornata una volta tra 14:00 e 14:05.",
    pt: "A conexão direta caiu e voltou 1 vez entre 14:00 e 14:05.",
    ar: "انقطع الاتصال المباشر وعاد مرة واحدة بين 14:00 و14:05.",
    ja: "14:00 から 14:05 の間に、直接接続が 1 回切れて戻りました。",
    zh: "在 14:00 到 14:05 之间，直连断开又恢复了 1 次。",
  },
  // A public profile's counts (profileWords.ts profileCounts) and its posts the mute list hid (IdentityActivity).
  "identities.profile.following": {
    en: "1 following", es: "1 seguido", fr: "1 abonnement", it: "1 seguito", pt: "seguindo 1", ar: "يتابع حسابًا واحدًا", ja: "フォロー中 1", zh: "关注 1",
  },
  "identities.activity.hidden": {
    en: "1 hidden by your mute list.", es: "1 oculta por tu lista de silenciados.", fr: "1 masquée par votre liste de sourdine.",
    it: "1 nascosto dalla tua lista di silenziati.", pt: "1 oculta pela sua lista de silenciados.", ar: "منشور واحد مخفي بسبب قائمة الكتم لديك.",
    ja: "1 件がミュートリストにより非表示です。", zh: "1 条被你的屏蔽列表隐藏。",
  },
  // A BOLT 12 offer's amount in millisats (MoneyFormatsBubble), the unit borrowed in every language as `wallet.sats` is.
  "payments.formats.millisats": {
    en: "1 millisat", es: "1 millisat", fr: "1 millisat", it: "1 millisat", pt: "1 millisat", ar: "1 millisat", ja: "1 millisat", zh: "1 millisat",
  },
} as const;

/** Languages whose counted nouns and adjectives change at 1, where a key said for any count needs its `_one` form. */
const SINGULAR_AT_ONE = ["es", "fr", "it", "pt"] as const;
/** An Identities string that reads right at 1 in a language without a `_one` form: the number stands after its verb. */
const SAME_AT_ONE: Record<string, readonly string[]> = { pt: ["identities.profile.following"] };

const flapped: TransportEntry = { id: "f1", kind: "flapping", count: 1, live: false, since: 0, at: 5 * 60_000 };
const clock = (at: number) => (at === 0 ? "14:00" : "14:05");

describe("a counted string said for 1, in every language", () => {
  it.each(LANGUAGES)("%s: one pending request on Services, Delete all chats with one chat, a link that came back once", (language) => {
    const t = translateWith(LOCALES[language], language);
    expect(t("services.requestCount", { count: 1 })).toBe(ONE["services.requestCount"][language]);
    expect(t("settings.deleteAllChatsConfirm", { count: 1 })).toBe(ONE["settings.deleteAllChatsConfirm"][language]);
    const why = transportLineDetails(flapped, "Ana", clock, t).find((row) => row.label === t("connection.detail.why"))!.value;
    expect(why).toBe(ONE["connection.why.flapping"][language]);
  });

  it.each(LANGUAGES)("%s: a public profile following one account, one post hidden by the mute list", (language) => {
    const t = translateWith(LOCALES[language], language);
    expect(profileCounts({ following: 1 }, t)).toBe(ONE["identities.profile.following"][language]);
    expect(t("identities.activity.hidden", { count: 1 })).toBe(ONE["identities.activity.hidden"][language]);
  });

  // The amount comes written in the language ("1.001" in Portuguese, "1 001" in French): one number, a thousand and one.
  it.each(LANGUAGES)("%s: a BOLT 12 offer for 1 millisat in the singular, for 1,001 in the plural", (language) => {
    const t = translateWith(LOCALES[language], language);
    expect(t("payments.formats.millisats", { amount: "1" })).toBe(ONE["payments.formats.millisats"][language]);
    const thousandAndOne = formatAmount(1001, language);
    expect(t("payments.formats.millisats", { amount: thousandAndOne })).toBe(lookup(language, "payments.formats.millisats")!.replace("{{amount}}", thousandAndOne));
  });

  it.each([
    ["fr", "2 abonnements", "2 masquées par votre liste de sourdine."],
    ["es", "2 seguidos", "2 ocultas por tu lista de silenciados."],
    ["it", "2 seguiti", "2 nascosti dalla tua lista di silenziati."],
    ["pt", "seguindo 2", "2 ocultas pela sua lista de silenciados."],
  ] as const)("%s still says 2 followed accounts and 2 hidden posts in the plural", (language, following, hidden) => {
    const t = translateWith(LOCALES[language], language);
    expect(profileCounts({ following: 2 }, t)).toBe(following);
    expect(t("identities.activity.hidden", { count: 2 })).toBe(hidden);
  });

  // Every other Identities count picks its own key for 1 (`count === 1 ? t("…One") : …`); one said for any count has
  // to have its `_one` form where the words change at 1, or reads "1 abonnements", "1 ocultas".
  it("an Identities string said for any count has its form for 1 in Spanish, French, Italian and Portuguese", () => {
    const anyCount = Object.values(appSources()).flatMap((source) => source.split("\n"))
      .filter((line) => !/===\s*1\s*\?/.test(line))
      .flatMap((line) => [...line.matchAll(/\bt\("(identities\.[\w.]+)",\s*\{[^}]*\bcount\b/g)].map((m) => m[1]!));
    expect(anyCount).toEqual(expect.arrayContaining(["identities.activity.hidden", "identities.profile.following"]));
    const missing = [...new Set(anyCount)].flatMap((key) => SINGULAR_AT_ONE
      .filter((language) => lookup(language, `${key}_one`) === undefined && !SAME_AT_ONE[language]?.includes(key))
      .map((language) => `${language} ${key}`));
    expect(missing).toEqual([]);
  });

  // Said for any count outside Identities, their words agree with the number in these languages: at 1 they read
  // "1 sélectionnés", "1 nouveaux", "Tâches, 1 actives", "1 disponibles" (Forward's select bar, Jump to latest, Tasks,
  // the profile switcher, an app's files sheet, a wallet's source picker, a Fedimint restore that kept one federation).
  const SAID_FOR_ONE: readonly [key: string, params: Record<string, string | number>, one: Record<(typeof SINGULAR_AT_ONE)[number], string>, two: string][] = [
    ["chat.forward.selected", { count: "1" }, { es: "1 seleccionado", fr: "1 sélectionné", it: "1 selezionato", pt: "1 selecionada" }, "2 sélectionnés"],
    ["chat.jump.count", { count: 1 }, { es: "1 nuevo", fr: "1 nouveau", it: "1 nuovo", pt: "1 nova" }, "2 nouveaux"],
    ["cards.panel.activeCount", { count: 1 }, { es: "1 activa", fr: "1 active", it: "1 in corso", pt: "1 ativa" }, "2 actives"],
    ["cards.panel.buttonCount", { count: 1 }, { es: "Tareas, 1 activa", fr: "Tâches, 1 active", it: "Attività, 1 in corso", pt: "Tarefas, 1 ativa" }, "Tâches, 2 actives"],
    ["cards.panel.failedCount", { count: 1 }, { es: "1 con fallo", fr: "1 en échec", it: "1 non riuscita", pt: "1 com falha" }, "2 en échec"],
    ["profileSwitcher.unread", { count: 1 }, { es: "1 sin leer", fr: "1 non lu", it: "1 non letto", pt: "1 não lida" }, "2 non lus"],
    ["apps.files.askAgainMore", { app: "Album", name: "a.png", count: 1 }, {
      es: "Album pide leer «a.png» y 1 más de nuevo", fr: "Album demande à lire « a.png » et 1 autre à nouveau",
      it: "Album chiede di leggere di nuovo «a.png» e un altro", pt: "Album pede para ler “a.png” e mais 1 de novo",
    }, "Album demande à lire « a.png » et 2 autres à nouveau"],
    ["wallet.source.available", { count: 1 }, { es: "1 disponible…", fr: "1 disponible…", it: "1 disponibile…", pt: "1 disponível…" }, "2 disponibles…"],
    ["wallet.fedimint.restoreFailed", { count: 1, failed: "x" }, {
      es: "Restaurada 1; no se pudo restaurar: x", fr: "1 restaurée ; échec de la restauration : x",
      it: "Ripristinata 1; impossibile ripristinare: x", pt: "1 restaurada; não foi possível restaurar: x",
    }, "2 restaurées ; échec de la restauration : x"],
  ];

  it.each(SINGULAR_AT_ONE)("%s: a selected message, a new one, an active task, an unread one, an available source in the singular", (language) => {
    const t = translateWith(LOCALES[language], language);
    const said = SAID_FOR_ONE.map(([key, params]) => t(key as "chat.jump.count", params));
    expect(said).toEqual(SAID_FOR_ONE.map(([, , one]) => one[language]));
  });

  // A file, video or voice note on its way (fileStatus.ts timeLeft): 60-89 s left round to a minute, an hour left is 1 h.
  const LEFT_FOR_ONE: Record<(typeof SINGULAR_AT_ONE)[number], readonly [minute: string, hour: string, two: string]> = {
    es: ["queda 1 min", "queda 1 h", "quedan 2 min"],
    fr: ["1 min restante", "1 h restante", "2 min restantes"],
    it: ["1 min rimanente", "1 h rimanente", "2 min rimanenti"],
    pt: ["1 min restante", "1 h restante", "2 min restantes"],
  };

  it.each(SINGULAR_AT_ONE)("%s: a file with a minute or an hour left says it in the singular, 2 minutes in the plural", (language) => {
    const t = translateWith(LOCALES[language], language);
    expect([timeLeft(75, t), timeLeft(3600, t), timeLeft(120, t)]).toEqual(LEFT_FOR_ONE[language]);
  });

  it("French still says each of them for 2 in the plural", () => {
    const t = translateWith(LOCALES.fr, "fr");
    expect(SAID_FOR_ONE.map(([key, params]) => t(key as "chat.jump.count", { ...params, count: typeof params.count === "string" ? "2" : 2 })))
      .toEqual(SAID_FOR_ONE.map(([, , , two]) => two));
  });

  // Said in sats written into the string, not `{{unit}}`: a contact's payment this app refused (refusedLine.ts, the
  // timeline and the chat list) and the wallet errors errorText.ts reads. At 1 they read "Could not receive 1 sats".
  const SATS_FOR_ONE: readonly [key: string, params: Record<string, string>, one: Record<(typeof LANGUAGES)[number], string>][] = [
    ["chat.refused.sats", { amount: "1", reason: "R" }, {
      en: "Could not receive 1 sat: R", es: "No se pudo recibir 1 sat: R", fr: "Impossible de recevoir 1 sat\u00a0: R", it: "Impossibile ricevere 1 sat: R",
      pt: "Não foi possível receber 1 sat: R", ar: "تعذّر استلام 1 سات: R", ja: "1 sat を受け取れませんでした：R", zh: "无法接收 1 sat：R",
    }],
    ["chat.refused.testSats", { amount: "1", reason: "R" }, {
      en: "Could not receive 1 test sat: R", es: "No se pudo recibir 1 sat de prueba: R", fr: "Impossible de recevoir 1 sat de test\u00a0: R",
      it: "Impossibile ricevere 1 sat di prova: R", pt: "Não foi possível receber 1 sat de teste: R", ar: "تعذّر استلام 1 سات تجريبي: R",
      ja: "1 テスト sat を受け取れませんでした：R", zh: "无法接收 1 测试 sat：R",
    }],
    ["chat.refused.satsFedimint", { amount: "1", reason: "R" }, {
      en: "Could not receive 1 sat on Fedimint: R", es: "No se pudo recibir 1 sat por Fedimint: R", fr: "Impossible de recevoir 1 sat via Fedimint\u00a0: R",
      it: "Impossibile ricevere 1 sat su Fedimint: R", pt: "Não foi possível receber 1 sat pelo Fedimint: R", ar: "تعذّر استلام 1 سات عبر Fedimint: R",
      ja: "Fedimint で 1 sat を受け取れませんでした：R", zh: "无法通过 Fedimint 接收 1 sat：R",
    }],
    ["chat.refused.testSatsFedimint", { amount: "1", reason: "R" }, {
      en: "Could not receive 1 test sat on Fedimint: R", es: "No se pudo recibir 1 sat de prueba por Fedimint: R",
      fr: "Impossible de recevoir 1 sat de test via Fedimint\u00a0: R", it: "Impossibile ricevere 1 sat di prova su Fedimint: R",
      pt: "Não foi possível receber 1 sat de teste pelo Fedimint: R", ar: "تعذّر استلام 1 سات تجريبي عبر Fedimint: R",
      ja: "Fedimint で 1 テスト sat を受け取れませんでした：R", zh: "无法通过 Fedimint 接收 1 测试 sat：R",
    }],
    ["errors.lightning.browserNotEnough", { amount: "1" }, {
      en: "Not enough in the browser wallet (1 sat)", es: "No hay suficiente en la billetera del navegador (1 sat)",
      fr: "Pas assez dans le portefeuille du navigateur (1 sat)", it: "Non c'è abbastanza nel portafoglio del browser (1 sat)",
      pt: "Saldo insuficiente na carteira do navegador (1 sat)", ar: "لا يوجد ما يكفي في محفظة المتصفح (1 sat)",
      ja: "ブラウザのウォレットの残高が足りません（1 sat）", zh: "浏览器钱包余额不足（1 sat）",
    }],
    ["errors.lightning.gatewayFee", { fee: "1" }, {
      en: "The gateway's fee (1 sat) is above your maximum", es: "La comisión de la pasarela (1 sat) supera tu máximo",
      fr: "Les frais de la passerelle (1 sat) dépassent votre maximum", it: "La commissione del gateway (1 sat) supera il tuo massimo",
      pt: "A taxa do gateway (1 sat) passa do seu máximo", ar: "رسوم البوابة (1 sat) أعلى من الحد الأقصى الذي وضعته",
      ja: "ゲートウェイの手数料（1 sat）が上限を超えています", zh: "网关手续费（1 sat）超出你的上限",
    }],
    ["errors.rails.federationHas", { have: "1" }, {
      en: "Not enough in this federation: 1 sat", es: "No hay suficiente en esta federación: 1 sat", fr: "Pas assez dans cette fédération\u00a0: 1 sat",
      it: "Non c'è abbastanza in questa federazione: 1 sat", pt: "Saldo insuficiente nesta federação: 1 sat", ar: "لا يوجد ما يكفي في هذا الاتحاد: 1 sat",
      ja: "このフェデレーションの残高が足りません: 1 sat", zh: "这个联盟里的余额不足：1 sat",
    }],
    ["errors.engine.lnurlExactly", { domain: "d.example", amount: "1" }, {
      en: "d.example asks for exactly 1 sat", es: "d.example pide exactamente 1 sat", fr: "d.example demande exactement 1 sat",
      it: "d.example chiede esattamente 1 sat", pt: "d.example pede exatamente 1 sat", ar: "يطلب d.example مبلغ 1 sat بالضبط",
      ja: "d.example はちょうど 1 sat を求めています", zh: "d.example 要求正好 1 sat",
    }],
  ];

  // Message details' Text size for a one-character message: "1 bytes", "1 octets" in English, es, fr and pt.
  it.each([
    ["en", "1 byte", "2 bytes"], ["es", "1 byte", "2 bytes"], ["fr", "1 octet", "2 octets"], ["it", "1 byte", "2 byte"],
    ["pt", "1 byte", "2 bytes"], ["ar", "1 بايت", "2 بايت"], ["ja", "1 バイト", "2 バイト"], ["zh", "1 字节", "2 字节"],
  ] as const)("%s: a message 1 byte long in the singular, 2 bytes in the plural", (language, one, two) => {
    const t = translateWith(LOCALES[language], language);
    expect(formatBytes(1, t)).toBe(one);
    expect(formatBytes(2, t)).toBe(two);
  });

  it.each(LANGUAGES)("%s: a refused payment of 1 sat and a wallet error short by 1 sat say sat, not sats", (language) => {
    const t = translateWith(LOCALES[language], language);
    expect(SATS_FOR_ONE.map(([key, params]) => t(key as "chat.refused.sats", params))).toEqual(SATS_FOR_ONE.map(([, , one]) => one[language]));
  });

  it.each(LANGUAGES)("%s still says each of them for 2 in its sats string", (language) => {
    const t = translateWith(LOCALES[language], language);
    const two = (params: Record<string, string>) => Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v === "1" ? "2" : v]));
    expect(SATS_FOR_ONE.map(([key, params]) => t(key as "chat.refused.sats", two(params))))
      .toEqual(SATS_FOR_ONE.map(([key, params]) => fillParams(lookup(language, key)!, two(params))));
  });

  it("refusedLine says a contact's refused 1-sat payment in the singular", () => {
    const t = translateWith(LOCALES.en, "en");
    const notice: PaymentRefusedNotice = { type: "paymentRefused", network: "mainnet", amount: 1, reason: "R" };
    expect(refusedLine(notice, t)).toMatch(/^Could not receive 1 sat: /);
    expect(refusedLine({ ...notice, amount: 2 }, t)).toMatch(/^Could not receive 2 sats: /);
  });

  it("errorText says a wallet short by 1 sat in the singular", () => {
    const t = translateWith(LOCALES.pt, "pt");
    expect(errorText(new Error("Not enough in the browser wallet (1 sats)"), t)).toBe("Saldo insuficiente na carteira do navegador (1 sat)");
    expect(errorText(new Error("Not enough in this federation: 1 sats"), t)).toBe("Saldo insuficiente nesta federação: 1 sat");
    expect(errorText(new Error("Not enough in this federation: 2 sats"), t)).toBe("Saldo insuficiente nesta federação: 2 sats");
  });

  it("Services: an app with one pending request", async () => {
    fakeEngine.features = { ...fakeEngine.features, shareLocalServices: true };
    try {
      fakeEngine.update({ services: [{ id: "mine", name: "Album", target: "http://localhost:3400", enabled: true, requests: 1, createdAt: 1 }] });
      renderApp(<Services />);
      expect(within(await screen.findByTestId("service-item")).getByText("· 1 request")).toBeInTheDocument();
    } finally {
      fakeEngine.features = { ...fakeEngine.features, shareLocalServices: false };
    }
  });

  it("Settings > Delete all chats with one chat", async () => {
    windowIs(false);
    saveSession({ id: "a", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "a".repeat(52), encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000 } satisfies ChatSession);
    const { user } = renderApp(<LockScreenProvider><UpdateProvider><Settings /></UpdateProvider></LockScreenProvider>, { route: "/settings/storage" });
    const remove = await screen.findByTestId("delete-all-chats");
    await vi.waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    expect(screen.getByText("Delete your only chat?")).toBeInTheDocument();
  });
});
