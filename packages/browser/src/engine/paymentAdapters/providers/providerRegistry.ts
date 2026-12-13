/**
 * Dynamic-import entry for the built-in wallet provider descriptors (`./registry`).
 * Kept as a distinct module name so the web bundle splits it into `providerRegistry-*.js`,
 * separate from `proofs/registry.ts` (`registry-*.js`).
 */
export { defaultRegistry } from "./registry";
