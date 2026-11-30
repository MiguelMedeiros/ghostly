import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { isolate } from "../../lib/ownStatus";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale, studioTranslatorFor } from "../../miniapps/plsEscrowStudio/i18n";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

await loadStudioLocale("en");

/** A picked file the browser can no longer read (moved, deleted, or a cloud placeholder): every read rejects. */
function unreadableFile(name: string): File {
  const file = new File(["gone"], name, { type: "text/plain" });
  file.slice = () => {
    const blob = new Blob(["gone"]);
    blob.arrayBuffer = () =>
      Promise.reject(new DOMException("The requested file could not be read.", "NotReadableError"));
    return blob;
  };
  return file;
}

/** The test DOM reports the file input's value as "" whatever the app does: watch the app clear it instead. */
function watchValueWrites(input: HTMLInputElement) {
  const setValue = vi.fn();
  Object.defineProperty(input, "value", { configurable: true, get: () => "x", set: setValue });
  return setValue;
}

function renderEvidence() {
  renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />);
  return screen.getByTestId("pls-evidence-file-input") as HTMLInputElement;
}

const itemNames = () => screen.getAllByTestId("pls-evidence-item").map((item) => item.textContent);

describe("PLS Escrow Studio evidence files the browser cannot read", () => {
  it("names the first file that could not be read, keeps every one that was, and lets the same pick be tried again", async () => {
    const en = studioTranslatorFor("en");
    const input = renderEvidence();
    const setValue = watchValueWrites(input);

    const a = new File(["delivered build log"], "a.log", { type: "text/plain" });
    const b = new File(["second build log"], "b.log", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [a, unreadableFile("mid.heic"), b, unreadableFile("last.heic")] } });

    const error = await screen.findByTestId("pls-evidence-file-error");
    expect(error.textContent).toBe(en("evidence.fileReadError", { name: isolate("mid.heic") }));
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2));
    const names = itemNames();
    expect(names[0]).toContain("a.log");
    expect(names[1]).toContain("b.log");
    expect(setValue).toHaveBeenCalledWith("");

    // A pick that reads clears the line.
    fireEvent.change(input, { target: { files: [new File(["third"], "third.txt", { type: "text/plain" })] } });
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(3));
    expect(screen.queryByTestId("pls-evidence-file-error")).toBeNull();
  });

  it("leaves the list and the bundle digest as they were when no file of the pick can be read, and clears the pick", async () => {
    const en = studioTranslatorFor("en");
    const input = renderEvidence();

    fireEvent.change(input, { target: { files: [new File(["kept"], "kept.log", { type: "text/plain" })] } });
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(1));
    const digest = screen.getByTestId("pls-timeline-evidence-digest").textContent;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);

    const setValue = watchValueWrites(input);
    fireEvent.change(input, { target: { files: [unreadableFile("one.heic"), unreadableFile("two.heic")] } });

    const error = await screen.findByTestId("pls-evidence-file-error");
    expect(error.textContent).toBe(en("evidence.fileReadError", { name: isolate("one.heic") }));
    await waitFor(() => expect(setValue).toHaveBeenCalledWith(""));
    expect(itemNames()).toHaveLength(1);
    expect(itemNames()[0]).toContain("kept.log");
    expect(screen.getByTestId("pls-timeline-evidence-digest").textContent).toBe(digest);
  });
});
