import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import { engine } from "@ghostly/browser/platform/engine";
import { applyCompanionReadCursors, resetCompanionReadCursors } from "@ghostly/browser/platform/sync";
import type { CompanionStatusView, CompanionSyncResultView } from "@ghostly/browser/shared/types";
import { Sidebar } from "../../components/Sidebar";
import { CompanionSyncSection } from "../../components/devices/CompanionSyncSection";
import { UpdateProvider } from "../../contexts/UpdateContext";
import { groupReadAt } from "../../lib/groups";
import { hashPassword } from "../../lib/settings";
import * as shareLink from "../../lib/shareLink";
import { addMessages, ensureSession, getUnreadCount, loadSession } from "../../lib/storage";
import { Profile } from "../../pages/Profile";
import { loadLocale } from "../../locales";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";
// covers: devices.companion.app

const PEER_ID = "a".repeat(52);
const PEER_KEY = "B".repeat(43);
const OWN_ID = "c".repeat(52);
const OWN_KEY = "D".repeat(43);
const SECRET = "S".repeat(43);

function makeStatus(patch: Partial<CompanionStatusView> = {}): CompanionStatusView {
  const peer = {
    deviceId: PEER_ID,
    key: PEER_KEY,
    role: "companion" as const,
    name: "Home Pi",
    connected: true,
    peerCursors: { "chat:alice": 4, contacts: 1 },
    ackedCursors: { "chat:alice": 2, contacts: 1 },
    pendingDeltas: 0,
  };
  const companions = patch.companions ?? [peer];
  return {
    enabled: true,
    running: true,
    role: "client",
    deviceId: OWN_ID,
    deviceKey: OWN_KEY,
    deviceSetSecret: "<hidden>",
    pairingCode: null,
    cliEnrollCommand: `ghostly companion on --device 'client:${OWN_KEY}:App'`,
    scopes: { "chat:alice": 2, contacts: 1 },
    scopeCounts: { "chat:alice": 2, contacts: 1 },
    bufferedDeltas: 3,
    readCursors: {},
    companions,
    devices: companions,
    ...patch,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCompanionReadCursors();
  localStorage.clear();
  sessionStorage.clear();
  fakeEngine.reset?.();
});

describe("Profile Companion Sync lazy UI", () => {
  it("loads CompanionSyncSection on demand, pairs a companion, copies pairing code via copySecret (revealing on refusal), syncs now, and revokes", async () => {
    const copySecretSpy = vi.spyOn(shareLink, "copySecret").mockResolvedValue();
    const copyTextSpy = vi.spyOn(shareLink, "copyText").mockResolvedValue();

    let current = makeStatus({
      enabled: false,
      running: false,
      deviceId: null,
      deviceKey: null,
      cliEnrollCommand: null,
      scopes: {},
      scopeCounts: {},
      bufferedDeltas: 0,
      companions: [],
      devices: [],
    });

    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", (params) => ({
      ...current,
      deviceSetSecret: params?.showSecret && current.deviceId ? SECRET : "<hidden>",
      pairingCode:
        params?.showSecret && current.deviceId
          ? `ghostly-companion:v1:${SECRET}:${OWN_KEY}:client:App`
          : null,
    }));
    fakeEngine.on("pairCompanion", () => {
      current = makeStatus();
      return current;
    });
    fakeEngine.on("syncCompanionNow", (): CompanionSyncResultView => ({
      enabled: current.enabled,
      role: current.role,
      deviceId: current.deviceId,
      scopes: current.scopes,
      scopeCounts: current.scopeCounts,
      bufferedDeltas: current.bufferedDeltas,
      readCursors: current.readCursors,
      syncedDevices: current.companions.length,
      companions: current.companions.map((c) => ({ ...c, synced: true })),
      devices: current.companions.map((c) => ({ ...c, synced: true })),
    }));
    fakeEngine.on("companionSetEnabled", ({ enabled }) => {
      current = { ...current, enabled, running: enabled };
      return current;
    });
    fakeEngine.on("revokeCompanion", () => {
      current = makeStatus({ companions: [] });
      return current;
    });

    const { user } = renderApp(<Profile />);

    // Before clicking Pair companion, companionStatus is not called eagerly on idle Profile mount.
    const card = await screen.findByTestId("profile-companion");
    expect(fakeEngine.callsTo("companionStatus")).toHaveLength(0);

    await user.click(within(card).getByTestId("companion-open"));

    // Lazy CompanionSyncSection mounts and shows the pairing form.
    const codeInput = await screen.findByTestId("companion-input-code");
    const pairingUri = `ghostly-companion:v1:${SECRET}:${PEER_KEY}:companion`;
    await user.type(codeInput, pairingUri);
    await user.type(screen.getByTestId("companion-input-name"), "Home Pi");
    await user.click(screen.getByTestId("companion-pair-submit"));

    // Save companion first says which device this is and what it gets; nothing pairs until Pair it.
    const confirm = await screen.findByTestId("companion-pair-confirm");
    expect(within(confirm).getByTestId("companion-pair-confirm-name")).toHaveTextContent("Home Pi");
    expect(confirm).toHaveTextContent("every chat and group");
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
    await user.click(within(confirm).getByTestId("companion-pair-confirm-submit"));

    await waitFor(() => expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(1));
    expect(fakeEngine.callsTo("pairCompanion")[0]).toMatchObject({
      pairingCode: pairingUri,
      name: "Home Pi",
    });

    const peerRow = await screen.findByTestId("companion-peer-row");
    expect(peerRow).toHaveTextContent("Home Pi");
    expect(within(peerRow).getByTestId("companion-peer-status")).toHaveAttribute("data-connected", "true");
    expect(screen.getByTestId("companion-cli-command")).toHaveTextContent("ghostly companion on --device");

    // Copy CLI command uses plain copyText (no secret in it).
    await user.click(screen.getByTestId("companion-copy-cli"));
    expect(copyTextSpy).toHaveBeenCalledWith(`ghostly companion on --device 'client:${OWN_KEY}:App'`);
    expect(copySecretSpy).not.toHaveBeenCalled();

    // Reveal pairing code and copy via copySecret.
    const expectedCode = `ghostly-companion:v1:${SECRET}:${OWN_KEY}:client:App`;
    await user.click(screen.getByTestId("companion-toggle-secret"));
    expect(await screen.findByTestId("companion-pairing-code")).toHaveTextContent(expectedCode);
    await user.click(screen.getByTestId("companion-copy-code"));
    expect(copySecretSpy).toHaveBeenCalledWith(expectedCode);

    // If sensitive copy is refused by the host, keep the pairing code shown to copy by hand and surface the notice.
    copySecretSpy.mockRejectedValueOnce(new Error("Sensitive clipboard refused"));
    await user.click(screen.getByTestId("companion-copy-code"));
    expect(await screen.findByTestId("companion-error")).toHaveTextContent(
      "Could not copy. Select the code above and copy it.",
    );
    expect(screen.getByTestId("companion-pairing-code")).toHaveTextContent(expectedCode);

    // Sync now
    await user.click(within(peerRow).getByTestId("companion-sync-peer"));
    await waitFor(() => expect(fakeEngine.callsTo("syncCompanionNow")).toHaveLength(1));
    expect(await screen.findByTestId("companion-sync-done")).toBeInTheDocument();

    // Revoke with confirmation
    await user.click(within(peerRow).getByTestId("companion-revoke"));
    await user.click(within(peerRow).getByTestId("companion-revoke-confirm"));
    await waitFor(() => expect(fakeEngine.callsTo("revokeCompanion")).toHaveLength(1));
    expect(screen.queryByTestId("companion-peer-row")).toBeNull();
  });

  it("applies inbound chat.read and group.read cursors once on advance while keeping late earlier-timestamp peer messages unread", async () => {
    const alice = createIdentity();
    const me = createIdentity();
    const sessionId = ensureSession({
      seedB64: me.seedB64,
      peerPubKeyB64: alice.pubKeyZ32,
      encKeyB64: createIdentity().seedB64,
      profile: "paired-chat/1",
    });
    addMessages(sessionId, [
      { id: "peer_1", text: "first unread", sender: "peer", timestamp: 1_000 },
      { id: "peer_2", text: "second unread", sender: "peer", timestamp: 2_000 },
    ]);
    expect(getUnreadCount(loadSession(sessionId)!)).toBe(2);

    fakeEngine.update({
      links: [linkView({ id: "link-alice", peerPubKeyZ32: alice.pubKeyZ32, lastMessageAt: 2_000 })],
      groups: [groupView({ id: "grp-1", name: "Crew", lastMessageAt: 3_000, lastPeerMessageAt: 50_000 })],
    });

    engine.start();
    const unsub = engine.subscribe(() => {
      applyCompanionReadCursors();
    });
    try {
      renderApp(
        <UpdateProvider>
          <Sidebar />
        </UpdateProvider>,
      );
      expect(await screen.findByTestId("chat-row-unread")).toHaveTextContent("2");
      expect(groupReadAt("grp-1")).toBe(0);

      // Companion sync delivers chat.read and group.read cursors covering both chats.
      const initialCursors = {
        "chat:link-alice": { upToTimestamp: 2_000, messageId: "peer_2" },
        "group:grp-1": { upToTimestamp: 50_000, messageId: "gm_1" },
      };
      act(() => {
        fakeEngine.update({
          companion: {
            enabled: true,
            connectedPeers: 1,
            totalPeers: 1,
            pendingDeltas: 0,
            readCursors: initialCursors,
          },
        });
      });

      await waitFor(() => expect(getUnreadCount(loadSession(sessionId)!)).toBe(0));
      expect(groupReadAt("grp-1")).toBe(50_000);
      await waitFor(() => expect(screen.queryByTestId("chat-row-unread")).toBeNull());

      // A held or skewed-clock peer message arrives AFTER the read with an earlier written timestamp (1_500 < 2_000).
      act(() => {
        addMessages(sessionId, [{ id: "peer_3", text: "late held message", sender: "peer", timestamp: 1_500 }]);
        window.dispatchEvent(new Event("session-updated"));
      });
      const unreadAfterLate = getUnreadCount(loadSession(sessionId)!);
      expect(unreadAfterLate).toBeGreaterThan(0);

      // Subsequent engine state ticks carrying the same readCursors must NOT re-apply the cursor or wipe unread.
      act(() => {
        fakeEngine.update({
          links: [linkView({ id: "link-alice", peerPubKeyZ32: alice.pubKeyZ32, lastMessageAt: 2_000 })],
          companion: {
            enabled: true,
            connectedPeers: 1,
            totalPeers: 1,
            pendingDeltas: 0,
            readCursors: { ...initialCursors },
          },
        });
      });

      expect(getUnreadCount(loadSession(sessionId)!)).toBe(unreadAfterLate);
      expect(await screen.findByTestId("chat-row-unread")).toHaveTextContent(String(unreadAfterLate));

      // Also verify that when messageId is held locally, advancing to peer_2 does NOT sweep newer rows whose written
      // timestamp happens to be <= upToTimestamp.
      act(() => {
        addMessages(sessionId, [{ id: "peer_4", text: "newer row", sender: "peer", timestamp: 2_400 }]);
        fakeEngine.update({
          companion: {
            enabled: true,
            connectedPeers: 1,
            totalPeers: 1,
            pendingDeltas: 0,
            readCursors: {
              "chat:link-alice": { upToTimestamp: 2_500, messageId: "peer_2" },
              "group:grp-1": { upToTimestamp: 50_000, messageId: "gm_1" },
            },
          },
        });
      });

      // peer_1, peer_3, and peer_2 are now covered (up to peer_2), while peer_4 stays unread despite 2_400 <= 2_500.
      await waitFor(() => expect(getUnreadCount(loadSession(sessionId)!)).toBe(1));
      expect(await screen.findByTestId("chat-row-unread")).toHaveTextContent("1");

      // Bogus far-future timestamps (e.g. 9e15) are clamped to Date.now() + 60_000 so a group or chat is never silenced forever.
      const beforeClamp = Date.now();
      act(() => {
        fakeEngine.update({
          companion: {
            enabled: true,
            connectedPeers: 1,
            totalPeers: 1,
            pendingDeltas: 0,
            readCursors: {
              "chat:link-alice": { upToTimestamp: 9_000_000_000_000_000 },
              "group:grp-1": { upToTimestamp: 9_000_000_000_000_000 },
            },
          },
        });
      });
      const clampedGroupAt = groupReadAt("grp-1");
      expect(clampedGroupAt).toBeGreaterThanOrEqual(beforeClamp);
      expect(clampedGroupAt).toBeLessThanOrEqual(Date.now() + 65_000);
    } finally {
      unsub();
    }
  });

  it("gates pairing and showing the pairing code on the lock password, avoids secret refetches on 5s polls, and shows the re-pair notice on revoke", async () => {
    localStorage.setItem(
      "ghostly_app_settings",
      JSON.stringify({
        lockScreen: {
          enabled: true,
          passwordHash: await hashPassword("correct-horse"),
          timeoutMinutes: 5,
        },
      }),
    );

    const secondPeer = {
      deviceId: "e".repeat(52),
      key: "F".repeat(43),
      role: "companion" as const,
      name: "Cloud Box",
      connected: true,
      peerCursors: {},
      ackedCursors: {},
      pendingDeltas: 0,
    };

    let current = makeStatus({
      enabled: false,
      running: false,
      deviceId: null,
      deviceKey: null,
      cliEnrollCommand: null,
      scopes: {},
      scopeCounts: {},
      bufferedDeltas: 0,
      companions: [],
      devices: [],
    });

    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", (params) => ({
      ...current,
      deviceSetSecret: params?.showSecret && current.deviceId ? SECRET : "<hidden>",
      pairingCode:
        params?.showSecret && current.deviceId
          ? `ghostly-companion:v1:${SECRET}:${OWN_KEY}:client:App`
          : null,
    }));
    fakeEngine.on("pairCompanion", () => {
      const both = [makeStatus().companions[0]!, secondPeer];
      current = makeStatus({ companions: both, devices: both });
      return current;
    });
    fakeEngine.on("revokeCompanion", () => {
      const remaining = [{ ...secondPeer, connected: false, needsRePair: true }];
      current = makeStatus({
        companions: remaining,
        devices: remaining,
        rePairNeeded: ["Cloud Box"],
      });
      return current;
    });

    const { user, unmount } = renderApp(<Profile />);
    const card = await screen.findByTestId("profile-companion");
    await user.click(within(card).getByTestId("companion-open"));

    const codeInput = await screen.findByTestId("companion-input-code");
    await user.type(codeInput, `ghostly-companion:v1:${SECRET}:${PEER_KEY}:companion`);
    await user.click(screen.getByTestId("companion-pair-submit"));
    await user.click(await screen.findByTestId("companion-pair-confirm-submit"));

    // Pairing is gated on the lock password before calling pairCompanion.
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
    const gate = await screen.findByTestId("companion-password-gate");
    await user.type(within(gate).getByTestId("companion-lock-password"), "wrong-password");
    await user.click(within(gate).getByTestId("companion-lock-submit"));
    expect(await screen.findByTestId("companion-lock-password-error")).toHaveTextContent("Wrong password.");
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);

    await user.clear(within(gate).getByTestId("companion-lock-password"));
    await user.type(within(gate).getByTestId("companion-lock-password"), "correct-horse");
    await user.click(within(gate).getByTestId("companion-lock-submit"));
    await waitFor(() => expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(1));
    expect(await screen.findAllByTestId("companion-peer-row")).toHaveLength(2);
    unmount();

    // Fresh mount while already paired: revealing the pairing code also requires the lock password,
    // and the 5s poll never refetches showSecret: true or clobbers the revealed code.
    fakeEngine.update({ companion: { enabled: true, connectedPeers: 2, totalPeers: 2, pendingDeltas: 0 } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const mounted2 = renderApp(<Profile />);
      await screen.findAllByTestId("companion-peer-row");
      const secretCallsBefore = fakeEngine
        .callsTo("companionStatus")
        .filter((c) => Boolean(c?.showSecret)).length;

      await mounted2.user.click(screen.getByTestId("companion-toggle-secret"));
      expect(screen.queryByTestId("companion-pairing-code")).toBeNull();
      expect(
        fakeEngine.callsTo("companionStatus").filter((c) => Boolean(c?.showSecret)),
      ).toHaveLength(secretCallsBefore);

      const revealGate = await screen.findByTestId("companion-password-gate");
      await mounted2.user.type(within(revealGate).getByTestId("companion-lock-password"), "correct-horse");
      await mounted2.user.click(within(revealGate).getByTestId("companion-lock-submit"));

      const expectedCode = `ghostly-companion:v1:${SECRET}:${OWN_KEY}:client:App`;
      expect(await screen.findByTestId("companion-pairing-code")).toHaveTextContent(expectedCode);
      const secretCallsAfterReveal = fakeEngine
        .callsTo("companionStatus")
        .filter((c) => Boolean(c?.showSecret)).length;
      expect(secretCallsAfterReveal).toBe(secretCallsBefore + 1);

      const totalCallsBeforePoll = fakeEngine.callsTo("companionStatus").length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500);
      });
      expect(fakeEngine.callsTo("companionStatus").length).toBeGreaterThan(totalCallsBeforePoll);
      expect(
        fakeEngine.callsTo("companionStatus").filter((c) => Boolean(c?.showSecret)),
      ).toHaveLength(secretCallsAfterReveal);
      expect(screen.getByTestId("companion-pairing-code")).toHaveTextContent(expectedCode);

      // Revoking Home Pi while Cloud Box remains displays the re-pair notice naming Cloud Box.
      const rows = screen.getAllByTestId("companion-peer-row");
      await mounted2.user.click(within(rows[0]!).getByTestId("companion-revoke"));
      await mounted2.user.click(within(rows[0]!).getByTestId("companion-revoke-confirm"));
      expect(await screen.findByTestId("companion-repair-notice")).toHaveTextContent("Cloud Box");
    } finally {
      vi.useRealTimers();
    }
  });

  /** A lock password is set and no companion is paired yet: Pair companion asks for the password after Confirm. */
  async function seedLockedWithoutCompanions() {
    localStorage.setItem(
      "ghostly_app_settings",
      JSON.stringify({
        lockScreen: {
          enabled: true,
          passwordHash: await hashPassword("correct-horse"),
          timeoutMinutes: 5,
        },
      }),
    );
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () =>
      makeStatus({
        enabled: false,
        running: false,
        deviceId: null,
        deviceKey: null,
        cliEnrollCommand: null,
        scopes: {},
        scopeCounts: {},
        bufferedDeltas: 0,
        companions: [],
        devices: [],
      }),
    );
    fakeEngine.on("pairCompanion", () => makeStatus());
  }

  it("drops the password step of a pairing when the pairing form is cancelled", async () => {
    await seedLockedWithoutCompanions();

    const { user } = renderApp(<Profile />);
    const card = await screen.findByTestId("profile-companion");
    await user.click(within(card).getByTestId("companion-open"));

    await user.type(
      await screen.findByTestId("companion-input-code"),
      `ghostly-companion:v1:${SECRET}:${PEER_KEY}:companion`,
    );
    await user.click(screen.getByTestId("companion-pair-submit"));
    await user.click(await screen.findByTestId("companion-pair-confirm-submit"));
    const gate = await screen.findByTestId("companion-password-gate");
    await user.type(within(gate).getByTestId("companion-lock-password"), "correct-horse");

    await user.click(screen.getByTestId("companion-pair-cancel"));
    expect(screen.queryByTestId("companion-pair-form")).toBeNull();
    expect(screen.queryByTestId("companion-password-gate")).toBeNull();
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);

    // Reopening the form does not bring back the cancelled pairing's password step.
    await user.click(screen.getByTestId("companion-pair-open"));
    expect(await screen.findByTestId("companion-pair-form")).toBeInTheDocument();
    expect(screen.queryByTestId("companion-password-gate")).toBeNull();

    // Pairing again asks for the password from an empty field.
    await user.type(
      screen.getByTestId("companion-input-code"),
      `ghostly-companion:v1:${SECRET}:${PEER_KEY}:companion`,
    );
    await user.click(screen.getByTestId("companion-pair-submit"));
    await user.click(await screen.findByTestId("companion-pair-confirm-submit"));
    const askedAgain = await screen.findByTestId("companion-password-gate");
    expect(within(askedAgain).getByTestId("companion-lock-password")).toHaveValue("");
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
  });

  it("drops the password step of a pairing when Pair companion closes the form", async () => {
    await seedLockedWithoutCompanions();

    const { user } = renderApp(<Profile />);
    const card = await screen.findByTestId("profile-companion");
    await user.click(within(card).getByTestId("companion-open"));

    await user.type(
      await screen.findByTestId("companion-input-code"),
      `ghostly-companion:v1:${SECRET}:${PEER_KEY}:companion`,
    );
    await user.click(screen.getByTestId("companion-pair-submit"));
    await user.click(await screen.findByTestId("companion-pair-confirm-submit"));
    const gate = await screen.findByTestId("companion-password-gate");
    await user.type(within(gate).getByTestId("companion-lock-password"), "correct-horse");

    // Pair companion closes the form with the code still typed in: the waiting password step goes with it.
    await user.click(screen.getByTestId("companion-pair-open"));
    expect(screen.queryByTestId("companion-pair-form")).toBeNull();
    expect(screen.queryByTestId("companion-password-gate")).toBeNull();
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);

    // Reopening it does not bring the step back either.
    await user.click(screen.getByTestId("companion-pair-open"));
    expect(await screen.findByTestId("companion-pair-form")).toBeInTheDocument();
    expect(screen.queryByTestId("companion-password-gate")).toBeNull();
    expect(fakeEngine.callsTo("pairCompanion")).toHaveLength(0);
  });

  it("renders cleanly in Arabic RTL when companion sync is active", async () => {
    await loadLocale("ar");
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => makeStatus());
    fakeEngine.update({ companion: { enabled: true, connectedPeers: 1, totalPeers: 1, pendingDeltas: 0 } });

    renderApp(<Profile />, { language: "ar" });
    const peerRow = await screen.findByTestId("companion-peer-row");
    expect(peerRow).toHaveTextContent("Home Pi");
    expect(document.documentElement).toHaveAttribute("dir", "rtl");
  });

  it.each([
    ["ja", "⁨Cloud Box⁩、⁨Home Pi⁩"],
    ["ar", "⁨Cloud Box⁩ و⁨Home Pi⁩"],
  ] as const)("lists the devices to pair again the way %s lists, each name isolated", async (language, names) => {
    await loadLocale(language);
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] }));
    fakeEngine.on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => makeStatus({ rePairNeeded: ["Cloud Box", "Home Pi"] }));
    fakeEngine.update({ companion: { enabled: true, connectedPeers: 1, totalPeers: 1, pendingDeltas: 0 } });

    renderApp(<Profile />, { language });
    const notice = await screen.findByTestId("companion-repair-notice");
    expect(notice.textContent).toContain(names);
    expect(notice.textContent).not.toContain("Cloud Box, Home Pi");
  });
});

describe("Companion Sync errors and the 5 s background refresh", () => {
  const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it("an error one background refresh put up goes once the next refresh works", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
    try {
      let calls = 0;
      fakeEngine.on("companionStatus", () => {
        calls += 1;
        if (calls === 2) throw new Error("The engine is restarting");
        return makeStatus();
      });
      renderApp(<CompanionSyncSection />);
      await later(0);
      expect(screen.getByTestId("companion-peer-row")).toHaveTextContent("Home Pi");
      expect(screen.queryByTestId("companion-error")).toBeNull();
      await later(5_000);
      expect(calls).toBe(2);
      expect(screen.getByTestId("companion-error")).toHaveTextContent("The engine is restarting");
      await later(5_000);
      expect(calls).toBe(3);
      expect(screen.queryByTestId("companion-error")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("an error Sync now put up stays through background refreshes that work, also after one that failed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
    try {
      let calls = 0;
      fakeEngine.on("companionStatus", () => {
        calls += 1;
        if (calls === 2) throw new Error("The engine is restarting");
        return makeStatus();
      });
      fakeEngine.on("syncCompanionNow", () => { throw new Error("Home Pi did not answer"); });
      renderApp(<CompanionSyncSection />);
      await later(0);
      // A background refresh fails, then Sync now fails: the error on screen is Sync now's.
      await later(5_000);
      expect(screen.getByTestId("companion-error")).toHaveTextContent("The engine is restarting");
      act(() => screen.getByTestId("companion-sync-all").click());
      await later(0);
      expect(fakeEngine.callsTo("syncCompanionNow")).toHaveLength(1);
      expect(screen.getByTestId("companion-error")).toHaveTextContent("Home Pi did not answer");
      // The refreshes after it work: Sync now's error stays.
      await later(5_000);
      await later(5_000);
      expect(calls).toBe(4);
      expect(screen.getByTestId("companion-error")).toHaveTextContent("Home Pi did not answer");
    } finally { vi.useRealTimers(); }
  });
});
