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
