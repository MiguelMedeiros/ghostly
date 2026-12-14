// covers: app.composer.expressions
import { act, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EmojiTab } from "../../components/composer/EmojiTab";
import { emojiName, emojiNamesLoaded, emojiOf, loadEmoji, loadEmojiNames, searchEmoji } from "../../lib/emoji";
import { renderApp } from "../render";

/**
 * Each language's emoji names are a file of their own (lib/emojiNames/<language>.json), fetched with the panel for the
 * app's language alone: none in English, whose words are emoji-mart's data set. Until one arrives, or where it does not
 * (offline, a deploy replaced the files), the panel names and finds the emoji in English, and asks for it again the
 * next time it opens. An emoji its language's file has no name for is named in English.
 */
const fetches = vi.hoisted(() => ({ ja: 0, jaOffline: true }));
vi.mock("../../lib/emoji", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/emoji")>();
  return { ...actual, loadEmojiNames: vi.fn(actual.loadEmojiNames) };
});
vi.mock("../../lib/emojiNames/ja.json", async (importOriginal) => {
  fetches.ja++;
  if (fetches.jaOffline) throw new TypeError("Failed to fetch dynamically imported module");
  return importOriginal();
});
vi.mock("../../lib/emojiNames/zh.json", () => ({ default: { "❤️": ["红心", "心", "爱"] } }));

const HEART = "❤️";
beforeAll(() => loadEmoji());

describe("the emoji names' files", () => {
  it("are not asked for in English, and only the app language's is in another", async () => {
    const english = renderApp(<EmojiTab onPick={() => {}} />);
    await waitFor(() => expect(screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`)).toHaveAttribute("title", "Red Heart"));
    expect(loadEmojiNames).not.toHaveBeenCalled();
    english.unmount();

    renderApp(<EmojiTab onPick={() => {}} />, { language: "zh" });
    await waitFor(() => expect(screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`)).toHaveAttribute("title", "红心"));
    expect(vi.mocked(loadEmojiNames).mock.calls).toEqual([["zh"]]);
    expect(emojiNamesLoaded("pt")).toBe(false);
  });

  it("name an emoji their language has no name for in English", async () => {
    await loadEmojiNames("zh");
    expect(emojiName(emojiOf(HEART)!, "zh")).toBe("红心");
    expect(emojiName(emojiOf("😀")!, "zh")).toBe("Grinning Face");
    expect(searchEmoji("grinning", "zh")).toContain(emojiOf("😀"));
  });

  it("leave the panel in English while one does not load, and it is asked for again the next time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { user, unmount } = renderApp(<EmojiTab onPick={() => {}} />, { language: "ja" });
    await waitFor(() => expect(fetches.ja).toBe(1));
    await act(() => Promise.resolve());
    expect(emojiNamesLoaded("ja")).toBe(false);
    expect(screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`)).toHaveAttribute("title", "Red Heart");
    await user.type(screen.getByPlaceholderText("絵文字を検索"), "heart");
    await waitFor(() => expect(screen.getByTestId("emoji-section-search").querySelector(`[data-emoji="${HEART}"]`)).not.toBeNull());
    unmount();

    fetches.jaOffline = false;
    renderApp(<EmojiTab onPick={() => {}} />, { language: "ja" });
    await waitFor(() => expect(screen.getByTestId("emoji-grid").querySelector(`[data-emoji="${HEART}"]`)).toHaveAttribute("title", "赤いハート"));
    expect(fetches.ja).toBe(2);
  });
});
