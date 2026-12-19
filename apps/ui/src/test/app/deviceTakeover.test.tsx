import { beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64Url } from "@ghostly/core";
import { act, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import type { GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { ProfileBackups } from "../../components/ProfileBackups";
import { DeviceStandby } from "../../components/DeviceStandby";
import { ForkRows } from "../../components/devices/Forks";
import { Section } from "../../components/layout";
import { GroupChat } from "../../pages/GroupChat";
import { bundleDidSeed, openProfileBackup, restoreOpenedBackup, sameIdentityProfiles } from "../../lib/profileBackup";
import { markUncheckedRestore, restoreForTakeover } from "../../lib/restoreGuard";
import { switchProfile } from "../../lib/profiles";
import { fakeEngine, groupView } from "../fakeEngine";
import { plainSpaces } from "../timeSpaces";
import { renderApp } from "../render";
// covers: devices.takeover, devices.restore-guard

/** happy-dom has no <dialog> modal; the dialog only needs to open. */
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };

const KEY = "A".repeat(43);
const bundleDevices: { d: string; set: ({ key: string; name: string } | null)[]; turn: number; takeovers: number; active?: number } = { d: toBase64Url(new Uint8Array(32).fill(5)), set: [{ key: KEY, name: "MacBook" }, null], turn: 500, takeovers: 0, active: 0 };

vi.mock("../../lib/profileBackup", async (original) => ({
  ...(await original<typeof import("../../lib/profileBackup")>()),
  openProfileBackup: vi.fn(async () => ({ name: "Work", protection: "passphrase", payload: { profile: { name: "Work" }, storage: {} } })),
  sameIdentityProfiles: vi.fn(async () => []),
  bundleDidSeed: vi.fn(async () => null),
  restoreOpenedBackup: vi.fn(async () => ({ id: "copycopyco", name: "Work", createdAt: 1, restored: true })),
}));
vi.mock("../../lib/restoreGuard", async (original) => ({
  ...(await original<typeof import("../../lib/restoreGuard")>()),
  restoreForTakeover: vi.fn(async () => ({ id: "takentaken", name: "Work", createdAt: 1, restored: true })),
}));
vi.mock("../../lib/profiles", async (original) => ({ ...(await original<typeof import("../../lib/profiles")>()), switchProfile: vi.fn() }));

async function pickBackup(devices?: typeof bundleDevices) {
  vi.mocked(openProfileBackup).mockResolvedValue({ name: "Work", protection: "passphrase", payload: { profile: { name: "Work" }, storage: {} }, ...(devices ? { devices } : {}) });
  const view = renderApp(<ProfileBackups canSwitch />);
  await view.user.click(screen.getByTestId("restore-open"));
  await view.user.upload(screen.getByTestId("restore-file"), new File(["sealed"], "work.ghostly-backup", { type: "application/json" }));
  await view.user.type(screen.getByTestId("restore-passphrase"), "a long backup passphrase");
  return view;
}

describe("restoring a backup where a device set exists (WISP 06)", () => {
  beforeEach(() => { vi.mocked(restoreOpenedBackup).mockClear(); vi.mocked(restoreForTakeover).mockClear(); vi.mocked(switchProfile).mockClear(); vi.mocked(sameIdentityProfiles).mockClear(); });

  it("a record with a device active: the copy does not start; Take over restores it on standby and opens it", async () => {
    const { user, engine } = await pickBackup(bundleDevices);
    engine.on("deviceTurnPeek", () => ({ result: "other", record: { turn: 501, active: 0, slots: [{ key: KEY, name: "MacBook" }, null, null, null] } }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveTextContent("This profile is active on MacBook");
    expect(engine.callsTo("deviceTurnPeek")).toEqual([{ d: bundleDevices.d }]);
    expect(restoreOpenedBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId("restore-add-instead")).toHaveTextContent("Add this device instead");
    await user.click(screen.getByTestId("restore-take-over"));
    await waitFor(() => expect(switchProfile).toHaveBeenCalledWith("takentaken", { route: "/" }));
    expect(restoreForTakeover).toHaveBeenCalledOnce();
    expect(restoreOpenedBackup).not.toHaveBeenCalled();
  });

  it("no record while the bundle carries a device set (the record expired) is the same case; Cancel restores nothing", async () => {
    const { user, engine } = await pickBackup(bundleDevices);
    engine.on("deviceTurnPeek", () => ({ result: "none" }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveAttribute("data-case", "active");
    expect(screen.getByTestId("restore-guard-title")).toHaveTextContent("This profile is active on MacBook");
    await user.click(screen.getByTestId("restore-guard-cancel"));
    expect(screen.queryByTestId("restore-guard")).toBeNull();
    expect(restoreOpenedBackup).not.toHaveBeenCalled();
  });

  it("with the record expired, names the device the bundle says was active, not the device in the first slot", async () => {
    const PHONE = "B".repeat(43);
    const { user, engine } = await pickBackup({ ...bundleDevices, set: [{ key: KEY, name: "Desktop" }, { key: PHONE, name: "Phone" }], active: 1 });
    engine.on("deviceTurnPeek", () => ({ result: "none" }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveTextContent("This profile is active on Phone");
  });

  it("with the record expired, a bundle from before it said which device was active names none", async () => {
    const { active: _active, ...old } = bundleDevices;
    const { user, engine } = await pickBackup({ ...old, set: [{ key: KEY, name: "Desktop" }, { key: "B".repeat(43), name: "Phone" }] });
    engine.on("deviceTurnPeek", () => ({ result: "none" }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveTextContent("This profile is active on another device");
    expect(screen.getByTestId("restore-guard-title")).not.toHaveTextContent("Desktop");
    await user.click(screen.getByTestId("restore-add-instead"));
    expect(await screen.findByTestId("backup-done")).toHaveTextContent(/On your other device, open Profile, then Add a device/);
  });

  it("Add this device instead says where to start, and restores nothing", async () => {
    const { user, engine } = await pickBackup(bundleDevices);
    engine.on("deviceTurnPeek", () => ({ result: "other", record: { turn: 501, active: 0, slots: [{ key: KEY, name: "MacBook" }, null, null, null] } }));
    await user.click(screen.getByTestId("restore-go"));
    await user.click(await screen.findByTestId("restore-add-instead"));
    // The name isolated, as the guard's title says it: "MacBook (old)" kept its brackets apart in an Arabic line.
    expect(await screen.findByTestId("backup-done")).toHaveTextContent(/On ⁨MacBook⁩, open Profile, then Add a device/);
    expect(restoreOpenedBackup).not.toHaveBeenCalled();
  });

  it("a tombstone starts the copy only as a profile of its own, after its name is typed", async () => {
    const { user, engine } = await pickBackup(bundleDevices);
    engine.on("deviceTurnPeek", () => ({ result: "tombstone" }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveTextContent("This backup is from before a device was removed.");
    expect(screen.getByTestId("restore-own-go")).toBeDisabled();
    await user.type(screen.getByTestId("restore-own-name"), "Work");
    await user.click(screen.getByTestId("restore-own-go"));
    await waitFor(() => expect(restoreOpenedBackup).toHaveBeenCalledOnce());
    expect(restoreForTakeover).not.toHaveBeenCalled();
  });

  it("a turn that cannot be read stops a bundle with a device set, and says so", async () => {
    const { user, engine } = await pickBackup(bundleDevices);
    engine.on("deviceTurnPeek", () => ({ result: "unreachable" }));
    await user.click(screen.getByTestId("restore-go"));
    expect(await screen.findByTestId("restore-guard-title")).toHaveTextContent("Can't check which device is active.");
    expect(restoreOpenedBackup).not.toHaveBeenCalled();
  });

  it("a bundle from before the profile had devices whose turn cannot be read is restored marked, to start limited", async () => {
    vi.mocked(bundleDidSeed).mockResolvedValueOnce(new Uint8Array(32).fill(9));
    const { user, engine } = await pickBackup();
    engine.on("deviceTurnPeek", () => ({ result: "unreachable" }));
    await user.click(screen.getByTestId("restore-go"));
    await waitFor(() => expect(restoreOpenedBackup).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("restore-guard")).toBeNull();
    // Its last step before the profile is listed writes the mark the gate starts it limited on.
    expect(vi.mocked(restoreOpenedBackup).mock.calls[0][2]).toBe(markUncheckedRestore);
  });

  it("a bundle of a profile that was never enrolled, with no record, restores as before", async () => {
    const { user, engine } = await pickBackup();
    engine.on("deviceTurnPeek", () => ({ result: "none" }));
    await user.click(screen.getByTestId("restore-go"));
    await waitFor(() => expect(restoreOpenedBackup).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("restore-guard")).toBeNull();
  });
});

describe("a replaced device (WISP 06 § User experience: \"Use here\", \"It wasn't me\")", () => {
  it("offers Use here, a pull from the device that replaced it, beside It wasn't me", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "superseded", activeDevice: "Phone" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "Phone", copy: "frozen", password: true }));
    expect(await screen.findByTestId("handoff-use-here")).toHaveTextContent("Use here");
    expect(await screen.findByTestId("takeover-open")).toHaveTextContent("It wasn't me");
    await user.click(screen.getByTestId("handoff-use-here"));
    expect(await screen.findByTestId("handoff-use-here-dialog")).toBeInTheDocument();
  });

  it("keeps what only it held as Only on this device in Data and storage, until Discard is pressed twice", async () => {
    const { user, engine } = renderApp(<ForkRows forks={["ghostly_oldcopy"]} />);
    engine.on("deviceForkDiscard", () => undefined);
    const row = await screen.findByTestId("settings-fork");
    expect(row).toHaveTextContent("Only on this device");
    await user.click(screen.getByTestId("settings-fork-discard"));
    expect(engine.callsTo("deviceForkDiscard")).toEqual([]);
    expect(screen.getByTestId("settings-fork")).toHaveTextContent("Discard this copy for good?");
    await waitFor(() => expect(screen.getByTestId("settings-fork-discard-confirm")).toBeEnabled());
    await user.click(screen.getByTestId("settings-fork-discard-confirm"));
    expect(engine.callsTo("deviceForkDiscard")).toEqual([{ database: "ghostly_oldcopy" }]);
    await waitFor(() => expect(screen.queryByTestId("settings-fork")).toBeNull());
  });

  it("each kept copy says when it was kept, and its Discard says which copy it removes", async () => {
    const a = Date.UTC(2026, 9, 2, 9, 30), b = Date.UTC(2026, 10, 1, 18, 5);
    // Its spaces aside (timeSpaces.ts): the space before "AM"/"PM" is held by the app on one runtime and not another.
    const when = (at: number) => plainSpaces(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(at));
    renderApp(<ForkRows forks={["ghostly_a", "ghostly_b"]} keptAt={{ ghostly_a: a, ghostly_b: b }} />);
    const rows = await screen.findAllByTestId("settings-fork");
    expect(rows.map((row) => plainSpaces(row.textContent!))).toEqual([expect.stringContaining(`Kept ${when(a)}`), expect.stringContaining(`Kept ${when(b)}`)]);
    expect(new Set(rows.map((row) => row.textContent)).size).toBe(2);
    expect(screen.getAllByTestId("settings-fork-discard").map((button) => plainSpaces(button.getAttribute("aria-label")!))).toEqual([`Discard: Kept ${when(a)}`, `Discard: Kept ${when(b)}`]);
    expect(screen.getByRole("button", { name: (name) => plainSpaces(name) === `Discard: Kept ${when(b)}` })).toBe(screen.getAllByTestId("settings-fork-discard")[1]);
  });

  it("copies an older build kept without a time are numbered, and no two rows read the same", async () => {
    const at = Date.UTC(2026, 10, 1, 18, 5);
    renderApp(<ForkRows forks={["ghostly_a", "ghostly_b", "ghostly_c", "ghostly_d"]} keptAt={{ ghostly_c: at, ghostly_d: at }} />);
    const kept = (await screen.findAllByTestId("settings-fork-kept")).map((el) => el.textContent ?? "");
    expect(kept.slice(0, 2)).toEqual(["Older copy 1", "Older copy 2"]);
    expect(kept[2]).toMatch(/^Kept .+ \(1\)$/);
    expect(kept[3]).toMatch(/^Kept .+ \(2\)$/);
    const names = screen.getAllByTestId("settings-fork-discard").map((button) => button.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(4);
    expect(names[0]).toBe("Discard: Older copy 1");
  });

  it("a single copy kept without a time is the older copy, and Discard removes that one", async () => {
    const { user, engine } = renderApp(<ForkRows forks={["ghostly_oldcopy"]} />);
    engine.on("deviceForkDiscard", () => undefined);
    expect(await screen.findByTestId("settings-fork-kept")).toHaveTextContent("Older copy");
    await user.click(screen.getByRole("button", { name: "Discard: Older copy" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard: Older copy" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Discard: Older copy" }));
    expect(engine.callsTo("deviceForkDiscard")).toEqual([{ database: "ghostly_oldcopy" }]);
  });

  it("after a Discard the focus goes to the next copy's Discard, and after the last one to the section", async () => {
    const a = Date.UTC(2026, 9, 2, 9, 30), b = Date.UTC(2026, 10, 1, 18, 5);
    const { user, engine } = renderApp(<Section title="Data and storage"><ForkRows forks={["ghostly_a", "ghostly_b"]} keptAt={{ ghostly_a: a, ghostly_b: b }} /></Section>);
    engine.on("deviceForkDiscard", () => undefined);
    const confirmed = async (index: number) => {
      await user.click(screen.getAllByTestId("settings-fork-discard")[index]);
      await waitFor(() => expect(screen.getByTestId("settings-fork-discard-confirm")).toBeEnabled());
      await user.click(screen.getByTestId("settings-fork-discard-confirm"));
    };
    const second = screen.getAllByTestId("settings-fork-discard")[1];
    await confirmed(0);
    expect(engine.callsTo("deviceForkDiscard")).toEqual([{ database: "ghostly_a" }]);
    await waitFor(() => expect(screen.getAllByTestId("settings-fork")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("settings-fork-discard")).toHaveFocus());
    expect(screen.getByTestId("settings-fork-discard")).toBe(second);
    await confirmed(0);
    expect(engine.callsTo("deviceForkDiscard")).toEqual([{ database: "ghostly_a" }, { database: "ghostly_b" }]);
    await waitFor(() => expect(screen.queryByTestId("settings-fork")).toBeNull());
    await waitFor(() => expect(screen.getByRole("heading", { name: "Data and storage" })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("a double press on Discard does not pass the question, and Cancel gives the focus back to Discard", async () => {
    const { user, engine } = renderApp(<ForkRows forks={["ghostly_oldcopy"]} />);
    engine.on("deviceForkDiscard", () => undefined);
    // Enter twice: the first asks and puts the focus on Cancel, the second is Cancel's.
    screen.getByTestId("settings-fork-discard").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("settings-fork-discard")).toHaveFocus();
    expect(engine.callsTo("deviceForkDiscard")).toEqual([]);
    // A double click: the second press lands on the question's Discard, which is not on yet.
    await user.click(screen.getByTestId("settings-fork-discard"));
    await user.click(screen.getByTestId("settings-fork-discard-confirm"));
    expect(engine.callsTo("deviceForkDiscard")).toEqual([]);
    expect(screen.getByTestId("settings-fork")).toHaveTextContent("Discard this copy for good?");
  });

  it("while a copy is being discarded, another copy's Discard waits, so a failure is said on the copy that failed", async () => {
    const a = Date.UTC(2026, 9, 2, 9, 30), b = Date.UTC(2026, 10, 1, 18, 5);
    const { user, engine } = renderApp(<ForkRows forks={["ghostly_a", "ghostly_b"]} keptAt={{ ghostly_a: a, ghostly_b: b }} />);
    let fail: (e: Error) => void = () => undefined;
    engine.on("deviceForkDiscard", () => new Promise((_, reject) => { fail = reject; }));
    await user.click(screen.getAllByTestId("settings-fork-discard")[0]);
    await waitFor(() => expect(screen.getByTestId("settings-fork-discard-confirm")).toBeEnabled());
    await user.click(screen.getByTestId("settings-fork-discard-confirm"));
    const other = screen.getByTestId("settings-fork-discard");
    expect(other).toBeDisabled();
    await user.click(other);
    act(() => fail(new Error("The copy could not be removed")));
    const [first, second] = screen.getAllByTestId("settings-fork");
    await waitFor(() => expect(first).toHaveTextContent("The copy could not be removed"));
    expect(second).not.toHaveTextContent("The copy could not be removed");
    expect(second).not.toHaveTextContent("Discard this copy for good?");
    expect(engine.callsTo("deviceForkDiscard")).toEqual([{ database: "ghostly_a" }]);
  });
});

describe("the forced takeover on the standby screen", () => {
  it("a replaced device offers It wasn't me: the password and the name go to the engine, a wrong one is said", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "superseded", activeDevice: "Phone" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "Phone", copy: "frozen", password: true }));
    engine.on("deviceTakeover", () => { throw new Error("takeover-password: Wrong password."); });
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("This device was replaced");
    expect(screen.getByTestId("device-standby")).toHaveTextContent("Phone took over without this one. This device has stopped.");
    await user.click(await screen.findByTestId("takeover-open"));
    expect(screen.getByTestId("takeover-dialog")).toHaveTextContent("Take over without Phone?");
    expect(screen.getByTestId("takeover-dialog")).toHaveTextContent("This will make Phone stop.");
    expect(screen.getByTestId("takeover-go")).toBeDisabled();
    await user.type(screen.getByTestId("takeover-password"), "not it");
    await user.type(screen.getByTestId("takeover-name"), "Phone");
    // "Lost or stolen?" is answered before anything goes.
    expect(screen.getByTestId("takeover-go")).toBeDisabled();
    await user.click(screen.getByTestId("takeover-lost-no"));
    await user.click(screen.getByTestId("takeover-go"));
    expect(await screen.findByTestId("takeover-error")).toHaveTextContent("Wrong password.");
    expect(engine.callsTo("deviceTakeover")).toEqual([{ password: "not it", name: "Phone", lost: false }]);
  });

  it("the keyboard stays in the form during the check, which runs once, and a wrong password gets the focus back", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "superseded", activeDevice: "Phone" }} />);
    let refuse = () => {};
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "Phone", copy: "frozen", password: true }));
    engine.on("deviceTakeover", () => new Promise((_, reject) => { refuse = () => reject(new Error("takeover-password: Wrong password.")); }));
    await user.click(await screen.findByTestId("takeover-open"));
    await user.type(screen.getByTestId("takeover-password"), "not it");
    await user.type(screen.getByTestId("takeover-name"), "Phone");
    await user.click(screen.getByTestId("takeover-lost-no"));
    await user.click(screen.getByTestId("takeover-go"));
    // A disabled button would drop the focus to the page for the half minute of the check.
    expect(await screen.findByTestId("takeover-checking")).toBeInTheDocument();
    expect(screen.getByTestId("takeover-go")).toBeEnabled();
    expect(screen.getByTestId("takeover-go")).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceTakeover")).toHaveLength(1);
    act(() => refuse());
    expect(await screen.findByTestId("takeover-error")).toHaveTextContent("Wrong password.");
    expect(screen.getByTestId("takeover-password")).toHaveFocus();
    expect(screen.getByTestId("takeover-password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("takeover-go")).not.toHaveAttribute("aria-disabled");
  });

  it("Escape and the × do nothing during the check, so its answer is still said in the dialog", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "superseded", activeDevice: "Phone" }} />);
    let refuse = () => {};
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "Phone", copy: "frozen", password: true }));
    engine.on("deviceTakeover", () => new Promise((_, reject) => { refuse = () => reject(new Error("takeover-password: Wrong password.")); }));
    await user.click(await screen.findByTestId("takeover-open"));
    await user.type(screen.getByTestId("takeover-password"), "not it");
    await user.type(screen.getByTestId("takeover-name"), "Phone");
    await user.click(screen.getByTestId("takeover-lost-no"));
    await user.click(screen.getByTestId("takeover-go"));
    expect(await screen.findByTestId("takeover-checking")).toBeInTheDocument();
    screen.getByTestId("takeover-dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("takeover-dialog")).toBeInTheDocument();
    act(() => refuse());
    expect(await screen.findByTestId("takeover-error")).toHaveTextContent("Wrong password.");
    // Once it answered, the × closes it again.
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("takeover-dialog")).toBeNull());
  });

  it("Use here keeps the keyboard on its button while the pull starts, and starts it once", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    engine.on("deviceHandoffPull", () => new Promise(() => {}));
    await user.click(await screen.findByTestId("handoff-use-here"));
    await user.type(screen.getByTestId("handoff-password"), "a long lock password");
    await user.click(screen.getByTestId("handoff-start"));
    expect(screen.getByTestId("handoff-start")).toBeEnabled();
    expect(screen.getByTestId("handoff-start")).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(engine.callsTo("deviceHandoffPull")).toHaveLength(1);
  });

  it("Use here's Escape and × do nothing while the pull starts, so a refusal is still said in its dialog", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    let refuse = () => {};
    engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    engine.on("deviceHandoffPull", () => new Promise((_, reject) => { refuse = () => reject(new Error("handoff-unreachable: Can't reach the active device.")); }));
    await user.click(await screen.findByTestId("handoff-use-here"));
    await user.type(screen.getByTestId("handoff-password"), "a long lock password");
    await user.click(screen.getByTestId("handoff-start"));
    screen.getByTestId("handoff-use-here-dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("handoff-use-here-dialog")).toBeInTheDocument();
    act(() => refuse());
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach MacBook.");
    // Once it answered, the × closes it again.
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("handoff-use-here-dialog")).toBeNull());
  });

  it("a standby with a frozen copy offers My other device is lost or broken; one without a copy offers nothing", async () => {
    const first = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    first.engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "MacBook", copy: "frozen", password: true }));
    expect(await screen.findByTestId("takeover-open")).toHaveTextContent("My other device is lost or broken");
    first.unmount();
    const second = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    second.engine.on("deviceTakeoverInfo", () => ({ offered: false }));
    await waitFor(() => expect(second.engine.callsTo("deviceTakeoverInfo").length).toBeGreaterThan(0));
    expect(screen.queryByTestId("takeover-open")).toBeNull();
  });

  it("the active device renamed while the screen is open: the dialog asks for the new name, the one the engine checks", async () => {
    let name = "Phone";
    const { user, engine, rerender } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: name }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: name, copy: "frozen", password: true }));
    expect(await screen.findByTestId("takeover-open")).toBeInTheDocument();
    name = "Pixel";
    rerender(<DeviceStandby gate={{ state: "standby", activeDevice: name }} />);
    expect(screen.getByTestId("device-standby-title")).toHaveTextContent("Active on Pixel");
    await user.click(screen.getByTestId("takeover-open"));
    await waitFor(() => expect(screen.getByTestId("takeover-dialog")).toHaveTextContent("Take over without Pixel?"));
    expect(screen.getByTestId("takeover-dialog")).toHaveTextContent("This will make Pixel stop.");
    expect(screen.getByTestId("takeover-name")).toHaveAttribute("placeholder", "Pixel");
  });

  it("a copy restored from a backup says where the profile is active and offers Take over, with no password", async () => {
    const { user, engine } = renderApp(<DeviceStandby gate={{ state: "standby", activeDevice: "MacBook" }} />);
    engine.on("deviceTakeoverInfo", () => ({ offered: true, device: "MacBook", copy: "restored", password: false }));
    expect(await screen.findByTestId("device-standby-title")).toHaveTextContent("This profile is active on MacBook");
    expect(screen.queryByTestId("handoff-use-here")).toBeNull();
    await user.click(screen.getByTestId("takeover-open"));
    expect(screen.queryByTestId("takeover-password")).toBeNull();
    expect(screen.getByTestId("takeover-name")).toBeInTheDocument();
  });
});

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const adminGroup = (patch: Partial<GroupView> = {}) => groupView({ status: "active", epoch: 2, isAdmin: true, members: [member({ key: ME, me: true, role: "admin" }), member({ key: ALICE, nick: "Alice" })], ...patch });

describe("Manage groups from this device", () => {
  it("after a takeover the group says admin work is off here, and turning it on says what it risks first", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user, engine } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    engine.on("setGroupManage", () => undefined);
    expect(await screen.findByTestId("group-manage-off")).toHaveTextContent("Managing this group is off on this device.");
    await user.click(screen.getByTestId("group-manage-open"));
    expect(screen.getByTestId("group-manage-warning")).toHaveTextContent("can break the group for everyone");
    await user.click(screen.getByTestId("group-manage-confirm"));
    await waitFor(() => expect(engine.callsTo("setGroupManage")).toEqual([{ groupId: "group-1", on: true }]));
  });

  it("a refusal to turn it on says so under the warning, and Confirm keeps the focus while it runs", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user, engine } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    let refuse!: (e: Error) => void;
    engine.on("setGroupManage", () => new Promise<void>((_, reject) => { refuse = reject; }));
    await user.click(await screen.findByTestId("group-manage-open"));
    const confirm = screen.getByTestId("group-manage-confirm");
    await user.click(confirm);
    expect(confirm).not.toBeDisabled();
    expect(confirm).toHaveAttribute("aria-busy", "true");
    expect(confirm).toHaveFocus();
    // Pressed again while it runs: nothing more is asked.
    await user.click(confirm);
    expect(engine.callsTo("setGroupManage")).toHaveLength(1);
    await act(async () => { refuse(new Error("settings could not be saved")); });
    expect(screen.getByTestId("group-manage-problem")).toHaveTextContent("settings could not be saved");
    expect(confirm).not.toHaveAttribute("aria-busy");
    expect(confirm).toHaveFocus();
  });

  it("turned on, the line goes with the Confirm that had the focus: the focus goes to the group's name, not the page", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user, engine } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    engine.on("setGroupManage", () => { fakeEngine.update({ groups: [adminGroup()] }); });
    await user.click(await screen.findByTestId("group-manage-open"));
    await user.click(screen.getByTestId("group-manage-confirm"));
    await waitFor(() => expect(screen.queryByTestId("group-manage-off")).toBeNull());
    expect(screen.getByTestId("group-name")).toHaveFocus();
  });

  it("turned on while the focus went elsewhere, the line's going leaves it there", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user, engine } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    let done!: () => void;
    engine.on("setGroupManage", () => new Promise<void>(resolve => { done = resolve; }));
    await user.click(await screen.findByTestId("group-manage-open"));
    await user.click(screen.getByTestId("group-manage-confirm"));
    screen.getByTestId("group-options").focus();
    await act(async () => { fakeEngine.update({ groups: [adminGroup()] }); done(); });
    expect(screen.queryByTestId("group-manage-off")).toBeNull();
    expect(screen.getByTestId("group-options")).toHaveFocus();
  });

  it("turned on from another device while its warning is open, and off here again later: the line starts from Turn on", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    await user.click(await screen.findByTestId("group-manage-open"));
    expect(screen.getByTestId("group-manage-warning")).toBeInTheDocument();
    act(() => fakeEngine.update({ groups: [adminGroup()] }));
    expect(screen.queryByTestId("group-manage-off")).toBeNull();
    // The focus was on Cancel, which went with the line: nothing here was confirmed, so the line does not move it.
    expect(screen.getByTestId("group-name")).not.toHaveFocus();
    act(() => fakeEngine.update({ groups: [adminGroup({ adminOff: true })] }));
    expect(screen.getByTestId("group-manage-open")).toBeInTheDocument();
    expect(screen.queryByTestId("group-manage-warning")).toBeNull();
  });

  it("Turn on hands the focus to the warning's Cancel, and Cancel hands it back to Turn on", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    await user.click(await screen.findByTestId("group-manage-open"));
    expect(screen.getByTestId("group-manage-cancel")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("group-manage-open")).toHaveFocus();
  });

  it("Turn on, Confirm and Cancel are thumb-sized on a phone (including >= 768 px phones on their side)", async () => {
    fakeEngine.update({ groups: [adminGroup({ adminOff: true })] });
    const { user } = renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(await screen.findByTestId("group-manage-open")).toHaveClass("touch:min-h-11", "touch:px-3");
    await user.click(screen.getByTestId("group-manage-open"));
    for (const id of ["group-manage-confirm", "group-manage-cancel"]) expect(screen.getByTestId(id)).toHaveClass("touch:min-h-11", "touch:px-3");
  });

  it("is not shown where admin work is on", async () => {
    fakeEngine.update({ groups: [adminGroup()] });
    renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
    expect(await screen.findByTestId("group-name")).toBeInTheDocument();
    expect(screen.queryByTestId("group-manage-off")).toBeNull();
  });
});
