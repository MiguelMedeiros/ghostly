import "fake-indexeddb/auto";
import { act, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileTransferRecord } from "@ghostly/core";
import { fileStore, type StoredFile } from "@ghostly/browser/shared/idb";
import type { FileTransferView } from "@ghostly/browser/shared/types";
import { FileBubble } from "../../components/FileBubble";
import { MessageBubble } from "../../components/MessageBubble";
import { servicesPlatform } from "../../lib/platform";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: files.large.resend

/**
 * A 1:1 file that ended failed, declined or cancelled before this run (or long enough ago in it) has no transfer in the
 * engine's state: its record says how it ended (`storedTransfer`). Its bubble reads it there and looks as it did when
 * the engine kept a view of it in every state: a failed one sent from here has its Send again, a declined or
 * cancelled one its note.
 */
const LINK = "link-1", SIZE = 2_400_000;
const record = (direction: "in" | "out", wire: string, state: FileTransferRecord["state"], error: string, confirmed = 1_000_000): FileTransferRecord =>
  ({ id: wire, direction, file: { id: wire, name: "report.pdf", size: SIZE, mime: "application/pdf", timestamp: 1 }, state, confirmed, since: 1, error });

/** Each end, and the view the engine showed of it while it kept one (`FileDesk.view`). */
const CASES: [string, FileTransferRecord, FileTransferView][] = [
  ["sent, failed", record("out", "sf", "failed", "Connection lost"), { transferred: 1_000_000, size: SIZE, direction: "out", state: "failed", error: "Connection lost", retry: true }],
  ["sent, declined", record("out", "sd", "declined", "Declined by your contact", 0), { transferred: 0, size: SIZE, direction: "out", state: "failed", error: "Declined by your contact" }],
  ["sent, cancelled", record("out", "sc", "cancelled", "You cancelled it"), { transferred: 1_000_000, size: SIZE, direction: "out", state: "failed", error: "You cancelled it" }],
  ["received, failed", record("in", "rf", "failed", "The file arrived damaged and was deleted. Ask for it again."), { transferred: 1_000_000, size: SIZE, direction: "in", state: "failed", error: "The file arrived damaged and was deleted. Ask for it again.", retry: false }],
  ["received, declined", record("in", "rd", "declined", "You declined it", 0), { transferred: 0, size: SIZE, direction: "in", state: "failed", error: "You declined it" }],
  ["received, cancelled", record("in", "rc", "cancelled", "Cancelled by the sender"), { transferred: 1_000_000, size: SIZE, direction: "in", state: "failed", error: "Cancelled by the sender" }],
];
const idOf = (r: FileTransferRecord, as = "") => `${LINK}-${r.direction}-${r.id}${as}`;

/** A bubble as drawn, but for the ids React makes for each render (`useId`). */
const drawn = (container: HTMLElement) => container.innerHTML.replace(/_r_[0-9a-z]+_/g, "_r_");

beforeAll(async () => {
  for (const [, r] of CASES) for (const as of ["", "-menu"]) {
    await fileStore.put({ id: idOf(r, as), linkId: LINK, createdAt: 1, direction: r.direction, ...(r.direction === "out" && { wireId: r.id }),
      metadata: { name: r.file.name, size: SIZE, mime: r.file.mime, timestamp: 1 }, transfer: { state: "failed", transferred: r.confirmed, size: SIZE, error: r.error }, wire3: r } as StoredFile);
  }
});

beforeEach(() => {
  vi.spyOn(servicesPlatform!, "getFile").mockResolvedValue(null);
});

describe("a 1:1 file that ended, with no transfer in the engine's state", () => {
  it.each(CASES)("%s: the platform reads its end from its record, as the engine's view said it", async (_, r, view) => {
    expect(await servicesPlatform!.storedTransfer!(idOf(r))).toEqual(view);
  });

  it.each(CASES)("%s: its bubble reads its record and looks as it did with the engine's view", async (_, r, view) => {
    const id = idOf(r), file = { id, name: r.file.name, size: SIZE, mime: r.file.mime };
    const draw = async (transfers: Record<string, FileTransferView>) => {
      act(() => fakeEngine.update({ links: [linkView({ id: LINK })], transfers }));
      const shown = renderApp(<FileBubble file={file} peerName="Ana" />);
      const bubble = screen.getByTestId("file-bubble");
      await waitFor(() => expect(bubble).toHaveAttribute("data-stage", "failed"));
      const html = drawn(shown.container);
      shown.unmount();
      return html;
    };
    const before = await draw({ [id]: view });
    expect(await draw({})).toBe(before);
    if (r.direction === "out" && r.state === "failed") expect(before).toContain('data-testid="file-retry"');
  });

  it.each(CASES.filter(([, r]) => r.direction === "out"))("%s: its message's mark (Send again for a failed one) as with the engine's view", async (_, r, view) => {
    const id = idOf(r, "-menu"), file = { id, name: r.file.name, size: SIZE, mime: r.file.mime };
    const message = { id: "m1", text: "report.pdf", sender: "me" as const, timestamp: 1_700_000_000_000, file, delivery: "delivered" as const };
    const draw = async (transfers: Record<string, FileTransferView>) => {
      act(() => fakeEngine.update({ links: [linkView({ id: LINK })], transfers }));
      const shown = renderApp(<MessageBubble message={message} peerPubKey="peer" />);
      await waitFor(() => expect(screen.getByTestId("file-bubble")).toHaveAttribute("data-stage", "failed"));
      const retry = r.state === "failed";
      if (retry) await screen.findByRole("button", { name: "Not sent. Send again" });
      const html = drawn(shown.container);
      shown.unmount();
      return html;
    };
    const before = await draw({ [id]: { ...view } });
    expect(await draw({})).toBe(before);
  });
});
