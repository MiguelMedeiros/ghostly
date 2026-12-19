import "fake-indexeddb/auto";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EscrowSummaryView } from "@ghostly/browser/engine/escrowOps";
import { engine } from "@ghostly/browser/platform/engine";
import { ActiveEscrowBar } from "../../components/ActiveEscrowBar";
import { clearAllData } from "../../lib/clearData";
import { deleteProfile } from "../../lib/profileData";
import { registerProfile } from "../../lib/profiles";
import { setStorageProfile } from "../../lib/storage";
import { renderApp } from "../render";

// covers: app.clear-data, profiles.delete

vi.mock("@ghostly/browser/shared/fileBytes", async (importOriginal) => ({ ...await importOriginal<object>(), removeFileBytes: vi.fn(async () => {}) }));
vi.mock("../../lib/wakePush", async (importOriginal) => ({ ...await importOriginal<object>(), pushPlatform: () => null }));

const CHAT = "chat_secretlinkid01";
const ESCROW = "esc_private01ab";
/** Where an older version kept the minimized bars, for every profile of the tab. */
const OLD_KEY = "ghostly_minimized_escrow_bars_v1";

const proposed: EscrowSummaryView = {
  id: ESCROW,
  linkId: CHAT,
  title: "Design milestone",
  state: "proposed",
  network: "mutinynet",
  collateralType: "taproot-v0",
  amountSats: 10_000,
  sellerBondSats: 0,
  totalCollateralSats: 10_000,
  confirmations: 0,
  minConfirmations: 1,
  timelockBlocks: 0,
  termsHash: "ab".repeat(32),
  addressMismatch: false,
  boundKeysCount: 1,
  roleSlots: {
    buyer: { label: "Buyer", bound: true, signed: false, open: false },
    seller: { label: "Open", bound: false, signed: false, open: true },
    arbitrator: { label: "Open", bound: false, signed: false, open: true },
  },
  updatedAt: 1_760_000_100_000,
};

async function minimizedBar() {
  const view = renderApp(<ActiveEscrowBar linkId={CHAT} />);
  view.engine.setState({ escrows: [proposed] });
  await view.user.click(await screen.findByTestId("active-escrow-minimize"));
  expect(screen.getByTestId("active-escrow-restore-pill")).toBeInTheDocument();
  return view;
}

const tabSession = () => Array.from({ length: sessionStorage.length }, (_, i) => {
  const key = sessionStorage.key(i)!;
  return `${key}=${sessionStorage.getItem(key)}`;
}).join("\n");

afterEach(() => { vi.restoreAllMocks(); setStorageProfile(""); sessionStorage.clear(); });

describe("The escrow bars a person minimized stay out of the tab's session (WISP 04)", () => {
  it("minimizing writes nothing there, and Clear all data forgets them in this page", async () => {
    const view = await minimizedBar();
    expect(tabSession()).not.toContain(CHAT);
    expect(tabSession()).not.toContain(ESCROW);
    view.unmount();

    vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    await clearAllData();
    vi.restoreAllMocks();

    renderApp(<ActiveEscrowBar linkId={CHAT} />).engine.setState({ escrows: [proposed] });
    expect(await screen.findByTestId("active-escrow-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("active-escrow-restore-pill")).not.toBeInTheDocument();
  });

  it("Clear all data drops what an older version kept of them in the tab's session", async () => {
    sessionStorage.setItem(OLD_KEY, JSON.stringify({ [`${CHAT}\n${ESCROW}`]: "join:sa" }));
    vi.spyOn(engine, "call").mockResolvedValue(undefined as never);
    await clearAllData();
    expect(sessionStorage.getItem(OLD_KEY)).toBeNull();
  });

  it("Delete profile drops it too: a profile switch in the same tab kept it", async () => {
    const work = "abcdefghij";
    registerProfile(work, "Work");
    sessionStorage.setItem(OLD_KEY, JSON.stringify({ [`${CHAT}\n${ESCROW}`]: "join:sa" }));
    await deleteProfile(work);
    expect(sessionStorage.getItem(OLD_KEY)).toBeNull();
  });
});
