// covers: apps.page
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AddAppDialog } from "../../components/apps/AddAppDialog";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

const HINT = "A GitHub repository, a raw.githubusercontent.com file, or jsDelivr at a commit.";

afterEach(() => { vi.restoreAllMocks(); });

/** The text of each element the field names in `aria-describedby`, in order (none for an id that names nothing). */
function described(field: HTMLElement): string[] {
  return (field.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `missing #${id}`);
}

describe("Add: the link field is described by its hint, and by a Check's error while it shows", () => {
  it("hint only before Check; hint and error, and invalid, after a refused link; hint only again once edited", async () => {
    fakeEngine.on("appPreview", () => { throw new Error("too-large: Too large"); });
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    const field = screen.getByTestId("apps-add-url");

    expect(described(field)).toEqual([HINT]);
    expect(field).not.toHaveAttribute("aria-invalid");

    await user.type(field, "https://github.com/ana/chess");
    await user.click(screen.getByTestId("apps-add-check"));
    expect(await screen.findByTestId("apps-add-error")).toHaveTextContent("Too large.");
    const [hint, error] = described(field);
    expect(hint).toBe(HINT);
    expect(error).toContain("Too large.");
    expect(described(field)).toHaveLength(2);
    expect(field).toHaveAttribute("aria-invalid", "true");

    // Fixing the link clears the error: the field is back to its hint, not invalid.
    await user.type(field, "x");
    expect(screen.queryByTestId("apps-add-error")).not.toBeInTheDocument();
    expect(described(field)).toEqual([HINT]);
    expect(field).not.toHaveAttribute("aria-invalid");
  });
});
