import type * as Identity from "../../src/identity";

/**
 * `identity`'s exports with `verify` and `verifyAsync` answering a signature, message and key either already checked
 * from what it answered then: the same bytes, the same answer, as neither has another input. For tests whose members on
 * one in-memory network all check every frame and every chain: there each frame's signature is checked once per member,
 * ~1.3 ms of pure-JS Ed25519 a time, most of the run. Both, as a community's frames and chains go to `verifyAsync`, which
 * calls the module's own `verify`, not this one; and an async check still running answers those asking meanwhile, as
 * the members of such a network take a frame all at once. A test that counts `verify`'s calls must not use it.
 *
 *   vi.mock("../src/identity", async importOriginal => (await import("./support/verifyOnce")).verifyOnce(await importOriginal()));
 */
export function verifyOnce(actual: typeof Identity): typeof Identity {
  // By signature, then the message and key it was checked with: a forged one differs somewhere and is checked itself.
  type Answer = { message: Uint8Array; publicKey: Uint8Array; ok: boolean | Promise<boolean> };
  const answered = new Map<string, Answer[]>();
  const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
  const known = (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) =>
    answered.get(Buffer.from(signature).toString("base64"))?.find(e => same(e.message, message) && same(e.publicKey, publicKey));
  const keep = (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array, ok: Answer["ok"]): Answer => {
    const key = Buffer.from(signature).toString("base64");
    const list = answered.get(key) ?? [];
    const answer = { message: Uint8Array.from(message), publicKey: Uint8Array.from(publicKey), ok };
    list.push(answer);
    answered.set(key, list);
    return answer;
  };
  const verify: typeof actual.verify = (signature, message, publicKey) => {
    const hit = known(signature, message, publicKey);
    if (typeof hit?.ok === "boolean") return hit.ok;
    // An async check of the same bytes still running: checked here, as this answer can't wait.
    const ok = actual.verify(signature, message, publicKey);
    if (!hit) keep(signature, message, publicKey, ok);
    return ok;
  };
  const verifyAsync: typeof actual.verifyAsync = async (signature, message, publicKey) => {
    const hit = known(signature, message, publicKey);
    if (hit) return hit.ok;
    // Copied before the check starts: the caller's arrays may change while it runs.
    const [s, m, k] = [Uint8Array.from(signature), Uint8Array.from(message), Uint8Array.from(publicKey)];
    const answer = keep(s, m, k, actual.verifyAsync(s, m, k));
    return (answer.ok = await answer.ok);
  };
  return { ...actual, verify, verifyAsync };
}
