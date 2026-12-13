import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import { ChatAppPanel, ChatAppResume } from "../../components/apps/ChatAppPanel";
import { MOBILE_QUERY } from "../../hooks/useIsMobile";
import { PHONE_HEADER_QUERY } from "../../hooks/usePhoneHeader";
import { nameInChat } from "../../lib/apps/nameInChat";
import type { AppOpener } from "../../lib/apps/open";
import { updateChatApp } from "../../lib/apps/running";
import { webOpener } from "../../lib/apps/webOpener";
import type { AppsPlatform } from "../../lib/platform";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.accessibility, apps.view

vi.mock("../../lib/apps/runnerCheck", () => ({
  runnerAvailable: vi.fn(async () => true),
  runnerPolicy: vi.fn(async () => true),
  forgetRunnerCheck: () => {},
  isRunnerPolicy: () => true,
}));
vi.mock("../../lib/apps/broker", async (actual) => ({
  ...(await actual<typeof import("../../lib/apps/broker")>()),
  startApp: ({ container, launch, onStop }: { container: HTMLElement; launch: { title: string }; onStop?: (reason: string) => void }) => {
    const frame = document.createElement("div") as unknown as HTMLIFrameElement;
    frame.title = launch.title;
    container.appendChild(frame);
    return { frame, phase: "running", stop: () => { frame.remove(); onStop?.("stopped"); } };
  },
}));

const panelCss = readFileSync(join(fileURLToPath(import.meta.url), "../../../components/apps/chat-app-panel.css"), "utf8");
const indexCss = readFileSync(join(fileURLToPath(import.meta.url), "../../../index.css"), "utf8");

const REF = "yz7moxucbd4u8aqtk5ir8khn4emft7zskr7qo7x876ntwxfiegoo/chess";
const host = {
  runnerUrl: "/app-frame.html",
  entry: async () => ({ ref: REF, digest: "d1", version: "1.2.0", title: "Chess", permissions: ["chat"], entry: "<!doctype html>" }),
} as unknown as AppsPlatform;

const ana = (): LinkView => linkView({
  id: "link-phone-panel",
  peerPubKeyZ32: "peer",
  profile: "paired-chat/1",
  peerNick: "Ana",
  pairing: { status: "ready", transport: "iroh/1" } as LinkView["pairing"],
  dataLink: "open",
  peerOnline: true,
});

function landscapePhone667x375() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === MOBILE_QUERY || query === "(pointer: coarse)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  expect(window.matchMedia(MOBILE_QUERY).matches).toBe(true);
  expect(window.matchMedia(PHONE_HEADER_QUERY).matches).toBe(false);
}

let open: AppOpener;
beforeEach(() => {
  open = webOpener({ apps: () => host, nameIn: nameInChat, closeLabel: () => "Close" });
});

describe("chat Mini-App panel phone safe areas and 44 px tap targets", () => {
  it("pads .chat-app-panel above the home indicator and clears that bottom inset when the keyboard is up", () => {
    expect(panelCss).toMatch(/\.chat-app-panel\s*\{[^}]*padding-bottom:\s*env\(safe-area-inset-bottom\)/);
    const mobilePanel = panelCss.match(/@media\s*\(max-width:\s*767px\)\s*\{\s*\.chat-app-panel\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(mobilePanel).toMatch(/padding-left:\s*env\(safe-area-inset-left\)/);
    expect(mobilePanel).toMatch(/padding-right:\s*env\(safe-area-inset-right\)/);

    const kbMobile = indexCss.match(/html\[data-keyboard="true"\]\s+\.chat-app-panel\s*\{([^}]*)\}/g)?.join("\n") ?? "";
    expect(kbMobile).toMatch(/bottom:\s*calc\(100%\s*-\s*var\(--app-height,\s*100%\)\)/);
    expect(kbMobile).toMatch(/padding-bottom:\s*0\b/);
  });

  it("keeps Back, Connection, Close in 44 x 44 px (never rem) on a 667x375 landscape phone and gives Back-to-app a 44 px minimum height", async () => {
    landscapePhone667x375();
    renderApp(
      <div className="chat-pane">
        <div className="chat-column">
          <ChatAppResume linkId="link-phone-panel" />
          <textarea aria-label="Message" />
        </div>
        <ChatAppPanel linkId="link-phone-panel" sessionId="s-phone" contact={{ name: "Ana", named: true }} peerKey="peer" />
      </div>,
    );
    act(() => fakeEngine.update({ links: [ana()] }));
    await act(() => open(REF, "link-phone-panel"));

    const app = screen.getByTestId("mini-app");
    const back = within(app).getByTestId("mini-app-back");
    const conn = within(app).getByTestId("app-connection-options");
    const close = within(app).getByTestId("mini-app-close");

    expect(back).toHaveClass("w-[44px]", "h-[44px]", "tap-target");
    expect(back).not.toHaveClass("w-11", "h-11");
    expect(conn).toHaveClass("w-[44px]", "h-[44px]");
    expect(close).toHaveClass("w-[44px]", "h-[44px]");
    expect(close).not.toHaveClass("w-11", "h-11");

    act(() => updateChatApp("link-phone-panel", { shown: false }));
    const resume = screen.getByTestId("mini-app-resume");
    expect(resume).toHaveClass("min-h-11", "chat-banner");
    expect(indexCss).toMatch(/@media\s*\(pointer:\s*coarse\)\s+and\s+\(max-height:\s*500px\)[\s\S]*?html\[data-keyboard="true"\]\s+\.chat-banner\s*\{\s*display:\s*none;\s*\}/);
  });
});
