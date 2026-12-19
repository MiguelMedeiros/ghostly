/**
 * The app's start, step by step: a `performance.mark("ghostly:<step>")` at each step (the page's entry, the profile
 * opened, the engine's reads, the shell drawn, the chat list drawn), read back later in Settings › About and in the
 * console (`__ghostlyBootMarks()`), so a slow start on a phone says which step it waited on. Step names and times only:
 * nothing of a profile, a chat or a key. Each step is marked once per page, its first time: a profile switched or an
 * engine started again later marks nothing new, and the line keeps describing the page's own start.
 */
export const BOOT_MARK_PREFIX = "ghostly:";

/** One step of the start: its name (without the prefix) and when it came, in ms after the page began to load. */
export interface BootStep {
  step: string;
  ms: number;
}

/** What `bootSteps` reads: the page's Performance API, or a test's stand-in. */
export type BootPerformance = Pick<Performance, "getEntriesByType">;

const marked = new Set<string>();

/** Marks `step` (`ghostly:<step>`) the first time it is reached on this page; a later time is not marked. */
export function bootMark(step: string): void {
  if (marked.has(step)) return;
  marked.add(step);
  try {
    globalThis.performance?.mark?.(BOOT_MARK_PREFIX + step);
  } catch {
    // No Performance API (an old engine, a test's stub): the start goes on unmeasured.
  }
}

/** Forgets which steps were marked: for tests only, each starts as a new page. */
export function resetBootMarks(): void {
  marked.clear();
}

/**
 * The start's steps, oldest first: the browser's own (the page's response, its first paint and first contentful paint)
 * and every `ghostly:` mark, each at its first time. Empty where the Performance API is missing.
 */
export function bootSteps(perf: BootPerformance | undefined = globalThis.performance): BootStep[] {
  if (!perf?.getEntriesByType) return [];
  const steps = new Map<string, number>();
  const add = (step: string, ms: number) => {
    if (!steps.has(step) && Number.isFinite(ms) && ms > 0) steps.set(step, Math.round(ms));
  };
  try {
    const page = perf.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (page) {
      add("page-response", page.responseEnd);
      add("page-parsed", page.domContentLoadedEventEnd);
    }
    for (const paint of perf.getEntriesByType("paint")) add(paint.name, paint.startTime);
    for (const mark of perf.getEntriesByType("mark")) {
      if (mark.name.startsWith(BOOT_MARK_PREFIX)) add(mark.name.slice(BOOT_MARK_PREFIX.length), mark.startTime);
    }
  } catch {
    return [];
  }
  return [...steps].map(([step, ms]) => ({ step, ms })).sort((a, b) => a.ms - b.ms);
}

/** The steps on one line, `first-contentful-paint 412 · shell 1210 · list 2930`, for a diagnostics view. */
export function bootLine(steps: readonly BootStep[] = bootSteps()): string {
  return steps.map(({ step, ms }) => `${step} ${ms}`).join(" · ");
}

/** When the chat list was first drawn with its chats (`list`), or null while it has not been. */
export function bootListMs(steps: readonly BootStep[] = bootSteps()): number | null {
  return steps.find((s) => s.step === "list")?.ms ?? null;
}

/**
 * `__ghostlyBootMarks()` in the console: prints the steps as a table and returns them. For a run on a phone, read with
 * the desktop browser's inspector (Safari's Develop menu for an iPhone).
 */
export function exposeBootMarks(target: object = globalThis): void {
  try {
    Object.defineProperty(target, "__ghostlyBootMarks", {
      configurable: true,
      value: () => {
        const steps = bootSteps();
        try { console.table(steps); } catch { /* no console.table */ }
        return steps;
      },
    });
  } catch {
    // A frozen global: the Settings line still reads them.
  }
}
