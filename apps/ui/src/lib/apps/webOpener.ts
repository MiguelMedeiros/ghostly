/**
 * The web app's way to open a mini-app (WISP 1200): the entry the engine checked, the runner's header checked once,
 * then the app in its sandboxed frame. In a 1:1 chat it runs in that chat's panel (`running.ts`, ChatAppPanel.tsx):
 * beside the chat on a wide screen, over it on a phone, with the contact and the connection in its header. Opened
 * again in the same chat, it is shown as it was. Opened alone (the Apps page), it is full screen with the client's own
 * bar above it (the app's name, whose app it is, and Close), outside the frame. Its manifest's `view` says which: a `full` app covers the
 * whole chat too, never beside it; a `chat` app opens in a chat only (the Apps page asks which one).
 *
 * Each app it runs is registered (`registerRunningApp`): a version found revoked, or removed without Run anyway, is
 * stopped there, and its place says why until the person closes it (WISP 1200 § Takedowns).
 */
import { appFingerprint, appRefPublisher } from "@ghostly/core";
import { runnerFor, startApp, type AppStopReason, type AppView, type RunningApp } from "./broker";
import { appSlot, chatApp, isNewestChoice, noteChoice, pressTurn, setChatApp, updateChatApp } from "./running";
import { runnerPolicy } from "./runnerCheck";
import { CHAT_CLOSED, chatDeletedSince, LOCKED, lockedSince, registerRunningApp, takenDownSince, type AppOpener, type AppTakedown } from "./open";
import type { AppsPlatform, LinkedFilesHost } from "../platform";
import { openLayer } from "../layerHistory";
import { ownDirection } from "../ownDirection";
import { callWindowOn, onCallWindowShown } from "../serviceWindows";

export interface WebOpenerOptions {
  apps: () => AppsPlatform | null | undefined;
  /** "Close", in the person's language. */
  closeLabel: () => string;
  /** "App by <fingerprint>", in the person's language: under the title of an app opened alone. */
  appByLabel?: (fingerprint: string) => string;
  /** "Chess was stopped: its maker revoked this version", in the person's language (an app opened alone). */
  stoppedLabel?: (title: string, takedown: AppTakedown) => string;
  /** "Open again", in the person's language: under an app opened alone that the watchdog stopped. */
  openAgainLabel?: () => string;
  /** Why Open again failed there, in the person's language (`appErrorText`); without it, the console only. */
  errorText?: (error: unknown) => string;
  /** The person's name in a chat, for an app granted `name`: what the contact was told, or none (`nameInChat`). */
  nameIn: (linkId: string) => string | undefined;
  onStop?: (ref: string, reason: AppStopReason) => void;
  /** Files the person picks for an app granted `files` (`webFiles.ts`); none: `files.*` is `not-allowed`. */
  linkedFiles?: LinkedFilesHost;
}

/**
 * An app the person did not close (its frame navigated, broke the protocol, never started, or kept taking the focus)
 * says why in the console, and its place says it stopped (WISP 1200 § the runner, step 7): it is not told apart from
 * Close otherwise. One that never started while the person is offline did not fail: its runner page never loaded.
 */
function warnStop(title: string, reason: AppStopReason): AppTakedown | null {
  if (reason === "closed" || reason === "stopped") return null;
  console.warn(`[apps] ${title} stopped: ${reason}`);
  if (reason === "timeout" && navigator.onLine === false) return { why: "offline" };
  return reason === "unresponsive" || reason === "focus" ? { why: reason } : { why: "failed" };
}

/** A stand-in for the fingerprint while the line is translated: it goes back in as an element of its own. */
const FINGERPRINT = "\u0001";
/** The generic mark of an app (AppIcon's `AppGlyph`), drawn by the client. */
const APP_GLYPH = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><path d="M17 13.5v7M13.5 17h7"/></svg>`;
/** Each layer's own ids, for its name (`aria-labelledby`). */
let layerIds = 0;

export function webOpener({ apps, closeLabel, appByLabel = (fingerprint) => `App by ${fingerprint}`, stoppedLabel = (title) => title, openAgainLabel, errorText, nameIn, onStop, linkedFiles }: WebOpenerOptions): AppOpener {
  /** The layer of each app open alone, by app and chat: the same one opened again is shown as it is. */
  const alone = new Map<string, HTMLElement>();
  /** The layers open alone, bottom to top, each with what it made inert: only the top one is live. */
  const stack: { overlay: HTMLElement; under: HTMLElement[] }[] = [];
  /** Opens alone in the order pressed, and the newest one that put up its layer. */
  let aloneTurns = 0;
  let aloneShown = 0;
  const open: AppOpener = (ref, linkId, options) => start(ref, linkId, options);
  /** `replace`: Open again on a stopped layer, which goes only once the app can start, so a failure is said there. */
  const start = async (ref: string, linkId: string | null | undefined, options: Parameters<AppOpener>[2], replace?: () => void): Promise<void | "shown" | "superseded"> => {
    const engine = apps();
    if (!engine) throw new Error("Apps cannot run in this app");
    const host: AppsPlatform = linkedFiles ? { ...engine, linkedFiles } : engine;
    // Each open is a press in its chat, in the order pressed; it becomes the person's newest choice there, as "Back to
    // <app>" is, only once nothing can refuse it (`noteChoice` below): a refused one chose nothing.
    const turn = linkId ? pressTurn(linkId) : ++aloneTurns;
    // The same app still running in that chat (hidden by Back) is only shown again: no entry read, no runner asked, so
    // it comes back offline too.
    const already = linkId && options?.again === undefined && appSlot(linkId) ? chatApp(linkId) : undefined;
    if (linkId && already?.ref === ref && !already.stopped) { noteChoice(linkId, turn); updateChatApp(linkId, { shown: true }); return "shown"; }
    // The profile locking while it opens (its files downloading, the runner checked) stops nothing yet: it never starts.
    const locked = lockedSince();
    // Taken down or uninstalled while it opens: not running yet, so the read that found it stops nothing of it.
    const gone = takenDownSince();
    // Its chat deleted, or its contact blocked, while it opens (`stopAppsIn`): it never starts there, as on Desktop.
    const deleted = chatDeletedSince(linkId ?? null);
    // A version a store removed runs only with "Run anyway"; a revoked one never (the engine checks both again).
    const entry = await host.entry(ref, options?.runAnyway === true);
    if (locked()) throw new Error(LOCKED);
    if (deleted()) throw new Error(CHAT_CLOSED);
    // The runner from what the person granted; its server must send that runner's policy. The runner pages are never
    // cached (sw/policy.ts): offline, or when it could not be asked, it would not load, and the person is told so. Its
    // server answering with an error of its own (a 502 while it restarts, a 429) while online is the host's trouble,
    // said as the host's (`apps.errors.hostProblem`), not as the person being offline.
    const internet = entry.permissions.includes("internet");
    const policy = navigator.onLine === false ? null : await runnerPolicy(runnerFor(host, entry), fetch, internet);
    if (typeof policy === "number" && navigator.onLine !== false) throw new Error(`status: The host answered ${policy}`);
    if (policy === null || typeof policy === "number") throw new Error("offline: the runner page could not be reached");
    if (!policy) throw new Error("runner: This server does not send the policy apps run under");
    if (locked()) throw new Error(LOCKED);
    if (deleted()) throw new Error(CHAT_CLOSED);
    gone(ref, entry.digest, options?.runAnyway === true);
    replace?.();

    const launch = { ...entry, chat: linkId ? { linkId, name: nameIn(linkId) } : null };
    const view: AppView = {
      theme: () => (document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark"),
      locale: () => document.documentElement.lang || navigator.language,
    };

    // In a chat: its panel. The same app there is shown again; another one takes its place. A chat closed while it
    // opened (its files fetched again, the runner asked) has no panel: the app never starts, nor alone over the page the
    // person went to.
    const slot = linkId ? appSlot(linkId) : undefined;
    if (linkId && !slot) throw new Error(CHAT_CLOSED);
    if (linkId && slot) {
      // Another open pressed in this chat after this one, and past its own checks while this one was on its way (its
      // files downloading, the runner checked), or "Back to <app>" on the one running there, is what the person wants
      // now: this one starts nothing, never stopping the app they chose, and tells the contact nothing, not even an
      // "opened" card it still owes there (`sendOpenedCard`): it is not what runs. A newer one refused meanwhile
      // (revoked, offline, locked) chose nothing: this one still opens.
      if (!isNewestChoice(linkId, turn)) return "superseded";
      const there = chatApp(linkId);
      // Open again on a stopped app that the person closed meanwhile (Close, Back): it stays closed.
      if (options?.again !== undefined && there?.running !== options.again) throw new Error("closed while it opened again");
      // Nothing refuses it now: it is the person's newest choice here, and an older open still on its way starts nothing.
      noteChoice(linkId, turn);
      if (there?.ref === ref && !there.stopped) { updateChatApp(linkId, { shown: true }); return "shown"; }
      if (there && !there.stopped) there.running.stop();
      let running: RunningApp | null = null;
      let takenDown: AppTakedown | null = null;
      const runAnyway = options?.runAnyway === true;
      const unregister = registerRunningApp({
        ref, digest: entry.digest, runAnyway, linkId,
        takeDown: (takedown) => { takenDown = takedown; running?.stop(); },
        stop: () => running?.stop(),
      });
      running = startApp({
        container: slot, host, launch, view,
        onStop: (reason) => {
          unregister();
          const mine = !running || chatApp(linkId)?.running === running;
          const why = takenDown ?? warnStop(entry.title, reason);
          // Taken down, or stopped on its own: the panel stays and says why until the person closes it. One the person
          // went Back from stays behind Back (its way back says it stopped): over the chat, it took the message field's focus.
          // It stays registered until it goes: the profile locking, its contact blocked or the app uninstalled closes it
          // as it does a running one, or its Open again would fail there. Already stopped, a takedown changes nothing of it.
          const was = chatApp(linkId);
          if (mine && why) {
            const stoppedApp = running!;
            const release = registerRunningApp({
              ref, digest: entry.digest, runAnyway, linkId,
              takeDown: () => {},
              stop: () => { if (chatApp(linkId)?.running === stoppedApp) setChatApp(linkId, null); },
            });
            setChatApp(linkId, { ref, title: entry.title, shown: was?.shown ?? true, wide: was?.wide ?? false, view: entry.view ?? "chat", running: stoppedApp, runAnyway, stopped: why, release });
          } else if (mine) setChatApp(linkId, null);
          onStop?.(ref, reason);
        },
        onServing: (on) => { if (chatApp(linkId)?.running === running) updateChatApp(linkId, { serving: on }); },
      });
      // The same app opened again where it stopped (Open again) keeps the place the person gave it: over the chat's
      // whole width stays there.
      setChatApp(linkId, { ref, title: entry.title, shown: true, wide: there?.ref === ref && there.wide, view: entry.view ?? "chat", running, runAnyway });
      return;
    }

    // Alone: full screen and modal. The app under it is inert until it goes; Close has the focus, Escape closes, and
    // the focus goes back to what opened it (or that app's Open on the Apps page, when a dialog opened it and went).
    // Open pressed twice before it shows (a double click) gets here twice: the second finds the first one's layer.
    const place = `${linkId ?? ""} ${ref}`;
    if (alone.get(place)?.isConnected) return "shown";
    // Another app opened alone, pressed after this one and up while this one was on its way, is what the person wants
    // now: this one starts nothing, nor lands over it. A newer one refused meanwhile chose nothing: this one still opens.
    if (turn < aloneShown) return "superseded";
    // Drawn over the whole app, a call's windows too: not over a call on screen, ringing or on (one that comes later
    // hides it, below), as a contact's shared app does not. Its Open was pressed before the call came, or during it.
    if (callWindowOn()) throw new Error("call-on: A call is on screen");
    aloneShown = turn;
    const before = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("data-testid", "mini-app");
    overlay.setAttribute("data-place", "alone");
    // `app-alone`: on a touch screen it ends where the keyboard starts (index.css), or the app's field is under it.
    overlay.className = "app-alone fixed inset-0 z-50 flex flex-col bg-sidebar-bg text-text-primary";
    const bar = document.createElement("div");
    // `alone-bar`: on a phone the layer covers the whole screen, status bar included, so the bar starts below the clock
    // and the notch (index.css), or Close sits under them and cannot be pressed (the installed web app on an iPhone).
    bar.className = "alone-bar flex items-center gap-2 border-b border-border px-3 py-2 text-sm";
    // The app's title is any words its publisher chose ("Ghostly", "Security check"): the bar, the only line the client
    // draws above the app, also says it is an app and whose, by its publisher's fingerprint as the install screen shows
    // it, and so does the layer's name. The generic app mark, never the app's own icon, which its publisher drew.
    const id = `mini-app-${++layerIds}`;
    const mark = document.createElement("span");
    mark.setAttribute("aria-hidden", "true");
    mark.className = "shrink-0 grid place-items-center w-7 h-7 rounded-lg bg-accent/15 text-accent";
    mark.innerHTML = APP_GLYPH;
    const names = document.createElement("div");
    names.className = "min-w-0 flex-1";
    const title = document.createElement("span");
    title.id = `${id}-title`;
    title.className = "text-match-parent block truncate font-medium";
    title.setAttribute("data-testid", "mini-app-title");
    title.dir = "auto";
    title.textContent = entry.title;
    const by = document.createElement("span");
    by.id = `${id}-by`;
    by.className = "block truncate text-[12px] leading-tight text-text-secondary";
    by.setAttribute("data-testid", "mini-app-by");
    appByLabel(FINGERPRINT).split(FINGERPRINT).forEach((part, i) => {
      if (i > 0) {
        const fingerprint = document.createElement("bdi");
        fingerprint.dir = "ltr";
        fingerprint.className = "font-mono tracking-wide";
        fingerprint.textContent = appFingerprint(appRefPublisher(ref));
        by.append(fingerprint);
      }
      if (part) by.append(part);
    });
    names.append(title, by);
    overlay.setAttribute("aria-labelledby", `${title.id} ${by.id}`);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "min-h-11 rounded px-3 py-1 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
    close.textContent = closeLabel();
    const box = document.createElement("div");
    box.className = "relative flex-1 [&>iframe]:absolute [&>iframe]:inset-0 [&>iframe]:h-full [&>iframe]:w-full [&>iframe]:border-0";
    // Why it stopped, said politely in a line that is there, empty, from the start, as a live region must be before
    // what it says: the focus stays on Close, or goes there from the app's frame, and a line that came with its words
    // was not read out.
    const said = document.createElement("div");
    said.setAttribute("role", "status");
    bar.append(mark, names, close);
    overlay.append(bar, box, said);
    // The app's shell (App.tsx), not the whole page: the lock screen, drawn above the app, must still take a password.
    // An app already open alone goes under this one, inert too: covered, it gets no Tab, no keys and no file sheet.
    const under = [...document.querySelectorAll<HTMLElement>(".two-pane, .app-shell"), ...stack.map((layer) => layer.overlay)].filter((node) => !node.inert);
    document.body.appendChild(overlay);
    alone.set(place, overlay);
    const layer = { overlay, under };
    stack.push(layer);
    for (const node of under) node.inert = true;
    close.focus({ preventScroll: true });
    // Back (Android's back gesture) closes it, as it does every dialog and sheet: without an entry of its own, Back moved
    // the page under it to the one before, the app stayed on top, and Close then left the focus nowhere.
    let closed = openLayer(() => end());
    // A call that rings or starts is drawn in the shell this layer made inert, under it: the app makes way for it, or
    // the call could be neither seen nor answered. It is the person's own app, not a contact's: hidden, not stopped (an
    // unsaved edit, a game in progress stays), with what it made inert live again, and back as it was once no call's
    // window is on screen (the ringing declined or missed; answered, once the call ends). Hidden, Back closes nothing
    // of it: the person cannot see it.
    let hidden = false;
    const hide = () => {
      if (hidden || !overlay.isConnected) return;
      hidden = true;
      overlay.hidden = true;
      for (const node of layer.under) node.inert = false;
      closed();
    };
    const show = () => {
      if (!hidden || !overlay.isConnected) return;
      hidden = false;
      overlay.hidden = false;
      for (const node of layer.under) node.inert = true;
      closed = openLayer(() => end());
    };
    const madeWay = onCallWindowShown(hide, show);

    /** Its stopped layer, registered until it goes as a running app is (`onStop` below). */
    let release = () => {};
    const dismiss = () => {
      release();
      madeWay();
      closed();
      // One that goes from under another (stopped, taken down) leaves what it made inert to the one above it.
      const at = stack.indexOf(layer);
      if (at >= 0) stack.splice(at, 1);
      const above = at >= 0 ? stack[at] : undefined;
      if (above) above.under.push(...layer.under);
      else for (const node of layer.under) node.inert = false;
      overlay.remove();
      if (alone.get(place) === overlay) alone.delete(place);
      // Gone while hidden (the profile locked, taken down): the focus is the call's, where it stays.
      if (hidden) return;
      const row = document.querySelector<HTMLElement>(`[data-testid=installed-app][data-ref="${CSS.escape(ref)}"] [data-testid=installed-app-open]`);
      (before?.isConnected ? before : row)?.focus({ preventScroll: true });
    };
    let takenDown: AppTakedown | null = null;
    const unregister = registerRunningApp({
      ref, digest: entry.digest, runAnyway: options?.runAnyway === true,
      takeDown: (takedown) => { takenDown = takedown; running.stop(); },
      stop: () => running.stop(),
    });
    const running = startApp({
      container: box, host, launch, view,
      onStop: (reason) => {
        unregister();
        const stopped = takenDown ?? warnStop(entry.title, reason);
        onStop?.(ref, reason);
        if (!stopped) { dismiss(); return; }
        // Taken down, or stopped on its own: its place says why, under the same bar, until Close. The profile locking
        // or the app uninstalled closes it as it does a running one; already stopped, a takedown changes nothing of it.
        release = registerRunningApp({ ref, digest: entry.digest, runAnyway: options?.runAnyway === true, takeDown: () => {}, stop: dismiss });
        const why = document.createElement("p");
        why.setAttribute("data-testid", "mini-app-stopped");
        why.className = "m-0 p-6 text-center text-sm text-text-secondary";
        why.textContent = stoppedLabel(entry.title, stopped);
        box.remove();
        said.append(why);
        // Stopped by the watchdog: it may run fine once started again, and the person decides.
        if (stopped.why === "unresponsive" && openAgainLabel) {
          const again = document.createElement("button");
          again.type = "button";
          again.setAttribute("data-testid", "mini-app-open-again");
          // Dimmed with the wait cursor while it opens again (aria-disabled), as in a chat's panel: busy for a screen
          // reader only, it looked as though the press did nothing.
          again.className = "mx-auto min-h-11 rounded border border-accent px-4 py-1 text-sm font-medium text-accent hover:bg-surface-hover cursor-pointer aria-disabled:cursor-wait aria-disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
          again.textContent = openAgainLabel();
          const failed = document.createElement("p");
          failed.setAttribute("role", "alert");
          failed.setAttribute("data-testid", "mini-app-open-again-error");
          failed.className = "m-0 px-6 py-2 text-center text-sm text-danger-ink empty:hidden";
          again.addEventListener("click", () => {
            if (again.getAttribute("aria-busy") === "true") return;
            again.setAttribute("aria-busy", "true");
            again.setAttribute("aria-disabled", "true");
            failed.textContent = "";
            // The layer stays until the app can start: a failure is said under the button, not on the page under it.
            // Closed meanwhile: it stays closed.
            const replace = () => { if (!overlay.isConnected) throw new Error("closed while it opened again"); dismiss(); };
            // A new run, of the version installed now: Run anyway was the person's for the one that stopped. A version a
            // store removed is refused with its store's line, and the person decides again from its details.
            start(ref, linkId, { ...options, runAnyway: false }, replace).catch((error: unknown) => {
              console.warn(`[apps] ${entry.title} did not open again`, error);
              if (!overlay.isConnected) return;
              again.removeAttribute("aria-busy");
              again.removeAttribute("aria-disabled");
              if (!errorText) return;
              // An English error shown as it came keeps its own direction in Arabic, as the chat panel's line does.
              const text = errorText(error);
              const dir = ownDirection(text);
              if (dir) failed.dir = dir; else failed.removeAttribute("dir");
              failed.textContent = text;
            });
          });
          said.after(again, failed);
        }
        // The focus was in the app's frame, gone with it: Close has it, so Escape still closes.
        if (overlay.isConnected && !overlay.contains(document.activeElement)) close.focus({ preventScroll: true });
      },
    });
    const end = () => { if (overlay.isConnected && !running.frame.isConnected) dismiss(); else running.stop(); };
    close.addEventListener("click", end);
    overlay.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); end(); } });
  };
  return open;
}
