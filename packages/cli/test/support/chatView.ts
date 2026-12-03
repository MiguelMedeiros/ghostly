/** A fake engine's `chatView`, read from its own `getState` as the engine's is (`GhostlyNode.chatView`). */
export function chatViewOf(this: { getState(): unknown }, id: string): unknown {
  return (this.getState() as { links?: { id: string }[] }).links?.find((link) => link.id === id);
}

/** A fake engine's `identities`, whose `views` are its own `getState`'s `identityProofs`, as the engine's are. */
export function identitiesOf(node: { getState(): unknown }): { views(): unknown[] } {
  return { views: () => (node.getState() as { identityProofs?: unknown[] }).identityProofs ?? [] };
}

/** A fake engine's `desk`, whose `views` are its own `getState`'s `payments`, as the engine's are (`PaymentDesk.views`). */
export function deskOf(node: { getState(): unknown }): { views(): Record<string, never> } {
  return { views: () => (node.getState() as { payments?: Record<string, never> }).payments ?? {} };
}

/** A fake engine's `groupView`, read from its own `getState` as the engine's is (`GhostlyNode.groupView`). */
export function groupViewOf(this: { getState(): unknown }, id: string): unknown {
  return (this.getState() as { groups?: { id: string }[] }).groups?.find((group) => group.id === id);
}
