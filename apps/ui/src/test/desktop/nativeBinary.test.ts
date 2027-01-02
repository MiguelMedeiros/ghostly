import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BoundChannel } from "@ghostly/core";

// covers: files.large.binary, transport.hyperdht

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), channels: [] as { onmessage: ((event: unknown) => void) | null }[] }));
vi.mock("@tauri-apps/api/core", () => ({
  getIdentifier: async () => "tools.ghostly.app",
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class { onmessage: ((event: unknown) => void) | null = null; constructor() { tauri.channels.push(this); } },
}));
const touchOnly = vi.hoisted(() => ({ android: false }));
vi.mock("../../lib/touchOnly", async (actual) => ({ ...await actual<object>(), androidApp: () => touchOnly.android }));

import { createHyperEndpoint, createIrohEndpoint } from "../../desktop/nativeTransports";

/** A contact's connection, as Rust opens it on the page. */
async function incoming(create: typeof createHyperEndpoint) {
  const endpoint = await create("c2VlZA");
  const connections: BoundChannel[] = [];
  endpoint.onConnection = (bound) => connections.push(bound);
  tauri.channels[0].onmessage!({ type: "open", id: 7, binding: { transport: "hyperdht/1", context: "aa", identities: [] }, incoming: true });
  const { channel } = connections[0];
  const heard: (string | Uint8Array)[] = [];
  channel.onMessage = (data) => heard.push(data);
  return { channel, heard };
}

describe("the Desktop's native channels and binary messages", () => {
  beforeEach(() => {
    tauri.channels.length = 0;
    touchOnly.android = false;
    tauri.invoke.mockReset();
    tauri.invoke.mockImplementation(async (command: string) => command.endsWith("_start") ? { id: 1, descriptor: { publicKey: "ab".repeat(32) } } : null);
  });

  it("HyperDHT's carries them: a binary message goes to Rust as raw bytes and comes back as one", async () => {
    const { channel, heard } = await incoming(createHyperEndpoint);
    expect(channel.binary).toBe(true);
    const sent = new Uint8Array([0x04, 0, 255, 10]);
    channel.send(sent);
    // The page's own buffer may be used again once `send` returned: Rust gets the bytes as they were then.
    sent.fill(0);
    channel.send("{\"t\":\"ping\"}");
    await vi.waitFor(() => expect(sends("paired_hyperdht_send")).toEqual([
      [new Uint8Array([0x04, 0, 255, 10]), { headers: { "x-frame": "{\"endpointId\":1,\"connectionId\":7,\"seq\":1}" } }],
      [{ endpointId: 1, connectionId: 7, seq: 2, text: "{\"t\":\"ping\"}" }, undefined],
    ]));
    tauri.channels[0].onmessage!(raw(7, [0x04, 0, 255, 10]));
    tauri.channels[0].onmessage!({ type: "frame", id: 7, text: "hello" });
    expect(heard).toEqual([new Uint8Array([0x04, 0, 255, 10]), "hello"]);
  });

  it("HyperDHT's counts a frame until Rust queued it, and holds a file back only while the runtime says its socket is full", async () => {
    // Rust answers a send once it queued it for the runtime; here, when the test lets it.
    const answers: (() => void)[] = [];
    tauri.invoke.mockImplementation((command: string) => {
      if (command.endsWith("_start")) return Promise.resolve({ id: 1, descriptor: { publicKey: "ab".repeat(32) } });
      if (command === "paired_hyperdht_send") return new Promise<null>((resolve) => answers.push(() => resolve(null)));
      return Promise.resolve(null);
    });
    const { channel } = await incoming(createHyperEndpoint);
    const frame = new Uint8Array(16 * 1024);
    for (let i = 0; i < 6; i++) channel.send(frame);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(channel.bufferedAmount).toBe(6 * frame.length);
    // Each answer frees its frame: the runtime says nothing for a frame that found room, as a word back for each
    // cost a file about a fifth of its speed.
    while (channel.bufferedAmount > 0) { answers.shift()?.(); await new Promise((resolve) => setTimeout(resolve, 0)); }
    await channel.drained();
    // The runtime's socket is full: a file's quarter of the budget counts until it has room, and a message still fits.
    const event = tauri.channels[0].onmessage!;
    event({ type: "full", id: 7 });
    expect(channel.bufferedAmount).toBe(channel.sendBudget! / 4);
    let room = false;
    void channel.drained().then(() => { room = true; });
    channel.send("{\"t\":\"ping\"}");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(room).toBe(false);
    event({ type: "room", id: 7 });
    await vi.waitFor(() => expect(room).toBe(true));
    expect(channel.bufferedAmount).toBe(0);
    // A frame the runtime could not send closes the channel, as a refused send did.
    let closed = false;
    channel.onClose = () => { closed = true; };
    event({ type: "full", id: 7 });
    event({ type: "unsent", id: 7, seq: 7, message: "Native channel is closed" });
    expect(closed).toBe(true);
    expect(channel.bufferedAmount).toBe(0);
  });

  it("Iroh's carries them too: a file between two Desktops goes as its bytes, not as base64 text in JSON", async () => {
    const { channel, heard } = await incoming(createIrohEndpoint);
    expect(channel.binary).toBe(true);
    channel.send(new Uint8Array([0x04, 0, 255, 10]));
    channel.send("{\"t\":\"ping\"}");
    await vi.waitFor(() => expect(sends("paired_native_send")).toEqual([
      [new Uint8Array([0x04, 0, 255, 10]), { headers: { "x-frame": "{\"endpointId\":1,\"connectionId\":7}" } }],
      [{ endpointId: 1, connectionId: 7, text: "{\"t\":\"ping\"}" }, undefined],
    ]));
    tauri.channels[0].onmessage!(raw(7, [0x04, 0, 255, 10]));
    tauri.channels[0].onmessage!({ type: "frame", id: 7, text: "hello" });
    // Another connection's frame is not this one's.
    tauri.channels[0].onmessage!(raw(8, [1]));
    expect(heard).toEqual([new Uint8Array([0x04, 0, 255, 10]), "hello"]);
  });

  it("Android's WebView sends no raw body: there a binary message goes and comes in base64, as before", async () => {
    touchOnly.android = true;
    const { channel, heard } = await incoming(createIrohEndpoint);
    channel.send(new Uint8Array([0x04, 0, 255, 10]));
    await vi.waitFor(() => expect(sends("paired_native_send")).toEqual([[{ endpointId: 1, connectionId: 7, bytes: "BAD/Cg==" }, undefined]]));
    tauri.channels[0].onmessage!({ type: "frame", id: 7, bytes: "BAD/Cg==" });
    expect(heard).toEqual([new Uint8Array([0x04, 0, 255, 10])]);
  });

  it("tells Rust the frames it took, every few or soon after the last, so Rust reads no further than the page takes", async () => {
    for (const [create, command] of [[createIrohEndpoint, "paired_native_took"], [createHyperEndpoint, "paired_hyperdht_took"]] as const) {
      // What an earlier connection took is told first, out of this count.
      await new Promise((resolve) => setTimeout(resolve, 50));
      tauri.channels.length = 0;
      tauri.invoke.mockClear();
      const { heard } = await incoming(create);
      const told = () => tauri.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
      const event = tauri.channels[0].onmessage!;
      // A raw binary message is a frame taken as a text one is.
      for (let i = 0; i < 5; i++) event(i % 2 ? raw(7, [i]) : { type: "frame", id: 7, text: `m${i}` });
      expect(heard).toHaveLength(5);
      expect(told()).toEqual([{ endpointId: 1, connectionId: 7, frames: 4 }]);
      // The one after the last four is told once no more come.
      await vi.waitFor(() => expect(told()).toEqual([{ endpointId: 1, connectionId: 7, frames: 4 }, { endpointId: 1, connectionId: 7, frames: 1 }]));
    }
  });
});

/** The sends of `command` that reached Rust: their arguments (or raw body) and options. */
const sends = (command: string) => tauri.invoke.mock.calls.filter(([name]) => name === command).map(([, args, options]) => [args, options]);

/** A binary message as Rust's channel hands it (`Message::Binary`): the connection's id in 8 bytes, then the bytes. */
function raw(id: number, bytes: number[]): ArrayBuffer {
  const body = new Uint8Array(8 + bytes.length);
  new DataView(body.buffer).setBigUint64(0, BigInt(id));
  body.set(bytes, 8);
  return body.buffer;
}
