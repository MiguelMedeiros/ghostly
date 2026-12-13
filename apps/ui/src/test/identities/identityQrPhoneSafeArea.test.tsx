import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserHost } from "@ghostly/browser/host";
import { OIDC_PROVIDERS } from "@ghostly/browser/proofs/oidc/providers";
import { LinkQrDialog } from "../../components/chat/LinkQrDialog";
import { AddIdentityDialog } from "../../components/identities/AddIdentityDialog";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.responsive, proofs.picker, invite.qr.show

const SAFE_BACKDROP = [
  "pt-[max(1rem,env(safe-area-inset-top))]",
  "pb-[max(1rem,env(safe-area-inset-bottom))]",
  "pl-[max(1rem,env(safe-area-inset-left))]",
  "pr-[max(1rem,env(safe-area-inset-right))]",
  "[[data-keyboard=true]_&]:pb-2",
  "max-md:p-0",
];

function configureOidc() {
  const saved = { google: OIDC_PROVIDERS.google.clientIds, microsoft: OIDC_PROVIDERS.microsoft.clientIds };
  OIDC_PROVIDERS.google.clientIds = { web: "google-client" };
  OIDC_PROVIDERS.microsoft.clientIds = { web: "microsoft-client" };
  (fakeEngine as BrowserHost).oidc = { platform: "web", open: () => new Promise(() => {}) };
  return () => {
    Object.assign(OIDC_PROVIDERS.google, { clientIds: saved.google });
    Object.assign(OIDC_PROVIDERS.microsoft, { clientIds: saved.microsoft });
    delete (fakeEngine as BrowserHost).oidc;
  };
}

describe("AddIdentityDialog and LinkQrDialog landscape safe areas and touch targets", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("pads AddIdentityDialog's backdrop for all 4 safe areas, caps the card with max-h-full, and sizes Close and form controls to 44px on touch screens", async () => {
    restore = configureOidc();
    const { user } = renderApp(<AddIdentityDialog onClose={() => {}} />);
    const dialog = screen.getByTestId("add-identity");
    expect(dialog.parentElement).toHaveClass(...SAFE_BACKDROP);
    expect(dialog.parentElement).not.toHaveClass("p-4");
    expect(dialog).toHaveClass("max-h-full");
    expect(dialog).not.toHaveClass("max-h-[90dvh]");

    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(close).toHaveClass("touch:w-[44px]", "touch:h-[44px]");

    await user.click(screen.getByTestId("add-identity-domain"));
    expect(within(dialog).getByRole("button", { name: "Back" })).toHaveClass("touch:min-h-11");
    expect(screen.getByTestId("add-identity-subject")).toHaveClass("touch:min-h-11");
    expect(screen.getByTestId("add-identity-start")).toHaveClass("touch:min-h-11");

    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    await user.click(screen.getByTestId("add-identity-oidc"));
    const radios = within(screen.getByTestId("add-identity-subject")).getAllByRole("radio");
    expect(radios.length).toBeGreaterThan(0);
    for (const radio of radios) expect(radio).toHaveClass("touch:min-h-11");
  });

  it("pads LinkQrDialog's backdrop for all 4 safe areas, caps the card with max-h-full, and sizes the link input to 44px on touch screens", () => {
    renderApp(<LinkQrDialog title="Invite link" url="https://app.ghostly.tools/#/join/example" onClose={() => {}} />);
    const dialog = screen.getByTestId("link-qr");
    expect(dialog.parentElement).toHaveClass(...SAFE_BACKDROP);
    expect(dialog.parentElement).not.toHaveClass("p-4");
    expect(dialog).toHaveClass("max-h-full");
    expect(dialog).not.toHaveClass("max-h-[90dvh]");
    expect(screen.getByTestId("link-qr-url")).toHaveClass("touch:min-h-11");
  });
});
