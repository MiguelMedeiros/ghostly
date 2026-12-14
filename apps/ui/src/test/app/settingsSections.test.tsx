import { act, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountBar } from "../../components/AccountBar";
import { MobileTabBar } from "../../components/MobileTabBar";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { useAnchorHome, useAppNavigation } from "../../hooks/useAppNavigation";
import { HOME, anchorTarget, plan, readNav, stackOf } from "../../lib/navigation";
import { createProfile } from "../../lib/profiles";
import { saveSession } from "../../lib/storage";
import { SETTINGS_INDEX, searchSettings, sectionInView, settingsSection } from "../../lib/settingsSections";
import { Settings } from "../../pages/Settings";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { windowIs } from "../viewport";
import en from "../../locales/en";
import { LOCALES as locales } from "../i18n/locales";
import { translateWith } from "../../locales/translate";
import type { Language } from "../../lib/settings";

// covers: settings.sections

/** The app around Settings: the tab bar's way there, the browser's Back, and home put under a deep link. */
function Harness() {
  useAnchorHome(() => false);
  const nav = useAppNavigation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <>
      <p data-testid="where">{pathname}</p>
      <button onClick={() => nav.place("/settings")}>Settings tab</button>
      <button onClick={() => void navigate(-1)}>Browser back</button>
      <Routes>
        <Route path="/" element={<p>Home</p>} />
        <Route path="/settings/:section?" element={<Settings />} />
        <Route path="/profile" element={<p>Profile page</p>} />
      </Routes>
    </>
  );
}

const renderSettings = (route = "/") => renderApp(<LockScreenProvider><UpdateProvider><Harness /></UpdateProvider></LockScreenProvider>, { route });
const where = () => screen.getByTestId("where").textContent;

// The app's own address is `#/` once open: `useAnchorHome` would otherwise keep writing it (the router here is in memory).
beforeEach(() => { window.location.hash = "#/"; });
afterEach(() => vi.restoreAllMocks());

describe("Settings on a phone", () => {
  it("opens as a menu of sections, with no options of its own", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    const menu = screen.getByTestId("settings-menu");
    for (const name of ["Profile", "Appearance", "Notifications", "Privacy & security", "Network", "Data & storage", "About"]) {
      expect(menu).toHaveTextContent(name);
    }
    // What a section holds now, on its line.
    expect(screen.getByTestId("settings-open-appearance")).toHaveTextContent("English");
    expect(screen.getByTestId("settings-open-about")).toHaveTextContent("Version");
    expect(screen.queryByTestId("settings-sounds")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-lock")).not.toBeInTheDocument();
  });

  it("a section's line lists what it holds the way the app's language lists things", () => {
    windowIs(true);
    // Dark mode and the language's own name, joined as each language joins a list: not with an English comma.
    const lines = { en: "Dark, English", zh: "深色、中文", ja: "ダーク、日本語", ar: "داكن والعربية" } as const;
    for (const [language, line] of Object.entries(lines)) {
      const { unmount } = renderApp(<LockScreenProvider><UpdateProvider><Harness /></UpdateProvider></LockScreenProvider>, { route: "/settings", language: language as keyof typeof lines });
      expect(screen.getByTestId("settings-open-appearance"), language).toHaveTextContent(line);
      unmount();
      localStorage.clear();
    }
  });

  it("opens a section on its own screen; its Back and the browser's return to the menu", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.click(screen.getByTestId("settings-open-appearance"));
    expect(where()).toBe("/settings/appearance");
    expect(screen.getByRole("heading", { level: 1, name: "Appearance" })).toBeInTheDocument();
    expect(screen.getByTestId("settings-language")).toBeInTheDocument();
    expect(screen.getByTestId("chat-list-density")).toBeInTheDocument();
    // Only this section: nothing of the others.
    expect(screen.queryByTestId("settings-sounds")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("page-back")).toHaveAttribute("data-goes", "up");

    await user.click(screen.getByTestId("page-back"));
    expect(where()).toBe("/settings");
    expect(screen.getByTestId("settings-menu")).toBeInTheDocument();

    await user.click(screen.getByTestId("settings-open-privacy"));
    expect(screen.getByTestId("settings-lock")).toBeInTheDocument();
    expect(screen.getByTestId("settings-link-previews")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Browser back" }));
    expect(where()).toBe("/settings");
    expect(screen.getByTestId("settings-menu")).toBeInTheDocument();
  });

  it("with the keys: a section opened takes the focus to its title, and Back gives it to the section's line", async () => {
    windowIs(true);
    const { user } = renderSettings("/settings");
    screen.getByTestId("settings-open-network").focus();
    await user.keyboard("{Enter}");
    expect(where()).toBe("/settings/network");
    expect(screen.getByRole("heading", { level: 1, name: "Network" })).toHaveFocus();

    screen.getByTestId("page-back").focus();
    await user.keyboard("{Enter}");
    expect(where()).toBe("/settings");
    expect(screen.getByTestId("settings-open-network")).toHaveFocus();

    // A focus on a control that stays is left where it is.
    screen.getByTestId("settings-open-about").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("heading", { level: 1, name: "About" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Browser back" }));
    expect(where()).toBe("/settings");
    expect(screen.getByRole("button", { name: "Browser back" })).toHaveFocus();
  });

  it("keeps the key options a tap away", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    const reach = async (section: string, testId: string) => {
      await user.click(screen.getByTestId(`settings-open-${section}`));
      expect(screen.getByTestId(testId)).toBeInTheDocument();
      await user.click(screen.getByTestId("page-back"));
    };
    await user.click(screen.getByTestId("settings-open-profile"));
    expect(screen.getByLabelText("Name in chats")).toBeInTheDocument();
    await user.click(screen.getByTestId("page-back"));
    await reach("notifications", "settings-system-notifications");
    await reach("network", "network-relays-field");
    await reach("storage", "clear-all-data");
    await reach("about", "settings-about-version");
  });

  it("Audio & video opened by its address on a device with no microphone or camera says so, not an empty screen", async () => {
    windowIs(true);
    const had = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    try {
      const { user } = renderSettings("/settings/media");
      expect(screen.getByRole("heading", { level: 1, name: "Audio & video" })).toBeInTheDocument();
      const none = screen.getByTestId("settings-media-none");
      expect(none).toHaveTextContent("No microphone or camera found");
      await user.click(within(none).getByRole("button", { name: "More info" }));
      expect(within(none).getByTestId("row-info-text")).toHaveTextContent("secure address");
      // Not a line in the menu, nor on the whole page of a wider screen.
      await user.click(screen.getByTestId("page-back"));
      expect(screen.queryByTestId("settings-open-media")).not.toBeInTheDocument();
    } finally {
      if (had) Object.defineProperty(navigator, "mediaDevices", had);
      else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it("an old address opens its new place, with Back to the menu", async () => {
    windowIs(true);
    const { user } = renderSettings("/settings/advanced");
    expect(await screen.findByTestId("network-relays-field")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Network" })).toBeInTheDocument();
    expect(where()).toBe("/settings/network");
    expect(screen.getByTestId("page-back")).toHaveAttribute("data-goes", "up");
    await user.click(screen.getByTestId("page-back"));
    expect(where()).toBe("/settings");
    await user.click(screen.getByTestId("page-back"));
    expect(where()).toBe(HOME);
  });

  it("finds an option by name and opens its section", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.type(screen.getByTestId("settings-search"), "lang");
    const results = screen.getAllByTestId("settings-search-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toHaveTextContent("Language");
    expect(results[0]).toHaveTextContent("Appearance");
    await user.click(results[0]);
    expect(where()).toBe("/settings/appearance");

    await user.click(screen.getByTestId("page-back"));
    await user.clear(screen.getByTestId("settings-search"));
    await user.type(screen.getByTestId("settings-search"), "nothing like this");
    expect(screen.getByTestId("settings-search-empty")).toHaveTextContent("No settings match");
  });

  it("finds Hide my IP from contacts in Network", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.type(screen.getByTestId("settings-search"), "my IP");
    const results = screen.getAllByTestId("settings-search-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toHaveTextContent("Hide my IP from contacts");
    expect(results[0]).toHaveTextContent("Network");
    await user.click(results[0]);
    expect(where()).toBe("/settings/network");
  });

  // The Desktop reaches HyperDHT itself: Network has no HyperDHT relay field there, unless Hide my IP is on.
  it("finds the HyperDHT relay only where Network shows its field", async () => {
    windowIs(true);
    const { engine, user } = renderSettings();
    const desktop = { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true };
    act(() => engine.update({ transport: desktop, settings: { relays: ["https://pkarr.pubky.org"] } }));
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.type(screen.getByTestId("settings-search"), "hyperdht");
    expect(screen.getByTestId("settings-search-empty")).toHaveTextContent("No settings match");

    act(() => engine.update({ settings: { relays: ["https://pkarr.pubky.org"], relayOnly: true } }));
    const results = screen.getAllByTestId("settings-search-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toHaveTextContent("HyperDHT relay");
    await user.click(results[0]);
    expect(where()).toBe("/settings/network");
    expect(screen.getByTestId("network-hyperdht-relay")).toBeInTheDocument();

    // A browser always has it.
    await user.click(screen.getByTestId("page-back"));
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: [] }, settings: { relays: ["https://pkarr.pubky.org"] } }));
    await user.type(screen.getByTestId("settings-search"), "hyperdht");
    expect(screen.getAllByTestId("settings-search-result")[0]).toHaveTextContent("HyperDHT relay");
  });
});

describe("an option found by the search is on screen once its section opens", () => {
  /**
   * A tall page with no layout here: Network's top at 0, its "Domain lookups" line at 1,000-1,020 px, below any window's
   * end, and its "Pkarr relays" line at 100-120 px, under its top. What each pick scrolled, and how.
   */
  const LINES: Record<string, [number, number]> = { "Domain lookups": [1_000, 1_020], "Pkarr relays": [100, 120], "Blocked contacts": [1_000, 1_020] };
  function layout() {
    const scrolled: { text: string; block?: ScrollLogicalPosition }[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options?: boolean | ScrollIntoViewOptions) {
      scrolled.push({ text: this.id || this.textContent?.trim().slice(0, 30) || "", block: typeof options === "object" ? options.block : undefined });
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const line = Object.entries(LINES).find(([label]) => this.textContent?.trim().startsWith(label));
      const [top, bottom] = line?.[1] ?? [0, 20];
      return { top, bottom, left: 0, right: 400, width: 400, height: bottom - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    return scrolled;
  }
  const last = <T,>(list: T[]) => list[list.length - 1];
  const pickResult = async (user: ReturnType<typeof renderSettings>["user"], search: string, query: string, label: string) => {
    await user.clear(screen.getByTestId(search));
    await user.type(screen.getByTestId(search), query);
    await user.click(screen.getAllByTestId("settings-search-result").find((row) => row.textContent?.startsWith(label))!);
  };

  it("on a phone: an option below the window's end is scrolled to; one under its section's top leaves the section at its top", async () => {
    windowIs(true);
    const { user } = renderSettings("/settings");
    const scrolled = layout();
    await pickResult(user, "settings-search", "domain", "Domain lookups");
    expect(where()).toBe("/settings/network");
    await waitFor(() => expect(last(scrolled)).toEqual({ text: expect.stringMatching(/^Domain lookups/), block: "end" }));
    // Its section's title keeps the focus, as for any section opened.
    expect(screen.getByRole("heading", { level: 1, name: "Network" })).toHaveFocus();

    await user.click(screen.getByTestId("page-back"));
    scrolled.length = 0;
    await pickResult(user, "settings-search", "pkarr", "Pkarr relays");
    expect(where()).toBe("/settings/network");
    expect(scrolled.filter((call) => /^Pkarr relays/.test(call.text))).toEqual([]);
  });

  it("on a wider screen, from both searches: an option below the window's end is scrolled to, the section's title focused", async () => {
    windowIs(false);
    const { user } = renderSettings("/settings");
    const scrolled = layout();
    for (const search of ["settings-index-search", "settings-page-search-field"]) {
      scrolled.length = 0;
      await pickResult(user, search, "domain", "Domain lookups");
      expect(where()).toBe("/settings/network");
      expect(last(scrolled), search).toEqual({ text: expect.stringMatching(/^Domain lookups/), block: "end" });
      expect(screen.getByRole("heading", { level: 2, name: "Network" }), search).toHaveFocus();
    }
    // A card found by its own title (Blocked contacts' heading, not a line): the card goes to the top, its lines under it.
    scrolled.length = 0;
    await pickResult(user, "settings-index-search", "blocked", "Blocked contacts");
    expect(where()).toBe("/settings/privacy");
    expect(last(scrolled)).toEqual({ text: expect.stringMatching(/^Blocked contacts.+/), block: "start" });

    // One under its section's top: the section goes to the top, as a pick in the index does.
    scrolled.length = 0;
    await pickResult(user, "settings-index-search", "pkarr", "Pkarr relays");
    expect(last(scrolled)).toEqual({ text: "settings-section-network", block: "start" });
  });
});

describe("Password found by the search", () => {
  /** The result named "Password" itself (the lock screen's line may be found too). */
  const passwordResult = () => screen.getAllByTestId("settings-search-result").find((row) => row.textContent?.startsWith("Password"))!;

  it("on a phone, with no password set: opens Privacy with the form to set one, its first field focused", async () => {
    windowIs(true);
    const { user } = renderSettings();
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.type(screen.getByTestId("settings-search"), "password");
    await user.click(passwordResult());
    expect(where()).toBe("/settings/privacy");
    expect(screen.getByTestId("settings-password-form")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set password" })).toBeInTheDocument();
    expect(screen.getByTestId("settings-password-new")).toHaveFocus();
  });

  it("between a phone and the index's width: the search above the page opens the form too", async () => {
    windowIs(false);
    const { user } = renderSettings("/settings");
    await user.type(screen.getByTestId("settings-page-search-field"), "password");
    await user.click(passwordResult());
    expect(where()).toBe("/settings/privacy");
    expect(screen.getByTestId("settings-password-new")).toHaveFocus();
  });

  it("on a wide screen: the index's search opens the form too", async () => {
    windowIs(false);
    const { user } = renderSettings("/settings");
    expect(screen.queryByTestId("settings-password-form")).not.toBeInTheDocument();
    await user.type(screen.getByTestId("settings-index-search"), "password");
    await user.click(passwordResult());
    expect(where()).toBe("/settings/privacy");
    expect(screen.getByTestId("settings-password-new")).toHaveFocus();
  });
});

describe("Switch profile found by the search", () => {
  beforeEach(() => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    createProfile("Work");
  });
  afterEach(() => { fakeEngine.features = { ...fakeEngine.features, profiles: false }; });

  const switchResult = () => screen.getAllByTestId("settings-search-result").find((row) => row.textContent?.startsWith("Switch profile"))!;
  const switcher = () => screen.getByRole("menu", { name: "Switch profile" });

  it("on a phone: opens the switcher itself over the menu, the focus in it, and closing gives the focus back to the result", async () => {
    windowIs(true);
    const { user } = renderApp(<LockScreenProvider><UpdateProvider><Harness /><MobileTabBar /></UpdateProvider></LockScreenProvider>);
    await user.click(screen.getByRole("button", { name: "Settings tab" }));
    await user.type(screen.getByTestId("settings-search"), "switch profile");
    await user.click(switchResult());
    // Not the Profile section, which holds no switcher: the switcher, over the menu it was found in.
    expect(where()).toBe("/settings");
    expect(switcher()).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(switchResult()).toHaveFocus();
  });

  it("on a wide screen: both searches open the account bar's switcher, the focus in it, and its Escape gives it back to the result", async () => {
    windowIs(false);
    const { user } = renderApp(<LockScreenProvider><UpdateProvider><AccountBar /><Harness /></UpdateProvider></LockScreenProvider>, { route: "/settings" });
    for (const search of ["settings-index-search", "settings-page-search-field"]) {
      await user.clear(screen.getByTestId(search));
      await user.type(screen.getByTestId(search), "switch profile");
      await user.click(switchResult());
      expect(where(), search).toBe("/settings");
      expect(switcher()).toContainElement(document.activeElement as HTMLElement);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(switchResult(), search).toHaveFocus();
    }
  });

  it("is found by its own name in every language, and opens the switcher there too", () => {
    for (const [language, strings] of Object.entries(locales) as [Language, (typeof locales)[Language]][]) {
      const t = translateWith(strings, language);
      const found = searchSettings(t("profileSwitcher.title"), t, () => true);
      expect(found.map((entry) => entry.label), language).toContain("profileSwitcher.title");
      expect(found.find((entry) => entry.label === "profileSwitcher.title")?.opens, language).toBe("profileSwitcher");
    }
  });

  // Each option found lands where its label shows; the switcher, which the Profile section does not hold, opens where it is.
  it("on a wide screen, the Profile section shows each option the search finds in it, but the switcher it opens", () => {
    windowIs(false);
    renderSettings("/settings");
    const t = translateWith(locales.en, "en");
    const section = document.getElementById("settings-section-profile")!;
    for (const entry of SETTINGS_INDEX.filter((option) => option.section === "profile")) {
      if (entry.opens === "profileSwitcher") expect(section, entry.label).not.toHaveTextContent(t(entry.label));
      else expect(section, entry.label).toHaveTextContent(t(entry.label));
    }
  });
});

describe("Settings on a wide screen", () => {
  it("keeps every section on one page, with an index beside it", () => {
    windowIs(false);
    renderSettings("/settings");
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(screen.getByTestId("settings-index")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-menu")).not.toBeInTheDocument();
    for (const testId of ["settings-language", "settings-sounds", "settings-lock", "network-relays-field", "clear-all-data", "settings-about-version"]) {
      expect(screen.getByTestId(testId)).toBeInTheDocument();
    }
  });

  it("picking a section in the index names it in the address", async () => {
    windowIs(false);
    const { user } = renderSettings("/settings");
    await user.click(screen.getByTestId("settings-index-privacy"));
    expect(where()).toBe("/settings/privacy");
    expect(screen.getByTestId("settings-index-privacy")).toHaveAttribute("aria-current", "true");
    // Still the whole page.
    expect(screen.getByTestId("settings-sounds")).toBeInTheDocument();
  });

  // The result picked leaves with the search's list: its section's title takes the focus, as a phone's section screen does.
  it("with the keys: an option found by the search gives the focus to its section's title, not to the page", async () => {
    windowIs(false);
    const { user } = renderSettings("/settings");
    for (const search of ["settings-index-search", "settings-page-search-field"]) {
      await user.type(screen.getByTestId(search), "my IP");
      screen.getByTestId("settings-search-result").focus();
      await user.keyboard("{Enter}");
      expect(where()).toBe("/settings/network");
      expect(screen.queryByTestId("settings-search-result")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 2, name: "Network" }), search).toHaveFocus();
    }
    // Found again in the section already picked (no new address): the same.
    await user.type(screen.getByTestId("settings-index-search"), "turn");
    screen.getAllByTestId("settings-search-result").find((row) => row.textContent?.includes("TURN"))!.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("heading", { level: 2, name: "Network" })).toHaveFocus();
  });

  it("with the keys: Clear and Delete all chats' confirms take the focus in, and their Cancel gives it back to the button", async () => {
    windowIs(false);
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "a".repeat(52), encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000 });
    const { user } = renderSettings("/settings/storage");

    screen.getByTestId("clear-all-data").focus();
    await user.keyboard("{Enter}");
    const list = screen.getByTestId("clear-all-data-list");
    expect(within(list).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("clear-all-data-list")).not.toBeInTheDocument();
    expect(screen.getByTestId("clear-all-data")).toHaveFocus();

    const remove = await screen.findByTestId("delete-all-chats");
    await vi.waitFor(() => expect(remove).toBeEnabled());
    remove.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("delete-all-chats-confirm")).toHaveFocus();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("delete-all-chats")).toHaveFocus();
  });

  it("Delete all chats' Confirm says the chats are gone, and hands the focus to the next control, not to the page", async () => {
    windowIs(false);
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: "a".repeat(52), encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000 });
    const { user } = renderSettings("/settings/storage");

    const remove = await screen.findByTestId("delete-all-chats");
    await vi.waitFor(() => expect(remove).toBeEnabled());
    remove.focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    // The result, not the button's words again.
    expect(await screen.findByTestId("settings-notice")).toHaveTextContent("All chats deleted");
    expect(screen.getByTestId("delete-all-chats")).toBeDisabled();
    expect(screen.getByTestId("clear-all-data")).toHaveFocus();
  });

  it("an old address shows the whole page too", async () => {
    windowIs(false);
    renderSettings("/settings/advanced");
    expect(await screen.findByTestId("network-relays-field")).toBeInTheDocument();
    expect(screen.getByTestId("settings-sounds")).toBeInTheDocument();
  });
});

describe("settings sections", () => {
  it("a section's deep link gets Settings and home under it", () => {
    expect(anchorTarget("/settings/appearance")).toEqual([{ path: HOME }, { path: "/settings" }, { path: "/settings/appearance", up: true }]);
    expect(anchorTarget("/wallet")).toEqual([{ path: HOME }, { path: "/wallet" }]);
    const steps = plan(stackOf("/settings/network", null), anchorTarget("/settings/network"));
    expect(steps).toMatchObject({ back: 0, replace: { path: HOME }, push: [{ path: "/settings" }, { path: "/settings/network" }] });
    expect(readNav(steps.push[1].state)).toEqual({ below: [{ path: "/settings" }], up: true });
  });

  it("reads an address's section, an old one's new place included", () => {
    expect(settingsSection("appearance")).toBe("appearance");
    expect(settingsSection("advanced")).toBe("network");
    expect(settingsSection("nope")).toBeNull();
    expect(settingsSection(undefined)).toBeNull();
  });

  it("the wide index marks the section picked while it is in view, else the one at the page's top, and the last at its end", () => {
    // The last three sections at the page's end: Network's top passed the line (148), Data & storage and About are below it.
    const boxes = [
      { section: "privacy", top: -600, bottom: -100 },
      { section: "network", top: -90, bottom: 400 },
      { section: "storage", top: 410, bottom: 640 },
      { section: "about", top: 650, bottom: 800 },
    ] as const;
    expect(sectionInView(boxes, 148, 800, true, "about")).toBe("about");
    expect(sectionInView(boxes, 148, 800, true, "storage")).toBe("storage");
    // Picked, and the page has since grown under it (options still loading): still the one picked.
    expect(sectionInView(boxes, 148, 800, false, "about")).toBe("about");
    // Nothing picked, or scrolled by hand since: the one at the top, and the last at the end.
    expect(sectionInView(boxes, 148, 800, false, null)).toBe("network");
    expect(sectionInView(boxes, 148, 800, true, null)).toBe("about");
    // Picked, but out of view: the same rules.
    expect(sectionInView(boxes, 148, 800, false, "privacy")).toBe("network");
    // Above the first section: the first.
    expect(sectionInView([{ section: "profile", top: 200, bottom: 400 }], 148, 800, false, null)).toBe("profile");
  });

  it("finds an option by the words people look for it by, not only its label, in the language shown", () => {
    const found = (language: Language, query: string) => searchSettings(query, translateWith(locales[language], language), () => true).map((entry) => entry.label);
    expect(found("en", "dark")).toEqual(["settings.colorScheme"]);
    expect(found("en", "theme")).toEqual(["settings.colorTheme", "settings.colorScheme"]);
    expect(found("en", "colour")).toEqual(["settings.colorTheme"]);
    expect(found("en", "password")).toEqual(["settings.lockScreen", "settings.password"]);
    expect(found("en", "mentions")).toEqual(["settings.cues.chat"]);
    expect(found("pt", "escuro")).toEqual(["settings.colorScheme"]);
    expect(found("zh", "深色")).toEqual(["settings.colorScheme"]);
    expect(found("ar", "داكن")).toEqual(["settings.colorScheme"]);
    // Words of another language are not found: the search is in the language shown.
    expect(found("pt", "dark")).toEqual([]);
  });

  it("every option the search knows has an English label, and search ignores case and accents", () => {
    const t = (key: string) => key.split(".").reduce<unknown>((at, part) => (at as Record<string, unknown>)?.[part], en) as string;
    for (const entry of SETTINGS_INDEX) {
      expect(typeof t(entry.label), entry.label).toBe("string");
      if (entry.words) expect(typeof t(entry.words), entry.words).toBe("string");
    }
    expect(searchSettings("LOCK", t, () => true).map((entry) => entry.label)).toContain("settings.lockScreen");
    const accents = (key: string) => (key === "settings.language" ? "Língua" : t(key));
    expect(searchSettings("lingua", accents, () => true).map((entry) => entry.label)).toEqual(["settings.language"]);
    // An option this device lacks is not offered.
    expect(searchSettings("update", t, (needs) => needs !== "updates").map((entry) => entry.label)).not.toContain("updates.auto");
  });
});
