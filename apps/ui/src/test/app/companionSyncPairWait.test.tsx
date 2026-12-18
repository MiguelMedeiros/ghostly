import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanionStatusView } from "@ghostly/browser/shared/types";
import { hashPassword } from "../../lib/settings";
import { Profile } from "../../pages/Profile";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
// covers: devices.companion.app

const SECRET = "S".repeat(43);
const CODE_X = `ghostly-companion:v1:${SECRET}:${"B".repeat(43)}:companion`;
const CODE_Y = `ghostly-companion:v1:${SECRET}:${"E".repeat(43)}:companion`;

function status(): CompanionStatusView {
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
  };
}

afterEach(() => {
  localStorage.clear();
  fakeEngine.reset?.();
});

/** Lock password set; code X typed, Save companion and Confirm pressed: the password step waits for the pairing. */
async function waitingForPassword() {
  localStorage.setItem(
    "ghostly_app_settings",
    JSON.stringify({ lockScreen: { enabled: true, passwordHash: await hashPassword("correct-horse"), timeoutMinutes: 5 } }),
  );
  fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
  fakeEngine.on("deviceHandoffView", () => null);
  fakeEngine.on("companionStatus", () => status());
  fakeEngine.on("pairCompanion", () => status());
  const { user } = renderApp(<Profile />);
  await user.click(within(await screen.findByTestId("profile-companion")).getByTestId("companion-open"));
  await user.type(await screen.findByTestId("companion-input-code"), CODE_X);
  await user.click(screen.getByTestId("companion-pair-submit"));
  await user.click(await screen.findByTestId("companion-pair-confirm-submit"));
  await screen.findByTestId("companion-password-gate");
  return user;
}

async function typePassword(user: Awaited<ReturnType<typeof waitingForPassword>>) {
  const gate = screen.getByTestId("companion-password-gate");
  await user.type(within(gate).getByTestId("companion-lock-password"), "correct-horse");
  await user.click(within(gate).getByTestId("companion-lock-submit"));
}

describe("Companion sync: the password step pairs only the code that was confirmed", () => {
  it("the code field can't be changed while the password step waits: the password pairs the confirmed code", async () => {
    const user = await waitingForPassword();
    const code = screen.getByTestId<HTMLInputElement>("companion-input-code");
    expect(code).toHaveAttribute("readonly");
    await user.type(code, CODE_Y, { initialSelectionStart: 0, initialSelectionEnd: code.value.length });
    expect(code).toHaveValue(CODE_X);
    await typePassword(user);
    await waitFor(() => expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(1));
    expect(fakeEngine.callsTo("pairCompanion")[0]).toMatchObject({ pairingCode: CODE_X });
  });

  it("Save companion can't open a second confirm step while the password step waits", async () => {
    const user = await waitingForPassword();
    const pair = screen.getByTestId("companion-pair-submit");
    expect(pair).toBeDisabled();
    await user.click(pair);
    expect(screen.queryByTestId("companion-pair-confirm")).toBeNull();
  });

  it("the form's Cancel drops the waiting pairing", async () => {
    const user = await waitingForPassword();
    await user.click(screen.getByTestId("companion-pair-cancel"));
    expect(screen.queryByTestId("companion-password-gate")).toBeNull();
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
  });
});
