import { crc32, deflateSync } from "node:zlib";
import { chat, connect, expect, link, test } from "../support/fixtures";

/**
 * A picture's bubble has its box before the picture loads: Alice's app reads the picture's size from its first bytes
 * and sends it with the file, and Bob's bubble is laid out at that size from the moment it appears, so nothing in the
 * chat moves when the picture shows.
 */

/** A plain PNG of this size, one colour, that a browser draws. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4), sum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7a)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(new Array(height).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

test("a picture's bubble is as tall from the start as the picture it shows", { tag: ["@feature:files.image.box", "@feature:files.image.meta"] }, async ({ peer }) => {
  test.setTimeout(3 * 60_000);
  const [alice, bob] = await Promise.all([peer("box-alice"), peer("box-bob")]);
  await link(alice, bob);
  await connect(alice, bob);

  // Every height Bob's picture box has had in the layout, from the moment it is in the page (a new message's entry
  // animation scales the bubble, which is not the layout moving).
  await bob.page.evaluate(() => {
    const seen: number[] = [];
    (window as unknown as { pictureHeights: number[] }).pictureHeights = seen;
    const note = () => {
      const box = document.querySelector<HTMLElement>("[data-testid='file-picture']");
      if (box) seen.push(box.offsetHeight);
    };
    new MutationObserver(note).observe(document.body, { childList: true, subtree: true, attributes: true });
  });

  await alice.page.getByTestId("file-input").setInputFiles({ name: "tall ghost.png", mimeType: "image/png", buffer: png(200, 600) });

  const bubble = chat(bob).getByTestId("file-bubble").filter({ hasText: "tall ghost.png" });
  const picture = bubble.getByRole("img", { name: "tall ghost.png" });
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth)).toBe(200);
  const box = bubble.getByTestId("file-picture");
  await expect(box).toHaveAttribute("data-box", "sized");
  expect(await box.evaluate((el) => el.style.aspectRatio)).toBe("200 / 600");
  // 200 × 600 fits 330 high: 110 × 330.
  expect(await box.evaluate((el) => [(el as HTMLElement).offsetWidth, (el as HTMLElement).offsetHeight])).toEqual([110, 330]);
  const heights = await bob.page.evaluate(() => (window as unknown as { pictureHeights: number[] }).pictureHeights);
  expect(heights.length).toBeGreaterThan(0);
  expect(new Set(heights)).toEqual(new Set([330]));

  // Alice's own bubble has its box at once too.
  const mine = chat(alice).getByTestId("file-bubble").filter({ hasText: "tall ghost.png" }).getByTestId("file-picture");
  await expect(mine).toHaveAttribute("data-box", "sized");
  expect(await mine.evaluate((el) => (el as HTMLElement).offsetHeight)).toBe(330);
});

test("a tap on a picture in a chat on a phone opens it large, in its own shape, and a pinch zooms it and not the page; a long press still opens the reactions", { tag: ["@feature:files.image.view", "@feature:app.mobile-layout"] }, async ({ peer }) => {
  // Only profile pictures opened large: a tap on a picture someone sent did nothing, and a phone showed it at 330px.
  const [alice, bob] = await Promise.all([peer("view-alice"), peer("view-bob", { mobile: true, viewport: { width: 402, height: 874 } })]);
  await link(alice, bob);
  await connect(alice, bob);
  await alice.page.getByTestId("file-input").setInputFiles({ name: "wide ghost.png", mimeType: "image/png", buffer: png(1200, 600) });

  const bubble = chat(bob).getByTestId("file-bubble").filter({ hasText: "wide ghost.png" });
  const picture = bubble.getByRole("img", { name: "wide ghost.png" });
  await expect.poll(() => picture.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(1200);
  const open = bubble.getByRole("button", { name: "View wide ghost.png" });

  // A long press is the message's: the reactions' bar, and the tap that ends it opens nothing.
  const box = (await open.boundingBox())!;
  const at = { pointerType: "touch", button: 0, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true };
  await open.dispatchEvent("pointerdown", at);
  await bob.page.waitForTimeout(700);
  await open.dispatchEvent("pointerup", at);
  await open.dispatchEvent("click", at);
  await expect(bob.page.getByTestId("reaction-bar")).toBeVisible();
  await expect(bob.page.getByTestId("avatar-viewer")).toHaveCount(0);
  await bob.page.keyboard.press("Escape");
  await expect(bob.page.getByTestId("reaction-bar")).toHaveCount(0);

  // A tap: the whole picture, as wide as the phone less its margins, twice as wide as it is high.
  await open.click();
  const viewer = bob.page.getByTestId("avatar-viewer");
  await expect(viewer).toHaveAttribute("data-kind", "picture");
  await expect(viewer).toContainText("wide ghost.png");
  const large = (await viewer.getByTestId("avatar-viewer-image").boundingBox())!;
  expect(large.width).toBeGreaterThan(360);
  expect(large.width / large.height).toBeCloseTo(2, 1);

  // A pinch on it zooms the picture, not the page: the browser's own zoom of the app stays at 1.
  const image = viewer.getByTestId("avatar-viewer-image");
  const cdp = await bob.page.context().newCDPSession(bob.page);
  // Two fingers, spreading 240px apart from (x, y), as raw touches: Chromium's synthetic pinch never zooms the page.
  const pinchAt = async (x: number, y: number) => {
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", spread: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: x - 20 - spread, y, id: 0 }, { x: x + 20 + spread, y, id: 1 }] });
    await touch("touchStart", 0);
    for (let step = 1; step <= 20; step++) { await touch("touchMove", step * 6); await bob.page.waitForTimeout(16); }
    await touch("touchEnd", 0);
    await bob.page.waitForTimeout(300);
  };
  await pinchAt(large.x + large.width / 2, large.y + large.height / 2);
  await expect.poll(() => image.getAttribute("data-zoom").then(Number)).toBeGreaterThan(1.5);
  expect(await bob.page.evaluate(() => window.visualViewport?.scale ?? 1)).toBe(1);
  await expect(viewer).toBeVisible();
  // A double tap puts it back whole.
  const tapAt = async (x: number, y: number) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await tapAt(large.x + large.width / 2, large.y + large.height / 2);
  await tapAt(large.x + large.width / 2, large.y + large.height / 2);
  await expect(image).toHaveAttribute("data-zoom", "1.00");

  // Around a point that is not its middle, what was between the fingers is still there when they stop.
  const x = large.x + large.width * 0.3;
  await pinchAt(x, large.y + large.height / 2);
  // Both fingers count (40px to 280px apart is past the largest): the message under it took one of them for its swipe.
  await expect(image).toHaveAttribute("data-zoom", "5.00");
  const drawn = (await image.boundingBox())!;
  expect((x - drawn.x) / drawn.width).toBeCloseTo(0.3, 2);

  // One finger moves it as far as it goes, and answers nothing.
  const drag = (type: "touchStart" | "touchMove" | "touchEnd", dx: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 150 + dx, y: 420 }] });
  await drag("touchStart", 0);
  for (let dx = 10; dx <= 100; dx += 10) { await drag("touchMove", dx); await bob.page.waitForTimeout(16); }
  await drag("touchEnd", 0);
  await expect.poll(async () => Math.round((await image.boundingBox())!.x - drawn.x)).toBe(100);
  await expect(bob.page.getByTestId("composer-reply")).toHaveCount(0);

  await viewer.getByTestId("avatar-viewer-close").click();
  await expect(viewer).toHaveCount(0);
  await expect(open).toBeFocused();

  // The chat under it does not zoom either (the pinch's hold may open a message's details: only the scale counts).
  await pinchAt(200, 400);
  expect(await bob.page.evaluate(() => window.visualViewport?.scale ?? 1)).toBe(1);
});

test("a picture opened large on a phone on its side keeps its Close and itself clear of the notch, in either app direction", { tag: ["@feature:files.image.view", "@feature:profiles.picture.viewer", "@feature:app.mobile-layout", "@feature:app.i18n"] }, async ({ peer }) => {
  // The viewer is a portal on the body, outside the page's side insets: its × sat 12px from the edge, under the
  // notch at one end (788..832 of 844 in English, 12..56 in Arabic) and in the rounded corner at the other.
  const SCREEN = { width: 844, height: 390 }, SIDE = 47;
  const [alice, bob] = await Promise.all([peer("side-view-alice"), peer("side-view-bob", { mobile: true, viewport: SCREEN })]);
  await link(alice, bob);
  await connect(alice, bob);
  const name = "wide ghost.png";
  await alice.page.getByTestId("file-input").setInputFiles({ name, mimeType: "image/png", buffer: png(1600, 400) });
  const picture = () => chat(bob).getByTestId("file-bubble").filter({ hasText: name }).getByRole("img", { name });
  await expect.poll(() => picture().evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(1600);

  for (const language of ["en", "ar"] as const) {
    if (language === "ar") {
      await bob.page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
        localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language: "ar" }));
      });
      await bob.page.reload();
      await expect(bob.page.locator("html")).toHaveAttribute("dir", "rtl");
      await expect.poll(() => picture().evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(1600);
    }
    // A reload starts a new protocol session: the insets are set again after it.
    const cdp = await bob.page.context().newCDPSession(bob.page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: SIDE, right: SIDE, top: 0, bottom: 21 } });
    await chat(bob).getByTestId("file-bubble").filter({ hasText: name }).getByTestId("file-picture-open").click();
    const viewer = bob.page.getByTestId("avatar-viewer");
    await expect(viewer).toHaveAttribute("data-kind", "picture");
    for (const part of [viewer.getByTestId("avatar-viewer-close"), viewer.getByTestId("avatar-viewer-image")]) {
      const box = (await part.boundingBox())!;
      expect(box.x, `${language}: its start`).toBeGreaterThanOrEqual(SIDE);
      expect(box.x + box.width, `${language}: its end`).toBeLessThanOrEqual(SCREEN.width - SIDE);
    }
    // At the end of the page's direction: the right in English, the left in Arabic.
    const close = (await viewer.getByTestId("avatar-viewer-close").boundingBox())!;
    expect(close.x + close.width / 2 > SCREEN.width / 2).toBe(language === "en");
    await bob.page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
  }
});

test("a long name under a picture opened large reads from its start in either app direction", { tag: ["@feature:files.image.view", "@feature:profiles.picture.viewer", "@feature:app.i18n"] }, async ({ peer }) => {
  // The viewer's caption cut a name in the other script at its start, on a phone: its first word was under the "…".
  const [alice, bob] = await Promise.all([peer("caption-alice"), peer("caption-bob", { mobile: true, viewport: { width: 375, height: 740 } })]);
  await link(alice, bob);
  await connect(alice, bob);

  const names = [
    { language: "ar", name: "Screenshot of the quarterly planning meeting whiteboard.png", first: "Screenshot" },
    { language: "en", name: "لقطة شاشة من اجتماع التخطيط الفصلي للفريق كاملة مع السبورة البيضاء والملاحظات.png", first: "لقطة" },
  ];
  for (const { name } of names) await alice.page.getByTestId("file-input").setInputFiles({ name, mimeType: "image/png", buffer: png(300, 200) });
  // Both drawn before Bob's app reloads: a bubble is there as soon as its file starts to come, and a reload in the
  // middle of it left the picture at "Not moving · 0%", its first button Pause and no picture to open.
  const drawn = (name: string) => expect.poll(() => chat(bob).getByTestId("file-bubble").filter({ hasText: name }).getByRole("img", { name })
    .evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth), { timeout: 30_000 }).toBe(300);
  for (const { name } of names) await drawn(name);

  for (const { language, name, first } of names) {
    await bob.page.evaluate((language) => {
      const settings = JSON.parse(localStorage.getItem("ghostly_app_settings") ?? "{}");
      localStorage.setItem("ghostly_app_settings", JSON.stringify({ ...settings, language }));
    }, language);
    await bob.page.reload();
    await expect(bob.page.locator("html")).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");

    await drawn(name);
    await chat(bob).getByTestId("file-bubble").filter({ hasText: name }).getByTestId("file-picture-open").click();
    const viewer = bob.page.getByTestId("avatar-viewer");
    const caption = viewer.locator("figcaption");
    await expect(caption).toHaveText(name);
    // The box that clips is the caption's content box: its first word is drawn inside it, not under the "…" or past its edge.
    const [box, start] = await Promise.all([
      caption.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect(), style = getComputedStyle(el);
        return { left: left + parseFloat(style.paddingLeft), right: right - parseFloat(style.paddingRight), overflows: el.scrollWidth > el.clientWidth };
      }),
      caption.evaluate((root, find) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const at = node.textContent!.indexOf(find);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + find.length);
          const { left, right } = range.getBoundingClientRect();
          return { left, right };
        }
        throw new Error(`"${find}" is not in the caption`);
      }, first),
    ]);
    expect(box.overflows).toBe(true);
    expect(start.left).toBeGreaterThanOrEqual(box.left - 1);
    expect(start.right).toBeLessThanOrEqual(box.right + 1);
    await bob.page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
  }
});
