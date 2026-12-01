import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { InstalledAppView } from "@ghostly/browser/engine/apps";
import { InstalledAppDialog } from "../../components/apps/AppInstallDialog";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { renderApp } from "../render";

// covers: apps.page

/**
 * A description's blank lines are folded, but a line of characters that draw nothing (a zero-width space, a word
 * joiner, a direction mark, the blank Braille pattern, the Hangul filler: a manifest's text refuses only control
 * characters) was not blank to `trim()`. Lines of them filled the clamped box with nothing, the text under them behind
 * Show all, and a description of nothing else drew its caption over an empty box.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const installed = (description: string): InstalledAppView => ({
  ref: `${KEY}/chess`, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact", description,
  version: "1.2.0", sequence: 7, digest: "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4", permissions: ["chat"], view: "chat",
  from: "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
});

function shownOf(description: string): string | null {
  const { unmount } = renderApp(<InstalledAppDialog app={installed(description)} onClose={() => {}} onOpen={() => {}} />);
  const box = screen.queryByTestId("app-description");
  const text = box && within(box).getByText((_, el) => el?.tagName === "P" && el.hasAttribute("dir")).textContent;
  unmount();
  return text;
}

/** Characters that draw nothing, by code point: written as such, they would be invisible here too. */
const ZWSP = String.fromCodePoint(0x200b), WORD_JOINER = String.fromCodePoint(0x2060), RLM = String.fromCodePoint(0x200f);
const BRAILLE_BLANK = String.fromCodePoint(0x2800), HANGUL_FILLER = String.fromCodePoint(0x3164), SOFT_HYPHEN = String.fromCodePoint(0xad);

afterEach(() => forgetInstalledApps());

describe("an app's description with lines that draw nothing", () => {
  const unseen = [ZWSP, WORD_JOINER, RLM, BRAILLE_BLANK, HANGUL_FILLER, ` ${ZWSP}${SOFT_HYPHEN} `];

  it("folds them as blank lines, and drops them at its ends", () => {
    for (const line of unseen) {
      const lines = (n: number) => `${line}\n`.repeat(n);
      expect(shownOf(`${lines(40)}Chess for two.\n${lines(40)}Plays offline.\n${lines(40)}`)).toBe("Chess for two.\n\nPlays offline.");
    }
  });

  it("draws no caption over a description of nothing else", () => {
    for (const line of unseen) expect(shownOf(`${line}\n`.repeat(12))).toBeNull();
  });

  it("keeps a line that shows something, with what draws nothing in it", () => {
    expect(shownOf(`a${ZWSP}b\n${WORD_JOINER}\nc`)).toBe(`a${ZWSP}b\n\nc`);
  });
});
