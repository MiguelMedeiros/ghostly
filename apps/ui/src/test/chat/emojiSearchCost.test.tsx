// covers: app.composer.expressions
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadEmoji, loadEmojiNames, searchEmoji } from "../../lib/emoji";

/**
 * The emoji search runs at each key typed, and one letter matches most of the ~1,800 emoji. Ranking an English match
 * read the emoji's English name and id in search's form (Unicode normalized, accents dropped) anew for each of them at
 * every search: about 12x the search's cost before the names in the app's language came. Each is folded once now.
 */
beforeAll(async () => {
  await loadEmoji();
  await loadEmojiNames("pt");
});

afterEach(() => vi.restoreAllMocks());

describe("the emoji search's cost per key typed", () => {
  it.each(["en", "pt"] as const)("in %s, a search for one letter folds only what was typed, not each emoji it finds", (language) => {
    const first = searchEmoji("a", language);
    expect(first.length).toBeGreaterThan(90);
    const normalize = vi.spyOn(String.prototype, "normalize");
    expect(searchEmoji("a", language)).toEqual(first);
    expect(normalize.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
