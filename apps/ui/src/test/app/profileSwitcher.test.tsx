import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HashRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountBar } from "../../components/AccountBar";
import { InstallSteps } from "../../components/InstallApp";
import { MobileTabBar } from "../../components/MobileTabBar";
import { resetInstallPrompt, watchInstallPrompt } from "../../lib/installPrompt";
import { ProfileSwitchSplash } from "../../components/ProfileSwitchSplash";
import { I18nProvider } from "../../contexts/I18nContext";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { SettingsProvider } from "../../contexts/SettingsContext";
import { openProfileSwitcher } from "../../hooks/useProfileSwitcher";
import { activeProfileId, createProfile, lastRouteOf, pendingSwitch, prefixOf, renameProfile, ROUTE_RETURNS, settingsKeyFor, switchProfile, type ProfileEntry } from "../../lib/profiles";
import { fakeEngine } from "../fakeEngine";
import { shownInName } from "../labelInName";
import { renderApp } from "../render";

// covers: profiles.switcher

/** Where a click in the switcher led, and with what. */
function Landed() {
  const location = useLocation();
  return <p data-testid="landed">{location.pathname}{(location.state as { newProfile?: boolean } | null)?.newProfile ? " +new" : ""}</p>;
}

function renderBar(ui = <AccountBar />) {
  return renderApp(
    <Routes>
      <Route path="/" element={ui} />
      <Route path="*" element={<Landed />} />
    </Routes>,
  );
}

/** A chat of another profile with `messages` messages, `read` of them read: what that profile left unread. */
function chatIn(entry: ProfileEntry, messages: number, read: number) {
  const prefix = prefixOf(entry.id), id = `chat${messages}${read}`;
  localStorage.setItem(`${prefix}${id}`, JSON.stringify({ id, mySeedB64: "s", peerPubKeyB64: "p", encKeyB64: "e", createdAt: 0, messages: Array.from({ length: messages }, (_, i) => ({ id: `m${i}` })) }));
  localStorage.setItem(`${prefix}read_${id}`, String(read));
}
/** A profile with its own lock turned on. */
function lock(entry: ProfileEntry) {
  const settings = JSON.parse(localStorage.getItem(settingsKeyFor(entry.id)) ?? "{}");
  localStorage.setItem(settingsKeyFor(entry.id), JSON.stringify({ ...settings, lockScreen: { enabled: true, passwordHash: "hash", timeout: 5 } }));
}

const menu = () => screen.getByRole("menu", { name: "Switch profile" });
const others = () => within(menu()).getAllByTestId("profile-switcher-item");

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
  sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
});
afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
  // What a sheet opened under fake timers left to do (its history entry, lib/layerHistory.ts) is done before the next.
  if (vi.isFakeTimers()) act(() => { vi.runOnlyPendingTimers(); });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the account switcher on the account bar", () => {
  it("lists the active profile first and marked, then Add a profile and Manage profiles", async () => {
    renameProfile("", "Personal");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ defaultNickname: "Miguel" }));
    const { user } = renderBar();

    const opener = screen.getByTestId("account-profile");
    expect(opener).toHaveAttribute("aria-haspopup", "menu");
    expect(opener).toHaveAttribute("aria-expanded", "false");
    expect(opener).toHaveAttribute("aria-keyshortcuts", "Alt+Shift+P");
    await user.click(opener);
    expect(opener).toHaveAttribute("aria-expanded", "true");

    const current = within(menu()).getByTestId("profile-switcher-current");
    // agents#1655: in Arabic its name starts at the start edge, and "Open profile"'s chevron points to the end.
    expect(current).toHaveClass("text-start");
    expect(current).not.toHaveClass("text-left");
    expect(current.querySelector("svg")).toHaveClass("rtl:-scale-x-100");
    expect(current).toHaveAttribute("role", "menuitem");
    expect(current).toHaveAccessibleName("Personal, Miguel, current profile. Open profile");
    expect(within(menu()).queryAllByTestId("profile-switcher-item")).toHaveLength(0);
    expect(within(menu()).getByRole("menuitem", { name: "Add a profile" })).toBeInTheDocument();
    expect(within(menu()).getByRole("menuitem", { name: "Manage profiles" })).toBeInTheDocument();
    // Only one profile: nothing to point at on the Profile picture.
    expect(screen.queryByTestId("account-profile-others")).not.toBeInTheDocument();
  });

  it("shows each other profile with what it left unread, and a locked one only as locked", async () => {
    const work = createProfile("Work"), family = createProfile("Family");
    chatIn(work, 5, 2);
    chatIn(work, 1, 1);
    chatIn(family, 4, 0);
    lock(family);
    const { user } = renderBar();

    // Something unread in another profile: a ring on the Profile picture, and its name says so.
    expect(await screen.findByTestId("account-profile-others")).toBeInTheDocument();
    expect(screen.getByTestId("account-profile")).toHaveAccessibleName(/unread messages in another profile/);

    await user.click(screen.getByTestId("account-profile"));
    const [workItem, familyItem] = others();
    expect(workItem).toHaveAttribute("aria-checked", "false");
    expect(workItem).toHaveAccessibleName("Switch to Work, 3 unread");
    expect(within(workItem).getByTestId("profile-switcher-unread")).toHaveTextContent("3");
    // Being able to open this profile does not open the others: no count, no picture of a locked one.
    expect(familyItem).toHaveAccessibleName("Switch to Family, locked");
    expect(within(familyItem).queryByTestId("profile-switcher-unread")).not.toBeInTheDocument();
    expect(within(familyItem).getByTestId("profile-switcher-locked")).toBeInTheDocument();
  });

  it("switches in one tap: the other profile becomes active, this one keeps its place, and the overlay says which", async () => {
    const work = createProfile("Work");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    renderBar(<><AccountBar /><LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider></>);
    window.history.replaceState(null, "", "#/wallet");
    // The reload itself is left out: the test stays on this page.
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, hash: "#/wallet", reload } as Location);

    fireEvent.click(screen.getByTestId("account-profile"));
    fireEvent.click(others()[0]);

    expect(lastRouteOf("")).toBe("/wallet");
    expect(pendingSwitch()).toMatchObject({ id: work.id, name: "Work" });
    expect(screen.getByTestId("profile-switch-splash")).toHaveTextContent("Opening \u2068Work\u2069…");
    // Under the overlay this page is still Personal until the moment it reloads as Work.
    expect(activeProfileId()).toBe("");
    act(() => { vi.advanceTimersByTime(100); });
    expect(activeProfileId()).toBe(work.id);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("opens from the keyboard (Alt+Shift+P), moves with the arrows and gives the focus back on Escape", async () => {
    createProfile("Work");
    createProfile("Family");
    const { user } = renderBar();
    const before = screen.getByTestId("account-settings");
    before.focus();

    await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
    const items = [...menu().querySelectorAll<HTMLElement>("[role^=menuitem]")];
    // Each profile's initial is drawn, not text: a profile reads as its name, not "WWork".
    expect(items.map((item) => item.textContent)).toEqual([expect.stringContaining("Personal"), "Set a status", "Work", "Family", "+Add a profile", "Add this device to another profile", "Manage profiles"]);
    // The first other profile has the focus: the likeliest next step (past this profile's status).
    expect(items[2]).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(items[3]).toHaveFocus();
    await user.keyboard("{End}");
    expect(items[6]).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(items[0]).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(items[6]).toHaveFocus();
    await user.keyboard("{Home}");
    expect(items[0]).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(before).toHaveFocus();
  });

  it("closing with Alt+Shift+P or after opening without prior focus returns focus to the switcher opener instead of body", async () => {
    createProfile("Work");
    const { user } = renderBar();
    const opener = screen.getByTestId("account-profile");

    // Opened from a focused control and toggled shut with Alt+Shift+P: restores that control.
    const settings = screen.getByTestId("account-settings");
    settings.focus();
    await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
    expect(menu()).toBeInTheDocument();
    await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(settings).toHaveFocus();

    // Opened when nothing had focus (WebKit pointer click or Alt+Shift+P from body), then clicking the non-button header and pressing Escape: restores the opener.
    document.body.focus();
    fireEvent.click(opener);
    expect(menu()).toBeInTheDocument();
    document.body.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("Install app from the switcher restores focus to the switcher opener when Safari's install steps close", async () => {
    createProfile("Work");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15");
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0);
    resetInstallPrompt();
    watchInstallPrompt();
    try {
      const { user } = renderBar(<><AccountBar /><InstallSteps /></>);
      const opener = screen.getByTestId("account-profile");
      opener.focus();
      await user.keyboard("{Enter}");
      const install = within(menu()).getByTestId("install-app-menu");
      install.focus();
      await user.keyboard("{Enter}");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(screen.getByTestId("install-steps")).toBeInTheDocument();
      await user.click(screen.getByTestId("install-steps-done"));
      expect(screen.queryByTestId("install-steps")).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    } finally {
      resetInstallPrompt();
    }
  });

  it("a press outside leaves the focus where it went, and an Escape after a press dragged back into it gives the focus back", async () => {
    createProfile("Work");
    const { user } = renderBar(<><button data-testid="beside">Beside</button><AccountBar /></>);
    const opener = screen.getByTestId("account-profile");
    const beside = screen.getByTestId("beside");

    opener.focus();
    await user.keyboard("{Enter}");
    await user.click(beside);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(beside).toHaveFocus();

    // Pressed outside and let go on a row: it stays open, and that press no longer decides what a later Escape does.
    opener.focus();
    await user.keyboard("{Enter}");
    const row = within(menu()).getByTestId("profile-switcher-add");
    fireEvent.pointerDown(beside);
    fireEvent.pointerUp(row);
    expect(menu()).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("a press on its title focuses the menu itself, from where ArrowUp goes to its last row and ArrowDown to its first", async () => {
    createProfile("Work");
    const { user } = renderBar();
    screen.getByTestId("account-profile").focus();
    for (const [key, last] of [["{ArrowUp}", true], ["{ArrowDown}", false]] as const) {
      await user.keyboard("{Enter}");
      await user.click(within(menu()).getByText("Switch profile"));
      expect(menu(), key).toHaveFocus();
      await user.keyboard(key);
      const rows = menu().querySelectorAll<HTMLElement>("[role^=menuitem]");
      expect(rows[last ? rows.length - 1 : 0], key).toHaveFocus();
      await user.keyboard("{Escape}");
    }
  });

  it("gives the focus to its opener when what had the focus before it opened is hidden by the time it closes", async () => {
    createProfile("Work");
    const { user } = renderBar(<><button data-testid="beside">Beside</button><AccountBar /></>);
    const beside = screen.getByTestId("beside");
    beside.focus();
    act(() => openProfileSwitcher());
    expect(menu()).toContainElement(document.activeElement as HTMLElement);
    beside.hidden = true;
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("account-profile")).toHaveFocus();
  });

  it("Tab closes it and goes on from Profile, Shift+Tab gives Profile the focus back, as from a menu's button", async () => {
    createProfile("Work");
    const { user } = renderBar();
    const opener = screen.getByTestId("account-profile");
    const next = within(screen.getByRole("navigation")).getAllByRole("button")[1];
    for (const [keys, lands] of [["{Tab}", next], ["{Shift>}{Tab}{/Shift}", opener]] as const) {
      opener.focus();
      await user.keyboard("{Enter}");
      expect(menu()).toContainElement(document.activeElement as HTMLElement);
      await user.keyboard(keys);
      expect(screen.queryByRole("menu"), keys).not.toBeInTheDocument();
      expect(lands, keys).toHaveFocus();
    }
  });

  it("opens with the key that types P on any keyboard, as Ctrl+N and Ctrl+F do", () => {
    createProfile("Work");
    renderBar();
    // Dvorak: the key at a US keyboard's P types L (the chat list's Alt+Shift+L), and P is at R's place.
    fireEvent.keyDown(window, { code: "KeyP", key: "L", altKey: true, shiftKey: true });
    expect(screen.queryByTestId("profile-switcher")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { code: "KeyR", key: "P", altKey: true, shiftKey: true });
    expect(screen.getByTestId("profile-switcher")).toBeInTheDocument();
    // A keyboard with no Latin letters (Russian): the key at P's place.
    fireEvent.keyDown(window, { code: "KeyP", key: "З", altKey: true, shiftKey: true });
    expect(screen.queryByTestId("profile-switcher")).not.toBeInTheDocument();
  });

  it("opens once while Alt+Shift+P is held down, as Ctrl+N does", () => {
    createProfile("Work");
    renderBar();
    fireEvent.keyDown(window, { code: "KeyP", key: "P", altKey: true, shiftKey: true });
    for (let i = 0; i < 3; i++) {
      expect(fireEvent.keyDown(window, { code: "KeyP", key: "P", altKey: true, shiftKey: true, repeat: true })).toBe(false);
    }
    expect(screen.getByTestId("profile-switcher")).toBeInTheDocument();
  });

  it("stays shut on Alt+Shift+P behind a modal dialog or the lock screen, and opens again once it is gone", async () => {
    createProfile("Work");
    const { user } = renderBar();
    // A `<dialog>` shown as a modal (Join), then the lock screen: a modal panel over the whole app (LockScreen.tsx).
    const join = document.body.appendChild(document.createElement("dialog"));
    join.setAttribute("open", "");
    const lockPanel = Object.assign(document.createElement("div"), { role: "dialog" });
    lockPanel.setAttribute("aria-modal", "true");
    try {
      await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
      expect(screen.queryByTestId("profile-switcher")).not.toBeInTheDocument();
      join.remove();
      document.body.appendChild(lockPanel);
      await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
      expect(screen.queryByTestId("profile-switcher")).not.toBeInTheDocument();
    } finally { join.remove(); lockPanel.remove(); }
    await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
    expect(screen.getByTestId("profile-switcher")).toBeInTheDocument();
  });

  it("opens on a click on Profile, closes on a click outside or a second click, and its first entry is the Profile page", async () => {
    const { user } = renderBar();
    await user.click(screen.getByTestId("account-profile"));
    expect(menu()).toBeInTheDocument();
    await user.click(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("account-profile"));
    expect(menu()).toBeInTheDocument();
    await user.click(screen.getByTestId("account-profile"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByTestId("landed")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("account-profile"));
    await user.click(within(menu()).getByTestId("profile-switcher-current"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("landed")).toHaveTextContent(/^\/profile$/);
  });

  it("Add a profile opens Profile with the form open; Manage profiles opens Profile", async () => {
    const { user, unmount } = renderBar();
    await user.click(screen.getByTestId("account-profile"));
    await user.click(within(menu()).getByRole("menuitem", { name: "Add a profile" }));
    expect(screen.getByTestId("landed")).toHaveTextContent("/profile +new");
    unmount();

    const again = renderBar();
    await again.user.click(screen.getByTestId("account-profile"));
    await again.user.click(within(menu()).getByRole("menuitem", { name: "Manage profiles" }));
    expect(screen.getByTestId("landed")).toHaveTextContent(/^\/profile$/);
  });

  it("is not offered where the client has one profile only: Profile is the page, with no menu", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: false };
    const { user } = renderBar();
    expect(screen.getByTestId("account-profile")).not.toHaveAttribute("aria-haspopup");
    await user.keyboard("{Alt>}{Shift>}P{/Shift}{/Alt}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("account-profile"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("landed")).toHaveTextContent("/profile");
  });
});

describe("the account switcher on a phone", () => {
  it("carries the active profile on the Settings tab and opens as a sheet on a long press", () => {
    const work = createProfile("Work");
    chatIn(work, 2, 0);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    renderBar(<MobileTabBar />);
    const tab = screen.getByTestId("mobile-tab-settings");
    expect(screen.getByTestId("mobile-tab-profile")).toBeInTheDocument();
    expect(tab).toHaveAttribute("aria-haspopup", "menu");
    // Named "Settings, Personal": the profile's initial on the icon is drawn, so the name holds all the tab shows.
    expect(tab).toHaveAccessibleName(/^Settings, Personal/);
    expect(tab).toHaveAccessibleName(shownInName(tab));

    // A short tap is Settings; holding it is the switcher.
    fireEvent.pointerDown(tab, { pointerType: "touch" });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.pointerUp(tab, { pointerType: "touch" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.pointerDown(tab, { pointerType: "touch" });
    act(() => { vi.advanceTimersByTime(500); });
    expect(menu()).toHaveClass("profile-switcher-sheet");
    expect(screen.getByTestId("profile-switcher-backdrop")).toBeInTheDocument();
    // The tap that ends the long press does not also open Settings.
    fireEvent.pointerUp(tab, { pointerType: "touch" });
    fireEvent.click(tab);
    expect(screen.queryByTestId("landed")).not.toBeInTheDocument();
  });

  it("Back (Android's back gesture) closes the sheet alone: Settings stays under it, and the next Back goes on", async () => {
    createProfile("Work");
    window.history.replaceState(null, "", "#/");
    const user = userEvent.setup();
    render(
      <HashRouter><SettingsProvider><I18nProvider>
        <Routes>
          <Route path="/" element={<h1>Chats</h1>} />
          {/* Settings → Profiles, as the page's row opens it. */}
          <Route path="/settings" element={<button onClick={openProfileSwitcher}>Profiles</button>} />
        </Routes>
        <Landed />
        <MobileTabBar />
      </I18nProvider></SettingsProvider></HashRouter>,
    );
    await user.click(screen.getByTestId("mobile-tab-settings"));
    await waitFor(() => expect(screen.getByTestId("landed")).toHaveTextContent("/settings"));
    await user.click(screen.getByRole("button", { name: "Profiles" }));
    expect(menu()).toHaveClass("profile-switcher-sheet");
    // Its history entry is pushed once the tap's changes are in.
    await act(() => new Promise((done) => setTimeout(done, 20)));

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.queryByTestId("profile-switcher-backdrop")).not.toBeInTheDocument();
    expect(screen.getByTestId("landed")).toHaveTextContent("/settings");

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(screen.getByTestId("landed")).toHaveTextContent(/^\/$/));
  });

  // The sheet comes last on the page: closed before the focus moved, Tab started from where it was, after every control,
  // and the focus left the page (Chromium's body). The menu button pattern: Tab goes on from the opener, Shift+Tab to it.
  it("Tab closes the sheet and goes on from what opened it, Shift+Tab gives it the focus back: never the page's body", async () => {
    createProfile("Work");
    window.history.replaceState(null, "", "#/settings");
    const user = userEvent.setup();
    render(
      <HashRouter><SettingsProvider><I18nProvider>
        <Routes>
          <Route path="/settings" element={<><button>Before</button><button onClick={openProfileSwitcher}>Profiles</button><button>After</button></>} />
        </Routes>
        <MobileTabBar />
      </I18nProvider></SettingsProvider></HashRouter>,
    );
    const opener = screen.getByRole("button", { name: "Profiles" });
    for (const [keys, lands] of [["{Tab}", screen.getByRole("button", { name: "After" })], ["{Shift>}{Tab}{/Shift}", opener]] as const) {
      opener.focus();
      await user.keyboard("{Enter}");
      expect(menu()).toHaveClass("profile-switcher-sheet");
      expect(menu()).toContainElement(document.activeElement as HTMLElement);
      await user.keyboard(keys);
      expect(screen.queryByRole("menu"), keys).not.toBeInTheDocument();
      expect(lands, keys).toHaveFocus();
    }
  });

  it("a touch tap on the phone sheet's backdrop closes the sheet without clicking through onto controls behind it", () => {
    createProfile("Work");
    const behindPressed = vi.fn();
    renderBar(<><button data-testid="behind-sheet" onClick={behindPressed}>Behind</button><MobileTabBar /></>);
    act(() => openProfileSwitcher());
    const backdrop = screen.getByTestId("profile-switcher-backdrop");
    act(() => {
      backdrop.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 20, clientY: 20 }));
      backdrop.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", clientX: 20, clientY: 20 }));
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    const behind = screen.getByTestId("behind-sheet");
    act(() => {
      behind.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      behind.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      behind.click();
    });
    expect(behindPressed).not.toHaveBeenCalled();
  });
});

describe("the switch overlay after the reload", () => {
  it("shows the profile being opened, then lets go once its peer is there", () => {
    sessionStorage.setItem("ghostly_switching", JSON.stringify({ id: "", name: "Personal", color: "#22d3ee", at: Date.now() }));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    renderApp(<LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("Opening \u2068Personal\u2069…");
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByTestId("profile-switch-splash")).toHaveAttribute("data-leaving");
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByTestId("profile-switch-splash")).not.toBeInTheDocument();
    expect(pendingSwitch()).toBeNull();
  });

  // In a language of the other direction, a name's ending punctuation was drawn on its other side ("!Club").
  it("names the profile in its own direction", () => {
    sessionStorage.setItem("ghostly_switching", JSON.stringify({ id: "", name: "Club!", color: "#22d3ee", at: Date.now() }));
    renderApp(<LockScreenProvider><ProfileSwitchSplash /></LockScreenProvider>, { language: "ar" });
    expect(screen.getByRole("status")).toHaveTextContent("جارٍ فتح \u2068Club!\u2069…");
  });
});

describe("where a profile reopens", () => {
  it("is a place, never an address that carries keys", () => {
    localStorage.setItem(`${prefixOf("")}last_route`, "/chat/abc123");
    expect(lastRouteOf("")).toBe("/chat/abc123");
    localStorage.setItem(`${prefixOf("")}last_route`, "/chat/seed/key/enc");
    expect(lastRouteOf("")).toBe("/");
    localStorage.setItem(`${prefixOf("")}last_route`, "/join/group1/secret");
    expect(lastRouteOf("")).toBe("/");
  });

  // Settings' sections, Saved, Tasks and Apps were dropped when left: switching back opened the chat list.
  it.each(["/settings/appearance", "/settings/advanced", "/settings/gone", "/settings", "/saved", "/tasks", "/apps", "/wallet", "/chat/abc123"])("is %s when it was left there", (route) => {
    const work = createProfile("Work");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    window.history.replaceState(null, "", `#${route}?from=test`);
    switchProfile(work.id);
    vi.clearAllTimers();
    expect(lastRouteOf("")).toBe(route);
  });

  it.each(["/shared", "/new", "/scan", "/chat/abc123/key", "/settings/appearance/more", "/join/group1/secret"])("is the chat list when it was left on %s", (route) => {
    const work = createProfile("Work");
    localStorage.setItem(`${prefixOf("")}last_route`, "/wallet");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    window.history.replaceState(null, "", `#${route}`);
    switchProfile(work.id);
    vi.clearAllTimers();
    expect(lastRouteOf("")).toBe("/");
  });

  // A route added to the router without a word on it here would be dropped again, or kept when it carries keys.
  it("is decided for every route of the router", () => {
    const router = readFileSync(join(fileURLToPath(import.meta.url), "../../../Root.tsx"), "utf8");
    const routes = [...router.matchAll(/<Route\s+path="([^"]+)"/g)].map((match) => match[1]).filter((path) => path !== "*");
    expect(routes.length).toBeGreaterThan(10);
    expect([...routes].sort()).toEqual(Object.keys(ROUTE_RETURNS).sort());
  });
});
