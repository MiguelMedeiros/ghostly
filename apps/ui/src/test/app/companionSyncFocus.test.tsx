import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { encodeCompanionPairingCode } from "@ghostly/browser/engine/companionPeer";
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
    // Its confirm step takes the focus from Save companion, which it replaces.
    await waitFor(() => expect(screen.getByTestId("companion-pair-confirm-submit")).toHaveFocus());
    await user.click(screen.getByTestId("companion-pair-confirm-submit"));
    await screen.findByTestId("companion-peer-row");
    expect(screen.queryByTestId("companion-pair-form")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("companion-pair-open")).toHaveFocus());

    await user.click(screen.getByTestId("companion-revoke"));
    await user.click(screen.getByTestId("companion-revoke-confirm"));
    await waitFor(() => expect(screen.queryByTestId("companion-peer-row")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("companion-pair-open")).toHaveFocus());
  });

  it("Save companion asks before a code replaces the shared secret or brings back a revoked device, and Cancel forgets the code", async () => {
    let current = paired();
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => current);
    fakeEngine.on("pairCompanion", (params) => {
      if (!params.readmitRevoked) throw new Error("companion-revoked-device: This device was revoked here. Pair it again only if it is yours.");
      if (!params.replaceSecret) throw new Error("companion-replaces-secret: This code replaces the shared secret. Your other companions would need to pair again.");
      return (current = paired());
    });
    const { user } = renderApp(<Profile />);
    await user.click(await screen.findByTestId("companion-open"));
    await user.click(await screen.findByTestId("companion-pair-open"));
    // A name with a direction override shows without it.
    const code = encodeCompanionPairingCode({ deviceSetSecret: "S".repeat(43), deviceKey: PEER_KEY, role: "companion", name: "Home\u202e Pi" });
    await user.type(screen.getByTestId("companion-input-code"), code);
    await user.click(screen.getByTestId("companion-pair-submit"));
    expect(await screen.findByTestId("companion-pair-confirm-name")).toHaveTextContent(/^Home Pi$/);

    await user.click(screen.getByTestId("companion-pair-confirm-submit"));
    await waitFor(() => expect(screen.getByTestId("companion-pair-confirm")).toHaveAttribute("data-step", "revoked"));
    expect(screen.queryByTestId("companion-error")).toBeNull();
    await user.click(screen.getByTestId("companion-pair-confirm-submit"));
    await waitFor(() => expect(screen.getByTestId("companion-pair-confirm")).toHaveAttribute("data-step", "secret"));
    await user.click(screen.getByTestId("companion-pair-confirm-submit"));
    await waitFor(() => expect(screen.queryByTestId("companion-pair-form")).toBeNull());
    expect(fakeEngine.callsTo("pairCompanion").map((c) => [c.readmitRevoked ?? false, c.replaceSecret ?? false])).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ]);

    // Cancel, at the confirm and then on the form, leaves no code behind for the next Pair companion.
    await user.click(screen.getByTestId("companion-pair-open"));
    await user.type(screen.getByTestId("companion-input-code"), code);
    await user.click(screen.getByTestId("companion-pair-submit"));
    await user.click(await screen.findByTestId("companion-pair-confirm-cancel"));
    expect(screen.getByTestId("companion-input-code")).toHaveValue(code);
    await user.click(screen.getByTestId("companion-pair-cancel"));
    await user.click(screen.getByTestId("companion-pair-open"));
    expect(screen.getByTestId("companion-input-code")).toHaveValue("");
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(3);
  });

  it("Save companion's confirm names the device a real code carries, for either role, and keeps the fields as asked about", async () => {
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => status());
    const { user } = renderApp(<Profile />);
    await user.click(await screen.findByTestId("companion-open"));
    const field = await screen.findByTestId("companion-input-code");
    const ask = async (code: string) => {
      await user.clear(field);
      await user.type(field, code);
      await user.click(screen.getByTestId("companion-pair-submit"));
      return screen.findByTestId("companion-pair-confirm");
    };
    for (const role of ["companion", "client"] as const) {
      await ask(encodeCompanionPairingCode({ deviceSetSecret: "S".repeat(43), deviceKey: PEER_KEY, role, name: "Home Pi" }));
      expect(screen.getByTestId("companion-pair-confirm-name")).toHaveTextContent(/^Home Pi$/);
      // The answer is for this code: none of the fields changes while it is asked.
      for (const id of ["companion-input-code", "companion-input-secret", "companion-input-name"]) {
        expect(screen.getByTestId(id)).toHaveAttribute("readonly");
      }
      await user.click(screen.getByTestId("companion-pair-confirm-cancel"));
      expect(field).not.toHaveAttribute("readonly");
    }
    // A code with no name, and a bare key, ask without one.
    for (const code of [encodeCompanionPairingCode({ deviceSetSecret: "S".repeat(43), deviceKey: PEER_KEY, role: "companion" }), PEER_KEY]) {
      const confirm = await ask(code);
      expect(screen.queryByTestId("companion-pair-confirm-name")).toBeNull();
      expect(confirm).toHaveTextContent("Pair this companion?");
      await user.click(screen.getByTestId("companion-pair-confirm-cancel"));
    }
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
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
