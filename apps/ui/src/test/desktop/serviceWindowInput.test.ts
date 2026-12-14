import { describe, expect, it, vi } from "vitest";

// covers: services.desktop-viewer

const listeners = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => unknown>());
// One module stands for @tauri-apps/api/core and /event (`tauriAliases`): `listen` is here too.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
  listen: async (name: string, handler: (event: { payload: unknown }) => unknown) => {
    listeners.set(name, handler);
    return () => {};
  },
  getIdentifier: async () => "app.ghostly.chat",
  convertFileSrc: (path: string) => path,
  Channel: class {},
}));
vi.mock("@ghostly/browser/inPageHost", () => ({ createInPageHost: (options: unknown) => options }));

import { createDesktopHost } from "../../desktop/host";
import { onAppInput } from "../../lib/apps/open";

/*
 * A Desktop viewer window shows a contact's app in a window of its own: the person's taps and keys there go to the
 * contact's page, never to the Ghostly window. Rust hears them from the system and says so (`ghostly-svc-input`), and
 * the lock screen counts them as it counts input in an app, or it would lock the person out mid-use and close the window.
 */
describe("a Desktop viewer window the person is using", () => {
  it("counts the input Rust heard there as activity for the lock screen", async () => {
    let inputs = 0;
    const stop = onAppInput(() => { inputs += 1; });
    createDesktopHost("1.2.0");
    await vi.waitFor(() => expect(listeners.has("ghostly-svc-input")).toBe(true));
    await listeners.get("ghostly-svc-input")!({ payload: null });
    await listeners.get("ghostly-svc-input")!({ payload: null });
    expect(inputs).toBe(2);
    stop();
  });
});
