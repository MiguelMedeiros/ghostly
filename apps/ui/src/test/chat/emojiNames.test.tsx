// covers: app.composer.expressions, chat.reactions
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { EmojiTab } from "../../components/composer/EmojiTab";
import { useSettings } from "../../contexts/SettingsContext";
import { emojiCategories, emojiName, emojiOf, loadEmoji, loadEmojiNames, searchEmoji } from "../../lib/emoji";
import type { Language } from "../../lib/settings";
import { renderApp } from "../render";

/**
 * The emoji search (the composer's panel, a reaction's +, a status's emoji) and the emoji's tooltips knew English only:
 * emoji-mart's data set is English, so in the other seven languages a person's own word ("coração", "ハート") found
 * nothing and every tooltip read "Grinning Face". Each language's CLDR names and keywords now load with the panel
 * (lib/emojiNames/<language>.json), and English still finds, since many type it whatever the app's language.
 */
const HEART = "❤️";
const HEART_WORDS: [Language, string, string][] = [
  ["pt", "coração", "Coração vermelho"], ["es", "corazón", "Corazón rojo"], ["fr", "cœur", "Cœur rouge"], ["it", "cuore", "Cuore rosso"],
  ["ar", "قلب", "قلب أحمر"], ["ja", "ハート", "赤いハート"], ["zh", "心", "红心"],
];
const heart = () => emojiOf(HEART)!;

beforeAll(() => loadEmoji());

describe("the emoji search and names in the app's language", () => {
  it.each(HEART_WORDS)("in %s, %s finds ❤️ once that language's names are here, heart still does, and its tooltip is %s", async (language, word, name) => {
    // Until they load (or where they cannot), English: the name, and only English words find.
    expect(searchEmoji(word, language)).not.toContain(heart());
    expect(emojiName(heart(), language)).toBe("Red Heart");

    await loadEmojiNames(language);
    expect(searchEmoji(word, language)).toContain(heart());
    expect(searchEmoji("heart", language)).toContain(heart());
    expect(emojiName(heart(), language)).toBe(name);
    // English keeps emoji-mart's words, whatever else is loaded.
    expect(searchEmoji(word, "en")).not.toContain(heart());
    expect(emojiName(heart(), "en")).toBe("Red Heart");
  });

  it("ignores accents and case as typed, and puts the emoji named exactly what was typed first", async () => {
    await loadEmojiNames("pt");
    await loadEmojiNames("fr");
    expect(searchEmoji("CORACAO", "pt")).toContain(heart());
    expect(searchEmoji("coeur", "fr")).toContain(heart());
    expect(searchEmoji("coração vermelho", "pt")[0]).toBe(heart());
    // "rosa" is both the rose's name and a word of the pink heart's in Portuguese: the rose, named so, comes first.
    const roses = searchEmoji("rosa", "pt");
    expect(roses[0]).toBe(emojiOf("🌹"));
    expect(roses).toContain(emojiOf("🩷"));
    expect(searchEmoji("sol", "pt")[0]).toBe(emojiOf("☀️"));
  });

  it("names each emoji in the app's language in the panel and finds it there by that language's words", async () => {
    const { user } = renderApp(<EmojiTab onPick={() => {}} />, { language: "pt" });
    await waitFor(() => expect(screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`)).toHaveAttribute("title", "Coração vermelho"));
    await user.type(screen.getByPlaceholderText("Pesquisar emoji"), "coração vermelho");
    await waitFor(() => expect(screen.getByTestId("emoji-section-search").querySelector("[data-emoji]")).toHaveAttribute("data-emoji", HEART));
    expect(screen.getByTestId("emoji-section-search").querySelector("[data-emoji]")).toHaveAttribute("title", "Coração vermelho");
  });

  it("follows the app's language when it changes", async () => {
    let choose: (language: Language) => void = () => {};
    function Chooser() {
      choose = useSettings().updateLanguage;
      return null;
    }
    renderApp(<><Chooser /><EmojiTab onPick={() => {}} /></>);
    const cell = () => screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`);
    await waitFor(() => expect(cell()).toHaveAttribute("title", "Red Heart"));
    await act(async () => { choose("ja"); await Promise.resolve(); });
    await waitFor(() => expect(cell()).toHaveAttribute("title", "赤いハート"));
  });

  it("ranks an English word's whole-word match above another language's word that only starts with it", async () => {
    // Spanish names every face "cara …" and every hand "mano …", Italian has "caramella", "mano …": "car" and "man"
    // must not lose 🚗 and 👨 behind them, as they did when every English match came after every match in the language.
    const at = (word: string, language: Language, native: string) => searchEmoji(word, language).indexOf(emojiOf(native)!);
    for (const language of ["es", "it", "pt", "fr", "ar", "ja", "zh"] as const) {
      await loadEmojiNames(language);
      const near = language === "es" || language === "it" ? 5 : 10;
      expect(at("car", language, "🚗"), `car in ${language}`).toBeGreaterThanOrEqual(0);
      expect(at("car", language, "🚗"), `car in ${language}`).toBeLessThan(near);
      expect(at("man", language, "👨"), `man in ${language}`).toBeGreaterThanOrEqual(0);
      expect(at("man", language, "👨"), `man in ${language}`).toBeLessThan(near);
      for (const [word, native] of [["art", "🎨"], ["tea", "🍵"], ["cat", "🐱"], ["fire", "🔥"]]) {
        expect(at(word!, language, native!), `${word} in ${language}`).toBeGreaterThanOrEqual(0);
        expect(at(word!, language, native!), `${word} in ${language}`).toBeLessThan(5);
      }
    }
    // A tie goes to the app's language: in French a "car" is a coach, right after 🚗, whose English id is "car", and
    // ahead of words that only start with it ("carrot", "carousel") and of the English "car" in 🚙's keywords.
    expect(at("car", "fr", "🚍")).toBeGreaterThanOrEqual(0);
    expect(at("car", "fr", "🚍")).toBeLessThan(2);
    expect(at("car", "fr", "🚍")).toBeLessThan(at("car", "fr", "🚙"));
    // Nor does an English word that only starts with what was typed come before a whole word of the app's language.
    await loadEmojiNames("es");
    expect(at("mar", "es", "🌊"), "mar in es").toBe(0);
    expect(at("lar", "pt", "🏠"), "lar in pt").toBe(0);
  });

  it("puts the emoji whose English name starts with the English word typed near the top in every language", async () => {
    // 🥳 is "partying_face", 😪 "sleepy", 🎏 "flags": a word only inside their keywords ("party", "sleep") ranked
    // above them, and every country's "flag" pushed 🎏 past the end of the results.
    for (const language of ["pt", "es", "it", "fr", "ar", "ja", "zh"] as const) {
      await loadEmojiNames(language);
      expect(searchEmoji("party", language)[0], `party in ${language}`).toBe(emojiOf("🥳"));
      expect(searchEmoji("sleep", language).slice(0, 3), `sleep in ${language}`).toContain(emojiOf("😪"));
      expect(searchEmoji("flag", language).slice(0, 3), `flag in ${language}`).toContain(emojiOf("🎏"));
    }
  });

  it("puts the emoji an English word names first in English, as in the other languages", () => {
    // In English every match tied and only where the word first appeared ranked it: "car" found 🥕 Carrot first, "sun"
    // 😎, "moon" 🥮 Moon Cake, and ❤️ came 7th for "heart". (🌔's id is "moon".)
    for (const [word, native] of [["car", "🚗"], ["sun", "☀️"], ["heart", "❤️"], ["moon", "🌔"]]) {
      expect(searchEmoji(word!, "en")[0], word).toBe(emojiOf(native!));
    }
    expect(searchEmoji("rain", "en").slice(0, 3)).not.toContain(emojiOf("🧠"));
    expect(searchEmoji("party", "en")[0]).toBe(emojiOf("🥳"));
  });

  it("still puts the app language's own words first in Japanese and Chinese, where they are not split by spaces", async () => {
    await loadEmojiNames("ja");
    await loadEmojiNames("zh");
    const top = (word: string, language: Language, count: number) => searchEmoji(word, language).slice(0, count);
    expect(top("ハート", "ja", 1)).toEqual([emojiOf("♥️")]);
    expect(top("ハート", "ja", 10)).toContain(heart());
    expect(top("心", "zh", 3)).toContain(heart());
    expect(top("笑", "ja", 3)).toEqual(expect.arrayContaining([emojiOf("😆"), emojiOf("🤣")]));
    expect(top("笑", "zh", 2)).toEqual([emojiOf("🤣"), emojiOf("😂")]);
  });

  it("ranks a Japanese whole-word match by where that word is, not by where the typed letters first appear inside another word", async () => {
    // 🐈‍⬛ 黒猫 matched 猫 as a whole word by a later keyword but ranked by the 猫 inside 黒猫: every cat face came before
    // 🐈, whose keyword is just 猫 (11th of 13), and 月 put 🌙 8th. A word that starts the name still comes first (😽 猫のキス).
    await loadEmojiNames("ja");
    const at = (word: string, native: string) => searchEmoji(word, "ja").indexOf(emojiOf(native)!);
    expect(at("猫", "😽")).toBe(0);
    expect(at("猫", "🐈")).toBeGreaterThanOrEqual(0);
    expect(at("猫", "🐈")).toBeLessThan(3);
    expect(at("猫", "🐈")).toBeLessThan(at("猫", "🐈‍⬛"));
    expect(at("月", "🌙")).toBeGreaterThanOrEqual(0);
    expect(at("月", "🌙")).toBeLessThan(5);
  });

  it("finds Japanese words typed in hiragana, as an input method shows them before they are converted, and in katakana", async () => {
    // CLDR writes "ネコ" and "ハート" in katakana and "いいね" in hiragana: the field holds "ねこ" until it is converted.
    await loadEmojiNames("ja");
    expect(searchEmoji("ねこ", "ja").slice(0, 3)).toEqual(expect.arrayContaining([emojiOf("🐈"), emojiOf("🐱")]));
    expect(searchEmoji("はーと", "ja")).toEqual(searchEmoji("ハート", "ja"));
    expect(searchEmoji("ﾈｺ", "ja")).toEqual(searchEmoji("ねこ", "ja"));
    expect(searchEmoji("イイネ", "ja")).toContain(emojiOf("👍"));
    // The voicing marks still tell words apart.
    expect(searchEmoji("ばーと", "ja")).not.toContain(heart());
  });

  it("finds Arabic words typed with Arabic-Indic digits, ه for ة and ي for ى, as many type them", async () => {
    // CLDR writes "قطة" and "مستشفى", the keycaps and 💯 with ASCII digits: "قطه", "مستشفي" and "١٠٠" found nothing.
    await loadEmojiNames("ar");
    expect(searchEmoji("١٠٠", "ar")[0]).toBe(emojiOf("💯"));
    expect(searchEmoji("٣", "ar")).toContain(emojiOf("3️⃣"));
    expect(searchEmoji("قطه", "ar")).toEqual(searchEmoji("قطة", "ar"));
    expect(searchEmoji("قطه", "ar")[0]).toBe(emojiOf("🐈"));
    expect(searchEmoji("قبله", "ar")).toEqual(searchEmoji("قبلة", "ar"));
    expect(searchEmoji("قبله", "ar")).not.toEqual([]);
    expect(searchEmoji("مستشفي", "ar")).toContain(emojiOf("🏥"));
  });

  it("has a name for every emoji of the set in every language (npm run sync:emoji-names after updating either)", () => {
    const folder = join(fileURLToPath(import.meta.url), "../../../lib/emojiNames");
    const emoji = emojiCategories().flatMap((category) => category.emojis);
    expect(emoji.length).toBeGreaterThan(1800);
    for (const [language] of HEART_WORDS) {
      const names = JSON.parse(readFileSync(join(folder, `${language}.json`), "utf8")) as Record<string, string[]>;
      expect(emoji.filter((e) => !names[e.skins[0]!]?.[0]).map((e) => e.id), language).toEqual([]);
    }
  });
});
