/**
 * On Bitcoin, coins are renewed from 264 blocks (about 44 hours) before they expire, not Bark's default 144: Second
 * charges nothing for a refresh under 288 blocks (https://second.tech/pricing), and the renewal only happens while
 * Ghostly is open, so a wider free window gives the person twice the chance to be there. Test networks keep Bark's.
 * Its own module so the wallet page can read it without the SDK's loader.
 */
export const MAINNET_REFRESH_THRESHOLD = 264;
