import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

await loadStudioLocale("en");

const MiB = 1024 * 1024;

/** A picked file of `mib` MiB whose every 1 MiB read is counted in `reads`. */
function countedFile(name: string, mib: number, reads: string[]): File {
  const file = new File([new Uint8Array(mib * MiB)], name, { type: "application/octet-stream" });
  const slice = file.slice.bind(file);
  file.slice = (start?: number, end?: number) => {
    reads.push(`${name}@${start}`);
    return slice(start, end);
  };
  return file;
}

describe("PLS Escrow Studio evidence hashing once the Studio closes", () => {
  it("stops reading the picked files when the Studio closes mid-hash", async () => {
    const reads: string[] = [];
    const { unmount } = renderApp(<PlsEscrowStudio initialTab="evidence" onClose={() => {}} />);
    const input = screen.getByTestId("pls-evidence-file-input") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [countedFile("a.mov", 4, reads), countedFile("b.mov", 4, reads)] } });

    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    unmount();
    const readAtClose = reads.length;

    // Long enough for the 8 slices of both files, each a yield apart, had the hashing gone on.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reads.length).toBeLessThanOrEqual(readAtClose + 1);
  });
});
