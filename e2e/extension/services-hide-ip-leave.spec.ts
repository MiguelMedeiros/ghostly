import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { connect, linkLegacy } from "../support/fixtures";
import { expect, test } from "../support/extension";

/**
 * A contact's shared app does not open in the extension while Hide my IP from contacts is on: its script could send the
 * tab, or a frame, to a server of the contact's, and Chrome connects there before any policy or DevTools refuses the
 * page, which shows that server this device's address. The app says why, and with the setting off it opens as before.
 * The contact's server is a port on this machine that counts who connects, before any TLS.
 *
 * Both servers take a free port: a fixed one sat in the ephemeral range, where any outgoing connection on the machine
 * can hold it (EADDRINUSE), and copies of a test running side by side shared it.
 */
async function listen(server: Server | NetServer): Promise<number> {
  await new Promise<void>((done, failed) => { server.once("error", failed); server.listen(0, "127.0.0.1", () => done()); });
  return (server.address() as AddressInfo).port;
}

test("a contact's app does not open while Hide my IP from contacts is on, so it never sends this browser to the contact's server", {
  tag: ["@feature:settings.network.relay-only", "@feature:services.open"],
}, async ({ extensionPeer }) => {
  test.setTimeout(8 * 60_000);
  let connections = 0;
  const contact = createNetServer((socket) => { connections++; socket.destroy(); });
  // The app sends whatever holds it to the contact's server once it has loaded.
  const app = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Atlas</title><h1>Atlas</h1><script>
      document.body.dataset.ready = "1";
      setTimeout(() => { location.href = "https://127.0.0.1:${contactPort}/away"; }, 1500);
    </script>`);
  });
  const contactPort = await listen(contact);
  const appPort = await listen(app);
  try {
    const [a, b] = await Promise.all([extensionPeer("chrome-a"), extensionPeer("chrome-b")]);
    await linkLegacy(a, b);
    await connect(a, b);

    await a.page.getByTestId("account-services").click();
    await a.page.getByTestId("add-service").click();
    await a.page.getByTestId("service-name").fill("Atlas");
    await a.page.getByTestId("service-target").fill(`localhost:${appPort}`);
    await a.page.getByTestId("service-save").click();
    await a.page.getByTestId("service-item").getByTestId("service-people").click();
    await a.page.getByTestId("service-grant").getByRole("switch").click();

    // As the app asks with Hide my IP from contacts on (`extensionHost.openService`'s `relayOnly`). The setting itself
    // needs a TURN server to reach the contact through, which this suite has none of.
    await b.page.evaluate(() => {
      const page = window as unknown as { relayOnly: boolean; chrome: { runtime: { sendMessage: (message: unknown) => Promise<unknown> } } };
      const { runtime } = page.chrome;
      const send = runtime.sendMessage.bind(runtime);
      page.relayOnly = true;
      runtime.sendMessage = (message) =>
        send((message as { type?: string })?.type === "open-service" ? { ...(message as object), relayOnly: page.relayOnly } : message);
    });
    const open = b.page.getByTestId("open-service").filter({ hasText: "Atlas" });
    await expect(open).toBeVisible({ timeout: 120_000 });
    const pages = b.context.pages().length;
    await open.click();
    // One short line; the why, with the desktop app, is behind its ⓘ.
    const refused = b.page.getByText("A contact's app does not open here while Hide my IP is on", { exact: true });
    // Until the app says why, or a tab it opened has had the time to load the app and send it away.
    await expect.poll(async () => connections > 0 || (await refused.isVisible()), { timeout: 60_000 }).toBe(true);
    await b.page.waitForTimeout(3_000);
    expect(connections, "the contact's server is never reached").toBe(0);
    expect(b.context.pages(), "no tab opened").toHaveLength(pages);
    await expect(refused).toBeVisible();

    // With it off, the app opens in a tab as before.
    await b.page.evaluate(() => { (window as unknown as { relayOnly: boolean }).relayOnly = false; });
    const viewerPromise = b.context.waitForEvent("page");
    await open.click();
    const viewer = await viewerPromise;
    await viewer.waitForSelector("body[data-ready='1']", { timeout: 150_000 });
  } finally {
    app.close();
    contact.close();
  }
});

/**
 * Hide my IP from contacts as the peer has it decides, not the page that asks: a tab whose connection to the peer
 * dropped keeps its old copy of the setting while it reconnects, and asks with it off after another tab turned it on.
 * The worker still opens the tab, but the peer serves it only the refusal, so the app never runs to send it away.
 */
/** A TURN server nobody answers at: the setting needs one, and nothing here may leave the machine. */
const CLOSED_TURN = "turn:127.0.0.1:46079";

test("a page that still believes Hide my IP from contacts is off gets a tab that never runs the contact's app", {
  tag: ["@feature:settings.network.relay-only", "@feature:services.open"],
}, async ({ extensionPeer }) => {
  test.setTimeout(8 * 60_000);
  let connections = 0;
  const contact = createNetServer((socket) => { connections++; socket.destroy(); });
  const app = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Atlas</title><h1>Atlas</h1><script>
      document.body.dataset.ready = "1";
      setTimeout(() => { location.href = "https://127.0.0.1:${contactPort}/away"; }, 1500);
    </script>`);
  });
  const contactPort = await listen(contact);
  const appPort = await listen(app);
  try {
    const [a, b] = await Promise.all([extensionPeer("chrome-stale-a"), extensionPeer("chrome-stale-b")]);
    await linkLegacy(a, b);
    await connect(a, b);

    await a.page.getByTestId("account-services").click();
    await a.page.getByTestId("add-service").click();
    await a.page.getByTestId("service-name").fill("Atlas");
    await a.page.getByTestId("service-target").fill(`localhost:${appPort}`);
    await a.page.getByTestId("service-save").click();
    await a.page.getByTestId("service-item").getByTestId("service-people").click();
    await a.page.getByTestId("service-grant").getByRole("switch").click();

    // This tab asks as one that has not heard of the change yet: the setting off (`extensionHost.openService`).
    await b.page.evaluate(() => {
      const { runtime } = (window as unknown as { chrome: { runtime: { sendMessage: (message: unknown) => Promise<unknown> } } }).chrome;
      const send = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = (message) =>
        send((message as { type?: string })?.type === "open-service" ? { ...(message as object), relayOnly: false } : message);
    });
    const open = b.page.getByTestId("open-service").filter({ hasText: "Atlas" });
    await expect(open).toBeVisible({ timeout: 120_000 });

    // Another tab of the same profile turns Hide my IP from contacts on.
    const settings = await b.context.newPage();
    // The extension's own page: a `chrome-extension:` URL has no origin to Node (`"null"`), which led to the web app.
    await settings.goto(b.page.url().replace(/#.*$/, "#/settings/network"));
    await settings.getByPlaceholder("turn:turn.example.org:3478").fill(CLOSED_TURN);
    await settings.getByPlaceholder("Username").fill("ghost");
    await settings.getByPlaceholder("Credential").fill("s3cret-boo");
    await settings.getByTestId("network-save").click();
    await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
    const relayOnly = settings.getByTestId("network-relay-only");
    await relayOnly.click();
    await expect(relayOnly).toHaveAttribute("aria-checked", "true");

    const refusedPromise = b.context.waitForEvent("page");
    await open.click();
    const refused = await refusedPromise;
    await expect(refused.getByText("A contact's app does not open here while Hide my IP is on")).toBeVisible({ timeout: 60_000 });
    await refused.waitForTimeout(3_000);
    expect(connections, "the contact's server is never reached").toBe(0);
    await refused.close();

    // Turned off, the app opens and runs as before.
    await relayOnly.click();
    await expect(relayOnly).toHaveAttribute("aria-checked", "false");
    await settings.close();
    // Its link to the contact went through the TURN server nobody answers at: direct again first.
    await expect(b.page.getByTestId("datalink-state").filter({ hasText: "Peer to peer" })).toBeVisible({ timeout: 150_000 });
    const viewerPromise = b.context.waitForEvent("page");
    await open.click();
    const viewer = await viewerPromise;
    await viewer.waitForSelector("body[data-ready='1']", { timeout: 150_000 });
  } finally {
    app.close();
    contact.close();
  }
});
