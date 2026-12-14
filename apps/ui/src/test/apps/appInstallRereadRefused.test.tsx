// covers: apps.page
import { screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, InstalledAppView } from "@ghostly/browser/engine/apps";
import { AppInstallDialog } from "../../components/apps/AppInstallDialog";
import { appErrorText } from "../../lib/apps/errors";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { translateWith } from "../../locales/translate";
import { LOCALES as locales } from "../i18n/locales";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * Install refused for what it asks (or a store's hold, or held too long) reads the app again. That read refused in a
 * way trying again cannot change (the store no longer lists it, another app or an older version at the link, the
 * link's host refused) turned Install off and offered Try again, which was refused the same way at every press, while
 * the screen's status said to look at what it asks again. Refused for good, the screen says why, offers neither
 * Install nor Try again, and the focus goes to the screen. A failure trying again may change still waits for it.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
const t = translateWith(locales.en, "en");

const preview = (): AppPreview => ({
  digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "new", asks: ["chat"],
  run: { status: "ok" }, listedBy: [], unknownPublisher: true, stage: `${DIGEST}\nscreen`,
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess with a contact",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
});
const installed = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact",
  version: "1.2.0", sequence: 7, digest: DIGEST, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
  run: { status: "ok" }, listedBy: [], unknownPublisher: true,
});

let read: () => AppPreview;
let refusal: string | null;
beforeEach(() => {
  forgetInstalledApps();
  read = preview;
  refusal = "permissions-changed: This install now asks for chat, name; look at it again";
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => [])
    .on("appPreview", () => read())
    .on("appInstall", () => { if (refusal) throw new Error(refusal); return installed(); });
});
afterEach(() => { forgetInstalledApps(); vi.restoreAllMocks(); });

const fails = (message: string) => () => { throw new Error(message); };

/** Refused for good: what each says, and nothing on the screen installs or tries again. */
async function expectRefused(message: string) {
  const line = appErrorText(new Error(message), t);
  const dialog = screen.getByTestId("app-install");
  expect(await within(dialog).findByTestId("app-install-error")).toHaveTextContent(line);
  await waitFor(() => expect(within(dialog).queryByTestId("app-install-confirm")).toBeNull());
  expect(within(dialog).queryByTestId("app-install-retry")).toBeNull();
  const said = screen.getByTestId("app-install-said");
  expect(said).toHaveTextContent(line);
  expect(said).not.toHaveTextContent(t("apps.install.asksChanged"));
  expect(dialog).toHaveAccessibleDescription(line);
  await waitFor(() => expect(document.activeElement).toBe(dialog));
  return dialog;
}

const PERMANENT = [
  "not-listed: This store does not list this app",
  "unlisted: This store does not list this version",
  "other-app: The link holds another app",
  "rollback: Older than the installed version",
  "host: Only https links",
  "not-offered: Not a built-in app",
  "removed: Removed by Ana's store: It sends spam",
  "revoked: Its publisher revoked this version",
  "equivocation: Two versions under one number",
  "bad-signature: The bundle is not signed by its publisher",
  "status: The host answered 404",
  "magic: Not an app bundle",
];

describe("an install screen whose read again is refused for good", () => {
  it.each(PERMANENT)("after Install refused for what it asks, %s: says why, no Install, no Try again", async (message) => {
    const onInstalled = vi.fn();
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} onInstalled={onInstalled} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    read = fails(message);
    await user.click(confirm);
    await expectRefused(message);
    expect(onInstalled).not.toHaveBeenCalled();
    expect(fakeEngine.callsTo("appInstall")).toHaveLength(1);
    expect(fakeEngine.callsTo("appPreview")).toHaveLength(2);
  });

  it.each([
    ["ending a store's hold the screen did not name", "store-changed: This install now ends a store's hold on the app's updates; look at it again"],
    ["held too long", "expired: Fetch the app again"],
  ])("after Install refused as %s too", async (_, refused) => {
    refusal = refused;
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    read = fails(PERMANENT[0]);
    await user.click(confirm);
    await expectRefused(PERMANENT[0]);
  });

  it("a Try again refused for good takes Try again away too", async () => {
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    read = fails("network: fetch failed");
    await user.click(confirm);
    const retry = await screen.findByTestId("app-install-retry");
    expect(retry).toHaveFocus();
    read = fails(PERMANENT[0]);
    await user.click(retry);
    await expectRefused(PERMANENT[0]);
    expect(fakeEngine.callsTo("appPreview")).toHaveLength(3);
  });

  it("Escape then gives the focus back to the listing's Install", async () => {
    function Listing() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="listing-install" onClick={() => setOpen(true)}>Install</button>
          {open && <AppInstallDialog source={{ url: URL_ }} onClose={() => setOpen(false)} />}
        </>
      );
    }
    const { user } = renderApp(<Listing />);
    await user.click(screen.getByTestId("listing-install"));
    const confirm = await screen.findByTestId("app-install-confirm");
    read = fails(PERMANENT[0]);
    await user.click(confirm);
    await expectRefused(PERMANENT[0]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("app-install")).toBeNull());
    expect(screen.getByTestId("listing-install")).toHaveFocus();
  });
});

describe("an install screen whose read again fails in a way trying again may change", () => {
  it.each([
    "network: fetch failed",
    "offline: no network",
    "slow: The host took too long",
    "status: The host answered 503",
    "status: The host answered 429",
  ])("%s: Install off, Try again on it", async (message) => {
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    read = fails(message);
    await user.click(confirm);
    const retry = await screen.findByTestId("app-install-retry");
    expect(retry).toHaveFocus();
    expect(screen.getByTestId("app-install-confirm")).toBeDisabled();
    expect(screen.getByTestId("app-install-error")).toHaveTextContent(appErrorText(new Error(message), t));
    expect(screen.getByTestId("app-install-said")).toHaveTextContent(t("apps.install.asksChanged"));
  });
});
