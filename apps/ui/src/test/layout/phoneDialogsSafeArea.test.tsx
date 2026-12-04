// covers: app.mobile-layout, profiles.delete, delivery.hold.enable, app.tech-info, services.paired.negotiate
import "fake-indexeddb/auto";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatHoldDialog } from "../../components/ChatHoldDialog";
import { ChatServicesDialog } from "../../components/ChatServicesDialog";
import type { PeerLinkState } from "../../lib/platform";
import { registryKey } from "../../lib/profiles";
import { saveSession } from "../../lib/storage";
import { Chat } from "../../pages/Chat";
import { Profile } from "../../pages/Profile";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Delete profile, Hold messages (the chat's hold), Shared services and Tech Info are panels in a layer over the
 * whole screen, centred. Their layer was padded 16px all round: on a phone with a notch the panel reached under it and
 * under the home bar (320x568 held upright, every phone on its side), and Tech Info, 80% of the screen tall, under the
 * notch of a small one. Their layer is padded as Set status' is (StatusPicker.tsx): at least the safe area, less at the
 * bottom while the keyboard is up, and the panel no taller than what is left. Their buttons, 38-40px tall, are 44px on
 * a phone, as Set status' are; the profile's trash, 40px, takes a 44px tap there (`.tap-target`, index.css).
 * happy-dom lays nothing out: this reads the classes. The real proof is a phone's screenshots.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const SAFE = [
  "pt-[max(0.75rem,env(safe-area-inset-top))]",
  "pb-[max(0.75rem,env(safe-area-inset-bottom))]",
  "pl-[max(0.75rem,env(safe-area-inset-left))]",
  "pr-[max(0.75rem,env(safe-area-inset-right))]",
  "[[data-keyboard=true]_&]:pb-2",
];

function expectSafeLayer(dialog: HTMLElement) {
  const layer = dialog.parentElement!;
  expect(layer).toHaveClass("fixed", "inset-0", ...SAFE);
  expect(layer).not.toHaveClass("p-4");
  // No taller than the layer leaves it: the notch and the home bar stay clear however long it is.
  expect(dialog.className).toMatch(/(^|\s)max-h-(full|\[min\([^\]]*,100%\)\])(\s|$)/);
}

const PEER = "peer".padEnd(52, "p");

describe("phone dialogs clear the safe areas and have 44px targets", () => {
  afterEach(() => { fakeEngine.features = { ...fakeEngine.features, profiles: false }; });

  it("Delete profile: its layer clears the safe areas, and its trash and buttons are 44px on a phone", async () => {
    fakeEngine.features = { ...fakeEngine.features, profiles: true };
    localStorage.setItem(registryKey(), JSON.stringify({
      version: 1, active: "",
      profiles: [{ id: "", name: "Personal", createdAt: 0 }, { id: "abcdefghij", name: "Work", createdAt: 1 }],
    }));
    const { user } = renderApp(<Profile />, { language: "en" });
    const trash = await screen.findByTestId("profile-delete");
    expect(trash).toHaveClass("tap-target", "w-10", "h-10");

    await user.click(trash);
    const dialog = await screen.findByTestId("delete-profile");
    expectSafeLayer(dialog);
    for (const name of ["Download a backup first", "Cancel", "Delete"]) {
      expect(within(dialog).getByRole("button", { name })).toHaveClass("min-h-10", "max-md:min-h-11");
    }
    await user.click(within(dialog).getByRole("button", { name: "Download a backup first" }));
    expect(within(dialog).getByRole("button", { name: "Save" })).toHaveClass("max-md:min-h-11");
  });

  it("Hold messages: its layer clears the safe areas, and Cancel and Save are 44px on a phone", () => {
    renderApp(<ChatHoldDialog peer={{} as PeerLinkState} name="Ana" onSave={vi.fn()} onClose={vi.fn()} />);
    const dialog = screen.getByTestId("chat-hold");
    expectSafeLayer(dialog);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveClass("max-md:min-h-11");
    expect(screen.getByTestId("chat-hold-save")).toHaveClass("max-md:min-h-11");
  });

  it("Shared services: its layer clears the safe areas, and Open and Done are 44px on a phone", async () => {
    fakeEngine.features = { ...fakeEngine.features, openServices: true };
    try {
      fakeEngine.update({ links: [linkView({ peerServices: [{ id: "album", type: "http", name: "Album" }] })] });
      renderApp(<ChatServicesDialog peerPubKey="peer" name="Ana" onClose={() => {}} />);
      const dialog = screen.getByTestId("chat-services");
      expectSafeLayer(dialog);
      expect(await screen.findByTestId("chat-service-open")).toHaveClass("max-md:min-h-11");
      expect(within(dialog).getByRole("button", { name: "Done" })).toHaveClass("max-md:min-h-11");
    } finally {
      fakeEngine.features = { ...fakeEngine.features, openServices: false };
    }
  });

  it.each(["en", "ar"] as const)("Tech Info: its layer clears the safe areas, and it is no taller than what that leaves (%s)", async (language) => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", label: "Ana", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />, { language });
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: PEER, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(screen.getByTestId("chat-tech-info"));
    const dialog = await waitFor(() => screen.getAllByRole("dialog").find((d) => d.getAttribute("aria-modal") === "true")!);
    expect(dialog).toHaveAttribute("aria-labelledby", "chat-tech-info-title");
    expectSafeLayer(dialog);
    expect(dialog).not.toHaveClass("max-h-[80vh]");
  });
});
