package tools.ghostly.app

/**
 * Which of Android's default-network callbacks tell Rust the network changed (GhostlyHostPlugin `watchNetwork`):
 * each one has every Iroh endpoint and the Pkarr client look again. Android follows every `onAvailable` with that
 * network's `onLinkPropertiesChanged` (Android 8 and up), the first one at registration included: taken as a change,
 * every start said the network changed with nothing changed, and every new network was said twice. So a network's
 * first link properties are only noted, and later ones say "addresses" only when its addresses differ (not a DNS
 * server's change). One per callback, on Android's callback thread. Plain Kotlin, so a JVM unit test reads it.
 */
class NetworkReports<N> {
  private var last: N? = null
  /** The addresses `last` was last seen with; null until its first link properties come. */
  private var addresses: Set<String>? = null

  /** Whether `network`, the default one now, is a change: not the network there was at start. */
  fun available(network: N): Boolean {
    val changed = last != null && last != network
    if (last != network) addresses = null
    last = network
    return changed
  }

  /** Whether the default network's addresses changed since it was last seen. */
  fun linkProperties(network: N, now: Set<String>): Boolean {
    if (network != last) return false
    val before = addresses
    addresses = now
    return before != null && before != now
  }
}
