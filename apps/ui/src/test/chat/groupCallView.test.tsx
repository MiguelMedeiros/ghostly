// covers: calls.group.room, calls.group.screen
import { act, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async (_command: string) => undefined) }));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...await importOriginal<object>(), invoke: tauri.invoke }));

import { GroupCallView, type GroupCallParticipant, type GroupCallState } from "../../components/GroupCallView";
import type { CallDevices, DeviceNotice } from "../../hooks/useCallDevices";
import type { GroupCallError } from "../../hooks/useGroupCall";
import { EMPTY_DEVICES } from "../../lib/mediaDevices";
import { FakeTrack } from "../../../../../packages/react/test/fakes";
import { axeViolations } from "../axe";
import { renderApp } from "../render";

/**
 * The group call window, drawn from `useGroupCall`'s state on fake participants: the grid, the active speaker, a shared
 * screen in the main area, the small window, and the buttons.
 */

const video = () => new FakeTrack("video") as unknown as MediaStreamTrack;

function person(identity: string, over: Partial<GroupCallParticipant> = {}): GroupCallParticipant {
  return { identity, name: identity[0].toUpperCase() + identity.slice(1), mic: true, camera: false, screen: false, speaking: false, tracks: {}, ...over };
}

function state(others: number, over: Partial<GroupCallState> = {}): GroupCallState {
  return { local: person("me"), participants: Array.from({ length: others }, (_, i) => person(`p${i}`)), activeSpeaker: null, ...over };
}

function view(call: GroupCallState, props: Partial<Parameters<typeof GroupCallView>[0]> = {}) {
  const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
  const result = renderApp(<GroupCallView call={call} groupName="Community" canShareScreen {...handlers} {...props} />);
  return { ...result, handlers, rerenderWith: (next: GroupCallState) => result.rerender(<GroupCallView call={next} groupName="Community" canShareScreen {...handlers} {...props} />) };
}

const tiles = () => screen.getAllByTestId("group-call-tile");

afterEach(() => localStorage.removeItem("ghostly_group_call_mini"));

describe("the group call grid", () => {
  it.each([[1, 1], [2, 2], [4, 2], [9, 3], [25, 5]])("lays %i tiles out in %i columns, you among them", (count, columns) => {
    view(state(count - 1));
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-count", String(count));
    expect(tiles()).toHaveLength(count);
    expect(screen.getByTestId("group-call-grid").style.gridTemplateColumns).toBe(`repeat(${columns}, minmax(0, 1fr))`);
    expect(tiles()[0]).toHaveTextContent("You");
  });

  it("shows a face without a camera as its avatar and name, and a camera as a picture", () => {
    view(state(0, { participants: [person("ana"), person("bo", { camera: true, tracks: { camera: video() } })] }));
    const [, ana, bo] = tiles();
    expect(ana).toHaveAttribute("data-video", "false");
    expect(ana).toHaveTextContent("AAna");
    expect(bo).toHaveAttribute("data-video", "true");
    expect(bo.querySelector("video")).not.toBeNull();
    expect(bo).toHaveTextContent("Bo");
  });

  it("reads each tile to a screen reader by its name alone, not the avatar's letter before it", () => {
    view(state(0, { participants: [person("ana", { mic: false })] }));
    // The text a screen reader reads: every text node outside an aria-hidden part, and the muted mark by its name.
    const spoken = (el: Element) => {
      const words: string[] = [];
      const walk = (node: Node) => {
        if (node instanceof Element && node.getAttribute("aria-hidden") === "true") return;
        if (node instanceof Element && node.getAttribute("role") === "img") return void words.push(node.getAttribute("aria-label") ?? "");
        if (node.nodeType === Node.TEXT_NODE) words.push(node.textContent ?? "");
        node.childNodes.forEach(walk);
      };
      walk(el);
      return words.filter(Boolean).join(" ");
    };
    const [you, ana] = tiles();
    expect(spoken(you)).toBe("You");
    expect(spoken(ana)).toBe("Muted Ana");
  });

  it("marks who is muted, and rings the active speaker alone", () => {
    const { rerenderWith } = view(state(0, { participants: [person("ana", { mic: false }), person("bo", { speaking: true })], activeSpeaker: "bo" }));
    const byId = (id: string) => tiles().find((t) => t.dataset.identity === id)!;
    expect(within(byId("ana")).getByTestId("group-call-muted")).toHaveAccessibleName("Muted");
    expect(within(byId("bo")).queryByTestId("group-call-muted")).toBeNull();
    expect(tiles().filter((t) => t.dataset.speaking === "true").map((t) => t.dataset.identity)).toEqual(["bo"]);
    expect(byId("bo")).toHaveClass("ring-accent");

    rerenderWith(state(0, { participants: [person("ana", { mic: false }), person("bo")], activeSpeaker: "ana" }));
    expect(tiles().filter((t) => t.dataset.speaking === "true").map((t) => t.dataset.identity)).toEqual(["ana"]);
  });

  it("says on a face this device is still connecting to them, or can't reach them, and nothing once reached or in a node's room", () => {
    const call = (ana: GroupCallParticipant["reaching"], bo: GroupCallParticipant["reaching"]) =>
      state(0, { participants: [person("ana", { reaching: ana }), person("bo", { reaching: bo }), person("cy")] });
    const { rerenderWith } = view(call("connecting", "failed"));
    const byId = (id: string) => tiles().find((t) => t.dataset.identity === id)!;
    const reach = (id: string) => within(byId(id)).queryByTestId("group-call-reach");
    expect(reach("ana")).toHaveTextContent("Connecting...");
    expect(reach("ana")).toHaveAttribute("data-reach", "connecting");
    expect(reach("bo")).toHaveTextContent("Can't reach");
    expect(reach("bo")).toHaveAttribute("data-reach", "failed");
    // Read with the name, on the tile.
    expect(byId("bo")).toHaveTextContent("BoCan't reach");
    // A call node's room says nothing of it (`reaching` unset), nor does your own tile.
    expect(reach("cy")).toBeNull();
    expect(within(tiles()[0]).queryByTestId("group-call-reach")).toBeNull();
    rerenderWith(call("connected", "connected"));
    expect(screen.queryByTestId("group-call-reach")).toBeNull();
  });

  it("keeps the face's reach on a line of its own above the name, at the tile's whole width, so a phone's tile shows it whole", () => {
    view(state(0, { participants: [person("ana", { name: "Alexandra Constantinopla", mic: false, reaching: "connecting" })] }));
    const reach = screen.getByTestId("group-call-reach");
    const name = within(tiles()[1]).getByText("Alexandra Constantinopla");
    // Beside the name and the muted mark, the two shrank alike: a phone's 3 columns cut it to "C…" in every language.
    expect(name.parentElement).not.toContainElement(reach);
    const column = reach.parentElement!;
    expect(column).toContainElement(name);
    expect(column).toHaveClass("flex", "flex-col-reverse", "items-start", "absolute");
    expect(name.parentElement).toHaveClass("flex", "max-w-full", "items-center");
    expect(reach).toHaveClass("max-w-full", "truncate");
    // Read after the name, as before: drawn above it, it comes after it in the page.
    expect(tiles()[1]).toHaveTextContent("Alexandra ConstantinoplaConnecting...");
  });

  it("says it in the app's language", () => {
    renderApp(<GroupCallView call={state(0, { participants: [person("ana", { reaching: "failed" })] })} groupName="Community" onToggleMic={vi.fn()} onToggleCamera={vi.fn()} onToggleScreen={vi.fn()} onLeave={vi.fn()} />, { language: "ar" });
    expect(screen.getByTestId("group-call-reach")).toHaveTextContent("تعذّر الوصول");
  });
});

describe("a shared screen", () => {
  it("takes the main area with the faces beside it", () => {
    view(state(0, { participants: [person("ana", { screen: true, tracks: { screen: video() } }), person("bo")] }));
    expect(screen.queryByTestId("group-call-grid")).toBeNull();
    const stage = screen.getByTestId("group-call-stage");
    const main = within(stage).getAllByTestId("group-call-tile")[0];
    expect(main).toHaveAttribute("data-kind", "screen");
    expect(main).toHaveAttribute("data-identity", "ana");
    expect(main).toHaveTextContent("Ana's screen");
    expect(within(screen.getByTestId("group-call-side")).getAllByTestId("group-call-tile").map((t) => t.dataset.identity)).toEqual(["me", "ana", "bo"]);
  });

  it("names your own screen \"Your screen\", on the stage, beside it and in the small window, not \"You's screen\"", async () => {
    const mine = { screen: true, tracks: { screen: video() } };
    const { user, rerenderWith } = view(state(0, { local: person("me", mine), participants: [person("ana")] }));
    const screens = () => screen.getAllByTestId("group-call-tile").filter((t) => t.dataset.kind === "screen");
    expect(screens().map((t) => t.textContent)).toEqual(["Your screen"]);

    // Ana shares after you: yours moves beside hers.
    rerenderWith(state(0, { local: person("me", mine), participants: [person("ana", mine)] }));
    expect(screens().find((t) => t.dataset.identity === "me")).toHaveTextContent(/^Your screen$/);

    rerenderWith(state(0, { local: person("me", mine), participants: [person("ana")] }));
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(screens().map((t) => t.textContent)).toEqual(["Your screen"]);
  });

  it("names a member called \"You\" by their name: only your own screen is \"Your screen\"", () => {
    const sharing = { screen: true, tracks: { screen: video() } };
    const { rerenderWith } = view(state(0, { local: person("me", sharing), participants: [person("x", { name: "You" })] }));
    rerenderWith(state(0, { local: person("me", sharing), participants: [person("x", { name: "You", ...sharing })] }));
    const nameOn = (id: string) => screen.getAllByTestId("group-call-tile").find((t) => t.dataset.kind === "screen" && t.dataset.identity === id);
    expect(nameOn("x")).toHaveTextContent(/^You's screen$/);
    expect(nameOn("me")).toHaveTextContent(/^Your screen$/);
  });

  // Laid out between the name row, the faces and the controls, a 1920 × 1080 screen had 60% of a 1280 × 800 window and
  // 22% of a phone's (measured in Chromium against the viewport): fitted to the window, 90% and 26%.
  it("fills the whole window edge to edge, fitted whole, with the faces drawn over it, on a phone too", () => {
    const { rerenderWith } = view(state(0, { participants: [person("ana", { screen: true, tracks: { screen: video() } }), person("bo")] }));
    const stage = screen.getByTestId("group-call-stage");
    // Behind the name row, which stays in the flow; the faces over it let a tap through to that row but take their own.
    expect(stage).toHaveClass("absolute", "inset-0", "-z-10");
    expect(screen.getByTestId("group-call-faces")).toHaveClass("absolute", "inset-0", "z-10", "pointer-events-none");
    expect(screen.getByTestId("group-call-side")).toHaveClass("pointer-events-auto");
    expect(within(stage).getAllByTestId("group-call-tile")).toHaveLength(1);
    const main = within(stage).getByTestId("group-call-tile");
    expect(main).not.toHaveClass("rounded-xl");
    expect(main.querySelector("video")).toHaveClass("absolute", "inset-0", "w-full", "h-full", "object-contain");
    expect(stage.contains(screen.getByTestId("group-call-side"))).toBe(false);
    // A phone's whole window is the whole screen while a screen is shown, not a sheet 24 px under its top.
    const callWindow = screen.getByTestId("group-call");
    expect(callWindow).toHaveClass("fixed", "inset-0");
    expect(callWindow.className).not.toMatch(/max-md:top-/);
    // So the name row and the faces start below an installed app's status bar.
    expect(screen.getByTestId("group-call-top")).toHaveClass("pt-[calc(1.5rem+env(safe-area-inset-top))]");
    expect(screen.getByTestId("group-call-top")).not.toHaveClass("pt-6");
    expect(screen.getByTestId("group-call-faces")).toHaveClass("pt-[calc(3.5rem+env(safe-area-inset-top))]");
    // The faces alone keep the sheet.
    rerenderWith(state(2));
    expect(screen.getByTestId("group-call")).toHaveClass("max-md:top-6");
    expect(screen.getByTestId("group-call-top")).toHaveClass("pt-6");
  });

  // Over the picture in the theme's colours the ⓘ and its words were 2.3:1 on black in the light theme.
  it("draws the name row's ⓘ and its words over the picture in white, and in the theme's colours over the faces alone", () => {
    const { rerenderWith } = view(state(0, { participants: [person("ana", { screen: true, tracks: { screen: video() } })] }));
    act(() => screen.getByTestId("group-call-info").click());
    // On a black backing, as its words: white alone was 1.0:1 over a white shared screen. Open, white too: the accent
    // it takes elsewhere was 3.2:1 on black in the light theme. Under the mouse too: its accent was 1.06 to 1.3:1 there.
    expect(screen.getByTestId("group-call-info")).toHaveClass("bg-black/70", "text-white", "hover:bg-black/80", "hover:text-white", "aria-expanded:text-white");
    expect(screen.getByTestId("group-call-info-text")).toHaveClass("bg-black/70", "text-white");
    expect(screen.getByTestId("group-call-info-text")).not.toHaveClass("text-text-secondary");
    // The group's name too: white on a white shared screen was 1.0:1.
    expect(screen.getByTestId("group-call-name")).toHaveClass("bg-black/70", "text-white");
    rerenderWith(state(2));
    expect(screen.getByTestId("group-call-name")).not.toHaveClass("bg-black/70");
    expect(screen.getByTestId("group-call-name")).toHaveClass("text-text-primary");
    expect(screen.getByTestId("group-call-info")).not.toHaveClass("bg-black/70");
    expect(screen.getByTestId("group-call-info")).not.toHaveClass("text-white");
    expect(screen.getByTestId("group-call-info-text")).toHaveClass("text-text-secondary");
    expect(screen.getByTestId("group-call-info-text")).not.toHaveClass("bg-black/70");
  });

  // White at 10% under white icons was invisible over a bright shared screen, which reaches under the Small window
  // button and the controls once it fills the window: a white document left only Hang up and a red mic or camera.
  it("draws the controls and the Small window button over the picture on a black backing, and in the theme's colours over the faces alone", () => {
    const call = state(0, { local: person("me", { camera: true, tracks: { camera: video() } }), participants: [person("ana", { screen: true, tracks: { screen: video() } })] });
    const { rerenderWith } = view(call, { devices: devicesWith(null) });
    const buttons = () => ["group-call-minimize", "group-call-mic", "group-call-camera", "call-devices", "group-call-screen"].map((id) => screen.getByTestId(id));
    for (const button of buttons()) {
      expect(button).toHaveClass("bg-black/70", "text-white", "hover:bg-black/80");
      expect(button).not.toHaveClass("bg-white/10");
    }
    rerenderWith({ ...call, participants: [person("ana")] });
    for (const button of buttons()) {
      expect(button).toHaveClass("bg-surface-hover", "text-text-primary", "hover:bg-border-bright");
      expect(button).not.toHaveClass("bg-black/70", "text-white");
    }
  });

  // The small window, and the call pinned beside the chat, show the same shared screen under the same buttons.
  it.each([[false, "small window"], [true, "pinned beside the chat"]])("draws them on a black backing in the small window too (pinned %s: %s)", (pinned) => {
    if (!pinned) localStorage.setItem("ghostly_group_call_mini", "1");
    const call = state(0, { local: person("me", { camera: true, tracks: { camera: video() } }), participants: [person("ana", { screen: true, tracks: { screen: video() } })] });
    const { rerenderWith } = view(call, { devices: devicesWith(null), pinned });
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    for (const id of ["group-call-minimize", "group-call-mic", "group-call-camera", "call-devices", "group-call-screen"]) {
      expect(screen.getByTestId(id)).toHaveClass("bg-black/70", "text-white", "hover:bg-black/80");
      expect(screen.getByTestId(id)).not.toHaveClass("bg-white/10");
    }
    // A turned-off microphone there is on the danger fill too, as in the whole window.
    rerenderWith({ ...call, local: person("me", { mic: false, camera: true, tracks: { camera: video() } }) });
    expect(screen.getByTestId("group-call-mic")).toHaveClass("bg-danger-fill", "text-white", "ring-white");
    expect(screen.getByTestId("group-call-mic")).not.toHaveClass("bg-danger/30");
  });

  // The danger red on its own tint was 2.0:1 over a white shared screen, and a red icon on the black chip under 2:1:
  // an off one takes the danger fill, ringed in white to stay apart from Leave's same fill.
  it("draws a turned-off microphone or camera over the picture on the danger fill, and as before over the faces alone", () => {
    const sharing = { participants: [person("ana", { screen: true, tracks: { screen: video() } })] };
    const { rerenderWith } = view(state(0, { ...sharing, local: person("me", { mic: false, camera: false }) }), { devices: devicesWith(null) });
    for (const id of ["group-call-mic", "group-call-camera"]) {
      expect(screen.getByTestId(id)).toHaveClass("bg-danger-fill", "text-white", "ring-2", "ring-inset", "ring-white");
      expect(screen.getByTestId(id)).not.toHaveClass("bg-danger/30");
    }
    expect(screen.getByTestId("group-call-leave")).not.toHaveClass("ring-white");
    rerenderWith(state(1, { local: person("me", { mic: false, camera: false }) }));
    for (const id of ["group-call-mic", "group-call-camera"]) {
      expect(screen.getByTestId(id)).toHaveClass("bg-danger/30", "text-danger");
      expect(screen.getByTestId(id)).not.toHaveClass("bg-danger-fill");
    }
  });

  it("draws the ⓘ beside the controls over the picture on a black chip too", () => {
    const held = { mic: true, camera: false, screen: false };
    const sharing = { participants: [person("ana", { screen: true, tracks: { screen: video() } })] };
    const { rerenderWith } = view(state(0, { ...sharing, local: person("me", { mic: false, byAdmin: held }) }));
    expect(screen.getByTestId("group-call-by-admin-info")).toHaveClass("bg-black/70", "text-white", "hover:text-white", "aria-expanded:text-white");
    rerenderWith(state(1, { local: person("me", { mic: false, byAdmin: held }) }));
    expect(screen.getByTestId("group-call-by-admin-info")).not.toHaveClass("bg-black/70");
  });

  it("plays a screen's sound beside its sharer's voice, and says on your own screen when it went without its sound", () => {
    const sound = new FakeTrack("audio") as unknown as MediaStreamTrack;
    const { rerenderWith } = view(state(0, {
      local: person("me", { screen: true, screenSound: false, tracks: { screen: video() } }),
      participants: [person("ana", { tracks: { audio: new FakeTrack("audio") as unknown as MediaStreamTrack, screenAudio: sound } })],
    }));
    expect(screen.getAllByTestId("group-call-audio")).toHaveLength(1);
    expect(screen.getAllByTestId("group-call-screen-audio")).toHaveLength(1);
    const mine = within(screen.getByTestId("group-call-stage")).getAllByTestId("group-call-tile")[0];
    expect(within(mine).getByTestId("group-call-screen-sound")).toHaveTextContent("Shared without sound");

    // with its sound, your tile says it goes out too
    rerenderWith(state(0, { local: person("me", { screen: true, screenSound: true, tracks: { screen: video() } }), participants: [person("ana")] }));
    expect(screen.getByTestId("group-call-screen-sound")).toHaveTextContent("Sharing its sound");
    expect(screen.queryByTestId("group-call-screen-audio")).toBeNull();
  });

  it("says nothing of the sound on someone else's screen: only you are told what you send", () => {
    view(state(0, { participants: [person("ana", { screen: true, screenSound: false, tracks: { screen: video() } })] }));
    expect(screen.getByTestId("group-call-stage")).toHaveTextContent("Ana's screen");
    expect(screen.queryByTestId("group-call-screen-sound")).toBeNull();
  });

  it("two at once: the latest wins and the other is a tile; when it stops, the other is back", () => {
    const sharing = (who: string[]) => state(0, { participants: ["ana", "bo"].map((id) => person(id, who.includes(id) ? { screen: true, tracks: { screen: video() } } : {})) });
    const main = () => within(screen.getByTestId("group-call-stage")).getAllByTestId("group-call-tile")[0];
    const sideScreens = () => within(screen.getByTestId("group-call-side")).getAllByTestId("group-call-tile").filter((t) => t.dataset.kind === "screen").map((t) => t.dataset.identity);

    // Bo starts after Ana, though Bo comes later in the list either way: the order is when they started.
    const { rerenderWith } = view(sharing(["bo"]));
    expect(main()).toHaveAttribute("data-identity", "bo");
    rerenderWith(sharing(["ana", "bo"]));
    expect(main()).toHaveAttribute("data-identity", "ana");
    expect(sideScreens()).toEqual(["bo"]);

    rerenderWith(sharing(["bo"]));
    expect(main()).toHaveAttribute("data-identity", "bo");
    expect(sideScreens()).toEqual([]);

    rerenderWith(sharing([]));
    expect(screen.getByTestId("group-call-grid")).toBeInTheDocument();
  });

  it("two at once: the one picked on the side is shown large, and stays so while others start and stop", async () => {
    const sharing = (who: string[]) => state(0, { participants: ["ana", "bo", "cy"].map((id) => person(id, who.includes(id) ? { screen: true, tracks: { screen: video() } } : {})) });
    const main = () => within(screen.getByTestId("group-call-stage")).getAllByTestId("group-call-tile")[0];
    const show = (id: string) => within(screen.getByTestId("group-call-side")).getAllByTestId("group-call-show-screen").find((b) => b.dataset.identity === id)!;
    const { user, rerenderWith } = view(sharing(["ana"]));
    rerenderWith(sharing(["ana", "bo"]));
    expect(main()).toHaveAttribute("data-identity", "bo");

    // Ana's screen, picked by keyboard: it is large, Bo's is the side's, and the focus is on Bo's to switch back.
    show("ana").focus();
    // The name sits in its own direction, between FSI and PDI.
    expect(show("ana")).toHaveAccessibleName(`Show ${String.fromCodePoint(0x2068)}Ana${String.fromCodePoint(0x2069)}'s screen large`);
    await user.keyboard("{Enter}");
    expect(main()).toHaveAttribute("data-identity", "ana");
    expect(show("bo")).toHaveFocus();

    // Cy starts sharing: Ana's stays large. Bo stops: still Ana's.
    rerenderWith(sharing(["ana", "bo", "cy"]));
    expect(main()).toHaveAttribute("data-identity", "ana");
    rerenderWith(sharing(["ana", "cy"]));
    expect(main()).toHaveAttribute("data-identity", "ana");

    // Ana stops: the latest left (Cy) is large, and the pick is gone: Ana sharing again, then Bo, each is large in turn.
    rerenderWith(sharing(["cy"]));
    expect(main()).toHaveAttribute("data-identity", "cy");
    rerenderWith(sharing(["cy", "ana"]));
    expect(main()).toHaveAttribute("data-identity", "ana");
    rerenderWith(sharing(["cy", "ana", "bo"]));
    expect(main()).toHaveAttribute("data-identity", "bo");

    await user.click(show("cy"));
    expect(main()).toHaveAttribute("data-identity", "cy");
    expect(await axeViolations(screen.getByTestId("group-call"))).toEqual([]);
  });

  it("names your own screen on the side as yours, not by the word You", () => {
    const shares = { screen: true, tracks: { screen: video() } };
    view(state(0, { local: person("me", shares), participants: [person("ana", shares)] }));
    expect(within(screen.getByTestId("group-call-stage")).getAllByTestId("group-call-tile")[0]).toHaveAttribute("data-identity", "ana");
    expect(within(screen.getByTestId("group-call-side")).getByTestId("group-call-show-screen")).toHaveAccessibleName("Show your screen large");
  });
});

describe("the tiles on a phone's safe areas", () => {
  /** The declarations the stylesheet gives `.call-tiles`, in and out of a phone's media block. */
  const tileRules = () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    return [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter(([, selector]) => /^\s*\.call-tiles\s*$/.test(selector)).map(([, , body]) => body.trim());
  };

  it.each([
    ["the grid", state(2)],
    ["the faces over a shared screen", state(0, { participants: [person("ana", { screen: true, tracks: { screen: video() } })] })],
  ])("%s keeps clear of the notch on either side and of the controls over a home bar", (_, call) => {
    view(call);
    const area = call.participants.some((p) => p.screen) ? screen.getByTestId("group-call-faces") : screen.getByTestId("group-call-grid");
    expect(area).toHaveClass("call-tiles");
    const rules = tileRules();
    // On its side the notch is on the left or the right: the tiles start 1rem past it.
    expect(rules).toContainEqual(expect.stringMatching(/padding-left:\s*calc\(1rem \+ env\(safe-area-inset-left\)\)/));
    expect(rules).toContainEqual(expect.stringMatching(/padding-right:\s*calc\(1rem \+ env\(safe-area-inset-right\)\)/));
    // Upright, the controls end 2.5rem + 72 px over the home bar: the tiles end 1rem above them.
    expect(rules).toContainEqual(expect.stringMatching(/padding-bottom:\s*calc\(2\.5rem \+ 72px \+ 1rem \+ env\(safe-area-inset-bottom\)\)/));
  });
});

describe("the group call window", () => {
  it("has mic, camera, share screen and leave, named for what they do next", async () => {
    const { user, handlers, rerenderWith } = view(state(2));
    expect(screen.getByTestId("group-call-mic")).toHaveAccessibleName("Mute");
    expect(screen.getByTestId("group-call-camera")).toHaveAccessibleName("Turn camera on");
    expect(screen.getByTestId("group-call-screen")).toHaveAccessibleName("Share screen");
    expect(screen.getByTestId("group-call-leave")).toHaveAccessibleName("Leave call");

    await user.click(screen.getByTestId("group-call-mic"));
    await user.click(screen.getByTestId("group-call-camera"));
    await user.click(screen.getByTestId("group-call-screen"));
    await user.click(screen.getByTestId("group-call-leave"));
    expect([handlers.onToggleMic, handlers.onToggleCamera, handlers.onToggleScreen, handlers.onLeave].map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1]);

    rerenderWith(state(2, { local: person("me", { mic: false, camera: true, screen: true, tracks: { camera: video(), screen: video() } }) }));
    expect(screen.getByTestId("group-call-mic")).toHaveAccessibleName("Unmute");
    expect(screen.getByTestId("group-call-camera")).toHaveAccessibleName("Turn camera off");
    expect(screen.getByTestId("group-call-screen")).toHaveAccessibleName("Stop sharing");
  });

  it("has no share button where no screen can be captured", () => {
    view(state(1), { canShareScreen: false });
    expect(screen.queryByTestId("group-call-screen")).toBeNull();
  });

  it("is a modal dialog named for the group, with the details behind its ⓘ", async () => {
    const { user } = view(state(1));
    expect(screen.getByRole("dialog", { name: "Community" })).toBe(screen.getByTestId("group-call"));
    expect(screen.queryByTestId("group-call-info-text")).toBeNull();
    await user.click(screen.getByTestId("group-call-info"));
    expect(screen.getByTestId("group-call-info-text")).toHaveTextContent("It goes through the group's node.");
    expect(await axeViolations(screen.getByTestId("group-call"))).toEqual([]);
  });

  it("takes a tap on its ⓘ in 40 px, 44 on a touch screen, as every ⓘ (InfoButton) does, not on the 20 px mark alone", () => {
    view(state(1));
    // happy-dom lays nothing out: the hit area is the ::before grown past the mark, on a touch screen (a phone, on its side
    // too, or a tablet) 16 px up and 8 down (the tiles start 8 px under it); e2e/web/group-call-targets-phone.spec.ts
    // measures it. Its sides are in InfoButton's own `touch:` variant, so they win over its 44 px inset.
    expect(screen.getByTestId("group-call-info")).toHaveClass("relative", "before:absolute", "before:-inset-2.5", "touch:before:-inset-3", "touch:before:-top-4", "touch:before:-bottom-2");
    // Its 12 px grown side ends at the Small window button (16 + 44 px) when a long name pushes it to the row's edge.
    expect(screen.getByTestId("group-call-info").parentElement).toHaveClass("touch:gap-3", "touch:px-[72px]");
  });

  it("rides in a small window away from the group, showing who speaks, and goes back to it", async () => {
    const onReturnToChat = vi.fn();
    const { user } = view(state(0, { participants: [person("ana"), person("bo")], activeSpeaker: "bo" }), { pinned: true, onReturnToChat });
    const window = screen.getByTestId("group-call");
    expect(window).toHaveAttribute("data-mini", "true");
    expect(window).not.toHaveAttribute("role");
    expect(tiles().map((t) => t.dataset.identity)).toEqual(["bo"]);
    expect(screen.getByTestId("group-call-leave")).toBeInTheDocument();
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(onReturnToChat).toHaveBeenCalledOnce();
  });

  it.each([[false, "whole screen"], [true, "small window"]])("gives the focus back to what opened it when the call is left (pinned %s: %s)", async (pinned) => {
    function Host() {
      const [on, setOn] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOn(true)}>Join call</button>
          {on && <GroupCallView call={state(2)} groupName="Community" canShareScreen pinned={pinned}
            onToggleMic={vi.fn()} onToggleCamera={vi.fn()} onToggleScreen={vi.fn()} onLeave={() => setOn(false)} />}
        </>
      );
    }
    const { user } = renderApp(<Host />);
    const join = screen.getByRole("button", { name: "Join call" });
    await user.click(join);
    if (!pinned) expect(screen.getByTestId("group-call")).toHaveFocus();
    screen.getByTestId("group-call-leave").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("group-call")).toBeNull();
    expect(join).toHaveFocus();
  });

  it("shrinks into the small window by its button, which shows the shared screen, and grows back", async () => {
    const { user } = view(state(0, { participants: [person("ana", { screen: true, tracks: { screen: video() } }), person("bo")], activeSpeaker: "bo" }));
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    expect(tiles().map((t) => [t.dataset.identity, t.dataset.kind])).toEqual([["ana", "screen"]]);
    await user.click(screen.getByTestId("group-call-minimize"));
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "false");
  });
});

describe("muted by the group's admin (WISP 602 § Moderation)", () => {
  const byAdmin = (over: Partial<NonNullable<GroupCallParticipant["byAdmin"]>>) => ({ mic: false, camera: false, screen: false, ...over });

  it("marks another member's tile as muted by the admin, by name, apart from a member who muted themselves", () => {
    view(state(0, { participants: [person("ana", { mic: false, byAdmin: byAdmin({ mic: true }) }), person("bo", { mic: false })] }));
    const byId = (id: string) => tiles().find((t) => t.dataset.identity === id)!;
    const ana = within(byId("ana")).getByTestId("group-call-muted");
    expect(ana).toHaveAccessibleName("Muted by the admin");
    expect(ana).toHaveAttribute("data-by-admin", "true");
    expect(within(byId("bo")).getByTestId("group-call-muted")).toHaveAccessibleName("Muted");
    expect(within(byId("bo")).getByTestId("group-call-muted")).toHaveAttribute("data-by-admin", "false");
  });

  it("keeps your mic, camera and screen off while taken, each saying why, with the details behind an ⓘ", async () => {
    const { user, handlers } = view(state(1, { local: person("me", { mic: false, byAdmin: byAdmin({ mic: true, camera: true, screen: true }) }) }));
    const mic = screen.getByTestId("group-call-mic");
    expect(mic).toHaveAccessibleName("Muted by the admin");
    expect(mic).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("group-call-camera")).toHaveAccessibleName("Turned off by the admin");
    expect(screen.getByTestId("group-call-screen")).toHaveAccessibleName("Turned off by the admin");
    await user.click(mic);
    await user.click(screen.getByTestId("group-call-camera"));
    await user.click(screen.getByTestId("group-call-screen"));
    expect([handlers.onToggleMic, handlers.onToggleCamera, handlers.onToggleScreen].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    // Your own tile says it too.
    expect(within(tiles()[0]).getByTestId("group-call-muted")).toHaveAccessibleName("Muted by the admin");

    expect(screen.queryByTestId("group-call-by-admin-text")).toBeNull();
    await user.click(screen.getByTestId("group-call-by-admin-info"));
    expect(screen.getByTestId("group-call-by-admin-text")).toHaveTextContent("You can turn it on again once they allow it.");
    expect(await axeViolations(screen.getByTestId("group-call"))).toEqual([]);
  });

  it("given back, the mic is yours again: named Unmute and pressed through, with no ⓘ", async () => {
    const { user, handlers } = view(state(1, { local: person("me", { mic: false, byAdmin: byAdmin({}) }) }));
    expect(screen.getByTestId("group-call-mic")).toHaveAccessibleName("Unmute");
    expect(screen.getByTestId("group-call-mic")).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByTestId("group-call-by-admin-info")).toBeNull();
    await user.click(screen.getByTestId("group-call-mic"));
    expect(handlers.onToggleMic).toHaveBeenCalledTimes(1);
  });
});

describe("what a screen reader hears", () => {
  it("says Connected once in the room, then who joins and leaves, several in one line, and not who speaks or mutes", () => {
    const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
    const draw = (call: GroupCallState, connected: boolean) => <GroupCallView call={call} groupName="Community" connected={connected} {...handlers} />;
    const people = (...ids: string[]) => ids.map((id) => person(id));
    const { rerender } = renderApp(draw(state(0), false));
    const news = () => [...screen.getByRole("status").querySelectorAll("p")].map((p) => p.textContent);
    expect(news()).toEqual([]);

    // The people already there when you get in are not read out one by one.
    rerender(draw(state(0, { participants: people("ana", "bo") }), true));
    expect(news()).toEqual(["Connected"]);

    rerender(draw(state(0, { participants: people("ana", "bo", "cy") }), true));
    expect(news()).toEqual(["Cy joined"]);

    rerender(draw(state(0, { participants: [person("ana", { mic: false }), person("bo", { speaking: true }), person("cy")], activeSpeaker: "bo", local: person("me", { mic: false }) }), true));
    expect(news()).toEqual(["Cy joined"]);

    rerender(draw(state(0, { participants: people("cy", "dee", "eli") }), true));
    expect(news()).toEqual(["Dee, Eli joined", "Ana, Bo left"]);

    rerender(draw(state(0, { participants: people("dee") }), true));
    expect(news()).toEqual(["Cy, Eli left"]);
  });
});

describe("a mic, camera or screen that did not come on", () => {
  const refused = (name: string) => Object.assign(new Error("Permission denied"), { name });
  const micRefused = (): GroupCallError => ({ action: "mic", message: "Permission denied", cause: refused("NotAllowedError") });
  const withError = (error: GroupCallError | null, props: Partial<Parameters<typeof GroupCallView>[0]> = {}, language?: "pt") => {
    const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
    const draw = (next: GroupCallError | null) => <GroupCallView call={state(2, { local: person("me", { mic: false }) })} groupName="Community" canShareScreen {...handlers} {...props} error={next} />;
    const result = renderApp(draw(error), language && { language });
    return { ...result, setError: (next: GroupCallError | null) => result.rerender(draw(next)) };
  };

  it("says a mic refused at the join as an alert, with where to allow it", async () => {
    withError(micRefused());
    const alert = screen.getByRole("alert");
    expect(alert).toBe(screen.getByTestId("group-call-error"));
    expect(alert).toHaveTextContent("No access to the micAllow access in your browser or system settings.");
    expect(screen.getByRole("dialog", { name: "Community" })).toContainElement(alert);
    expect(await axeViolations(screen.getByTestId("group-call"))).toEqual([]);
  });

  it("says a camera not found, and a screen share refused or not supported, in the 1:1 call's words", () => {
    const { setError } = withError({ action: "camera", message: "Requested device not found", cause: refused("NotFoundError") });
    expect(screen.getByRole("alert")).toHaveTextContent("No camera found, so video is offConnect one, or close the app using it.");
    setError({ action: "screen", message: "Screen sharing is blocked. Allow screen recording for this app in your system's privacy settings.", cause: refused("NotAllowedError") });
    expect(screen.getByRole("alert")).toHaveTextContent("Screen sharing is blocked. Allow screen recording for this app in your system's privacy settings.");
    setError({ action: "screen", message: "Screen sharing is not available here" });
    expect(screen.getByRole("alert")).toHaveTextContent(/^Screen sharing is not available here$/);
  });

  it("says one it does not know as it came, and in the small window too", () => {
    withError({ action: "mic", message: "could not publish the track", cause: new Error("could not publish the track") }, { pinned: true });
    expect(screen.getByTestId("group-call")).toHaveAttribute("data-mini", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(/^could not publish the track$/);
  });

  it("draws only its title in the small window, beside the corner button, and still says where to allow it", () => {
    withError(micRefused(), { pinned: true });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("No access to the mic Allow access in your browser or system settings.");
    // Centred over the whole width with its next step, it began above a phone's 190 × 136 window and the corner button covered it.
    expect(alert).toHaveClass("call-group-error");
    expect(within(alert).getByText("No access to the mic")).not.toHaveClass("sr-only");
    expect(within(alert).getByText("Allow access in your browser or system settings.", { exact: false })).toHaveClass("sr-only");
  });

  it("is said in the app's language", () => {
    withError(micRefused(), {}, "pt");
    expect(screen.getByRole("alert")).toHaveTextContent("Sem acesso ao microfonePermita o acesso nos ajustes do navegador ou do sistema.");
  });

  it("goes after a few seconds, is said anew at the next failed try, and goes when a try works", () => {
    vi.useFakeTimers();
    try {
      const { setError } = withError(micRefused());
      const first = screen.getByRole("alert");
      act(() => { vi.advanceTimersByTime(7900); });
      expect(screen.getByRole("alert")).toBe(first);
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.queryByRole("alert")).toBeNull();

      // Pressed again, refused again: the same words, a new alert a screen reader says.
      setError(micRefused());
      const again = screen.getByRole("alert");
      expect(again).toHaveTextContent("No access to the mic");
      setError(micRefused());
      expect(screen.getByRole("alert")).not.toBe(again);

      setError(null);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // The Android app said "Allow … in Android's settings" with no way there, as the 1:1 call's notice offers: once
  // Android no longer asks ("Don't allow" twice), only its settings allow the microphone again.
  it("in the Android app, opens the app's page in Android's settings, as the 1:1 call does", async () => {
    const agent = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Linux; Android 15; sdk_gphone64_x86_64) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36", configurable: true });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      const { user } = withError(micRefused());
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent("No access to the micAllow the microphone (and camera) in Android's settings for Ghostly.");
      await user.click(within(alert).getByRole("button", { name: "Open settings" }));
      expect(tauri.invoke).toHaveBeenCalledWith("open_app_settings");
      expect(await axeViolations(screen.getByTestId("group-call"))).toEqual([]);
    } finally {
      Object.defineProperty(navigator, "userAgent", { value: agent, configurable: true });
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });

  it("offers no Open settings in a browser", () => {
    withError(micRefused());
    expect(within(screen.getByRole("alert")).queryByRole("button")).toBeNull();
  });

  it("says nothing for a failed join: the call's button says that one", () => {
    withError({ action: "join", message: "could not connect" });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/** The call's devices as `useCallDevices` gives them, with `notice` up. */
function devicesWith(notice: DeviceNotice | null): CallDevices {
  return {
    list: EMPTY_DEVICES, current: { audioinput: "", videoinput: "", audiooutput: "" }, speaker: undefined, speakers: false,
    choose: vi.fn(), notice, dismiss: vi.fn(), switchBack: vi.fn(), hold: vi.fn(),
  };
}

// A headset that drops mid-call switches the sound to the default: the group call says so, as the 1:1 does.
describe("the group call's device notice", () => {
  it("says a lost device in a status the screen reader reads, and closes by its ×", async () => {
    const devices = devicesWith({ kind: "audioinput", type: "lost", name: "Headset" });
    const { user } = view(state(1), { devices });
    const notice = screen.getByTestId("call-device-notice");
    expect(notice).toHaveAttribute("role", "status");
    expect(within(screen.getByTestId("group-call")).getByTestId("call-device-notice")).toBe(notice);
    expect(notice).toHaveTextContent("Headset");
    await user.click(within(notice).getByRole("button", { name: "Close" }));
    expect(devices.dismiss).toHaveBeenCalledOnce();
  });

  it("offers Switch back when the chosen device is back, its time held while the focus is on it", async () => {
    const devices = devicesWith({ kind: "audioinput", type: "back", name: "Headset", id: "h1" });
    const { user } = view(state(1), { devices });
    await user.click(screen.getByTestId("call-device-switch-back"));
    expect(devices.switchBack).toHaveBeenCalledOnce();
    expect(devices.hold).toHaveBeenLastCalledWith(true);
  });

  it("gives the focus to Devices when it goes with the focus on Switch back", () => {
    const devices = devicesWith({ kind: "audioinput", type: "back", name: "Headset", id: "h1" });
    const { rerender } = view(state(1), { devices });
    act(() => screen.getByTestId("call-device-switch-back").focus());
    const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
    rerender(<GroupCallView call={state(1)} groupName="Community" {...handlers} devices={{ ...devices, notice: null }} />);
    expect(screen.queryByTestId("call-device-notice")).toBeNull();
    expect(screen.getByTestId("call-devices")).toHaveFocus();
  });

  it("is not drawn in the small window, which has no room for it", () => {
    view(state(1), { devices: devicesWith({ kind: "audioinput", type: "lost", name: "Headset" }), pinned: true });
    expect(screen.queryByTestId("call-device-notice")).toBeNull();
  });

  // Both sit over the controls at the same place: drawn together, each covered the other's words (the only camera
  // unplugged, then turned on again within the notice's 10 s). As in the 1:1 call, the notice waits for the error.
  it("waits while the window's error line is shown, and comes back once it goes", () => {
    vi.useFakeTimers();
    try {
      const devices = devicesWith({ kind: "videoinput", type: "gone", name: "USB Webcam" });
      const handlers = { onToggleMic: vi.fn(), onToggleCamera: vi.fn(), onToggleScreen: vi.fn(), onLeave: vi.fn() };
      const draw = (error: GroupCallError | null) => <GroupCallView call={state(1)} groupName="Community" {...handlers} devices={devices} error={error} />;
      const { rerender } = renderApp(draw(null));
      expect(screen.getByTestId("call-device-notice")).toHaveTextContent("USB Webcam");

      rerender(draw({ action: "camera", message: "Requested device not found", cause: Object.assign(new Error("Requested device not found"), { name: "NotFoundError" }) }));
      expect(screen.getByTestId("group-call-error")).toHaveTextContent("No camera found, so video is off");
      expect(screen.queryByTestId("call-device-notice")).toBeNull();

      act(() => { vi.advanceTimersByTime(8100); });
      expect(screen.queryByTestId("group-call-error")).toBeNull();
      expect(screen.getByTestId("call-device-notice")).toHaveTextContent("USB Webcam");
    } finally {
      vi.useRealTimers();
    }
  });
});
