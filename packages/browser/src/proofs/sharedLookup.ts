/**
 * A lookup shared by concurrent checks runs under the signal of the check that started it (`started`). Called off
 * there (a card gone, a check out of time), its failure is not the answer for a check that joined it: unless that
 * check was called off too (`signal`), it drops the shared entry (`drop`) and looks up again on its own (`again`).
 */
export function joinLookup<T>(
  shared: Promise<T>, started: AbortSignal | undefined, signal: AbortSignal | undefined, drop: () => void, again: () => Promise<T>,
): Promise<T> {
  return shared.catch((e: unknown) => {
    if (!started?.aborted || signal?.aborted) throw e;
    drop();
    return again();
  });
}
