import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DiscoveryStatus } from "@ghostly/core";
import { DiscoveryHealth } from "../../components/DiscoveryHealth";
import { renderApp } from "../render";

// covers: chat.paired.discovery-health

const STATUS: DiscoveryStatus = {
  path: { via: "relay", relay: "http://[::1]:4801" },
  relays: [
    { relay: "http://[::1]:4801", state: "ok" },
    { relay: "http://127.0.0.1:4802", state: "failing", reason: "HTTP 503" },
    { relay: "https://pkarr.pubky.org", state: "throttled" },
  ],
};

describe("DiscoveryHealth", () => {
  it.each([
    ["en", "Relay: [::1]:4801", ["[::1]:4801 ok", "127.0.0.1:4802 failing", "pkarr.pubky.org throttled"]],
    ["ar", "المرحّل: [::1]:4801", ["[::1]:4801 سليم", "127.0.0.1:4802 متعطّل", "pkarr.pubky.org مقيّد"]],
  ] as const)("isolates relay host:port and bracketed IPv6 hosts in <bdi dir=\"ltr\"> (%s)", (language, expectedPath, expectedRows) => {
    renderApp(<DiscoveryHealth status={STATUS} />, { language });

    const path = screen.getByTestId("connection-discovery-path");
    expect(path.textContent).toBe(expectedPath);
    const pathBdi = path.querySelector("bdi");
    expect(pathBdi).not.toBeNull();
    expect(pathBdi).toHaveAttribute("dir", "ltr");
    expect(pathBdi?.textContent).toBe("[::1]:4801");

    const rows = screen.getAllByTestId("connection-relay");
    expect(rows.map((row) => row.textContent)).toEqual(expectedRows);
    expect(
      rows.map((row) => {
        const bdi = within(row).getByText(row.dataset.relay!);
        return { tag: bdi.tagName, dir: bdi.getAttribute("dir"), host: bdi.textContent };
      }),
    ).toEqual([
      { tag: "BDI", dir: "ltr", host: "[::1]:4801" },
      { tag: "BDI", dir: "ltr", host: "127.0.0.1:4802" },
      { tag: "BDI", dir: "ltr", host: "pkarr.pubky.org" },
    ]);
  });
});
