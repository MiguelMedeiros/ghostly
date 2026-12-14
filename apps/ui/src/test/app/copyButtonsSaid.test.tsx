import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentity, encodeGroupEntryLink } from "@ghostly/core";
import type { CompanionStatusView, GroupMemberView } from "@ghostly/browser/shared/types";
import { GroupLinkPanel } from "../../components/GroupLinkPanel";
import { PayExternally } from "../../components/PayExternally";
import { CompanionSyncSection } from "../../components/devices/CompanionSyncSection";
import { CopyButton } from "../../components/rich/CopyButton";
import { Chat } from "../../pages/Chat";
import * as shareLink from "../../lib/shareLink";
import { saveSession } from "../../lib/storage";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.rich.code, payments.external, groups.link.enable, devices.companion.app

/**
 * Copy buttons that showed Copied on their own label alone: a screen reader does not say a focused button's new label,
 * so each says it in a status kept beside it (ui/CopiedStatus.tsx), and Not copied when the clipboard refused.
 */

vi.mock("../../lib/sounds", () => ({ playSound: vi.fn(() => () => {}), startRinging: vi.fn(() => () => {}), installAudioGestures: () => () => {}, warmSound: () => {} }));

const clipboard = (writeText: unknown) => Object.defineProperty(navigator, "clipboard", { value: { writeText, readText: async () => "" }, configurable: true });
const refused = () => vi.fn(async () => { throw new DOMException("Denied", "NotAllowedError"); });
const saved = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  vi.restoreAllMocks();
  if (saved) Object.defineProperty(navigator, "clipboard", saved);
  delete (document as { execCommand?: unknown }).execCommand;
  fakeEngine.reset?.();
});

/** What the page's statuses say, all of them. */
const said = () => screen.queryAllByRole("status").map(status => status.textContent ?? "").filter(Boolean);

describe("Copy says what it did to a screen reader", () => {
  it("a code block's Copy says Copied, again on a second click, and Not copied when refused", async () => {
    const copy = vi.spyOn(shareLink, "copyMessageText").mockResolvedValue();
    const { user } = renderApp(<CopyButton text="npm ci" testId="c" />);
    expect(screen.getAllByRole("status")).not.toHaveLength(0);
    await user.click(screen.getByTestId("c"));
    await waitFor(() => expect(said()).toContain("Copied!"));
    act(() => screen.getByTestId("c").click());
    expect(said()).not.toContain("Copied!");
    await waitFor(() => expect(said()).toContain("Copied!"));
    copy.mockRejectedValue(new Error("refused"));
    await user.click(screen.getByTestId("c"));
    await waitFor(() => expect(said()).toContain("Not copied"));
  });

  it("pay externally says Copied, and that the wallet is being checked after I paid", async () => {
    const { user } = renderApp(<PayExternally uri="bitcoin:bc1qtest" value="bc1qtest" testId="pay" onPaid={async () => {}} />);
    clipboard(vi.fn(async () => {}));
    await user.click(screen.getByTestId("pay-copy"));
    await waitFor(() => expect(said()).toContain("Copied!"));
    await user.click(screen.getByTestId("pay-paid"));
    await waitFor(() => expect(said().join(" ")).toContain("is being checked"));
  });

  it("a group's link says Copied and Shared", async () => {
    vi.spyOn(shareLink, "copySecret").mockResolvedValue();
    const share = vi.spyOn(shareLink, "shareLink").mockResolvedValue("shared");
    const me: GroupMemberView = { key: "me".padEnd(52, "y"), role: "admin", me: true, online: true, missing: 0 };
    const id = "AbCdEfGhIjKlMnOpQrStUv";
    const group = groupView({ id, status: "active", epoch: 1, isAdmin: true, members: [me], entryLink: encodeGroupEntryLink({ g: id, host: createIdentity().pubKeyZ32 }) });
    const { user } = renderApp(<GroupLinkPanel group={group} />);
    await user.click(screen.getByTestId("group-link-copy"));
    await waitFor(() => expect(said()).toContain("Copied"));
    await user.click(screen.getByTestId("group-link-share"));
    expect(share).toHaveBeenCalled();
    await waitFor(() => expect(said()).toContain("Shared"));
  });

  it("companion sync's CLI command says Copied, and Not copied when refused rather than nothing", async () => {
    const copy = vi.spyOn(shareLink, "copyText").mockResolvedValue();
    const key = "D".repeat(43);
    fakeEngine.on("deviceSet", () => ({ state: "single", devices: [] })).on("deviceHandoffView", () => null);
    fakeEngine.on("companionStatus", () => ({
      enabled: true, running: true, role: "client", deviceId: "c".repeat(52), deviceKey: key, deviceSetSecret: "<hidden>", pairingCode: null,
      cliEnrollCommand: `ghostly companion on --device 'client:${key}:App'`, scopes: {}, scopeCounts: {}, bufferedDeltas: 0, readCursors: {}, companions: [], devices: [],
    }) as CompanionStatusView);
    const { user } = renderApp(<CompanionSyncSection />);
    await user.click(await screen.findByTestId("companion-copy-cli"));
    await waitFor(() => expect(said()).toContain("Copied!"));
    copy.mockRejectedValue(new Error("refused"));
    await user.click(screen.getByTestId("companion-copy-cli"));
    await waitFor(() => expect(said()).toContain("Not copied"));
    expect(screen.getByTestId("companion-copy-cli")).toHaveTextContent("Not copied");
  });

  it("a chat's Tech Info keys say Copied once copied, and Not copied, never Copied, when the clipboard refuses", async () => {
    const peer = "peer".padEnd(52, "p");
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: peer, encKeyB64: "a2V5", label: "Cérebro (Mac)", messages: [], createdAt: 1_700_000_000_000 });
    const { user, engine } = renderApp(<Chat sessionId="chat-1" visible onCallChange={() => {}} callLayer={null} />);
    engine.on("ensureLink", () => ({ linkId: "link-1" })).on("setActiveLink", () => undefined).on("sendMessage", () => ({ error: null }));
    engine.update({ links: [linkView({ peerPubKeyZ32: peer, profile: "paired-chat/1", pairing: { status: "ready" } } as never)] });
    await user.click(await screen.findByTestId("chat-options"));
    await user.click(screen.getByTestId("chat-tech-info"));
    const dialog = screen.getAllByRole("dialog").find(element => element.getAttribute("aria-modal") === "true")!;
    const key = within(dialog).getByRole("button", { name: peer });
    clipboard(refused());
    Object.defineProperty(document, "execCommand", { value: () => false, configurable: true });
    await user.click(key);
    await waitFor(() => expect(within(dialog).getAllByRole("status").map(status => status.textContent)).toContain("Not copied"));
    expect(key).toHaveTextContent("Not copied");
    clipboard(vi.fn(async () => {}));
    await user.click(key);
    await waitFor(() => expect(within(dialog).getAllByRole("status").map(status => status.textContent)).toContain("Copied!"));
  });
});
