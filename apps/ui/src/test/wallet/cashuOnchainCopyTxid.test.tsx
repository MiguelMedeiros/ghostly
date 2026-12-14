import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TxidInlineActions } from "../../components/wallet/CashuOnchainWithdraw";
import { renderApp } from "../render";

// covers: wallet.cashu.onchain-swap.ui, app.accessibility

const SAMPLE_TXID = "7f4e9a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789ab";

const clipboard = (writeText: unknown) =>
  Object.defineProperty(navigator, "clipboard", {
    value: writeText === undefined ? undefined : { writeText, readText: async () => "" },
    configurable: true,
  });

const execCommand = (works: boolean) => {
  const run = vi.fn(() => works);
  Object.defineProperty(document, "execCommand", { value: run, configurable: true });
  return run;
};

const savedClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  if (savedClipboard) Object.defineProperty(navigator, "clipboard", savedClipboard);
  delete (document as { execCommand?: unknown }).execCommand;
});

describe("Cashu Layer 1 Copy txid feedback and live status", () => {
  it("announces Copied in a pre-mounted role=status live region when copying succeeds", async () => {
    const writeText = vi.fn(async () => {});
    renderApp(
      <TxidInlineActions
        txid={SAMPLE_TXID}
        walletMode="testnet"
        bitcoinNetwork="signet"
        copyTestId="txid-copy"
        explorerTestId="txid-explorer"
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("");

    clipboard(writeText);
    act(() => screen.getByTestId("txid-copy").click());

    await waitFor(() => expect(screen.getByTestId("txid-copy")).toHaveTextContent("Copied!"));
    expect(status).toHaveTextContent("Copied!");
    expect(writeText).toHaveBeenCalledWith(SAMPLE_TXID);
  });

  it("shows and announces Not copied in the profile language when clipboard access fails", async () => {
    renderApp(
      <TxidInlineActions
        txid={SAMPLE_TXID}
        walletMode="testnet"
        bitcoinNetwork="signet"
        copyTestId="txid-copy"
        explorerTestId="txid-explorer"
      />,
      { language: "pt" },
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("");

    clipboard(vi.fn(async () => { throw new DOMException("Denied", "NotAllowedError"); }));
    execCommand(false);

    act(() => screen.getByTestId("txid-copy").click());

    await waitFor(() => expect(screen.getByTestId("txid-copy")).toHaveTextContent("Não copiado"));
    expect(status).toHaveTextContent("Não copiado");
  });
});
