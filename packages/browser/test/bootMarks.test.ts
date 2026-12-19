// covers: app.boot
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOOT_MARK_PREFIX, bootLine, bootListMs, bootMark, bootSteps, exposeBootMarks, resetBootMarks, type BootPerformance } from "../src/shared/bootMarks";

/** A page's Performance entries, as `getEntriesByType` gives them. */
function entries(byType: Record<string, { name: string; startTime?: number; responseEnd?: number; domContentLoadedEventEnd?: number }[]>): BootPerformance {
  return { getEntriesByType: (type: string) => (byType[type] ?? []) as unknown as PerformanceEntryList };
}

afterEach(() => {
  resetBootMarks();
  performance.clearMarks();
  vi.restoreAllMocks();
});

describe("the start-up times", () => {
  it("marks each step once, under the ghostly: prefix, at its first time", () => {
    const mark = vi.spyOn(performance, "mark");
    bootMark("entry");
    bootMark("shell");
    bootMark("entry");
    expect(mark.mock.calls.map(([name]) => name)).toEqual([`${BOOT_MARK_PREFIX}entry`, `${BOOT_MARK_PREFIX}shell`]);
    expect(performance.getEntriesByName("ghostly:entry", "mark")).toHaveLength(1);
  });

  it("reads the page's own times and its marks, oldest first, each step at its first time, and nothing else", () => {
    const steps = bootSteps(entries({
      navigation: [{ name: "https://app/", responseEnd: 12.4, domContentLoadedEventEnd: 430.6 }],
      paint: [{ name: "first-paint", startTime: 115.2 }, { name: "first-contentful-paint", startTime: 668 }],
      mark: [
        { name: "ghostly:entry", startTime: 487.3 },
        { name: "ghostly:list", startTime: 1007.9 },
        { name: "ghostly:shell", startTime: 676 },
        { name: "ghostly:list", startTime: 4000 },
        { name: "someone-else", startTime: 5 },
      ],
    }));
    expect(steps).toEqual([
      { step: "page-response", ms: 12 },
      { step: "first-paint", ms: 115 },
      { step: "page-parsed", ms: 431 },
      { step: "entry", ms: 487 },
      { step: "first-contentful-paint", ms: 668 },
      { step: "shell", ms: 676 },
      { step: "list", ms: 1008 },
    ]);
    expect(bootListMs(steps)).toBe(1008);
    expect(bootLine(steps)).toBe("page-response 12 · first-paint 115 · page-parsed 431 · entry 487 · first-contentful-paint 668 · shell 676 · list 1008");
  });

  it("leaves out a time the page has not reached yet (0) and says there is no list yet", () => {
    const steps = bootSteps(entries({ navigation: [{ name: "x", responseEnd: 9, domContentLoadedEventEnd: 0 }], mark: [{ name: "ghostly:entry", startTime: 300 }] }));
    expect(steps.map((s) => s.step)).toEqual(["page-response", "entry"]);
    expect(bootListMs(steps)).toBeNull();
  });

  it("reads nothing, and throws nothing, without a Performance API", () => {
    expect(bootSteps(undefined)).toEqual([]);
    expect(bootSteps({ getEntriesByType: () => { throw new Error("no timeline"); } })).toEqual([]);
    const mark = vi.spyOn(performance, "mark").mockImplementation(() => { throw new Error("no marks"); });
    expect(() => bootMark("entry")).not.toThrow();
    expect(mark).toHaveBeenCalledOnce();
  });

  it("gives the console __ghostlyBootMarks(), which prints the steps and returns them", () => {
    const target: { __ghostlyBootMarks?: () => unknown } = {};
    const table = vi.spyOn(console, "table").mockImplementation(() => {});
    exposeBootMarks(target);
    bootMark("entry");
    const steps = target.__ghostlyBootMarks!() as { step: string; ms: number }[];
    expect(steps.some((s) => s.step === "entry")).toBe(true);
    expect(table).toHaveBeenCalledWith(steps);
  });
});
