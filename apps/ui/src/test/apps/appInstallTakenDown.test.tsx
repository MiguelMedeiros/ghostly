import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, AppRunStatus } from "@ghostly/browser/engine/apps";
import { AppInstallDialog } from "../../components/apps/AppInstallDialog";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.page

/**
 * The engine reads the stores and kept revocations again when Install is pressed: a version a store took down, or its
 * publisher revoked, after the screen read it is refused there (`removed: …`, `revoked: …`). The screen showed that
 * refusal next to an Install that was refused the same way at every press, and still said "Ready to install." to a
 * screen reader, with no store or reason on it. It now reads the app again, as for a refusal for what it asks: the line
 * saying why it cannot be installed, no Install, and the focus on the screen.
 */

const KEY = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo";
const REF = `${KEY}/chess`;
const DIGEST = "ExPDNDfgZ_QT1mf4KwxD-xeFAYukL50YWZ1YuFsKkp4";
const URL_ = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
const STORE = "q3x9mf1z8c7a6b5d4e3f2g1h0j9k8l7m6n5p4r3s2t1u0v9w8x7y";

const preview = (run: AppRunStatus = { status: "ok" }): AppPreview => ({
  digest: DIGEST, ref: REF, publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", from: URL_, icon: null, install: "new", asks: ["chat"],
  run, listedBy: [], unknownPublisher: true, stage: `${DIGEST}\nscreen`,
  manifest: { ghostlyApp: 1, publisher: KEY, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess with a contact",
    entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
});

let read: () => AppPreview;
beforeEach(() => {
  forgetInstalledApps();
  read = () => preview();
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => []).on("appPreview", () => read());
});
afterEach(() => { forgetInstalledApps(); vi.restoreAllMocks(); });

describe("Install refused because the version was taken down since the screen read it", () => {
  it.each([
    ["removed by a store", "removed: Removed by Ana's store: It sends spam",
      { status: "removed" as const, by: [{ store: STORE, name: "Ana's store", reason: "It sends spam", at: 1 }] }, "It sends spam"],
    ["revoked by its publisher", "revoked: Its publisher revoked this version", { status: "revoked" as const, reason: "malware" }, "revoked this version"],
  ])("%s: shows why, drops Install, and is no longer said to be ready", async (_, refused, run, line) => {
    const onInstalled = vi.fn();
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} onInstalled={onInstalled} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    fakeEngine.on("appInstall", () => { throw new Error(refused); });
    read = () => preview(run);
    await user.click(confirm);
    const dialog = screen.getByTestId("app-install");
    expect(await within(dialog).findByTestId("app-install-blocked")).toHaveTextContent(line);
    expect(within(dialog).queryByTestId("app-install-confirm")).toBeNull();
    expect(within(dialog).queryByTestId("app-install-error")).toBeNull();
    expect(screen.getByTestId("app-install-said")).not.toHaveTextContent("Ready to install.");
    expect(screen.getByTestId("app-install-said")).toHaveTextContent(line);
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(onInstalled).not.toHaveBeenCalled();
    expect(fakeEngine.callsTo("appInstall")).toHaveLength(1);
  });

  // The read again finds it as before (a store that put it back meanwhile) or fails: the refusal stays said.
  it("whose read again still shows it installable keeps the refusal said", async () => {
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} />);
    const confirm = await screen.findByTestId("app-install-confirm");
    fakeEngine.on("appInstall", () => { throw new Error("revoked: Its publisher revoked this version"); });
    await user.click(confirm);
    expect(await screen.findByTestId("app-install-error")).toHaveTextContent("revoked this version");
  });

  // The publisher revoked 1.2.0 and pushed 1.3.0 at the same link: the screen kept 1.2.0 and an Install refused the same
  // way at every press. It shows the version read again, says the one read was taken down and to look at this one first,
  // and the next press installs that one.
  it("whose read again finds another version shows it, and the next press installs that one", async () => {
    const NEXT = "Q2xrvVvBn3TqLzW0cN8eYh5kPj7sUaFdGi4oMtXbRwE";
    const onInstalled = vi.fn();
    const { user } = renderApp(<AppInstallDialog source={{ url: URL_ }} onClose={() => {}} onInstalled={onInstalled} />);
    await screen.findByTestId("app-install-confirm");
    const installed: string[] = [];
    fakeEngine.on("appInstall", (params) => {
      const { digest } = params as { digest: string };
      installed.push(digest);
      if (digest === DIGEST) throw new Error("revoked: Its publisher revoked this version");
      return {
        ref: REF, name: "chess", publisher: KEY, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess with a contact",
        version: "1.3.0", sequence: 8, digest: NEXT, permissions: ["chat"], view: "chat", from: URL_, icon: false, installedAt: 1, updatedAt: 1,
        run: { status: "ok" }, listedBy: [], unknownPublisher: true,
      };
    });
    read = () => ({ ...preview(), digest: NEXT, stage: `${NEXT}\nscreen`, manifest: { ...preview().manifest, version: "1.3.0", sequence: 8 } });
    await user.click(screen.getByTestId("app-install-confirm"));
    const dialog = screen.getByTestId("app-install");
    expect(await within(dialog).findByText("1.3.0", { exact: false })).toBeInTheDocument();
    expect(within(dialog).getByTestId("app-install-error")).toHaveTextContent("That version was taken down. The link now has another one: check it before you install it.");
    expect(within(dialog).getByTestId("app-install-error")).not.toHaveTextContent("revoked this version");
    await user.click(within(dialog).getByTestId("app-install-confirm"));
    await waitFor(() => expect(onInstalled).toHaveBeenCalledOnce());
    expect(installed).toEqual([DIGEST, NEXT]);
  });
});
