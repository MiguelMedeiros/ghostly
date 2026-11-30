import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CompanionStatusView } from "@ghostly/browser/shared/types";
import { Profile } from "../../pages/Profile";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
// covers: devices.companion.app

const PEER_KEY = "B".repeat(43);
const OWN_KEY = "D".repeat(43);
const LOCALES = join(import.meta.dirname, "../../locales");

/** One companion paired and connected, one of everything: the counts a plural form would say wrong. */
function paired(): CompanionStatusView {
  const peer = { deviceId: "a".repeat(52), key: PEER_KEY, role: "companion" as const, name: "Home Pi", connected: true, peerCursors: {}, ackedCursors: { contacts: { upToTimestamp: 1 } }, pendingDeltas: 1 };
  return {
    enabled: true,
    running: true,
    role: "client",
    deviceId: "c".repeat(52),
    deviceKey: OWN_KEY,
    deviceSetSecret: "<hidden>",
    pairingCode: null,
    cliEnrollCommand: `ghostly companion on --device 'client:${OWN_KEY}:App'`,
    scopes: { contacts: 1 },
    scopeCounts: {},
    bufferedDeltas: 1,
    readCursors: {},
    companions: [peer],
    devices: [peer],
  } as CompanionStatusView;
}

afterEach(() => {
  localStorage.clear();
  fakeEngine.reset?.();
});

describe("Companion sync's counts", () => {
  it("say one of each as a label and its number, in words a person knows", async () => {
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => paired());
    const { user } = renderApp(<Profile />);

    await user.click(await screen.findByTestId("companion-open"));
    const summary = await screen.findByTestId("companion-summary-row");
    await waitFor(() => expect(summary).toHaveTextContent("Synced (chats, groups, contacts): 1 · Changes kept: 1"));
    expect(screen.getByTestId("companion-peer-cursors")).toHaveTextContent(/^Changes to send: 1 · Synced: 1$/);
  });

  // "1 scopes", "1 escopos", "1 portées": a number put before its noun needs the language's plural forms (Arabic has six).
  it.each(readdirSync(LOCALES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name))("%s puts no count before a noun, and names no protocol part", (language) => {
    const { companion } = JSON.parse(readFileSync(join(LOCALES, language, "devices.json"), "utf8")) as { companion: Record<string, string> };
    for (const key of ["summary", "peerStats"]) {
      expect(companion[key]).not.toMatch(/\{\{\w+\}\}\s*\p{L}/u);
      expect(companion[key]!.replace(/\{\{\w+\}\}/g, "")).not.toMatch(/scope|delta|escopo|portée|ámbito|ambit|スコープ|デルタ|作用域|增量|نطاق/iu);
    }
  });
});
