import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import { PeerServices } from "../../components/PeerServices";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: app.mobile-layout, app.accessibility, services.share

type Pairing = NonNullable<LinkView["pairing"]>;
const ready = { status: "ready", transport: "iroh/1" } as Pairing;
const both = { mine: ["calls/1", "services/1"], peer: ["calls/1", "services/1"] };
const live = (patch: Partial<LinkView> = {}) => linkView({
  profile: "paired-chat/1",
  pairing: ready,
  sessionOffers: both,
  capabilities: { files: true, payments: false, services: true },
  ...patch,
});

describe("PeerServices on a phone and for screen readers", () => {
  it("gives open-service and grant-services 44 px phone tap targets spaced by 12 px when wrapped, without clipping", async () => {
    fakeEngine.update({
      links: [live({ peerServices: [{ id: "notes", type: "http", name: "Notes" }, { id: "wiki", type: "http", name: "Wiki" }] })],
    });
    renderApp(<PeerServices peerPubKey="peer" onManage={() => {}} />);

    const strip = await screen.findByTestId("peer-services");
    expect(strip).toHaveClass("max-md:gap-x-3", "max-md:gap-y-3");
    expect(strip).not.toHaveClass("overflow-hidden");

    const opens = screen.getAllByTestId("open-service");
    expect(opens).toHaveLength(2);
    for (const button of opens) {
      expect(button).toHaveClass("tap-target", "max-md:min-h-8");
      expect(button).not.toHaveClass("overflow-hidden");
      expect(button).toHaveAttribute("type", "button");
    }

    const manage = screen.getByTestId("grant-services");
    expect(manage).toHaveClass("tap-target", "max-md:min-h-8", "max-w-full");
    expect(manage).not.toHaveClass("overflow-hidden");
    expect(manage).toHaveAttribute("type", "button");
  });

  it("hides the decorative globe icon inside each open-service button from screen readers", async () => {
    fakeEngine.update({
      links: [live({ peerServices: [{ id: "notes", type: "http", name: "Notes" }] })],
    });
    const { container } = renderApp(<PeerServices peerPubKey="peer" onManage={() => {}} />);
    await screen.findByTestId("open-service");

    const exposed = [...container.querySelectorAll("svg")].filter((svg) => !svg.closest("[aria-hidden=true]"));
    expect(container.querySelector("svg")).not.toBeNull();
    expect(exposed).toEqual([]);
  });
});
