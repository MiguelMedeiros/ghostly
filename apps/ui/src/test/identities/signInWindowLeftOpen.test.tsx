// covers: proofs.oidc.callback.extension, proofs.atproto.oauth, proofs.atproto.remove
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newIdentityBinding } from "@ghostly/core";
import type { BrowserHost } from "@ghostly/browser/host";
import type { AtprotoWindow } from "@ghostly/browser/proofs/atproto/oauth";
import type { OidcWindow } from "@ghostly/browser/proofs/oidc/flow";
import { OIDC_PROVIDERS } from "@ghostly/browser/proofs/oidc/providers";
import { IDENTITY_PROVIDERS } from "@ghostly/browser/proofs/registry";
import { AddIdentityDialog } from "../../components/identities/AddIdentityDialog";
import { IdentityProofsSection } from "../../components/identities/IdentityProofsSection";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import { now, proofView } from "./views";

/**
 * The extension signs in through Chrome's own window, which Chrome gives no way to close: a sign-in stopped in Ghostly
 * leaves it open. The host says so (`signInWindowOpen`), and the page tells the person to close it.
 */
const host = fakeEngine as BrowserHost;
const provider = (id: string) => IDENTITY_PROVIDERS.find((p) => p.id === id)!;
const OPEN = "The sign-in window is still open: close it. Signing in there now does nothing.";

/** Chrome's window as the extension has it: open from the first authorize on, and close() leaves it open. */
let windowOpen = false;
const closes: string[] = [];
function waitsForCancel(signal: AbortSignal): Promise<string> {
  windowOpen = true;
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Sign-in cancelled")), { once: true }));
}
const oidcWindow: OidcWindow = { redirectUri: "https://ext.chromiumapp.org/oidc", authorize: (_url, signal) => waitsForCancel(signal), close: () => { closes.push("oidc"); } };
const atprotoWindow: AtprotoWindow = { redirectUri: "https://ext.chromiumapp.org/atproto", authorize: (_url, _state, signal) => waitsForCancel(signal), close: () => { closes.push("atproto"); } };

let savedIds: { google: typeof OIDC_PROVIDERS.google.clientIds; microsoft: typeof OIDC_PROVIDERS.microsoft.clientIds };
beforeEach(() => {
  windowOpen = false; closes.length = 0;
  savedIds = { google: OIDC_PROVIDERS.google.clientIds, microsoft: OIDC_PROVIDERS.microsoft.clientIds };
  OIDC_PROVIDERS.google.clientIds = { web: "google-client" };
  OIDC_PROVIDERS.microsoft.clientIds = { web: "microsoft-client" };
  host.oidc = { platform: "web", open: () => Promise.resolve(oidcWindow) };
  host.atproto = { platform: "web", open: () => Promise.resolve(atprotoWindow) };
});
afterEach(() => {
  Object.assign(OIDC_PROVIDERS.google, { clientIds: savedIds.google });
  Object.assign(OIDC_PROVIDERS.microsoft, { clientIds: savedIds.microsoft });
  delete host.oidc; delete host.atproto; delete host.signInWindowOpen;
  vi.restoreAllMocks();
});

/** Identities → Add → Account at a provider → Google, up to Chrome's window waiting for the sign-in. */
async function signingInWithGoogle() {
  const onClose = vi.fn();
  const shown = renderApp(<AddIdentityDialog onClose={onClose} />);
  const { user, engine } = shown;
  engine.on("beginIdentityProof", ({ provider: id, subject, validityDays = 30 }) =>
    ({ draftId: "draft-1", binding: newIdentityBinding({ provider: id, subject: provider(id).subject.normalize(subject), validitySeconds: validityDays * 86400 }).binding }));
  engine.on("cancelIdentityProof", () => undefined);
  await user.click(screen.getByTestId("add-identity-oidc"));
  await user.click(screen.getByRole("radio", { name: "Google" }));
  await user.click(screen.getByTestId("add-identity-start"));
  await user.click(await screen.findByTestId("add-identity-finish"));
  await vi.waitFor(() => expect(windowOpen).toBe(true));
  return { ...shown, onClose };
}

describe("a sign-in stopped while its window cannot be closed", () => {
  it("Cancel on a provider's sign-in goes back to the form, cancels the draft and says to close the window", async () => {
    host.signInWindowOpen = () => windowOpen;
    const { user, engine, onClose } = await signingInWithGoogle();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(engine.callsTo("cancelIdentityProof")).toEqual([{ draftId: "draft-1" }]);
    expect(await screen.findByTestId("add-identity-start")).toHaveTextContent("Continue");
    expect(screen.getByTestId("add-identity-error")).toHaveTextContent("Cancelled. Nothing was saved.");
    expect(screen.getByTestId("add-identity-error-next")).toHaveTextContent(OPEN);
    // The flow let its window go (which the extension cannot close), and nothing else is said over the notice.
    await vi.waitFor(() => expect(closes).toEqual(["oidc"]));
    expect(screen.queryByTestId("add-identity-progress")).not.toBeInTheDocument();
    // The Cancel pressed went with the steps: the keys go to the form's first control, not to the page.
    expect(screen.getByRole("combobox", { name: "Sign with" })).toHaveFocus();
  });

  it("where the window closes with the flow (a web popup), Cancel still closes the dialog as before", async () => {
    const { user, engine, onClose } = await signingInWithGoogle();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(engine.callsTo("cancelIdentityProof")).toEqual([{ draftId: "draft-1" }]);
  });

  it("Cancel during a Bluesky sign-in says to close the window, only when the host says it is still open", async () => {
    const atproto = provider("atproto");
    // The account looked up: the sign-in window opens and waits for the person.
    for (const s of atproto.signers) if (s.kind === "in-app") vi.spyOn(s, "run").mockImplementation(async (ctx) => { await (await host.atproto!.open()).authorize("https://pds.example/oauth/authorize", "s", ctx.signal); });
    for (const leftOpen of [true, false]) {
      windowOpen = false;
      host.signInWindowOpen = leftOpen ? () => windowOpen : undefined;
      const { user, unmount } = renderApp(<AddIdentityDialog onClose={() => {}} />);
      await user.click(screen.getByTestId("add-identity-atproto"));
      await user.type(screen.getByTestId("add-identity-field-handle"), "alice.bsky.social");
      await user.click(screen.getByTestId("add-identity-start"));
      await vi.waitFor(() => expect(windowOpen).toBe(true));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByTestId("add-identity-error")).toHaveTextContent("Cancelled. Nothing was saved.");
      if (leftOpen) expect(screen.getByTestId("add-identity-error-next")).toHaveTextContent(OPEN);
      else expect(screen.queryByTestId("add-identity-error-next")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("Keep while a Bluesky record's take-down waits for its sign-in says to close the window", async () => {
    host.signInWindowOpen = () => windowOpen;
    vi.spyOn(provider("atproto").unpublish!, "run").mockImplementation((_proof, ctx) => waitsForCancel(ctx.signal).then(() => {}));
    const { user, engine } = renderApp(<IdentityProofsSection />);
    act(() => engine.update({ identityProofs: [proofView({ id: "bsky", provider: "atproto", subject: "did:plc:z72i7hdynmk6r22z27h6tvur", key: "k".repeat(52),
      verified: { subject: "did:plc:z72i7hdynmk6r22z27h6tvur", source: "Record signed with the account's key, from pds.example.com", display: { name: "@alice.bsky.social", source: "Handle checked both ways", fetchedAt: now() } } })] }));
    await user.click(screen.getAllByTestId("identity-proof")[0]);
    await user.click(screen.getByTestId("identity-proof-remove"));
    await user.click(screen.getByTestId("identity-proof-remove-confirm"));
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(await screen.findByText(OPEN)).toBeInTheDocument();
    expect(engine.callsTo("removeIdentityProof")).toEqual([]);
    expect(screen.getByTestId("identity-proof-remove")).toHaveFocus();
  });
});
