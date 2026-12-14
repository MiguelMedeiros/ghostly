import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileBubble } from "../../components/FileBubble";
import { fileStatus, timeLeft } from "../../lib/fileStatus";
import { servicesPlatform, type FileTransferState } from "../../lib/platform";
import { loadLocale, translatorFor } from "../../locales";
import type { ChatFile } from "../../lib/types";
import { fakeEngine, linkView } from "../fakeEngine";
import { everythingOnScreen } from "../onScreen";
import { pngHead } from "../pngHead";
import { renderApp } from "../render";

// covers: files.large.offer, files.large.resume, files.size-label, files.large.resend, files.large.request, backup.light

const GB = 1024 ** 3;
// The root tsconfig has no Array.at.
const last = <T,>(list: T[]): T | undefined => list[list.length - 1];
const file = (patch: Partial<ChatFile> = {}): ChatFile => ({ id: "chat1-in-abc", name: "movie.mkv", size: 4.2 * GB, mime: "video/x-matroska", ...patch });
const show = (transfer: FileTransferState | null, patch: Partial<ChatFile> = {}) => {
  fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: transfer ? { [file(patch).id]: transfer } : {} });
  return renderApp(<FileBubble file={file(patch)} peerName="Ana" />);
};

beforeEach(() => {
  everythingOnScreen();
  vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(null);
  fakeEngine.on("fileAction", () => undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe("what a file's status line says", () => {
  const f = file();
  const t = (patch: Partial<FileTransferState>): FileTransferState => ({ state: "transferring", transferred: 0.62 * f.size, size: f.size, ...patch });
  it.each([
    ["moving, with speed and time left", t({ rate: 12 * 1024 ** 2 }), "62% of 4.2 GB · 12.0 MB/s · 2 min left"],
    ["moving, no speed yet", t({}), "62% of 4.2 GB"],
    ["no connection", t({ stage: "waiting" }), "Waiting for connection · 62% done"],
    ["no connection, nothing moved", t({ stage: "waiting", transferred: 0 }), "Waiting for connection · 4.2 GB"],
    ["sent, the contact decides", t({ stage: "asking", direction: "out", transferred: 0 }), "Waiting for \u2068Ana\u2069 to accept · 4.2 GB"],
    ["received, this person decides", t({ stage: "asking", direction: "in", transferred: 0 }), "4.2 GB · waiting for your answer"],
    // The contact answered busy, or it is held back here behind the contact's 256 unfinished files, never offered:
    // "Queued by Ana" named the contact for a wait that may be this side's.
    ["sent, waiting its turn", t({ stage: "queued", direction: "out" }), "Waiting its turn · 62% done"],
    ["sent, held back here before its offer", t({ stage: "queued", direction: "out", transferred: 0 }), "Waiting its turn · 0% done"],
    ["paused here", t({ stage: "paused", pausedBy: "me" }), "Paused · 62% of 4.2 GB"],
    ["paused by the contact", t({ stage: "paused", pausedBy: "peer" }), "Paused by \u2068Ana\u2069 · 62% of 4.2 GB"],
    ["held for a contact blocked here", t({ stage: "paused", direction: "in", blocked: true }), "You blocked this contact. Unblock them to receive it · 62% of 4.2 GB"],
    ["checking", t({ stage: "verifying" }), "Checking the file… 4.2 GB"],
    ["sent, arrived, the contact checks it", t({ stage: "verifying", direction: "out", transferred: f.size }), "Arrived, \u2068Ana\u2069 is checking it… 4.2 GB"],
    ["copying before the offer", t({ stage: "preparing" }), "Preparing… 62% of 4.2 GB"],
    ["declined", { state: "failed", transferred: 0, size: f.size, error: "Declined by your contact" } as FileTransferState, "Declined"],
    ["cancelled", { state: "failed", transferred: 0, size: f.size, error: "Cancelled by the sender" } as FileTransferState, "Cancelled"],
    ["broken off, arriving here", { state: "failed", direction: "in", transferred: 0, size: f.size, error: "Connection lost" } as FileTransferState, "Did not arrive"],
    ["broken off, sent from here", { state: "failed", direction: "out", transferred: 0, size: f.size, error: "Connection lost" } as FileTransferState, "Not sent"],
    ["stuck", t({ stalled: true, rate: 12 * 1024 ** 2 }), "Not moving · 62% of 4.2 GB"],
    ["stuck, no connection: the connection is the reason", t({ stalled: true, stage: "waiting" }), "Waiting for connection · 62% done"],
    ["a group's file, its holders busy", t({ stage: "waiting", direction: "in", wait: "busy" }), "Busy, trying again soon · 62% done"],
    ["a group's file, its holders busy, nothing here yet", t({ stage: "waiting", direction: "in", wait: "busy", transferred: 0 }), "Busy, trying again soon · 4.2 GB"],
    // agents#1672: its holders served all they can today; "trying again soon" was wrong for up to a day.
    ["a group's file whose holders served their day", t({ stage: "waiting", direction: "in", wait: "day", transferred: 0 }), "Shared all they can today, comes from another member or tomorrow · 4.2 GB"],
    ["a group's file that came damaged", t({ stage: "waiting", direction: "in", wait: "damaged", stalled: true, transferred: 0 }), "Arrived damaged · 4.2 GB"],
    ["a group's file nobody in reach has", t({ stage: "waiting", direction: "in", wait: "nobody", transferred: 0 }), "Waiting for connection · 4.2 GB"],
  ])("%s", (_, transfer, text) => {
    expect(fileStatus(f, transfer, "Ana", false).replace(/\u00a0/g, " ")).toBe(text);
  });
  it("a wrapped line never parts a size from its unit: \"26.0\" and \"MB\" stay on one line", () => {
    const zip = file({ size: 26 * 1024 ** 2 });
    expect(fileStatus(zip, t({ stage: "asking", direction: "out", transferred: 0, size: zip.size }), undefined, false)).toBe("Waiting for your contact to accept · 26.0\u00a0MB");
    expect(fileStatus(f, t({ rate: 12 * 1024 ** 2 }), "Ana", false)).toBe("62% of 4.2\u00a0GB · 12.0\u00a0MB/s · 2 min left");
    expect(fileStatus(zip, null, "Ana", false)).toBe("26.0\u00a0MB");
  });
  it("a contact with no name is \"your contact\", in lower case mid-sentence", () => {
    expect(fileStatus(f, t({ stage: "paused", pausedBy: "peer" }), undefined, false)).toBe("Paused by your contact · 62% of 4.2\u00a0GB");
    expect(fileStatus(f, t({ stage: "asking", direction: "out", transferred: 0 }), undefined, false)).toBe("Waiting for your contact to accept · 4.2\u00a0GB");
  });
  it("a speed says its \"per second\" in the app's language: \"/ث\" in Arabic, not an English \"/s\" after an Arabic unit", async () => {
    await loadLocale("ar");
    const ar = fileStatus(f, t({ rate: 12 * 1024 ** 2 }), "Ana", false, translatorFor("ar")).replace(/\u00a0/g, " ");
    expect(ar).toContain(" · 12.0 م.ب/ث · ");
    expect(ar).not.toMatch(/[a-z]/i);
    for (const language of ["pt", "fr", "ja"] as const) {
      await loadLocale(language);
      expect(fileStatus(f, t({ rate: 12 * 1024 ** 2 }), "Ana", false, translatorFor(language))).toMatch(/12[.,]0\u00a0\S+\/s/);
    }
  });
  it("time left reads in minutes and hours", () => {
    expect(timeLeft(30)).toBe("less than a minute left");
    expect(timeLeft(125 * 60)).toBe("2 h 5 min left");
    expect(timeLeft(Infinity)).toBe("");
  });
});

describe("FileBubble: files/3", () => {
  it("an offer asks the person, with the room here, and answers through the engine", async () => {
    show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB, room: 12 * GB });
    expect(screen.getByTestId("file-offer")).toHaveTextContent("Ana wants to send movie.mkv (4.2 GB).");
    expect(screen.getByTestId("file-room")).toHaveTextContent("12.0 GB left on this device");
    expect(screen.queryByTestId("file-progress")).toBeNull();
    fireEvent.click(screen.getByTestId("file-accept"));
    await waitFor(() => expect(fakeEngine.callsTo("fileAction")).toEqual([{ linkId: "chat1", fileId: "chat1-in-abc", action: "accept" }]));
    fireEvent.click(screen.getByTestId("file-decline"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("decline"));
  });

  it("Accept pressed from the keyboard keeps the focus in the bubble once the offer is answered", async () => {
    const { user } = show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB, room: 12 * GB });
    const bubble = screen.getByTestId("file-bubble");
    screen.getByTestId("file-accept").focus();
    await user.keyboard("{Enter}");
    // Chromium says the focus left the button as it takes it out, to nothing.
    const accept = screen.getByTestId("file-accept");
    act(() => {
      fakeEngine.update({ transfers: { "chat1-in-abc": { state: "transferring", direction: "in", transferred: 0, size: 4.2 * GB } } });
      fireEvent.focusOut(accept);
    });
    expect(screen.queryByTestId("file-accept")).toBeNull();
    expect(document.activeElement).toBe(bubble);
    // Tab goes on to what the bubble offers now, and the bubble is no stop of its own once the focus left it.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId("file-pause"));
    expect(bubble).not.toHaveAttribute("tabindex");
  });

  it("an offer whose buttons the focus left before it was answered moves no focus", async () => {
    show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB, room: 12 * GB });
    screen.getByTestId("file-decline").focus();
    screen.getByTestId("file-decline").blur();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    act(() => fakeEngine.update({ transfers: { "chat1-in-abc": { state: "transferring", direction: "in", transferred: 0, size: 4.2 * GB } } }));
    expect(screen.queryByTestId("file-accept")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    expect(screen.getByTestId("file-bubble")).not.toHaveAttribute("tabindex");
  });

  it("a contact with no name: \"your contact\" mid-sentence, \"Your contact\" to start one", () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { "chat1-out-p": { state: "transferring", stage: "paused", pausedBy: "peer", direction: "out", transferred: GB, size: 4.2 * GB } } });
    const sent = renderApp(<FileBubble file={file({ id: "chat1-out-p" })} />);
    expect(screen.getByTestId("file-status")).toHaveTextContent("Paused by your contact · 23% of 4.2 GB");
    sent.unmount();
    fakeEngine.update({ transfers: { "chat1-in-abc": { state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB } } });
    renderApp(<FileBubble file={file()} />);
    expect(screen.getByTestId("file-offer")).toHaveTextContent("Your contact wants to send movie.mkv (4.2 GB).");
  });

  it("an offer of a name with nothing to break at wraps inside the bubble", () => {
    const name = `report_${"x".repeat(150)}.bin`;
    show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB }, { name });
    const line = screen.getByTestId("file-offer").querySelector("p")!;
    expect(line).toHaveTextContent(`Ana wants to send ${name} (4.2 GB).`);
    // jsdom lays nothing out: the line must be allowed to break inside the name (e2e/web/file-offer-layout.spec.ts measures it).
    expect(line.className).toContain("[overflow-wrap:anywhere]");
  });

  it("an offer larger than the room shown still takes Accept, which reads the room again: refused, it says why and keeps waiting", async () => {
    show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB, room: 1 * GB });
    expect(screen.getByTestId("file-room")).toHaveTextContent("Not enough space: 1.0 GB left on this device");
    // The room shown may be old (space made since): Accept is not turned off, and the engine reads the room again.
    expect(screen.getByTestId("file-accept")).not.toBeDisabled();
    fakeEngine.on("fileAction", () => { throw new Error("No room on this device for this file (1.0 GB free)"); });
    fireEvent.click(screen.getByTestId("file-accept"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: file().id, action: "accept" }));
    fireEvent.click(await screen.findByTestId("file-why"));
    expect(screen.getByTestId("file-why-text")).toHaveTextContent("No room on this device. Free some space, then try again.");
    // Still offered: it can be taken once there is room, or declined.
    expect(screen.getByTestId("file-accept")).not.toBeDisabled();
    expect(screen.getByTestId("file-decline")).not.toBeDisabled();
  });

  it("Accept refused for the files still coming says so, with the room left, beside the room line that says it does not fit", async () => {
    // As the engine shows it: the room left beside a file still coming (13.4 MB of 38.9 MB free), below the file's size.
    show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 27_262_976, room: 14_050_000 });
    // "Left", as Accept says it: the device has 38.9 MB free, and "13.4 MB free" above "13.4 MB left of 38.9 MB free" read as two answers.
    expect(screen.getByTestId("file-room")).toHaveTextContent("Not enough space: 13.4 MB left on this device");
    fakeEngine.on("fileAction", () => { throw new Error("No room on this device for this file beside the files still coming (13.4 MB left of 38.9 MB free)"); });
    fireEvent.click(screen.getByTestId("file-accept"));
    fireEvent.click(await screen.findByTestId("file-why"));
    expect(screen.getByTestId("file-why-text")).toHaveTextContent("No room beside the files still coming. 13.4 MB left of 38.9 MB free. Wait for them to arrive, or cancel one, then try again.");
    expect(screen.getByTestId("file-accept")).not.toBeDisabled();
  });

  it("a moving transfer pauses and cancels; paused here it resumes; paused by the contact it does not", async () => {
    const view = show({ state: "transferring", direction: "out", transferred: GB, size: 4.2 * GB, rate: 1024 ** 2 }, { id: "chat1-out-xyz" });
    fireEvent.click(screen.getByTestId("file-pause"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-out-xyz", action: "pause" }));
    act(() => fakeEngine.update({ transfers: { "chat1-out-xyz": { state: "transferring", stage: "paused", pausedBy: "me", direction: "out", transferred: GB, size: 4.2 * GB } } }));
    expect(screen.queryByTestId("file-pause")).toBeNull();
    fireEvent.click(screen.getByTestId("file-resume"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("resume"));
    act(() => fakeEngine.update({ transfers: { "chat1-out-xyz": { state: "transferring", stage: "paused", pausedBy: "peer", direction: "out", transferred: GB, size: 4.2 * GB } } }));
    expect(screen.queryByTestId("file-resume")).toBeNull();
    fireEvent.click(screen.getByTestId("file-cancel"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("cancel"));
    view.unmount();
  });

  it("Pause pressed from the keyboard leaves the focus on Resume, and Resume on Pause: Enter again undoes it", async () => {
    const moving = { state: "transferring", direction: "out", transferred: GB, size: 4.2 * GB } as const;
    const { user } = show(moving, { id: "chat1-out-xyz" });
    const pause = screen.getByTestId("file-pause");
    pause.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("pause"));
    act(() => {
      fakeEngine.update({ transfers: { "chat1-out-xyz": { ...moving, stage: "paused", pausedBy: "me" } } });
      // Chromium says the focus left the button as it takes it out, to nothing.
      if (!pause.isConnected) fireEvent.focusOut(pause);
    });
    expect(document.activeElement).toBe(screen.getByTestId("file-resume"));
    const resume = screen.getByTestId("file-resume");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("resume"));
    act(() => {
      fakeEngine.update({ transfers: { "chat1-out-xyz": moving } });
      if (!resume.isConnected) fireEvent.focusOut(resume);
    });
    expect(document.activeElement).toBe(screen.getByTestId("file-pause"));
  });

  it("a file sent from here that arrived whole has no Cancel: too late, the contact keeps it; one arriving here still has", () => {
    const whole = { state: "transferring", direction: "out", transferred: 4.2 * GB, size: 4.2 * GB } as const;
    const view = show({ ...whole, stage: "verifying" }, { id: "chat1-out-late" });
    expect(screen.getByTestId("file-status")).toHaveTextContent("Arrived, \u2068Ana\u2069 is checking it… 4.2 GB");
    expect(screen.queryByTestId("file-cancel")).toBeNull();
    // Offered again after a quiet spell, or waiting for a connection, every byte still there. No Pause either: paused,
    // it could be cancelled.
    act(() => fakeEngine.update({ transfers: { "chat1-out-late": whole } }));
    expect(screen.queryByTestId("file-cancel")).toBeNull();
    expect(screen.queryByTestId("file-pause")).toBeNull();
    act(() => fakeEngine.update({ transfers: { "chat1-out-late": { ...whole, stage: "waiting" } } }));
    expect(screen.queryByTestId("file-cancel")).toBeNull();
    // The contact asks about it again: it can be cancelled.
    act(() => fakeEngine.update({ transfers: { "chat1-out-late": { ...whole, stage: "asking" } } }));
    expect(screen.getByTestId("file-cancel")).toBeInTheDocument();
    view.unmount();
    show({ state: "transferring", stage: "verifying", direction: "in", transferred: 4.2 * GB, size: 4.2 * GB });
    expect(screen.getByTestId("file-cancel")).toBeInTheDocument();
  });

  it("a stuck file sent from here offers Send again, a stuck one arriving here Ask again; a moving one neither", async () => {
    const sending = show({ state: "transferring", direction: "out", transferred: GB, size: 4.2 * GB, stalled: true }, { id: "chat1-out-stuck" });
    expect(screen.getByTestId("file-status")).toHaveTextContent("Not moving · 23% of 4.2 GB");
    expect(screen.queryByTestId("file-request")).toBeNull();
    expect(screen.getByTestId("file-resend")).toHaveAttribute("title", "Offers it again. It goes on from what your contact already has.");
    // A quiet ↻ in the icon's place, not a link under the bubble.
    expect(screen.getByTestId("file-resend")).toHaveAttribute("data-tone", "neutral");
    expect(screen.getByTestId("file-resend")).toHaveAccessibleName("Send again");
    fireEvent.click(screen.getByTestId("file-resend"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-out-stuck", action: "resend" }));
    // Moving again: the button goes.
    act(() => fakeEngine.update({ transfers: { "chat1-out-stuck": { state: "transferring", direction: "out", transferred: 2 * GB, size: 4.2 * GB } } }));
    expect(screen.queryByTestId("file-resend")).toBeNull();
    sending.unmount();

    show({ state: "transferring", stage: "waiting", direction: "in", transferred: GB, size: 4.2 * GB, stalled: true });
    expect(screen.queryByTestId("file-resend")).toBeNull();
    fireEvent.click(screen.getByTestId("file-request"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-in-abc", action: "request" }));
  });

  it("a file still coming from a contact I blocked says so, with no Ask again, Resume or Pause; unblocked, Ask again is back", async () => {
    const held = { state: "transferring", stage: "paused", blocked: true, direction: "in", transferred: GB, size: 4.2 * GB } as const;
    // Even said stuck (a view from before the block), it offers nothing that would only be swallowed.
    const view = show({ ...held, stalled: true });
    expect(screen.getByTestId("file-status")).toHaveTextContent("You blocked this contact. Unblock them to receive it · 23% of 4.2 GB");
    for (const id of ["file-request", "file-resume", "file-pause", "file-accept"]) expect(screen.queryByTestId(id)).toBeNull();
    // Cancel still ends it, and frees what it holds here.
    fireEvent.click(screen.getByTestId("file-cancel"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))?.action).toBe("cancel"));
    // Unblocked: it stands as it did, stuck, and Ask again asks the contact for the rest.
    act(() => fakeEngine.update({ transfers: { "chat1-in-abc": { state: "transferring", direction: "in", transferred: GB, size: 4.2 * GB, stalled: true } } }));
    fireEvent.click(screen.getByTestId("file-request"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-in-abc", action: "request" }));
    view.unmount();
    // In Arabic too, the line in the page's language.
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { "chat1-in-abc": held } });
    renderApp(<FileBubble file={file()} peerName="Ana" />, { language: "ar" });
    expect(screen.getByTestId("file-status").textContent).toMatch(/^لقد حظرت جهة الاتصال هذه\. ألغِ الحظر لتستلمه · /);
    expect(screen.queryByTestId("file-resume")).toBeNull();
  });

  it("a file that arrived damaged from everyone who had it offers Ask again; one that just did not arrive does not", async () => {
    const lost = show({ state: "failed", direction: "in", transferred: 0, size: 10, error: "Connection lost" });
    expect(screen.queryByTestId("file-request")).toBeNull();
    lost.unmount();
    show({ state: "failed", direction: "in", transferred: 0, size: 10, retry: true, error: "Every copy of this file arrived damaged and was deleted. Ask for it again later." });
    expect(screen.getByTestId("file-status")).toHaveTextContent(/^The file arrived damaged$/);
    fireEvent.click(screen.getByTestId("file-why"));
    expect(screen.getByTestId("file-why-text")).toHaveTextContent(/^Ask the group for it again later\.$/);
    expect(screen.getByTestId("file-request")).toHaveAttribute("title", "Asks the group's members for it again, those whose copy came damaged too.");
    fireEvent.click(screen.getByTestId("file-request"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-in-abc", action: "request" }));
  });

  it("a group's file that came damaged offers Ask again, which asks the group anew", async () => {
    show({ state: "transferring", stage: "waiting", direction: "in", wait: "damaged", stalled: true, transferred: 0, size: 4.2 * GB });
    expect(screen.getByTestId("file-status")).toHaveTextContent("Arrived damaged · 4.2 GB");
    expect(screen.getByTestId("file-request")).toHaveAttribute("title", "Asks the group for it again. The damaged bytes are gone.");
    fireEvent.click(screen.getByTestId("file-request"));
    await waitFor(() => expect(last(fakeEngine.callsTo("fileAction"))).toEqual({ linkId: "chat1", fileId: "chat1-in-abc", action: "request" }));
  });

  it("an offer or a pause is waiting for a person, not stuck: no Send again or Ask again", () => {
    const offer = show({ state: "transferring", stage: "asking", direction: "in", transferred: 0, size: 4.2 * GB });
    expect(screen.queryByTestId("file-request")).toBeNull();
    offer.unmount();
    show({ state: "transferring", stage: "paused", pausedBy: "peer", direction: "out", transferred: GB, size: 4.2 * GB }, { id: "chat1-out-p" });
    expect(screen.queryByTestId("file-resend")).toBeNull();
  });

  it("a declined or cancelled file cannot be sent again; a failed one can, from a round button where its icon was", async () => {
    let answer!: () => void;
    const retryFile = vi.spyOn(servicesPlatform!, "retryFile").mockImplementation(() => new Promise<void>((resolve) => { answer = resolve; }));
    const declined = show({ state: "failed", direction: "out", transferred: 0, size: 10, error: "Declined by your contact" }, { id: "chat1-out-1" });
    expect(screen.queryByTestId("file-retry")).toBeNull();
    expect(screen.getByTestId("file-status")).toHaveTextContent(/^Declined$/);
    declined.unmount();
    show({ state: "failed", direction: "out", transferred: 0, size: 10, error: "The file arrived damaged", retry: true }, { id: "chat1-out-2" });
    // Two words in the bubble; the engine's own behind the ⓘ.
    expect(screen.getByTestId("file-status")).toHaveTextContent(/^Not sent$/);
    expect(screen.queryByText("The file arrived damaged")).toBeNull();
    fireEvent.click(screen.getByTestId("file-why"));
    expect(screen.getByTestId("file-why-text")).toHaveTextContent("The file arrived damaged");
    const button = screen.getByTestId("file-retry");
    expect(button).toHaveAccessibleName("Send again");
    expect(button).toHaveAttribute("data-tone", "danger");
    fireEvent.click(button);
    expect(retryFile).toHaveBeenCalledWith("chat1-out-2");
    // The ring turns until the transfer moves.
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button.querySelector("[data-busy]")).not.toBeNull();
    await act(async () => { answer(); });
    act(() => fakeEngine.update({ transfers: { "chat1-out-2": { state: "transferring", direction: "out", transferred: 2, size: 10 } } }));
    expect(screen.queryByTestId("file-retry")).toBeNull();
    expect(screen.getByTestId("file-progress")).toBeInTheDocument();
  });

  it("a resend that fails says why behind the ⓘ, and the button can be pressed again", async () => {
    vi.spyOn(servicesPlatform!, "retryFile").mockRejectedValue(new Error("No connection to your contact"));
    show({ state: "failed", direction: "out", transferred: 0, size: 10, error: "Connection lost", retry: true }, { id: "chat1-out-3" });
    fireEvent.click(screen.getByTestId("file-retry"));
    await waitFor(() => expect(screen.getByTestId("file-retry")).not.toHaveAttribute("aria-busy"));
    fireEvent.click(screen.getByTestId("file-why"));
    expect(screen.getByTestId("file-why-text")).toHaveTextContent("No connection to your contact");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("↻ pressed from the keyboard keeps the focus while it runs, so a refused resend leaves it on ↻", async () => {
    // A focused button that turns disabled loses the focus to the page in a browser, as the voice play button did
    // in this same spot: Space then scrolled the chat.
    let refuse!: (error: Error) => void;
    const retryFile = vi.spyOn(servicesPlatform!, "retryFile").mockImplementation(() => new Promise<void>((_, reject) => { refuse = reject; }));
    show({ state: "failed", direction: "out", transferred: 0, size: 10, error: "Connection lost", retry: true }, { id: "chat1-out-4" });
    const button = screen.getByTestId("file-retry");
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(retryFile).toHaveBeenCalledTimes(1);
    await act(async () => { refuse(new Error("No connection to your contact")); });
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();
  });

  it("a picture sent from here shows at once, and keeps its image while the transfer starts, moves and ends", async () => {
    const created: string[] = [], revoked: string[] = [];
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = () => { const url = `blob:picture-${created.length}`; created.push(url); return url; };
    URL.revokeObjectURL = (url: string) => { revoked.push(url); };
    vi.mocked(servicesPlatform!.getFile).mockResolvedValue(pngHead(1920, 1080));
    try {
      const id = "chat1-out-pasted";
      const picture = { id, name: "Pasted image.png", size: 3, mime: "image/png" };
      // Already sending when the bubble appears: the sender's bytes are here, so the picture does not wait.
      fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { [id]: { state: "transferring", direction: "out", transferred: 0, size: 3 } } });
      const view = renderApp(<FileBubble file={picture} peerName="Ana" />);
      const src = (await screen.findByRole("img", { name: "Pasted image.png" })).getAttribute("src");
      act(() => fakeEngine.update({ transfers: { [id]: { state: "transferring", direction: "out", transferred: 1, size: 3 } } }));
      act(() => fakeEngine.update({ transfers: { [id]: { state: "done", direction: "out", transferred: 3, size: 3 } } }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      // The same URL all along, never revoked under the image (that showed WebKit's broken "?" until the end).
      expect(screen.getByRole("img", { name: "Pasted image.png" })).toHaveAttribute("src", src);
      expect(created).toEqual([src]);
      expect(revoked).toEqual([]);
      // Kept for the run once the bubble goes: the chat opened again shows it without reading it (lib/pictureReads.ts).
      view.unmount();
      expect(revoked).toEqual([]);
    } finally {
      Object.assign(URL, { createObjectURL, revokeObjectURL });
    }
  });

  it("a picture arriving here shows once it is all here, not from a part", async () => {
    vi.mocked(servicesPlatform!.getFile).mockResolvedValue(pngHead(1920, 1080));
    const { createObjectURL } = URL;
    URL.createObjectURL = () => "blob:arrived";
    try {
      show({ state: "transferring", direction: "in", transferred: 1, size: 3 }, { name: "photo.png", mime: "image/png", size: 3 });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(screen.queryByRole("img", { name: "photo.png" })).toBeNull();
      act(() => fakeEngine.update({ transfers: { "chat1-in-abc": { state: "done", direction: "in", transferred: 3, size: 3 } } }));
      expect(await screen.findByRole("img", { name: "photo.png" })).toHaveAttribute("src", "blob:arrived");
    } finally {
      URL.createObjectURL = createObjectURL;
    }
  });

  it("right after a start, a file whose transfer is not restored yet does not look finished", async () => {
    vi.spyOn(servicesPlatform!, "fileHeld").mockResolvedValue("here");
    // The engine is up (its wallets starting) but has not put its kept transfers back: nothing is known of the file.
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<FileBubble file={file({ size: 80 })} peerName="Ana" />);
    const bubble = screen.getByTestId("file-bubble");
    expect(bubble).toHaveAttribute("data-stage", "restoring");
    expect(screen.getByTestId("file-status")).toHaveTextContent("Loading… · 80 B");
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("file-save")).toBeNull();
    // Restored: it is still arriving, with its controls.
    act(() => fakeEngine.update({ transfersRestored: true, transfers: { "chat1-in-abc": { state: "transferring", direction: "in", transferred: 4, size: 80 } } }));
    expect(bubble).toHaveAttribute("data-stage", "transferring");
    expect(screen.getByTestId("file-cancel")).toBeInTheDocument();
  });

  it("a file from history is shown finished once the transfers are restored with none for it", async () => {
    vi.spyOn(servicesPlatform!, "fileHeld").mockResolvedValue("here");
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: {}, transfersRestored: false });
    renderApp(<FileBubble file={file({ size: 80 })} peerName="Ana" />);
    expect(screen.getByTestId("file-status")).toHaveTextContent("Loading…");
    act(() => fakeEngine.update({ transfersRestored: true }));
    expect(screen.getByTestId("file-status")).toHaveTextContent(/^80 B$/);
    expect(await screen.findByTestId("file-save")).toBeInTheDocument();
  });

  it("a received file that is no picture reads none of its bytes, on each open: whether it is here decides Save", async () => {
    const fileHeld = vi.spyOn(servicesPlatform!, "fileHeld").mockResolvedValue("here");
    vi.mocked(servicesPlatform!.getFile).mockResolvedValue(new Blob(["%PDF"], { type: "application/pdf" }));
    const MB = 1024 ** 2;
    const pdf = { name: "report.pdf", mime: "application/pdf", size: 40 * MB };
    const first = show({ state: "done", transferred: 40 * MB, size: 40 * MB }, pdf);
    expect(await screen.findByTestId("file-save")).not.toHaveAttribute("href");
    first.unmount();
    // The chat opened again, the file from its history.
    show(null, pdf);
    expect(await screen.findByTestId("file-save")).toBeInTheDocument();
    expect(screen.getByTestId("file-status")).toHaveTextContent(/^40\.0 MB$/);
    expect(fileHeld).toHaveBeenCalledWith("chat1-in-abc");
    expect(servicesPlatform!.getFile).not.toHaveBeenCalled();
  });

  it("Save on a file that is no picture is a stop for Tab, and Enter or Space saves it", async () => {
    vi.spyOn(servicesPlatform!, "fileHeld").mockResolvedValue("here");
    const saveFile = vi.fn(async () => true);
    Object.assign(servicesPlatform!, { saveFile });
    try {
      const MB = 1024 ** 2;
      const { user } = show({ state: "done", transferred: 40 * MB, size: 40 * MB }, { name: "report.pdf", mime: "application/pdf", size: 40 * MB });
      const save = await screen.findByTestId("file-save");
      await user.tab();
      expect(document.activeElement).toBe(save);
      await user.keyboard("{Enter}");
      await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
      await user.keyboard(" ");
      await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
      expect(saveFile).toHaveBeenCalledWith("chat1-in-abc", "report.pdf");
    } finally { delete (servicesPlatform as { saveFile?: unknown }).saveFile; }
  });

  it("where the platform cannot tell whether a file is here, the file is asked for as before", async () => {
    const { fileHeld } = servicesPlatform!;
    delete (servicesPlatform as { fileHeld?: unknown }).fileHeld;
    vi.mocked(servicesPlatform!.getFile).mockResolvedValue(new Blob(["x".repeat(80)], { type: "application/octet-stream" }));
    try {
      show(null, { size: 80 });
      expect(await screen.findByTestId("file-save")).toBeInTheDocument();
      expect(servicesPlatform!.getFile).toHaveBeenCalledWith("chat1-in-abc");
    } finally { Object.assign(servicesPlatform!, { fileHeld }); }
  });

  it("a file still arriving when the app starts is not offered to save once its transfer shows it moving", async () => {
    const fileHeld = vi.spyOn(servicesPlatform!, "fileHeld").mockResolvedValue("here");
    // Just started: the chat is drawn before its transfers are restored, and what is stored is a part of the file.
    show(null, { size: 80 });
    expect(await screen.findByTestId("file-save")).toBeInTheDocument();
    act(() => fakeEngine.update({ transfers: { "chat1-in-abc": { state: "transferring", direction: "in", transferred: 4, size: 80 } } }));
    expect(screen.queryByTestId("file-save")).toBeNull();
    expect(screen.getByTestId("file-cancel")).toBeInTheDocument();
    // All here: looked at again, and offered.
    act(() => fakeEngine.update({ transfers: { "chat1-in-abc": { state: "done", direction: "in", transferred: 80, size: 80 } } }));
    expect(await screen.findByTestId("file-save")).toBeInTheDocument();
    expect(fileHeld).toHaveBeenCalledTimes(2);
  });

  it("a file kept but too large to show here is saved through the system (Desktop)", async () => {
    const saveFile = vi.fn(async () => true);
    Object.assign(servicesPlatform!, { saveFile });
    try {
      show({ state: "done", transferred: 4.2 * GB, size: 4.2 * GB });
      fireEvent.click(await screen.findByTestId("file-save"));
      expect(saveFile).toHaveBeenCalledWith("chat1-in-abc", "movie.mkv");
      expect(screen.getByTestId("file-status")).toHaveTextContent("4.2 GB");
    } finally { delete (servicesPlatform as { saveFile?: unknown }).saveFile; }
  });

  it("a group's picture all here, too large to show here, is saved through the system though it shows no transfer (Desktop)", async () => {
    const saveFile = vi.fn(async () => true);
    Object.assign(servicesPlatform!, { saveFile, fileHeld: vi.fn(async () => "here" as const) });
    try {
      // The engine keeps no transfer for a group's file all here: its record says it is done.
      const picture = { id: "group-g1-in-abc", name: "huge.png", mime: "image/png", size: 900 * 1024 ** 2 };
      fakeEngine.update({ links: [], transfers: {}, transfersRestored: true });
      renderApp(<FileBubble file={file(picture)} peerName="Ana" />);
      fireEvent.click(await screen.findByTestId("file-save"));
      expect(saveFile).toHaveBeenCalledWith("group-g1-in-abc", "huge.png");
    } finally { delete (servicesPlatform as { saveFile?: unknown; fileHeld?: unknown }).saveFile; delete (servicesPlatform as { fileHeld?: unknown }).fileHeld; }
  });

  // The save command (apps/desktop file_store.rs) rejects with the system's English: a folder that cannot be written
  // to, a full disk, a place without a file name.
  it.each([
    ["en", "Permission denied (os error 13)", "Couldn't save the file there. Try again and choose another folder."],
    ["pt", "No space left on device (os error 28)", "Não foi possível salvar o arquivo ali. Tente de novo e escolha outra pasta."],
    ["ja", "The chosen place has no file name", "その場所にファイルを保存できませんでした。別のフォルダを選んでもう一度お試しください。"],
  ] as const)("a Save the system refuses (Desktop) says so in the language, with the next step (%s)", async (language, refusal, said) => {
    const saveFile = vi.fn(async () => { throw new Error(refusal); });
    Object.assign(servicesPlatform!, { saveFile });
    try {
      fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { "chat1-in-abc": { state: "done", transferred: 4.2 * GB, size: 4.2 * GB } } });
      renderApp(<FileBubble file={file()} peerName="Ana" />, { language });
      fireEvent.click(await screen.findByTestId("file-save"));
      fireEvent.click(await screen.findByTestId("file-why"));
      expect(screen.getByTestId("file-why-text")).toHaveTextContent(said);
      // Still offered: another folder can be chosen.
      expect(screen.getByTestId("file-save")).toBeEnabled();
    } finally { delete (servicesPlatform as { saveFile?: unknown }).saveFile; }
  });

  it("a file whose bytes are gone, or were left out of a light backup, says so and offers no Save", async () => {
    const saveFile = vi.fn(async () => true);
    const fileHeld = vi.fn(async (): Promise<"here" | "gone" | "left-out"> => "left-out");
    Object.assign(servicesPlatform!, { saveFile, fileHeld });
    try {
      const { unmount } = show({ state: "done", transferred: 4.2 * GB, size: 4.2 * GB });
      await waitFor(() => expect(screen.getByTestId("file-status")).toHaveTextContent("Not in this backup"));
      expect(screen.queryByTestId("file-save")).toBeNull();
      expect(screen.queryByTestId("file-request")).toBeNull();
      unmount();
      fileHeld.mockResolvedValue("gone");
      show({ state: "done", transferred: 4.2 * GB, size: 4.2 * GB });
      await waitFor(() => expect(screen.getByTestId("file-status")).toHaveTextContent("No longer available"));
      expect(screen.queryByTestId("file-save")).toBeNull();
      expect(saveFile).not.toHaveBeenCalled();
    } finally { delete (servicesPlatform as { saveFile?: unknown; fileHeld?: unknown }).saveFile; delete (servicesPlatform as { fileHeld?: unknown }).fileHeld; }
  });
});

describe("a moving file's progress bar", () => {
  it("draws its progress with a transform and no transition, so a new reading lays nothing out", () => {
    show({ state: "transferring", direction: "in", transferred: 0.25 * 4.2 * GB, size: 4.2 * GB });
    const bar = screen.getByTestId("file-progress").firstElementChild as HTMLElement;
    expect(bar.style.transform).toBe("scaleX(0.25)");
    expect(bar.style.width).toBe("");
    // Readings come about 4 times a second: a transition would be running nearly all the time.
    expect(bar.className).not.toMatch(/transition/);
    // It grows from the start edge, on either side.
    expect(bar.className).toMatch(/\borigin-left\b/);
    expect(bar.className).toMatch(/\brtl:origin-right\b/);
  });

  // agents#2509: the bar was a bare div; a screen reader found no progress in the bubble but its status text.
  it("is a progress bar to a screen reader, named by its file, with its value as the status says it", () => {
    show({ state: "transferring", direction: "in", transferred: 0.62 * 4.2 * GB, size: 4.2 * GB, rate: 12 * 1024 ** 2 });
    const bar = screen.getByRole("progressbar", { name: "movie.mkv" });
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "62");
    expect(bar.getAttribute("aria-valuetext")?.replace(/\u00a0/g, " ")).toBe("62% of 4.2 GB");
    // Not live: it is read when the person goes to it, never on each reading.
    expect(bar).not.toHaveAttribute("aria-live");
  });

  it("says its value in the app's language", () => {
    fakeEngine.update({ links: [linkView({ id: "chat1" })], transfers: { [file().id]: { state: "transferring", direction: "in", transferred: 0.5 * 4.2 * GB, size: 4.2 * GB, stage: "paused", pausedBy: "peer" } } });
    renderApp(<FileBubble file={file()} peerName="Ana" />, { language: "pt" });
    const bar = screen.getByRole("progressbar", { name: "movie.mkv" });
    expect(bar).toHaveAttribute("aria-valuenow", "50");
    expect(bar.getAttribute("aria-valuetext")?.replace(/\u00a0/g, " ")).toMatch(/^50% de 4[.,]2 GB$/);
  });
});

// A long name cut with … at its end hid what the file is on a phone (a tooltip is no help there): it wraps, its end kept.
describe("a long file name", () => {
  it("wraps onto more lines and keeps its extension in sight", () => {
    show(null, { name: "Payment receipt.pdf (signed copy for your records).exe", size: 1024 });
    const name = screen.getByTestId("file-name");
    expect(name).toHaveTextContent("Payment receipt.pdf (signed copy for your records).exe");
    expect(name).not.toHaveClass("truncate");
    expect(name.className).toContain("[overflow-wrap:anywhere]");
  });
});
