import type { LinkView } from "@ghostly/browser/shared/types";

/** A fake engine's `chatView`, read from its own `getState` as the engine's is (`GhostlyNode.chatView`). */
export function chatViewOf(this: { getState(): unknown }, id: string): LinkView | undefined {
  return (this.getState() as { links?: LinkView[] }).links?.find((link) => link.id === id);
}

/**
 * A fake engine's `transfers`, read from its own `getState`'s as the engine's state copies them (`EngineState.transfers`):
 * read at each `get`, so a test that changes its state's transfers changes these too.
 */
export function transfersOf(node: { getState(): unknown }): Pick<Map<string, unknown>, "get"> {
  return { get: (id) => (node.getState() as { transfers?: Record<string, unknown> }).transfers?.[id] };
}

/** A fake engine's `identities`, whose `views` are its own `getState`'s `identityProofs`, as the engine's are. */
export function identitiesOf(node: { getState(): unknown }): { views(): unknown[] } {
  return { views: () => (node.getState() as { identityProofs?: unknown[] }).identityProofs ?? [] };
}

/** A fake engine's `desk`, whose `views` are its own `getState`'s `payments`, as the engine's are (`PaymentDesk.views`). */
export function deskOf(node: { getState(): unknown }): { views(): Record<string, never> } {
  return { views: () => (node.getState() as { payments?: Record<string, never> }).payments ?? {} };
}

/** A fake engine's `services`, its own `getState`'s, read at each `get` as the engine's state copies them (`node.services`). */
export function servicesOf(node: { getState(): unknown }): unknown[] {
  return (node.getState() as { services?: unknown[] }).services ?? [];
}

/** A fake engine's `groupView`, read from its own `getState` as the engine's is (`GhostlyNode.groupView`). */
export function groupViewOf(this: { getState(): unknown }, id: string): unknown {
  return (this.getState() as { groups?: { id: string }[] }).groups?.find((group) => group.id === id);
}
