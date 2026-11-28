import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanionStatusView } from "@ghostly/browser/shared/types";
import { Profile } from "../../pages/Profile";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
// covers: devices.companion.app

const PEER_KEY = "B".repeat(43);
const OWN_KEY = "D".repeat(43);

function status(patch: Partial<CompanionStatusView> = {}): CompanionStatusView {
  return {
    enabled: false,
    running: false,
    role: "client",
    deviceId: null,
    deviceKey: null,
    deviceSetSecret: "<hidden>",
    pairingCode: null,
    cliEnrollCommand: null,
    scopes: {},
    scopeCounts: {},
    bufferedDeltas: 0,
    readCursors: {},
    companions: [],
    devices: [],
    ...patch,
  };
}

const paired = (): CompanionStatusView => {
  const peer = { deviceId: "a".repeat(52), key: PEER_KEY, role: "companion" as const, name: "Home Pi", connected: true, peerCursors: {}, ackedCursors: {}, pendingDeltas: 0 };
  return status({ enabled: true, running: true, deviceId: "c".repeat(52), deviceKey: OWN_KEY, cliEnrollCommand: `ghostly companion on --device 'client:${OWN_KEY}:App'`, companions: [peer], devices: [peer] });
};

afterEach(() => {
  localStorage.clear();
  fakeEngine.reset?.();
});

describe("Companion sync keeps the keyboard focus", () => {
  it("Pair companion, the form's Cancel and Save companion, and Confirm revoke never leave it on the page", async () => {
    let current = status();
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => current);
    fakeEngine.on("pairCompanion", () => (current = paired()));
    fakeEngine.on("revokeCompanion", () => (current = { ...paired(), companions: [], devices: [] }));
    const { user } = renderApp(<Profile />);

    // Profile's Pair companion goes as the section it loads takes its place: the code field asked for takes the focus.
    (await screen.findByTestId("companion-open")).focus();
    await user.keyboard("{Enter}");
    const code = await screen.findByTestId("companion-input-code");
    await waitFor(() => expect(code).toHaveFocus());

    await user.click(screen.getByTestId("companion-pair-cancel"));
    expect(screen.queryByTestId("companion-pair-form")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("companion-pair-open")).toHaveFocus());

    await user.keyboard("{Enter}");
    await user.type(screen.getByTestId("companion-input-code"), `ghostly-companion:v1:${"S".repeat(43)}:${PEER_KEY}:companion`);
    await user.click(screen.getByTestId("companion-pair-submit"));
    await screen.findByTestId("companion-peer-row");
    expect(screen.queryByTestId("companion-pair-form")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("companion-pair-open")).toHaveFocus());

    await user.click(screen.getByTestId("companion-revoke"));
    await user.click(screen.getByTestId("companion-revoke-confirm"));
    await waitFor(() => expect(screen.queryByTestId("companion-peer-row")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("companion-pair-open")).toHaveFocus());
  });

  it("the on/off switch is busy, not disabled, while it turns sync on, so the focus stays on it", async () => {
    let finish!: (view: CompanionStatusView) => void;
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => status());
    fakeEngine.on("companionSetEnabled", () => new Promise<CompanionStatusView>((done) => { finish = done; }));
    const { user } = renderApp(<Profile />);

    await user.click(await screen.findByTestId("companion-open"));
    const toggle = await screen.findByTestId("companion-enable-switch");
    await user.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-busy", "true"));
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveFocus();
    finish(status({ enabled: true, running: true }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(toggle).toHaveFocus();
  });
});
