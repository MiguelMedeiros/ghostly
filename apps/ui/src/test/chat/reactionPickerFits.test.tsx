import { screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { reactionEmoji } from "@ghostly/core";
import { MessageBubble } from "../../components/MessageBubble";
import { EmojiTab } from "../../components/composer/EmojiTab";
import { loadEmoji, rememberEmoji, setSkinTone } from "../../lib/emoji";
import { renderApp } from "../render";

// covers: chat.reactions, app.emoji-picker

/**
 * A reaction is one emoji of at most 32 UTF-8 bytes (WISP 400 § Reactions). The three kisses with a skin tone are 35,
 * so with a tone chosen the reaction picker offered them and a tap on one did nothing: the panel stayed open, no
 * reaction, no word. The picker offers their default form there; the composer, where any text goes, keeps the tone.
 */

const KISS = "👩‍❤️‍💋‍👨";
const KISS_TONED = "👩🏻‍❤️‍💋‍👨🏻";

beforeAll(() => loadEmoji());
afterEach(() => { setSkinTone(0); vi.restoreAllMocks(); });

async function openPicker(onReact = vi.fn()) {
  const message = { id: `peer_${"A".repeat(22)}`, text: "lunch at noon?", sender: "peer" as const, timestamp: 1_700_000_000_000 };
  const { user } = renderApp(<MessageBubble message={message} peerPubKey="peer" onReact={onReact} reactionName={(by) => by} />);
  await user.click(screen.getByTestId("message-react-action"));
  await user.click(screen.getByTestId("reaction-more"));
  return { user, picker: screen.getByTestId("reaction-picker"), onReact };
}

const offered = (picker: HTMLElement) => within(picker).getAllByRole("button").map(b => b.dataset.emoji).filter((e): e is string => !!e);

describe("the reaction picker with a skin tone chosen", () => {
  it("offers only emoji a reaction can carry, a kiss in its default form, and a tap on it reacts", async () => {
    setSkinTone(1);
    const { user, picker, onReact } = await openPicker();
    const cells = offered(picker);
    expect(cells.filter(e => reactionEmoji(e) === null)).toEqual([]);
    expect(cells).not.toContain(KISS_TONED);
    await user.click(within(picker).getAllByRole("button").find(b => b.dataset.emoji === KISS)!);
    expect(onReact).toHaveBeenCalledWith(KISS);
    expect(screen.queryByTestId("reaction-picker")).not.toBeInTheDocument();
  });

  it("leaves a recent emoji out that a reaction cannot carry", async () => {
    rememberEmoji(KISS_TONED);
    rememberEmoji("🎉");
    const { picker } = await openPicker();
    const recent = offered(within(picker).getByTestId("emoji-section-recent"));
    expect(recent).toContain("🎉");
    expect(recent).not.toContain(KISS_TONED);
  });
});

describe("the composer's emoji panel", () => {
  it("still offers the kiss in the chosen tone: a text carries it", async () => {
    setSkinTone(1);
    renderApp(<EmojiTab onPick={() => {}} />);
    const grid = await screen.findByTestId("emoji-grid");
    expect(offered(grid)).toContain(KISS_TONED);
  });
});
