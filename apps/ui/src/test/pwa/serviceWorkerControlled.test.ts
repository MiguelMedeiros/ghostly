// covers: app.pwa.offline
import { afterEach, expect, it } from "vitest";
import { controlledByServiceWorker } from "../../../../web/src/pwa/serviceWorker";

// The web entry asks this at its first line (for the start-up times). Some privacy modes and sandboxed frames throw
// on reading `navigator.serviceWorker`; the entry must still run, so the answer is "not controlled", never a throw.

const own = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext");

function swIs(get: () => unknown): void {
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, get });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
}

afterEach(() => {
  if (own) Object.defineProperty(navigator, "serviceWorker", own);
  else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  if (secure) Object.defineProperty(window, "isSecureContext", secure);
  else delete (window as unknown as Record<string, unknown>).isSecureContext;
});

it("says not controlled, without throwing, when reading navigator.serviceWorker throws", () => {
  swIs(() => { throw new DOMException("The operation is insecure.", "SecurityError"); });
  expect(() => controlledByServiceWorker()).not.toThrow();
  expect(controlledByServiceWorker()).toBe(false);
});

it("says not controlled when reading the controller throws", () => {
  swIs(() => ({ get controller() { throw new Error("no"); } }));
  expect(controlledByServiceWorker()).toBe(false);
});

it("says controlled when a worker controls the page, and not when none does", () => {
  swIs(() => ({ controller: {} }));
  expect(controlledByServiceWorker()).toBe(true);
  swIs(() => ({ controller: null }));
  expect(controlledByServiceWorker()).toBe(false);
});
