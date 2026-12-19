import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { NostrOwnView, NostrSocialSettings } from "@ghostly/browser/nostr/types";
import { NostrSection } from "../../components/nostr/NostrSection";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { now } from "./views";

// covers: nostr.social.profile, nostr.social.publish

const DEFAULTS = "wss://relay.damus.io\nwss://nos.lol";
const TEST_RELAY = "wss://relay.ghostly.test";
const nostr = (settings: Partial<NostrSocialSettings> = {}) => ({ own: [], settings: { relays: DEFAULTS.split("\n"), autoLoadProfiles: false, publish: false, ...settings } });
/** The engine telling the page again what it already said, as it does after any change elsewhere (a proof, a chat, the wallet). */
const pushAgain = (settings: Partial<NostrSocialSettings> = {}) => act(() => fakeEngine.update({ nostr: nostr(settings) }));

describe("Identities → Nostr relays", () => {
  it("keeps what the person typed when the engine pushes a state in the meantime", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: nostr() }));
    const relays = screen.getByTestId("nostr-relays");
    expect(relays).toHaveValue(DEFAULTS);

    await user.clear(relays);
    await user.type(relays, TEST_RELAY);
    pushAgain();
    expect(relays).toHaveValue(TEST_RELAY);
    expect(screen.getByTestId("nostr-relays-save")).toBeEnabled();
  });

  it("a state made before the save answered does not put the old list back; the saved one replaces the draft", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: nostr() }));
    let answer!: () => void;
    fakeEngine.on("updateSettings", () => new Promise<void>(resolve => { answer = resolve; }));
    const relays = screen.getByTestId("nostr-relays");
    await user.clear(relays);
    await user.type(relays, TEST_RELAY);
    await user.click(screen.getByTestId("nostr-relays-save"));
    expect(fakeEngine.callsTo("updateSettings")).toEqual([{ settings: { nostr: { relays: [TEST_RELAY] } } }]);

    // Still the old list in the engine's state: the save is in flight.
    pushAgain();
    expect(relays).toHaveValue(TEST_RELAY);
    await act(async () => answer());
    expect(relays).toHaveValue(TEST_RELAY);

    pushAgain({ relays: [TEST_RELAY] });
    expect(relays).toHaveValue(TEST_RELAY);
    // Nothing left to save: off, by aria-disabled while it still has the focus the click gave it.
    expect(screen.getByTestId("nostr-relays-save")).toHaveAttribute("aria-disabled", "true");
    // The draft is gone: the field follows the engine again.
    pushAgain({ relays: ["wss://nos.lol"] });
    expect(relays).toHaveValue("wss://nos.lol");
  });

  it("a refused save keeps what was typed and says why", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: nostr() }));
    fakeEngine.on("updateSettings", () => { throw new Error("Not a relay address: ftp://x"); });
    const relays = screen.getByTestId("nostr-relays");
    await user.clear(relays);
    await user.type(relays, "ftp://x");
    await user.click(screen.getByTestId("nostr-relays-save"));
    expect(await screen.findByTestId("nostr-section-error")).toHaveTextContent("Not a relay address");
    pushAgain();
    expect(relays).toHaveValue("ftp://x");
  });

  it("a switch sends only itself, so it cannot put back relays from a state the page has not updated yet", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: nostr() }));
    fakeEngine.on("updateSettings", () => undefined);
    await user.click(screen.getByTestId("nostr-publish"));
    await user.click(screen.getByTestId("nostr-auto-load"));
    expect(fakeEngine.callsTo("updateSettings")).toEqual([{ settings: { nostr: { publish: true } } }, { settings: { nostr: { autoLoadProfiles: true } } }]);
  });
});

describe("Identities → Nostr, Post a note", () => {
  it("names its box, not only by a placeholder that goes once something is typed", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: { ...nostr({ publish: true }), own: [{ subject: "a".repeat(64), npub: "npub1own" }] } }));
    await user.click(screen.getByTestId("nostr-post"));
    expect(screen.getByRole("textbox", { name: "Note" })).toBe(screen.getByTestId("nostr-post-text"));
  });
});

// The person's own profile says the relays it came from as the language lists them, each isolated: not "a, b".
it.each([
  ["ja", "プロフィール: ⁨relay.damus.io⁩、⁨nos.lol⁩ から "],
  ["ar", "الملف من ⁨relay.damus.io⁩ و⁨nos.lol⁩ "],
] as const)("Identities → Nostr in %s names the relays the profile came from the way the language lists them", (language, text) => {
  renderApp(<NostrSection />, { language });
  const own: NostrOwnView = { subject: "a".repeat(64), npub: "npub1own", profile: { fetchedAt: now(), relays: DEFAULTS.split("\n"), stale: false, found: true, profile: { name: "Me", hasPicture: false, eventAt: now(), eventId: "e1" } } };
  act(() => fakeEngine.update({ nostr: { ...nostr(), own: [own] } }));
  expect(screen.getByTestId("nostr-own").textContent).toContain(text);
});

describe("Identities → Nostr with several keys of the person's own", () => {
  const ALICE_NPUB = "npub1alicealicealicealicealicealicealice9a1c";
  const KEY2_NPUB = "npub1secondsecondsecondsecondsecondsecond2k2b";
  const alice: NostrOwnView = { subject: "a".repeat(64), npub: ALICE_NPUB, profile: { fetchedAt: now(), relays: ["wss://nos.lol"], stale: false, found: true, profile: { name: "Alice", hasPicture: false, eventAt: now(), eventId: "e1" } } };
  // Not loaded yet: the block shows only "Your Nostr key" and the short npub.
  const second: NostrOwnView = { subject: "b".repeat(64), npub: KEY2_NPUB };
  const short = (npub: string) => `${npub.slice(0, 12)}…${npub.slice(-4)}`;
  const BUTTONS = ["nostr-own-load", "nostr-post", "nostr-profile-edit"];

  it("each key's Refresh, Post and Update profile are described by that key's name and short npub, not the other's", () => {
    renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: { ...nostr({ publish: true }), own: [alice, second] } }));
    const [first, other] = screen.getAllByTestId("nostr-own");
    for (const id of BUTTONS) {
      const mine = within(first).getByTestId(id), theirs = within(other).getByTestId(id);
      expect(mine).toHaveAccessibleDescription(expect.stringContaining("Alice"));
      expect(mine).toHaveAccessibleDescription(expect.stringContaining(short(ALICE_NPUB)));
      expect(mine).not.toHaveAccessibleDescription(expect.stringContaining(short(KEY2_NPUB)));
      expect(theirs).toHaveAccessibleDescription(expect.stringContaining("Your Nostr key"));
      expect(theirs).toHaveAccessibleDescription(expect.stringContaining(short(KEY2_NPUB)));
      expect(theirs).not.toHaveAccessibleDescription(expect.stringContaining("Alice"));
    }
    // Their names stay the visible words.
    expect(within(first).getByTestId("nostr-own-load")).toHaveAccessibleName("Refresh");
    expect(within(first).getByTestId("nostr-profile-edit")).toHaveAccessibleName("Update profile");
  });

  it("a load that fails for the second key names that key in the section's error line", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: { ...nostr(), own: [alice, second] } }));
    fakeEngine.on("nostrLoadOwn", ({ subject }) => { if (subject === second.subject) throw new Error("No relay answered"); });
    await user.click(within(screen.getAllByTestId("nostr-own")[1]).getByTestId("nostr-own-load"));
    const error = await screen.findByTestId("nostr-section-error");
    expect(error).toHaveTextContent("The relays did not answer");
    expect(error.textContent).toContain(`⁨${short(KEY2_NPUB)}⁩: `);
    expect(error).not.toHaveTextContent("Alice");

    // The first key's failure names it by its profile's name.
    fakeEngine.on("nostrLoadOwn", () => { throw new Error("No relay answered"); });
    await user.click(within(screen.getAllByTestId("nostr-own")[0]).getByTestId("nostr-own-load"));
    await waitFor(() => expect(screen.getByTestId("nostr-section-error").textContent).toContain("⁨Alice⁩: "));
  });

  it("with one key, its buttons have no description and its error line is the problem alone", async () => {
    const { user } = renderApp(<NostrSection />);
    act(() => fakeEngine.update({ nostr: { ...nostr({ publish: true }), own: [alice] } }));
    for (const id of BUTTONS) expect(screen.getByTestId(id)).not.toHaveAttribute("aria-describedby");
    fakeEngine.on("nostrLoadOwn", () => { throw new Error("No relay answered"); });
    await user.click(screen.getByTestId("nostr-own-load"));
    expect(await screen.findByTestId("nostr-section-error")).not.toHaveTextContent("Alice");
    expect(screen.getByTestId("nostr-section-error")).toHaveTextContent(/^The relays did not answer/);
  });
});
