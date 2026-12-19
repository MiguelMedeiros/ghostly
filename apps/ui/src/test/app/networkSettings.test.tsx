import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MAX_PKARR_RELAYS, MAX_PUSH_RELAY_LENGTH } from "@ghostly/core";
import { irohRelayProblem } from "@ghostly/browser/platform/irohWeb";
import { NetworkSettings } from "../../components/NetworkSettings";
import { renderApp } from "../render";
import { fakeEngine } from "../fakeEngine";
import { LANGUAGES, lookup } from "../i18n/locales";
import arNetwork from "../../locales/ar/network.json";

// covers: settings.network.native-dht, settings.network.relays, settings.network.iroh-relays, settings.network.turn, settings.network.relay-only

const RELAYS = ["https://pkarr.pubky.org", "https://pkarr.pubky.app"];

/** A row's longer explanation: behind its ⓘ, shown once asked for. */
async function info(user: { click: (el: Element) => Promise<void> }, row: HTMLElement): Promise<HTMLElement> {
  await user.click(within(row).getByTestId("row-info"));
  return within(row).getByTestId("row-info-text");
}

describe("Settings, Network: Pkarr relays", () => {
  it("on the Desktop, relay reads are off until switched on, at once, with the relays as saved", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true }, settings: { relays: RELAYS } }));
    const toggle = screen.getByTestId("network-read-relays");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("network-read-relays-row")).toHaveTextContent("Relays see which keys it looks up");
    expect(await info(user, screen.getByTestId("network-read-relays-row"))).toHaveTextContent("reads the Mainline DHT directly");
    // An unsaved edit of the list does not go with the switch.
    await user.type(screen.getByTestId("network-relays"), "\nhttps://unsaved.example");
    await user.click(toggle);
    // The switch leaves the TURN server as it is: one restored without its credential does not stop it.
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toEqual({ settings: { relays: RELAYS, readRelays: true } });
    act(() => engine.update({ settings: { relays: RELAYS, readRelays: true } }));
    expect(screen.getByTestId("network-read-relays")).toHaveAttribute("aria-checked", "true");
    expect(await info(user, screen.getByTestId("network-relays-field"))).toHaveTextContent(/this app writes to them too/);
  });

  it("on the Desktop with Hide my IP on, relay reads show on and stay so: nothing goes to the DHT directly", async () => {
    const { engine } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true }, settings: { relays: RELAYS, relayOnly: true } }));
    const toggle = screen.getByTestId("network-read-relays");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId("network-read-relays-row")).toHaveTextContent("Hide my IP is on: this app reads and writes through these relays only");
    act(() => engine.update({ settings: { relays: RELAYS } }));
    expect(screen.getByTestId("network-read-relays")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("network-read-relays")).toBeEnabled();
  });

  it("in a browser there is no switch: the relays are the only way to the DHT", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    expect(screen.queryByTestId("network-read-relays")).toBeNull();
    expect(await info(user, screen.getByTestId("network-relays-field"))).toHaveTextContent(/Browsers cannot reach the Mainline DHT/);
  });

  // A self-hosted relay whose GHOSTLY_RELAY_ORIGINS leaves this app out answers 403 "Origin not allowed": taken for a relay down, and never named.
  it("names a listed relay that refuses this app's origin, with the origin to add, in the app's language; not once it is out of the field or answers", async () => {
    const SELF = "https://pkarr.self.example";
    const protocol = "Pkarr relays (HTTP) → Mainline DHT (BEP44)";
    const refusing = { path: null, relays: [{ relay: RELAYS[0], state: "ok" as const }, { relay: SELF, state: "failing" as const, reason: "HTTP 403", refused: "origin" as const }] };
    // The field shows the relays as saved when the page opens.
    fakeEngine.update({ transport: { protocol, relays: [...RELAYS, SELF] }, settings: { relays: [...RELAYS, SELF] } });
    const { engine, user } = renderApp(<NetworkSettings />);
    expect(screen.queryByTestId("network-relay-origin")).toBeNull();
    act(() => engine.update({ transport: { protocol, relays: [...RELAYS, SELF], discovery: refusing } }));
    expect(screen.getAllByTestId("network-relay-origin").map((note) => note.textContent)).toEqual([
      `pkarr.self.example does not let this app in (HTTP 403), so nothing is read or written through it. Ask whoever runs it to add ${window.location.origin} to its allowed origins (GHOSTLY_RELAY_ORIGINS).`]);
    expect([...screen.getByTestId("network-relay-origin").querySelectorAll("bdi")].map((name) => name.textContent)).toEqual(["pkarr.self.example", window.location.origin]);
    // Taken out of the field: the note is about a relay no longer there.
    await user.clear(screen.getByTestId("network-relays"));
    await user.type(screen.getByTestId("network-relays"), RELAYS.join("\n"));
    expect(screen.queryByTestId("network-relay-origin")).toBeNull();
    await user.type(screen.getByTestId("network-relays"), `\n${SELF}/`);
    expect(screen.getByTestId("network-relay-origin")).toBeInTheDocument();
    act(() => engine.update({ transport: { protocol, relays: [...RELAYS, SELF], discovery: { path: null, relays: [{ relay: SELF, state: "ok" }] } } }));
    expect(screen.queryByTestId("network-relay-origin")).toBeNull();
  });

  it("pt: names a relay that refuses this app's origin in the app's language", () => {
    const SELF = "https://pkarr.self.example";
    fakeEngine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: [SELF], discovery: { path: null, relays: [{ relay: SELF, state: "failing", refused: "origin" }] } }, settings: { relays: [SELF] } });
    renderApp(<NetworkSettings />, { language: "pt" });
    expect(screen.getByTestId("network-relay-origin").textContent).toBe(
      `pkarr.self.example não deixa este app entrar (HTTP 403), então nada é lido ou escrito por ele. Peça a quem o mantém para adicionar ${window.location.origin} às origens permitidas (GHOSTLY_RELAY_ORIGINS).`);
  });

  // The engine keeps the relays it can read and drops the rest unsaid: next to working ones, a typo looked saved.
  it("names a line that is not a relay next to working ones, in the app's language, and saves nothing", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    // As the engine takes it: at least one line is a relay.
    engine.on("updateSettings", () => undefined);
    const field = screen.getByTestId("network-relays");
    await user.clear(field);
    await user.type(field, `${RELAYS.join("\n")}\nwss://relay.example.org`);
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Use https:// no endereço do relay: wss://relay.example.org");
    // Said under the relay list, which is marked refused and gets the focus.
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAttribute("aria-describedby", "network-relays-error");
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, `${RELAYS.join("\n")}\nnot a url`);
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Não é um endereço de relay: not a url");
    // Two relays pasted on one line with a comma: one host that never resolves, the second relay lost.
    await user.clear(field);
    await user.type(field, `${RELAYS[0]}\nhttps://relay-a.example.org,https://relay-b.example.org`);
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Não é um endereço de relay: https://relay-a.example.org,https://relay-b.example.org");
    expect(screen.queryByTestId("network-saved")).toBeNull();
    expect(engine.callsTo("updateSettings")).toEqual([]);
    // Fixed, it saves.
    await user.clear(field);
    await user.type(field, `${RELAYS.join("\n")}\nhttps://relay.example.org`);
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { relays: [...RELAYS, "https://relay.example.org"] } });
    expect(screen.getByTestId("network-saved")).toBeInTheDocument();
  });

  // Reset is an edit of the field: the defaults it puts back are not the value refused.
  it("Reset takes a refused relay list's error away with the value refused", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    const field = screen.getByTestId("network-relays");
    await user.clear(field);
    await user.type(field, "https://relay.example.org nonsense");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error")).toHaveTextContent("nonsense");
    expect(field).toHaveAttribute("aria-invalid", "true");
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(field).not.toHaveValue("https://relay.example.org nonsense");
    expect(screen.queryByTestId("network-error")).toBeNull();
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).not.toHaveAttribute("aria-describedby");
  });

  // The device record's copy of the settings holds 16: past it, adding a device failed and the copy stopped following.
  it("takes as many relays as the device record holds, each counted once, and refuses one more under the list, in the app's language", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const list = (n: number) => Array.from({ length: n }, (_, i) => `https://r${i}.example.org`);
    const field = screen.getByTestId("network-relays");
    await user.clear(field);
    await user.click(field);
    await user.paste(list(MAX_PKARR_RELAYS + 1).join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(`Use no máximo ${MAX_PKARR_RELAYS} relays Pkarr`);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveFocus();
    expect(engine.callsTo("updateSettings")).toEqual([]);
    // One given twice is one relay.
    await user.clear(field);
    await user.paste([...list(MAX_PKARR_RELAYS), "https://r0.example.org/"].join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { relays: [...list(MAX_PKARR_RELAYS), "https://r0.example.org/"] } });
    expect(screen.getByTestId("network-saved")).toBeInTheDocument();
  });

  it("takes a relay address as long as the device record holds, and asks for a shorter one past it, in the app's language", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const base = "https://r.example.org/";
    const relay = (length: number) => base + "a".repeat(length - base.length);
    const field = screen.getByTestId("network-relays");
    await user.clear(field);
    await user.click(field);
    await user.paste([RELAYS[0], relay(2049)].join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(`Use um endereço de relay mais curto: ${base}${"a".repeat(18)}…`);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(engine.callsTo("updateSettings")).toEqual([]);
    await user.clear(field);
    await user.paste([RELAYS[0], relay(2048)].join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { relays: [RELAYS[0], relay(2048)] } });
  });

  it("an engine refusal of too many relays marks the relay list", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => { throw new Error(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`); });
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-relays")).toHaveAccessibleDescription(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`);
  });

  it("relays saved over the cap before still go with the switches and another field's Save; a changed list over it is refused", async () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `https://r${i}.example.org/`);
    const saved = list(MAX_PKARR_RELAYS + 1);
    const push = "https://push.example.org/" + "a".repeat(MAX_PUSH_RELAY_LENGTH);
    const TURN = { urls: "turn:turn.example.org:3478", username: "ghost", credential: "c" };
    // The page as such a profile opens it: the fields hold what is saved.
    fakeEngine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true }, settings: { relays: saved, iceServers: [TURN], pushRelay: push } });
    const { engine, user } = renderApp(<NetworkSettings />);
    engine.on("updateSettings", () => undefined);
    await user.click(screen.getByTestId("network-read-relays"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toEqual({ settings: { relays: saved, readRelays: true } });
    await user.click(screen.getByTestId("network-relay-only"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toEqual({ settings: { relays: saved, relayOnly: true } });
    expect(screen.queryByTestId("network-error")).toBeNull();
    // Save after another field's edit: the relays and the push relay as saved go along, not refused.
    await user.clear(screen.getByLabelText("TURN username"));
    await user.type(screen.getByLabelText("TURN username"), "ghost2");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { relays: saved, pushRelay: push } });
    expect(screen.queryByTestId("network-error")).toBeNull();
    // One relay changed, still over the cap: refused under the list, nothing sent.
    const calls = engine.callsTo("updateSettings").length;
    const field = screen.getByTestId("network-relays");
    await user.clear(field);
    await user.click(field);
    await user.paste([...saved.slice(1), "https://other.example.org/"].join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(`Use at most ${MAX_PKARR_RELAYS} Pkarr relays`);
    expect(engine.callsTo("updateSettings")).toHaveLength(calls);
  });

  // The engine keeps a relay as `normalizeRelayUrl` spells it, without its user and password: they were dropped unsaid.
  it("refuses a relay with a user and password in it, as the push relay does, and saves nothing", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const field = screen.getByTestId("network-relays");
    for (const login of ["https://me:secret@relay.example.org", "https://me@relay.example.org"]) {
      await user.clear(field);
      await user.type(field, `${RELAYS[0]}\n${login}`);
      await user.click(screen.getByTestId("network-save"));
      expect(screen.getByTestId("network-error").textContent).toBe(lookup("pt", "errors.relays.noLogin"));
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveFocus();
    }
    // Every relay with one, too: the engine would have taken them all, each without its login.
    await user.clear(field);
    await user.type(field, "https://me:secret@relay.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(lookup("pt", "errors.relays.noLogin"));
    expect(screen.queryByTestId("network-saved")).toBeNull();
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });

  // The same for a query or a fragment: kept without them, so a relay that needs its `?key=` was asked without it.
  it("refuses a relay with a query or a fragment in it, as the Iroh relays do, and saves nothing", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const field = screen.getByTestId("network-relays");
    for (const extra of ["https://relay.example.org/?key=abc", "https://relay.example.org/pkarr#main"]) {
      await user.clear(field);
      await user.type(field, `${RELAYS[0]}\n${extra}`);
      await user.click(screen.getByTestId("network-save"));
      expect(screen.getByTestId("network-error").textContent).toBe(lookup("pt", "errors.relays.notAddress")!.replace("{{address}}", extra));
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveFocus();
    }
    // Alone, too: the engine would have taken it without its query.
    await user.clear(field);
    await user.type(field, "https://relay.example.org/?key=abc");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(lookup("pt", "errors.relays.notAddress")!.replace("{{address}}", "https://relay.example.org/?key=abc"));
    expect(screen.queryByTestId("network-saved")).toBeNull();
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });
});

describe("Settings, Network: the transport line", () => {
  const transports = {
    relays: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS },
    direct: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true },
  };
  for (const language of LANGUAGES) {
    for (const [kind, transport] of Object.entries(transports)) {
      it(`${language}, ${kind}: says how this client reaches the DHT in the page's language, the protocol names kept as names`, () => {
        const { engine } = renderApp(<NetworkSettings />, { language });
        act(() => engine.update({ transport, settings: { relays: RELAYS } }));
        const line = screen.getByTestId("network-protocol");
        // Not the engine's English (kept for logs and the CLI), whatever the language.
        expect(line).not.toHaveTextContent(transport.protocol);
        const key = kind === "direct" ? "network.protocolDirect" : "network.protocolRelays";
        const expected = lookup(language, key)!.replace("{{dht}}", "Mainline DHT (BEP44)").replace("{{pkarr}}", "Pkarr");
        expect(line.textContent).toBe(expected);
        // Each name its own isolate, so its brackets stay on their side in an Arabic sentence.
        expect([...line.querySelectorAll("bdi")].map((bdi) => bdi.textContent).sort()).toEqual(["Mainline DHT (BEP44)", "Pkarr"]);
        expect(line).toHaveAttribute("data-kind", kind);
      });
    }
  }

  // Hide my IP from contacts closes the Desktop's DHT node: every read and write goes through the relays.
  it("on the Desktop with Hide my IP on, says it reaches the DHT through the relays, not directly", () => {
    const { engine } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: transports.direct, settings: { relays: RELAYS, relayOnly: true } }));
    const line = screen.getByTestId("network-protocol");
    expect(line.textContent).toBe("Reaches the Mainline DHT (BEP44) through Pkarr relays (HTTP)");
    expect(line).toHaveAttribute("data-kind", "relays");
    act(() => engine.update({ settings: { relays: RELAYS } }));
    expect(screen.getByTestId("network-protocol").textContent).toBe("Reaches the Mainline DHT (BEP44) directly (UDP) and Pkarr relays (HTTP)");
  });
});

describe("Settings, Network: Iroh relays", () => {
  const DEFAULTS = ["https://use1-1.relay.n0.iroh.link/", "https://euc1-1.relay.n0.iroh.link/"];
  const transport = { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS, iroh: { relays: DEFAULTS, defaults: DEFAULTS } };

  it("takes the defaults written with the trailing dot for the defaults, and keeps a relay of the person's own as typed", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    const field = screen.getByTestId("network-iroh-relays");
    // As Iroh itself names them, with the trailing dot: the same relays, stored as "none chosen".
    await user.clear(field);
    await user.type(field, DEFAULTS.map(url => url.replace("link/", "link./")).join("\n"));
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { irohRelays: [] } });
    await user.clear(field);
    await user.type(field, "https://relay.example.com/");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { irohRelays: ["https://relay.example.com/"] } });
  });

  it("says only why a plain http:// relay elsewhere than this machine is refused, not \"Something went wrong\" first", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    // As the engine refuses it (packages/browser/src/engine/node.ts).
    engine.on("updateSettings", ({ settings }) => {
      const problem = (settings as { irohRelays?: string[] }).irohRelays?.map(irohRelayProblem).find(Boolean);
      if (problem) throw new Error(problem);
    });
    const field = screen.getByTestId("network-iroh-relays");
    await user.clear(field);
    await user.type(field, "http://relay.example.org/");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Use an https:// relay address: http://relay.example.org/");
  });

  it("says a relay that is not an address in the app's language, with what was typed", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", ({ settings }) => {
      const problem = (settings as { irohRelays?: string[] }).irohRelays?.map(irohRelayProblem).find(Boolean);
      if (problem) throw new Error(problem);
    });
    const field = screen.getByTestId("network-iroh-relays");
    await user.clear(field);
    await user.type(field, "relay.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Não é um endereço de relay: relay.example.org");
    // The engine's refusal names the address typed in the Iroh list: said under that list, which is marked and focused.
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("Não é um endereço de relay: relay.example.org");
    expect(field).toHaveFocus();
    // Reset puts the defaults back: no longer the value refused, so no longer said refused.
    await user.click(screen.getByRole("button", { name: lookup("pt", "network.resetIroh")! }));
    expect(field).toHaveValue(DEFAULTS.join("\n"));
    expect(screen.queryByTestId("network-error")).toBeNull();
    expect(field).not.toHaveAttribute("aria-invalid");
  });

  // A relay address past what a contact reads (`relayUrl`) is one: "not a relay address" sent the person looking for a
  // typo in it. Said as what to do, in the app's language, for the Iroh list and the HyperDHT relay alike.
  it("asks for a shorter address when a relay is too long for contacts, not that it is no relay address", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", ({ settings }) => {
      const problem = (settings as { irohRelays?: string[] }).irohRelays?.map(irohRelayProblem).find(Boolean);
      if (problem) throw new Error(problem);
    });
    const long = `https://${"a".repeat(60)}.example.com/${"p".repeat(60)}`;
    const field = screen.getByTestId("network-iroh-relays");
    await user.clear(field);
    await user.type(field, long);
    await user.click(screen.getByTestId("network-save"));
    expect(field).toHaveAccessibleDescription(`Use um endereço de relay mais curto: https://${"a".repeat(32)}…`);
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, DEFAULTS.join("\n"));
    const hyperdht = screen.getByTestId("network-hyperdht-relay");
    const longWss = `wss://${"a".repeat(60)}.example.com/${"p".repeat(60)}`;
    await user.type(hyperdht, longWss);
    await user.click(screen.getByTestId("network-save"));
    expect(hyperdht).toHaveAccessibleDescription(`Use um endereço de relay mais curto: wss://${"a".repeat(32)}…`);
  });

  // Two relays pasted on one line with a comma: `new URL` takes one host with a comma, a relay that never resolves.
  it("refuses two relays pasted with a comma in the Iroh list, the push relay or the HyperDHT relay, under that field", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", ({ settings }) => {
      const problem = (settings as { irohRelays?: string[] }).irohRelays?.map(irohRelayProblem).find(Boolean);
      if (problem) throw new Error(problem);
    });
    const push = screen.getByTestId("network-push-relay");
    await user.type(push, "https://relay,example.org");
    const hyperdht = screen.getByTestId("network-hyperdht-relay");
    await user.type(hyperdht, "wss://a.example,wss://b.example");
    await user.click(screen.getByTestId("network-save"));
    expect(push).toHaveAccessibleDescription("Não é um endereço de relay: https://relay,example.org");
    expect(hyperdht).toHaveAccessibleDescription("Não é um endereço de relay: wss://a.example,wss://b.example");
    expect(engine.callsTo("updateSettings")).toEqual([]);
    await user.clear(push);
    await user.clear(hyperdht);
    const field = screen.getByTestId("network-iroh-relays");
    await user.clear(field);
    await user.type(field, "https://a.example,https://b.example");
    await user.click(screen.getByTestId("network-save"));
    expect(field).toHaveAccessibleDescription("Não é um endereço de relay: https://a.example,https://b.example");
    expect(field).toHaveFocus();
  });

  // Said as "Not a relay address" with the address without them, which is one the field takes: a typo looked for in vain.
  it("says to leave the user and password out of an Iroh or HyperDHT relay, under that field, and never says the password", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", ({ settings }) => {
      const problem = (settings as { irohRelays?: string[] }).irohRelays?.map(irohRelayProblem).find(Boolean);
      if (problem) throw new Error(problem);
    });
    const noLogin = lookup("pt", "errors.relays.noLogin")!;
    const field = screen.getByTestId("network-iroh-relays");
    await user.clear(field);
    await user.type(field, `${DEFAULTS[0]}\nhttps://me:secret@relay.example.org`);
    await user.click(screen.getByTestId("network-save"));
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(noLogin);
    expect(field).toHaveFocus();
    expect(screen.queryByTestId("network-saved")).toBeNull();
    // Another problem in it is said as before, the address named without its user and password.
    await user.clear(field);
    await user.type(field, "https://me:secret@relay,example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(field).toHaveAccessibleDescription("Não é um endereço de relay: https://relay,example.org");
    await user.clear(field);
    await user.type(field, DEFAULTS.join("\n"));
    const hyperdht = screen.getByTestId("network-hyperdht-relay");
    const calls = engine.callsTo("updateSettings").length;
    await user.type(hyperdht, "wss://me:secret@relay.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(hyperdht).toHaveAccessibleDescription(noLogin);
    expect(hyperdht).toHaveFocus();
    expect(engine.callsTo("updateSettings")).toHaveLength(calls);
    await user.clear(hyperdht);
    await user.type(hyperdht, "wss://me:secret@relay,example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(hyperdht).toHaveAccessibleDescription("Não é um endereço de relay: wss://relay,example.org");
    for (const line of screen.getAllByTestId("network-error")) expect(line.textContent).not.toContain("secret");
  });
});

describe("Settings, Network: push relay", () => {
  const transport = { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS };

  it("refuses a plain http:// push relay before saving, in the app's language, with what was typed", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    await user.type(screen.getByTestId("network-push-relay"), "http://push.example.org/");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Use https:// no endereço do relay: http://push.example.org/");
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });

  it("takes a push relay address as long as the device record holds, and asks for a shorter one past it", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const base = "https://push.example.org/";
    const address = (length: number) => base + "a".repeat(length - base.length);
    const field = screen.getByTestId("network-push-relay");
    await user.click(field);
    await user.paste(address(MAX_PUSH_RELAY_LENGTH + 1));
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe(`Use um endereço de relay mais curto: ${base}${"a".repeat(15)}…`);
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(engine.callsTo("updateSettings")).toEqual([]);
    await user.clear(field);
    await user.paste(address(MAX_PUSH_RELAY_LENGTH));
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { pushRelay: address(MAX_PUSH_RELAY_LENGTH) } });
  });

  const RELAY = "https://push-relay.example/";
  const refused = { url: RELAY, at: 1, http: 403, text: "Origin not allowed" };

  it("says under it when the saved relay answered the last wake-up but not as a push relay, with what the relay said; nothing once it forwards one", async () => {
    // The field shows the relay as saved when the page opens.
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY } });
    const { engine, user } = renderApp(<NetworkSettings />);
    expect(screen.getByTestId("network-push-relay")).toHaveValue(RELAY);
    expect(screen.queryByTestId("network-push-relay-refused")).toBeNull();
    act(() => engine.update({ pushRelayRefused: refused }));
    // A 403 is the relay not letting this app in: the next step names this app's origin, for whoever runs the relay.
    expect(screen.getByTestId("network-push-relay-refused").textContent).toBe(
      `The last wake-up through this relay failed: the relay does not let this app in (HTTP 403). Ask whoever runs it to add ${window.location.origin} to its allowed origins (GHOSTLY_RELAY_ORIGINS). Until then, contacts whose app is closed are not woken through it.The relay said: “Origin not allowed”`);
    expect(screen.getByTestId("network-push-relay-refused").querySelector("p bdi")?.textContent).toBe(window.location.origin);
    // The relay's words are its own: kept apart from the sentence's direction.
    expect(screen.getByTestId("network-push-relay-said").querySelector("bdi")?.textContent).toBe("Origin not allowed");
    // A web page at that address says nothing of its own.
    act(() => engine.update({ pushRelayRefused: { url: RELAY, at: 2, http: 200 } }));
    expect(screen.getByTestId("network-push-relay-refused")).toHaveTextContent("(HTTP 200)");
    expect(screen.queryByTestId("network-push-relay-said")).toBeNull();
    // Another address typed in: what the saved one did is not about it.
    await user.type(screen.getByTestId("network-push-relay"), "x");
    expect(screen.queryByTestId("network-push-relay-refused")).toBeNull();
    await user.type(screen.getByTestId("network-push-relay"), "{Backspace}");
    expect(screen.getByTestId("network-push-relay-refused")).toBeInTheDocument();
    act(() => engine.update({ pushRelayRefused: undefined }));
    expect(screen.queryByTestId("network-push-relay-refused")).toBeNull();
  });

  it("a relay at its limit (429) is said to be busy, not to answer as no push relay", () => {
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: { url: RELAY, at: 1, http: 429, text: "Too many" } });
    renderApp(<NetworkSettings />);
    expect(screen.getByTestId("network-push-relay-refused").textContent).toBe(
      "The last wake-up through this relay was turned away: it was at its limit (HTTP 429). It wakes contacts again once it has room.The relay said: “Too many”");
  });

  it("a working relay that cannot reach the push service (502 with its own words) is said to be the relay's side, not a wrong address", () => {
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: { url: RELAY, at: 1, http: 502, text: "The push service did not answer" } });
    renderApp(<NetworkSettings />);
    expect(screen.getByTestId("network-push-relay-refused").textContent).toBe(
      "The last wake-up through this relay failed: the relay answered, but could not reach the push service (HTTP 502). The problem is on the relay's side, not in this setting: ask whoever runs it. Until then, contacts whose app is closed are not woken through it.The relay said: “The push service did not answer”");
  });

  it("a 502-504 with no words of the relay's own (a proxy's page) and other statuses keep the line that it did not answer as a push relay", () => {
    for (const [http, text] of [[503, undefined], [504, undefined], [404, "Not found"], [500, "Oops"]] as const) {
      fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: { url: RELAY, at: 1, http, ...(text && { text }) } });
      const { unmount } = renderApp(<NetworkSettings />);
      expect(screen.getByTestId("network-push-relay-refused"), String(http)).toHaveTextContent(`it did not answer as a push relay (HTTP ${http})`);
      unmount();
    }
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: { url: RELAY, at: 1, http: 503, text: "The push service did not answer" } });
    renderApp(<NetworkSettings />);
    expect(screen.getByTestId("network-push-relay-refused")).toHaveTextContent("could not reach the push service (HTTP 503)");
  });

  it("an address that answers without CORS (another kind of server, a proxy's error page) is said not to be a push relay this app can read", () => {
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: { url: RELAY, at: 1, http: 0 } });
    renderApp(<NetworkSettings />);
    expect(screen.getByTestId("network-push-relay-refused").textContent).toBe(
      "The last wake-up through this relay failed: something answers at this address, but not as a push relay this app can read (no CORS). It may be another kind of server, such as a HyperDHT relay, or a proxy's error page while the relay is down. Contacts whose app is closed are not woken through it.");
    expect(screen.queryByTestId("network-push-relay-said")).toBeNull();
  });

  it("pt: says it in the app's language, the relay's words as it gave them", () => {
    fakeEngine.update({ transport, settings: { relays: RELAYS, pushRelay: RELAY }, pushRelayRefused: refused });
    renderApp(<NetworkSettings />, { language: "pt" });
    expect(screen.getByTestId("network-push-relay-refused").textContent).toBe(
      `O último despertar por este relay falhou: o relay não deixa este app entrar (HTTP 403). Peça a quem o mantém para adicionar ${window.location.origin} às origens permitidas (GHOSTLY_RELAY_ORIGINS). Até lá, contatos com o app fechado não são acordados por ele.O relay disse: “Origin not allowed”`);
  });
});

describe("Settings, Network: Iroh relays on the Desktop", () => {
  it("shows them, with what a relay is for where Iroh connects directly when it can", async () => {
    const DEFAULTS = ["https://use1-1.relay.n0.iroh.link/"];
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true, iroh: { relays: DEFAULTS, defaults: DEFAULTS } }, settings: { relays: RELAYS } }));
    const row = screen.getByTestId("network-iroh-field");
    const text = await info(user, row);
    expect(text).toHaveTextContent(/directly when it can/);
    expect(text).not.toHaveTextContent(/A browser cannot/);
    await user.clear(within(row).getByTestId("network-iroh-relays"));
    await user.type(within(row).getByTestId("network-iroh-relays"), "http://127.0.0.1:3340/");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { irohRelays: ["http://127.0.0.1:3340/"] } });
  });
});

describe("Settings, Network: HyperDHT relay", () => {
  it("is offered in a browser, and not on the Desktop, which runs HyperDHT itself and ignores it", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS }, settings: { relays: RELAYS } }));
    expect(screen.getByTestId("network-hyperdht-relay")).toBeInTheDocument();
    act(() => engine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true }, settings: { relays: RELAYS, hyperdhtRelay: "wss://relay.example.org" } }));
    expect(screen.queryByTestId("network-hyperdht-relay")).toBeNull();
    expect(screen.queryByText("HyperDHT relay")).toBeNull();
    // Saving the rest leaves the relay as it is (a web app standing by for this profile may still use it).
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).not.toHaveProperty("settings.hyperdhtRelay");
  });

  it("left empty, says only that there is no HyperDHT: the Iroh relays above it are a fallback too", () => {
    const { engine } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS, iroh: { relays: [], defaults: ["https://relay.example.org/"] } }, settings: { relays: RELAYS } }));
    expect(screen.getByTestId("network-iroh-relays")).toBeInTheDocument();
    expect(screen.getByText("Optional fallback when WebRTC fails. Empty: no HyperDHT.")).toBeInTheDocument();
    expect(screen.queryByText(/WebRTC only/)).toBeNull();
  });
});

describe("Settings, Network: Hide my IP from contacts", () => {
  const transport = { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS };
  const TURN = { urls: "turn:turn.example.org:3478", username: "ghost", credential: "c" };

  it("turns on at once with the relays and TURN server as saved, and says what it does", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS, iceServers: [TURN] } }));
    const toggle = screen.getByTestId("network-relay-only");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    const row = screen.getByTestId("network-relay-only-row");
    expect(row).toHaveTextContent("Hide my IP from contacts");
    expect(row).toHaveTextContent("Calls and chats go through your TURN server only.");
    expect(await info(user, row)).toHaveTextContent("Contacts see your TURN server, never your IP.");
    await user.click(toggle);
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toEqual({ settings: { relays: RELAYS, relayOnly: true } });
    act(() => engine.update({ settings: { relays: RELAYS, iceServers: [TURN], relayOnly: true } }));
    expect(screen.getByTestId("network-relay-only")).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByTestId("network-relay-only"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toEqual({ settings: { relays: RELAYS, relayOnly: false } });
  });

  it("without a TURN server it stays off and says what to do first, in the app's language", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    // As the engine refuses it (packages/browser/src/engine/node.ts `updateSettings`).
    engine.on("updateSettings", () => { throw new Error("Add a TURN server first"); });
    await user.click(screen.getByTestId("network-relay-only"));
    expect(screen.getByRole("alert")).toHaveTextContent("Adicione um servidor TURN antes. Salve um acima e depois ligue isto.");
    expect(screen.getByTestId("network-relay-only")).toHaveAttribute("aria-checked", "false");
  });

  it("while on, a Save that takes the TURN server away is refused under its address", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS, iceServers: [TURN], relayOnly: true } }));
    engine.on("updateSettings", () => { throw new Error("Hide my IP from contacts needs a TURN server. Turn it off first"); });
    await user.clear(screen.getByLabelText("TURN server URL"));
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByLabelText("TURN server URL")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("network-turn-field")).toHaveTextContent("Hide my IP needs this TURN server. Turn it off first, then remove the server.");
  });

  // Every connection to a contact goes through the TURN server then, and the engine keeps it: it is not optional.
  for (const language of LANGUAGES) {
    it(`${language}: while it is on, the TURN server's hint says it is required, not optional`, () => {
      // toHaveTextContent reads the page's no-break spaces (French's before ":") as plain ones.
      const said = (key: string) => lookup(language, key)!.replace(/\s+/g, " ");
      const { engine } = renderApp(<NetworkSettings />, { language });
      act(() => engine.update({ transport, settings: { relays: RELAYS, iceServers: [TURN], relayOnly: true } }));
      const field = screen.getByTestId("network-turn-field");
      expect(field).not.toHaveTextContent(said("network.turnHint"));
      expect(field).toHaveTextContent(said("network.turnHintRelayOnly"));
      act(() => engine.update({ settings: { relays: RELAYS, iceServers: [TURN] } }));
      expect(screen.getByTestId("network-turn-field")).toHaveTextContent(said("network.turnHint"));
    });
  }

  it("while it is on, the TURN server's hint says so in English", () => {
    const { engine } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS, iceServers: [TURN], relayOnly: true } }));
    expect(screen.getByTestId("network-turn-field")).toHaveTextContent("Required while Hide my IP is on: calls and chats go through it.");
    expect(screen.getByTestId("network-turn-field")).not.toHaveTextContent("Optional");
  });

  it("on the Desktop, while it is on, offers the HyperDHT relay its HyperDHT then goes through", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport: { protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [], direct: true }, settings: { relays: RELAYS, iceServers: [TURN], hyperdhtRelay: "" } }));
    expect(screen.queryByTestId("network-hyperdht-relay")).toBeNull();
    act(() => engine.update({ settings: { relays: RELAYS, iceServers: [TURN], hyperdhtRelay: "", relayOnly: true } }));
    await user.type(screen.getByTestId("network-hyperdht-relay"), "wss://relay.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { hyperdhtRelay: "wss://relay.example.org" } });
  });
});

describe("Settings, Network: TURN server", () => {
  const transport = { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS };

  it("says what is missing before saving, and saves the address, username and credential together", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    await user.type(screen.getByLabelText("TURN server URL"), "turn:turn.example.org:3478");
    await user.type(screen.getByLabelText("TURN username"), "ghost");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error")).toHaveTextContent("needs its username and credential");
    expect(engine.callsTo("updateSettings")).toEqual([]);

    expect(screen.getByLabelText("TURN credential")).toHaveAttribute("type", "password");
    engine.on("updateSettings", () => undefined);
    await user.type(screen.getByLabelText("TURN credential"), "test-credential");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { iceServers: [{ urls: "turn:turn.example.org:3478", username: "ghost", credential: "test-credential" }] } });
    expect(screen.queryByTestId("network-error")).toBeNull();
    expect(screen.getByTestId("network-saved")).toBeInTheDocument();
  });

  it("refuses an address that is not TURN or STUN", async () => {
    const { engine, user } = renderApp(<NetworkSettings />);
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    await user.type(screen.getByLabelText("TURN server URL"), "https://turn.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error")).toHaveTextContent("is not a TURN or STUN address");
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });

  // The device record's copy and a new device's grant hold 2,048 characters: past them, adding a device always failed.
  it("takes addresses as long as the device record holds, and asks for shorter ones past it, in the app's language", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    engine.on("updateSettings", () => undefined);
    const base = "turn:t.example.org:3478, turn:";
    const urls = (length: number) => base + "a".repeat(length - base.length - ".example.org".length) + ".example.org";
    const field = screen.getByLabelText("URL do servidor TURN");
    await user.click(field);
    await user.paste(urls(2049));
    await user.type(screen.getByLabelText("Usuário TURN"), "ghost");
    await user.type(screen.getByLabelText("Credencial TURN"), "c");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.getByTestId("network-error").textContent).toBe("Use um endereço de servidor TURN mais curto");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveFocus();
    expect(engine.callsTo("updateSettings")).toEqual([]);
    await user.clear(field);
    await user.paste(urls(2048));
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { iceServers: [{ urls: urls(2048), username: "ghost", credential: "c" }] } });
  });

  it("a longer address saved before is taken again with a new credential", async () => {
    const urls = `turn:${"a".repeat(2100)}.example.org:3478`;
    fakeEngine.setState({ transport, settings: { relays: RELAYS, iceServers: [{ urls, username: "ghost", credential: "c" }] } } as never);
    const { engine, user } = renderApp(<NetworkSettings />);
    engine.on("updateSettings", () => undefined);
    await user.type(screen.getByLabelText("TURN credential"), "2");
    await user.click(screen.getByTestId("network-save"));
    expect(screen.queryByTestId("network-error")).toBeNull();
    expect(engine.callsTo("updateSettings").slice(-1)[0]).toMatchObject({ settings: { iceServers: [{ urls, username: "ghost", credential: "c2" }] } });
  });

  it("a server restored from a backup asks for its credential again", async () => {
    // The fields load once, from the settings the engine has when Settings opens.
    fakeEngine.setState({ transport, settings: { relays: RELAYS, iceServers: [{ urls: "turn:turn.example.org:3478", username: "ghost" }] } } as never);
    const { user } = renderApp(<NetworkSettings />);
    const field = screen.getByTestId("network-turn-field");
    expect(field).toHaveTextContent("Enter the credential again: backups leave it out.");
    expect(screen.getByLabelText("TURN server URL")).toHaveValue("turn:turn.example.org:3478");
    await user.type(screen.getByLabelText("TURN credential"), "x");
    expect(field).not.toHaveTextContent("Enter the credential again");
    expect(field).toHaveTextContent("Used only when a direct connection fails.");
  });
});

describe("Settings, Network: addresses in a right-to-left language", () => {
  it("reads every relay and server address left to right, so a wrapped Iroh relay keeps its trailing slash at the end", () => {
    const iroh = ["https://use1-1.relay.n0.iroh.link/"];
    const { engine } = renderApp(<NetworkSettings />, { language: "ar" });
    act(() => engine.update({ transport: { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS, iroh: { relays: iroh, defaults: iroh } }, settings: { relays: RELAYS } }));
    const addresses = [
      screen.getByTestId("network-relays"), screen.getByTestId("network-iroh-relays"), screen.getByTestId("network-hyperdht-relay"),
      screen.getByTestId("network-push-relay"), screen.getByLabelText(arNetwork.turnUrl), screen.getByLabelText(arNetwork.turnUsername),
    ];
    for (const field of addresses) expect(field).toHaveAttribute("dir", "ltr");
  });
});

describe("Settings, Network: a refused field is said in the page's language, under it, and gets the focus", () => {
  const transport = { protocol: "Pkarr relays (HTTP) → Mainline DHT (BEP44)", relays: RELAYS };
  /** Every field of the page a refusal can be about, so a test can say none but the refused ones is marked. */
  const fields = () => [
    screen.getByTestId("network-relays"), screen.getByTestId("network-hyperdht-relay"), screen.getByTestId("network-push-relay"),
    document.getElementById("network-turn-url")!, document.getElementById("network-turn-username")!, document.getElementById("network-turn-credential")!,
  ];
  const marked = () => fields().filter((field) => field.getAttribute("aria-invalid") === "true").map((field) => field.id);

  it("ar: a HyperDHT relay that is not wss:// and a push relay with a login in it, each under its own field", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "ar" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    const hyperdht = screen.getByTestId("network-hyperdht-relay");
    const push = screen.getByTestId("network-push-relay");
    await user.type(hyperdht, "http://relay.example.org");
    await user.type(push, "https://me:secret@push.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(engine.callsTo("updateSettings")).toEqual([]);
    // Not "Use a wss:// relay address" in an Arabic page.
    expect(hyperdht).toHaveAccessibleDescription("استخدم \u2066wss://\u2069 في عنوان المرحّل");
    expect(push).toHaveAccessibleDescription("أزِل اسم المستخدم وكلمة المرور من العنوان");
    expect(marked()).toEqual(["network-hyperdht-relay", "network-push-relay"]);
    // The error sits right under the field that points at it.
    const said = document.getElementById(hyperdht.getAttribute("aria-describedby")!)!;
    expect(said.previousElementSibling).toBe(hyperdht);
    // The first field refused, in page order, has the focus: not Save.
    expect(hyperdht).toHaveFocus();
    // Mended, the field is no longer marked; the next Save goes to what is still wrong.
    await user.clear(hyperdht);
    await user.type(hyperdht, "wss://relay.example.org");
    expect(hyperdht).not.toHaveAttribute("aria-invalid");
    expect(hyperdht).not.toHaveAttribute("aria-describedby");
    await user.click(screen.getByTestId("network-save"));
    expect(marked()).toEqual(["network-push-relay"]);
    expect(push).toHaveFocus();
  });

  it("pt: an address that is not one, in either relay field, says which scheme it takes", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    const hyperdht = screen.getByTestId("network-hyperdht-relay");
    const push = screen.getByTestId("network-push-relay");
    await user.type(hyperdht, "relay.example.org");
    await user.type(push, "push.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(hyperdht).toHaveAccessibleDescription("Informe um endereço de relay (wss://…)");
    expect(push).toHaveAccessibleDescription("Informe um endereço de relay (https://…)");
    expect(marked()).toEqual(["network-hyperdht-relay", "network-push-relay"]);
    expect(hyperdht).toHaveFocus();
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });

  it("ar: a TURN address that is not TURN or STUN, and then the missing credential, each on its own field", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "ar" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    const url = screen.getByLabelText(arNetwork.turnUrl);
    await user.type(url, "https://turn.example.org");
    await user.click(screen.getByTestId("network-save"));
    expect(url).toHaveAccessibleDescription("ليس عنوان TURN أو STUN (مثل \u2066turn:host:port\u2069): \u2066https://turn.example.org\u2069");
    expect(marked()).toEqual(["network-turn-url"]);
    expect(url).toHaveFocus();
    await user.clear(url);
    await user.type(url, "turn:turn.example.org:3478");
    await user.type(screen.getByLabelText(arNetwork.turnUsername), "ghost");
    await user.click(screen.getByTestId("network-save"));
    const credential = screen.getByLabelText(arNetwork.turnCredential);
    expect(credential).toHaveAccessibleDescription("يحتاج خادم TURN إلى اسم المستخدم وبيانات الاعتماد");
    expect(marked()).toEqual(["network-turn-credential"]);
    expect(credential).toHaveFocus();
    expect(engine.callsTo("updateSettings")).toEqual([]);
  });

  it("an engine refusal of an empty Pkarr list marks that list; one about no field stays by Save, and moves no focus", async () => {
    const { engine, user } = renderApp(<NetworkSettings />, { language: "pt" });
    act(() => engine.update({ transport, settings: { relays: RELAYS } }));
    let refusal = "Enter at least one relay address (https://…)";
    engine.on("updateSettings", () => { throw new Error(refusal); });
    const relays = screen.getByTestId("network-relays");
    await user.clear(relays);
    await user.click(screen.getByTestId("network-save"));
    expect(relays).toHaveAccessibleDescription("Informe pelo menos um endereço de relay");
    expect(marked()).toEqual(["network-relays"]);
    expect(relays).toHaveFocus();
    refusal = "The relays did not answer";
    await user.click(screen.getByTestId("network-save"));
    expect(marked()).toEqual([]);
    expect(screen.getByTestId("network-error")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("network-save")).toHaveFocus();
  });
});
