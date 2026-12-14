import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { personStatus, reactionEmoji, type PersonStatus } from "@ghostly/core";
import type { Settings as EngineSettings } from "@ghostly/browser/shared/types";
import { AccountBar } from "../../components/AccountBar";
import { StatusPickerHost } from "../../components/StatusPicker";
import { LockScreenProvider } from "../../contexts/LockScreenContext";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { PRESENCE_TELL_EVERY_MS, usePresence } from "../../hooks/useOwnStatus";
import { loadEmoji, rememberEmoji, setSkinTone } from "../../lib/emoji";
import { statusEndText } from "../../lib/ownStatus";
import { Settings } from "../../pages/Settings";
import { axeViolations } from "../axe";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { choose } from "../select";

// covers: chat.status.picker, settings.share-presence

const NOW = new Date(2026, 10, 9, 10, 0).getTime();

/** The engine as slice 3 has it: a status set or cleared is kept in its settings and said in its state. */
function answerStatus(initial?: PersonStatus) {
  if (initial) fakeEngine.update({ settings: { ...fakeEngine.state.settings, ownStatus: initial } });
  fakeEngine.on("getOwnStatus", () => {
    const { ownStatus, sharePresence } = fakeEngine.state.settings;
    return { ...(ownStatus ? { status: ownStatus } : {}), sharePresence: sharePresence !== false };
  });
  fakeEngine.on("setOwnStatus", ({ status }) => { act(() => fakeEngine.update({ settings: { ...fakeEngine.state.settings, ownStatus: status } })); });
  fakeEngine.on("clearOwnStatus", () => {
    const { ownStatus: _gone, ...settings } = fakeEngine.state.settings;
    act(() => fakeEngine.setState({ ...fakeEngine.state, settings }));
  });
}

function renderBar(language?: "ar") {
  return renderApp(<><AccountBar /><StatusPickerHost /></>, language ? { language } : {});
}

async function openPicker(user: ReturnType<typeof renderBar>["user"]) {
  await user.click(screen.getByTestId("account-profile"));
  await user.click(await screen.findByTestId("profile-switcher-status"));
  return screen.findByRole("dialog", { name: /^(Status|الحالة)$/ });
}

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, profiles: true };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  setSkinTone(0);
  fakeEngine.features = { ...fakeEngine.features, profiles: false };
  vi.useRealTimers();
});

describe("the status picker in the account menu", () => {
  it("sets an availability, an emoji, a text and an end through the engine, and gives the focus back", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    await user.click(within(dialog).getByRole("radio", { name: "Busy" }));
    await user.click(within(dialog).getByRole("button", { name: "🍕" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Status text" }), "At lunch");
    await choose(user, within(dialog).getByTestId("status-end"), "1h");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(engine.callsTo("setOwnStatus")).toEqual([{ status: { availability: "busy", emoji: "🍕", text: "At lunch", until: NOW + 3_600_000 } }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("account-profile")).toHaveFocus();

    await user.click(screen.getByTestId("account-profile"));
    const row = await screen.findByTestId("profile-switcher-status");
    await waitFor(() => expect(row).toHaveTextContent("🍕At lunch"));
    expect(row).toHaveAccessibleName(/^Your status: Busy, 🍕 ⁨At lunch⁩, until 11:00\sAM\. Change status$/);
  });

  it("clears the status, and Do not disturb says what it silences", async () => {
    answerStatus({ availability: "dnd", text: "Focus" });
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    expect(within(dialog).getByRole("radio", { name: "Do not disturb" })).toBeChecked();
    expect(within(dialog).getByRole("textbox", { name: "Status text" })).toHaveValue("Focus");
    expect(dialog).toHaveTextContent("Calls still ring");
    await user.click(within(dialog).getByRole("button", { name: "Clear status" }));
    expect(engine.callsTo("clearOwnStatus")).toHaveLength(1);
    expect(engine.callsTo("setOwnStatus")).toHaveLength(0);
    await user.click(screen.getByTestId("account-profile"));
    await waitFor(() => expect(screen.getByTestId("profile-switcher-status")).toHaveTextContent("Set a status"));
  });

  it("keeps the text to 60 characters, counted as a person sees them", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    const field = within(dialog).getByRole("textbox", { name: "Status text" });
    fireEvent.change(field, { target: { value: `${"x".repeat(58)}😀😀😀😀` } });
    expect(field).toHaveValue(`${"x".repeat(58)}😀😀`);
    expect(within(dialog).getByTestId("status-count")).toHaveTextContent("60/60");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[0]?.status.text).toBe(`${"x".repeat(58)}😀😀`);
  });

  it("never keeps half a flag, and a paste past the limit keeps the text after the caret", async () => {
    answerStatus();
    const { user } = renderBar();
    const dialog = await openPicker(user);
    const field = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Status text" });
    // One character left, a flag takes two (code points, as core counts them): none of it goes in, not 🇧 alone.
    fireEvent.change(field, { target: { value: "x".repeat(59) } });
    await user.click(field);
    await user.paste("🇧🇷");
    expect(field).toHaveValue("x".repeat(59));
    expect(within(dialog).getByTestId("status-count")).toHaveTextContent("59/60");

    // At the caret, what fits goes in and the text after it stays.
    fireEvent.change(field, { target: { value: `${"x".repeat(55)}END` } });
    field.setSelectionRange(55, 55);
    await user.paste("🇧🇷🇧🇷");
    expect(field).toHaveValue(`${"x".repeat(55)}🇧🇷END`);
    expect(field.selectionStart).toBe(55 + "🇧🇷".length);
  });

  it("refuses a text that reads as a link, which the engine would drop, and saves it once changed", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    await user.click(within(dialog).getByRole("radio", { name: "Busy" }));
    const field = within(dialog).getByRole("textbox", { name: "Status text" });
    // Plain words to a person; "data:" is one of the link schemes a status text may not hold (core's plainStatusLine).
    await user.type(field, "Crunching data: back at 5");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")).toHaveLength(0);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("This reads as a link, which a status can't hold. Change the text to save it.");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(/reads as a link/);

    await user.clear(field);
    await user.type(field, "Crunching numbers, back at 5");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(field).not.toHaveAttribute("aria-invalid");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[0]?.status.text).toBe("Crunching numbers, back at 5");
  });

  it("sends a chosen time as until, and refuses one already past", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    await user.click(within(dialog).getByRole("radio", { name: "Away" }));
    await choose(user, within(dialog).getByTestId("status-end"), "custom");
    const when = within(dialog).getByLabelText("Clear at");
    fireEvent.change(when, { target: { value: "2026-11-09T09:30" } });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Choose a time later than now.");
    expect(when).toHaveAttribute("aria-invalid", "true");
    expect(engine.callsTo("setOwnStatus")).toHaveLength(0);

    fireEvent.change(when, { target: { value: "2026-11-10T09:30" } });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")).toEqual([{ status: { availability: "away", until: new Date(2026, 10, 10, 9, 30).getTime() } }]);
  });

  it("refuses the kept end once it has passed while open, and saves the edit with a new end", async () => {
    answerStatus({ availability: "busy", text: "Meeting", until: NOW + 60_000 });
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    const field = within(dialog).getByRole("textbox", { name: "Status text" });
    await user.clear(field);
    await user.type(field, "Meeting runs late");
    vi.setSystemTime(NOW + 120_000);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")).toHaveLength(0);
    expect(engine.callsTo("clearOwnStatus")).toHaveLength(0);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Choose a time later than now.");

    await choose(user, within(dialog).getByTestId("status-end"), "1h");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")).toEqual([{ status: { availability: "busy", text: "Meeting runs late", until: NOW + 120_000 + 3_600_000 } }]);
  });

  it("keeps the kept end when the engine ends the status while open, rather than saving it with no end", async () => {
    answerStatus({ availability: "away", text: "Out", until: NOW + 60_000 });
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    vi.setSystemTime(NOW + 120_000);
    // The engine ends it at its time and says so in its state.
    const { ownStatus: _ended, ...settings } = fakeEngine.state.settings;
    act(() => fakeEngine.setState({ ...fakeEngine.state, settings }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")).toHaveLength(0);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Choose a time later than now.");
  });

  it("ends Today at midnight, and Don't clear sends no end", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    let dialog = await openPicker(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Status text" }), "Out");
    await choose(user, within(dialog).getByTestId("status-end"), "today");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[0]).toEqual({ status: { availability: "available", text: "Out", until: new Date(2026, 10, 10).getTime() } });
    // Read as the end of today, not as tomorrow's weekday at midnight.
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByTestId("account-profile"));
    const row = await screen.findByTestId("profile-switcher-status");
    await waitFor(() => expect(row).toHaveAccessibleName(/^Your status: Available, ⁨Out⁩, until 11:59\sPM\. Change status$/));
    expect(row).toHaveTextContent(/until 11:59\sPM$/);
    await user.keyboard("{Escape}");

    dialog = await openPicker(user);
    expect(within(dialog).getByTestId("status-end")).toHaveTextContent(/Until 11:59\sPM/);
    await choose(user, within(dialog).getByTestId("status-end"), "never");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[1]).toEqual({ status: { availability: "available", text: "Out" } });
  });

  it("writes an end at midnight as the last minute of the day before: This week's end is that day's", () => {
    // Monday 10:00; a week ending as Sunday starts reads Saturday.
    expect(statusEndText(new Date(2026, 10, 15).getTime(), "en", NOW)).toMatch(/^Sat 11:59\sPM$/);
    expect(statusEndText(new Date(2026, 10, 10).getTime(), "ar", NOW)).not.toContain("الثلاثاء");
    expect(statusEndText(new Date(2026, 10, 9, 23, 0).getTime(), "en", NOW)).toMatch(/^11:00\sPM$/);
  });

  it("ends This week at the next week's midnight when the clocks skip tomorrow's", async () => {
    // Cairo's clocks go from 00:00 to 01:00 on Friday 2026-04-24; an Arabic week starts on Saturday.
    const zone = process.env.TZ;
    // Its own copy of the module: the formatters made here write Cairo's times, and one made once is kept.
    vi.resetModules();
    const { statusEnd, statusEndText } = await import("../../lib/ownStatus");
    process.env.TZ = "Africa/Cairo";
    try {
      const now = new Date(2026, 3, 23, 11).getTime();
      const until = statusEnd("week", "ar", now)!;
      expect(until).toBe(new Date(2026, 3, 25).getTime());
      expect(new Date(until).getHours()).toBe(0);
      expect(statusEndText(until, "ar", now)).toMatch(/^الجمعة 11:59/);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("in Arabic, keeps the day period on the time's line", () => {
    for (const until of [new Date(2026, 10, 9, 21, 5), new Date(2026, 10, 12, 21, 5), new Date(2026, 10, 30, 21, 5)]) {
      const text = statusEndText(until.getTime(), "ar", NOW);
      expect(text).toContain("م");
      expect(text).not.toMatch(/ م/);
    }
  });

  it("in Arabic, keeps the person's text isolated in the menu row and in its name", async () => {
    answerStatus({ availability: "busy", emoji: "🍕", text: "At lunch" });
    const { user } = renderBar("ar");
    await user.click(screen.getByTestId("account-profile"));
    const row = await screen.findByTestId("profile-switcher-status");
    await waitFor(() => expect(row.querySelector("bdi")).toHaveTextContent("At lunch"));
    expect(row.querySelector("bdi")).toHaveAttribute("dir", "auto");
    expect(row.getAttribute("aria-label")).toContain("⁨At lunch⁩");
    // Its parts listed the way Arabic lists them, not with an English comma.
    expect(row.getAttribute("aria-label")).toContain("مشغول و🍕 ⁨At lunch⁩");
    expect(row.getAttribute("aria-label")).not.toContain(",");
    await user.click(row);
    const dialog = await screen.findByRole("dialog", { name: "الحالة" });
    expect(within(dialog).getByRole("textbox")).toHaveAttribute("dir", "auto");
  });

  it("gives the focus to the chosen emoji when one is picked from More emoji, not to the page", async () => {
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    await user.click(within(dialog).getByRole("button", { name: "More emoji" }));
    const search = await within(dialog).findByRole("searchbox");
    await waitFor(() => expect(search).toHaveFocus());
    await user.type(search, "rocket{Enter}");
    expect(within(dialog).queryByTestId("emoji-tab")).not.toBeInTheDocument();
    const chosen = within(dialog).getByRole("button", { name: "🚀" });
    expect(chosen).toHaveAttribute("aria-pressed", "true");
    expect(chosen).toHaveFocus();

    // The keys still work in the picker: Tab goes on from there, and Save saves the emoji.
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[0]?.status.emoji).toBe("🚀");
  });

  it("with a skin tone chosen, offers a kiss in More emoji in its default form, which Save keeps, and leaves a toned one out of recent", async () => {
    // A status emoji is one emoji of at most 32 UTF-8 bytes, as a reaction is: a kiss with a tone is 35, and the
    // engine dropped it on Save without a word.
    const KISS = "👩‍❤️‍💋‍👨", KISS_TONED = "👩🏻‍❤️‍💋‍👨🏻";
    await loadEmoji();
    rememberEmoji(KISS_TONED);
    setSkinTone(1);
    answerStatus();
    const { user, engine } = renderBar();
    const dialog = await openPicker(user);
    await user.click(within(dialog).getByRole("button", { name: "More emoji" }));
    const tab = await within(dialog).findByTestId("emoji-tab");
    const offered = within(tab).getAllByRole("button").map(b => b.dataset.emoji).filter((e): e is string => !!e);
    expect(offered.filter(e => reactionEmoji(e) === null)).toEqual([]);
    expect(offered).not.toContain(KISS_TONED);
    await user.click(within(tab).getAllByRole("button").find(b => b.dataset.emoji === KISS)!);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(engine.callsTo("setOwnStatus")[0]?.status.emoji).toBe(KISS);
    expect(personStatus(engine.callsTo("setOwnStatus")[0]?.status)?.emoji).toBe(KISS);
  });

  it("is clean for axe when open, and Escape closes it back to the account button", async () => {
    answerStatus({ availability: "away", emoji: "🌴", text: "On holiday", until: NOW + 86_400_000 });
    const { user } = renderBar();
    const dialog = await openPicker(user);
    expect(await axeViolations(dialog)).toEqual([]);
    expect(within(dialog).getByRole("radiogroup", { name: "Availability" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("account-profile")).toHaveFocus();
  });
});

describe("Settings: Share when I'm online", () => {
  it("is on by default, says what it shares, and writes sharePresence", async () => {
    const { user, engine } = renderApp(
      <LockScreenProvider><UpdateProvider><Routes><Route path="/settings" element={<Settings />} /></Routes></UpdateProvider></LockScreenProvider>,
      { route: "/settings" },
    );
    engine.on("updateSettings", ({ settings }) => { act(() => engine.update({ settings: { ...engine.state.settings, ...settings as Partial<EngineSettings> } })); });
    const toggle = screen.getByTestId("settings-share-presence");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveAccessibleName("Share when I'm online");
    expect(screen.getByTestId("settings-share-presence-row")).toHaveTextContent("Contacts see a dot while you use Ghostly. A status you set shows either way.");
    await user.click(toggle);
    expect(engine.callsTo("updateSettings")).toContainEqual({ settings: { sharePresence: false } });
    expect(await screen.findByTestId("settings-share-presence")).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByTestId("settings-share-presence"));
    expect(engine.callsTo("updateSettings")).toContainEqual({ settings: { sharePresence: true } });
  });
});

function Presence({ locked = false }: { locked?: boolean }) {
  usePresence(locked);
  return null;
}

describe("the page tells the engine the person is there", () => {
  /** What the page said, once its calls reached the engine (each waits for the connection first). */
  const said = async () => { await act(async () => {}); return fakeEngine.callsTo("setPresence").map((p) => p.presence); };
  let hidden = false;
  beforeEach(() => {
    hidden = false;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
    fakeEngine.on("setPresence", () => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("active as it opens and on input (once in a while), idle when the page is hidden, active again when back", async () => {
    renderApp(<Presence />);
    expect(await said()).toEqual(["active"]);
    fireEvent.keyDown(document.body, { key: "a" });
    fireEvent.pointerDown(document.body);
    expect(await said(), "input right after is not said again").toEqual(["active"]);
    vi.setSystemTime(NOW + PRESENCE_TELL_EVERY_MS);
    fireEvent.pointerDown(document.body);
    expect(await said()).toEqual(["active", "active"]);

    hidden = true;
    fireEvent(document, new Event("visibilitychange"));
    expect(await said()).toEqual(["active", "active", "idle"]);
    hidden = false;
    fireEvent(document, new Event("visibilitychange"));
    expect(await said()).toEqual(["active", "active", "idle", "active"]);
  });

  it("after the device clock is set back, input says active again at once, not when the clock catches up", async () => {
    renderApp(<Presence />);
    expect(await said()).toEqual(["active"]);
    // An hour back: the engine goes idle 10 minutes after the last word, by its own timer, while the person types.
    vi.setSystemTime(NOW - 60 * 60_000);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(await said()).toEqual(["active", "active"]);
    fireEvent.keyDown(document.body, { key: "b" });
    expect(await said(), "then once in a while again, from the new time").toEqual(["active", "active"]);
    vi.setSystemTime(NOW - 60 * 60_000 + PRESENCE_TELL_EVERY_MS);
    fireEvent.pointerDown(document.body);
    expect(await said()).toEqual(["active", "active", "active"]);
  });

  it("idle while the lock screen is up: typing a password is not using the app", async () => {
    const { rerender } = renderApp(<Presence />);
    rerender(<Presence locked />);
    expect(await said()).toEqual(["active", "idle"]);
    vi.setSystemTime(NOW + PRESENCE_TELL_EVERY_MS);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(await said()).toEqual(["active", "idle"]);
    rerender(<Presence />);
    expect(await said()).toEqual(["active", "idle", "active"]);
  });
});
