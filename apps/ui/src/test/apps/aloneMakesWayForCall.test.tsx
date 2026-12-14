import { act, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncomingCallNotification } from "../../components/IncomingCallNotification";
import { memoryHost } from "../../lib/apps/memoryHost";
import { appErrorText } from "../../lib/apps/errors";
import { stopRunningApps } from "../../lib/apps/open";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppEntry } from "../../lib/platform";
import { callWindowShown } from "../../lib/serviceWindows";
import { translateWith } from "../../locales/translate";
import { LOCALES as locales } from "../i18n/locales";
import { renderApp } from "../render";

// covers: apps.view, calls.audio

// An app opened alone (the Apps page) is drawn over the whole app and makes the app's shell inert. A call that rings
// meanwhile is drawn in the shell (the chat's call layer): under the app and inert, it could not be seen or answered.
// It makes way, as a contact's shared app and a video filling the window do; but it is the person's own app: hidden,
// never stopped (what it holds stays), and back as it was once no call's window is on screen.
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
const shown = () => layers().filter((layer) => !layer.hidden);
const inert = (node: Element) => !!node.closest("[inert]");
const frameOf = (layer: HTMLElement) => layer.querySelector("iframe");

const ringingCard = () => <IncomingCallNotification peerName="Casper" hasVideo={false} onAcceptAudio={vi.fn()} onAcceptVideo={vi.fn()} onReject={vi.fn()} />;
/** The call's own window once answered (CallOverlay), as far as the app's layer is concerned. */
function CallWindow() {
  useEffect(callWindowShown, []);
  return <div data-testid="call-window" />;
}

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
  it("is hidden, not stopped, so the ringing card is on screen, live and has the focus; back as it was once it stops ringing", async () => {
    await opener()(CHESS, null);
    const [layer] = layers();
    const frame = frameOf(layer);
    expect(frame).not.toBeNull();
    expect(inert(callLayer)).toBe(true);

    const ringing = renderApp(ringingCard(), { container: callLayer });
    const card = screen.getByTestId("incoming-call");
    expect(layer.hidden).toBe(true);
    expect(stops).toEqual([]);
    expect(frame!.isConnected).toBe(true);
    expect(inert(card)).toBe(false);
    expect(inert(shell)).toBe(false);
    expect(card).toHaveFocus();

    // Declined, missed or the caller hung up: the card goes, the app is back with the same frame, over an inert shell.
    await act(async () => ringing.unmount());
    expect(layers()).toEqual([layer]);
    expect(layer.hidden).toBe(false);
    expect(frameOf(layer)).toBe(frame);
    expect(frame!.isConnected).toBe(true);
    expect(stops).toEqual([]);
    expect(inert(shell)).toBe(true);
    expect(inert(layer)).toBe(false);
    // The focus the card took goes back to where it was: the app's Close, on screen again.
    expect(layer.querySelector("button")).toHaveFocus();
  });

  it("rings again and again: it is never stopped and always comes back", async () => {
    await opener()(CHESS, null);
    const [layer] = layers();
    const frame = frameOf(layer);
    for (let ring = 0; ring < 5; ring++) {
      // A card of its own each time, as each ringing call is.
      const ringing = renderApp(ringingCard(), { container: callLayer.appendChild(document.createElement("div")) });
      expect(layer.hidden).toBe(true);
      expect(inert(screen.getByTestId("incoming-call"))).toBe(false);
      await act(async () => ringing.unmount());
      expect(layer.hidden).toBe(false);
    }
    expect(stops).toEqual([]);
    expect(layers()).toEqual([layer]);
    expect(frameOf(layer)).toBe(frame);
    expect(frame!.isConnected).toBe(true);
  });

  it("answered: hidden for the whole call, back as it was once the call ends", async () => {
    await opener()(CHESS, null);
    const [layer] = layers();
    const frame = frameOf(layer);
    // The ringing card gives way to the call's window in one commit, as `callState` goes from incoming to answering.
    const view = renderApp(ringingCard(), { container: callLayer });
    expect(layer.hidden).toBe(true);
    view.rerender(<CallWindow />);
    expect(screen.getByTestId("call-window")).toBeInTheDocument();
    expect(layer.hidden).toBe(true);
    expect(inert(screen.getByTestId("call-window"))).toBe(false);
    expect(stops).toEqual([]);

    await act(async () => view.unmount());
    expect(layer.hidden).toBe(false);
    expect(frameOf(layer)).toBe(frame);
    expect(frame!.isConnected).toBe(true);
    expect(stops).toEqual([]);
    expect(inert(shell)).toBe(true);
  });

  it("two open alone, one over the other: both hidden, both back, the lower one still inert under the top one", async () => {
    const open = opener();
    await open(CHESS, null);
    await open("pubkeyalpha/vault", null);
    const [lower, top] = layers();
    expect(inert(lower)).toBe(true);

    const ringing = renderApp(ringingCard(), { container: callLayer });
    expect(shown()).toEqual([]);
    expect(inert(screen.getByTestId("incoming-call"))).toBe(false);
    await act(async () => ringing.unmount());
    expect(shown()).toEqual([lower, top]);
    expect(inert(lower)).toBe(true);
    expect(inert(top)).toBe(false);
    expect(inert(shell)).toBe(true);
    expect(stops).toEqual([]);
  });

  it("one already stopped (its place says why) is hidden too, and back with its words", async () => {
    await opener()(CHESS, null);
    // Stopped on its own: the layer stays and says why until Close.
    lastStop("crashed");
    const [layer] = layers();
    expect(inert(callLayer)).toBe(true);
    const ringing = renderApp(ringingCard(), { container: callLayer });
    expect(layer.hidden).toBe(true);
    expect(inert(callLayer)).toBe(false);
    await act(async () => ringing.unmount());
    expect(layers()).toEqual([layer]);
    expect(layer.hidden).toBe(false);
    expect(screen.getByTestId("mini-app-stopped")).toBeInTheDocument();
    expect(inert(callLayer)).toBe(true);
  });

  it("stopped while hidden (the profile locks): it goes, and the shell stays live for the call", async () => {
    await opener()(CHESS, null);
    const ringing = renderApp(ringingCard(), { container: callLayer });
    const card = screen.getByTestId("incoming-call");
    stopRunningApps();
    expect(layers()).toEqual([]);
    expect(inert(shell)).toBe(false);
    expect(card).toHaveFocus();
    await act(async () => ringing.unmount());
    expect(layers()).toEqual([]);
    expect(inert(shell)).toBe(false);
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
