import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopPerson, type DesktopPerson } from "../matrix/people";
import { HYPERDHT_TESTNET } from "../matrix/desktop";
import { forgetSharedData, openMacDesktop, type MacDesktop, type MacDriver } from "../support/desktopMac";
import { LocalRelay } from "../support/relay";

/*
 * The release's check of apps on the macOS Desktop app (docs/RELEASING.md, Publish, step 3), with no one at the Mac:
 * two Desktop apps pair, one opens the Chess that comes with the build from the chat's Apps and the other from its
 * card, each in an app-* window of its own (on macOS a window that cannot get its content rule list or WebKit
 * configuration never opens), they play a few moves each way, and a window closed and opened again shows the game.
 *
 * It runs only when asked, on the commit being released: `E2E_RELEASE_CHECK=1`.
 *
 *   npm run desktop:macos:build
 *   E2E_RELEASE_CHECK=1 npx playwright test -c e2e/playwright.desktop-macos.config.ts apps-chess
 *
 * The chat must be live before Chess opens: the engine keeps an app's storage under a chat only once the chat has its
 * paired contact (`isChat`, packages/browser/src/engine/appOps.ts), and before that every `storage` call answers
 * `failed`, which Chess shows in place of its board.
 */

// 49700-49799: the desktop-macos tests' ports, one test at a time.
const PORTS = { relay: 49701, dht: 49702, a: 49710, b: 49711 };
const LOG = join(homedir(), "Library", "Logs", "tools.ghostly.e2e", "ghostly.log");

/** The board as `{square: piece}` (`wp`, `bn`, ...), from Chess's own squares. */
const pieces = (w: MacDriver) => w.execute<Record<string, string>>(`
  const out = {};
  for (const b of document.querySelectorAll("[data-square]")) if (b.dataset.piece) out[b.dataset.square] = b.dataset.piece;
  return out;`);

/** The label of the window the app opened since `before`. */
async function newWindow(driver: MacDriver, before: Set<string>, what: string): Promise<string> {
  let label = "";
  await expect.poll(async () => (label = (await driver.windows()).find((w) => !before.has(w) && w !== "main") ?? ""), { timeout: 60_000, message: what }).not.toBe("");
  expect(label).toMatch(/^app-/);
  return label;
}

/** Chess drew its 64 squares; else what the window shows, for the report. */
async function boardUp(w: MacDriver, what: string): Promise<void> {
  const squares = () => w.execute<number>(`return document.querySelectorAll("[data-square]").length;`).catch(() => 0);
  await expect.poll(squares, { timeout: 90_000, message: what }).toBe(64).catch(async (error: Error) => {
    const shown = await w.execute<string>(`return location.href + " | " + (document.body?.innerText ?? "").slice(0, 300);`).catch((e: Error) => e.message);
    throw new Error(`${error.message}\nThe window shows: ${shown}`);
  });
}

/** Opens Chess from the chat's + > Apps, allowing what it asks. */
async function openFromChat(p: DesktopPerson): Promise<void> {
  await expect(async () => {
    if ((await p.app.attribute('[data-testid="composer-more"]', "aria-expanded")) !== "true") await p.app.click('[data-testid="composer-more"]');
    expect(await p.app.text('[data-testid="composer-apps"]'), "the composer's + menu").not.toBeNull();
  }).toPass({ timeout: 30_000 });
  await p.app.click('[data-testid="composer-apps"]');
  await expect.poll(() => p.app.text('[data-testid="chat-built-in-app-open"]'), { timeout: 30_000, message: `${p.name}'s chat Apps lists Chess` }).not.toBeNull();
  await p.app.click('[data-testid="chat-built-in-app-open"]');
  await expect.poll(() => p.app.text('[data-testid="app-install-confirm"]'), { timeout: 30_000 }).not.toBeNull();
  await p.app.click('[data-testid="app-install-confirm"]');
}

/** A move by a click on each square, as a screen reader's activation makes it. */
const move = (w: MacDriver, from: string, to: string) =>
  w.execute(`for (const s of arguments) document.querySelector('[data-square="' + s + '"]').click();`, from, to);

test("release check: Chess that comes with the build opens on both Desktop apps of a Mac in a window of its own, plays both ways and is back after its window closed", {
  tag: ["@client:desktop", "@feature:apps.built-in", "@feature:apps.desktop-sandbox", "@feature:apps.chat.card"],
}, async ({}, testInfo) => {
  test.skip(process.platform !== "darwin", "macOS only: the system WKWebView");
  test.skip(!process.env.E2E_RELEASE_CHECK, "A release check: E2E_RELEASE_CHECK=1");
  const relay = new LocalRelay();
  const { default: testnet } = (await import(HYPERDHT_TESTNET)) as { default: (size: number, opts?: { port?: number }) => Promise<{ bootstrap: { host: string; port: number }[]; destroy(): Promise<void> }> };
  const dht = await testnet(3, { port: PORTS.dht });
  const env = {
    GHOSTLY_PKARR_RELAYS: await relay.listen(PORTS.relay),
    GHOSTLY_HYPERDHT_BOOTSTRAP: dht.bootstrap.map((node) => `${node.host}:${node.port}`).join(","),
  };
  const apps: MacDesktop[] = [];
  forgetSharedData();
  const open = (name: "a" | "b") => async () => {
    const desktop = await openMacDesktop({ name, port: PORTS[name], env });
    apps.push(desktop);
    return { app: desktop.app, stop: () => desktop.stop() };
  };
  const driver = (name: "a" | "b") => apps.find((d) => d.bundleId.endsWith(`.${name}`))!.app;
  try {
    const [alice, bob] = await Promise.all([desktopPerson("a", { env, open: open("a") }), desktopPerson("b", { env, open: open("b") })]);

    await test.step("pair: A's invite, joined by B, goes live", async () => {
      await alice.press("New chat");
      await bob.join(await alice.copyInvite());
      for (const p of [alice, bob]) {
        await expect.poll(() => p.canWrite(), { timeout: 120_000, message: `${p.name}'s chat is up` }).toBe(true);
        p.chatHash = await p.hash();
        await expect.poll(() => p.connection(), { timeout: 120_000, message: `${p.name} is live` }).toMatch(/Connected ·/);
      }
    });

    let a!: MacDriver, b!: MacDriver, bLabel = "";
    await test.step("A opens Chess from the chat's Apps, in a window of its own", async () => {
      const before = new Set(await driver("a").windows());
      await openFromChat(alice);
      a = driver("a").in(await newWindow(driver("a"), before, "A's Chess window"));
      await boardUp(a, "A's board");
      expect(await a.execute<string>("return location.href")).toBe("ghostly-app://localhost/");
    });

    await test.step("B opens it from A's card, in a window of its own", async () => {
      await bob.go(bob.chatHash!);
      await expect.poll(() => bob.app.text('[data-testid="app-card"]'), { timeout: 120_000, message: "B sees A's Chess card" }).toContain("Chess");
      const before = new Set(await driver("b").windows());
      // Chess comes with B's build too: the card offers it to install (Allow and open) or, once installed, to open.
      const offer = await bob.app.execute<string | null>(`const c = document.querySelector('[data-testid="app-card"]');
        return c?.querySelector('[data-testid="app-card-install"]') ? "install" : c?.querySelector('[data-testid="app-card-open"]') ? "open" : null;`);
      expect(offer, "the card's button").not.toBeNull();
      await bob.app.click(`[data-testid="app-card"] [data-testid="app-card-${offer}"]`);
      if (offer === "install") {
        await expect.poll(() => bob.app.text('[data-testid="app-install-confirm"]'), { timeout: 30_000 }).not.toBeNull();
        await bob.app.click('[data-testid="app-install-confirm"]');
      }
      bLabel = await newWindow(driver("b"), before, "B's Chess window");
      b = driver("b").in(bLabel);
      await boardUp(b, "B's board");
    });

    await test.step("A invites, B accepts, and they play two moves each", async () => {
      await expect.poll(() => a.execute<boolean>(`const b = document.querySelector(".setup .invite-btn"); return !!b && !b.disabled;`),
        { timeout: 90_000, message: "A can invite: B's Chess is open" }).toBe(true);
      await a.execute(`document.querySelector(".setup .invite-btn").click();`);
      await expect.poll(() => b.execute<boolean>(`const c = document.querySelector(".invitation"); return !!c && !c.hidden;`), { timeout: 60_000, message: "B gets the invitation" }).toBe(true);
      await b.execute(`document.querySelector(".invitation .accept-invite").click();`);
      for (const w of [a, b]) await expect.poll(() => w.text(".side"), { timeout: 60_000 }).toMatch(/^You play (white|black)$/);
      const [white, black] = /white/.test((await a.text(".side")) ?? "") ? [a, b] : [b, a];
      for (const [w, from, to] of [[white, "e2", "e4"], [black, "e7", "e5"], [white, "g1", "f3"], [black, "b8", "c6"]] as const) {
        await move(w, from, to);
        for (const side of [a, b]) {
          await expect.poll(async () => ({ from: (await pieces(side))[from] ?? null, to: (await pieces(side))[to] ?? null }), { timeout: 60_000, message: `${from}-${to} on both boards` })
            .toMatchObject({ from: null, to: expect.any(String) });
        }
      }
      expect(await pieces(b)).toEqual(await pieces(a));
    });

    await test.step("B closes its window and opens Chess again from the card: the game is back", async () => {
      const board = await pieces(b);
      await b.execute(`ghostly.close();`).catch(() => { /* the window goes with the call */ });
      await expect.poll(async () => (await driver("b").windows()).includes(bLabel), { timeout: 30_000, message: "B's Chess window closed" }).toBe(false);
      const before = new Set(await driver("b").windows());
      await bob.go(bob.chatHash!);
      await expect.poll(() => bob.app.text('[data-testid="app-card"] [data-testid="app-card-open"]'), { timeout: 30_000 }).not.toBeNull();
      await bob.app.click('[data-testid="app-card"] [data-testid="app-card-open"]');
      b = driver("b").in(await newWindow(driver("b"), before, "B's Chess window again"));
      await boardUp(b, "B's board again");
      await expect.poll(() => pieces(b), { timeout: 60_000, message: "the game is back" }).toEqual(board);
    });
  } finally {
    let log: string;
    try { log = readFileSync(LOG, "utf8"); } catch { log = "(no log)"; }
    writeFileSync(testInfo.outputPath("ghostly.log"), log);
    await testInfo.attach("ghostly.log", { path: testInfo.outputPath("ghostly.log"), contentType: "text/plain" });
    for (const desktop of apps) await desktop.stop().catch(() => {});
    relay.close();
    await dht.destroy();
    forgetSharedData();
  }
});
