// covers: payments.escrow.card
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EscrowView } from "@ghostly/browser/engine/escrowOps";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { fakeEngine, walletView } from "../fakeEngine";
import { bitcoinSource } from "../payments/fixtures";
import { renderApp } from "../render";

describe("CreateEscrowModal defaults contract network to the connected Testnet Bitcoin wallet", () => {
  afterEach(() => {
    fakeEngine.reset();
  });

  it("defaults to Mutinynet when the connected Testnet Bitcoin wallet is on mutinynet", async () => {
    fakeEngine.setState({
      wallet: walletView({
        mode: "testnet",
        bitcoin: bitcoinSource({ mode: "testnet", status: "ready", network: "mutinynet" }),
      }),
    });

    const calls: { network?: string }[] = [];
    const onClose = vi.fn();
    const { engine, user, unmount } = renderApp(
      <CreateEscrowModal linkId="group:grp_discord" onClose={onClose} />,
      { language: "en" },
    );
    engine.on("escrowPropose", (params) => {
      calls.push(params);
      return { escrow: {} as EscrowView };
    });

    expect(screen.getByTestId("create-escrow-network-badge")).toHaveTextContent(/Mutinynet/i);
    fireEvent.change(screen.getByTestId("create-escrow-terms"), {
      target: { value: "Discord Thursday live Mutinynet test" },
    });
    await user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls[0]?.network).toBe("mutinynet");
    unmount();
  });

  it("defaults to Testnet4 when the connected Testnet Bitcoin source is on testnet/testnet4 and still allows manual Advanced override", async () => {
    fakeEngine.setState({
      wallet: walletView({
        mode: "testnet",
        bitcoin: bitcoinSource({ mode: "testnet", status: "ready", network: "testnet" }),
      }),
    });

    const calls: { network?: string }[] = [];
    const onClose = vi.fn();
    const { engine, user, unmount } = renderApp(
      <CreateEscrowModal linkId="group:grp_discord" onClose={onClose} />,
      { language: "en" },
    );
    engine.on("escrowPropose", (params) => {
      calls.push(params);
      return { escrow: {} as EscrowView };
    });

    expect(screen.getByTestId("create-escrow-network-badge")).toHaveTextContent(/Testnet4/i);

    await user.click(screen.getByTestId("create-escrow-advanced-toggle"));
    expect(screen.getByTestId("create-escrow-network-testnet4")).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByTestId("create-escrow-network-mutinynet"));
    expect(screen.getByTestId("create-escrow-network-mutinynet")).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(screen.getByTestId("create-escrow-terms"), {
      target: { value: "Switched manually to Mutinynet" },
    });
    await user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls[0]?.network).toBe("mutinynet");
    unmount();
  });

  it("falls back to Signet when no Testnet Bitcoin wallet is connected", async () => {
    fakeEngine.setState({
      wallet: walletView({
        mode: "testnet",
        bitcoin: bitcoinSource({ mode: "testnet", status: "none", providerId: undefined }),
      }),
    });

    const calls: { network?: string }[] = [];
    const onClose = vi.fn();
    const { engine, user, unmount } = renderApp(
      <CreateEscrowModal linkId="group:grp_discord" onClose={onClose} />,
      { language: "en" },
    );
    engine.on("escrowPropose", (params) => {
      calls.push(params);
      return { escrow: {} as EscrowView };
    });

    expect(screen.getByTestId("create-escrow-network-badge")).toHaveTextContent(/Signet/i);
    fireEvent.change(screen.getByTestId("create-escrow-terms"), {
      target: { value: "No wallet connected fallback" },
    });
    await user.click(screen.getByTestId("create-escrow-submit"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(calls[0]?.network).toBe("signet");
    unmount();
  });
});
