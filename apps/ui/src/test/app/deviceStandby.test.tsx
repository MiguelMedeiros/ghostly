import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLink, encodeInviteCode } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import type { BrowserHost } from "@ghostly/browser/host";
import type { DeviceGate, DeviceGateView } from "@ghostly/browser/devices/gate";
import { Root } from "../../Root";
import { DeviceStandby } from "../../components/DeviceStandby";
import { desktopDeviceMirror } from "../../desktop/deviceMirror";
import { createProfile, lastRouteOf, switchProfile } from "../../lib/profiles";
import { LOCALES as locales } from "../i18n/locales";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: devices.gate, devices.standby-screen

// What the page itself read before it drew anything (the entry points await `openDeviceGate`): set by a test.
const page = vi.hoisted(() => ({ gate: undefined as DeviceGate | undefined }));
vi.mock("@ghostly/browser/devices/gate", async (original) => ({ ...(await original<typeof import("@ghostly/browser/devices/gate")>()), knownDeviceGate: () => page.gate }));
const standbyPage = (view: DeviceGateView): DeviceGate => ({ profile: "ghostly", state: view.state, full: false, view });

/*
 * The standby screen (WISP 06 § The gate, § User experience): on a device that is not the active one for the profile,
 * the app shows which state the device is in and nothing of the profile. No chat list, no composer, and no link
 * intake: an invite opened there must not be written into a copy that has to stay as it is.
 */

const gate = (view: DeviceGateView) => act(() => fakeEngine.emit({ kind: "device-gate", gate: view }));
afterEach(() => { page.gate = undefined; window.location.hash = ""; });

describe("the app on a device that is not the active one", () => {
  it("shows the standby screen in place of the whole app, and comes back when the engine runs", async () => {
    render(<Root />);
    expect(await screen.findByTestId("sidebar")).toBeInTheDocument();
    expect(screen.queryByTestId("device-standby")).toBeNull();

    gate({ state: "standby", activeDevice: "MacBook" });
    const standby = screen.getByTestId("device-standby");
    expect(standby).toHaveAttribute("data-state", "standby");
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Active on MacBook");
    expect(standby).toHaveTextContent("This device is on standby for this profile.");
    expect(screen.queryByTestId("sidebar")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    // An engine that runs again (the extension's, started as the active device) takes the screen away.
    act(() => fakeEngine.setState({}));
    expect(await screen.findByTestId("sidebar")).toBeInTheDocument();
    expect(screen.queryByTestId("device-standby")).toBeNull();
  });

  it("shows it from the first paint when the page read the state itself, before the peer says anything", () => {
    page.gate = standbyPage({ state: "superseded" });
    render(<Root />);
    expect(screen.getByTestId("device-standby")).toHaveAttribute("data-state", "superseded");
    expect(screen.queryByTestId("sidebar")).toBeNull();
  });

  it("takes in no invite link and saves no settings: nothing is written to the profile's storage", async () => {
    page.gate = standbyPage({ state: "standby" });
    window.location.hash = `#/chat/${encodeInviteCode(createLink().invite)}`;
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ language: "pt" }));
    const before = JSON.stringify(Object.entries(localStorage));
    render(<Root />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Ativo em outro dispositivo");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(JSON.stringify(Object.entries(localStorage))).toBe(before);
    // No engine call was made for it either: only the standby screen's own reads of the device set, which device-link-only
    // mode answers without the profile.
    expect(fakeEngine.calls.filter((call) => !String(call.method).startsWith("device"))).toEqual([]);
  });

  it("drops an invite's keys and a group's link from the address and the history, opened before or after", async () => {
    page.gate = standbyPage({ state: "standby" });
    window.location.hash = `#/chat/${encodeInviteCode(createLink().invite)}`;
    const depth = window.history.length;
    render(<Root />);
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    expect(window.history.length).toBe(depth);
    // One opened while the standby screen is up: its own entry is replaced too, so Back never comes to it.
    act(() => { window.location.hash = "#/join/group2/abc"; });
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    act(() => { window.location.hash = "#web%2Bghostly%3Aghostly1abc"; });
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    // With a doubled `#` before it (a `#` typed after the app's own `#/`) too.
    // Pasted after a page (`#/settings#/join/…`): the app opens it as the link it carries, so it leaves here too.
    for (const doubled of ["##/join/group2/abc", "#/#/join/group2/abc", `#/#/chat/${encodeInviteCode(createLink().invite)}`, "#/settings#/join/group2/abc", "#/chat/x#/join/group1/abc", "#/settings#web+ghostly:ghostly1abc", "#/settings##/join/group2/abc"]) {
      act(() => { window.location.hash = doubled; });
      await waitFor(() => expect(window.location.hash).toBe("#/"));
    }
    // An ordinary page's address is left as it is.
    act(() => { window.location.hash = "#/settings"; });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(window.location.hash).toBe("#/settings");
  });

  it("the same link on a device that runs the profile is taken in (what the standby must not do)", async () => {
    window.location.hash = `#/chat/${encodeInviteCode(createLink().invite)}`;
    const before = Object.keys(localStorage).length;
    render(<Root />);
    await waitFor(() => expect(window.location.hash).not.toContain("/chat/pair"));
    await waitFor(() => expect(Object.keys(localStorage).length).toBeGreaterThan(before + 1));
  });

  it("is behind the lock screen", async () => {
    localStorage.setItem("ghostly_app_settings", JSON.stringify({ lockScreen: { enabled: true, passwordHash: "x", salt: "y" } }));
    gate({ state: "standby", activeDevice: "MacBook" });
    render(<Root />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId("device-standby")).toBeNull();
    expect(document.body).not.toHaveTextContent("Active on MacBook");
  });
});

describe("the standby screen", () => {
  const cases: [DeviceGateView, string, string][] = [
    [{ state: "standby", activeDevice: "Phone" }, "Active on Phone", "This device is on standby for this profile."],
    [{ state: "standby" }, "Active on another device", "This device is on standby for this profile."],
    [{ state: "releasing" }, "Moving to another device", "Nothing changes until the last step."],
    [{ state: "taking" }, "Finishing", "Waiting for the network."],
    [{ state: "superseded" }, "This device was replaced", "Another device took over without this one. This device has stopped."],
    [{ state: "moving" }, "Almost there", "Open Ghostly on the device you use now to finish."],
    [{ state: "removed" }, "This device was removed", "Add it again from the device you use now."],
    [{ state: "unreadable", detail: "UnknownError: Internal error" }, "Can't read this device's state", "Nothing was started."],
  ];

  it.each(cases)("says each state in one line and a hint: %o", (view, title, hint) => {
    renderApp(<DeviceStandby gate={view} />);
    expect(screen.getByTestId("device-standby")).toHaveAttribute("data-state", view.state);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent(title);
    expect(screen.getByTestId("device-standby")).toHaveTextContent(hint);
    // Nothing offers to delete anything, and no takeover yet (part 6). A standby and a replaced device offer Use here (the handoff, part 5).
    expect(screen.queryByRole("button", { name: /delete|reset|clear|take over/i })).toBeNull();
    expect(!!screen.queryByRole("button", { name: "Use here" })).toBe(view.state === "standby" || view.state === "superseded");
    expect(!!screen.queryByTestId("device-standby-retry")).toBe(view.state === "unreadable");
  });

  it("keeps why behind the ⓘ, and the system's words for a state that could not be read", async () => {
    const user = userEvent.setup();
    const view = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    expect(screen.queryByTestId("device-standby-text")).toBeNull();
    await user.click(screen.getByRole("button", { name: "More info" }));
    expect(screen.getByTestId("device-standby-text")).toHaveTextContent("Only one device sends, receives and pays at a time, so your messages and money are never in two places.");
    view.unmount();

    renderApp(<DeviceStandby gate={{ state: "unreadable", detail: "VersionError: The requested version (1) is less than the existing version (2)." }} />);
    await user.click(screen.getByRole("button", { name: "More info" }));
    const text = screen.getByTestId("device-standby-text");
    expect(text).toHaveTextContent("nothing was sent or changed");
    expect(text).toHaveTextContent("VersionError: The requested version (1) is less than the existing version (2).");
  });

  it("Try again starts the peer anew where it outlives the page (the extension), then reloads", async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const reload = vi.fn(() => { order.push("reload"); });
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, reload } as Location);
    (fakeEngine as BrowserHost).restartEngine = vi.fn(async () => { order.push("restart"); });
    try {
      renderApp(<DeviceStandby gate={{ state: "unreadable" }} />);
      await user.click(screen.getByTestId("device-standby-retry"));
      await waitFor(() => expect(order).toEqual(["restart", "reload"]));
    } finally { delete (fakeEngine as BrowserHost).restartEngine; }
    // Where the peer lives in the page (web, Desktop) the reload alone starts it again.
    order.length = 0;
    renderApp(<DeviceStandby gate={{ state: "unreadable" }} />);
    await user.click(screen.getAllByTestId("device-standby-retry").slice(-1)[0]);
    await waitFor(() => expect(order).toEqual(["reload"]));
  });

  it("keeps what it said until the reload a move asks for: the device taking the profile never says it is on standby", async () => {
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, reload } as Location);
    const view = renderApp(<DeviceStandby gate={{ state: "taking" }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Finishing");
    // The move is done (or its copy is installed): the engine asks for the reload with a bare standby view.
    view.rerender(<DeviceStandby gate={{ state: "standby", reload: true }} />);
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.getByTestId("device-standby")).toHaveAttribute("data-state", "taking");
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Finishing");
    expect(screen.getByTestId("device-standby")).not.toHaveTextContent("This device is on standby for this profile.");
    expect(screen.queryByRole("button", { name: "Use here" })).toBeNull();
    view.unmount();
    // A page whose first word is a reload (the active device giving the profile away) says that one.
    renderApp(<DeviceStandby gate={{ state: "releasing", reload: true }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Moving to another device");
  });

  it("leaves the person's other profiles one click away", () => {
    createProfile("Work");
    renderApp(<DeviceStandby gate={{ state: "standby" }} />);
    expect(screen.getByTestId("device-standby-switch")).toHaveTextContent("Work");
  });

  it("a switch to another profile leaves the standby profile's storage as it was", () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const work = createProfile("Work");
      const other = createProfile("Home");
      window.location.hash = "#/wallet";
      page.gate = standbyPage({ state: "standby" });
      const before = JSON.stringify(Object.entries(localStorage));
      switchProfile(work.id);
      expect(JSON.stringify(Object.entries(localStorage))).toBe(before);
      expect(lastRouteOf("")).toBe("/");
      // The same switch from a profile that runs here remembers where it was.
      page.gate = undefined;
      switchProfile(other.id);
      expect(lastRouteOf("")).toBe("/wallet");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("is in the app's language", () => {
    renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />, { language: "pt" });
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Ativo em MacBook");
  });

  it("has every string in all eight languages, with the device's name where English has it", () => {
    const english = locales.en.devices.standby;
    for (const [language, dict] of Object.entries(locales)) {
      const standby = (dict as typeof locales.en).devices.standby;
      expect(Object.keys(standby.title).sort(), language).toEqual(Object.keys(english.title).sort());
      expect(Object.keys(standby.hint).sort(), language).toEqual(Object.keys(english.hint).sort());
      expect(standby.title.standby, language).toContain("{{device}}");
      for (const text of [...Object.values(standby.title), ...Object.values(standby.hint), standby.info, standby.unreadableInfo]) {
        expect(text.trim().length, language).toBeGreaterThan(0);
        expect(text, language).not.toContain("—");
      }
    }
  });
});

describe("a device whose enrollment did not finish", () => {
  const unfinished: DeviceGateView = { state: "standby", activeDevice: "MacBook", unfinished: true };

  it("Try again says the other device has not listed it yet, where it said nothing", async () => {
    const user = userEvent.setup();
    fakeEngine.on("deviceEnrollFinish", () => ({ finished: false }));
    renderApp(<DeviceStandby gate={unfinished} />);
    expect(screen.queryByTestId("device-standby-unfinished-notice")).toBeNull();
    await user.click(screen.getByTestId("device-standby-finish"));
    expect(await screen.findByTestId("device-standby-unfinished-notice")).toHaveTextContent("Not finished: your other device has not listed this one yet.");
    // Both buttons are back: the person tries again, or removes it.
    expect(screen.getByTestId("device-standby-finish")).toBeEnabled();
    expect(screen.getByTestId("device-standby-remove")).toBeEnabled();
  });

  it("says it in the app's language", async () => {
    const user = userEvent.setup();
    fakeEngine.on("deviceEnrollFinish", () => ({ finished: false }));
    renderApp(<DeviceStandby gate={unfinished} />, { language: "pt" });
    await user.click(screen.getByTestId("device-standby-finish"));
    expect(await screen.findByTestId("device-standby-unfinished-notice")).toHaveTextContent("Não concluído: seu outro dispositivo ainda não listou este.");
  });

  it("a Try again or a Remove the engine refuses says why, and a new press takes the old answer away", async () => {
    const user = userEvent.setup();
    let answer: () => { finished: boolean } = () => { throw new Error("The device record could not be read"); };
    fakeEngine.on("deviceEnrollFinish", () => answer());
    fakeEngine.on("deviceEnrollRemove", () => { throw new Error("Only an enrollment that did not finish is removed here"); });
    renderApp(<DeviceStandby gate={unfinished} />);
    await user.click(screen.getByTestId("device-standby-finish"));
    expect(await screen.findByTestId("device-standby-unfinished-notice")).toHaveTextContent("The device record could not be read");
    await user.click(screen.getByTestId("device-standby-remove"));
    await waitFor(() => expect(screen.getByTestId("device-standby-unfinished-notice")).toHaveTextContent("Only a device that did not finish joining is removed here"));
    expect(screen.getByTestId("device-standby-unfinished-notice")).not.toHaveTextContent("The device record could not be read");
    answer = () => ({ finished: false });
    await user.click(screen.getByTestId("device-standby-finish"));
    await waitFor(() => expect(screen.getByTestId("device-standby-unfinished-notice")).toHaveTextContent("your other device has not listed this one yet"));
  });

  it("an enrollment that finished starts the app again, with nothing to say", async () => {
    const user = userEvent.setup();
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, reload } as Location);
    fakeEngine.on("deviceEnrollFinish", () => ({ finished: true }));
    renderApp(<DeviceStandby gate={unfinished} />);
    await user.click(screen.getByTestId("device-standby-finish"));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("device-standby-unfinished-notice")).toBeNull();
  });
});

describe("the keyboard focus on the new device list and on Not finished", () => {
  // A press waits on the engine: a disabled button there drops the focus to the page in a browser, so they stay focusable.
  const held = <T,>() => { let release!: (value: T) => void; const promise = new Promise<T>((resolve) => { release = resolve; }); return { promise, release }; };

  it("This is right keeps the focus on itself while it runs, takes no second press, and gives it to Use here when the list goes", async () => {
    const seen = held<undefined>();
    fakeEngine.on("deviceSetNoticeSeen", () => seen.promise);
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("deviceTakeoverInfo", () => ({ offered: false }));
    const noticed: DeviceGateView = { state: "standby", activeDevice: "MacBook", notice: ["MacBook", "iPhone"] };
    const { user, rerender } = renderApp(<DeviceStandby gate={noticed} />);
    const ok = screen.getByTestId("device-set-notice-ok");
    ok.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(ok).toHaveAttribute("aria-busy", "true"));
    expect(ok).not.toBeDisabled();
    expect(ok).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("device-set-notice-wrong")).toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(ok);
    await user.keyboard("{Enter}");
    expect(fakeEngine.callsTo("deviceSetNoticeSeen")).toEqual([{ wrong: false }]);
    await act(async () => { seen.release(undefined); });
    rerender(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    expect(screen.queryByTestId("device-set-notice")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("handoff-use-here"));
  });

  it("with no Use here to go to, the list that goes leaves the focus on the screen's title", async () => {
    fakeEngine.on("deviceSetNoticeSeen", () => undefined);
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("deviceTakeoverInfo", () => ({ offered: false }));
    const { user, rerender } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook", notice: ["MacBook"] }} />);
    screen.getByTestId("device-set-notice-ok").focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(fakeEngine.callsTo("deviceSetNoticeSeen")).toHaveLength(1));
    // The screen moved on to a state with no Use here (a move under way on the other side).
    rerender(<DeviceStandby gate={{ state: "taking", activeDevice: "MacBook" }} />);
    expect(document.activeElement).toBe(screen.getByTestId("device-standby-title"));
  });

  it("This is wrong leaves the focus on Add this device when the list goes", async () => {
    fakeEngine.on("deviceSetNoticeSeen", () => undefined);
    fakeEngine.on("deviceTakeoverInfo", () => ({ offered: false }));
    const { user, rerender } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook", notice: ["MacBook"] }} />);
    screen.getByTestId("device-set-notice-wrong").focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(fakeEngine.callsTo("deviceSetNoticeSeen")).toEqual([{ wrong: true }]));
    rerender(<DeviceStandby gate={{ state: "removed", activeDevice: "MacBook", reenroll: true }} />);
    expect(document.activeElement).toBe(screen.getByTestId("device-standby-reenroll"));
  });

  it("Try again keeps the focus on itself while it runs, takes no second press, and still has it when the other device has not listed this one", async () => {
    const finish = held<{ finished: boolean }>();
    fakeEngine.on("deviceEnrollFinish", () => finish.promise);
    const { user } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook", unfinished: true }} />);
    const retry = screen.getByTestId("device-standby-finish");
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
    expect(retry).not.toBeDisabled();
    expect(screen.getByTestId("device-standby-remove")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("device-standby-remove")).not.toBeDisabled();
    await user.keyboard("{Enter}");
    act(() => screen.getByTestId("device-standby-remove").click());
    expect(fakeEngine.callsTo("deviceEnrollFinish")).toHaveLength(1);
    expect(fakeEngine.callsTo("deviceEnrollRemove")).toEqual([]);
    await act(async () => { finish.release({ finished: false }); });
    expect(await screen.findByTestId("device-standby-unfinished-notice")).toHaveTextContent("has not listed this one yet");
    expect(retry).not.toHaveAttribute("aria-busy");
    expect(document.activeElement).toBe(retry);
  });
});

describe("Desktop's device state file", () => {
  it("is read and written through the two Rust commands, by profile", async () => {
    const invoke = vi.fn(async (command: string, _args?: Record<string, unknown>) => (command === "device_state_read" ? "{\"state\":\"standby\"}" : undefined));
    const mirror = desktopDeviceMirror(invoke as never);
    expect(await mirror.read("ghostly_work")).toBe("{\"state\":\"standby\"}");
    await mirror.write("ghostly_work", "{}");
    await mirror.write("ghostly_work", null);
    expect(invoke.mock.calls).toEqual([
      ["device_state_read", { profile: "ghostly_work" }],
      ["device_state_write", { profile: "ghostly_work", record: "{}" }],
      ["device_state_write", { profile: "ghostly_work", record: null }],
    ]);
    expect(engine.deviceGate).toBeNull();
  });
});
