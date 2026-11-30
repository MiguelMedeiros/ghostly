import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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

describe("PLS Escrow Studio evidence files the browser cannot read", () => {
  it("says which file could not be read, keeps the ones that were, and lets the same pick be tried again", async () => {
    renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />);
    const en = studioTranslatorFor("en");
    const input = screen.getByTestId("pls-evidence-file-input") as HTMLInputElement;

    const readable = new File(["delivered build log"], "build.log", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [readable, unreadableFile("photo.heic")] } });

    const error = await screen.findByTestId("pls-evidence-file-error");
    expect(error.textContent).toBe(en("evidence.fileReadError", { name: isolate("photo.heic") }));
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(1));
    expect(screen.getByTestId("pls-evidence-item")).toHaveTextContent("build.log");
    expect(input.value).toBe("");

    // A pick that reads clears the line.
    fireEvent.change(input, { target: { files: [new File(["second"], "second.txt", { type: "text/plain" })] } });
    await waitFor(() => expect(screen.getAllByTestId("pls-evidence-item")).toHaveLength(2));
    expect(screen.queryByTestId("pls-evidence-file-error")).toBeNull();
  });
});
