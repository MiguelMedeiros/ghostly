import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { memoryHost } from "../../lib/apps/memoryHost";
import { appErrorText } from "../../lib/apps/errors";
import { stopRunningApps } from "../../lib/apps/open";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";
import { translateWith } from "../../locales/translate";
import { LOCALES as locales } from "../i18n/locales";
import { renderApp } from "../render";

// covers: apps.view, calls.audio

// An app opened alone (the Apps page) is drawn over the whole app and makes the app's shell inert. A call that rings
// meanwhile is drawn in the shell (the chat's call layer): under the app and inert, it could not be seen or answered.
// It makes way, as a contact's shared app and a video filling the window do.
vi.mock("../../lib/apps/runnerCheck", () => ({ runnerAvailable: vi.fn(async () => true), runnerPolicy: vi.fn(async () => true), forgetRunnerCheck: () => {}, isRunnerPolicy: () => true }));
const stops: string[] = [];
let lastStop: (reason?: string) => void = () => {};
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, onStop }: { container: HTMLElement; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("iframe");
    container.appendChild(frame);
    let done = false;
    const stop = (reason = "stopped") => { if (done) return; done = true; stops.push(reason); frame.remove(); onStop?.(reason); };
    lastStop = stop;
    return { frame, phase: "running", stop };
  },
}));

const CHESS = "pubkeyalpha/chess";
const entry: AppEntry = { ref: CHESS, digest: "c", version: "1.0.0", title: "Chess", permissions: [], entry: "<p>chess</p>", view: "full" };

function opener(read: () => Promise<AppEntry> = async () => entry) {
  const host = memoryHost("ghostly-app://localhost/", "ghostly-app://localhost/");
  host.entry = read;
  return webOpener({ apps: () => host, nameIn: () => undefined, closeLabel: () => "Close" });
}

const layers = () => [...document.querySelectorAll<HTMLElement>("[data-place=alone]")];
const inert = (node: Element) => !!node.closest("[inert]");

let shell: HTMLElement;
let callLayer: HTMLElement;
beforeEach(() => {
  stops.length = 0;
  shell = document.createElement("div");
  shell.className = "app-shell";
  callLayer = document.createElement("div");
  shell.appendChild(callLayer);
  document.body.appendChild(shell);
});
afterEach(() => {
  stopRunningApps();
  document.body.replaceChildren();
});

describe("an app open alone when a call rings (web)", () => {
  it("closes, so the ringing card is on screen, live and has the focus", async () => {
    await opener()(CHESS, null);
    expect(layers()).toHaveLength(1);
    expect(inert(callLayer)).toBe(true);

    const ringing = renderApp(
      <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />,
      { container: callLayer },
    );
    const card = screen.getByTestId("incoming-call");
    expect(layers()).toEqual([]);
    expect(stops).toHaveLength(1);
    expect(inert(card)).toBe(false);
    expect(card).toHaveFocus();
    await act(async () => ringing.unmount());
  });

  it("two open alone, one over the other: both close", async () => {
    const open = opener();
    await open(CHESS, null);
    await open("pubkeyalpha/vault", null);
    expect(layers()).toHaveLength(2);

    const ringing = renderApp(
      <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />,
      { container: callLayer },
    );
    expect(layers()).toEqual([]);
    expect(inert(screen.getByTestId("incoming-call"))).toBe(false);
    await act(async () => ringing.unmount());
  });

  it("one already stopped (its place says why) goes too", async () => {
    await opener()(CHESS, null);
    // Stopped on its own: the layer stays and says why until Close.
    lastStop("crashed");
    expect(layers()).toHaveLength(1);
    expect(inert(callLayer)).toBe(true);
    const ringing = renderApp(
      <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />,
      { container: callLayer },
    );
    expect(layers()).toEqual([]);
    expect(inert(callLayer)).toBe(false);
    await act(async () => ringing.unmount());
  });

  // Open pressed before the call came, its files still being read when it rings: drawn after, it covered the card.
  it("one still opening when the call rings is not drawn over it, and says why", async () => {
    let release = () => {};
    const opening = opener(() => new Promise<AppEntry>((done) => { release = () => done(entry); }))(CHESS, null);
    const ringing = renderApp(
      <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />,
      { container: callLayer },
    );
    release();
    const refused = await opening.then(() => null, (e: unknown) => e);
    expect(layers()).toEqual([]);
    expect(stops).toEqual([]);
    expect(inert(screen.getByTestId("incoming-call"))).toBe(false);
    expect(appErrorText(refused, translateWith(locales.pt, "pt"))).toBe("Há uma chamada em andamento. Encerre-a para abrir o app.");
    await act(async () => ringing.unmount());
  });

  it("one opened while a call is on screen is not drawn over it", async () => {
    const ringing = renderApp(
      <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />,
      { container: callLayer },
    );
    await expect(opener()(CHESS, null)).rejects.toThrow(/^call-on: /);
    expect(layers()).toEqual([]);
    expect(inert(callLayer)).toBe(false);
    await act(async () => ringing.unmount());
    // The call gone, it opens.
    await opener()(CHESS, null);
    expect(layers()).toHaveLength(1);
  });
});
