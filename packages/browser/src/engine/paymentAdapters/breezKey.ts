/** A client key in official builds. Never copy it into wallet settings or backups. */
export function buildBreezKey(): string | undefined {
  return import.meta.env?.VITE_BREEZ_API_KEY?.trim() || undefined;
}

export function breezKey(network: string, personal?: string): string | undefined {
  return personal?.trim() || (network === "bitcoin" ? buildBreezKey() : undefined);
}
