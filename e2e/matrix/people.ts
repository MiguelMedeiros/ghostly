import { expect } from "@playwright/test";
import { openDesktop, type DesktopApp } from "../support/desktop";
import { setClipboard } from "../support/clipboard";
import { chatPane, either, go, type Actor } from "./actors";

/**
 * One person in a scenario that has a Desktop peer, whichever client they are on. The browser clients
 * are driven by Playwright (actors.ts); Desktop through WebDriver (support/desktop.ts), which clicks,
 * types and runs a script in the page, and no more. The chat blocks for Desktop scenarios
 * (desktop.ts) go through this, so the same block pairs web with Desktop and Desktop with Desktop.
 */
export interface Person {
  name: string;
  kind: "web" | "extension" | "desktop";
  /** Where this person's chat lives (`#/chat/…`), once there is one. */
  chatHash?: string;
  go(hash: string): Promise<void>;
  /** Clicks a button (or a link) by its text, `title` or `aria-label`, inside `within` when given. */
  press(label: string, within?: string): Promise<void>;
  /** The invite of a new chat, as "Copy invite" puts it on the clipboard. */
  copyInvite(): Promise<string>;
  /** "Join chat", with this text on the clipboard. */
  join(invite: string): Promise<void>;
  /** The message box can be written in: the chat is up. */
  canWrite(): Promise<boolean>;
  hash(): Promise<string>;
  say(text: string): Promise<void>;
  /** Whether the open conversation shows this text. */
  shows(text: string): Promise<boolean>;
  /** Whether one of this person's texts still has one tick: sent, waiting for its receipt. */
  awaitingReceipt(): Promise<boolean>;
  /** The page's visible text, for the report when something fails. */
  snapshot(): Promise<string>;
  /** The chat header's connection state, as its label says (`Connected · Iroh`). */
  connection(): Promise<string>;
  /**
   * Connection options: prefer one transport, with or without fallback. Returns which transports this
   * client offers at all (the others are disabled there).
   */
  preferTransport(preferred: "WebRTC" | "Iroh" | "HyperDHT" | undefined, fallback: boolean): Promise<string[]>;
  /** Leaves (closes the app or the page) and returns how to come back to the chat. */
  away(): Promise<() => Promise<void>>;
  /**
   * The open chat's audio call button: whether it is off (`aria-disabled`: an off call button keeps its focus and
   * its reason for a screen reader) and why (its title), whether this client's page has
   * WebRTC, and whether it can call at all (a Linux Desktop has no WebRTC and calls natively, in GStreamer).
   */
  callButton(): Promise<{ disabled: boolean; title: string | null; rtc: boolean; calls: boolean }>;
  /** The call window's text, or null when there is no call window. */
  callWindow(): Promise<string | null>;
}

/** `callButton` as a page script, for Desktop (WebDriver runs a string). */
const CALL_BUTTON = `
  const button = document.querySelector('[data-testid="call-audio"]');
  const rtc = typeof RTCPeerConnection !== "undefined";
  return { disabled: !button || button.disabled || button.getAttribute("aria-disabled") === "true", title: button?.getAttribute("title") ?? null, rtc, calls: rtc || "__TAURI_INTERNALS__" in window };`;

/**
 * What a Desktop `say` that never sent finds on the page: the message box (how many match, its words, whether it is
 * off), where the focus is, the chat's connection label, the dialogs open, and the page's last lines (a send refused
 * shows its reason there, the words back in the box).
 */
const SEND_STATE = `
  const boxes = [...document.querySelectorAll(arguments[0])];
  const box = boxes[0];
  const active = document.activeElement;
  const text = document.body.innerText;
  return {
    boxes: boxes.length,
    value: box ? box.value : null,
    disabled: box ? box.disabled : null,
    focused: active ? active.tagName + (active.getAttribute("placeholder") ? " " + active.getAttribute("placeholder") : "") + (active.getAttribute("aria-label") ? " " + active.getAttribute("aria-label") : "") : null,
    connection: document.querySelector('[data-testid="connection-options"]')?.getAttribute("aria-label") ?? null,
    dialogs: [...document.querySelectorAll('[role=dialog], dialog[open]')].map((d) => d.getAttribute("aria-label") || d.innerText.slice(0, 80)),
    hash: location.hash,
    visibility: document.visibilityState,
    lastLines: text.slice(-400),
  };`;

/* ---------- the browser clients ---------- */

export function webPerson(actor: Actor): Person {
  const page = () => actor.page;
  const person: Person = {
    name: actor.name,
    kind: actor.kind,
    get chatHash() { return actor.chatHash; },
    set chatHash(hash) { actor.chatHash = hash; },
    go: (hash) => go(actor, hash),
    press: async (label, within) => {
      const scope = within ? page().locator(within) : page();
      await scope.getByRole("button", { name: either(label) }).or(scope.getByTitle(label, { exact: true })).first().click();
    },
    copyInvite: async () => {
      await page().evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (value: string) => { (window as unknown as { qaInvite: string }).qaInvite = value; } },
        });
      });
      await page().getByTestId("invite-card").getByRole("button", { name: either("Copy invite") }).click();
      return page().evaluate(() => (window as unknown as { qaInvite: string }).qaInvite);
    },
    join: async (invite) => {
      await page().getByRole("button", { name: either("Join chat") }).first().click();
      await setClipboard(page(), invite);
      await page().getByRole("button", { name: either("Paste from clipboard") }).click();
    },
    canWrite: () => page().getByPlaceholder("Message…").isEnabled(),
    hash: () => page().evaluate(() => location.hash),
    say: async (text) => {
      const box = page().getByPlaceholder("Message…");
      await expect(box).toBeEnabled({ timeout: 60_000 });
      await box.fill(text);
      await box.press("Enter");
    },
    shows: async (text) => (await chatPane(actor).getByText(text, { exact: true }).count()) > 0,
    awaitingReceipt: async () => (await chatPane(actor).locator('[data-testid="message-delivery"][data-delivery="sent"]').count()) > 0,
    snapshot: () => page().evaluate(() => document.body.innerText),
    connection: async () => (await page().getByTestId("connection-options").getAttribute("aria-label")) ?? "",
    preferTransport: async (preferred, fallback) => {
      const menu = page().getByTestId("connection-menu"), trigger = page().getByTestId("connection-options");
      if ((await menu.getAttribute("open")) === null) await trigger.click();
      if ((await menu.getAttribute("open")) === null) await trigger.click();
      const dialog = page().getByRole("dialog", { name: "Connection options" });
      const offered: string[] = [];
      for (const name of ["WebRTC", "Iroh", "HyperDHT"]) if (await dialog.getByRole("radio", { name, exact: true }).isEnabled()) offered.push(name);
      // One this app or the contact's lacks cannot be chosen: its option is off, and says why (a Desktop on Linux has
      // no WebRTC, and its capability record says so from the start).
      if (preferred && offered.includes(preferred)) await dialog.getByRole("radio", { name: preferred, exact: true }).check();
      const toggle = dialog.getByRole("switch", { name: "Fallback" });
      if ((await toggle.isChecked()) !== fallback) await toggle.click();
      await expect(toggle).toBeChecked({ checked: fallback });
      await page().keyboard.press("Escape");
      return offered;
    },
    away: async () => {
      const url = page().url();
      await page().close();
      return async () => {
        actor.page = await actor.context.newPage();
        await actor.page.goto(url);
        await expect(chatPane(actor)).toBeVisible({ timeout: 60_000 });
      };
    },
    callWindow: async () => {
      const window = page().getByTestId("call-window");
      return (await window.count()) ? window.first().innerText() : null;
    },
    callButton: () => page().evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="call-audio"]');
      const rtc = typeof RTCPeerConnection !== "undefined";
      return { disabled: !button || button.disabled || button.getAttribute("aria-disabled") === "true", title: button?.getAttribute("title") ?? null, rtc, calls: rtc };
    }),
  };
  return person;
}

/* ---------- Desktop ---------- */

/**
 * Finds a button (or link) by what a person reads on it, its `title` or its `aria-label`, and clicks it;
 * throws with what there was instead. Runs in the page: WebDriver's selectors are CSS only.
 * An off button (`disabled`, or `aria-disabled` as the call buttons are) throws too, so `press` waits for it to come
 * on as a Playwright click does: clicking it would do nothing, and the test would go on as if it had (a call pressed
 * before the contact's calls are known never rings).
 */
const PRESS = `
  const [label, within] = arguments;
  const root = within ? document.querySelector(within) : document;
  if (!root) throw new Error("nothing at " + within);
  const candidates = [...root.querySelectorAll("button, a, [role=button], [role=tab], [role=radio], [role=switch]")];
  const named = (e) => [e.textContent, e.getAttribute("title"), e.getAttribute("aria-label")].some((t) => t && t.trim() === label);
  const off = (e) => e.disabled || e.getAttribute("aria-disabled") === "true";
  const found = candidates.filter(named);
  if (!found.length) throw new Error("no button " + JSON.stringify(label));
  const target = found.find((e) => !off(e));
  if (!target) throw new Error("button " + JSON.stringify(label) + " is off: " + (found[0].getAttribute("title") ?? ""));
  target.click();
`;

export interface DesktopPerson extends Person {
  app: DesktopApp;
  stop(): Promise<void>;
}

/**
 * A Desktop app of its own (`home`, `profile`), pointed at the test's relay and HyperDHT bootstrap by `env`.
 * `binary` opens another build than the current one: an older release's (e2e/desktop/compat.spec.ts).
 * `open` starts it some other way: on a Mac, through the test driver (support/desktopMac.ts).
 */
export async function desktopPerson(name: string, options: {
  home?: string; env: Record<string, string>; binary?: string; open?: () => Promise<{ app: DesktopApp; stop: () => Promise<void> }>;
}): Promise<DesktopPerson> {
  const open = options.open ?? (() => openDesktop({ profile: `matrix-${name}`, home: options.home, env: options.env, binary: options.binary }));
  let session = await open();
  const app = () => session.app;
  const run = <T>(script: string, ...args: unknown[]) => app().execute<T>(script, ...args);
  // The app is up once it has drawn its home.
  const booted = () => expect.poll(() => app().text('[title="New chat"]'), { timeout: 90_000 }).not.toBeNull();
  await booted();
  const person: DesktopPerson = {
    name,
    kind: "desktop",
    get app() { return app(); },
    go: async (hash) => { await run(`location.hash = arguments[0];`, hash); },
    // Waits for the button like a Playwright click does: the page draws it a moment after the last action.
    press: (label, within) => expect(async () => { await run(PRESS, label, within ?? null); }).toPass({ timeout: 30_000 }),
    copyInvite: async () => {
      await run(`Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v) => { window.qaInvite = v; } } });`);
      await person.press("Copy invite", '[data-testid="invite-card"]');
      // An invite is a secret: the app copies it natively (`copy_secret`, marked so clipboard histories keep no copy),
      // past the page's clipboard, and the test build's clipboard is a stand-in. The card shows the same link in full.
      let invite: string | null = null;
      await expect.poll(async () => (invite = await run<string | null>(
        `return window.qaInvite ?? document.querySelector('[data-testid="invite-card"] [data-testid="invite-link"]')?.getAttribute("title") ?? null;`))).not.toBeNull();
      return invite!;
    },
    join: async (invite) => {
      // Desktop reads the clipboard natively (the host's readClipboardText), out of a page script's reach, and
      // the test does not touch the machine's clipboard: an empty one opens the invite field, where the invite goes in
      // whole, as a paste puts it (one input). Not typed as keys: WebKitWebDriver holds the page for up to 1.4 s before
      // the first of 243 keys on a loaded host, which dht-direct.spec.ts's watch over the page's timers reads as a freeze.
      await person.press("Join chat");
      await person.press("Paste from clipboard");
      const field = 'dialog textarea[placeholder="Paste invite…"]';
      await expect.poll(() => app().text(field), { message: `${name}'s invite field` }).not.toBeNull();
      const entered = await run<string | null>(`
        const field = document.querySelector(arguments[0]);
        if (!field) return null;
        field.focus();
        document.execCommand("insertText", false, arguments[1]);
        return field.value;`, field, invite);
      expect(entered, `${name}'s invite field holds the invite`).toBe(invite);
      await person.press("Join chat", "dialog form");
    },
    canWrite: () => run<boolean>(`const box = document.querySelector('[placeholder="Message…"]'); return !!box && !box.disabled;`),
    hash: () => run<string>(`return location.hash;`),
    say: async (text) => {
      const box = '[placeholder="Message…"]';
      await expect.poll(() => person.canWrite(), { timeout: 60_000 }).toBe(true);
      // The text goes in whole, as `join` puts the invite in, and only Enter is a key. Typed key by key, a loaded host's
      // WebKitWebDriver now and then ends the run of keys with a bare "unknown error", with no telling how many landed.
      const entered = await run<string | null>(`
        const box = document.querySelector(arguments[0]);
        if (!box) return null;
        box.focus();
        document.execCommand("insertText", false, arguments[1]);
        return box.value;`, box, text);
      expect(entered, `${name}'s message box holds the text`).toBe(text);
      // Enter sends it and empties the box. A failed call may still have pressed it: Enter again only when the box still
      // holds the text a while later, so the text never goes twice.
      const left = () => run<string | null>(`return document.querySelector(arguments[0])?.value ?? null;`, box);
      let pressed: unknown = null;
      await expect(async () => {
        if (await left() !== text) return;
        await app().type(box, "\uE007").then(() => { pressed = null; }, (error: unknown) => { pressed = error; });
        await expect.poll(left, { timeout: 10_000 }).not.toBe(text);
      }, `${name} sends “${text}”`).toPass({ timeout: 60_000 }).catch(async (error: Error) => {
        // Seen once on Omarchy (compat.spec.ts, the first text over the DHT) with nothing said of why: what the page
        // shows now, read in one script and bounded, since a page that stopped answering is an answer too. The link and
        // pkarr lines are in the apps' ghostly.log, which the spec attaches.
        const state = await Promise.race([
          run<unknown>(SEND_STATE, box).catch((failure: Error) => `no answer: ${failure.name}: ${failure.message}`),
          new Promise<string>((done) => setTimeout(() => done("no answer in 10 s"), 10_000).unref()),
        ]);
        const enter = pressed instanceof Error ? `${pressed.name}: ${pressed.message}` : "no error";
        const said = error.message;
        error.message += `\n\nThe last Enter: ${enter}\n${name}'s page: ${JSON.stringify(state, null, 2)}`;
        error.stack = error.stack?.replace(said, error.message);
        throw error;
      });
    },
    shows: (text) => run<boolean>(`
      const pane = document.querySelector(".chat-wallpaper");
      return !!pane && [...pane.querySelectorAll("*")].some((e) => e.childElementCount === 0 && e.textContent === arguments[0]);`, text),
    awaitingReceipt: () => run<boolean>(`return !!document.querySelector('.chat-wallpaper [data-testid="message-delivery"][data-delivery="sent"]');`),
    snapshot: () => run<string>(`return document.body.innerText;`),
    connection: async () => (await app().attribute('[data-testid="connection-options"]', "aria-label")) ?? "",
    preferTransport: async (preferred, fallback) => {
      if ((await app().attribute('[data-testid="connection-menu"]', "open")) === null) await app().click('[data-testid="connection-options"]');
      if ((await app().attribute('[data-testid="connection-menu"]', "open")) === null) await app().click('[data-testid="connection-options"]');
      // Clicked from the page, as a person's tap lands: the options are buttons with role=radio, the switch a
      // transparent input over its label. What they show checked is the engine's state, drawn back.
      const input = (selector: string) => `(document.querySelector('[data-testid="connection-menu"]') ?? document).querySelector(${JSON.stringify(selector)})`;
      const radio = (name: string) => input(`[role=radio][aria-label="${name}"]`);
      const toggle = input('input[role=switch][aria-label="Fallback"]');
      const offered: string[] = [];
      for (const name of ["WebRTC", "Iroh", "HyperDHT"]) if (await run<boolean>(`const option = ${radio(name)}; return !!option && !option.disabled;`)) offered.push(name);
      // One this app lacks (WebRTC on Linux) cannot be chosen: its option is off, and says why.
      if (preferred && offered.includes(preferred)) {
        await run(`${radio(preferred)}.click();`);
        // The Fallback switch sends the preference the page shows: only once the choice is drawn, or it sends the old one.
        await expect.poll(() => run<boolean>(`return ${radio(preferred)}.getAttribute("aria-checked") === "true";`), { message: `${name} chose ${preferred}` }).toBe(true);
      }
      if (await run<boolean>(`return ${toggle}.checked;`) !== fallback) await run(`${toggle}.click();`);
      await expect.poll(() => run<boolean>(`return ${toggle}.checked;`), { message: `${name}'s Fallback is ${fallback ? "on" : "off"}` }).toBe(fallback);
      await run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
      return offered;
    },
    away: async () => {
      const hash = person.chatHash;
      await session.stop();
      return async () => {
        session = await open();
        await booted();
        if (hash) await person.go(hash);
      };
    },
    callButton: () => run(CALL_BUTTON),
    callWindow: () => run<string | null>(`return document.querySelector('[data-testid="call-window"]')?.innerText ?? null;`),
    stop: () => session.stop(),
  };
  return person;
}
