import { useState, type ReactNode } from "react";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeviceInvite, turnName } from "@ghostly/core";
import type { EnrollView } from "@ghostly/browser/devices/enroll";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import { AccountBar } from "../../components/AccountBar";
import { JoinDialog } from "../../components/JoinDialog";
import { ProfileSwitcherMenu } from "../../components/ProfileSwitcher";
import { Sidebar } from "../../components/Sidebar";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { JoinHost } from "../../components/devices/JoinHost";
import { JoinProfileDialog } from "../../components/devices/JoinProfileDialog";
import { Home } from "../../pages/Home";
import { LockScreenProvider, useLockScreen } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { Profile } from "../../pages/Profile";
import { deviceLink, deviceLinkQr, deviceNoun, offerDeviceLink, readDeviceLink, takeDeviceLink, takeDeviceLinkFromAddress, takeJoinRequest, timeLeft } from "../../lib/devices";
import { handOverUnlock, takeUnlockHandover } from "../../lib/lockHandover";
import { activeProfileId, createProfile, listProfiles, prefixOf } from "../../lib/profiles";
import { askNameIn, nameStepPending } from "../../lib/nameStep";
import { hashPassword } from "../../lib/settings";
import { listSessions } from "../../lib/storage";
import { appLinkOrigin } from "../../lib/url";
import { fakeEngine, groupView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: devices.enroll

/*
 * Adding this device to a profile it does not hold yet (WISP 06 § User experience). Every route to a device code ends on
 * one screen, "Add this phone to <profile>", in any profile: the camera opening the link, Join on the chat list, "I
 * already use Ghostly", "Add this device to another profile", a paste. That screen joins here in a fresh profile, and
 * makes a new profile for the code (which goes on to the digits by itself) in one that holds something, never putting
 * the code into a profile in use.
 */

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const Providers = ({ children }: { children: ReactNode }) => <LockScreenProvider><UpdateProvider>{children}</UpdateProvider></LockScreenProvider>;
const code = () => createDeviceInvite(new Uint8Array(32).fill(7)).code;
const JOIN_REQUEST = "ghostly_join_device";
const HANDOVER = "ghostly_unlock_handover";
const PIXEL = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const IN_USE = "enroll-in-use: This profile is in use here. Add a new profile first, and add the device from there.";

/** A chat in this profile: a device that is in use. */
function aChat() {
  localStorage.setItem(`${prefixOf(activeProfileId())}chat1`, JSON.stringify({ id: "chat1", mySeedB64: "s", peerPubKeyB64: "p", encKeyB64: "e", createdAt: 0, messages: [{ id: "m0" }] }));
}

/** The reload a profile switch ends with, caught: the test stays on this page. */
function catchReload() {
  const reload = vi.fn();
  const location = window.location;
  vi.spyOn(window, "location", "get").mockReturnValue(new Proxy(location, { get: (target, key) => (key === "reload" ? reload : Reflect.get(target, key)) }));
  return reload;
}

const phone = () => vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query === "(width < 768px)", media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
const asPixel = () => Object.defineProperty(navigator, "userAgent", { configurable: true, value: PIXEL });

/** The one screen, once it shows. */
const oneScreen = () => screen.findByTestId("device-join-confirm");

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
  sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
  takeDeviceLink();
});
afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
  Reflect.deleteProperty(navigator, "userAgent");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("I already use Ghostly", () => {
  it("on a phone the chat list of a fresh profile offers it, and the dialog opens over the list", async () => {
    phone();
    const { user } = renderApp(<Providers><Sidebar /><JoinHost /></Providers>);
    await user.click(await screen.findByTestId("sidebar-already"));
    expect(screen.getByTestId("device-join-add")).toHaveTextContent("Add this device to my profile");
  });

  it("on a wide screen the chat list leaves it to the home pane, which opens the same dialog", async () => {
    const { user } = renderApp(<Providers><Sidebar /><Home /><JoinHost /></Providers>);
    expect(screen.queryByTestId("sidebar-already")).toBeNull();
    await user.click(screen.getByTestId("home-already"));
    expect(screen.getByTestId("device-join-restore")).toHaveTextContent("Restore a backup");
  });

  it("the home pane leaves it out in a profile whose only chats are groups or communities, and while its groups load", () => {
    fakeEngine.update({ groupsLoaded: undefined, groups: [] });
    renderApp(<Providers><Home /></Providers>);
    expect(screen.queryByTestId("home-already")).toBeNull();
    act(() => fakeEngine.update({ groupsLoaded: true, groups: [groupView({ id: "g1", status: "active" })] }));
    expect(screen.queryByTestId("home-already")).toBeNull();
    // Loaded with none: a fresh profile again.
    act(() => fakeEngine.update({ groups: [] }));
    expect(screen.getByTestId("home-already")).toBeInTheDocument();
  });

  it("the scanner reads the link, and the one screen names the profile, with the device's name and one button; a fresh profile joins here", async () => {
    asPixel();
    const device = code();
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "confirm", digits: "482913" }));
    fakeEngine.readClipboardText = vi.fn(async () => deviceLink(device, appLinkOrigin(), "Miguel").toUpperCase().replace("#MIGUEL#", "#Miguel#"));
    const { user } = renderApp(<Providers><Home /><JoinHost /></Providers>);
    await user.click(screen.getByTestId("home-already"));
    await user.click(screen.getByTestId("device-join-add"));
    await user.click(await screen.findByRole("button", { name: "Paste from clipboard" }));
    const form = await oneScreen();
    expect(screen.getByTestId("device-join")).toHaveTextContent("Add this phone to “Miguel”");
    expect(screen.getByTestId("device-join-name")).toHaveValue("Phone");
    await waitFor(() => expect(form).toHaveAttribute("data-place", "here"));
    expect(screen.queryByTestId("device-join-new-profile")).toBeNull();
    expect(within(form).getAllByRole("button").filter((b) => b.getAttribute("type") === "submit")).toHaveLength(1);
    await user.click(screen.getByTestId("device-join-next"));
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    expect(fakeEngine.callsTo("deviceEnrollJoin")[0]).toMatchObject({ code: device.toUpperCase(), name: "Phone" });
    // Then the digits, with what to check in words, while the other device is asked.
    expect(await screen.findByTestId("device-join-digits", {}, { timeout: 3_000 })).toHaveTextContent("482 913");
    expect(screen.getByTestId("device-join")).toHaveTextContent("Check that your other device shows the same digits.");
    expect(listProfiles()).toHaveLength(1);
  });
});

describe("in a profile that holds something", () => {
  it("the one screen says a new profile is made; Add makes it with the code, the name and the profile, hands the lock over, and joins nothing here", async () => {
    asPixel();
    aChat();
    const hash = await hashPassword("a long lock password");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: hash, timeoutMinutes: 5 } }));
    const reload = catchReload();
    const device = code();
    fakeEngine.on("deviceEnrollReady", () => "in-use");
    offerDeviceLink(deviceLink(device, appLinkOrigin(), "Miguel"));
    const { user } = renderApp(<JoinHost />);
    const form = await oneScreen();
    await waitFor(() => expect(form).toHaveAttribute("data-place", "new"));
    expect(screen.getByTestId("device-join-new-profile")).toHaveTextContent("Ghostly makes a new profile here for it. Your profile here stays as it is.");
    await user.click(screen.getByTestId("device-join-new-profile-info"));
    expect(screen.getByTestId("device-join")).toHaveTextContent("Switch between them in the profile menu.");
    await user.clear(screen.getByTestId("device-join-name"));
    await user.type(screen.getByTestId("device-join-name"), "Pixel");
    await user.click(screen.getByTestId("device-join-next"));
    const added = listProfiles().find((entry) => entry.name === "Miguel")!;
    expect(added).toBeDefined();
    expect(JSON.parse(sessionStorage.getItem(JOIN_REQUEST)!)).toEqual({ id: added.id, code: device, start: "go", name: "Pixel", profile: "Miguel" });
    // The new profile has the same lock, already passed in this tab: it opens without asking again.
    expect(JSON.parse(sessionStorage.getItem(HANDOVER)!)).toMatchObject({ profile: added.id, hash });
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(0);
    // This profile keeps its chat; the new one is empty.
    expect(listSessions()).toHaveLength(1);
    expect(localStorage.getItem(`${prefixOf(added.id)}chat1`)).toBeNull();
    // A profile made for a code is one added from another device, never a new one: no "What should people call you?".
    expect(nameStepPending(added.id)).toBe(false);
  });

  it("asked as ready, the engine's refusal on join still hands the code to a new profile: no dead end", async () => {
    const reload = catchReload();
    const device = code();
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => { throw new Error(IN_USE); });
    offerDeviceLink(device);
    const { user } = renderApp(<JoinHost />);
    const form = await oneScreen();
    // No profile name in the link: it says "your profile".
    expect(screen.getByTestId("device-join")).toHaveTextContent("Add this computer to your profile");
    await waitFor(() => expect(form).toHaveAttribute("data-place", "here"));
    await user.click(screen.getByTestId("device-join-next"));
    await waitFor(() => expect(sessionStorage.getItem(JOIN_REQUEST)).not.toBeNull());
    const added = listProfiles().find((entry) => entry.name === "From another device")!;
    expect(JSON.parse(sessionStorage.getItem(JOIN_REQUEST)!)).toMatchObject({ id: added.id, code: device, start: "go" });
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it("keeps the profile's own direction in the one screen's title, in Arabic", async () => {
    fakeEngine.on("deviceEnrollReady", () => "ready");
    renderApp(<JoinProfileDialog request={{ code: code(), profile: "Work (2)" }} onClose={() => {}} onRestore={() => {}} />, { language: "ar" });
    await oneScreen();
    const title = screen.getByTestId("device-join").querySelector("h2")!;
    expect([...title.querySelectorAll("bdi")].map((bdi) => bdi.textContent)).toEqual(["Work (2)"]);
    expect(title).toHaveTextContent("أضف هذا الكمبيوتر إلى «Work (2)»");
  });

  it("an app with one profile only says the profile is in use: there is nowhere else to put the code", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: false };
    fakeEngine.on("deviceEnrollReady", () => "in-use");
    offerDeviceLink(code());
    const { user } = renderApp(<JoinHost />);
    const form = await oneScreen();
    await waitFor(() => expect(form).toHaveAttribute("data-place", "nowhere"));
    await user.click(screen.getByTestId("device-join-next"));
    expect(await screen.findByTestId("device-join-error")).toHaveTextContent("This profile is in use here" + "Add a new profile first, then add the device there.");
    expect(listProfiles()).toHaveLength(1);
    expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(0);
  });

  it("on the standby screen a code always goes to a new profile, without asking the engine", async () => {
    catchReload();
    offerDeviceLink(code());
    renderApp(<JoinHost standby />);
    const form = await oneScreen();
    await waitFor(() => expect(form).toHaveAttribute("data-place", "new"));
    expect(fakeEngine.callsTo("deviceEnrollReady")).toHaveLength(0);
  });
});

describe("every route lands on the one screen", () => {
  it("Add this device to another profile, in the profile switcher: the scanner, then the one screen", async () => {
    aChat();
    fakeEngine.on("deviceEnrollReady", () => "in-use");
    const glances = { current: listProfiles()[0], others: [], othersUnread: 0, othersFresh: 0 };
    const { user } = renderApp(<><ProfileSwitcherMenu variant="sheet" glances={glances} onClose={() => {}} /><JoinHost /></>);
    fakeEngine.readClipboardText = vi.fn(async () => code());
    await user.click(screen.getByRole("menuitem", { name: "Add this device to another profile" }));
    await user.click(await screen.findByRole("button", { name: "Paste from clipboard" }));
    const form = await oneScreen();
    await waitFor(() => expect(form).toHaveAttribute("data-place", "new"));
  });

  it("closing that scanner makes nothing", async () => {
    const before = listProfiles().length;
    const glances = { current: listProfiles()[0], others: [], othersUnread: 0, othersFresh: 0 };
    const { user } = renderApp(<><ProfileSwitcherMenu variant="popover" glances={glances} onClose={() => {}} /><JoinHost /></>);
    await user.click(screen.getByTestId("profile-switcher-join"));
    await user.click(await screen.findByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("device-join")).toBeNull();
    expect(screen.queryByRole("button", { name: "Paste from clipboard" })).toBeNull();
    expect(listProfiles()).toHaveLength(before);
    expect(sessionStorage.getItem(JOIN_REQUEST)).toBeNull();
  });

  it("closing that scanner gives the keyboard focus back to the switcher's button, not the page", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    try {
      const { user } = renderApp(<><AccountBar /><JoinHost /></>);
      screen.getByTestId("account-profile").focus();
      await user.keyboard("{Enter}");
      (await screen.findByTestId("profile-switcher-join")).focus();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("button", { name: "Paste from clipboard" })).toHaveFocus();
      // Close and Escape (the <dialog>'s cancel, which happy-dom does not send) end the same way.
      screen.getByRole("button", { name: "Close" }).focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("button", { name: "Paste from clipboard" })).toBeNull());
      expect(screen.getByTestId("account-profile")).toHaveFocus();
    } finally {
      fakeEngine.features = { ...fakeEngine.features, profiles: false };
    }
  });

  it("is under New profile in the profile list, where profiles can be made", async () => {
    const { user } = renderApp(<><Profile /><JoinHost /></>);
    await user.click(screen.getByTestId("profile-join-another"));
    expect(await screen.findByRole("button", { name: "Paste from clipboard" })).toBeInTheDocument();
  });

  it("Join on the chat list: a device code read there goes to the one screen, not to an error", async () => {
    const onClose = vi.fn();
    const device = code();
    fakeEngine.on("deviceEnrollReady", () => "in-use");
    const { user } = renderApp(<><JoinDialog onJoin={() => {}} onClose={onClose} /><JoinHost /></>);
    fakeEngine.readClipboardText = vi.fn(async () => deviceLink(device, appLinkOrigin(), "Work"));
    aChat();
    await user.click(screen.getByRole("button", { name: "Paste from clipboard" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const form = await oneScreen();
    expect(form).toHaveAttribute("data-profile", "Work");
    expect(screen.getByTestId("device-join")).toHaveTextContent("Add this computer to “Work”");
  });

  const set = (devices: DeviceSetView["devices"]): DeviceSetView => ({ state: devices.length ? "active" : "single", devices } as DeviceSetView);

  it("Profile, Devices offers it while the profile has no other device, and not once it has", async () => {
    fakeEngine.on("deviceSet", () => set([]));
    const { user, unmount } = renderApp(<><DevicesSection /><JoinHost /></>);
    const row = await screen.findByTestId("device-join-another-row");
    expect(row).toHaveTextContent("Use this device with a profile from another device");
    await user.click(within(row).getByTestId("device-join-another-open"));
    expect(await screen.findByRole("button", { name: "Paste from clipboard" })).toBeInTheDocument();
    unmount();

    fakeEngine.on("deviceSet", () => set([
      { key: "D".repeat(43), name: "MacBook", slot: 0, self: true, active: true },
      { key: "P".repeat(43), name: "iPhone", slot: 1, self: false, active: false, status: "live" },
    ] as DeviceSetView["devices"]));
    renderApp(<DevicesSection />);
    await screen.findAllByTestId("device-row");
    expect(screen.queryByTestId("device-join-another-row")).toBeNull();
  });

  it("with four devices, Add a device is off and one line says why, the rest behind ⓘ", async () => {
    fakeEngine.on("deviceSet", () => set(["MacBook", "iPhone", "iPad", "Linux"].map((name, slot) => ({ key: String(slot).repeat(43), name, slot, self: slot === 0, active: slot === 0, status: "live" })) as DeviceSetView["devices"]));
    const { user } = renderApp(<DevicesSection />);
    const row = await screen.findByTestId("device-add-full");
    expect(row).toHaveTextContent("This profile has 4 devices, the most it can have.");
    expect(within(row).getByTestId("device-add-open")).toHaveAttribute("aria-disabled", "true");
    await user.click(within(row).getByRole("button", { name: "More info" }));
    expect(row).toHaveTextContent("To add another, remove one first: open its menu below and choose Remove.");
  });

  it("is not offered where an app has one profile only", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: false };
    fakeEngine.on("deviceSet", () => set([]));
    renderApp(<DevicesSection />);
    await waitFor(() => expect(fakeEngine.callsTo("deviceSet").length).toBeGreaterThan(0));
    expect(screen.queryByTestId("device-join-another-row")).toBeNull();
  });
});

describe("the scanner's own words in device mode", () => {
  it("with the camera refused it asks for the code from the other device, not for an invite", async () => {
    const getUserMedia = vi.fn(async () => { throw new DOMException("Permission denied", "NotAllowedError"); });
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    try {
      const { user } = renderApp(<JoinDialog onDevice={async () => {}} onClose={() => {}} />);
      await user.click(screen.getByRole("button", { name: "Scan QR" }));
      const notice = await screen.findByText("Camera unavailable. Paste the code from your other device, or open an image.");
      expect(getUserMedia).toHaveBeenCalled();
      expect(notice.textContent).not.toMatch(/invite/i);
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  it("a code that fails with no reason says nothing was added, not that an invite is invalid", async () => {
    const { user } = renderApp(<JoinDialog onDevice={() => Promise.reject("no")} onClose={() => {}} />);
    fakeEngine.readClipboardText = vi.fn(async () => code());
    await user.click(screen.getByRole("button", { name: "Paste from clipboard" }));
    expect(await screen.findByText("Something went wrong. Nothing was added.")).toBeInTheDocument();
    expect(screen.queryByText(/invite/i)).toBeNull();
  });
});

describe("a device code opened as a link (the QR code, by a phone's camera)", () => {
  it("leaves the address at once, in any case, as a web+ghostly: link, and with the profile's name before it", () => {
    const device = code();
    window.history.replaceState(null, "", `#${device.toUpperCase()}`);
    takeDeviceLinkFromAddress();
    expect(window.location.hash).toBe("#/");
    expect(takeDeviceLink()).toEqual({ code: device.toUpperCase() });
    // Taken once.
    expect(takeDeviceLink()).toBeNull();

    window.history.replaceState(null, "", `#web%2Bghostly%3A${device}`);
    takeDeviceLinkFromAddress();
    expect(window.location.hash).toBe("#/");
    expect(takeDeviceLink()).toEqual({ code: device });

    for (const hash of [`#Ana%20Lu#${device.toUpperCase()}`, `#Ana%20Lu%23${device.toUpperCase()}`]) {
      window.history.replaceState(null, "", hash);
      takeDeviceLinkFromAddress();
      expect(window.location.hash).toBe("#/");
      expect(takeDeviceLink()).toEqual({ code: device.toUpperCase(), profile: "Ana Lu" });
    }
  });

  it("a web+ghostly: link with the profile's name, opened while the app is open, names the profile without the scheme", () => {
    const device = code();
    // As the router's intake hands it over: the path, escaped (the installed app's `/#%s`) or as written, then the hash.
    for (const named of [`#${encodeURIComponent(`web+ghostly:Work#${device}`)}`, `#web+ghostly:Work#${device}`, `#web+ghostly://Work#${device}`]) {
      expect(readDeviceLink(named), named).toEqual({ code: device, profile: "Work" });
    }
    // A name escaped in the link (a space, an accent) is escaped twice by the installed app's `/#%s`.
    for (const name of ["Ana Lu", "Café"]) {
      const named = `#${encodeURIComponent(`web+ghostly:${encodeURIComponent(name)}#${device}`)}`;
      expect(readDeviceLink(named), named).toEqual({ code: device, profile: name });
    }
  });

  it("leaves a chat invite and a route alone, for the router", () => {
    window.history.replaceState(null, "", "#/settings");
    takeDeviceLinkFromAddress();
    expect(window.location.hash).toBe("#/settings");
    expect(takeDeviceLink()).toBeNull();
  });

  it("on a fresh install: the one screen, and the code is used after it in this profile, with the name as edited", async () => {
    const device = code();
    offerDeviceLink(device);
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    const { user } = renderApp(<JoinHost />);
    await oneScreen();
    await user.clear(screen.getByTestId("device-join-name"));
    await user.type(screen.getByTestId("device-join-name"), "Pixel");
    await user.click(screen.getByTestId("device-join-next"));
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    expect(fakeEngine.callsTo("deviceEnrollJoin")[0]).toMatchObject({ code: device, name: "Pixel" });
    expect(screen.queryByRole("textbox", { name: "Invite code" })).toBeNull();
    expect(await screen.findByTestId("device-join-connecting")).toHaveTextContent("Connecting to your other device…");
    expect(listProfiles()).toHaveLength(1);
  });

  it("the name field takes what the device set keeps (16 bytes, whole characters): the name typed is the name every device shows", async () => {
    offerDeviceLink(code());
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    const { user } = renderApp(<JoinHost />);
    await oneScreen();
    const field = screen.getByTestId("device-join-name");
    for (const typed of ["هاتف أحمد الجديد", "仕事用のスマホ", "Téléphone perso", "Celular da Júlia", "工作手机", "Phone 📱"]) {
      await user.clear(field);
      await user.type(field, typed);
      // Typed key by key, a space after a letter left out still fits; the name goes trimmed.
      expect((field as HTMLInputElement).value.trim()).toBe(turnName(typed));
    }
    // A character typed in the middle of a full name is left out, and the name around it stays as it was.
    await user.clear(field);
    await user.type(field, "Celular da Júli");
    await user.type(field, "X", { initialSelectionStart: 0, initialSelectionEnd: 0 });
    expect(field).toHaveValue("Celular da Júli");
    await user.click(screen.getByTestId("device-join-next"));
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    expect(fakeEngine.callsTo("deviceEnrollJoin")[0]).toMatchObject({ name: "Celular da Júli" });
  });

  it("a code the engine refuses is said in one line, with Scan a new code", async () => {
    offerDeviceLink(code());
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => { throw new Error("enroll-used: Another device used this code first."); });
    const { user } = renderApp(<JoinHost />);
    await oneScreen();
    await user.click(screen.getByTestId("device-join-next"));
    expect(await screen.findByTestId("device-join-error")).toHaveTextContent("Another device used this code first. Make a new one.");
    await user.click(screen.getByTestId("device-join-scan-again"));
    expect(await screen.findByRole("button", { name: "Paste from clipboard" })).toBeInTheDocument();
  });

  it("wallets still loading: Getting ready, and the join is asked again until they have", async () => {
    offerDeviceLink(code());
    fakeEngine.on("deviceEnrollReady", () => "loading");
    let tries = 0;
    fakeEngine.on("deviceEnrollJoin", () => {
      if (++tries < 2) throw new Error("enroll-loading: The wallets of this profile have not loaded yet.");
      return { role: "joiner", step: "connecting" };
    });
    const { user } = renderApp(<JoinHost />);
    const form = await oneScreen();
    await waitFor(() => expect(form).toHaveAttribute("data-place", "loading"));
    await user.click(screen.getByTestId("device-join-next"));
    expect(await screen.findByText("Getting ready…")).toBeInTheDocument();
    await waitFor(() => expect(tries).toBe(2), { timeout: 4_000 });
    expect(await screen.findByTestId("device-join-connecting")).toHaveAttribute("data-step", "connecting");
  });

  it("an expired code is said over the app, and nothing opens", async () => {
    offerDeviceLink(createDeviceInvite(new Uint8Array(32).fill(7), 1_000).code);
    renderApp(<JoinHost />);
    expect(await screen.findByTestId("device-link-invalid")).toHaveTextContent("This code ran out of time. Make a new one.");
    expect(screen.queryByTestId("device-join")).toBeNull();
  });

  it("a code from a device whose clock runs 11 minutes behind this one: the one screen, and the code goes to the engine", async () => {
    // Past its expiry by this device's clock, still in its ten minutes by the inviter's, whose word is the one that counts.
    const device = createDeviceInvite(new Uint8Array(32).fill(7), Math.floor(Date.now() / 1000) - 11 * 60).code;
    offerDeviceLink(device);
    fakeEngine.on("deviceEnrollReady", () => "ready");
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    const { user } = renderApp(<JoinHost />);
    await oneScreen();
    expect(screen.queryByTestId("device-link-invalid")).toBeNull();
    await user.click(screen.getByTestId("device-join-next"));
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    expect(fakeEngine.callsTo("deviceEnrollJoin")[0]).toMatchObject({ code: device });
  });

  it("the link names the profile before the code, which every reader takes after the last #; the QR keeps the code in capitals", () => {
    const device = code();
    const origin = appLinkOrigin();
    expect(deviceLink(device, origin)).toBe(`${origin}/#${device}`);
    expect(deviceLink(device, origin, "Ana Lu")).toBe(`${origin}/#Ana%20Lu#${device}`);
    expect(deviceLinkQr(device, origin, "Ana Lu")).toEqual([`${origin}/`.toUpperCase(), "#Ana%20Lu#", device.toUpperCase()]);
    expect(deviceLinkQr(device, origin)).toEqual([`${origin}/`.toUpperCase(), "#", device.toUpperCase()]);
    // A `#` in the name never splits the link; a long name is cut; any script goes.
    expect(readDeviceLink(deviceLink(device, origin, "A#B"))).toEqual({ code: device, profile: "AB" });
    expect(readDeviceLink(deviceLink(device, origin, "x".repeat(80))).profile).toHaveLength(32);
    expect(readDeviceLink(deviceLink(device, origin, "ミゲル 👻"))).toEqual({ code: device, profile: "ミゲル 👻" });
    // A crafted link: control and invisible reordering marks are dropped from the name it shows.
    expect(readDeviceLink(`${origin}/#A%0AB%E2%80%AEC%E2%80%8B#${device}`)).toEqual({ code: device, profile: "ABC" });
    expect(readDeviceLink(`${origin}/#%E2%80%AE#${device}`)).toEqual({ code: device });
    // Every invisible or direction-changing mark, as a contact's name loses them: ALM, line and paragraph separators, BOM, word joiner.
    expect(readDeviceLink(`${origin}/#${encodeURIComponent("A\u061CB\u2028C\u2029D\uFEFFE\u2060F\u2064")}#${device}`)).toEqual({ code: device, profile: "ABCDEF" });
    expect(readDeviceLink(device)).toEqual({ code: device });
    expect(readDeviceLink(`${origin}/#${device}`)).toEqual({ code: device });
    // From the desktop app, which has no address another device opens: the public web app.
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    try { expect(appLinkOrigin()).toBe("https://app.ghostly.tools"); } finally { Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); }
  });

  it("says phone, tablet or computer from what the device is", () => {
    expect(deviceNoun({ userAgent: PIXEL })).toBe("phone");
    expect(deviceNoun({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" })).toBe("phone");
    expect(deviceNoun({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toBe("tablet");
    expect(deviceNoun({ userAgent: "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" })).toBe("tablet");
    expect(deviceNoun({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe("computer");
  });
});

describe("a profile made for a code", () => {
  it("goes straight on to the digits with the name given, without a screen to press", async () => {
    createProfile("Joining");
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel", profile: "Miguel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    renderApp(<JoinHost />);
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    expect(fakeEngine.callsTo("deviceEnrollJoin")[0]).toMatchObject({ name: "Pixel" });
    expect(screen.queryByTestId("device-join-confirm")).toBeNull();
    expect(screen.getByTestId("device-join")).toHaveTextContent("Add this computer to “Miguel”");
    expect(sessionStorage.getItem(JOIN_REQUEST)).toBeNull();
  });

  it("a screen reader hears the digits once, one by one, from a line there before they come", async () => {
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    renderApp(<JoinHost />);
    await screen.findByTestId("device-join-connecting");
    // A live region is read out when its text changes, not when it comes with the step: the line is there, empty, first.
    const spoken = screen.getByTestId("device-join-spoken");
    expect(spoken).toHaveAttribute("role", "status");
    expect(spoken).toHaveTextContent(/^$/);
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "confirm", digits: "482913" }));
    await waitFor(() => expect(spoken).toHaveTextContent("Check that your other device shows the same digits. 4 8 2 9 1 3"), { timeout: 3_000 });
    expect(screen.getByTestId("device-join-spoken")).toBe(spoken);
    // Said once: no other live region holds them.
    const regions = screen.getAllByRole("status").filter((region) => /4\s*8\s*2/.test(region.textContent ?? ""));
    expect(regions).toEqual([spoken]);
  });

  it("not finished: a screen reader hears it from the same line, and the focus goes to Continue, the one thing to press", async () => {
    catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    let view: EnrollView = { role: "joiner", step: "finishing", device: "MacBook" };
    fakeEngine.on("deviceEnrollView", () => view);
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => true, persist: async () => true } });
    try {
      renderApp(<JoinHost />);
      await screen.findByText("Finishing…", {}, { timeout: 3_000 });
      const spoken = screen.getByTestId("device-join-spoken");
      expect(spoken).toHaveTextContent(/^$/);
      view = { role: "joiner", step: "unfinished", device: "MacBook" };
      await waitFor(() => expect(spoken).toHaveTextContent("Not finished: your other device has not listed this one yet."), { timeout: 3_000 });
      expect(screen.getByTestId("device-join-spoken")).toBe(spoken);
      await waitFor(() => expect(screen.getByTestId("device-join-continue")).toHaveFocus());
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("done, with the browser free to clear this device's data: a screen reader hears it from the same line, and the focus goes to Continue", async () => {
    const reload = catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    let view: EnrollView = { role: "joiner", step: "finishing", device: "MacBook" };
    fakeEngine.on("deviceEnrollView", () => view);
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => false, persist: async () => false } });
    try {
      renderApp(<JoinHost />);
      await screen.findByText("Finishing…", {}, { timeout: 3_000 });
      const spoken = screen.getByTestId("device-join-spoken");
      view = { role: "joiner", step: "done", device: "MacBook" };
      await waitFor(() => expect(spoken).toHaveTextContent("This device is on standby for your profile."), { timeout: 3_000 });
      expect(screen.getByTestId("device-join-persist")).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId("device-join-continue")).toHaveFocus());
      expect(reload).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("once added, opens the standby screen by itself, the lock handed over across that reload", async () => {
    const hash = await hashPassword("a long lock password");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: hash, timeoutMinutes: 5 } }));
    const reload = catchReload();
    // A fresh install's first start asks for a name; once added to a profile from another device, it never does.
    askNameIn(activeProfileId());
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "done", device: "MacBook" }));
    // A headless test browser keeps its storage: nothing to warn about, so nothing to press.
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => true, persist: async () => true } });
    try {
      // The lock passed in the profile this one was made from, as the app opens under it.
      handOverUnlock(activeProfileId(), hash);
      renderApp(<LockScreenProvider><JoinHost /></LockScreenProvider>);
      sessionStorage.removeItem(HANDOVER);
      expect(await screen.findByTestId("device-join-done", {}, { timeout: 3_000 })).toHaveAttribute("data-step", "done");
      expect(screen.queryByTestId("device-join-continue")).toBeNull();
      // Said from the line that was there before: "Opening…" comes with the step, and may not be read.
      expect(screen.getByTestId("device-join-spoken")).toHaveTextContent("This device is on standby for your profile.");
      await waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: 4_000 });
      expect(JSON.parse(sessionStorage.getItem(HANDOVER)!)).toMatchObject({ profile: activeProfileId(), hash });
      expect(nameStepPending()).toBe(false);
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("while it finishes, Escape and the × do nothing: this device is a standby already, and only the dialog opens that screen", async () => {
    const reload = catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    let view: EnrollView = { role: "joiner", step: "finishing", device: "MacBook" };
    fakeEngine.on("deviceEnrollView", () => view);
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => true, persist: async () => true } });
    try {
      const { user } = renderApp(<JoinHost />);
      await screen.findByText("Finishing…", {}, { timeout: 3_000 });
      screen.getByTestId("device-join").dispatchEvent(new Event("cancel", { cancelable: true }));
      await user.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByTestId("device-join")).toBeInTheDocument();
      // The grant is stored: there is nothing to cancel.
      expect(fakeEngine.callsTo("deviceEnrollCancel")).toEqual([]);
      view = { role: "joiner", step: "unfinished", device: "MacBook" };
      // Its end is said, and closing it then opens the standby screen.
      expect(await screen.findByTestId("device-join-done", {}, { timeout: 3_000 })).toHaveAttribute("data-step", "unfinished");
      expect(reload).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(reload).toHaveBeenCalled());
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("a second code while it finishes (the camera opens the link again) does not take its place: the end is said, and the standby screen opens", async () => {
    const reload = catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollCancel", () => undefined);
    fakeEngine.on("deviceEnrollReady", () => "set");
    let view: EnrollView = { role: "joiner", step: "finishing", device: "MacBook" };
    fakeEngine.on("deviceEnrollView", () => view);
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => true, persist: async () => true } });
    try {
      renderApp(<JoinHost />);
      await screen.findByText("Finishing…", {}, { timeout: 3_000 });
      act(() => offerDeviceLink(code()));
      expect(screen.getByText("Finishing…")).toBeInTheDocument();
      expect(screen.queryByTestId("device-join-confirm")).toBeNull();
      expect(fakeEngine.callsTo("deviceEnrollCancel")).toEqual([]);
      view = { role: "joiner", step: "done", device: "MacBook" };
      expect(await screen.findByTestId("device-join-done", {}, { timeout: 3_000 })).toHaveAttribute("data-step", "done");
      // Its end too: a code read now waits, and the reload into the gate still comes.
      act(() => offerDeviceLink(code()));
      expect(screen.getByTestId("device-join-done")).toBeInTheDocument();
      await waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: 4_000 });
      expect(screen.queryByTestId("device-join-confirm")).toBeNull();
      expect(fakeEngine.callsTo("deviceEnrollCancel")).toEqual([]);
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("a second code at Not finished waits too, and Continue still opens the standby screen", async () => {
    const reload = catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "unfinished", device: "MacBook" }));
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => true, persist: async () => true } });
    try {
      const { user } = renderApp(<JoinHost />);
      expect(await screen.findByTestId("device-join-done", {}, { timeout: 3_000 })).toHaveAttribute("data-step", "unfinished");
      act(() => offerDeviceLink(code()));
      expect(screen.getByTestId("device-join-done")).toBeInTheDocument();
      expect(screen.queryByTestId("device-join-confirm")).toBeNull();
      await user.click(screen.getByTestId("device-join-continue"));
      await waitFor(() => expect(reload).toHaveBeenCalled());
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("the code that waited opens once the join lets go without the page going away", async () => {
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollReady", () => "set");
    let view: EnrollView = { role: "joiner", step: "finishing", device: "MacBook" };
    fakeEngine.on("deviceEnrollView", () => view);
    renderApp(<JoinHost />);
    await screen.findByText("Finishing…", {}, { timeout: 3_000 });
    act(() => offerDeviceLink(deviceLink(code(), appLinkOrigin(), "Miguel")));
    expect(screen.queryByTestId("device-join-confirm")).toBeNull();
    view = { role: "joiner", step: "failed", reason: "failed" };
    expect(await oneScreen()).toHaveAttribute("data-profile", "Miguel");
  });

  it("a second code before it finishes takes its place, as it always did: the join on screen is cancelled", async () => {
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    fakeEngine.on("deviceEnrollCancel", () => undefined);
    fakeEngine.on("deviceEnrollReady", () => "set");
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "confirm", digits: "482913" }));
    renderApp(<JoinHost />);
    await screen.findByTestId("device-join-digits", {}, { timeout: 3_000 });
    act(() => offerDeviceLink(code()));
    expect(await oneScreen()).toBeInTheDocument();
    expect(screen.queryByTestId("device-join-digits")).toBeNull();
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollCancel")).toHaveLength(1));
  });

  it("closed while its join is asked: the enrollment the engine then starts is cancelled, not left running unseen", async () => {
    let answer!: (view: EnrollView) => void;
    fakeEngine.on("deviceEnrollJoin", () => new Promise<EnrollView>((resolve) => { answer = resolve; }));
    fakeEngine.on("deviceEnrollCancel", () => undefined);
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? <JoinProfileDialog request={{ code: code(), start: "go", name: "Pixel" }} onClose={() => setOpen(false)} onRestore={() => {}} /> : null;
    }
    const { user } = renderApp(<Host />);
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("device-join")).toBeNull());
    answer({ role: "joiner", step: "connecting" });
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollCancel")).toHaveLength(1));
  });

  it("closed while its join is asked, and opened again on a new join: the first one's late answer does not cancel the new one", async () => {
    const answers: ((view: EnrollView) => void)[] = [];
    fakeEngine.on("deviceEnrollJoin", () => new Promise<EnrollView>((resolve) => { answers.push(resolve); }));
    fakeEngine.on("deviceEnrollCancel", () => undefined);
    fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "connecting" }));
    function Host() {
      const [opened, setOpened] = useState(1);
      const [open, setOpen] = useState(true);
      return <>
        <button type="button" onClick={() => { setOpened(opened + 1); setOpen(true); }}>Open again</button>
        {open && <JoinProfileDialog key={opened} request={{ code: code(), start: "go", name: "Pixel" }} onClose={() => setOpen(false)} onRestore={() => {}} />}
      </>;
    }
    const { user } = renderApp(<Host />);
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("device-join")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Open again" }));
    await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(2));
    answers[1]!({ role: "joiner", step: "connecting" });
    await screen.findByTestId("device-join-connecting");
    // The new join ended the first one in the engine already: a cancel now would end the one on screen.
    answers[0]!({ role: "joiner", step: "connecting" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fakeEngine.callsTo("deviceEnrollCancel")).toEqual([]);
    expect(screen.getByTestId("device-join")).toBeInTheDocument();
  });

  it("goes on while the browser asks the person whether to keep its data, and opens once they say yes", async () => {
    const reload = catchReload();
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go", name: "Pixel" }));
    fakeEngine.on("deviceEnrollJoin", () => ({ role: "joiner", step: "connecting" }));
    // Firefox's storage.persist() answers once the person does, in a prompt of its own.
    let answer: (kept: boolean) => void = () => {};
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persisted: async () => false, persist: () => new Promise<boolean>((resolve) => { answer = resolve; }) } });
    try {
      renderApp(<JoinHost />);
      await waitFor(() => expect(fakeEngine.callsTo("deviceEnrollJoin")).toHaveLength(1));
      // Added while the prompt is still up: no reload under it, and no warning before the answer.
      fakeEngine.on("deviceEnrollView", () => ({ role: "joiner", step: "done", device: "MacBook" }));
      expect(await screen.findByTestId("device-join-continue", {}, { timeout: 3_000 })).toBeVisible();
      expect(screen.queryByTestId("device-join-persist")).toBeNull();
      await waitFor(() => expect(screen.getByTestId("device-join-continue")).toHaveFocus());
      // Past the pause the dialog takes before it opens the standby screen by itself.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(reload).not.toHaveBeenCalled();
      act(() => answer(true));
      // Continue goes away under the focus: the focus stays in the dialog, on the step's body, not on the page.
      await waitFor(() => expect(screen.queryByTestId("device-join-continue")).toBeNull());
      await waitFor(() => expect(screen.getByTestId("device-join-done").parentElement).toHaveFocus());
      await waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: 4_000 });
    } finally { Reflect.deleteProperty(navigator, "storage"); }
  });

  it("reads requests of the older forms", () => {
    sessionStorage.setItem(JOIN_REQUEST, "abc");
    expect(takeJoinRequest("other")).toBeNull();
    expect(takeJoinRequest("abc")).toEqual({});
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: "abc", start: "name" }));
    expect(takeJoinRequest("abc")).toEqual({ start: "scan" });
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: "abc", start: "name", code: "ghostly1z" }));
    expect(takeJoinRequest("abc")).toEqual({ code: "ghostly1z" });
  });

  it("is not opened on a device on standby", () => {
    sessionStorage.setItem(JOIN_REQUEST, JSON.stringify({ id: activeProfileId(), code: code(), start: "go" }));
    renderApp(<JoinHost standby />);
    act(() => {});
    expect(screen.queryByTestId("device-join")).toBeNull();
  });
});

describe("the lock handed across one reload the app makes", () => {
  it("counts once, for that profile and that password, for a few seconds", () => {
    handOverUnlock("p1", "hash");
    expect(takeUnlockHandover("p1", "hash", Date.now() + 5_000)).toBe(true);
    // Used up (a second read in the same render gets the same answer; a later page does not).
    expect(takeUnlockHandover("p1", "hash", Date.now() + 60_000)).toBe(false);
    handOverUnlock("p1", "hash");
    expect(takeUnlockHandover("p2", "hash", Date.now() + 70_000)).toBe(false);
    handOverUnlock("p1", "hash");
    expect(takeUnlockHandover("p1", "other", Date.now() + 80_000)).toBe(false);
    handOverUnlock("p1", "hash");
    expect(takeUnlockHandover("p1", "hash", Date.now() + 16_000)).toBe(false);
    handOverUnlock("p1", null);
    expect(sessionStorage.getItem(HANDOVER)).toBeNull();
  });

  it("the lock screen starts unlocked with it, and locked without it", async () => {
    const hash = await hashPassword("a long lock password");
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: hash, timeoutMinutes: 5 } }));
    const Probe = () => { const { isLocked } = useLockScreen(); return <p data-testid="locked">{String(isLocked)}</p>; };
    const first = renderApp(<LockScreenProvider><Probe /></LockScreenProvider>);
    expect(screen.getByTestId("locked")).toHaveTextContent("true");
    first.unmount();
    vi.useFakeTimers({ now: Date.now() + 10_000, toFake: ["Date"] });
    handOverUnlock(activeProfileId(), hash);
    renderApp(<LockScreenProvider><Probe /></LockScreenProvider>);
    expect(screen.getByTestId("locked")).toHaveTextContent("false");
  });
});

describe("the time left on the code", () => {
  it("reads as minutes and seconds, never below zero", () => {
    expect(timeLeft(600, 0)).toBe("10:00");
    expect(timeLeft(600.4, 0)).toBe("10:00");
    expect(timeLeft(600, 18_500)).toBe("9:42");
    expect(timeLeft(600, 700_000)).toBe("0:00");
  });
});
