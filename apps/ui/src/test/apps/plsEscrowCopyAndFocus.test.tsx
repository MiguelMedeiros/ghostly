// covers: apps.pls-escrow-studio, app.accessibility, payments.escrow.card
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { PlsEscrowStudioHost } from "../../miniapps/PlsEscrowStudioHost";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { escrowXonlyPubkeyFromSecret } from "../../miniapps/plsEscrowStudio/codec";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { tabbables } from "../../hooks/useDismiss";
import { renderApp } from "../render";

/*
 * A Copy in the Studio says what happened on its own label: the status line and the error that say it to a screen
 * reader sit above the tabs, out of sight of a Copy at the end of a long panel. It copies as the rest of the app does
 * (lib/shareLink.ts), with the older route where a WebView refuses the Clipboard API, and a refusal shows the reason the
 * Clipboard API gave. The Studio's dialog and the escrow sheets keep Tab inside, close on Escape or a click on their
 * backdrop, and give the focus back to what opened them.
 */

await loadStudioLocale("en");

const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  vi.restoreAllMocks();
  if (realClipboard) Object.defineProperty(navigator, "clipboard", realClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
  delete (document as { execCommand?: unknown }).execCommand;
});

async function enterFreshKeys(): Promise<void> {
  const key = (fill: number) => escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(fill));
  fireEvent.change(screen.getByTestId("pls-input-buyer-key"), { target: { value: key(0x11) } });
  fireEvent.change(screen.getByTestId("pls-input-seller-key"), { target: { value: key(0x22) } });
  fireEvent.change(screen.getByTestId("pls-input-arbitrator-key"), { target: { value: key(0x33) } });
  await waitFor(() => expect(screen.getByTestId("pls-copy-escrow-block")).toBeEnabled());
}

describe("a Copy in PLS Escrow Studio", () => {
  it("says Copied on its own label as the status line says it", async () => {
    const writeText = vi.fn(async () => {});
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await enterFreshKeys();

    const copy = screen.getByTestId("pls-copy-contract-json");
    expect(copy).toHaveTextContent("Copy pls-agent JSON");
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Copied!"));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("\"signatures\""));
    expect(screen.getByTestId("pls-studio-status")).toHaveTextContent("Copied to clipboard.");
    // Only the Copy that was clicked says so.
    expect(screen.getByTestId("pls-copy-escrow-block")).toHaveTextContent("Copy pls-escrow Block");
  });

  it("says Not copied on its label and shows the Clipboard API's reason when the copy is refused", async () => {
    const writeText = vi.fn(async () => { throw new DOMException("Document is not focused.", "NotAllowedError"); });
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn(() => false) });
    await enterFreshKeys();

    const copy = screen.getByTestId("pls-copy-escrow-block");
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Not copied"));
    const error = screen.getByTestId("pls-studio-copy-error");
    expect(error).toHaveAttribute("role", "alert");
    expect(error).toHaveTextContent("Could not copy to clipboard.");
    expect(screen.getByTestId("pls-studio-status")).toBeEmptyDOMElement();
    await user.click(screen.getByTestId("pls-studio-copy-error-info"));
    expect(screen.getByTestId("pls-studio-copy-error-details")).toHaveTextContent("Document is not focused.");
  });

  it("copies by the older route where there is no Clipboard API, as the rest of the app does", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    await enterFreshKeys();

    const copy = screen.getByTestId("pls-copy-escrow-block");
    await user.click(copy);
    await waitFor(() => expect(copy).toHaveTextContent("Copied!"));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(screen.getByTestId("pls-studio-status")).toHaveTextContent("Copied to clipboard.");
    expect(screen.queryByTestId("pls-studio-copy-error")).toBeNull();
    // The older route's hidden field is gone, and the focus is back on the Copy.
    expect(document.querySelector("body > textarea")).toBeNull();
    expect(copy).toHaveFocus();
  });
});

function Opener({ sheet }: { sheet: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="opener" onClick={() => setOpen(true)}>Open</button>
      {open && sheet(() => setOpen(false))}
    </>
  );
}

describe("the Studio's dialog and the escrow sheets from the keyboard", () => {
  it("keeps Tab and Shift+Tab inside the Studio, and a click on its backdrop gives the focus back to its opener", async () => {
    const { user } = renderApp(<Opener sheet={(close) => <PlsEscrowStudioHost initialTab="builder" onClose={close} />} />);
    const opener = screen.getByTestId("opener");
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "PLS Escrow Studio" });
    await waitFor(() => expect(screen.getByTestId("pls-tab-builder")).toHaveFocus());

    const stops = tabbables(dialog);
    const first = stops[0]!, last = stops[stops.length - 1]!;
    expect(first).not.toBe(last);
    last.focus();
    await user.tab();
    expect(first).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();

    const backdrop = screen.getByTestId("pls-escrow-studio-backdrop");
    // A press that starts inside and ends on the backdrop is a drag out of the dialog: it stays.
    fireEvent.pointerDown(dialog);
    fireEvent.pointerUp(backdrop);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.pointerDown(backdrop);
    fireEvent.pointerUp(backdrop);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(opener).toHaveFocus();
  });

  it("gives the focus back to its opener when the Studio's ✕ closes it", async () => {
    const { user } = renderApp(<Opener sheet={(close) => <PlsEscrowStudioHost initialTab="evidence" onClose={close} />} />);
    const opener = screen.getByTestId("opener");
    await user.click(opener);
    await user.click(await screen.findByTestId("pls-studio-close"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(opener).toHaveFocus();
  });

  it("keeps Tab inside Create escrow, closes it on Escape or its backdrop, and gives the focus back each time", async () => {
    const { user } = renderApp(<Opener sheet={(close) => <CreateEscrowModal linkId="group:grp_1" onClose={close} />} />);
    const opener = screen.getByTestId("opener");

    await user.click(opener);
    const modal = screen.getByTestId("create-escrow-modal");
    const stops = tabbables(modal);
    stops[stops.length - 1]!.focus();
    await user.tab();
    expect(stops[0]).toHaveFocus();
    await user.tab({ shift: true });
    expect(stops[stops.length - 1]).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("create-escrow-modal")).toBeNull());
    expect(opener).toHaveFocus();

    await user.click(opener);
    const backdrop = screen.getByTestId("create-escrow-modal").parentElement!;
    fireEvent.pointerDown(backdrop);
    fireEvent.pointerUp(backdrop);
    await waitFor(() => expect(screen.queryByTestId("create-escrow-modal")).toBeNull());
    expect(opener).toHaveFocus();
    expect(within(document.body).queryByRole("dialog")).toBeNull();
  });
});
