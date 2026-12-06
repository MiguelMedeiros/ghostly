// covers: wallet.test-coins, backup.profile.file, backup.progress, devices.remove, devices.companion.app, wallet.fedimint.notes, wallet.lightning.sources, wallet.onchain.sources, wallet.instances.remove
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { DeviceSetView } from "@ghostly/browser/devices/links";
import type { CompanionStatusView, CompanionSyncResultView } from "@ghostly/browser/shared/types";
import { TestCoins } from "../../components/wallet/TestCoins";
import { ProfileBackups } from "../../components/ProfileBackups";
import { DevicesSection } from "../../components/devices/DevicesSection";
import { CompanionSyncSection } from "../../components/devices/CompanionSyncSection";
import { FedimintWalletPanel } from "../../components/FedimintWalletPanel";
import { SourcePicker } from "../../components/wallet/providers/SourcePicker";
import { backUpToFile } from "../../lib/backupFile";
import type { WalletPlatform, WalletState } from "../../lib/platform";
import { Wallet } from "../../pages/Wallet";
import { fakeEngine, walletView } from "../fakeEngine";
import { mint, REAL_MINT, TEST_MINT } from "../payments/fixtures";
import { renderApp } from "../render";
import { choose } from "../select";
import { offered, sourceView } from "../wallet/descriptors";

// A success line said to a screen reader: through a status region that is on the page BEFORE the action (a region
// mounted with its text is not read out), whose text becomes the line shown. Never an alert: nothing went wrong.
vi.mock("../../lib/backupFile", async (original) => ({
  ...(await original<typeof import("../../lib/backupFile")>()),
  backUpToFile: vi.fn(),
}));
vi.mock("../../lib/profileBackup", async (original) => ({
  ...(await original<typeof import("../../lib/profileBackup")>()),
  profileBackupSizes: vi.fn(async () => ({ everything: 21 * 1024 * 1024, light: 300 * 1024, leftOut: 1, leftOutBytes: 20 * 1024 * 1024 })),
}));

/** The polite live regions on the page now, each with its text at this moment. */
const regions = () => [...document.querySelectorAll<HTMLElement>("[role=status], [aria-live=polite]")].map((el) => ({ el, was: el.textContent ?? "" }));
/** One of the regions there before says `line`, a text it did not hold before. */
async function saidThrough(before: ReturnType<typeof regions>, line: () => string) {
  await waitFor(() => {
    const text = line().trim();
    expect(text).not.toBe("");
    const saying = before.filter(({ el, was }) => el.isConnected && (el.textContent ?? "").trim() === text && was.trim() !== text);
    expect(saying.map(({ el }) => el.getAttribute("role") ?? el.getAttribute("aria-live"))).toEqual(["status"]);
  });
}

afterEach(() => { localStorage.clear(); fakeEngine.reset?.(); });

describe("a success line is said through a status region that was there before", () => {
  it("Get test coins: what came in", async () => {
    const wallet = { testCoins: vi.fn(async () => ({ amount: 10_000, unit: "test sats" })) } as unknown as WalletPlatform;
    const { user } = renderApp(<TestCoins rail="cashu" network="testnet" wallet={wallet} state={walletView({ mints: [mint(TEST_MINT, 0)] }) as WalletState} />);
    const before = regions();
    const get = screen.getByTestId("test-coins-get");
    get.focus();
    await user.keyboard("{Enter}");
    const result = await screen.findByTestId("test-coins-result");
    expect(result).toHaveTextContent("+10,000 test sats");
    await saidThrough(before, () => result.textContent ?? "");
  });

  it("a new device secret", async () => {
    const DESKTOP = "D".repeat(43), PHONE = "P".repeat(43);
    const set = (): DeviceSetView => ({ state: "active", devices: [
      { key: DESKTOP, name: "Desktop", slot: 0, self: true, active: true },
      { key: PHONE, name: "Phone", slot: 1, self: false, active: false, status: "live" },
    ] });
    const { user, engine } = renderApp(<DevicesSection />);
    engine.on("deviceSet", set);
    engine.on("deviceNewSecret", set);
    const make = await screen.findByTestId("device-secret-new");
    const before = regions();
    await user.click(make);
    const done = await screen.findByTestId("device-secret-done");
    expect(done).toHaveTextContent("New device secret made.");
    await saidThrough(before, () => done.textContent ?? "");
  });

  it("a companion sync done", async () => {
    const peer = { deviceId: "a".repeat(52), key: "B".repeat(43), role: "companion" as const, name: "Home Pi", connected: true, peerCursors: {}, ackedCursors: {}, pendingDeltas: 0 };
    const status: CompanionStatusView = {
      enabled: true, running: true, role: "client", deviceId: "c".repeat(52), deviceKey: "D".repeat(43), deviceSetSecret: "<hidden>", pairingCode: null,
      cliEnrollCommand: null, scopes: {}, scopeCounts: {}, bufferedDeltas: 0, readCursors: {}, companions: [peer], devices: [peer],
    };
    fakeEngine.on("companionStatus", () => status);
    fakeEngine.on("syncCompanionNow", (): CompanionSyncResultView => ({
      enabled: true, role: "client", deviceId: status.deviceId, scopes: {}, scopeCounts: {}, bufferedDeltas: 0, readCursors: {},
      syncedDevices: 1, companions: [{ ...peer, synced: true }], devices: [{ ...peer, synced: true }],
    }));
    const { user } = renderApp(<CompanionSyncSection />);
    const row = await screen.findByTestId("companion-peer-row");
    const before = regions();
    await user.click(within(row).getByTestId("companion-sync-peer"));
    const done = await screen.findByTestId("companion-sync-done");
    await saidThrough(before, () => done.textContent ?? "");
  });

  describe("Fedimint", () => {
    const ALPHA = "a".repeat(64);
    const state = walletView({ mode: "testnet", fedimint: { federations: [{ id: ALPHA, name: "Alpha", balance: 5_000, status: "ready", lightning: true, invite: `fed1${ALPHA}`,
      guardians: [{ id: 0, name: "g0" }], consensusVersion: "2.1", network: "regtest", modules: ["ln", "mint"] }], balance: 5_000, history: [] } as never }) as WalletState;

    it("notes redeemed", async () => {
      const wallet = { fedimintReceiveNotes: vi.fn(async () => ({ amount: 300 })) } as unknown as WalletPlatform;
      const { user } = renderApp(<FedimintWalletPanel wallet={wallet} state={state} />);
      await user.type(screen.getByTestId("fedimint-notes-in"), "notes-in-1");
      const before = regions();
      await user.click(screen.getByTestId("fedimint-redeem"));
      const redeemed = await screen.findByTestId("fedimint-redeemed");
      await saidThrough(before, () => redeemed.textContent ?? "");
    });

    it("notes taken back, without saying the redeemed line again", async () => {
      const wallet = {
        fedimintReceiveNotes: vi.fn(async () => ({ amount: 300 })),
        fedimintSpendNotes: vi.fn(async () => ({ notes: "notes-out-1", operation: "op-1" })),
        fedimintTakeBack: vi.fn(async () => "canceled" as const),
      } as unknown as WalletPlatform;
      const { user } = renderApp(<FedimintWalletPanel wallet={wallet} state={state} />);
      await user.type(screen.getByTestId("fedimint-notes-in"), "notes-in-1");
      await user.click(screen.getByTestId("fedimint-redeem"));
      const redeemed = (await screen.findByTestId("fedimint-redeemed")).textContent ?? "";
      await user.click(screen.getByTestId("wallet-send"));
      await user.type(screen.getByTestId("fedimint-send-amount"), "100");
      await user.click(screen.getByTestId("fedimint-spend"));
      const before = regions();
      await user.click(await screen.findByTestId("fedimint-take-back"));
      const tookBack = await screen.findByTestId("fedimint-taken-back");
      expect(tookBack).toHaveTextContent("Taken back.");
      await saidThrough(before, () => tookBack.textContent ?? "");
      // The region that said "Redeemed" did not change: it is not said again with this line.
      const saidRedeemed = before.filter(({ was }) => was.trim() === redeemed.trim());
      expect(saidRedeemed).toHaveLength(1);
      expect(saidRedeemed[0].el.textContent).toBe(saidRedeemed[0].was);
    });
  });

  describe("a wallet's Source", () => {
    it("a provider's save: the focus goes to the source select, whose name does not change", async () => {
      const { user } = renderApp(<SourcePicker kind="lightning" view={sourceView({ offered: offered("lightning", "mainnet") })} onSet={async () => {}} />);
      await choose(user, screen.getByRole("combobox", { name: "Lightning source" }), "nwc");
      await user.type(screen.getByLabelText("Connection URI"), "nostr+walletconnect://wallet");
      const before = regions();
      screen.getByTestId("provider-save").focus();
      await user.keyboard("{Enter}");
      const saved = await screen.findByTestId("lightning-source-saved");
      expect(saved).toHaveTextContent("Nostr Wallet Connect is now your Lightning source.");
      await saidThrough(before, () => saved.textContent ?? "");
    });

    it("a changed server: the focus goes back to Change server", async () => {
      const view = sourceView({ mode: "testnet", offered: offered("onchain", "testnet"), providerId: "bdk", label: "BDK wallet", status: "error", failures: 4, problem: "unreachable",
        config: { network: "signet", script: "bip84", esplora: "https://mempool.space/signet/api" }, error: "Could not connect to BDK wallet: no answer" });
      const { user } = renderApp(<SourcePicker kind="onchain" view={view} onRetry={async () => {}} onReconfigure={async () => {}} />);
      await user.click(screen.getByTestId("onchain-source-change-server"));
      const before = regions();
      screen.getByTestId("onchain-source-server-save").focus();
      await user.keyboard("{Enter}");
      const saved = await screen.findByTestId("onchain-source-saved");
      expect(saved).toHaveTextContent("BDK wallet now uses that server.");
      await saidThrough(before, () => saved.textContent ?? "");
    });
  });

  describe("Remove wallet's Copy ecash: the focus stays on it, its name unchanged", () => {
    async function openRemove(tokens: { mint: string; token: string; amount: number }[]) {
      const app = renderApp(<Wallet />);
      app.engine.update({ wallet: walletView({ mints: [mint(REAL_MINT, 21_000)], balance: 21_000 }) });
      await app.user.click(await screen.findByTestId("wallet-card-cashu-mainnet"));
      await app.user.click(await screen.findByTestId("wallet-remove"));
      app.engine.on("walletExport", () => tokens);
      return app;
    }

    it.each([
      ["the ecash copied", [{ mint: REAL_MINT, token: "cashuBfixture", amount: 21_000 }], "Ecash copied"],
      ["no ecash to copy", [], "There is no ecash to copy."],
    ])("%s", async (_, tokens, line) => {
      const { user } = await openRemove(tokens);
      const before = regions();
      const copy = screen.getByTestId("wallet-remove-copy-tokens");
      copy.focus();
      await user.keyboard("{Enter}");
      const notice = await screen.findByTestId("wallet-remove-notice");
      expect(notice).toHaveTextContent(line);
      await saidThrough(before, () => notice.textContent ?? "");
    });
  });
});

describe("a finished profile backup", () => {
  const RESULT = { bytes: 5 * 1024 * 1024, files: 212, fileBytes: 4 * 1024 * 1024, skipped: 0 };
  let finish!: () => void;
  beforeEach(() => {
    vi.mocked(backUpToFile).mockReset();
    vi.mocked(backUpToFile).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ how: "downloaded", result: RESULT }); }));
  });

  it("is said through a status region, and the keyboard's focus lands on its line, not on the page", async () => {
    const { user } = renderApp(<ProfileBackups canSwitch={false} />);
    await user.click(screen.getByTestId("backup-open"));
    await user.type(screen.getByTestId("backup-passphrase"), "a long backup passphrase");
    await user.type(screen.getByTestId("backup-confirm"), "a long backup passphrase");
    const before = regions();
    const download = screen.getByTestId("backup-download");
    download.focus();
    await user.keyboard("{Enter}");
    // The progress holds the focus while it works.
    await waitFor(() => expect(screen.getByTestId("backup-progress")).toHaveFocus());
    // The work ends whole (the progress closes and nothing is busy any more) before the frame that gives the focus back.
    await act(async () => { finish(); await new Promise((r) => setTimeout(r, 0)); });
    const done = await screen.findByTestId("backup-done");
    expect(done).toHaveTextContent(/^Downloaded .+\.ghostly-backup/);
    await saidThrough(before, () => done.textContent ?? "");
    // Download is off now (the passphrase went with the backup): the focus goes to the line that says what was made.
    expect(download).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId("backup-done-line")).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByTestId("backup-done-line")).toContainElement(done);
    expect(screen.getByTestId("backup-done-line")).toHaveAttribute("tabindex", "-1");
  });

  it("left with the passphrase in place (the save was closed), the focus goes back to Download as before", async () => {
    vi.mocked(backUpToFile).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ how: "cancelled", result: RESULT }); }));
    const { user } = renderApp(<ProfileBackups canSwitch={false} />);
    await user.click(screen.getByTestId("backup-open"));
    await user.type(screen.getByTestId("backup-passphrase"), "a long backup passphrase");
    await user.type(screen.getByTestId("backup-confirm"), "a long backup passphrase");
    const download = screen.getByTestId("backup-download");
    download.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("backup-progress")).toHaveFocus());
    await act(async () => { finish(); await new Promise((r) => setTimeout(r, 0)); });
    await waitFor(() => expect(screen.queryByTestId("backup-progress")).toBeNull());
    await waitFor(() => expect(download).toHaveFocus());
    expect(screen.queryByTestId("backup-done")).toBeNull();
  });
});
