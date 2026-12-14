// covers: chat.paired.pairing-progress
import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import { ChatConnection } from "../../components/ChatConnection";
import { PairingScene } from "../../components/pairing/PairingScene";
import { usePairingProgress } from "../../hooks/usePairingProgress";
import type { PairingProgress } from "../../lib/pairingProgress";
import { linkView } from "../fakeEngine";
import { renderApp } from "../render";

// The sounds module plays through Web Audio, which happy-dom has not.
const { playSound, warmSound } = vi.hoisted(() => ({ playSound: vi.fn((_name: string) => () => {}), warmSound: vi.fn((_name: string) => {}) }));
vi.mock("../../lib/sounds", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/sounds")>()), playSound, warmSound }));

/** Chat.tsx's use of the scene and the connection icon, without the rest of the chat: the joiner's side. */
function Pairing() {
  const p = usePairingProgress("peer", { inviter: false, enabled: true });
  if (!p.show || !p.progress) return <p>the chat</p>;
  return <>
    <ChatConnection peerKey="peer" pairing={{ progress: p.progress }} scene={p.scene} />
    <PairingScene progress={p.progress} contact="Alice" retry={() => void p.retry()} retrying={p.retrying} retryError={p.retryError} />
  </>;
}

const published = { dataLink: "idle", peerOnline: false, status: "online", pairing: { status: "connecting" } } as Partial<LinkView>;
const report = (patch: Partial<PairingProgress>): Partial<LinkView> =>
  ({ ...published, pairingProgress: { role: "joiner", stage: "resolving", since: Date.now(), startedAt: Date.now(), attempt: 1, ...patch } } as Partial<LinkView>);
const failed = report({ stage: "failed", reason: "transport", retryable: true });
const REASON = "No direct link could be opened between your devices.";

function show(link: Partial<LinkView>, engine: ReturnType<typeof renderApp>["engine"]) {
  act(() => engine.update({ links: [linkView({ createdAt: Date.now(), ...link })] }));
}
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

/**
 * What a screen reader is handed: an alert or status that mounts with words, and every later change inside one (an
 * atomic alert is read again whole). Nothing else on the page is said by itself.
 */
function watchSaid() {
  const said: string[] = [];
  const observer = new MutationObserver((records) => {
    const seen = new Set<Element>();
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        // A region mounted with words (on its own or inside a part of the page that came with it) is said.
        const mounted = [...(node.matches("[role=alert], [role=status]") ? [node] : []), ...node.querySelectorAll("[role=alert], [role=status]")];
        for (const region of mounted) if (region.textContent?.trim()) seen.add(region);
      }
      const region = target?.closest("[role=alert], [role=status], [aria-live]");
      if (region && region.textContent?.trim()) seen.add(region);
    }
    for (const region of seen) said.push(`${region.getAttribute("role") ?? "live"}: ${region.textContent?.trim()}`);
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  return { said, stop: () => observer.disconnect() };
}

afterEach(() => { playSound.mockClear(); warmSound.mockClear(); });

describe("a link join that failed: the alert holds its words, Try again sits beside it", () => {
  it("the alert is the reason alone; Try again follows it, outside, in the same place on screen", async () => {
    const { engine } = renderApp(<Pairing />);
    const watch = watchSaid();
    show(failed, engine);
    await settle();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(REASON);
    expect(alert).not.toHaveTextContent("Try again");
    expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(alert.contains(retry)).toBe(false);
    // The failure's box holds both, the words first and the button after them, as before.
    const box = screen.getByTestId("pairing-failure");
    expect(box.contains(alert) && box.contains(retry)).toBe(true);
    expect(alert.compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(watch.said.filter(line => line.includes(REASON))).toEqual([`alert: ${REASON}`]);
    watch.stop();
  });

  it("Try again leaves the alert alone: Trying again… is said by a status, the focus stays on the button, and the failure is said once", async () => {
    const { engine, user } = renderApp(<Pairing />);
    const watch = watchSaid();
    show(failed, engine);
    await settle();
    const alert = screen.getByRole("alert");
    const changes: string[] = [];
    const inAlert = new MutationObserver(() => changes.push(alert.textContent ?? ""));
    inAlert.observe(alert, { subtree: true, childList: true, characterData: true, attributes: true });
    let finish!: () => void;
    engine.on("connect", () => new Promise<void>((resolve) => { finish = resolve; }));
    const retry = screen.getByTestId("pairing-retry");
    act(() => retry.focus());
    await user.keyboard("{Enter}");
    await settle();

    expect(changes).toEqual([]);
    const status = screen.getByTestId("pairing-retry-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("Trying again…");
    expect(alert.contains(status)).toBe(false);
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveFocus();

    // The call ends and the stage is still failed: the button comes back, nothing is said again.
    await act(async () => { finish(); });
    await settle();
    expect(changes).toEqual([]);
    expect(status.textContent).toBe("");
    expect(retry).toHaveTextContent("Try again");
    expect(retry).toHaveFocus();
    expect(watch.said.filter(line => line.includes(REASON))).toEqual([`alert: ${REASON}`]);
    expect(watch.said.filter(line => line.includes("Trying again…"))).toEqual(["status: Trying again…"]);
    inAlert.disconnect();
    watch.stop();
  });

  it("a refused retry is its own alert, said once per refusal; the failure's alert is not read again", async () => {
    const { engine, user } = renderApp(<Pairing />);
    engine.on("connect", () => { throw new Error("Relay refused"); });
    show(failed, engine);
    await settle();
    const alert = screen.getByRole("alert");
    const changes: string[] = [];
    const inAlert = new MutationObserver(() => changes.push(alert.textContent ?? ""));
    inAlert.observe(alert, { subtree: true, childList: true, characterData: true, attributes: true });
    const watch = watchSaid();
    const retry = screen.getByTestId("pairing-retry");
    await user.click(retry);
    await settle();
    expect(await screen.findByText("Relay refused")).toHaveAttribute("role", "alert");
    expect(alert).not.toHaveTextContent("Relay refused");
    await user.click(retry);
    await settle();
    expect(screen.getByText("Relay refused")).toHaveAttribute("role", "alert");
    expect(changes).toEqual([]);
    expect(watch.said.filter(line => line.includes(REASON))).toEqual([]);
    expect(watch.said.filter(line => line.startsWith("alert:"))).toEqual(["alert: Relay refused", "alert: Relay refused"]);
    expect(retry).toHaveFocus();
    inAlert.disconnect();
    watch.stop();
  });

  it("a failure Try again cannot fix keeps asking for a new invite inside its alert, with no button and no status", () => {
    const { engine } = renderApp(<Pairing />);
    show(report({ stage: "failed", reason: "expired" as PairingProgress["reason"], retryable: false }), engine);
    expect(screen.getByRole("alert")).toHaveTextContent("Ask your contact for a new invite.");
    expect(screen.queryByTestId("pairing-retry")).toBeNull();
    expect(screen.queryByTestId("pairing-retry-status")).toBeNull();
  });
});
