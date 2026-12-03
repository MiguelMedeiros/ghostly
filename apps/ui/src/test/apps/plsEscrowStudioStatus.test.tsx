// covers: apps.pls-escrow-studio, app.accessibility
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { escrowXonlyPubkeyFromSecret } from "../../miniapps/plsEscrowStudio/codec";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The Studio's status line (Copied, Sent to chat, the golden vector loaded, an arbitrator selected) is a live region
 * that is there, empty, from the start: one added together with its first line often does not read that line out. A
 * send to the chat that failed is an error with what to do next, never a line in that status.
 */

await loadStudioLocale("en");

const CHAT = { linkId: "link-1", contactName: "Ana" };
const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, "clipboard", realClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

/** Three fresh keys, none of them a sample's: Copy and Send to chat are enabled. */
async function enterFreshKeys(): Promise<void> {
  const key = (fill: number) => escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(fill));
  fireEvent.change(screen.getByTestId("pls-input-buyer-key"), { target: { value: key(0x11) } });
  fireEvent.change(screen.getByTestId("pls-input-seller-key"), { target: { value: key(0x22) } });
  fireEvent.change(screen.getByTestId("pls-input-arbitrator-key"), { target: { value: key(0x33) } });
  await waitFor(() => expect(screen.getByTestId("pls-copy-escrow-block")).toBeEnabled());
}

describe("PLS Escrow Studio's status line and a failed send", () => {
  it("has the status line, empty, before anything is said, and says the first line in it", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    const status = screen.getByTestId("pls-studio-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toBeEmptyDOMElement();

    await user.click(screen.getByTestId("pls-load-golden"));
    expect(screen.getByTestId("pls-studio-status")).toBe(status);
    expect(status).toHaveTextContent("Loaded pinned WISP 208 Signet golden vector.");
  });

  it("says Copied in the status line that was already there", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
    const { user } = renderApp(<PlsEscrowStudio initialMode="advanced" onClose={() => {}} />);
    const status = screen.getByTestId("pls-studio-status");
    await enterFreshKeys();
    expect(status).toBeEmptyDOMElement();

    await user.click(screen.getByTestId("pls-copy-escrow-block"));
    await waitFor(() => expect(status).toHaveTextContent("Copied to clipboard."));
    expect(screen.getByTestId("pls-studio-status")).toBe(status);
  });

  it("shows a failed send as an error with its next step, and the status line says nothing went right", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
    fakeEngine.on("sendMessage", () => ({ error: "No data link to this contact" }));
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialMode="advanced" onClose={() => {}} />);
    const status = screen.getByTestId("pls-studio-status");
    await enterFreshKeys();
    await user.click(screen.getByTestId("pls-copy-escrow-block"));
    await waitFor(() => expect(status).toHaveTextContent("Copied to clipboard."));

    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    const failed = await screen.findByTestId("pls-studio-send-error");
    expect(failed).toHaveAttribute("role", "alert");
    expect(failed).toHaveAttribute("data-tone", "error");
    expect(screen.getByTestId("pls-studio-send-error-title")).toHaveTextContent("Could not send message to chat.");
    expect(screen.getByTestId("pls-studio-send-error-next").textContent).toBe("Check that \u2068Ana\u2069 is online, then try again.");
    await user.click(screen.getByTestId("pls-studio-send-error-info"));
    expect(screen.getByTestId("pls-studio-send-error-details")).toHaveTextContent("No data link to this contact");
    // The status line, still the same element, no longer says the copy went through, nor anything about the send.
    expect(screen.getByTestId("pls-studio-status")).toBe(status);
    expect(status).toBeEmptyDOMElement();

    // Sent on the next try: the error goes, the status line says so.
    fakeEngine.on("sendMessage", () => ({ error: null }));
    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    await waitFor(() => expect(status).toHaveTextContent("Sent to chat."));
    expect(screen.queryByTestId("pls-studio-send-error")).toBeNull();
  });

  it("shows an engine that throws on send as the same error", async () => {
    fakeEngine.on("sendMessage", () => {
      throw new Error("Engine stopped");
    });
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialMode="advanced" onClose={() => {}} />);
    await enterFreshKeys();
    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    expect(await screen.findByTestId("pls-studio-send-error-title")).toHaveTextContent("Could not send message to chat.");
    expect(screen.getByTestId("pls-studio-status")).toBeEmptyDOMElement();
    await user.click(screen.getByTestId("pls-studio-send-error-info"));
    expect(screen.getByTestId("pls-studio-send-error-details")).toHaveTextContent("Engine stopped");
  });
});
