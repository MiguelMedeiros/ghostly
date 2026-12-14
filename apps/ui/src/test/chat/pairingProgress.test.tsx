import { act, screen, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INVITE_TAKEN } from "@ghostly/core";
import type { LinkView } from "@ghostly/browser/shared/types";
import { engine } from "@ghostly/browser/platform/engine";
import { ChatConnection } from "../../components/ChatConnection";
import { PairingScene } from "../../components/pairing/PairingScene";
import { CELEBRATE_MS, usePairingProgress } from "../../hooks/usePairingProgress";
import { contactStatus } from "../../lib/contactStatus";
import { deriveStage, failureReason, formatElapsed, type PairingProgress } from "../../lib/pairingProgress";
import type { PeerLinkState } from "../../lib/platform";
import { loadSettings, saveSettings } from "../../lib/settings";
import { MOTION_REST_MS } from "../../lib/windowAway";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// The sounds module plays through Web Audio, which happy-dom has not: the test hears what is asked of it.
const { playSound, warmSound } = vi.hoisted(() => ({ playSound: vi.fn((_name: string) => () => {}), warmSound: vi.fn((_name: string) => {}) }));
vi.mock("../../lib/sounds", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/sounds")>()), playSound, warmSound }));

// covers: chat.paired.pairing-progress, chat.one-chat, app.attention.sounds

type Pairing = NonNullable<LinkView["pairing"]>;
const pairing = (patch: Partial<Pairing>) => patch as Pairing;

/** Chat.tsx's use of the scene and the connection icon, without the rest of the chat. */
function Pairing({ inviter = true, createdAt, muted, onShow }: { inviter?: boolean; createdAt?: number; muted?: boolean; onShow?(): void }) {
  const p = usePairingProgress("peer", { inviter, enabled: true, createdAt, muted });
  if (!p.show || !p.progress) return <p>the chat</p>;
  return <>
    <ChatConnection peerKey="peer" pairing={p.progress.stage === "live" ? undefined : { progress: p.progress, onShow: p.scene ? onShow : undefined }} scene={p.scene} />
    <PairingScene progress={p.progress} contact="Alice" retry={() => void p.retry()} retrying={p.retrying} retryError={p.retryError} />
  </>;
}

// A link in each state the engine shows before the contract field lands, from a fresh invite to live. `unstarted`: the
// engine has the chat but has not started its link yet (it is still being saved), so nothing is published.
const unstarted = { dataLink: "idle", peerOnline: false, status: "offline" } as Partial<LinkView>;
const fresh ={ dataLink: "idle", peerOnline: false, status: "connecting", pairing: pairing({ status: "connecting" }) } as Partial<LinkView>;
const published = { ...fresh, status: "online" } as Partial<LinkView>;
const knocked = { ...published, peerOnline: true } as Partial<LinkView>;
const signaling = { ...knocked, dataLink: "answering" } as Partial<LinkView>;
const connecting = { ...knocked, dataLink: "connecting", pairing: pairing({ status: "negotiating", peerKey: "p" }) } as Partial<LinkView>;
const live = { ...knocked, dataLink: "open", pairing: pairing({ status: "ready", transport: "webrtc/1", peerKey: "p" }), peerParticipationKey: "p" } as Partial<LinkView>;

function show(link: Partial<LinkView>, engine: ReturnType<typeof renderApp>["engine"]) {
  act(() => engine.update({ links: [linkView({ createdAt: Date.now(), ...link })] }));
}
const label = () => screen.getByTestId("pairing-stage-label").textContent;
const currentStep = () => screen.getByTestId("pairing-steps").querySelector("[aria-current=step]")?.getAttribute("data-step");
const scene = () => screen.queryByTestId("pairing-scene");

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); playSound.mockClear(); warmSound.mockClear(); });

describe("the stage, read off today's link fields", () => {
  it.each<[string, Partial<LinkView> | undefined, "inviter" | "joiner", string]>([
    ["no link yet, inviter", undefined, "inviter", "publishing"],
    ["no link yet, joiner", undefined, "joiner", "resolving"],
    ["link not started yet, inviter", unstarted, "inviter", "publishing"],
    ["link not started yet, joiner", unstarted, "joiner", "resolving"],
    ["first poll pending, inviter", fresh, "inviter", "publishing"],
    ["published, nobody yet", published, "inviter", "waiting"],
    ["the contact's packet seen by the inviter", knocked, "inviter", "answering"],
    ["looking up the invite", published, "joiner", "resolving"],
    ["the inviter's packet seen by the joiner", knocked, "joiner", "knocking"],
    ["signals being exchanged", signaling, "joiner", "answering"],
    ["the channel opening", connecting, "inviter", "connecting"],
    ["ready and open", live, "joiner", "live"],
  ])("%s", (_, link, role, stage) => {
    expect(deriveStage(link && linkView(link), role, true).stage).toBe(stage);
  });

  it("fails with a reason: offline, a pairing error, a key that changed", () => {
    expect(deriveStage(linkView(live), "joiner", false)).toMatchObject({ stage: "failed", reason: "offline", retryable: false });
    expect(deriveStage(linkView({ ...knocked, pairing: pairing({ status: "error", error: "ICE failed" }) }), "joiner", true))
      .toMatchObject({ stage: "failed", reason: "transport", retryable: true, detail: "ICE failed" });
    expect(deriveStage(linkView({ ...knocked, pairing: pairing({ status: "confirm", keyMismatch: true }) }), "joiner", true))
      .toMatchObject({ stage: "failed", reason: "key-mismatch", retryable: false });
    // Discovery errors are slow stages, not failures: the engine retries discovery by itself.
    expect(deriveStage(linkView({ ...published, discoveryError: "Could not publish discovery: relay down" }), "inviter", true))
      .toMatchObject({ stage: "publishing", detail: "Could not publish discovery: relay down" });
    expect(deriveStage(linkView({ ...published, discoveryError: "Could not read discovery: timeout" }), "joiner", true))
      .toMatchObject({ stage: "resolving", detail: "Could not read discovery: timeout" });
  });

  it("names reasons it knows, in either spelling, and the rest as unknown; times as m:ss", () => {
    expect(failureReason("key-mismatch")).toBe("keyMismatch");
    expect(failureReason("timeout")).toBe("timeout");
    expect(failureReason("gremlins")).toBe("unknown");
    expect(failureReason(undefined)).toBe("unknown");
    expect([0, 9_400, 75_000, 3_725_000].map(formatElapsed)).toEqual(["0:00", "0:09", "1:15", "1:02:05"]);
  });
});

describe("the inviter's scene", () => {
  it("walks from publishing to live, then leaves the chat to itself", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { engine } = renderApp(<Pairing inviter />);
    const seen: [string | null, string | null | undefined, string | undefined][] = [];
    for (const link of [unstarted, fresh, published, knocked, connecting, live]) {
      show(link, engine);
      seen.push([label(), currentStep(), scene()!.dataset.stage]);
    }
    expect(seen).toEqual([
      ["Putting your invite on the network…", "publishing", "publishing"],
      ["Putting your invite on the network…", "publishing", "publishing"],
      ["Waiting for your contact to open the invite", "waiting", "waiting"],
      ["Your contact knocked. Answering…", "answering", "answering"],
      ["Opening a direct, encrypted link…", "connecting", "connecting"],
      ["Connected", undefined, "live"],
    ]);
    expect(screen.getByText("You can chat now. Say hello!")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(CELEBRATE_MS - 300));
    expect(scene()).toHaveAttribute("data-leaving");
    act(() => vi.advanceTimersByTime(400));
    expect(scene()).toBeNull();
    expect(screen.getByText("the chat")).toBeInTheDocument();
  });

  it("says each step aloud once: the header's label stays quiet while the scene speaks, and the scene has no hidden copy", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { engine } = renderApp(<Pairing inviter />);
    // What a screen reader is told: every polite live region's words.
    const spoken = () => [...document.querySelectorAll("[aria-live=polite]")].map(region => region.textContent).filter(Boolean);
    const heard: (string | null)[][] = [];
    for (const link of [published, knocked, connecting, live]) {
      show(link, engine);
      heard.push(spoken());
      // Read through, the stage is one line, not the line and a hidden copy of it.
      expect(within(scene()!).getAllByText(label()!)).toHaveLength(1);
    }
    expect(heard).toEqual([
      ["Waiting for your contact to open the invite"],
      ["Your contact knocked. Answering…"],
      ["Opening a direct, encrypted link…"],
      ["Connected"],
    ]);
  });

  it("the header's label is muted, not emptied, while the scene is on: the scene going says nothing new; a connection issue is still said", () => {
    const { engine, rerender } = renderApp(<ChatConnection peerKey="peer" scene />);
    const region = () => document.querySelector(".sr-only[aria-live]")!;
    show(live, engine);
    expect(region()).toHaveAttribute("aria-live", "off");
    expect(region()).toHaveTextContent("Connected · WebRTC");
    rerender(<ChatConnection peerKey="peer" />);
    expect(region()).toHaveAttribute("aria-live", "polite");
    expect(region()).toHaveTextContent("Connected · WebRTC");
    rerender(<ChatConnection peerKey="peer" scene />);
    show({ ...live, pairing: pairing({ status: "error", error: "ICE failed" }) }, engine);
    expect(region()).toHaveAttribute("aria-live", "polite");
    expect(region()).toHaveTextContent("Connection issue");
  });

  it("stays the inviter once the invite code is forgotten", () => {
    const { engine, rerender } = renderApp(<Pairing inviter />);
    show(knocked, engine);
    rerender(<Pairing inviter={false} />);
    expect(label()).toBe("Your contact knocked. Answering…");
    expect([...screen.getByTestId("pairing-steps").querySelectorAll("li")].map(li => li.dataset.step))
      .toEqual(["publishing", "waiting", "answering", "connecting", "live"]);
  });

  it("runs the contact's name in its own direction, so in Arabic a Latin name is cut at its end, not its start", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(published, engine);
    const name = scene()!.querySelector(".ps-contact")!;
    expect(name.textContent).toBe("Alice");
    expect(name.getAttribute("dir")).toBe("auto");
  });

  it("says in words when the invite has waited long, and how long", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show({ ...published, createdAt: Date.now() - 125_000 }, engine);
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent(/^2:0\d$/);
    expect(screen.getByTestId("pairing-slow")).toHaveTextContent("Your contact has not opened the invite yet");
    expect(screen.getByTestId("pairing-announcement")).toHaveTextContent("Your contact has not opened the invite yet");
  });

  it("an invite the relays refuse is a slow publish with the relay's error behind an ⓘ, not a failure", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    show({ ...published, createdAt: Date.now() - 9_000, discoveryError: "Could not publish discovery: 429" }, engine);
    expect(label()).toBe("Putting your invite on the network…");
    expect(screen.getByTestId("pairing-slow")).toHaveTextContent("Still publishing your invite.");
    // The relay's English is no line of the scene: it is behind the ⓘ, as every error's detail is.
    expect(within(scene()!).queryByText(/Could not publish discovery/)).toBeNull();
    await user.click(screen.getByTestId("pairing-detail-info"));
    expect(screen.getByTestId("pairing-detail")).toHaveTextContent("Could not publish discovery: 429");
    // The scene has no failure; the connection icon's panel says the relay's error, as it always did.
    expect(within(scene()!).queryByRole("alert")).toBeNull();
  });

  it("is not a slow wait a few seconds in", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(published, engine);
    expect(screen.queryByTestId("pairing-slow")).toBeNull();
  });
});

describe("the joiner's scene", () => {
  it("walks from the lookup to live, the mirror story", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    const seen: (string | null)[] = [];
    for (const link of [published, knocked, signaling, connecting, live]) { show(link, engine); seen.push(label()); }
    expect(seen).toEqual([
      "Looking up the invite on the network…",
      "Knocking on your contact's door…",
      "Your contact is answering…",
      "Opening a direct, encrypted link…",
      "Connected",
    ]);
  });

  it("shows the steps done, the current one marked, the names under the ghosts", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    show(signaling, engine);
    const steps = [...screen.getByTestId("pairing-steps").querySelectorAll("li")].map(li => [li.dataset.step, li.dataset.state]);
    expect(steps).toEqual([["resolving", "done"], ["knocking", "done"], ["answering", "current"], ["connecting", "todo"], ["live", "todo"]]);
    expect(within(scene()!).getByText("You")).toBeInTheDocument();
    expect(within(scene()!).getByText("Alice")).toBeInTheDocument();
  });

  it("says it is still looking once the lookup takes long", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    show({ ...published, createdAt: Date.now() - 15_000 }, engine);
    expect(screen.getByTestId("pairing-slow")).toHaveTextContent("Still looking for your contact on the network…");
  });
});

describe("one sequence that only moves forward", () => {
  const report = (patch: Partial<PairingProgress>): Partial<LinkView> =>
    ({ ...published, pairingProgress: { role: "inviter", stage: "waiting", since: Date.now(), startedAt: Date.now(), attempt: 1, ...patch } } as Partial<LinkView>);
  const step = () => scene()?.dataset.step;
  const icon = () => screen.getByTestId("connection-options");

  it("is the same scene from the first stage to the connected moment: it never leaves and comes back as it goes live", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(published, engine);
    const first = scene();
    const removed: Node[] = [];
    const watch = new MutationObserver(records => { for (const r of records) removed.push(...r.removedNodes); });
    watch.observe(document.body, { childList: true, subtree: true });
    for (const link of [knocked, connecting, live]) show(link, engine);
    watch.disconnect();
    expect(scene()).toHaveAttribute("data-stage", "live");
    expect(scene()).toBe(first);
    expect(removed.some(node => node === first || (node instanceof Element && node.querySelector("[data-testid=pairing-scene]")))).toBe(false);
    expect(screen.queryByText("the chat")).toBeNull();
  });

  it("an inviter that knocks itself is at its handshake step, never at no step", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(report({ stage: "waiting" }), engine);
    expect(step()).toBe("1");
    show(report({ stage: "waiting", peerSeen: true }), engine);
    expect(currentStep()).toBe("answering");
    show(report({ stage: "knocking", peerSeen: true }), engine);
    expect(label()).toBe("Knocking on your contact's door…");
    expect(currentStep()).toBe("answering");
    expect(icon()).toHaveAttribute("data-pairing", "knocking");
  });

  it("an attempt that fails takes the engine back between attempts, not the steps", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(report({ stage: "connecting", peerSeen: true }), engine);
    expect(step()).toBe("3");
    show(report({ stage: "waiting", peerSeen: true, attempt: 2, detail: "No connection came up; trying again." }), engine);
    expect(step()).toBe("3");
    expect(currentStep()).toBe("connecting");
    expect(label()).toBe("Opening a direct, encrypted link…");
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent("attempt 2");
  });

  it("keeps one clock for the whole pairing: a new stage does not start it over", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const start = Date.now();
    const { engine } = renderApp(<Pairing inviter={false} />);
    show(report({ role: "joiner", stage: "resolving", startedAt: start, since: start }), engine);
    act(() => vi.advanceTimersByTime(14_000));
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent("0:14");
    show(report({ role: "joiner", stage: "knocking", startedAt: start, since: Date.now() }), engine);
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent("0:14");
    act(() => vi.advanceTimersByTime(2_000));
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent("0:16");
  });

  it("the icon tells the scene's pairing, even while texts already go over the DHT", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    show({ ...report({ role: "joiner", stage: "knocking", peerSeen: true }), peerOnline: true, textDelivery: "dht" }, engine);
    expect(scene()).toHaveAttribute("data-stage", "knocking");
    expect(icon()).toHaveAttribute("data-pairing", "knocking");
    expect(icon()).toHaveAttribute("data-state", "waiting");
    expect(icon()).toHaveAccessibleName("Connection options: Pairing · Knocking on your contact's door…");
  });
});

describe("which chats get the scene", () => {
  // An existing chat opens with its link already in the engine's state.
  const opened = (link: Partial<LinkView>, inviter: boolean) => {
    fakeEngine.update({ links: [linkView({ createdAt: Date.now() - 86_400_000, ...link })] });
    return renderApp(<Pairing inviter={inviter} />);
  };

  it("not one already paired: its reconnects belong to the header's connection control", () => {
    const { engine } = opened({ ...connecting, peerParticipationKey: "p" }, false);
    expect(scene()).toBeNull();
    show({ ...fresh, peerParticipationKey: "p" }, engine);
    expect(scene()).toBeNull();
  });

  it("not one that is live when opened", () => {
    opened({ ...live, peerParticipationKey: undefined }, true);
    expect(scene()).toBeNull();
  });

  it("a chat just joined, before its link is there", () => {
    renderApp(<Pairing inviter={false} createdAt={Date.now()} />);
    expect(label()).toBe("Looking up the invite on the network…");
  });

  it("a chat just joined keeps its scene when the link arrives already pinned by a fast handshake", () => {
    const { engine } = renderApp(<Pairing inviter={false} createdAt={Date.now()} />);
    show({ ...connecting, peerParticipationKey: "p" }, engine);
    expect(label()).toBe("Opening a direct, encrypted link…");
    show(live, engine);
    expect(label()).toBe("Connected");
  });

  it("not a chat made before this page loaded, whose link the engine has not brought back yet (a reload): it waits for its link", () => {
    const { engine } = renderApp(<Pairing inviter={false} createdAt={performance.timeOrigin - 20_000} />);
    expect(scene()).toBeNull();
    show({ ...published, peerParticipationKey: "p" }, engine);
    expect(scene()).toBeNull();
    show(live, engine);
    expect(scene()).toBeNull();
  });

  it("not an old chat whose link is missing", () => {
    renderApp(<Pairing inviter={false} createdAt={Date.now() - 2 * 3600_000} />);
    expect(scene()).toBeNull();
  });
});

describe("the engine's own report (the pairing-progress contract)", () => {
  const report = (patch: Partial<PairingProgress>): Partial<LinkView> =>
    ({ ...published, pairingProgress: { role: "joiner", stage: "knocking", since: Date.now(), startedAt: Date.now(), attempt: 1, ...patch } } as Partial<LinkView>);

  it("wins over what the link's fields suggest, with its times and attempt", () => {
    const { engine } = renderApp(<Pairing inviter />);
    // The clock is the pairing's (from `startedAt`); the stage's own time (`since`) only says when it is slow.
    show(report({ since: Date.now() - 20_000, startedAt: Date.now() - 65_000, attempt: 2 }), engine);
    expect(label()).toBe("Knocking on your contact's door…");
    expect(screen.getByTestId("pairing-elapsed")).toHaveTextContent("1:05 · attempt 2");
    expect(screen.getByTestId("pairing-slow")).toHaveTextContent("Your contact's app has not answered yet");
  });

  it("a retryable failure: its reason in words, the detail behind an ⓘ, and Retry that asks the engine to connect", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    engine.on("connect", () => undefined);
    show(report({ stage: "failed", reason: "timeout", retryable: true, detail: "no answer after 30 s" }), engine);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Your contact's app did not answer in time.");
    expect(alert).not.toHaveTextContent("no answer after 30 s");
    await user.click(within(alert).getByTestId("pairing-detail-info"));
    expect(within(alert).getByTestId("pairing-detail")).toHaveTextContent("no answer after 30 s");
    expect(screen.getByTestId("connection-options")).toHaveAccessibleName("Connection options: Pairing · Could not connect");
    expect(screen.getByTestId("connection-options")).toHaveAttribute("data-state", "failure");
    expect(screen.getByTestId("connection-tooltip")).toHaveTextContent("Your contact's app did not answer in time.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(engine.callsTo("connect")).toEqual([{ linkId: "link-1" }]);
  });

  it("a failed retry says why", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    engine.on("connect", () => { throw new Error("Relay refused"); });
    show(report({ stage: "failed", reason: "transport", retryable: true }), engine);
    await user.click(screen.getByTestId("pairing-retry"));
    expect(await screen.findByText("Relay refused")).toBeInTheDocument();
  });

  it("Try again pressed from the keyboard keeps the focus while it runs and after a refusal; a second press is ignored", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    let refuse!: (error: Error) => void;
    engine.on("connect", () => new Promise((_, reject) => { refuse = reject; }));
    show(report({ stage: "failed", reason: "transport", retryable: true }), engine);
    const button = screen.getByTestId("pairing-retry");
    act(() => button.focus());
    await user.keyboard("{Enter}");
    // `aria-disabled`, not `disabled`: a disabled button drops the focus to the page in a real browser.
    expect(button).toHaveTextContent("Trying again…");
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("connect")).toHaveLength(1);
    await act(async () => refuse(new Error("Relay refused")));
    expect(await screen.findByText("Relay refused")).toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("Try again that moves the stage on takes the focus to the stage's words, not the page", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    engine.on("connect", () => undefined);
    show(report({ stage: "failed", reason: "transport", retryable: true }), engine);
    act(() => screen.getByTestId("pairing-retry").focus());
    await user.keyboard("{Enter}");
    show(report({ stage: "knocking", attempt: 2 }), engine);
    expect(screen.queryByTestId("pairing-failure")).toBeNull();
    expect(screen.getByTestId("pairing-stage-label")).toHaveFocus();
  });

  it("a failure that goes by itself leaves the focus where it is", () => {
    const { engine } = renderApp(<><input data-testid="elsewhere" /><Pairing inviter /></>);
    show(report({ stage: "failed", reason: "transport", retryable: true }), engine);
    act(() => screen.getByTestId("elsewhere").focus());
    show(report({ stage: "knocking", attempt: 2 }), engine);
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("a failure retrying cannot fix: no Retry, ask for a new invite", () => {
    const { engine } = renderApp(<Pairing inviter />);
    show(report({ stage: "failed", reason: "expired" as PairingProgress["reason"], retryable: false }), engine);
    expect(screen.getByRole("alert")).toHaveTextContent("This invite has expired.");
    expect(screen.getByRole("alert")).toHaveTextContent("Ask your contact for a new invite.");
    expect(screen.queryByTestId("pairing-retry")).toBeNull();
  });

  it("offline: says so, with neither Retry nor a new invite to ask for", () => {
    const { engine } = renderApp(<Pairing inviter />);
    act(() => engine.update({ settings: { online: false } }));
    show(published, engine);
    expect(screen.getByRole("alert")).toHaveTextContent("You are offline. Pairing goes on once you are back online.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("new invite");
    expect(screen.queryByTestId("pairing-retry")).toBeNull();
  });

  it("an unknown reason reads as something went wrong, with the engine's detail behind an ⓘ", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    show(report({ stage: "failed", reason: "gremlins" as PairingProgress["reason"], retryable: true, detail: "E_GREMLIN" }), engine);
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong while connecting.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("E_GREMLIN");
    await user.click(screen.getByTestId("pairing-detail-info"));
    expect(screen.getByTestId("pairing-detail")).toHaveTextContent("E_GREMLIN");
  });

  it("an invite someone else took is said once, in the app's language: not again in the engine's English", async () => {
    const { engine, user } = renderApp(<Pairing inviter={false} />, { language: "pt" });
    show(report({ stage: "failed", reason: "taken", retryable: false, detail: INVITE_TAKEN }), engine);
    const alert = within(scene()!).getByRole("alert");
    expect(alert).toHaveTextContent("Outra pessoa entrou com este convite antes.");
    expect(alert).not.toHaveTextContent("Someone else joined");
    expect(within(alert).queryByTestId("pairing-detail-info")).toBeNull();
    await user.click(screen.getByTestId("connection-options"));
    await user.click(screen.getByTestId("connection-details-summary"));
    expect(screen.getByTestId("connection-pairing-details")).not.toHaveTextContent("Someone else joined");
  });

  it("an invite someone else took asks for a new one once: its own words already say it", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    show(report({ stage: "failed", reason: "taken", retryable: false }), engine);
    const alert = within(scene()!).getByRole("alert");
    expect(alert).toHaveTextContent("Someone else joined with this invite first. Ask your contact for a new one.");
    expect(alert).not.toHaveTextContent("Ask your contact for a new invite.");
    expect(screen.queryByTestId("pairing-retry")).toBeNull();
  });

  it("a slow stage's dial error is behind an ⓘ, not a line in English", async () => {
    const { engine, user } = renderApp(<Pairing inviter={false} />, { language: "pt" });
    show(report({ stage: "knocking", since: Date.now() - 60_000, detail: "Timed out connecting to the peer" }), engine);
    expect(screen.getByTestId("pairing-slow")).toBeInTheDocument();
    expect(scene()).not.toHaveTextContent("Timed out connecting");
    await user.click(screen.getByTestId("pairing-detail-info"));
    expect(screen.getByTestId("pairing-detail")).toHaveTextContent("Timed out connecting to the peer");
    // The connection panel's Details: the same, behind its own ⓘ.
    await user.click(screen.getByTestId("connection-options"));
    await user.click(screen.getByTestId("connection-details-summary"));
    const details = screen.getByTestId("connection-pairing-details");
    expect(details).not.toHaveTextContent("Timed out connecting");
    await user.click(within(details).getByTestId("connection-pairing-detail-info"));
    expect(within(details).getByTestId("connection-pairing-detail")).toHaveTextContent("Timed out connecting to the peer");
  });
});

describe("the connection icon while pairing (the header's only connection element)", () => {
  const icon = () => screen.getByTestId("connection-options");

  it("is the scene in small, names the stage, and its tooltip the sentence and the time", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    show({ ...knocked, createdAt: Date.now() - 3_000 }, engine);
    expect(icon()).toHaveAccessibleName("Connection options: Pairing · Knocking on your contact's door…");
    expect(icon()).toHaveAttribute("data-pairing", "knocking");
    expect(icon()).toHaveAttribute("data-busy", "true");
    expect(within(icon()).getByTestId("pairing-glyph")).toHaveAttribute("data-stage", "knocking");
    expect(within(icon()).queryByTestId("connection-dot")).toBeNull();
    expect(screen.getByTestId("connection-tooltip")).toHaveTextContent(/^Pairing · Knocking on your contact's door… · 0:0\d$/);
  });

  it("the panel's state line says the stage, the step and the time; Details list the steps", async () => {
    const { engine, user } = renderApp(<Pairing inviter />);
    show({ ...published, createdAt: Date.now() - 5_000 }, engine);
    await user.click(icon());
    expect(screen.getByTestId("connection-state")).toHaveTextContent(/^Pairing · Waiting for your contact to open the invite · 0:0\d$/);
    expect(screen.getByTestId("connection-pairing-step")).toHaveTextContent("Step 2 of 5");
    const details = screen.getByTestId("connection-pairing-details");
    expect(within(details).getByRole("list", { name: "Pairing steps" }).querySelector("[aria-current=step]")).toHaveAttribute("data-step", "waiting");
  });

  it("Show pairing progress brings the scene into view and closes the panel", async () => {
    const onShow = vi.fn();
    const { engine, user } = renderApp(<Pairing inviter onShow={onShow} />);
    show(published, engine);
    await user.click(icon());
    await user.click(screen.getByTestId("connection-show-pairing"));
    expect(onShow).toHaveBeenCalledOnce();
    expect(screen.getByTestId("connection-menu")).not.toHaveAttribute("open");
  });

  // It kept the desktop's 36 px on a phone, under the transport rows' 44: in px, as phoneTargetsPx wants (#8056).
  it("Show pairing progress is a 44 px target on a phone", async () => {
    const { engine, user } = renderApp(<Pairing inviter onShow={() => {}} />);
    show(published, engine);
    await user.click(icon());
    expect(screen.getByTestId("connection-show-pairing")).toHaveClass("touch:min-h-[44px]");
  });

  it("goes back to the plain icon once live", () => {
    const { engine } = renderApp(<Pairing inviter />);
    for (const link of [published, knocked, connecting, live]) show(link, engine);
    expect(icon()).toHaveAccessibleName("Connection options: Connected · WebRTC");
    expect(icon()).not.toHaveAttribute("data-pairing");
    expect(within(icon()).queryByTestId("pairing-glyph")).toBeNull();
  });
});

describe("texts on the DHT while the scene still pairs (an app with no WebRTC, before a native transport is up)", () => {
  /** Chat.tsx's header: the pairing while it is on, and the delivery state (`contactStatus`) as `data-status`. */
  function Header() {
    const p = usePairingProgress("peer", { inviter: false, enabled: true, createdAt: Date.now() });
    const link = useSyncExternalStore(listener => engine.subscribe(listener), () => engine.state)?.links[0];
    return <ChatConnection peerKey="peer" status={contactStatus(link as unknown as PeerLinkState, true, "online")}
      pairing={p.show && p.progress && p.progress.stage !== "live" ? { progress: p.progress } : undefined} />;
  }

  // e2e/desktop/native-upgrade.spec.ts reads this to know the joiner was on the DHT before it went live natively.
  it("the label tells the pairing, as the scene does; data-status says the texts go over the DHT", () => {
    const app = renderApp(<Header />);
    show({ ...published, textDelivery: "dht" }, app.engine);
    const icon = screen.getByTestId("connection-options");
    expect(icon).toHaveAttribute("data-pairing", "resolving");
    expect(icon).toHaveAccessibleName("Connection options: Pairing · Looking up the invite on the network…");
    expect(icon).toHaveAttribute("data-status", "On DHT · retrying live");
  });
});

describe("a pairing that ends on the DHT (WISP 400)", () => {
  /** Chat.tsx's split: the pairing in the connection icon while `show`, the scene only while `scene`. */
  function Chat({ createdAt = Date.now() }: { createdAt?: number }) {
    const p = usePairingProgress("peer", { inviter: false, enabled: true, createdAt });
    return <>
      <ChatConnection peerKey="peer" pairing={p.show && p.progress ? { progress: p.progress } : undefined} />
      {p.scene && p.progress ? <PairingScene progress={p.progress} contact="Alice" retry={() => {}} retrying={false} retryError="" /> : <p>the chat</p>}
    </>;
  }
  const onDht = (reason: string) => ({ ...published, pairingProgress: { role: "joiner", stage: "on-dht", reason, retryable: reason !== "chosen", since: Date.now(), startedAt: Date.now(), attempt: 2 } } as Partial<LinkView>);

  it("is no failure: the chat takes over, and the header says it is on the DHT while live is retried", () => {
    const { engine } = renderApp(<Chat />);
    show(onDht("transport"), engine);
    expect(scene()).toBeNull();
    expect(screen.getByText("the chat")).toBeInTheDocument();
    const icon = screen.getByTestId("connection-options");
    expect(icon).toHaveAttribute("data-pairing", "on-dht");
    expect(icon).toHaveAttribute("data-state", "dht");
    expect(icon).toHaveAccessibleName("Connection options: On DHT · retrying live");
    expect(within(icon).getByTestId("connection-dot")).toHaveClass("motion-safe:animate-pulse");
    expect(screen.getByTestId("connection-tooltip")).toHaveTextContent("No live link came up yet. It is retried in the background.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says why: no common transport, DHT only chosen, or still trying", () => {
    const { engine } = renderApp(<Chat />);
    for (const [reason, words] of [["no-common-transport", "share no live transport"], ["chosen", "DHT only was chosen"], ["waiting", "being tried in the background"]]) {
      show(onDht(reason), engine);
      expect(screen.getByTestId("connection-tooltip")).toHaveTextContent(words);
    }
  });

  const taken = { role: "joiner", stage: "failed", reason: "taken", retryable: false, detail: INVITE_TAKEN, since: Date.now(), startedAt: Date.now(), attempt: 1 } as PairingProgress;

  it("an invite someone else used first, learnt once the chat was on the DHT: the scene comes back to say so", () => {
    const { engine } = renderApp(<Chat />);
    show({ ...onDht("waiting"), peerParticipationKey: "p", textDelivery: "dht" }, engine);
    expect(scene()).toBeNull();
    show({ ...published, peerParticipationKey: "p", textDelivery: "dht", pairingProgress: taken }, engine);
    expect(within(scene()!).getByRole("alert")).toHaveTextContent("Someone else joined with this invite first.");
    expect(screen.getByTestId("connection-options")).not.toHaveAccessibleName("Connection options: On DHT · retrying live");
  });

  it("after a restart, a chat that pinned its inviter before it learnt the invite was taken still says so", () => {
    const createdAt = Date.now() - 60_000;
    const restarted = { ...published, createdAt, peerParticipationKey: "p", textDelivery: "dht", pairingProgress: { ...taken, startedAt: createdAt } } as Partial<LinkView>;
    fakeEngine.update({ links: [linkView(restarted)] });
    const { engine } = renderApp(<Chat createdAt={createdAt} />);
    act(() => engine.update({ links: [linkView(restarted)] }));
    expect(within(scene()!).getByRole("alert")).toHaveTextContent("Someone else joined with this invite first.");
    expect(screen.queryByText("the chat")).toBeNull();
  });

  it("after a restart, the chat's link reaching the page before its pairing says the invite was taken: the scene still comes", () => {
    const createdAt = Date.now() - 60_000;
    const stored = { ...unstarted, createdAt, peerParticipationKey: "p", textDelivery: "dht" } as Partial<LinkView>;
    fakeEngine.update({ links: [linkView(stored)] });
    const { engine } = renderApp(<Chat createdAt={createdAt} />);
    act(() => engine.update({ links: [linkView(stored)] }));
    expect(scene()).toBeNull();
    act(() => engine.update({ links: [linkView({ ...stored, ...published, pairingProgress: { ...taken, startedAt: createdAt } })] }));
    expect(within(scene()!).getByRole("alert")).toHaveTextContent("Someone else joined with this invite first.");
    expect(screen.queryByText("the chat")).toBeNull();
  });
});

describe("the connected sound", () => {
  const sounds = () => playSound.mock.calls.map(([name]) => name);
  const walk = (engine: ReturnType<typeof renderApp>["engine"]) => { for (const link of [fresh, published, knocked, connecting]) show(link, engine); };

  it("plays once, in the same change that starts the connected moment, and never during the waiting stages", () => {
    const { engine } = renderApp(<Pairing inviter />);
    walk(engine);
    expect(sounds()).toEqual([]);
    show(live, engine);
    expect(scene()).toHaveAttribute("data-stage", "live");
    expect(sounds()).toEqual(["connected"]);
  });

  // Fetched and decoded the first time it played, the sound came 20 to 40 ms after the scene went live, and over 100 ms
  // on a loaded machine: its file is fetched while the scene waits, so it starts with the moment.
  it("is fetched ahead while the scene waits, not for a contact already paired, nor with sounds off or muted", () => {
    const warmed = () => warmSound.mock.calls.map(([name]) => name);
    const waiting = renderApp(<Pairing inviter />);
    show(published, waiting.engine);
    expect(sounds()).toEqual([]);
    expect(new Set(warmed())).toEqual(new Set(["connected"]));
    waiting.unmount();
    warmSound.mockClear();
    fakeEngine.reset();
    fakeEngine.update({ links: [linkView({ createdAt: Date.now() - 86_400_000, ...connecting, peerParticipationKey: "p" })] });
    const paired = renderApp(<Pairing inviter={false} />);
    show({ ...fresh, peerParticipationKey: "p" }, paired.engine);
    paired.unmount();
    fakeEngine.reset();
    const muted = renderApp(<Pairing inviter muted />);
    show(published, muted.engine);
    muted.unmount();
    fakeEngine.reset();
    saveSettings({ ...loadSettings(), notifications: { ...loadSettings().notifications, soundEnabled: false } });
    const off = renderApp(<Pairing inviter />);
    show(published, off.engine);
    off.unmount();
    saveSettings({ ...loadSettings(), notifications: { ...loadSettings().notifications, soundEnabled: true } });
    expect(warmed()).toEqual([]);
  });

  it("not again when the first pairing drops and comes back, during the moment or after it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { engine } = renderApp(<Pairing inviter={false} />);
    walk(engine);
    show(live, engine);
    show(connecting, engine);
    show(live, engine);
    act(() => vi.advanceTimersByTime(CELEBRATE_MS + 100));
    show(connecting, engine);
    show(live, engine);
    expect(sounds()).toEqual(["connected"]);
  });

  it("not for a transport switch: the link goes over another transport, the pairing stays live", () => {
    const { engine } = renderApp(<Pairing inviter />);
    walk(engine);
    show(live, engine);
    show({ ...live, dataLink: "connecting", pairing: pairing({ status: "negotiating", transport: "iroh/1", peerKey: "p" }) }, engine);
    show({ ...live, pairing: pairing({ status: "ready", transport: "iroh/1", peerKey: "p" }) }, engine);
    expect(sounds()).toEqual(["connected"]);
  });

  it("not for a reconnect of a contact already paired", () => {
    fakeEngine.update({ links: [linkView({ createdAt: Date.now() - 86_400_000, ...connecting, peerParticipationKey: "p" })] });
    const { engine } = renderApp(<Pairing inviter={false} />);
    show({ ...fresh, peerParticipationKey: "p" }, engine);
    show(live, engine);
    expect(sounds()).toEqual([]);
  });

  it("not after a restart: live when the chat opens, nor when that link drops and comes back", () => {
    fakeEngine.update({ links: [linkView({ createdAt: Date.now() - 60_000, ...live, peerParticipationKey: undefined })] });
    const { engine } = renderApp(<Pairing inviter />);
    show({ ...connecting, peerParticipationKey: undefined }, engine);
    show({ ...live, peerParticipationKey: undefined }, engine);
    expect(sounds()).toEqual([]);
    expect(scene()).toBeNull();
  });

  it("not for a pairing that ends on the DHT; its first live link, if one comes up later, is heard, and the scene stays away", () => {
    const { engine } = renderApp(<Pairing inviter={false} createdAt={Date.now()} />);
    const report = (stage: PairingProgress["stage"]) => ({ ...published, pairingProgress: { role: "joiner", stage, reason: stage === "on-dht" ? "transport" : undefined, since: Date.now(), startedAt: Date.now(), attempt: 2 } } as Partial<LinkView>);
    show(report("connecting"), engine);
    expect(scene()).toHaveAttribute("data-stage", "connecting");
    show(report("on-dht"), engine);
    expect(sounds()).toEqual([]);
    // The chat took over at on-dht: the scene does not come back to celebrate a live link that came later.
    show(report("live"), engine);
    expect(scene()).toBeNull();
    expect(sounds()).toEqual(["connected"]);
  });

  it("from the engine's own report too", () => {
    const { engine } = renderApp(<Pairing inviter={false} />);
    const report = (stage: PairingProgress["stage"]) => ({ ...published, pairingProgress: { role: "joiner", stage, since: Date.now(), startedAt: Date.now(), attempt: 1 } } as Partial<LinkView>);
    show(report("knocking"), engine);
    show(report("connecting"), engine);
    show(report("live"), engine);
    expect(sounds()).toEqual(["connected"]);
  });

  it("not with sounds off, nor in a chat whose sounds are muted; the moment itself still comes", () => {
    saveSettings({ ...loadSettings(), notifications: { ...loadSettings().notifications, soundEnabled: false } });
    const off = renderApp(<Pairing inviter />);
    walk(off.engine);
    show(live, off.engine);
    expect(scene()).toHaveAttribute("data-stage", "live");
    off.unmount();
    saveSettings({ ...loadSettings(), notifications: { ...loadSettings().notifications, soundEnabled: true } });
    fakeEngine.reset();
    const muted = renderApp(<Pairing inviter muted />);
    walk(muted.engine);
    show(live, muted.engine);
    expect(scene()).toHaveAttribute("data-stage", "live");
    expect(sounds()).toEqual([]);
  });

  it("with reduced motion: the scene is still, the sound follows the sound setting", () => {
    document.documentElement.dataset.reduceMotion = "true";
    const { engine } = renderApp(<Pairing inviter={false} />);
    walk(engine);
    show(live, engine);
    expect(sounds()).toEqual(["connected"]);
  });
});

describe("motion", () => {
  it("pauses while the scene is off screen", () => {
    let callback: (entries: { isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class { constructor(cb: typeof callback) { callback = cb; } observe() {} disconnect() {} });
    const { engine } = renderApp(<Pairing inviter />);
    show(published, engine);
    act(() => callback([{ isIntersecting: false }]));
    expect(scene()).toHaveAttribute("data-paused");
    act(() => callback([{ isIntersecting: true }]));
    expect(scene()).not.toHaveAttribute("data-paused");
  });

  it("pauses while the window is away, and goes on when it is back", () => {
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const { engine } = renderApp(<Pairing inviter />);
    show(published, engine);
    expect(scene()).not.toHaveAttribute("data-paused");
    focused = false;
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(scene()).toHaveAttribute("data-paused");
    focused = true;
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(scene()).not.toHaveAttribute("data-paused");
  });

  it("a stage that has lasted a minute becomes a still picture, until the stage changes", () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      const { engine } = renderApp(<Pairing inviter />);
      show(published, engine);
      const glyph = () => screen.getAllByTestId("pairing-glyph")[0];
      expect(scene()).toHaveAttribute("data-stage", "waiting");
      expect(scene()).not.toHaveAttribute("data-still");
      act(() => { vi.advanceTimersByTime(MOTION_REST_MS); });
      expect(scene()).toHaveAttribute("data-still");
      expect(glyph()).toHaveAttribute("data-still");
      // Its words and its clock go on.
      expect(screen.getByTestId("pairing-elapsed")).toBeInTheDocument();
      show(knocked, engine);
      expect(scene()).not.toHaveAttribute("data-still");
      expect(glyph()).not.toHaveAttribute("data-still");
    } finally { vi.useRealTimers(); }
  });

  it("with reduced motion, every stage still says the same in words and steps", () => {
    document.documentElement.dataset.reduceMotion = "true";
    const { engine } = renderApp(<Pairing inviter={false} />);
    show(knocked, engine);
    expect(label()).toBe("Knocking on your contact's door…");
    expect(currentStep()).toBe("knocking");
    // The still picture keeps the stage's routes, drawn with arrowheads.
    expect(scene()!.querySelector(".ps-route-up")?.getAttribute("marker-end")).toMatch(/^url\(#ps-arrow-/);
  });

  it("the stylesheet stops every animation under either reduced-motion switch, and shows the routes instead", () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/pairing/pairing-scene.css"), "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.ps, \.ps \* \{ animation: none !important;/);
    expect(css).toMatch(/:root\[data-reduce-motion="true"\] \.ps, :root\[data-reduce-motion="true"\] \.ps \* \{ animation: none !important;/);
    expect(css).toMatch(/:root\[data-reduce-motion="true"\] \.ps\[data-stage="knocking"\] :is\(\.ps-route-up, \.ps-route-low\)/);
    expect(css).toMatch(/\.ps\[data-paused\] \*, \.ps\[data-paused\] \{ animation-play-state: paused !important; \}/);
    expect(css).toMatch(/\.ps\[data-still\]\[data-stage="knocking"\] :is\(\.ps-route-up, \.ps-route-low\)/);
  });

  it("in a right-to-left language the icon mirrors as the scene does: this side and the packet's start on the right", () => {
    const css = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/pairing/pairing-scene.css"), "utf8");
    expect(css).toMatch(/:root\[dir="rtl"\] \.ps-svg[^{]*\{ transform: scaleX\(-1\); \}/);
    expect(css).toMatch(/:root\[dir="rtl"\] \.pg[^{]*\{ transform: scaleX\(-1\); \}/);
  });
});

describe("a chat that already delivers over the DHT ends its scene, whatever the engine's pairing still says", () => {
  /** Chat.tsx's split: the icon while `show` (until live), the scene only while `scene`. */
  function Chat({ inviter = false }: { inviter?: boolean }) {
    const p = usePairingProgress("peer", { inviter, enabled: true, createdAt: Date.now() });
    return <>
      <ChatConnection peerKey="peer" pairing={p.show && p.progress && p.progress.stage !== "live" ? { progress: p.progress } : undefined} />
      {p.scene && p.progress ? <PairingScene progress={p.progress} contact="Alice" retry={() => {}} retrying={false} retryError="" /> : <p>the chat</p>}
    </>;
  }
  const chosen = { dhtDelivery: { peerMode: "dht" } } as Partial<LinkView>;
  const icon = () => screen.getByTestId("connection-options");

  it("the joiner of a contact who chose DHT only: at once, and the icon says so", () => {
    const { engine } = renderApp(<Chat />);
    show(published, engine);
    expect(scene()).toHaveAttribute("data-stage", "resolving");
    // Still "resolving" for the engine: no stream will ever be tried, and texts go over the DHT.
    show({ ...published, ...chosen, textDelivery: "dht" }, engine);
    expect(scene()).toBeNull();
    expect(icon()).toHaveAttribute("data-pairing", "on-dht");
    expect(icon()).toHaveAccessibleName("Connection options: DHT only · chosen by your contact");
  });

  it("no live attempt under way (an app with no WebRTC, before its native link): after a short wait; one under way keeps the steps", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { engine } = renderApp(<Chat />);
    show({ ...knocked, dataLink: "offering", textDelivery: "dht" }, engine);
    act(() => vi.advanceTimersByTime(30_000));
    expect(scene()).toHaveAttribute("data-stage", "answering");
    expect(icon()).toHaveAttribute("data-pairing", "answering");
    show({ ...published, textDelivery: "dht" }, engine);
    act(() => vi.advanceTimersByTime(5_000));
    expect(scene()).not.toBeNull();
    act(() => vi.advanceTimersByTime(5_100));
    expect(scene()).toBeNull();
    expect(icon()).toHaveAttribute("data-pairing", "on-dht");
    expect(icon()).toHaveAccessibleName("Connection options: On DHT · retrying live");
    // The live link that comes later is the chat's connection: no scene, no celebration.
    show(live, engine);
    expect(scene()).toBeNull();
    expect(icon()).toHaveAccessibleName("Connection options: Connected · WebRTC");
  });

  // The wait is timed, not read off the clock: a clock set back an hour during it (the system's time corrected) kept the
  // pairing steps up for that hour, the chat behind them, though its texts already went over the DHT.
  it("after the same short wait when the clock is set back during it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { engine } = renderApp(<Chat />);
    show({ ...published, textDelivery: "dht" }, engine);
    act(() => vi.advanceTimersByTime(3_000));
    expect(scene()).not.toBeNull();
    vi.setSystemTime(Date.now() - 60 * 60_000);
    act(() => vi.advanceTimersByTime(7_100));
    expect(scene()).toBeNull();
    expect(icon()).toHaveAttribute("data-pairing", "on-dht");
  });

  it("the inviter too, once its contact is there and texts go over the DHT", () => {
    const { engine } = renderApp(<Chat inviter />);
    show(published, engine);
    expect(scene()).toHaveAttribute("data-stage", "waiting");
    show({ ...knocked, ...chosen, textDelivery: "dht" }, engine);
    expect(scene()).toBeNull();
    expect(icon()).toHaveAccessibleName("Connection options: DHT only · chosen by your contact");
  });
});

describe("languages", () => {
  it("speaks the app's language", () => {
    const { engine } = renderApp(<Pairing inviter />, { language: "pt" });
    show(published, engine);
    expect(label()).toBe("Esperando seu contato abrir o convite");
    expect(screen.getByTestId("pairing-steps")).toHaveAccessibleName("Etapas do pareamento");
  });
});
