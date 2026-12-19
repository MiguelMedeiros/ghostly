import { join } from "node:path";
import { expect, test } from "../support/fixtures";
import { connectionDetails } from "../support/paired";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, PUT, POST, OPTIONS",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "*",
};

/** Horizontal left edges of the `[`, `1`, and `]` characters of `[::1]:4801` inside `el`, as drawn by Chromium. */
async function bracketOrder(locator: ReturnType<import("@playwright/test").Page["locator"]>) {
  return locator.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while ((node = walker.nextNode() as Text | null)) {
      const text = node.nodeValue ?? "";
      const openIdx = text.indexOf("[::1]:4801");
      if (openIdx >= 0) {
        const xOf = (offset: number) => {
          const range = document.createRange();
          range.setStart(node!, offset);
          range.setEnd(node!, offset + 1);
          return range.getBoundingClientRect().left;
        };
        return {
          openBracket: xOf(openIdx),
          digitOne: xOf(openIdx + 3),
          closeBracket: xOf(openIdx + 4),
          portFour: xOf(openIdx + 6),
        };
      }
    }
    return null;
  });
}

test("DiscoveryHealth keeps bracketed IPv6 and host:port Pkarr relay addresses left-to-right in English and Arabic", {
  tag: ["@feature:chat.paired.discovery-health", "@feature:app.i18n"],
}, async ({ peer }) => {
  const alice = await peer("discovery-rtl", { viewport: { width: 420, height: 820 } });
  const shotDir = process.env.DISCOVERY_SCREENSHOT_DIR;
  const shotPrefix = process.env.DISCOVERY_SCREENSHOT_PREFIX ?? "after";
  const packets = new Map<string, Buffer>();

  await alice.context.routeWebSocket(/^ws:\/\/(\[::1\]:4801|127\.0\.0\.1:4802)\//, (ws) =>
    ws.close({ code: 1008, reason: "No push in test" }),
  );
  await alice.context.route(/^http:\/\/\[::1\]:4801\//, (route) => {
    const method = route.request().method();
    const key = new URL(route.request().url()).pathname.slice(1);
    const headers = { ...CORS, date: new Date().toUTCString() };
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (method === "PUT") {
      const body = route.request().postDataBuffer();
      if (body) packets.set(key, body);
      return route.fulfill({ status: 204, headers });
    }
    const found = method === "GET" && key !== "subscribe" ? packets.get(key) : undefined;
    return route.fulfill({ status: found ? 200 : 404, headers, body: found });
  });
  await alice.context.route(/^http:\/\/127\.0\.0\.1:4802\//, (route) =>
    route.fulfill({ status: 503, headers: { ...CORS, date: new Date().toUTCString() } }),
  );

  const page = alice.page;
  await page.goto("#/settings/network");
  await page.getByTestId("network-relays").fill("http://[::1]:4801\nhttp://127.0.0.1:4802");
  await page.getByTestId("network-save").click();

  await page.goto("#/");
  await page.getByTitle("New Chat").click();
  await expect(page.getByTestId("connection-options")).toBeVisible();
  // Dismiss any open invite/share dialog if shown, then wait for discovery to read [::1]:4801 and trip 127.0.0.1:4802.
  await connectionDetails(alice);
  await expect(page.getByTestId("connection-discovery-path")).toContainText("[::1]:4801");

  for (const [language, title, summaryText] of [
    ["en", "Connection options", "Details"],
    ["ar", "خيارات الاتصال", "التفاصيل"],
  ] as const) {
    await page.evaluate((lang) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: lang }));
    }, language);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", new RegExp(`^${language}`));
    await expect(page.getByTestId("connection-options")).toBeVisible();
    await page.getByTestId("connection-options").click();
    if ((await page.getByTestId("connection-menu").getAttribute("open")) === null) await page.getByTestId("connection-options").click();
    const panel = page.getByRole("dialog", { name: title });
    await expect(panel).toBeVisible();
    await panel.getByText(summaryText, { exact: true }).click();

    const discovery = panel.getByTestId("connection-discovery");
    await expect(discovery).toBeVisible();
    await expect(panel.getByTestId("connection-discovery-path")).toContainText("[::1]:4801");
    const ipv6Row = panel.locator('[data-testid="connection-relay"][data-relay="[::1]:4801"]');
    await expect(ipv6Row).toBeVisible();
    await discovery.scrollIntoViewIfNeeded();

    if (shotDir) {
      await discovery.screenshot({ path: join(shotDir, `${shotPrefix}-discovery-${language}.png`) });
    }

    const pathOrder = await bracketOrder(panel.getByTestId("connection-discovery-path"));
    const rowOrder = await bracketOrder(ipv6Row);
    expect(pathOrder, `${language} discovery path`).not.toBeNull();
    expect(rowOrder, `${language} relay row`).not.toBeNull();
    expect.soft(pathOrder!.openBracket, `${language} path '[' left of '1'`).toBeLessThan(pathOrder!.digitOne);
    expect.soft(pathOrder!.digitOne, `${language} path '1' left of ']'`).toBeLessThan(pathOrder!.closeBracket);
    expect.soft(pathOrder!.closeBracket, `${language} path ']' left of '4801'`).toBeLessThan(pathOrder!.portFour);
    expect.soft(rowOrder!.openBracket, `${language} row '[' left of '1'`).toBeLessThan(rowOrder!.digitOne);
    expect.soft(rowOrder!.digitOne, `${language} row '1' left of ']'`).toBeLessThan(rowOrder!.closeBracket);
    expect.soft(rowOrder!.closeBracket, `${language} row ']' left of '4801'`).toBeLessThan(rowOrder!.portFour);
  }
});
