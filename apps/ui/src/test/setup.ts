import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { resetGifSearch } from "../lib/gifSearch";
import { resetUnseenSats } from "../hooks/useUnseenSats";
import { forgetPictures } from "../lib/pictureReads";
import { forgetVoicePlayed } from "../lib/voicePlayback";
import { forgetKeptEdits } from "../lib/keptEdits";
import { forgetKeptReplies } from "../lib/keptReplies";
import { resetSessionHydration } from "../lib/sessionHydration";
import { fakeEngine, installFakeEngine, registerDeferredTestPlatformHost } from "./fakeEngine";
import type { Language } from "../lib/settings";
import { loadLocale } from "../locales";
import { loadIdentityProviders } from "@ghostly/browser/proofs/load";

// Every language, as an app reading in it has loaded its own: a test renders in any of them at once. The list is
// written out (test/i18n/locales.ts reads each of the settings' languages from here, so one missing fails there): importing lib/settings here would load lib/profiles
// before a test file's mocks of what it imports are in place.
const LANGUAGES: Language[] = ["en", "pt", "es", "fr", "it", "zh", "ja", "ar"];
await Promise.all(LANGUAGES.map(loadLocale));
// The identity proof providers, as an app that has drawn something about identities has loaded them.
await loadIdentityProviders();

// The web app's session sync (started by the sidebar) keeps localStorage and the peer in step on every state push:
// it would call the fake engine behind the test's back for the rest of the file. A test about it can unmock it.
vi.mock("@ghostly/browser/platform/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@ghostly/browser/platform/sync")>()),
  startSessionSync: () => {},
}));

registerDeferredTestPlatformHost();
beforeAll(installFakeEngine);

// What a test file leaves ticking stops with it. The real sync (in the files that unmock it) reconciles every 5 s for
// as long as the page lives, and here the page is the file: a tick after its environment is gone (no localStorage), on
// a runner still busy with the worker, failed the whole run.
const intervals = new Set<ReturnType<typeof setInterval>>();
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const id = realSetInterval(...args);
  intervals.add(id);
  return id;
}) as typeof setInterval;
afterAll(() => {
  for (const id of intervals) clearInterval(id);
  intervals.clear();
});

// No test reaches the Internet Archive. GifCities limits requests per IP (with a 200 HTML page), and our own test runs
// share the IPs people use: a test that opens the GIF panel mocks fetch (`gifCities` in chat/composer.test.tsx). One
// that forgets is refused here, and fails after it, rather than asking the real GifCities or the Wayback Machine.
const archiveAsked: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (/^https?:\/\/([^/?#]*\.)?archive\.org([/:?#]|$)/i.test(url)) {
    archiveAsked.push(url);
    return Promise.reject(new TypeError(`${url}: tests must not reach the Internet Archive; mock fetch`));
  }
  return realFetch(input, init);
}) as typeof fetch;

beforeEach(() => {
  // Settings, the chosen payment card and the rest of what the UI keeps live in this origin's storage.
  localStorage.clear();
  sessionStorage.clear();
  // GIF answers and the rate-limit wait are kept for the app session: each test starts a session of its own.
  resetGifSearch();
  // What the wallet icon marks as new is kept for the app session, like the GIF answers.
  resetUnseenSats();
  // So are the pictures a chat read.
  forgetPictures();
  // And the voice messages it played, read once from the storage just cleared.
  forgetVoicePlayed();
  // And the edits left open in a chat's composer (lib/keptEdits.ts), kept for the app session.
  forgetKeptEdits();
  // And the replies (lib/keptReplies.ts).
  forgetKeptReplies();
  resetSessionHydration();
  delete document.documentElement.dataset.reduceMotion;
  document.documentElement.removeAttribute("lang");
  document.documentElement.removeAttribute("dir");
  fakeEngine.reset();
});

afterEach(async () => {
  cleanup();
  // A voice message left playing as its bubble went is held by the app, and each message keeps where it stopped: not
  // into the next test. Imported here, after the test file's mocks are in place.
  (await import("../lib/nowPlaying")).resetNowPlaying();
  const asked = archiveAsked.splice(0);
  expect(asked, "requests that would have reached the Internet Archive").toEqual([]);
});
