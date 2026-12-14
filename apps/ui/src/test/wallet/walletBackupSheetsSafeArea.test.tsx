import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { BackupProgress } from "../../components/BackupProgress";
import { WalletTotals } from "../../components/wallet/WalletTotals";
import type { WalletState } from "../../lib/platform";
import type { InstanceCard } from "../../components/walletCardData";
import { renderApp } from "../render";

// covers: app.mobile-layout, wallet.balance.total, backup.progress

const viewport = (width: number, height = 800) =>
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

afterEach(() => viewport(1024, 768));

const walletState = {
  mode: "testnet",
  cashuBalance: 10_000,
  mints: [{ url: "https://testnut.cashu.space", balance: 10_000 }],
} as unknown as WalletState;

const walletCards: InstanceCard[] = [
  {
    id: "cashu:testnet",
    kind: "cashu",
    network: "testnet",
    name: "Cashu",
    balance: 10_000,
    ready: true,
    state: "ready",
  } as unknown as InstanceCard,
];

describe("WalletTotals and BackupProgress sheets on phones: safe-area insets and bottom padding", () => {
  it("pads the phone WalletTotals sheet for horizontal safe-area insets and caps its height below the top safe area", async () => {
    viewport(667, 375);
    const { user } = renderApp(<WalletTotals state={walletState} network="testnet" cards={walletCards} />);
    await user.click(screen.getByTestId("wallet-total-bitcoin"));

    const sheet = screen.getByTestId("wallet-total-breakdown");
    expect(sheet).toHaveAttribute("data-side", "bottom");
    expect(sheet).toHaveClass(
      "pl-[env(safe-area-inset-left)]",
      "pr-[env(safe-area-inset-right)]",
      "max-h-[min(88dvh,calc(100dvh_-_env(safe-area-inset-top)_-_1rem))]",
    );
    expect(within(sheet).getByTestId("wallet-total-close")).toHaveClass("max-md:min-h-[44px]", "max-md:min-w-[44px]");
  });

  it("keeps 1rem + safe-area-inset-bottom padding on BackupProgress (without .pb-safe overriding pb-4) and pads side insets", () => {
    viewport(667, 375);
    renderApp(
      <BackupProgress
        job={{ kind: "backup", sealed: true, stage: "writing", files: 2, filesTotal: 5, bytes: 1024, bytesTotal: 4096 }}
        onCancel={vi.fn()}
      />,
    );
    const sheet = screen.getByTestId("backup-progress");
    expect(sheet).toHaveAttribute("data-side", "bottom");
    expect(sheet).toHaveClass(
      "pb-[calc(1rem+env(safe-area-inset-bottom))]",
      "pl-[max(1rem,env(safe-area-inset-left))]",
      "pr-[max(1rem,env(safe-area-inset-right))]",
    );
    expect(sheet).not.toHaveClass("pb-safe");
  });
});
