/** `work` on each of `items`, at most `limit` at once; the answers in the items' order. */
export async function atMost<T, R>(limit: number, items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const run = async () => { while (next < items.length) { const i = next++; out[i] = await work(items[i]!); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}
