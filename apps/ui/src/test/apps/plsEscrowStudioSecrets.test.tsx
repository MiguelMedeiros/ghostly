// covers: apps.pls-escrow-studio, app.composer.secret-guard
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { escrowXonlyPubkeyFromSecret } from "../../miniapps/plsEscrowStudio/codec";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The Market's signing key is a secret: its Copy is the app's sensitive copy (`copySecret`), as a seed's or an nsec's,
 * and when that copy is refused the key is shown to copy by hand. Developer tools' Send to chat asks first, as the
 * composer does, when what it sends holds a secret, or the listing's own signing key.
 */

await loadStudioLocale("en");

const CHAT = { linkId: "link-1", contactName: "Ana" };
const NSEC = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";

let secret: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
let page: ReturnType<typeof vi.fn>;
let sent: ReturnType<typeof vi.fn<(params: { linkId: string; text: string }) => { error: null }>>;
beforeEach(() => {
  secret = vi.fn(async (_text: string) => {});
  fakeEngine.copySecret = secret;
  sent = vi.fn((_params: { linkId: string; text: string }) => ({ error: null }));
  fakeEngine.on("sendMessage", sent);
});
afterEach(() => { fakeEngine.copySecret = undefined; });

async function signListing(user: ReturnType<typeof renderApp>["user"]): Promise<string> {
  const key = (screen.getByTestId("pls-pub-secret") as HTMLInputElement).value;
  await user.click(screen.getByTestId("pls-pub-sign"));
  await screen.findByTestId("pls-pub-copy-secret");
  return key;
}

describe("PLS Escrow Studio's signing key and Send to chat", () => {
  it("copies the Market's signing key as a secret, never through the page's clipboard", async () => {
    const { user } = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />);
    page = vi.spyOn(navigator.clipboard, "writeText") as unknown as ReturnType<typeof vi.fn>;
    const key = await signListing(user);

    await user.click(screen.getByTestId("pls-pub-copy-secret"));
    await waitFor(() => expect(secret).toHaveBeenCalledWith(key));
    expect(page).not.toHaveBeenCalled();
    expect(await screen.findByTestId("pls-studio-status")).toHaveTextContent("Copied to clipboard.");
  });

  it("shows the signing key to copy by hand when its sensitive copy is refused", async () => {
    secret.mockRejectedValueOnce(new Error("copy refused"));
    const { user } = renderApp(<PlsEscrowStudio initialTab="market" onClose={() => {}} />);
    page = vi.spyOn(navigator.clipboard, "writeText") as unknown as ReturnType<typeof vi.fn>;
    const key = await signListing(user);
    expect(screen.getByTestId("pls-pub-signed-key")).not.toHaveTextContent(key);

    await user.click(screen.getByTestId("pls-pub-copy-secret"));
    expect(await screen.findByTestId("pls-studio-copy-error")).toBeInTheDocument();
    expect(screen.getByTestId("pls-pub-signed-key")).toHaveTextContent(key);
    expect(page).not.toHaveBeenCalled();
  });

  it("asks before it sends a listing whose words hold a secret, and sends it only when told to", async () => {
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialTab="market" onClose={() => {}} />);
    fireEvent.change(screen.getByTestId("pls-pub-desc"), { target: { value: `Reach me: ${NSEC}` } });
    await signListing(user);

    await user.click(screen.getByTestId("pls-pub-send-chat"));
    expect(await screen.findByTestId("secret-guard")).toHaveAttribute("data-kind", "nsec");
    expect(sent).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("secret-guard-cancel"));
    expect(screen.queryByTestId("secret-guard")).toBeNull();
    expect(sent).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("pls-pub-send-chat"));
    await user.click(await screen.findByTestId("secret-guard-send"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  });

  it("asks before it sends a listing that holds its own signing key", async () => {
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialTab="market" onClose={() => {}} />);
    const key = (screen.getByTestId("pls-pub-secret") as HTMLInputElement).value;
    fireEvent.change(screen.getByTestId("pls-pub-summary"), { target: { value: key } });
    await signListing(user);

    await user.click(screen.getByTestId("pls-pub-send-chat"));
    expect(await screen.findByTestId("secret-guard")).toHaveAttribute("data-kind", "hex-key");
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends a listing with no secret in it without asking", async () => {
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialTab="market" onClose={() => {}} />);
    await signListing(user);
    await user.click(screen.getByTestId("pls-pub-send-chat"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("secret-guard")).toBeNull();
  });

  it("asks before it sends a contract whose title holds a secret", async () => {
    const { user } = renderApp(<PlsEscrowStudio chat={CHAT} initialMode="advanced" onClose={() => {}} />);
    const key = (fill: number) => escrowXonlyPubkeyFromSecret(new Uint8Array(32).fill(fill));
    fireEvent.change(screen.getByTestId("pls-input-buyer-key"), { target: { value: key(0x11) } });
    fireEvent.change(screen.getByTestId("pls-input-seller-key"), { target: { value: key(0x22) } });
    fireEvent.change(screen.getByTestId("pls-input-arbitrator-key"), { target: { value: key(0x33) } });
    fireEvent.change(screen.getByTestId("pls-input-title"), { target: { value: `Key ${NSEC}` } });
    await waitFor(() => expect(screen.getByTestId("pls-send-escrow-chat")).toBeEnabled());

    await user.click(screen.getByTestId("pls-send-escrow-chat"));
    expect(await screen.findByTestId("secret-guard")).toHaveAttribute("data-kind", "nsec");
    expect(sent).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("secret-guard-send"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  });
});
