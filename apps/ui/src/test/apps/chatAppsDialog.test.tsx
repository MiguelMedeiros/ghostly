import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppPreview, BuiltInAppOffer, InstalledAppView } from "@ghostly/browser/engine/apps";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { setAppOpener } from "../../lib/apps/open";
import { forgetInstalledApps, openAppInChat } from "../../lib/apps/installed";
import { isolate } from "../../lib/ownStatus";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.chat.card, apps.built-in

// The chat's + → Apps (WISP 1200 § In a chat). A profile restored from a backup has the installed list, not the
// bundles (§ Where installed apps live): such an app is opened like any other, and opening it fetches its files.
const REF = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo/chess";

let run: InstalledAppView["run"];
const installed = (): InstalledAppView => ({
  ref: REF, name: "chess", publisher: REF.split("/")[0]!, fingerprint: "yz7m oxuc bd4u 8aqt", title: "Chess", tagline: "Play chess", version: "1.2.0",
  sequence: 7, digest: "d", permissions: ["chat"], view: "chat", from: "https://raw.githubusercontent.com/a/chess/HEAD/app.ghostlyapp", icon: false, installedAt: 1, updatedAt: 1,
  run, listedBy: [], unknownPublisher: false,
});

const lists = vi.fn(() => [installed()]);
const sent = vi.fn(() => ({ error: null }));
beforeEach(() => {
  run = { status: "needs-files" };
  lists.mockClear(); sent.mockClear();
  forgetInstalledApps();
  fakeEngine.on("appList", lists);
  fakeEngine.on("sendMessage", sent);
});
afterEach(() => setAppOpener(null));

async function dialog() {
  const onClose = vi.fn();
  const view = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={onClose} />);
  await screen.findByTestId("chat-app");
  return { ...view, onClose };
}

describe("the chat's Apps with an app whose files are not on this device", () => {
  it("says it needs its files, and Open fetches them: the app opens and the list is read again", async () => {
    // The engine fetches the files by digest on the first open (appEntry).
    const opener = vi.fn(async () => { run = { status: "ok" }; });
    setAppOpener(opener);
    const { user, onClose } = await dialog();
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Needs its files");
    expect(screen.getByTestId("chat-app")).not.toHaveTextContent("Stopped");
    expect(screen.getByTestId("chat-app-open")).toBeEnabled();

    await user.click(screen.getByTestId("chat-app-open"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(opener).toHaveBeenCalledWith(REF, "link-1", {});
    expect(sent).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(lists).toHaveBeenCalledTimes(2));
  });

  it("no source answers: it says the files are not on this device yet, and Open stays", async () => {
    setAppOpener(vi.fn(async () => { throw new Error("needs-files: This app's files are not on this device yet"); }));
    const { user, onClose } = await dialog();
    await user.click(screen.getByTestId("chat-app-open"));
    expect(await screen.findByTestId("chat-apps-error")).toHaveTextContent("Its files are not on this device yet.");
    expect(screen.getByTestId("chat-apps-error")).toHaveClass("text-danger-ink");
    expect(onClose).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("chat-app-open")).toBeEnabled());
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Needs its files");
  });

  it("Open shows it is working while the files are fetched: a turning ring on the one pressed, busy, no second click", async () => {
    let finish: () => void = () => {};
    setAppOpener(vi.fn(() => new Promise<void>((resolve) => { finish = () => { run = { status: "ok" }; resolve(); }; })));
    const { user, onClose } = await dialog();
    const open = screen.getByTestId("chat-app-open");
    await user.click(open);
    expect(open).toHaveAttribute("aria-busy", "true");
    expect(open).toHaveAttribute("aria-disabled", "true");
    expect(within(open).getByTestId("button-spinner")).toBeInTheDocument();
    expect(open).toHaveTextContent("Open");
    await act(async () => { finish(); });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(open).not.toHaveAttribute("aria-busy");
    expect(within(open).queryByTestId("button-spinner")).not.toBeInTheDocument();
  });

  it("Open pressed from the keyboard keeps the focus while it runs, so a refused start leaves it on Open", async () => {
    // A focused button that turns disabled loses the focus to the page in a browser: the next Tab started over.
    let refuse!: (error: Error) => void;
    const opener = vi.fn(() => new Promise<void>((_, reject) => { refuse = reject; }));
    setAppOpener(opener);
    const { user } = await dialog();
    const open = screen.getByTestId("chat-app-open");
    open.focus();
    await user.keyboard("{Enter}");
    expect(open).toHaveAttribute("aria-busy", "true");
    expect(open).toBeEnabled();
    expect(open).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(opener).toHaveBeenCalledTimes(1);
    await act(async () => { refuse(new Error("needs-files: This app's files are not on this device yet")); });
    expect(await screen.findByTestId("chat-apps-error")).toHaveTextContent("Its files are not on this device yet.");
    expect(open).not.toHaveAttribute("aria-disabled");
    expect(open).toHaveFocus();
  });

  it("an Escape in the app's panel while the card is still on its way: closed, the dialog gives the focus to the message field", async () => {
    // The panel shows before the card goes, and closed, it gives the focus back to Open (what opened it), in this dialog.
    run = { status: "ok" };
    setAppOpener(vi.fn(async () => {}));
    let deliver!: () => void;
    fakeEngine.on("sendMessage", () => new Promise((resolve) => { deliver = () => resolve({ error: null }); }));
    function Chat() {
      const [apps, setApps] = useState(true);
      return <><div className="chat-column"><textarea data-testid="message-field" /></div>
        {apps && <ChatAppsDialog linkId="link-1" name="Ana" onClose={() => setApps(false)} />}</>;
    }
    const { user } = renderApp(<Chat />);
    const open = await screen.findByTestId("chat-app-open");
    await user.click(open);
    await waitFor(() => expect(deliver).toBeDefined());
    open.focus();
    await act(async () => { deliver(); });
    await waitFor(() => expect(screen.queryByTestId("chat-apps")).not.toBeInTheDocument());
    expect(screen.getByTestId("message-field")).toHaveFocus();
  });

  it.each([{ status: "revoked" }, { status: "removed", by: [{ store: "k", name: "A store", reason: "", at: 1 }] }] as InstalledAppView["run"][])("a $status version stays Stopped, with Open off", async (taken) => {
    run = taken;
    await dialog();
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Stopped");
    expect(screen.getByTestId("chat-app-open")).toBeDisabled();
  });

  it("an app already running in this chat is shown again, with no second card to the contact", async () => {
    run = { status: "ok" };
    const opener = vi.fn(async () => "shown" as const);
    setAppOpener(opener);
    const { user, onClose } = await dialog();
    await user.click(screen.getByTestId("chat-app-open"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(opener).toHaveBeenCalledWith(REF, "link-1", {});
    expect(sent).not.toHaveBeenCalled();
  });

  it("Open again on an app whose opened card did not go out sends it then, and once it went, no second one", async () => {
    run = { status: "ok" };
    const opener = vi.fn(async () => {});
    setAppOpener(opener);
    sent.mockImplementationOnce(() => ({ error: "Contact is not reachable" }) as unknown as { error: null });
    const { user, onClose } = await dialog();
    await user.click(screen.getByTestId("chat-app-open"));
    expect(await screen.findByTestId("chat-apps-error")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    // Still running in this chat: the opener shows it again.
    opener.mockImplementation(async () => "shown" as never);
    await waitFor(() => expect(screen.getByTestId("chat-app-open")).toBeEnabled());
    await user.click(screen.getByTestId("chat-app-open"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent).toHaveBeenCalledTimes(2);
    await user.click(screen.getByTestId("chat-app-open"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("an app that may run shows its tagline", async () => {
    run = { status: "ok" };
    await dialog();
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Play chess");
    expect(screen.getByTestId("chat-app-open")).toBeEnabled();
  });

  it("names each Open with its app, so a screen reader tells two apps' Opens apart", async () => {
    run = { status: "ok" };
    const offer: BuiltInAppOffer = { ref: `${REF.split("/")[0]}/snake`, publisher: REF.split("/")[0]!, name: "snake", fingerprint: "yz7m oxuc bd4u 8aqt", digest: "e",
      url: "https://raw.githubusercontent.com/a/snake/HEAD/app.ghostlyapp", title: "Snake", tagline: "Eat, grow." };
    fakeEngine.on("appBuiltIns", () => [offer]);
    await dialog();
    expect(screen.getByTestId("chat-app-open")).toHaveAccessibleName(`Open ${isolate("Chess")}`);
    expect(await screen.findByTestId("chat-built-in-app-open")).toHaveAccessibleName(`Open ${isolate("Snake")}`);
    fakeEngine.on("appBuiltIns", () => []);
  });

  it("isolates the app's name in its Open, so in Arabic a title's end stays its own (Hunt!)", async () => {
    run = { status: "ok" };
    lists.mockImplementation(() => [{ ...installed(), title: "Hunt!" }]);
    const offer: BuiltInAppOffer = { ref: `${REF.split("/")[0]}/notes`, publisher: REF.split("/")[0]!, name: "notes", fingerprint: "yz7m oxuc bd4u 8aqt", digest: "e",
      url: "https://raw.githubusercontent.com/a/notes/HEAD/app.ghostlyapp", title: "Notes!", tagline: "Write it down." };
    fakeEngine.on("appBuiltIns", () => [offer]);
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />, { language: "ar" });
    expect(await screen.findByTestId("chat-app-open")).toHaveAccessibleName(`فتح ${isolate("Hunt!")}`);
    expect(await screen.findByTestId("chat-built-in-app-open")).toHaveAccessibleName(`فتح ${isolate("Notes!")}`);
    fakeEngine.on("appBuiltIns", () => []);
    lists.mockImplementation(() => [installed()]);
  });
});

describe("the chat's Apps with an app that comes with Ghostly, never opened here", () => {
  const offer: BuiltInAppOffer = { ref: REF, publisher: REF.split("/")[0]!, name: "chess", fingerprint: "yz7m oxuc bd4u 8aqt", digest: "d", url: "https://raw.githubusercontent.com/a/chess/HEAD/app.ghostlyapp", title: "Chess", tagline: "Play chess" };
  const carried: AppPreview = {
    digest: "d", ref: REF, publisher: offer.publisher, fingerprint: offer.fingerprint, from: offer.url, icon: null, install: "new", asks: ["chat"], carried: true,
    run: { status: "ok" }, listedBy: [], unknownPublisher: false, stage: "screen",
    manifest: { ghostlyApp: 1, publisher: offer.publisher, name: "chess", version: "1.2.0", sequence: 7, kind: "mini-app", title: "Chess", tagline: "Play chess",
      entry: "index.html", permissions: ["chat"], runtime: { host: ">=1.2", clients: ["web", "desktop"] }, license: "MIT", files: [] },
  };

  it("is listed with nothing installed; Open shows what it asks first, and Allow and open opens it with the contact", async () => {
    run = { status: "ok" };
    let have = false;
    lists.mockImplementation(() => (have ? [installed()] : []));
    fakeEngine.on("appBuiltIns", () => (have ? [] : [offer])).on("appPreview", () => carried).on("appInstall", () => { have = true; return installed(); });
    let finish: () => void = () => {};
    const opener = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    setAppOpener(opener);
    const onClose = vi.fn();
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={onClose} />);
    const row = await screen.findByTestId("chat-built-in-app");
    expect(row).toHaveTextContent("Chess");
    expect(screen.queryByTestId("chat-apps-none")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("chat-built-in-app-open"));
    const confirm = await screen.findByTestId("app-install-confirm");
    expect(fakeEngine.callsTo("appPreview")).toEqual([{ builtIn: REF }]);
    expect(confirm).toHaveTextContent("Allow and open");
    expect(screen.getByTestId("app-carried-line")).toBeInTheDocument();
    // Nothing opened, nothing sent, until the person allows it.
    expect(opener).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();

    await user.click(confirm);
    await waitFor(() => expect(opener).toHaveBeenCalledWith(REF, "link-1", {}));
    // Installed, it is listed as an installed app: while it starts, its Open shows it is working.
    expect(screen.queryByTestId("chat-built-in-app")).not.toBeInTheDocument();
    const open = screen.getByTestId("chat-app-open");
    expect(open).toHaveAttribute("aria-busy", "true");
    expect(within(open).getByTestId("button-spinner")).toBeInTheDocument();
    await act(async () => { finish(); });
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    lists.mockImplementation(() => [installed()]);
  });
});

describe("the Apps page's chat picker (openAppInChat)", () => {
  it("opened again after its opened card failed, the app still running there: the card is sent then, once", async () => {
    run = { status: "ok" };
    const opener = vi.fn(async () => {});
    setAppOpener(opener);
    sent.mockImplementationOnce(() => ({ error: "Contact is not reachable" }) as unknown as { error: null });
    await expect(openAppInChat(installed(), "link-1")).rejects.toThrow("Contact is not reachable");
    opener.mockImplementation(async () => "shown" as never);
    await openAppInChat(installed(), "link-1");
    expect(sent).toHaveBeenCalledTimes(2);
    await openAppInChat(installed(), "link-1");
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("its opened card failed, then an Open of it that a newer one in the chat overtook: no card, as it never started", async () => {
    run = { status: "ok" };
    const opener = vi.fn(async () => {});
    setAppOpener(opener);
    sent.mockImplementationOnce(() => ({ error: "Contact is not reachable" }) as unknown as { error: null });
    await expect(openAppInChat(installed(), "link-1")).rejects.toThrow("Contact is not reachable");
    // Open on it (slow), then on another app: the other one runs there, and this one started nothing.
    opener.mockImplementation(async () => "superseded" as never);
    await openAppInChat(installed(), "link-1");
    expect(sent).toHaveBeenCalledTimes(1);
    // Its card is still owed: shown again there once it runs, it goes then.
    opener.mockImplementation(async () => "shown" as never);
    await openAppInChat(installed(), "link-1");
    expect(sent).toHaveBeenCalledTimes(2);
  });
});

describe("the card an app sends when it is opened in a chat", () => {
  it("never names the query of the link it was installed from (an app installed from a private file's link before such links were refused)", async () => {
    const token = "GHSAT0AAAAAACPRIVATEREADTOKEN";
    const from = "https://raw.githubusercontent.com/a/chess/main/app.ghostlyapp";
    lists.mockImplementation(() => [{ ...installed(), from: `${from}?token=${token}`, run: { status: "ok" } }]);
    setAppOpener(vi.fn(async () => {}));
    const { user, onClose } = await dialog();
    await user.click(screen.getByTestId("chat-app-open"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent).toHaveBeenCalledTimes(1);
    const params = (sent.mock.calls[0] as unknown as [{ text: string; card: { url?: string } }])[0];
    expect(params.card.url).toBe(from);
    expect(params.text).toBe(`🧩 Opened Chess 1.2.0 in this chat (Ghostly app)\n${from}`);
    expect(JSON.stringify(params)).not.toContain(token);
    lists.mockImplementation(() => [installed()]);
  });
});

describe("the chat's Apps when the installed apps could not be read", () => {
  const STORAGE = "storage: The operation failed for reasons unrelated to the database itself";
  let failing: boolean;
  beforeEach(() => {
    run = { status: "ok" };
    failing = true;
    lists.mockImplementation(() => { if (failing) throw new Error(STORAGE); return [installed()]; });
  });
  afterEach(() => lists.mockImplementation(() => [installed()]));

  it("says so, with Try again, never \"No apps installed yet.\", and Try again shows the apps", async () => {
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    const line = await screen.findByTestId("chat-apps-error");
    expect(line).toHaveTextContent("This browser can't keep apps here (private browsing?). Try a normal window.");
    expect(within(line).getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-apps-none")).toBeNull();

    failing = false;
    await user.click(within(line).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("chat-app");
    expect(screen.queryByTestId("chat-apps-error")).toBeNull();
    // The button went with its line: the focus is on the list's first Open, not the page.
    expect(screen.getByTestId("chat-app-open")).toHaveFocus();
  });

  it("is busy while Try again reads, and a read that fails again puts its line back, read out again", async () => {
    const { user } = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    const line = await screen.findByTestId("chat-apps-error");
    const before = within(line).getByRole("alert");
    const fails: (() => void)[] = [];
    lists.mockImplementation(() => new Promise<never>((_, reject) => { fails.push(() => reject(new Error(STORAGE))); }) as unknown as InstalledAppView[]);
    const again = within(line).getByRole("button", { name: "Try again" });
    await user.click(again);
    expect(again).toHaveAttribute("aria-busy", "true");
    expect(again).toHaveFocus();
    await act(async () => { for (const fail of fails) fail(); });
    await waitFor(() => expect(again).not.toHaveAttribute("aria-busy"));
    // The same words left in place say nothing to a screen reader: the alert is a new one.
    const after = within(screen.getByTestId("chat-apps-error")).getByRole("alert");
    expect(after).not.toBe(before);
    expect(after).toHaveTextContent("This browser can't keep apps here (private browsing?). Try a normal window.");
    expect(again).toHaveFocus();
  });

  it("says it in the person's language", async () => {
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />, { language: "pt" });
    expect(await screen.findByTestId("chat-apps-error")).toHaveTextContent("Este navegador não consegue guardar apps aqui");
  });

  it("opened again after the read failed, reads the list again: storage that works again shows the apps", async () => {
    const first = renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    await screen.findByTestId("chat-apps-error");
    first.unmount();
    failing = false;
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />);
    await screen.findByTestId("chat-app");
    expect(screen.queryByTestId("chat-apps-error")).toBeNull();
    expect(lists).toHaveBeenCalledTimes(2);
  });
});

describe("the chat's Apps with two installed apps of the same title", () => {
  const COPY = "q3kbn9s1x7w5ehd2ufc8m4tpy6ragjz0vlo3niek5bx7d1wq9s2ch/chess";
  const copy = (): InstalledAppView => ({
    ...installed(), ref: COPY, publisher: COPY.split("/")[0]!, fingerprint: "q3kb n9s1 x7w5 ehd2", from: "https://example.com/chess.ghostlyapp", unknownPublisher: true,
  });
  beforeEach(() => {
    run = { status: "ok" };
    lists.mockImplementation(() => [installed(), copy()]);
  });
  afterEach(() => lists.mockImplementation(() => [installed()]));

  it("tells them apart: each row shows its publisher's fingerprint, and the stranger's says Unknown publisher", async () => {
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={vi.fn()} />);
    const rows = await screen.findAllByTestId("chat-app");
    expect(rows).toHaveLength(2);
    const [known, stranger] = rows as [HTMLElement, HTMLElement];
    expect(known.textContent).not.toBe(stranger.textContent);
    expect(known).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(known).not.toHaveTextContent("Unknown publisher");
    expect(stranger).toHaveTextContent("Unknown publisher");
    expect(stranger).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
    // A screen reader's Open names differ too.
    const opens = screen.getAllByTestId("chat-app-open").map((b) => b.getAttribute("aria-label"));
    expect(new Set(opens).size).toBe(2);
  });

  // Both listed by a curated store: only the fingerprints tell the rows apart.
  const known = (title: string): InstalledAppView => ({ ...copy(), unknownPublisher: false, title });
  const rowsOf = async (title: string) => {
    lists.mockImplementation(() => [installed(), known(title)]);
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={vi.fn()} />);
    return await screen.findAllByTestId("chat-app") as [HTMLElement, HTMLElement];
  };

  it.each([
    ["full-width", "Ｃｈｅｓｓ"],
    ["with another case and spacing", " chess "],
    ["with a Cyrillic С", "\u0421hess"],
    ["with a joiner inside", "Ch\u200Dess"],
  ])("a title that reads the same (%s) is the same title: each row shows its fingerprint", async (_, title) => {
    const [first, other] = await rowsOf(title);
    expect(first).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(other).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
  });

  it("a title with an accent written as two code points is the one written as one", async () => {
    lists.mockImplementation(() => [{ ...installed(), title: "Caf\u00E9" }, known("Cafe\u0301")]);
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={vi.fn()} />);
    const [first, other] = await screen.findAllByTestId("chat-app") as [HTMLElement, HTMLElement];
    expect(first).toHaveTextContent("yz7m oxuc bd4u 8aqt");
    expect(other).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
  });

  it("a title that only looks near (Chess 2, Chest) is another title: no fingerprint", async () => {
    for (const title of ["Chess 2", "Chest"]) {
      const view = await rowsOf(title);
      for (const row of view) expect(row).not.toHaveTextContent(/yz7m|q3kb/);
      cleanup();
    }
  });

  it("an app of an unknown publisher says so even when its title is the only one", async () => {
    lists.mockImplementation(() => [copy()]);
    await dialog();
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Unknown publisher");
  });

  it("one app of a known publisher shows its tagline alone, as before", async () => {
    lists.mockImplementation(() => [installed()]);
    await dialog();
    expect(screen.getByTestId("chat-app")).toHaveTextContent("Play chess");
    expect(screen.getByTestId("chat-app")).not.toHaveTextContent("yz7m");
  });

  // The PLS Escrow Studio comes with Ghostly and is listed too: an app titled as it reads (in the person's language) is
  // told apart from it by its fingerprint, as from another app; the Studio needs none, as a built-in app does not.
  it.each([
    ["en", "PLS Escrow Studio"],
    ["en", "PLS Escr\u043Ew Studio"],
    ["ar", "استوديو الضمان PLS"],
  ] as const)("an app titled as the Studio reads (%s, %s) shows its fingerprint", async (language, title) => {
    lists.mockImplementation(() => [known(title)]);
    renderApp(<ChatAppsDialog linkId="link-1" name="Ana" onClose={vi.fn()} />, { language });
    const row = await screen.findByTestId("chat-app");
    expect(row).toHaveTextContent("q3kb n9s1 x7w5 ehd2");
    expect(screen.getByTestId("chat-app-open").getAttribute("aria-label")).toContain("q3kb n9s1 x7w5 ehd2");
    expect(screen.getByTestId("chat-studio-pls-escrow")).not.toHaveTextContent(/q3kb|yz7m/);
  });
});
