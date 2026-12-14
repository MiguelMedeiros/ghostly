import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserPlatformHost } from "@ghostly/browser/platform/adapter";
import { Root } from "../../Root";
import { desktopPlatformHost } from "../../desktop/platformHost";
import { useBackgroundPoller } from "../../hooks/useBackgroundPoller";
import { useChat } from "../../hooks/useChat";
import { createKeypair } from "../../lib/pkarr";
import { generateEncryptionKey } from "../../lib/crypto";
import { servicesPlatform } from "../../lib/platform";
import {
  UNREGISTERED_PLATFORM_HOST_ERROR,
  assertPlatformHostRegistered,
  createMockPlatformHost,
  defaultUiPlatformHost,
  getPlatformHost,
  isPlatformHostRegistered,
  registerPlatformHost,
  resetPlatformHost,
  type PlatformBridge,
  type UiPlatformAdapter,
} from "../../lib/platformHost";
import { updatePlatform } from "../../lib/updates";

// guards: #1864

describe("PlatformHost explicit dependency injection", () => {
  afterEach(() => {
    registerPlatformHost(browserPlatformHost);
  });

  it("verifies defaultUiPlatformHost, createMockPlatformHost, browserPlatformHost, and desktopPlatformHost satisfy UiPlatformAdapter", () => {
    const adapters: readonly UiPlatformAdapter[] = [
      defaultUiPlatformHost,
      createMockPlatformHost(),
      browserPlatformHost,
      desktopPlatformHost,
    ];
    const bridges: readonly PlatformBridge[] = adapters;
    expect(bridges.map((a) => a.name)).toEqual(["unconfigured", "mock", "browser-peer", "desktop"]);
    expect(browserPlatformHost.services).not.toBeNull();
    expect(desktopPlatformHost.services).toBe(browserPlatformHost.services);
    expect(desktopPlatformHost.updates).toBe(browserPlatformHost.updates);
  });

  it("fails closed with the runtime boot guard when no PlatformHost is registered", async () => {
    resetPlatformHost();
    expect(isPlatformHostRegistered()).toBe(false);
    expect(servicesPlatform).toBeNull();
    expect(updatePlatform).toBeNull();
    expect(() => assertPlatformHostRegistered()).toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);
    expect(() => useChat(null)).toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);
    expect(() => useBackgroundPoller(null)).toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);
    await expect(createKeypair()).rejects.toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);
    await expect(generateEncryptionKey()).rejects.toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => render(<Root />)).toThrow(UNREGISTERED_PLATFORM_HOST_ERROR);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("updates ES module live bindings and delegates hooks and helpers when registerPlatformHost is called", async () => {
    const customUpdates = {
      downloadUrl: "https://example.org/download",
      check: async () => null,
      install: async () => {},
    };
    const mock = createMockPlatformHost({
      name: "unit-test",
      updates: customUpdates,
      pkarr: {
        createKeypair: async () => ({ seedB64: "seed-1", pubKeyZ32: "pub-1" }),
        getPublicKeyFromSeed: async () => "pub-1",
        publishMessages: async () => 1,
        resolveMessages: async () => null,
      },
    });
    registerPlatformHost(mock);

    expect(isPlatformHostRegistered()).toBe(true);
    expect(getPlatformHost()).toBe(mock);
    expect(servicesPlatform).toBeNull();
    expect(updatePlatform).toBe(customUpdates);
    expect(await createKeypair()).toEqual({ seedB64: "seed-1", pubKeyZ32: "pub-1" });
    const bytes = new Uint8Array([1, 2, 3]);
    const encoded = await mock.crypto.toBase64Url(bytes);
    expect(Array.from(mock.crypto.fromBase64Url(encoded))).toEqual([1, 2, 3]);
  });
});
